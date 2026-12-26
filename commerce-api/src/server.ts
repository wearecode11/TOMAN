import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  createPublicClient, getAddress, http, isAddress, keccak256, toHex, encodeFunctionData,
  verifyTypedData, type Address, type Hex
} from "viem";
import { factoryAbi, escrowAbi, stateNames, milestoneStateNames } from "./abi.ts";
import { verifyDeliveryProof, verifyDeliveryReviews, type DeliveryReviewerSignature } from "./attestations.ts";
import { EncryptedEvidenceStore } from "./evidence-store.ts";
import { FileNonceReservations } from "./nonce-store.ts";
import { ArbitrationCaseStore } from "./case-store.ts";

const MAX_BODY_BYTES = 14 * 1024 * 1024;
const ALLOWED_CONTENT_TYPES = new Set([
  "application/pdf", "image/jpeg", "image/png", "image/webp", "text/plain", "application/json"
]);

interface Config {
  chainId: number;
  rpcUrl: string;
  factory: Address;
  evidenceDir: string;
  nonceDir: string;
  caseDir: string;
  evidenceKey: string;
  host: string;
  port: number;
  corsOrigin: string;
}

function readConfig(env: NodeJS.ProcessEnv): Config {
  const chainId = Number(env.COMMERCE_CHAIN_ID ?? "505");
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error("COMMERCE_CHAIN_ID is invalid");
  const rpcUrl = env.COMMERCE_RPC_URL ?? "";
  if (!/^https?:\/\//i.test(rpcUrl)) throw new Error("COMMERCE_RPC_URL must be an HTTP(S) RPC URL");
  const factoryValue = env.COMMERCE_FACTORY_ADDRESS ?? "";
  if (!isAddress(factoryValue)) throw new Error("COMMERCE_FACTORY_ADDRESS must be a valid deployed factory address");
  const evidenceKey = env.COMMERCE_EVIDENCE_KEY ?? "";
  if (!/^[0-9a-fA-F]{64}$/.test(evidenceKey)) throw new Error("COMMERCE_EVIDENCE_KEY must be a 32-byte hex key");
  const port = Number(env.COMMERCE_PORT ?? "8789");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("COMMERCE_PORT is invalid");
  return {
    chainId, rpcUrl, factory: getAddress(factoryValue),
    evidenceDir: env.COMMERCE_EVIDENCE_DIR ?? "./private-evidence",
    nonceDir: env.COMMERCE_NONCE_DIR ?? "./private-evidence/nonces",
    caseDir: env.COMMERCE_CASE_DIR ?? "./private-evidence/cases",
    evidenceKey, host: env.COMMERCE_HOST ?? "127.0.0.1",
    port, corsOrigin: env.COMMERCE_CORS_ORIGIN ?? "http://127.0.0.1:5180"
  };
}

function send(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  res.end(body);
}

async function bodyJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.length;
    if (size > MAX_BODY_BYTES) throw new Error("REQUEST_TOO_LARGE");
    chunks.push(data);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("INVALID_JSON_OBJECT");
  return parsed as Record<string, unknown>;
}

function fieldString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || value.length === 0) throw new Error("INVALID_" + key.toUpperCase());
  return value;
}
function fieldBigInt(body: Record<string, unknown>, key: string): bigint {
  const value = body[key];
  if (typeof value !== "string" || !/^[0-9]+$/.test(value)) throw new Error("INVALID_" + key.toUpperCase());
  return BigInt(value);
}
function tradeNumber(value: string): bigint {
  if (!/^[1-9][0-9]{0,77}$/.test(value)) throw new Error("INVALID_TRADE_ID");
  return BigInt(value);
}
function bytes32(value: string, field: string): Hex {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) throw new Error("INVALID_" + field.toUpperCase());
  return value as Hex;
}
function signature(value: string): Hex {
  if (!/^0x[0-9a-fA-F]{130}$/.test(value)) throw new Error("INVALID_SIGNATURE");
  return value as Hex;
}
function isMimeContentValid(type: string, data: Buffer): boolean {
  if (type === "application/pdf") return data.subarray(0, 5).toString("ascii") === "%PDF-";
  if (type === "image/jpeg") return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (type === "image/png") return data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (type === "image/webp") return data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP";
  if (type === "application/json") {
    try { JSON.parse(data.toString("utf8")); return true; } catch { return false; }
  }
  return type === "text/plain" && !data.includes(0);
}

async function main(): Promise<void> {
  const cfg = readConfig(process.env);
  const evidenceStore = new EncryptedEvidenceStore(cfg.evidenceDir, cfg.evidenceKey);
  const nonces = new FileNonceReservations(cfg.nonceDir);
  const caseStore = new ArbitrationCaseStore(cfg.caseDir);
  await Promise.all([evidenceStore.initialize(), nonces.initialize(), caseStore.initialize()]);
  const client = createPublicClient({ transport: http(cfg.rpcUrl) });
  const requestsByIp = new Map<string, { startedAt: number; count: number }>();

  async function escrowForTrade(tradeId: bigint): Promise<Address> {
    const address = await client.readContract({
      address: cfg.factory, abi: factoryAbi, functionName: "tradeEscrow", args: [tradeId]
    });
    if (address.toLowerCase() === "0x0000000000000000000000000000000000000000") throw new Error("TRADE_NOT_FOUND");
    return getAddress(address);
  }

  async function parties(address: Address): Promise<[Address, Address, Address, Address]> {
    const [buyer, seller, arbitrator, attestor] = await Promise.all([
      client.readContract({ address, abi: escrowAbi, functionName: "buyer" }),
      client.readContract({ address, abi: escrowAbi, functionName: "seller" }),
      client.readContract({ address, abi: escrowAbi, functionName: "arbitrator" }),
      client.readContract({ address, abi: escrowAbi, functionName: "deliveryAttestor" })
    ]);
    return [getAddress(buyer), getAddress(seller), getAddress(arbitrator), getAddress(attestor)];
  }

  const server = createServer((req, res) => {
    const ip = req.socket.remoteAddress ?? "unknown";
    const now = Date.now();
    const entry = requestsByIp.get(ip);
    if (!entry || now - entry.startedAt >= 60_000) requestsByIp.set(ip, { startedAt: now, count: 1 });
    else {
      entry.count++;
      if (entry.count > 120) { send(res, 429, { error: "RATE_LIMITED" }); return; }
    }

    const origin = req.headers.origin;
    if (origin && origin === cfg.corsOrigin) {
      res.setHeader("access-control-allow-origin", cfg.corsOrigin);
      res.setHeader("vary", "Origin");
      res.setHeader("access-control-allow-headers", "content-type");
      res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
    }
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

    void route(req, res).catch((error: unknown) => {
      const code = error instanceof Error ? error.message : "INTERNAL_ERROR";
      const status = code === "TRADE_NOT_FOUND" ? 404 :
        code === "NONCE_ALREADY_USED" ? 409 :
        code === "EVIDENCE_NOT_FOUND" ? 404 : 422;
      send(res, status, { error: code });
    });
  });

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === "GET" && req.url === "/healthz") {
      try {
        const block = await client.getBlockNumber();
        send(res, 200, {
          ok: true, chainId: cfg.chainId, factory: cfg.factory, blockNumber: block.toString(),
          evidenceStorage: "AES-256-GCM encrypted local filesystem",
          externalCarrier: "not connected",
          arbitration: "manual named-arbitrator wallet; no external provider connected"
        });
      } catch {
        send(res, 503, { ok: false, code: "CHAIN_UNAVAILABLE" });
      }
      return;
    }

    const match = req.url?.match(/^\/v1\/trades\/([0-9]+)$/);
    if (req.method === "GET" && match) {
      const tradeId = tradeNumber(match[1]!);
      const address = await escrowForTrade(tradeId);
      const fields = await Promise.all([
        "buyer", "seller", "arbitrator", "deliveryAttestor", "deliveryReviewQuorum", "deliveryReviewerCount", "tomanToken", "totalAmount",
        "totalFunded", "remainingBalance", "totalAllocated", "totalClaimable",
        "fundingDeadline", "refundAfter", "agreementHash", "state", "milestoneCount",
        "refundPending", "refundExecuteAt", "disputeEvidenceHash", "resolutionPending",
        "resolutionExecuteAt", "resolutionDecisionHash", "accountingInvariant"
      ].map(async (name) => {
        const value = await client.readContract({
          address, abi: escrowAbi, functionName: name as never
        } as never);
        return value;
      }));
      const [buyer, seller, arbitrator, deliveryAttestor, deliveryReviewQuorum, reviewerCount,
        token, amount, funded, remaining, allocated, claimable, fundingDeadline, refundAfter,
        agreementHash, state, count,
        refundPending, refundExecuteAt, disputeEvidenceHash, resolutionPending,
        resolutionExecuteAt, resolutionDecisionHash, accounting] = fields as unknown as [
          Address, Address, Address, Address, bigint, bigint, Address, bigint, bigint, bigint,
          bigint, bigint, bigint, bigint, Hex, number, bigint, boolean, bigint, Hex, boolean, bigint, Hex,
          readonly [bigint, bigint, boolean]
        ];
      const deliveryReviewers = await Promise.all(Array.from({ length: Number(reviewerCount) }, async (_, index) =>
        client.readContract({ address, abi: escrowAbi, functionName: "deliveryReviewer", args: [BigInt(index)] })
      ));
      const milestones = await Promise.all(Array.from({ length: Number(count) }, async (_, index) => {
        const item = await client.readContract({
          address, abi: escrowAbi, functionName: "milestone", args: [BigInt(index + 1)]
        });
        return {
          id: index + 1, amount: item.amount.toString(), releaseAt: item.releaseAt.toString(),
          deliveryEvidenceHash: item.deliveryEvidenceHash,
          deliveryAttestationDigest: item.deliveryAttestationDigest,
          deliveredAt: item.deliveredAt.toString(),
          buyerConfirmationHash: item.buyerConfirmationHash,
          status: milestoneStateNames[Number(item.status)] ?? "Unknown",
          buyerConfirmed: item.buyerConfirmed
        };
      }));
      send(res, 200, {
        tradeId: tradeId.toString(), escrow: address, buyer, seller, arbitrator, deliveryAttestor,
        deliveryReviewers, deliveryReviewQuorum: Number(deliveryReviewQuorum), token,
        totalAmount: amount.toString(), totalFunded: funded.toString(), remainingBalance: remaining.toString(),
        totalAllocated: allocated.toString(), totalClaimable: claimable.toString(),
        fundingDeadline: fundingDeadline.toString(), refundAfter: refundAfter.toString(),
        agreementHash, state: stateNames[Number(state)] ?? "Unknown", milestones,
        refundPending, refundExecuteAt: refundExecuteAt.toString(), disputeEvidenceHash,
        resolutionPending, resolutionExecuteAt: resolutionExecuteAt.toString(), resolutionDecisionHash,
        accounting: { liabilities: accounting[0].toString(), tokenBalance: accounting[1].toString(), solvent: accounting[2] }
      });
      return;
    }

    if (req.method === "POST" && req.url === "/v1/arbitration/cases") {
      const body = await bodyJson(req);
      const tradeId = tradeNumber(fieldString(body, "tradeId"));
      const address = await escrowForTrade(tradeId);
      const [buyer, seller, arbitrator, attestor, state, disputeHash] = await Promise.all([
        client.readContract({address,abi:escrowAbi,functionName:"buyer"}),
        client.readContract({address,abi:escrowAbi,functionName:"seller"}),
        client.readContract({address,abi:escrowAbi,functionName:"arbitrator"}),
        client.readContract({address,abi:escrowAbi,functionName:"deliveryAttestor"}),
        client.readContract({address,abi:escrowAbi,functionName:"state"}),
        client.readContract({address,abi:escrowAbi,functionName:"disputeEvidenceHash"})
      ]);
      if (Number(state) !== 4) throw new Error("TRADE_NOT_IN_DISPUTED_STATE");
      const actorText = fieldString(body,"actor");
      if (!isAddress(actorText)) throw new Error("INVALID_ACTOR");
      const actor = getAddress(actorText);
      if (actor.toLowerCase() !== buyer.toLowerCase() && actor.toLowerCase() !== seller.toLowerCase()) {
        throw new Error("CASE_ACTOR_NOT_A_DISPUTANT");
      }
      const evidenceHash = bytes32(fieldString(body,"evidenceHash"),"evidence_hash");
      if (evidenceHash.toLowerCase() !== disputeHash.toLowerCase()) throw new Error("CASE_HASH_DOES_NOT_MATCH_ONCHAIN_DISPUTE");
      const evidenceIdsRaw = body.evidenceIds;
      if (!Array.isArray(evidenceIdsRaw) || evidenceIdsRaw.length === 0 || evidenceIdsRaw.length > 32 ||
          evidenceIdsRaw.some((x) => typeof x !== "string")) throw new Error("INVALID_EVIDENCE_ID_LIST");
      const evidenceIds = evidenceIdsRaw as string[];
      if (new Set(evidenceIds).size !== evidenceIds.length) throw new Error("DUPLICATE_EVIDENCE_ID");
      for (const id of evidenceIds) {
        const storedMetadata = await evidenceStore.getMetadata(id);
        if (storedMetadata.escrow.toLowerCase() !== address.toLowerCase()) throw new Error("EVIDENCE_FROM_DIFFERENT_TRADE");
      }
      const evidenceIdsHash = keccak256(toHex(JSON.stringify(evidenceIds)));
      if (fieldString(body,"evidenceIdsHash").toLowerCase() !== evidenceIdsHash.toLowerCase()) {
        throw new Error("EVIDENCE_ID_LIST_HASH_MISMATCH");
      }
      const deadline = fieldBigInt(body,"deadline");
      if (deadline < BigInt(Math.floor(Date.now()/1000))) throw new Error("CASE_REGISTRATION_EXPIRED");
      const nonce = fieldBigInt(body,"nonce");
      const sig = signature(fieldString(body,"signature"));
      const valid = await verifyTypedData({
        address:actor,
        domain:{name:"TOMAN Arbitration Docket",version:"1",chainId:cfg.chainId,verifyingContract:address},
        types:{
          DisputeRegistration:[
            {name:"tradeId",type:"uint256"},{name:"actor",type:"address"},
            {name:"evidenceHash",type:"bytes32"},{name:"evidenceIdsHash",type:"bytes32"},
            {name:"deadline",type:"uint64"},{name:"nonce",type:"uint256"}
          ]
        },
        primaryType:"DisputeRegistration",
        message:{tradeId,actor,evidenceHash,evidenceIdsHash,deadline,nonce},
        signature:sig
      });
      if (!valid) throw new Error("INVALID_CASE_REGISTRATION_SIGNATURE");
      await nonces.reserve(address.toLowerCase()+":"+actor.toLowerCase(),nonce);
      const record = await caseStore.createCase({
        tradeId:tradeId.toString(),escrow:address,openedBy:actor,evidenceHash,
        evidenceIds,evidenceIdsHash,registrationSignature:sig
      });
      send(res,201,record);
      return;
    }

    const caseReadMatch = req.url?.match(/^\/v1\/arbitration\/cases\/([0-9a-f-]{36})\/read$/i);
    if (req.method === "POST" && caseReadMatch) {
      const body = await bodyJson(req);
      const record = await caseStore.getCase(caseReadMatch[1]!);
      const address = getAddress(record.escrow);
      const readerText = fieldString(body,"reader");
      if (!isAddress(readerText)) throw new Error("INVALID_CASE_READER");
      const reader = getAddress(readerText);
      const allowed = await parties(address);
      if (!allowed.some((participant) => participant.toLowerCase() === reader.toLowerCase())) {
        throw new Error("CASE_READER_NOT_A_TRADE_PARTICIPANT");
      }
      const deadline = fieldBigInt(body,"deadline");
      if (deadline < BigInt(Math.floor(Date.now()/1000))) throw new Error("CASE_ACCESS_EXPIRED");
      const nonce = fieldBigInt(body,"nonce");
      const caseIdHash = keccak256(toHex(record.caseId));
      const valid = await verifyTypedData({
        address: reader,
        domain: {name:"TOMAN Arbitration Docket",version:"1",chainId:cfg.chainId,verifyingContract:address},
        types: {
          ArbitrationCaseAccess: [
            {name:"caseIdHash",type:"bytes32"},{name:"reader",type:"address"},
            {name:"deadline",type:"uint64"},{name:"nonce",type:"uint256"}
          ]
        },
        primaryType:"ArbitrationCaseAccess",
        message:{caseIdHash,reader,deadline,nonce},
        signature:signature(fieldString(body,"signature"))
      });
      if (!valid) throw new Error("INVALID_CASE_ACCESS_SIGNATURE");
      await nonces.reserve(address.toLowerCase()+":"+reader.toLowerCase(),nonce);
      let decision: unknown = null;
      try {
        decision = await caseStore.getDecision(record.caseId);
      } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
      }
      send(res,200,{case:record,decision});
      return;
    }

    const decisionMatch = req.url?.match(/^\/v1\/arbitration\/cases\/([0-9a-f-]{36})\/decision$/i);
    if (req.method === "POST" && decisionMatch) {
      const body = await bodyJson(req);
      const record = await caseStore.getCase(decisionMatch[1]!);
      const address = getAddress(record.escrow);
      const [arbitrator,state,remaining] = await Promise.all([
        client.readContract({address,abi:escrowAbi,functionName:"arbitrator"}),
        client.readContract({address,abi:escrowAbi,functionName:"state"}),
        client.readContract({address,abi:escrowAbi,functionName:"remainingBalance"})
      ]);
      if (Number(state) !== 4) throw new Error("TRADE_NOT_IN_DISPUTED_STATE");
      const actorText = fieldString(body,"arbitrator");
      if (!isAddress(actorText) || getAddress(actorText).toLowerCase() !== arbitrator.toLowerCase()) {
        throw new Error("UNAUTHORIZED_ARBITRATOR");
      }
      const actor = getAddress(actorText);
      const sellerAward = fieldBigInt(body,"sellerAward");
      const buyerRefund = fieldBigInt(body,"buyerRefund");
      if (sellerAward > (1n<<128n)-1n || buyerRefund > (1n<<128n)-1n || sellerAward+buyerRefund !== remaining) {
        throw new Error("ARBITRATION_SPLIT_MISMATCH");
      }
      const decisionHash = bytes32(fieldString(body,"decisionHash"),"decision_hash");
      const deadline = fieldBigInt(body,"deadline");
      if (deadline < BigInt(Math.floor(Date.now()/1000))) throw new Error("ARBITRATION_DECISION_EXPIRED");
      const nonce = fieldBigInt(body,"nonce");
      const sig = signature(fieldString(body,"signature"));
      const valid = await verifyTypedData({
        address:actor,
        domain:{name:"TOMAN Arbitration Docket",version:"1",chainId:cfg.chainId,verifyingContract:address},
        types:{
          ArbitrationDecision:[
            {name:"tradeId",type:"uint256"},{name:"sellerAward",type:"uint128"},
            {name:"buyerRefund",type:"uint128"},{name:"decisionHash",type:"bytes32"},
            {name:"deadline",type:"uint64"},{name:"nonce",type:"uint256"}
          ]
        },
        primaryType:"ArbitrationDecision",
        message:{tradeId:BigInt(record.tradeId),sellerAward,buyerRefund,decisionHash,deadline,nonce},
        signature:sig
      });
      if (!valid) throw new Error("INVALID_ARBITRATION_SIGNATURE");
      await nonces.reserve(address.toLowerCase()+":"+actor.toLowerCase(),nonce);
      const decision = await caseStore.saveDecision({
        caseId:record.caseId,tradeId:record.tradeId,arbitrator:actor,
        sellerAward:sellerAward.toString(),buyerRefund:buyerRefund.toString(),
        decisionHash,deadline:deadline.toString(),nonce:nonce.toString(),signature:sig
      });
      const calldata = encodeFunctionData({
        abi: [{
          type:"function",name:"resolveDispute",stateMutability:"nonpayable",
          inputs:[
            {name:"sellerAward",type:"uint128"},{name:"buyerRefund",type:"uint128"},{name:"decisionHash",type:"bytes32"}
          ],outputs:[]
        }],
        functionName:"resolveDispute",
        args:[sellerAward,buyerRefund,decisionHash]
      });
      send(res,200,{decision,calldata,submitter:actor,notice:"The named arbitrator must submit this call from their own wallet; the API does not control keys or send the transaction."});
      return;
    }

    if (req.method === "POST" && req.url === "/v1/delivery/verify") {
      const body = await bodyJson(req);
      const tradeId = tradeNumber(fieldString(body, "tradeId"));
      const milestoneId = fieldBigInt(body, "milestoneId");
      if (milestoneId < 1n || milestoneId > 32n) throw new Error("INVALID_MILESTONE_ID");
      const address = await escrowForTrade(tradeId);
      const evidenceId = fieldString(body, "evidenceId");
      const proof = {
        tradeId, milestoneId, evidenceHash: bytes32(fieldString(body, "evidenceHash"), "evidence_hash"),
        deliveredAt: fieldBigInt(body, "deliveredAt"), validUntil: fieldBigInt(body, "validUntil"),
        signature: signature(fieldString(body, "signature"))
      };
      const metadata = await evidenceStore.getMetadata(evidenceId);
      if (metadata.tradeId !== tradeId.toString() ||
          metadata.escrow.toLowerCase() !== address.toLowerCase() ||
          metadata.milestoneId !== milestoneId.toString() ||
          metadata.evidenceHash.toLowerCase() !== proof.evidenceHash.toLowerCase()) {
        throw new Error("DELIVERY_EVIDENCE_BINDING_MISMATCH");
      }
      const [expectedAttestor, quorum, reviewerCount] = await Promise.all([
        client.readContract({ address, abi: escrowAbi, functionName: "deliveryAttestor" }),
        client.readContract({ address, abi: escrowAbi, functionName: "deliveryReviewQuorum" }),
        client.readContract({ address, abi: escrowAbi, functionName: "deliveryReviewerCount" })
      ]);
      const allowedReviewers = await Promise.all(Array.from({length:Number(reviewerCount)},(_,index)=>
        client.readContract({address,abi:escrowAbi,functionName:"deliveryReviewer",args:[BigInt(index)]})
      ));
      const checked = await verifyDeliveryProof({
        chainId: cfg.chainId, escrow: address, expectedAttestor: getAddress(expectedAttestor), proof
      });
      const digest = await client.readContract({
        address, abi: escrowAbi, functionName: "deliveryAttestationDigest",
        args: [milestoneId, proof.evidenceHash, proof.deliveredAt, proof.validUntil]
      });
      const rawReviews = body.reviewerSignatures;
      if (!Array.isArray(rawReviews) || rawReviews.length > Number(reviewerCount)) {
        throw new Error("DELIVERY_REVIEW_QUORUM_NOT_MET");
      }
      const reviewerSignatures: DeliveryReviewerSignature[] = rawReviews.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw new Error("INVALID_DELIVERY_REVIEW_SIGNATURE");
        }
        const row = item as Record<string, unknown>;
        const reviewerText = typeof row.reviewer === "string" ? row.reviewer : "";
        if (!isAddress(reviewerText)) throw new Error("INVALID_DELIVERY_REVIEWER");
        return {
          reviewer: getAddress(reviewerText),
          signature: signature(typeof row.signature === "string" ? row.signature : "")
        };
      });
      const reviewResult = await verifyDeliveryReviews({
        chainId: cfg.chainId, escrow: address, proof, attestationDigest: digest,
        allowedReviewers: allowedReviewers.map((reviewer) => getAddress(reviewer)),
        quorum: Number(quorum), reviews: reviewerSignatures
      });
      send(res, 200, {
        verified: true, signer: checked.signer, escrow: address, digest,
        evidenceId, evidenceHash: proof.evidenceHash,
        tradeId: tradeId.toString(), milestoneId: milestoneId.toString(),
        reviewers: reviewResult.reviewers, reviewQuorum: Number(quorum),
        reviewerSignatures
      });
      return;
    }

    if (req.method === "POST" && req.url === "/v1/evidence") {
      const body = await bodyJson(req);
      const tradeId = tradeNumber(fieldString(body, "tradeId"));
      const milestoneId = fieldBigInt(body, "milestoneId");
      if (milestoneId < 1n || milestoneId > 32n) throw new Error("INVALID_MILESTONE_ID");
      const address = await escrowForTrade(tradeId);
      const uploader = fieldString(body, "uploader");
      if (!isAddress(uploader)) throw new Error("INVALID_UPLOADER");
      const uploaderAddress = getAddress(uploader);
      const allowed = await parties(address);
      if (!allowed.some((participant) => participant.toLowerCase() === uploaderAddress.toLowerCase())) {
        throw new Error("UPLOADER_NOT_A_TRADE_PARTICIPANT");
      }
      const contentType = fieldString(body, "contentType");
      if (!ALLOWED_CONTENT_TYPES.has(contentType)) throw new Error("CONTENT_TYPE_NOT_ALLOWED");
      const base64 = fieldString(body, "dataBase64");
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) {
        throw new Error("INVALID_BASE64");
      }
      const plaintext = Buffer.from(base64, "base64");
      if (!isMimeContentValid(contentType, plaintext)) throw new Error("CONTENT_TYPE_MISMATCH");
      const evidenceHash = keccak256(toHex(plaintext));
      if (bytes32(fieldString(body, "evidenceHash"), "evidence_hash").toLowerCase() !== evidenceHash.toLowerCase()) {
        throw new Error("EVIDENCE_HASH_MISMATCH");
      }
      const deadline = fieldBigInt(body, "deadline");
      if (deadline < BigInt(Math.floor(Date.now() / 1000))) throw new Error("UPLOAD_AUTHORIZATION_EXPIRED");
      const nonce = fieldBigInt(body, "nonce");
      const sig = signature(fieldString(body, "signature"));
      const contentTypeHash = keccak256(toHex(contentType));
      const valid = await verifyTypedData({
        address: uploaderAddress,
        domain: { name: "TOMAN Commerce Evidence", version: "1", chainId: cfg.chainId, verifyingContract: address },
        types: {
          EvidenceUpload: [
            { name: "tradeId", type: "uint256" }, { name: "milestoneId", type: "uint256" },
            { name: "uploader", type: "address" }, { name: "evidenceHash", type: "bytes32" },
            { name: "contentTypeHash", type: "bytes32" }, { name: "deadline", type: "uint64" },
            { name: "nonce", type: "uint256" }
          ]
        },
        primaryType: "EvidenceUpload",
        message: { tradeId, milestoneId, uploader: uploaderAddress, evidenceHash, contentTypeHash, deadline, nonce },
        signature: sig
      });
      if (!valid) throw new Error("INVALID_UPLOAD_SIGNATURE");
      await nonces.reserve(address.toLowerCase() + ":" + uploaderAddress.toLowerCase(), nonce);
      const metadata = await evidenceStore.put({
        tradeId: tradeId.toString(), escrow: address, milestoneId: milestoneId.toString(),
        uploader: uploaderAddress, contentType, evidenceHash, plaintext
      });
      send(res, 201, metadata);
      return;
    }

    const evidenceRead = req.url?.match(/^\/v1\/evidence\/([0-9a-f-]{36})\/read$/i);
    if (req.method === "POST" && evidenceRead) {
      const body = await bodyJson(req);
      const metadata = await evidenceStore.getMetadata(evidenceRead[1]!);
      const reader = fieldString(body, "reader");
      if (!isAddress(reader)) throw new Error("INVALID_READER");
      const readerAddress = getAddress(reader);
      const allowed = await parties(metadata.escrow as Address);
      if (!allowed.some((participant) => participant.toLowerCase() === readerAddress.toLowerCase())) {
        throw new Error("READER_NOT_A_TRADE_PARTICIPANT");
      }
      const deadline = fieldBigInt(body, "deadline");
      if (deadline < BigInt(Math.floor(Date.now() / 1000))) throw new Error("ACCESS_AUTHORIZATION_EXPIRED");
      const nonce = fieldBigInt(body, "nonce");
      const evidenceIdHash = keccak256(toHex(metadata.id));
      const valid = await verifyTypedData({
        address: readerAddress,
        domain: { name: "TOMAN Commerce Evidence", version: "1", chainId: cfg.chainId, verifyingContract: metadata.escrow as Address },
        types: {
          EvidenceAccess: [
            { name: "evidenceIdHash", type: "bytes32" }, { name: "reader", type: "address" },
            { name: "deadline", type: "uint64" }, { name: "nonce", type: "uint256" }
          ]
        },
        primaryType: "EvidenceAccess",
        message: { evidenceIdHash, reader: readerAddress, deadline, nonce },
        signature: signature(fieldString(body, "signature"))
      });
      if (!valid) throw new Error("INVALID_EVIDENCE_ACCESS_SIGNATURE");
      await nonces.reserve(metadata.escrow.toLowerCase() + ":" + readerAddress.toLowerCase(), nonce);
      const result = await evidenceStore.get(evidenceRead[1]!);
      send(res, 200, { metadata: result.metadata, dataBase64: Buffer.from(result.plaintext).toString("base64") });
      return;
    }

    send(res, 404, { error: "NOT_FOUND" });
  }

  server.listen(cfg.port, cfg.host, () => {
    process.stdout.write("TOMAN Commerce API listening on " + cfg.host + ":" + cfg.port +
      "; chain=" + cfg.chainId + "; factory=" + cfg.factory + "\n");
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "CONFIGURATION_ERROR";
    process.stderr.write("Commerce API did not start: " + message + "\n");
    process.exitCode = 1;
  });
}
