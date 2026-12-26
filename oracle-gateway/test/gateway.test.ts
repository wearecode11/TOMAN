import test from "node:test";
import assert from "node:assert/strict";
import { OracleGateway } from "../src/gateway.ts";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import type { AttestationEncoder, AuditSink, ConsentService, EncryptedEvidenceStore, EvidenceCipher, IdempotencyStore, OracleSigner, PolicyRegistry, ProviderAdapter, RateLimiter } from "../src/types.ts";
const hex = (c: string) => `0x${c.repeat(64)}` as `0x${string}`;
const account1 = privateKeyToAccount(("0x" + "0".repeat(63) + "1") as Hex);
const account2 = privateKeyToAccount(("0x" + "0".repeat(63) + "2") as Hex);
const account3 = privateKeyToAccount(("0x" + "0".repeat(63) + "3") as Hex);
const request = { requestId: "test-request-0001", subjectCommitment: hex("a"), requester: "0x0000000000000000000000000000000000000003", purposeHash: hex("b"), claimType: hex("c"), scopes: ["account:ownership"], consentId: hex("d") };
function setup(o: { consentRequired?: boolean; conflict?: boolean; expired?: boolean; maxLifetime?: number } = {}) {
 const calls = { consent: 0, evidence: 0, audit: [] as string[] };
 const providers: ProviderAdapter[] = ["bank-a","bank-b"].map((providerId,i)=>({providerId,async fetch(){return {providerId,issuerId:providerId,claimValue:{accountOwner:o.conflict&&i===1?"no":"yes"},evidence:new TextEncoder().encode(providerId),issuedAt:900,expiresAt:o.expired?950:1100,schemaVersion:1};}}));
 const policies: PolicyRegistry = {async get(){return {enabled:true,consentRequired:o.consentRequired??true,maxLifetimeSeconds:o.maxLifetime??300,quorum:2,authorizedSigners:[account2.address,account1.address,account3.address],requiredProviders:["bank-a","bank-b"]};}};
 const consent: ConsentService = {async authorize(input){calls.consent++;assert.equal(input.subjectCommitment,request.subjectCommitment);return {consentId:request.consentId,subjectCommitment:request.subjectCommitment,requester:request.requester,purposeHash:request.purposeHash,scopes:request.scopes,scopesHash:hex("1"),expiresAt:2000,remainingUses:1};}};
 const cipher: EvidenceCipher = {async encrypt(data){return data;}};
 const evidence: EncryptedEvidenceStore = {async put(){calls.evidence++;}};
 const encoder: AttestationEncoder = {
  async hashScopes(){return hex("1");}, async hashClaimValue(value){return hex(value && typeof value==="object" && (value as {accountOwner:string}).accountOwner==="yes"?"2":"3");},
  async hashEvidenceBytes(){return hex("4");}, async hashEvidenceDigests(){return hex("4");}, async createAttestationId(){return hex("5");}, async nextNonce(){return 7n;}, async digest(){return hex("6");}
 };
 const signers: OracleSigner[] = [account2,account1].map(account=>({
  address: account.address,
  async signDigest(digest) { return account.sign({ hash: digest }); }
}));
 const rateLimiter: RateLimiter = {async consume(){return true;}};
 const cache = new Map<string,unknown>();
 const idempotency: IdempotencyStore = {async run<T>(key:string,op:()=>Promise<T>):Promise<T>{if(cache.has(key))return cache.get(key) as T;const value=await op();cache.set(key,value);return value;}};
 const audit: AuditSink = {async append(e){calls.audit.push(e.event);}};
 return {calls,gateway:new OracleGateway({policies,consent,providers,cipher,evidence,encoder,signers,rateLimiter,idempotency,audit,now:()=>1000})};
}
test("builds verifier-compatible payload and sorts signer addresses",async()=>{
 const {gateway,calls}=setup();const result=await gateway.issue(request);
 assert.equal(result.signatures.length,2);assert.equal(result.signatures[0]!.signer.toLowerCase(),account2.address.toLowerCase());
 assert.equal(result.payload.consentId,request.consentId);assert.equal(result.payload.nonce,7n);assert.equal(calls.consent,1);assert.equal(calls.evidence,2);assert.deepEqual(calls.audit,["attestation.issued"]);
});
test("rejects sensitive claims without explicit consent",async()=>{const {gateway,calls}=setup();const {consentId: _consentId,...withoutConsent}=request;await assert.rejects(()=>gateway.issue(withoutConsent),{code:"CONSENT_REQUIRED"});assert.equal(calls.evidence,0);});
test("rejects conflicting provider values",async()=>{const {gateway,calls}=setup({conflict:true});await assert.rejects(()=>gateway.issue(request),{code:"SOURCE_CONFLICT"});assert.equal(calls.evidence,0);});
test("rejects expired provider responses",async()=>{const {gateway}=setup({expired:true});await assert.rejects(()=>gateway.issue(request),{code:"INVALID_PROVIDER_RESPONSE"});});
test("enforces claim-specific maximum lifetime",async()=>{const {gateway}=setup({maxLifetime:100});await assert.rejects(()=>gateway.issue(request),{code:"INVALID_PROVIDER_RESPONSE"});});
test("rejects non-EVM requester addresses",async()=>{const {gateway}=setup();await assert.rejects(()=>gateway.issue({...request,requester:"merchant-app"}),{code:"INVALID_REQUEST"});});

test("tolerates one unavailable signer and returns a verified threshold subset", async () => {
 const calls = { audit: [] as string[] };
 const signers: OracleSigner[] = [
  { address: account1.address, async signDigest(digest) { return account1.sign({ hash: digest }); } },
  { address: account2.address, async signDigest() { throw new Error("HSM unavailable"); } },
  { address: account3.address, async signDigest(digest) { return account3.sign({ hash: digest }); } },
 ];
 const base = setup();
 const gateway = new OracleGateway({
  policies: { async get() { return { enabled: true, consentRequired: false, maxLifetimeSeconds: 300, quorum: 2,
   authorizedSigners: [account1.address, account2.address, account3.address], requiredProviders: ["bank-a", "bank-b"] }; } },
  consent: { async authorize() { throw new Error("consent must not be requested"); } },
  providers: ["bank-a", "bank-b"].map(providerId => ({ providerId, async fetch() { return {
   providerId, issuerId: providerId, claimValue: { accountOwner: "yes" }, evidence: new TextEncoder().encode(providerId),
   issuedAt: 900, expiresAt: 1100, schemaVersion: 1
  }; } })),
  cipher: { async encrypt(data) { return data; } },
  evidence: { async put() {} },
  encoder: {
   async hashScopes() { return hex("1"); },
   async hashClaimValue() { return hex("2"); },
   async hashEvidenceBytes() { return hex("4"); },
   async hashEvidenceDigests() { return hex("4"); },
   async createAttestationId() { return hex("5"); },
   async nextNonce() { return 7n; },
   async digest() { return hex("6"); }
  },
  signers,
  rateLimiter: { async consume() { return true; } },
  idempotency: { async run(_key, operation) { return operation(); } },
  audit: { async append(event) { calls.audit.push(event.event); } },
  now: () => 1000
 });
 const { consentId: _consentId, ...withoutConsent } = request;
 const result = await gateway.issue(withoutConsent);
 assert.equal(result.signatures.length, 2);
 assert.deepEqual(result.signatures.map(s => s.signer.toLowerCase()), [account1.address.toLowerCase(), account3.address.toLowerCase()].sort());
 for (const entry of result.signatures) {
  const recovered = await (await import("viem")).recoverAddress({ hash: result.digest, signature: entry.signature });
  assert.equal(recovered.toLowerCase(), entry.signer.toLowerCase());
 }
 assert.deepEqual(calls.audit, ["attestation.issued"]);
});
