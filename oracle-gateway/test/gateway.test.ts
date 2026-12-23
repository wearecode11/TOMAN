import test from "node:test";
import assert from "node:assert/strict";
import { OracleGateway } from "../src/gateway.js";
import type {
  AttestationEncoder, AuditSink, ConsentService, EncryptedEvidenceStore,
  EvidenceCipher, IdempotencyStore, OracleSigner, PolicyRegistry, ProviderAdapter,
  RateLimiter,
} from "../src/types.js";

const hex = (char: string) => `0x${char.repeat(64)}` as `0x${string}`;
const request = {
  requestId: "test-request-0001",
  subjectCommitment: hex("a"),
  requester: "merchant-app",
  purposeHash: hex("b"),
  claimType: hex("c"),
  scopes: ["account:ownership"],
  consentId: hex("d"),
};

function setup(options: { consentRequired?: boolean; conflict?: boolean; expired?: boolean; maxLifetime?: number } = {}) {
  const calls = { consent: 0, evidence: 0, audit: [] as string[] };
  const providers: ProviderAdapter[] = ["bank-a", "bank-b"].map((providerId, index) => ({
    providerId,
    async fetch() {
      const issuedAt = 900;
      return {
        providerId,
        issuerId: providerId,
        claimValue: { accountOwner: options.conflict && index === 1 ? "no" : "yes" },
        evidence: new TextEncoder().encode(`evidence-${providerId}`),
        issuedAt,
        expiresAt: options.expired ? 950 : 1_100,
        schemaVersion: 1,
      };
    },
  }));
  const policies: PolicyRegistry = {
    async get() {
      return {
        enabled: true,
        consentRequired: options.consentRequired ?? true,
        maxLifetimeSeconds: options.maxLifetime ?? 300,
        quorum: 2,
        requiredProviders: ["bank-a", "bank-b"],
      };
    },
  };
  const consent: ConsentService = {
    async consume(input) {
      calls.consent++;
      assert.equal(input.subjectCommitment, request.subjectCommitment);
      return {
        consentId: request.consentId,
        subjectCommitment: request.subjectCommitment,
        requester: request.requester,
        purposeHash: request.purposeHash,
        scopes: request.scopes,
        expiresAt: 2_000,
        remainingUses: 0,
      };
    },
  };
  const cipher: EvidenceCipher = { async encrypt(data) { return data; } };
  const evidence: EncryptedEvidenceStore = {
    async put() { calls.evidence++; },
  };
  const encoder: AttestationEncoder = { async digest() { return hex("e"); } };
  const signers: OracleSigner[] = ["0x0000000000000000000000000000000000000001", "0x0000000000000000000000000000000000000002"].map(address => ({
    address, async signDigest() { return hex("f"); },
  }));
  const rateLimiter: RateLimiter = { async consume() { return true; } };
  const cache = new Map<string, unknown>();
  const idempotency: IdempotencyStore = {
    async run<T>(key: string, operation: () => Promise<T>): Promise<T> {
      if (cache.has(key)) return cache.get(key) as T;
      const result = await operation();
      cache.set(key, result);
      return result;
    },
  };
  const audit: AuditSink = {
    async append(event) { calls.audit.push(event.event); },
  };
  return {
    calls,
    gateway: new OracleGateway({
      policies, consent, providers, cipher, evidence, encoder, signers,
      rateLimiter, idempotency, audit, now: () => 1_000,
    }),
  };
}

test("issues threshold-signed attestation after consent and encrypted evidence storage", async () => {
  const { gateway, calls } = setup();
  const result = await gateway.issue(request);
  assert.equal(result.signatures.length, 2);
  assert.equal(calls.consent, 1);
  assert.equal(calls.evidence, 2);
  assert.deepEqual(calls.audit, ["attestation.issued"]);
  assert.equal(result.payload.expiresAt, 1_100);
});

test("rejects sensitive claims without explicit consent", async () => {
  const { gateway, calls } = setup();
  await assert.rejects(() => gateway.issue({ ...request, consentId: undefined }), { code: "CONSENT_REQUIRED" });
  assert.equal(calls.evidence, 0);
});

test("rejects conflicting independent provider values", async () => {
  const { gateway, calls } = setup({ conflict: true });
  await assert.rejects(() => gateway.issue(request), { code: "SOURCE_CONFLICT" });
  assert.equal(calls.evidence, 0);
});

test("rejects expired provider responses", async () => {
  const { gateway } = setup({ expired: true });
  await assert.rejects(() => gateway.issue(request), { code: "INVALID_PROVIDER_RESPONSE" });
});

test("enforces claim-specific maximum lifetime", async () => {
  const { gateway } = setup({ maxLifetime: 100 });
  await assert.rejects(() => gateway.issue(request), { code: "INVALID_PROVIDER_RESPONSE" });
});
