import assert from "node:assert/strict";
import { test } from "node:test";
import { hashTypedData, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  RESERVE_TYPES,
  ReserveAttestationClient,
  ReserveAttestationError,
  type ReserveBalanceSnapshot,
  type ReserveExternalSigner,
} from "../src/index.ts";

const NOW=2_000_000_000;
const CHAIN_ID=505;
const CONTROLLER="0x1111111111111111111111111111111111111111" as Address;
const ASSET_ID=("0x"+"ab".repeat(32)) as Hex;
const REPORT_ID=("0x"+"cd".repeat(32)) as Hex;
const EVIDENCE_HASH=("0x"+"ef".repeat(32)) as Hex;
const accounts=[
 privateKeyToAccount(("0x"+"0".repeat(63)+"1") as Hex),
 privateKeyToAccount(("0x"+"0".repeat(63)+"2") as Hex),
 privateKeyToAccount(("0x"+"0".repeat(63)+"3") as Hex),
 privateKeyToAccount(("0x"+"0".repeat(63)+"4") as Hex),
 privateKeyToAccount(("0x"+"0".repeat(63)+"5") as Hex),
];

function payload(overrides:Partial<ReserveBalanceSnapshot>={}):ReserveBalanceSnapshot {
 return {
  reportId:REPORT_ID,assetId:ASSET_ID,verifiedQuantity:250_000_000n,evidenceHash:EVIDENCE_HASH,
  observedAt:BigInt(NOW-120),validUntil:BigInt(NOW+15*60),nonce:1n,...overrides
 };
}
function expectedDigest(value:ReserveBalanceSnapshot):Hex {
 return hashTypedData({
  domain:{name:"TOMAN Reserve Attestation",version:"1",chainId:CHAIN_ID,verifyingContract:CONTROLLER},
  types:RESERVE_TYPES,primaryType:"ReserveBalanceAttestation",message:value
 });
}
function payloadFromArgs(args:readonly unknown[]):ReserveBalanceSnapshot {
 return {
  reportId:args[0] as Hex,assetId:args[1] as Hex,verifiedQuantity:args[2] as bigint,
  evidenceHash:args[3] as Hex,observedAt:args[4] as bigint,validUntil:args[5] as bigint,nonce:args[6] as bigint
 };
}
function setup(options:{
 lastNonce?:bigint;chainId?:number;threshold?:bigint;signerCount?:bigint;enabled?:readonly Address[];
}={}) {
 const state={
  lastNonce:options.lastNonce??0n,chainId:options.chainId??CHAIN_ID,
  threshold:options.threshold??3n,signerCount:options.signerCount??5n,
  enabled:new Set((options.enabled??accounts.map(a=>a.address)).map(a=>a.toLowerCase()))
 };
 const client={
  async getChainId(){return state.chainId;},
  async readContract(input:{functionName:string;args?:readonly unknown[]}) {
   switch(input.functionName){
    case "digest":return expectedDigest(payloadFromArgs(input.args??[]));
    case "lastNonce":return state.lastNonce;
    case "signatureThreshold":return state.threshold;
    case "signerCount":return state.signerCount;
    case "reserveSigners":return state.enabled.has(String(input.args?.[0]??"").toLowerCase());
    default:throw new Error("Unexpected readContract call: "+input.functionName);
   }
  }
 };
 return {
  reserve:new ReserveAttestationClient({
   publicClient:client as unknown as PublicClient,chainId:CHAIN_ID,controllerAddress:CONTROLLER,now:()=>NOW
  }),
  state
 };
}
function signer(index:number,fail=false,wrongKey=false):ReserveExternalSigner {
 const account=accounts[index]!;
 const wrong=accounts[(index+1)%accounts.length]!;
 return {
  address:account.address,
  async signDigest(digest){
   if(fail)throw new Error("test signer unavailable");
   return (wrongKey?wrong:account).sign({hash:digest});
  }
 };
}

test("signs matching EIP-712 digest and builds an ordered 3-of-5 write request",async()=>{
 const {reserve}=setup(),value=payload();
 const prepared=await reserve.sign(value,[signer(0),signer(1),signer(2),signer(3),signer(4)]);
 assert.equal(prepared.digest,expectedDigest(value));
 assert.equal(prepared.signatures.length,3);
 const ordered=prepared.signatures.map(x=>BigInt(x.signer));
 assert.deepEqual(ordered,[...ordered].sort((a,b)=>a<b?-1:a>b?1:0));
 const request=await reserve.buildWriteRequest(prepared);
 assert.equal(request.address,CONTROLLER);
 assert.equal(request.functionName,"attestBalance");
 assert.equal(request.args[0],REPORT_ID);
 assert.equal(request.args[1],ASSET_ID);
 assert.equal(request.args[2],value.verifiedQuantity);
 assert.equal(request.args[3],EVIDENCE_HASH);
 assert.equal(request.args[4],value.observedAt);
 assert.equal(request.args[5],value.validUntil);
 assert.equal(request.args[6],value.nonce);
 assert.equal(request.args[7].length,3);
});

test("tolerates one unavailable signer when the remaining signatures meet quorum",async()=>{
 const {reserve}=setup();
 const prepared=await reserve.sign(payload(),[signer(0),signer(1,true),signer(2),signer(3)]);
 assert.equal(prepared.signatures.length,3);
 assert.ok(prepared.signatures.every(x=>x.signer.toLowerCase()!==accounts[1]!.address.toLowerCase()));
});

test("rejects a signer set that cannot satisfy quorum",async()=>{
 const {reserve}=setup();
 await assert.rejects(()=>reserve.sign(payload(),[signer(0),signer(1,true),signer(2)]),
  (e:unknown)=>e instanceof ReserveAttestationError&&e.code==="SIGNER_QUORUM_UNAVAILABLE");
});

test("rejects a signature that does not recover the declared signer",async()=>{
 const {reserve}=setup();
 await assert.rejects(()=>reserve.sign(payload(),[signer(0,false,true),signer(1),signer(2)]),
  (e:unknown)=>e instanceof ReserveAttestationError&&e.code==="SIGNER_QUORUM_UNAVAILABLE");
});

test("rejects duplicate signer adapters",async()=>{
 const {reserve}=setup();
 await assert.rejects(()=>reserve.sign(payload(),[signer(0),signer(0),signer(1),signer(2)]),
  (e:unknown)=>e instanceof ReserveAttestationError&&e.code==="DUPLICATE_SIGNER");
});

test("rejects a nonce race before returning an ABI write request",async()=>{
 const {reserve,state}=setup();
 const prepared=await reserve.sign(payload(),[signer(0),signer(1),signer(2)]);
 state.lastNonce=1n;
 await assert.rejects(()=>reserve.buildWriteRequest(prepared),
  (e:unknown)=>e instanceof ReserveAttestationError&&e.code==="NONCE_RACE");
});

test("rejects a signer revoked after signature collection",async()=>{
 const {reserve,state}=setup();
 const prepared=await reserve.sign(payload(),[signer(0),signer(1),signer(2)]);
 state.enabled.delete(prepared.signatures[0]!.signer.toLowerCase());
 await assert.rejects(()=>reserve.buildWriteRequest(prepared),
  (e:unknown)=>e instanceof ReserveAttestationError&&e.code==="SIGNER_REVOKED");
});

test("rejects expired and future-dated snapshots",async()=>{
 const {reserve}=setup();
 await assert.rejects(()=>reserve.digest(payload({validUntil:BigInt(NOW-1)})),
  (e:unknown)=>e instanceof ReserveAttestationError&&e.code==="INVALID_EXPIRY");
 await assert.rejects(()=>reserve.digest(payload({observedAt:BigInt(NOW+1)})),
  (e:unknown)=>e instanceof ReserveAttestationError&&e.code==="INVALID_OBSERVATION_TIME");
});

test("rejects a client pointed at the wrong chain",async()=>{
 const {reserve}=setup({chainId:1});
 await assert.rejects(()=>reserve.digest(payload()),
  (e:unknown)=>e instanceof ReserveAttestationError&&e.code==="CHAIN_MISMATCH");
});
