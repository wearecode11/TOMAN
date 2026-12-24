import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify as verifySignature } from "node:crypto";
import { z } from "zod";
import {
  ClientFactory,
  ClientFactoryOptions,
  JsonRpcTransportFactory
} from "@a2a-js/sdk/client";
import {
  Role, TaskState, verifyAgentCardSignature, canonicalizeAgentCard,
  type AgentCard, type SendMessageRequest, type GetTaskRequest, type CancelTaskRequest,
  type TaskPushNotificationConfig
} from "@a2a-js/sdk";
import type {
  AgentStore,
  RemoteA2ACallbackCommitInput,
  RemoteA2ACallbackCredentialRotationCommitInput,
  RemoteA2ACallbackCredentialRotationStatusCommitInput,
  RemoteA2AMandateRevocationCommitInput,
  RemoteA2ATaskSyncCommitInput
} from "./store.ts";
import type { Principal } from "./types.ts";
import { safeRemoteA2AFetch } from "./a2a-safe-transport.ts";

const remoteAcceptancePublicKeySchema = z.object({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  y: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
}).strict();

const remoteAcceptanceEnvelopeSchema = z.object({
  algorithm: z.literal("ECDSA-P256-SHA256"),
  keyId: z.string().regex(/^[0-9a-f]{64}$/),
  signature: z.string().regex(/^[A-Za-z0-9_-]{80,100}$/),
  decision: z.enum(["accept", "reject"]),
  decidedAt: z.string().min(20).max(40)
}).strict();

const remoteAgentSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9._-]{3,80}$/),
  tenantId: z.string().min(1).max(128),
  name: z.string().min(2).max(160),
  baseUrl: z.string().url(),
  tokenEnv: z.string().regex(/^AGENT_REMOTE_A2A_TOKEN_[A-Z0-9_]{2,80}$/),
  enabled: z.boolean().default(true),
  allowedSkills: z.array(z.string().min(1).max(128)).max(50).default([]),
  mandateAcceptancePublicKeyJwk: remoteAcceptancePublicKeySchema.optional(),
  mandateAcceptanceRequired: z.boolean().default(false),
  agentCardVerificationPublicKeyJwk: remoteAcceptancePublicKeySchema.optional(),
  agentCardVerificationKeyId: z.string().min(1).max(128).optional(),
  agentCardSignatureRequired: z.boolean().default(false)
}).superRefine((entry, context) => {
  if (entry.mandateAcceptanceRequired && !entry.mandateAcceptancePublicKeyJwk) {
    context.addIssue({ code: "custom", message: "Required A2A mandate acceptance needs a pinned counterparty public key" });
  }
  if (entry.agentCardSignatureRequired && !entry.agentCardVerificationPublicKeyJwk) {
    context.addIssue({ code: "custom", message: "Required A2A Agent Card signature needs a pinned verification public key" });
  }
  if (entry.agentCardVerificationKeyId && !entry.agentCardVerificationPublicKeyJwk) {
    context.addIssue({ code: "custom", message: "A2A Agent Card key ID requires a pinned verification public key" });
  }
  const url = new URL(entry.baseUrl);
  if (url.username || url.password || url.hash) {
    context.addIssue({ code: "custom", message: "A2A URL must not include credentials or a fragment" });
  }
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
    context.addIssue({ code: "custom", message: "A2A endpoints must use HTTPS except local development" });
  }
});

type RemoteAgent = z.infer<typeof remoteAgentSchema>;

type TenantA2ARegistrationRecord = {
  id: string;
  tenantId: string;
  name: string;
  baseUrl: string;
  tokenEnv: string;
  allowedSkills: string[];
  mandateAcceptancePublicKeyJwk: z.infer<typeof remoteAcceptancePublicKeySchema>;
  mandateAcceptanceRequired: true;
  agentCardVerificationPublicKeyJwk: z.infer<typeof remoteAcceptancePublicKeySchema>;
  agentCardVerificationKeyId?: string;
  agentCardSignatureRequired: true;
  enabled: boolean;
  status: "registered_not_activated" | "active" | "removed";
};

/**
 * Adds a bounded, same-origin authenticated transport for outbound A2A calls.
 * A timeout is surfaced distinctly; callers must not blindly retry SendMessage
 * because the remote side may have accepted the message before the response was lost.
 */
export type RemoteA2ATransport = (
  input: RequestInfo | URL,
  init: RequestInit,
  token: string,
  timeoutMs: number
) => Promise<Response>;

export function createRemoteA2AAuthenticatedFetch(
  expectedOrigin: string,
  token: string,
  timeoutMs = 30_000,
  transport: RemoteA2ATransport = safeRemoteA2AFetch
): typeof fetch {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw new Error("INVALID_REMOTE_A2A_TIMEOUT");
  }
  const origin = new URL(expectedOrigin).origin;
  return async (input, init = {}) => {
    const request = new Request(input, init);
    if (new URL(request.url).origin !== origin) {
      throw new Error("REMOTE_A2A_CROSS_ORIGIN_REQUEST_BLOCKED");
    }
    const callerSignal = request.signal;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([callerSignal, timeoutSignal]);
    try {
      return await transport(request, { signal, redirect: "error" }, token, timeoutMs);
    } catch (error) {
      if (timeoutSignal.aborted && !callerSignal.aborted) {
        throw new Error("REMOTE_A2A_REQUEST_TIMEOUT", { cause: error });
      }
      throw error;
    }
  };
}

export interface A2ADelegationMandate {
  purpose: string;
  dataClasses: Array<"public" | "business_confidential" | "personal_data">;
  allowedOutputs: Array<"analysis" | "draft" | "structured_data" | "status_updates">;
  expiresAt: string;
  maxOutputCharacters: number;
  nonDelegableActions: readonly [
    "payments", "asset_transfers", "contract_signatures",
    "government_filings", "blockchain_transactions", "binding_legal_decisions"
  ];
}

const mandateInputSchema = z.object({
  purpose: z.string().trim().min(2).max(500),
  dataClasses: z.array(z.enum(["public", "business_confidential", "personal_data"])).min(1).max(3),
  allowedOutputs: z.array(z.enum(["analysis", "draft", "structured_data", "status_updates"])).min(1).max(4),
  expiresAt: z.string().min(20).max(40),
  maxOutputCharacters: z.number().int().min(500).max(32_000).default(12_000)
}).strict();

const NON_DELEGABLE_ACTIONS = [
  "payments", "asset_transfers", "contract_signatures",
  "government_filings", "blockchain_transactions", "binding_legal_decisions"
] as const;

function normalizeMandate(input: unknown, now = Date.now()): A2ADelegationMandate {
  const parsed = mandateInputSchema.parse(input);
  const expiry = Date.parse(parsed.expiresAt);
  if (!Number.isFinite(expiry) || expiry < now + 60_000 || expiry > now + 7 * 24 * 60 * 60_000) {
    throw new Error("A2A_MANDATE_EXPIRY_OUT_OF_RANGE");
  }
  if (new Set(parsed.dataClasses).size !== parsed.dataClasses.length ||
      new Set(parsed.allowedOutputs).size !== parsed.allowedOutputs.length) {
    throw new Error("A2A_MANDATE_DUPLICATE_SCOPE");
  }
  return {
    ...parsed,
    expiresAt: new Date(expiry).toISOString(),
    nonDelegableActions: NON_DELEGABLE_ACTIONS
  };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().map((key) => JSON.stringify(key) + ":" + stableJson(record[key])).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

type DelegationState =
  | "submitted" | "working" | "input_required" | "completed"
  | "canceled" | "failed" | "rejected" | "unknown" | "message";

interface RemoteA2AAgentCard {
  skills: Array<{ id: string; name: string }>;
  capabilities?: { pushNotifications?: boolean | undefined } | undefined;
  supportedInterfaces?: Array<{ url: string; protocolBinding?: string; protocolVersion?: string; tenant?: string }>;
  signatures?: Array<{ protected: string; signature: string; header?: unknown }>;
}

interface RemoteA2AClientLike {
  getAgentCard(): Promise<RemoteA2AAgentCard>;
  sendMessage(request: SendMessageRequest): Promise<unknown>;
  getTask(request: GetTaskRequest): Promise<unknown>;
  cancelTask(request: CancelTaskRequest): Promise<unknown>;
  createTaskPushNotificationConfig?: ((request: TaskPushNotificationConfig) => Promise<unknown>) | undefined;
  deleteTaskPushNotificationConfig?: ((request: { tenant: string; id: string; taskId: string }) => Promise<void>) | undefined;
}

export interface RemoteAgentSummary {
  id: string;
  name: string;
  baseUrl: string;
  enabled: boolean;
  allowedSkills: string[];
  mandateAcceptanceConfigured: boolean;
  mandateAcceptanceRequired: boolean;
  agentCardVerificationConfigured: boolean;
  agentCardSignatureRequired: boolean;
}

export interface RemoteA2AAgentCardVerification {
  algorithm: "A2A-JWS";
  keyId: string;
  endpoint: string;
  signedPayloadDigest: string;
  verifiedAt: string;
}

export interface RemoteA2ACounterpartyAcceptance {
  algorithm: "ECDSA-P256-SHA256";
  keyId: string;
  signature: string;
  decision: "accept" | "reject";
  decidedAt: string;
  signedPayloadDigest: string;
}

export interface RemoteA2ACounterpartyChallenge {
  nonce: string;
  issuedAt: string;
  expiresAt: string;
}

export type RemoteA2ACounterpartyAcceptanceStatus =
  | "accepted" | "rejected" | "not_configured" | "missing" | "invalid";

export interface RemoteA2ADelegationRecord {
  id: string;
  tenantId: string;
  ownerId: string;
  integrationId: string;
  remoteAgentName: string;
  remoteTaskId: string;
  remoteContextId: string;
  resourceType: "task" | "message";
  state: string;
  stateCategory: DelegationState;
  taskDigest: string;
  mandate?: A2ADelegationMandate;
  mandateDigest?: string;
  mandateStatus?: "owner_signed" | "owner_confirmed_local_policy" | "expired" | "revoked";
  mandateSignature?: {
    algorithm: "ECDSA-P256-SHA256";
    keyId: string;
    nonce: string;
    signature: string;
    signedAt: string;
    signedPayloadDigest: string;
  };
  counterpartyAcceptanceRequired?: boolean;
  counterpartyAcceptanceStatus?: RemoteA2ACounterpartyAcceptanceStatus;
  counterpartyAcceptance?: RemoteA2ACounterpartyAcceptance;
  counterpartyAcceptanceChallenge?: RemoteA2ACounterpartyChallenge;
  agentCardVerification?: RemoteA2AAgentCardVerification;
  mandateRevocation?: {
    algorithm: "ECDSA-P256-SHA256";
    keyId: string;
    signature: string;
    revokedAt: string;
    signedPayloadDigest: string;
  };
  revokedAt?: string;
  outputText: string[];
  trust: "untrusted_external_agent_content";
  sharingConsent: "explicitly_confirmed";
  pushNotifications?: "configured" | "unsupported" | "not_configured" | "failed" | "revoked";
  callbackId?: string;
  callbackConfigured?: boolean;
  callbackCredentialVersion?: number;
  callbackCredentialStatus?: "active" | "revoked";
  callbackCredentialRotatedAt?: string;
  remoteEventTimestamp?: string;
  lastCallbackAt?: string;
  createdAt: string;
  updatedAt: string;
  lastSyncedAt?: string;
}

interface RemoteA2ACallbackRoute {
  id: string;
  tenantId: string;
  ownerId: string;
  integrationId: string;
  delegationId: string;
  remoteTaskId: string;
  tokenHash: string;
  credentialVersion?: number;
  credentialStatus?: "active" | "revoked";
  rotatedAt?: string;
  expiresAt: string;
}

export interface RemoteA2ASubmissionAttemptRecord {
  id: string;
  tenantId: string;
  ownerId: string;
  integrationId: string;
  messageId: string;
  taskDigest: string;
  mandateDigest: string;
  status: "submission_unknown" | "remote_responded" | "submitted";
  createdAt: string;
  updatedAt: string;
  remoteTaskId?: string;
  delegationId?: string;
  lastErrorCode?: "REMOTE_A2A_REQUEST_TIMEOUT" | "REMOTE_A2A_TRANSPORT_ERROR";
}

export interface RemoteA2ACallbackResult {
  status: "applied" | "stale" | "duplicate" | "revoked" | "credential_rotated";
  delegationId: string;
  eventType: string;
}

interface A2AOwnerSigningKeyRecord {
  id: "active";
  tenantId: string;
  ownerId: string;
  keyId: string;
  algorithm: "ECDSA-P256-SHA256";
  publicKeyJwk: { kty: "EC"; crv: "P-256"; x: string; y: string };
  createdAt: string;
}

interface A2AOwnerKeyChallengeRecord {
  id: string;
  tenantId: string;
  ownerId: string;
  nonce: string;
  message: string;
  createdAt: string;
  expiresAt: string;
  usedAt?: string;
  purpose?: "registration" | "rotation";
  previousKeyId?: string;
  proposedPublicKeyJwk?: { kty: "EC"; crv: "P-256"; x: string; y: string };
}

const ownerPublicJwkSchema = z.object({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  y: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
});

function ecdsaRawSignatureToDer(encoded: string): Buffer {
  if (!/^[A-Za-z0-9_-]{80,100}$/.test(encoded)) throw new Error("INVALID_A2A_OWNER_SIGNATURE");
  const raw = Buffer.from(encoded, "base64url");
  if (raw.length !== 64) throw new Error("INVALID_A2A_OWNER_SIGNATURE");
  const toInteger = (part: Buffer): Buffer => {
    let offset = 0;
    while (offset < part.length - 1 && part[offset] === 0) offset += 1;
    let value = part.subarray(offset);
    if ((value[0]! & 0x80) !== 0) value = Buffer.concat([Buffer.from([0]), value]);
    return Buffer.concat([Buffer.from([0x02, value.length]), value]);
  };
  const r = toInteger(raw.subarray(0, 32));
  const s = toInteger(raw.subarray(32, 64));
  const body = Buffer.concat([r, s]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

function verifyOwnerSignature(
  publicKeyJwk: A2AOwnerSigningKeyRecord["publicKeyJwk"],
  message: string,
  signature: string
): boolean {
  try {
    const key = createPublicKey({
      key: publicKeyJwk as unknown as import("node:crypto").JsonWebKey,
      format: "jwk"
    });
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
      throw new Error("INVALID_A2A_OWNER_PUBLIC_KEY");
    }
    return verifySignature("sha256", Buffer.from(message, "utf8"), key, ecdsaRawSignatureToDer(signature));
  } catch (error) {
    if (error instanceof Error && error.message === "INVALID_A2A_OWNER_SIGNATURE") throw error;
    if (error instanceof Error && error.message === "INVALID_A2A_OWNER_PUBLIC_KEY") throw error;
    throw new Error("INVALID_A2A_OWNER_PUBLIC_KEY");
  }
}

function ownerKeyId(publicKeyJwk: A2AOwnerSigningKeyRecord["publicKeyJwk"]): string {
  return createHash("sha256").update(stableJson({
    kty: publicKeyJwk.kty, crv: publicKeyJwk.crv, x: publicKeyJwk.x, y: publicKeyJwk.y
  })).digest("hex");
}

function ownerKeyChallengeMessage(input: {
  tenantId: string; ownerId: string; challengeId: string; nonce: string; expiresAt: string;
}): string {
  return [
    "TOMAN-A2A-OWNER-KEY-REGISTRATION",
    "v1",
    input.tenantId,
    input.ownerId,
    input.challengeId,
    input.nonce,
    input.expiresAt
  ].join("\n");
}

export interface DelegationResult extends RemoteA2ADelegationRecord {
  delegationId: string;
}

type RemoteA2AClientBuilder = (
  agent: RemoteAgent,
  token: string
) => Promise<RemoteA2AClientLike>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function normalizedA2AEndpoint(value: string): string {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("REMOTE_A2A_AGENT_CARD_ENDPOINT_INVALID");
  }
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
    throw new Error("REMOTE_A2A_AGENT_CARD_ENDPOINT_INVALID");
  }
  const pathname = url.pathname.replace(/\/+$/, "");
  return url.origin + pathname;
}

async function verifyPinnedAgentCard(
  agent: RemoteAgent,
  card: RemoteA2AAgentCard
): Promise<RemoteA2AAgentCardVerification | undefined> {
  const pinnedJwk = agent.agentCardVerificationPublicKeyJwk;
  if (!pinnedJwk) {
    if (agent.agentCardSignatureRequired) throw new Error("REMOTE_A2A_AGENT_CARD_PIN_REQUIRED");
    return undefined;
  }

  const configuredEndpoint = normalizedA2AEndpoint(agent.baseUrl);
  const declaredEndpoints = (card.supportedInterfaces ?? [])
    .map((item) => item.url)
    .filter((value): value is string => typeof value === "string")
    .map((value) => normalizedA2AEndpoint(value));
  if (!declaredEndpoints.includes(configuredEndpoint)) {
    throw new Error("REMOTE_A2A_AGENT_CARD_ENDPOINT_MISMATCH");
  }
  if (!card.signatures?.length) throw new Error("REMOTE_A2A_AGENT_CARD_SIGNATURE_MISSING");

  const pinnedKeyId = agent.agentCardVerificationKeyId ??
    ownerKeyId(pinnedJwk as A2AOwnerSigningKeyRecord["publicKeyJwk"]);
  const publicKey = createPublicKey({
    key: pinnedJwk as unknown as import("node:crypto").JsonWebKey,
    format: "jwk"
  });
  if (publicKey.asymmetricKeyType !== "ec" ||
      publicKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("REMOTE_A2A_AGENT_CARD_PINNED_KEY_INVALID");
  }

  // Verify with the locally pinned key only. The remote JKU hint is never fetched.
  const verifier = verifyAgentCardSignature(async (kid: string, _jku?: string) => {
    if (kid !== pinnedKeyId) throw new Error("REMOTE_A2A_AGENT_CARD_KEY_ID_MISMATCH");
    return publicKey;
  });
  await verifier(card as unknown as AgentCard);
  const canonicalPayload = canonicalizeAgentCard(card as unknown as AgentCard);
  return {
    algorithm: "A2A-JWS",
    keyId: pinnedKeyId,
    endpoint: configuredEndpoint,
    signedPayloadDigest: createHash("sha256").update(canonicalPayload).digest("hex"),
    verifiedAt: new Date().toISOString()
  };
}

function findCounterpartyAcceptance(response: unknown): { found: boolean; value?: unknown } {
  if (!isRecord(response)) return { found: false };
  const candidates: unknown[] = [];
  if ("tomanMandateAcceptance" in response) candidates.push(response.tomanMandateAcceptance);
  if (isRecord(response.metadata) && "tomanMandateAcceptance" in response.metadata) {
    candidates.push(response.metadata.tomanMandateAcceptance);
  }
  if (isRecord(response.status) && isRecord(response.status.message) &&
      isRecord(response.status.message.metadata) &&
      "tomanMandateAcceptance" in response.status.message.metadata) {
    candidates.push(response.status.message.metadata.tomanMandateAcceptance);
  }
  if (isRecord(response.message) && isRecord(response.message.metadata) &&
      "tomanMandateAcceptance" in response.message.metadata) {
    candidates.push(response.message.metadata.tomanMandateAcceptance);
  }
  return candidates.length ? { found: true, value: candidates[0] } : { found: false };
}

function counterpartyDecisionMessage(input: {
  agent: RemoteAgent;
  tenantId: string;
  ownerId: string;
  remoteTaskId: string;
  taskDigest: string;
  mandateDigest: string;
  challengeNonce: string;
  ownerMandateSignature: NonNullable<RemoteA2ADelegationRecord["mandateSignature"]>;
  decision: "accept" | "reject";
  decidedAt: string;
}): string {
  const ownerMandateSignatureDigest = createHash("sha256")
    .update(stableJson(input.ownerMandateSignature)).digest("hex");
  return stableJson({
    domain: "TOMAN-A2A-MANDATE-DECISION-V1",
    protocolVersion: 1,
    decision: input.decision,
    remoteAgentId: input.agent.id,
    remoteAgentBaseUrl: input.agent.baseUrl,
    tenantId: input.tenantId,
    ownerId: input.ownerId,
    remoteTaskId: input.remoteTaskId,
    taskDigest: input.taskDigest,
    mandateDigest: input.mandateDigest,
    challengeNonce: input.challengeNonce,
    ownerMandateSignatureDigest,
    decidedAt: input.decidedAt
  });
}

function verifyCounterpartyAcceptance(input: {
  agent: RemoteAgent;
  tenantId: string;
  ownerId: string;
  remoteTaskId: string;
  taskDigest: string;
  mandateDigest: string;
  ownerMandateSignature: NonNullable<RemoteA2ADelegationRecord["mandateSignature"]>;
  challenge: RemoteA2ACounterpartyChallenge | undefined;
  response: unknown;
  now?: number;
}): {
  required: boolean;
  status: RemoteA2ACounterpartyAcceptanceStatus;
  proof?: RemoteA2ACounterpartyAcceptance;
} {
  const required = input.agent.mandateAcceptanceRequired;
  const pinnedKey = input.agent.mandateAcceptancePublicKeyJwk;
  if (!pinnedKey) return { required, status: "not_configured" };
  if (!input.challenge || !/^[A-Za-z0-9_-]{43}$/.test(input.challenge.nonce)) {
    return { required, status: "invalid" };
  }
  const envelope = findCounterpartyAcceptance(input.response);
  if (!envelope.found) return { required, status: "missing" };
  const parsed = remoteAcceptanceEnvelopeSchema.safeParse(envelope.value);
  if (!parsed.success) return { required, status: "invalid" };

  const decidedTime = Date.parse(parsed.data.decidedAt);
  const issuedTime = Date.parse(input.challenge.issuedAt);
  const expiresTime = Date.parse(input.challenge.expiresAt);
  const now = input.now ?? Date.now();
  if (!Number.isFinite(decidedTime) || !Number.isFinite(issuedTime) ||
      !Number.isFinite(expiresTime) || expiresTime <= issuedTime ||
      expiresTime - issuedTime > 5 * 60_000 || decidedTime < issuedTime - 30_000 ||
      decidedTime > expiresTime || now > expiresTime + 60_000 || decidedTime > now + 60_000) {
    return { required, status: "invalid" };
  }
  const decidedAt = new Date(decidedTime).toISOString();
  const expectedKeyId = ownerKeyId(pinnedKey as A2AOwnerSigningKeyRecord["publicKeyJwk"]);
  if (parsed.data.keyId !== expectedKeyId) return { required, status: "invalid" };
  const signedMessage = counterpartyDecisionMessage({
    agent: input.agent,
    tenantId: input.tenantId,
    ownerId: input.ownerId,
    remoteTaskId: input.remoteTaskId,
    taskDigest: input.taskDigest,
    mandateDigest: input.mandateDigest,
    challengeNonce: input.challenge.nonce,
    ownerMandateSignature: input.ownerMandateSignature,
    decision: parsed.data.decision,
    decidedAt
  });
  try {
    if (!verifyOwnerSignature(
      pinnedKey as A2AOwnerSigningKeyRecord["publicKeyJwk"],
      signedMessage,
      parsed.data.signature
    )) return { required, status: "invalid" };
  } catch {
    return { required, status: "invalid" };
  }
  const proof: RemoteA2ACounterpartyAcceptance = {
    algorithm: "ECDSA-P256-SHA256",
    keyId: expectedKeyId,
    signature: parsed.data.signature,
    decision: parsed.data.decision,
    decidedAt,
    signedPayloadDigest: createHash("sha256").update(signedMessage).digest("hex")
  };
  return {
    required,
    status: parsed.data.decision === "accept" ? "accepted" : "rejected",
    proof
  };
}

function collectText(result: unknown, maximumCharacters = 32_000): string[] {
  if (!isRecord(result)) return [];
  type TextPart = { text?: string; content?: { $case?: string; value?: string } };
  type PartsRecord = { parts?: TextPart[] };
  const collections: PartsRecord[] = [];
  if ("messageId" in result && "parts" in result) collections.push(result as PartsRecord);
  if ("parts" in result) collections.push(result as PartsRecord);
  if (isRecord(result.artifact) && Array.isArray(result.artifact.parts)) {
    collections.push(result.artifact as PartsRecord);
  }
  if (Array.isArray(result.artifacts)) collections.push(...result.artifacts as PartsRecord[]);
  if (Array.isArray(result.history)) collections.push(...result.history as PartsRecord[]);
  const output: string[] = [];
  let remaining = Math.max(0, Math.min(32_000, maximumCharacters));
  for (const item of collections) {
    for (const part of item.parts ?? []) {
      const rawText = typeof part.text === "string"
        ? part.text
        : part.content?.$case === "text" && typeof part.content.value === "string"
          ? part.content.value
          : undefined;
      if (rawText === undefined || remaining <= 0) continue;
      const value = rawText.slice(0, Math.min(8_000, remaining));
      if (value) output.push(value);
      remaining -= value.length;
    }
  }
  return output;
}

function stateName(result: unknown): string {
  if (!isRecord(result) || !isRecord(result.status)) return "message";
  const state = result.status.state;
  if (typeof state === "string" && state.startsWith("TASK_STATE_")) return state;
  if (typeof state !== "number") return "message";
  const found = Object.entries(TaskState).find(([key, value]) =>
    key.startsWith("TASK_STATE_") && value === state
  );
  return found?.[0] ?? String(state);
}

function stateCategory(state: string): DelegationState {
  const normalized = state.toUpperCase();
  if (normalized.includes("SUBMITTED")) return "submitted";
  if (normalized.includes("WORKING")) return "working";
  if (normalized.includes("INPUT_REQUIRED") || normalized.includes("AUTH_REQUIRED")) return "input_required";
  if (normalized.includes("COMPLETED")) return "completed";
  if (normalized.includes("CANCELED") || normalized.includes("CANCELLED")) return "canceled";
  if (normalized.includes("FAILED")) return "failed";
  if (normalized.includes("REJECTED")) return "rejected";
  if (normalized === "MESSAGE") return "message";
  return "unknown";
}

function taskResource(result: unknown): { id: string; contextId: string; resourceType: "task" | "message" } {
  if (!isRecord(result)) throw new Error("REMOTE_A2A_INVALID_RESPONSE");
  if (typeof result.id === "string" && isRecord(result.status)) {
    return {
      id: result.id,
      contextId: typeof result.contextId === "string" ? result.contextId : "",
      resourceType: "task"
    };
  }
  if (typeof result.messageId === "string") {
    return {
      id: result.messageId,
      contextId: typeof result.contextId === "string" ? result.contextId : "",
      resourceType: "message"
    };
  }
  throw new Error("REMOTE_A2A_RESPONSE_HAS_NO_TASK_OR_MESSAGE_ID");
}

function taskDigest(value: { integrationId: string; skillId?: string; task: string }): string {
  return createHash("sha256").update(JSON.stringify({
    integrationId: value.integrationId,
    skillId: value.skillId ?? null,
    task: value.task
  })).digest("hex");
}

function assertRemoteTaskIdentity(value: unknown, expectedId: string): void {
  const resource = taskResource(value);
  if (resource.resourceType !== "task" || resource.id !== expectedId) {
    throw new Error("REMOTE_A2A_TASK_ID_MISMATCH");
  }
}

type ParsedA2APushEvent = {
  eventType: "task" | "message" | "statusUpdate" | "artifactUpdate";
  taskId: string;
  state?: string;
  timestamp?: string;
  outputText?: string[];
  appendOutputText?: boolean;
};

function parseA2APushEvent(body: unknown, maximumCharacters: number): ParsedA2APushEvent {
  if (!isRecord(body)) throw new Error("A2A_CALLBACK_INVALID_PAYLOAD");
  let value: unknown = isRecord(body.payload) ? body.payload : body;
  if (!isRecord(value)) throw new Error("A2A_CALLBACK_INVALID_PAYLOAD");

  let caseName: string | undefined;
  if (typeof value.$case === "string" && "value" in value) {
    caseName = value.$case;
    value = value.value;
  } else {
    const wireRecord = value;
    const wireCases = ["task", "message", "statusUpdate", "artifactUpdate"]
      .filter((name) => Object.prototype.hasOwnProperty.call(wireRecord, name));
    if (wireCases.length > 1) throw new Error("A2A_CALLBACK_INVALID_ONEOF");
    if (wireCases.length === 1) {
      caseName = wireCases[0];
      value = wireRecord[caseName!];
    }
  }
  if (!isRecord(value)) throw new Error("A2A_CALLBACK_INVALID_PAYLOAD");

  if (caseName === "task" || (caseName === undefined && typeof value.id === "string" && isRecord(value.status))) {
    const task = value;
    if (typeof task.id !== "string" || !isRecord(task.status)) throw new Error("A2A_CALLBACK_INVALID_TASK");
    const timestamp = typeof task.status.timestamp === "string" ? task.status.timestamp : undefined;
    return {
      eventType: "task",
      taskId: task.id,
      state: stateName(task),
      ...(timestamp ? { timestamp } : {}),
      outputText: collectText(task, maximumCharacters)
    };
  }
  if (caseName === "statusUpdate" || (caseName === undefined && typeof value.taskId === "string" && isRecord(value.status))) {
    const event = value;
    if (typeof event.taskId !== "string" || !isRecord(event.status)) throw new Error("A2A_CALLBACK_INVALID_STATUS");
    const timestamp = typeof event.status.timestamp === "string" ? event.status.timestamp : undefined;
    return {
      eventType: "statusUpdate",
      taskId: event.taskId,
      state: stateName({ status: event.status }),
      ...(timestamp ? { timestamp } : {})
    };
  }
  if (caseName === "artifactUpdate" || (caseName === undefined && typeof value.taskId === "string" && isRecord(value.artifact))) {
    const event = value;
    if (typeof event.taskId !== "string" || !isRecord(event.artifact)) throw new Error("A2A_CALLBACK_INVALID_ARTIFACT");
    return {
      eventType: "artifactUpdate",
      taskId: event.taskId,
      outputText: collectText({ artifact: event.artifact }, maximumCharacters),
      ...(event.append === true ? { appendOutputText: true } : {})
    };
  }
  if (caseName === "message") {
    const message = value;
    if (typeof message.taskId !== "string" || !message.taskId) {
      throw new Error("A2A_CALLBACK_MESSAGE_WITHOUT_TASK_ID");
    }
    return {
      eventType: "message",
      taskId: message.taskId,
      outputText: collectText(message, maximumCharacters)
    };
  }
  throw new Error("A2A_CALLBACK_EVENT_UNSUPPORTED");
}

export class RemoteA2AService {
  private readonly agents: RemoteAgent[];

  constructor(
    rawRegistry: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly store: AgentStore,
    private readonly clientBuilder?: RemoteA2AClientBuilder
  ) {
    if (!rawRegistry.trim()) {
      this.agents = [];
      return;
    }
    const decoded: unknown = JSON.parse(rawRegistry);
    if (!Array.isArray(decoded)) throw new Error("AGENT_REMOTE_A2A_REGISTRY_JSON must be a JSON array");
    const parsed = decoded.map((entry) => remoteAgentSchema.parse(entry));
    const unique = new Set<string>();
    for (const agent of parsed) {
      const key = `${agent.tenantId}:${agent.id}`;
      if (unique.has(key)) throw new Error(`Duplicate remote A2A agent: ${key}`);
      unique.add(key);
    }
    this.agents = parsed;
  }

  async list(actor: Principal): Promise<RemoteAgentSummary[]> {
    if (!actor.scopes.includes("a2a:read")) throw new Error("INSUFFICIENT_SCOPE:a2a:read");
    const staticAgents = this.agents.filter((agent) => agent.tenantId === actor.tenantId);
    const staticIds = new Set(staticAgents.map((agent) => agent.id));
    const dynamicRecords = await this.store.list<TenantA2ARegistrationRecord>(
      actor.tenantId, "__tenant_a2a_registry__", "tenant-a2a-registration"
    );
    const dynamicAgents = dynamicRecords
      .filter((record) => record.tenantId === actor.tenantId && record.status !== "removed" && !staticIds.has(record.id))
      .map((record) => this.parseDynamicAgent(record));
    return [...staticAgents, ...dynamicAgents].map(({
      id, name, baseUrl, enabled, allowedSkills,
      mandateAcceptancePublicKeyJwk, mandateAcceptanceRequired,
      agentCardVerificationPublicKeyJwk, agentCardSignatureRequired
    }) => ({
      id, name, baseUrl, enabled, allowedSkills,
      mandateAcceptanceConfigured: Boolean(mandateAcceptancePublicKeyJwk),
      mandateAcceptanceRequired,
      agentCardVerificationConfigured: Boolean(agentCardVerificationPublicKeyJwk),
      agentCardSignatureRequired
    }));
  }

  async getOwnerSigningKey(actor: Principal): Promise<{
    configured: boolean;
    tenantId: string;
    ownerId: string;
    keyId?: string;
    algorithm?: "ECDSA-P256-SHA256";
    createdAt?: string;
  }> {
    if (!actor.scopes.includes("a2a:read")) throw new Error("INSUFFICIENT_SCOPE:a2a:read");
    const key = await this.store.get<A2AOwnerSigningKeyRecord>(
      actor.tenantId, actor.subject, "a2a-owner-signing-key", "active"
    );
    if (!key || key.tenantId !== actor.tenantId || key.ownerId !== actor.subject) {
      return { configured: false, tenantId: actor.tenantId, ownerId: actor.subject };
    }
    return {
      configured: true,
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      keyId: key.keyId,
      algorithm: key.algorithm,
      createdAt: key.createdAt
    };
  }

  async preflight(actor: Principal, integrationId: string) {
    if (!actor.scopes.includes("a2a:read")) throw new Error("INSUFFICIENT_SCOPE:a2a:read");
    const agent = await this.findAgent(actor, integrationId);
    return this.preflightAgent(agent);
  }

  async preflightRegistered(actor: Principal, integrationId: string) {
    if (!actor.scopes.includes("a2a:admin") && !actor.roles.includes("tenant_admin")) {
      throw new Error("A2A_TENANT_ADMIN_REQUIRED");
    }
    const record = await this.store.get<TenantA2ARegistrationRecord>(
      actor.tenantId, "__tenant_a2a_registry__", "tenant-a2a-registration", integrationId
    );
    if (!record || record.tenantId !== actor.tenantId || record.id !== integrationId ||
        record.status === "removed") {
      throw new Error("A2A_REGISTRY_ENTRY_NOT_FOUND");
    }
    // Preflight is read-only: it deliberately does not change enabled/status.
    return this.preflightAgent(this.parseDynamicAgent(record));
  }

  private async preflightAgent(agent: RemoteAgent) {
    const checkedAt = new Date().toISOString();
    const blockers: string[] = [];
    const warnings: string[] = [];
    const tokenConfigured = Boolean(this.env[agent.tokenEnv]?.trim());
    const acceptanceConfigured = Boolean(agent.mandateAcceptanceRequired && agent.mandateAcceptancePublicKeyJwk);
    const cardPinConfigured = Boolean(agent.agentCardSignatureRequired && agent.agentCardVerificationPublicKeyJwk);
    let callbackIngress: "https_configured" | "not_configured" | "invalid" = "not_configured";
    try {
      callbackIngress = this.callbackBaseUrl() ? "https_configured" : "not_configured";
    } catch {
      callbackIngress = "invalid";
    }
    if (!tokenConfigured) blockers.push("REMOTE_AGENT_CREDENTIAL_MISSING");
    if (!acceptanceConfigured) blockers.push("SIGNED_MANDATE_ACCEPTANCE_NOT_ENFORCED");
    if (!cardPinConfigured) blockers.push("SIGNED_AGENT_CARD_NOT_ENFORCED");
    if (callbackIngress === "not_configured") warnings.push("CALLBACK_INGRESS_NOT_CONFIGURED_POLLING_ONLY");
    if (callbackIngress === "invalid") blockers.push("CALLBACK_INGRESS_CONFIGURATION_INVALID");

    if (!tokenConfigured) {
      return {
        integrationId: agent.id, checkedAt, ready: false, remoteCardRetrieved: false,
        agentCardSignature: "unreachable",
        mandateAcceptance: agent.mandateAcceptanceRequired ? "missing_key" : "not_required",
        pushNotifications: "unknown", callbackIngress, publishedSkills: [], blockers, warnings
      };
    }

    let remoteCardRetrieved = false;
    let agentCardSignature: "verified" | "not_configured" | "invalid" | "unreachable" = "unreachable";
    let pushNotifications: "supported" | "unsupported" | "unknown" = "unknown";
    let publishedSkills: string[] = [];
    try {
      const client = await this.createClient(agent);
      const card = await client.getAgentCard();
      remoteCardRetrieved = true;
      publishedSkills = (card.skills ?? []).map((skill) => skill.id).filter((id) => typeof id === "string");
      pushNotifications = card.capabilities?.pushNotifications === true ? "supported" : "unsupported";
      if (agent.agentCardVerificationPublicKeyJwk) {
        await verifyPinnedAgentCard(agent, card);
        agentCardSignature = "verified";
      } else {
        agentCardSignature = "not_configured";
      }
      const published = new Set(publishedSkills);
      const missingRequiredSkills = agent.allowedSkills.filter((skill) => !published.has(skill));
      if (missingRequiredSkills.length > 0) {
        blockers.push("REMOTE_AGENT_REQUIRED_SKILLS_MISSING");
      }
    } catch {
      agentCardSignature = remoteCardRetrieved ? "invalid" : "unreachable";
      blockers.push(remoteCardRetrieved ? "REMOTE_AGENT_CARD_SIGNATURE_INVALID" : "REMOTE_AGENT_CARD_UNREACHABLE");
    }
    if (agentCardSignature !== "verified") {
      const code = "SIGNED_AGENT_CARD_VERIFICATION_REQUIRED";
      if (!blockers.includes(code)) blockers.push(code);
    }
    if (pushNotifications === "unsupported") warnings.push("REMOTE_AGENT_PUSH_UNSUPPORTED_POLLING_ONLY");
    return {
      integrationId: agent.id, checkedAt, ready: blockers.length === 0, remoteCardRetrieved,
      agentCardSignature,
      mandateAcceptance: acceptanceConfigured ? "required_and_pinned" :
        agent.mandateAcceptanceRequired ? "missing_key" : "not_required",
      pushNotifications, callbackIngress, publishedSkills: [...new Set(publishedSkills)].slice(0, 50),
      blockers: [...new Set(blockers)], warnings: [...new Set(warnings)]
    };
  }

  async createOwnerSigningHandoff(
    actor: Principal,
    input: {
      integrationId: string;
      task: string;
      mandate: unknown;
    }
  ): Promise<{ handoffToken: string; handoffId: string; expiresAt: string }> {
    if (!actor.scopes.includes("a2a:delegate")) throw new Error("INSUFFICIENT_SCOPE:a2a:delegate");
    const agent = await this.findAgent(actor, input.integrationId);
    if (input.task.trim().length < 2 || input.task.length > 12_000) {
      throw new Error("A2A_HANDOFF_TASK_INVALID");
    }
    const mandate = normalizeMandate(input.mandate);
    const now = new Date();
    const nowIso = now.toISOString();
    const previousHandoffs = await this.store.list<{
      id: string; tenantId: string; ownerId: string; integrationId: string;
      task?: string; taskDigest?: string; expiresAt: string; createdAt: string;
    }>(actor.tenantId, actor.subject, "a2a-delegation-handoff");
    for (const previous of previousHandoffs) {
      if (previous.task && Date.parse(previous.expiresAt) <= now.getTime()) {
        await this.store.put(actor.tenantId, actor.subject, "a2a-delegation-handoff", previous.id, {
          id: previous.id, tenantId: previous.tenantId, ownerId: previous.ownerId,
          integrationId: previous.integrationId, taskDigest: previous.taskDigest ??
            taskDigest({ integrationId: previous.integrationId, task: previous.task }),
          createdAt: previous.createdAt, expiresAt: previous.expiresAt, scrubbedAt: nowIso
        });
      }
    }
    const expiresAt = new Date(now.getTime() + 3 * 60_000).toISOString();
    const handoffToken = randomBytes(32).toString("base64url");
    const tokenDigest = createHash("sha256").update(handoffToken).digest("hex");
    const record = {
      id: tokenDigest,
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      integrationId: agent.id,
      task: input.task,
      taskDigest: taskDigest({ integrationId: agent.id, task: input.task }),
      mandate: {
        purpose: mandate.purpose,
        dataClasses: mandate.dataClasses,
        allowedOutputs: mandate.allowedOutputs,
        expiresAt: mandate.expiresAt,
        maxOutputCharacters: mandate.maxOutputCharacters
      },
      createdAt: now.toISOString(),
      expiresAt
    };
    const created = await this.store.putIfAbsent(
      actor.tenantId, actor.subject, "a2a-delegation-handoff", tokenDigest, record
    );
    if (!created) throw new Error("A2A_HANDOFF_TOKEN_COLLISION");
    await this.store.appendAudit({
      id: randomUUID(),
      tenantId: actor.tenantId,
      actorId: actor.subject,
      agentId: "remote-a2a",
      eventType: "a2a.delegation_handoff.created",
      targetId: tokenDigest,
      inputDigest: createHash("sha256").update(stableJson({
        integrationId: agent.id, task: input.task, mandate
      })).digest("hex"),
      outcome: "success",
      createdAt: now.toISOString()
    });
    return { handoffToken, handoffId: tokenDigest, expiresAt };
  }

  async consumeOwnerSigningHandoff(
    actor: Principal,
    handoffToken: string
  ): Promise<{
    handoffId: string;
    integrationId: string;
    task: string;
    mandate: {
      purpose: string;
      dataClasses: A2ADelegationMandate["dataClasses"];
      allowedOutputs: A2ADelegationMandate["allowedOutputs"];
      expiresAt: string;
      maxOutputCharacters: number;
    };
    expiresAt: string;
  }> {
    if (!actor.scopes.includes("a2a:delegate")) throw new Error("INSUFFICIENT_SCOPE:a2a:delegate");
    if (!/^[A-Za-z0-9_-]{43}$/.test(handoffToken)) throw new Error("A2A_HANDOFF_INVALID");
    const tokenDigest = createHash("sha256").update(handoffToken).digest("hex");
    const record = await this.store.get<{
      id: string; tenantId: string; ownerId: string; integrationId: string; task: string;
      taskDigest?: string; createdAt: string;
      mandate: {
        purpose: string; dataClasses: A2ADelegationMandate["dataClasses"];
        allowedOutputs: A2ADelegationMandate["allowedOutputs"];
        expiresAt: string; maxOutputCharacters: number;
      };
      expiresAt: string;
    }>(actor.tenantId, actor.subject, "a2a-delegation-handoff", tokenDigest);
    if (!record || record.id !== tokenDigest ||
        record.tenantId !== actor.tenantId || record.ownerId !== actor.subject) {
      throw new Error("A2A_HANDOFF_NOT_FOUND");
    }
    if (Date.parse(record.expiresAt) <= Date.now()) {
      await this.store.put(actor.tenantId, actor.subject, "a2a-delegation-handoff", tokenDigest, {
        id: tokenDigest, tenantId: record.tenantId, ownerId: record.ownerId,
        integrationId: record.integrationId,
        taskDigest: record.taskDigest ?? taskDigest({ integrationId: record.integrationId, task: record.task }),
        createdAt: record.createdAt, expiresAt: record.expiresAt, scrubbedAt: new Date().toISOString()
      });
      throw new Error("A2A_HANDOFF_EXPIRED");
    }
    await this.findAgent(actor, record.integrationId);
    const consumedAt = new Date().toISOString();
    const consumed = await this.store.putIfAbsent(
      actor.tenantId, actor.subject, "a2a-delegation-handoff-consumed", tokenDigest,
      { id: tokenDigest, tenantId: actor.tenantId, ownerId: actor.subject, consumedAt }
    );
    if (!consumed) throw new Error("A2A_HANDOFF_ALREADY_CONSUMED");
    await this.store.put(actor.tenantId, actor.subject, "a2a-delegation-handoff", tokenDigest, {
      id: tokenDigest, tenantId: record.tenantId, ownerId: record.ownerId,
      integrationId: record.integrationId, taskDigest: record.taskDigest ??
        taskDigest({ integrationId: record.integrationId, task: record.task }),
      createdAt: record.createdAt, expiresAt: record.expiresAt, consumedAt
    });
    await this.store.appendAudit({
      id: randomUUID(),
      tenantId: actor.tenantId,
      actorId: actor.subject,
      agentId: "remote-a2a",
      eventType: "a2a.delegation_handoff.consumed",
      targetId: tokenDigest,
      outcome: "success",
      createdAt: consumedAt
    });
    return {
      handoffId: tokenDigest,
      integrationId: record.integrationId,
      task: record.task,
      mandate: record.mandate,
      expiresAt: record.expiresAt
    };
  }

  async recordOwnerSigningHandoffResult(
    actor: Principal,
    handoffId: string,
    delegationId: string
  ): Promise<{ recorded: true; delegationId: string }> {
    if (!actor.scopes.includes("a2a:delegate")) throw new Error("INSUFFICIENT_SCOPE:a2a:delegate");
    if (!/^[0-9a-f]{64}$/.test(handoffId)) throw new Error("A2A_HANDOFF_INVALID");
    const handoff = await this.store.get<{
      id: string; tenantId: string; ownerId: string; integrationId: string; taskDigest: string;
      expiresAt: string;
    }>(actor.tenantId, actor.subject, "a2a-delegation-handoff", handoffId);
    if (!handoff || handoff.id !== handoffId ||
        handoff.tenantId !== actor.tenantId || handoff.ownerId !== actor.subject) {
      throw new Error("A2A_HANDOFF_NOT_FOUND");
    }
    const consumed = await this.store.get<{ id: string }>(
      actor.tenantId, actor.subject, "a2a-delegation-handoff-consumed", handoffId
    );
    if (!consumed) throw new Error("A2A_HANDOFF_NOT_CONSUMED");
    const delegation = await this.getTask(actor, delegationId);
    if (delegation.integrationId !== handoff.integrationId ||
        delegation.mandateStatus !== "owner_signed" || !delegation.mandateSignature) {
      throw new Error("A2A_HANDOFF_DELEGATION_MISMATCH");
    }
    const recordedAt = new Date().toISOString();
    const created = await this.store.putIfAbsent(
      actor.tenantId, actor.subject, "a2a-delegation-handoff-result", handoffId,
      { id: handoffId, tenantId: actor.tenantId, ownerId: actor.subject, delegationId, recordedAt }
    );
    if (!created) throw new Error("A2A_HANDOFF_RESULT_ALREADY_RECORDED");
    await this.store.appendAudit({
      id: randomUUID(),
      tenantId: actor.tenantId,
      actorId: actor.subject,
      agentId: "remote-a2a",
      eventType: "a2a.delegation_handoff.result_recorded",
      targetId: handoffId,
      inputDigest: createHash("sha256").update(delegationId).digest("hex"),
      outcome: "success",
      createdAt: recordedAt
    });
    return { recorded: true, delegationId };
  }

  async getOwnerSigningHandoffStatus(
    actor: Principal,
    handoffId: string
  ): Promise<{ status: "awaiting_owner_review" | "awaiting_delegation" | "submitted" | "expired"; expiresAt: string; delegationId?: string }> {
    if (!actor.scopes.includes("a2a:read")) throw new Error("INSUFFICIENT_SCOPE:a2a:read");
    if (!/^[0-9a-f]{64}$/.test(handoffId)) throw new Error("A2A_HANDOFF_INVALID");
    const handoff = await this.store.get<{ id: string; tenantId: string; ownerId: string; expiresAt: string }>(
      actor.tenantId, actor.subject, "a2a-delegation-handoff", handoffId
    );
    if (!handoff || handoff.id !== handoffId ||
        handoff.tenantId !== actor.tenantId || handoff.ownerId !== actor.subject) {
      throw new Error("A2A_HANDOFF_NOT_FOUND");
    }
    const result = await this.store.get<{ delegationId: string }>(
      actor.tenantId, actor.subject, "a2a-delegation-handoff-result", handoffId
    );
    if (result?.delegationId) {
      return { status: "submitted", expiresAt: handoff.expiresAt, delegationId: result.delegationId };
    }
    const consumed = await this.store.get<{ id: string }>(
      actor.tenantId, actor.subject, "a2a-delegation-handoff-consumed", handoffId
    );
    if (Date.parse(handoff.expiresAt) <= Date.now()) {
      return { status: "expired", expiresAt: handoff.expiresAt };
    }
    return {
      status: consumed ? "awaiting_delegation" : "awaiting_owner_review",
      expiresAt: handoff.expiresAt
    };
  }

  async createOwnerSigningKeyChallenge(actor: Principal): Promise<{
    challengeId: string;
    message: string;
    expiresAt: string;
  }> {
    if (!actor.scopes.includes("a2a:delegate")) throw new Error("INSUFFICIENT_SCOPE:a2a:delegate");
    const now = new Date();
    const id = randomUUID();
    const expiresAt = new Date(now.getTime() + 5 * 60_000).toISOString();
    const nonce = randomBytes(32).toString("base64url");
    const message = ownerKeyChallengeMessage({
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      challengeId: id,
      nonce,
      expiresAt
    });
    const challenge: A2AOwnerKeyChallengeRecord = {
      id,
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      nonce,
      message,
      createdAt: now.toISOString(),
      expiresAt
    };
    await this.store.put(actor.tenantId, actor.subject, "a2a-owner-key-challenge", id, challenge);
    await this.store.appendAudit({
      id: randomUUID(),
      tenantId: actor.tenantId,
      actorId: actor.subject,
      agentId: "remote-a2a",
      eventType: "a2a.owner_key.challenge_created",
      targetId: id,
      outcome: "success",
      createdAt: now.toISOString()
    });
    return { challengeId: id, message, expiresAt };
  }

  async registerOwnerSigningKey(
    actor: Principal,
    input: { challengeId: string; publicKeyJwk: unknown; proofSignature: string }
  ): Promise<{ configured: true; keyId: string; algorithm: "ECDSA-P256-SHA256"; createdAt: string }> {
    if (!actor.scopes.includes("a2a:delegate")) throw new Error("INSUFFICIENT_SCOPE:a2a:delegate");
    const challenge = await this.store.get<A2AOwnerKeyChallengeRecord>(
      actor.tenantId, actor.subject, "a2a-owner-key-challenge", input.challengeId
    );
    if (!challenge || challenge.id !== input.challengeId ||
        challenge.tenantId !== actor.tenantId || challenge.ownerId !== actor.subject) {
      throw new Error("A2A_OWNER_KEY_CHALLENGE_NOT_FOUND");
    }
    if (challenge.usedAt) throw new Error("A2A_OWNER_KEY_CHALLENGE_USED");
    if (Date.parse(challenge.expiresAt) <= Date.now()) throw new Error("A2A_OWNER_KEY_CHALLENGE_EXPIRED");
    const publicKeyJwk = ownerPublicJwkSchema.parse(input.publicKeyJwk);
    if (!verifyOwnerSignature(publicKeyJwk, challenge.message, input.proofSignature)) {
      throw new Error("A2A_OWNER_KEY_PROOF_INVALID");
    }
    const now = new Date().toISOString();
    const record: A2AOwnerSigningKeyRecord = {
      id: "active",
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      keyId: ownerKeyId(publicKeyJwk),
      algorithm: "ECDSA-P256-SHA256",
      publicKeyJwk,
      createdAt: now
    };
    const created = await this.store.putIfAbsent(
      actor.tenantId, actor.subject, "a2a-owner-signing-key", "active", record
    );
    if (!created) throw new Error("A2A_OWNER_SIGNING_KEY_ALREADY_CONFIGURED");
    await this.store.put(actor.tenantId, actor.subject, "a2a-owner-key-challenge", challenge.id, {
      ...challenge,
      usedAt: now
    });
    await this.store.appendAudit({
      id: randomUUID(),
      tenantId: actor.tenantId,
      actorId: actor.subject,
      agentId: "remote-a2a",
      eventType: "a2a.owner_key.registered",
      targetId: record.keyId,
      inputDigest: createHash("sha256").update(stableJson(publicKeyJwk)).digest("hex"),
      outcome: "success",
      createdAt: now
    });
    return { configured: true, keyId: record.keyId, algorithm: record.algorithm, createdAt: now };
  }

  async createOwnerSigningKeyRotationChallenge(
    actor: Principal,
    proposedPublicKeyJwkInput: unknown
  ): Promise<{ challengeId: string; message: string; expiresAt: string; currentKeyId: string; proposedKeyId: string }> {
    if (!actor.scopes.includes("a2a:delegate")) throw new Error("INSUFFICIENT_SCOPE:a2a:delegate");
    const current = await this.store.get<A2AOwnerSigningKeyRecord>(
      actor.tenantId, actor.subject, "a2a-owner-signing-key", "active"
    );
    if (!current || current.tenantId !== actor.tenantId || current.ownerId !== actor.subject) {
      throw new Error("A2A_OWNER_SIGNING_KEY_REQUIRED");
    }
    const proposedPublicKeyJwk = ownerPublicJwkSchema.parse(proposedPublicKeyJwkInput);
    const proposedKeyId = ownerKeyId(proposedPublicKeyJwk);
    if (proposedKeyId === current.keyId) throw new Error("A2A_OWNER_SIGNING_KEY_UNCHANGED");
    const now = new Date();
    const challengeId = randomUUID();
    const expiresAt = new Date(now.getTime() + 5 * 60_000).toISOString();
    const nonce = randomBytes(32).toString("base64url");
    const message = stableJson({
      domain: "TOMAN-A2A-OWNER-KEY-ROTATION-V1",
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      challengeId,
      nonce,
      expiresAt,
      previousKeyId: current.keyId,
      proposedKeyId,
      proposedPublicKeyJwk
    });
    const challenge: A2AOwnerKeyChallengeRecord = {
      id: challengeId, tenantId: actor.tenantId, ownerId: actor.subject, nonce, message,
      createdAt: now.toISOString(), expiresAt, purpose: "rotation",
      previousKeyId: current.keyId, proposedPublicKeyJwk
    };
    await this.store.put(actor.tenantId, actor.subject, "a2a-owner-key-challenge", challengeId, challenge);
    await this.store.appendAudit({
      id: randomUUID(), tenantId: actor.tenantId, actorId: actor.subject, agentId: "remote-a2a",
      eventType: "a2a.owner_key.rotation_challenge_created", targetId: challengeId,
      inputDigest: createHash("sha256").update(message).digest("hex"),
      outcome: "success", createdAt: now.toISOString()
    });
    return { challengeId, message, expiresAt, currentKeyId: current.keyId, proposedKeyId };
  }

  async rotateOwnerSigningKey(
    actor: Principal,
    input: { challengeId: string; currentKeySignature: string; proposedKeySignature: string }
  ): Promise<{ configured: true; keyId: string; previousKeyId: string; algorithm: "ECDSA-P256-SHA256"; rotatedAt: string }> {
    if (!actor.scopes.includes("a2a:delegate")) throw new Error("INSUFFICIENT_SCOPE:a2a:delegate");
    const challenge = await this.store.get<A2AOwnerKeyChallengeRecord>(
      actor.tenantId, actor.subject, "a2a-owner-key-challenge", input.challengeId
    );
    if (!challenge || challenge.id !== input.challengeId ||
        challenge.tenantId !== actor.tenantId || challenge.ownerId !== actor.subject ||
        challenge.purpose !== "rotation" || !challenge.previousKeyId || !challenge.proposedPublicKeyJwk) {
      throw new Error("A2A_OWNER_KEY_ROTATION_CHALLENGE_NOT_FOUND");
    }
    if (challenge.usedAt) throw new Error("A2A_OWNER_KEY_CHALLENGE_USED");
    if (Date.parse(challenge.expiresAt) <= Date.now()) throw new Error("A2A_OWNER_KEY_CHALLENGE_EXPIRED");
    const current = await this.store.get<A2AOwnerSigningKeyRecord>(
      actor.tenantId, actor.subject, "a2a-owner-signing-key", "active"
    );
    if (!current || current.keyId !== challenge.previousKeyId ||
        current.tenantId !== actor.tenantId || current.ownerId !== actor.subject) {
      throw new Error("A2A_OWNER_SIGNING_KEY_MISMATCH");
    }
    if (!verifyOwnerSignature(current.publicKeyJwk, challenge.message, input.currentKeySignature)) {
      throw new Error("A2A_OWNER_KEY_CURRENT_PROOF_INVALID");
    }
    if (!verifyOwnerSignature(challenge.proposedPublicKeyJwk, challenge.message, input.proposedKeySignature)) {
      throw new Error("A2A_OWNER_KEY_PROPOSED_PROOF_INVALID");
    }
    const rotatedAt = new Date().toISOString();
    const nextKey: A2AOwnerSigningKeyRecord = {
      id: "active", tenantId: actor.tenantId, ownerId: actor.subject,
      keyId: ownerKeyId(challenge.proposedPublicKeyJwk),
      algorithm: "ECDSA-P256-SHA256", publicKeyJwk: challenge.proposedPublicKeyJwk,
      createdAt: rotatedAt
    };
    const signedDigest = createHash("sha256").update(challenge.message).digest("hex");
    const result = await this.store.rotateA2AOwnerSigningKey({
      tenantId: actor.tenantId, ownerId: actor.subject, expectedKeyId: current.keyId, nextKey,
      audit: {
        id: randomUUID(), tenantId: actor.tenantId, actorId: actor.subject, agentId: "remote-a2a",
        eventType: "a2a.owner_key.rotated", targetId: nextKey.keyId, inputDigest: signedDigest,
        outcome: "success", createdAt: rotatedAt
      }
    });
    if (result === "not_found") throw new Error("A2A_OWNER_SIGNING_KEY_REQUIRED");
    if (result === "conflict") throw new Error("A2A_OWNER_SIGNING_KEY_ROTATION_CONFLICT");
    await this.store.put(actor.tenantId, actor.subject, "a2a-owner-key-challenge", challenge.id, {
      ...challenge, usedAt: rotatedAt
    });
    return {
      configured: true, keyId: nextKey.keyId, previousKeyId: current.keyId,
      algorithm: nextKey.algorithm, rotatedAt
    };
  }

  private parseDynamicAgent(record: TenantA2ARegistrationRecord): RemoteAgent {
    return remoteAgentSchema.parse({
      id: record.id,
      tenantId: record.tenantId,
      name: record.name,
      baseUrl: record.baseUrl,
      tokenEnv: record.tokenEnv,
      enabled: record.enabled,
      allowedSkills: record.allowedSkills,
      mandateAcceptancePublicKeyJwk: record.mandateAcceptancePublicKeyJwk,
      mandateAcceptanceRequired: record.mandateAcceptanceRequired,
      agentCardVerificationPublicKeyJwk: record.agentCardVerificationPublicKeyJwk,
      ...(record.agentCardVerificationKeyId ? { agentCardVerificationKeyId: record.agentCardVerificationKeyId } : {}),
      agentCardSignatureRequired: record.agentCardSignatureRequired
    });
  }

  private async findAgent(actor: Principal, integrationId: string): Promise<RemoteAgent> {
    const staticAgent = this.agents.find((candidate) =>
      candidate.id === integrationId && candidate.tenantId === actor.tenantId
    );
    if (staticAgent) {
      if (!staticAgent.enabled) throw new Error("REMOTE_A2A_AGENT_NOT_FOUND_OR_DISABLED");
      return staticAgent;
    }
    const record = await this.store.get<TenantA2ARegistrationRecord>(
      actor.tenantId, "__tenant_a2a_registry__", "tenant-a2a-registration", integrationId
    );
    if (!record || record.tenantId !== actor.tenantId || record.id !== integrationId ||
        record.status !== "active" || record.enabled !== true) {
      throw new Error("REMOTE_A2A_AGENT_NOT_FOUND_OR_DISABLED");
    }
    return this.parseDynamicAgent(record);
  }

  private async createClient(agent: RemoteAgent): Promise<RemoteA2AClientLike> {
    const token = this.env[agent.tokenEnv] ?? "";
    if (!token) throw new Error("REMOTE_A2A_TOKEN_NOT_CONFIGURED");
    if (this.clientBuilder) return this.clientBuilder(agent, token);

    const authenticatedFetch = createRemoteA2AAuthenticatedFetch(
      new URL(agent.baseUrl).origin, token
    );

    const factory = new ClientFactory(ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      transports: [new JsonRpcTransportFactory({ fetchImpl: authenticatedFetch })]
    }));
    return factory.createFromUrl(agent.baseUrl);
  }

  private callbackBaseUrl(): string | undefined {
    const configured = this.env.AGENT_PUBLIC_BASE_URL ?? "";
    if (!configured) return undefined;
    const url = new URL(configured);
    if (url.username || url.password || url.search || url.hash) {
      throw new Error("AGENT_PUBLIC_BASE_URL must not include credentials, query or fragment");
    }
    const local = ["localhost", "127.0.0.1"].includes(url.hostname);
    if (url.protocol !== "https:" && !(this.env.NODE_ENV !== "production" && local && url.protocol === "http:")) {
      throw new Error("AGENT_PUBLIC_BASE_URL must use HTTPS for A2A callbacks");
    }
    return url.toString().replace(/\/$/, "");
  }

  private async ownedRecord(actor: Principal, id: string): Promise<RemoteA2ADelegationRecord> {
    const record = await this.store.get<RemoteA2ADelegationRecord>(
      actor.tenantId, actor.subject, "remote-a2a-delegation", id
    );
    if (!record || record.tenantId !== actor.tenantId || record.ownerId !== actor.subject) {
      throw new Error("REMOTE_A2A_DELEGATION_NOT_FOUND");
    }
    return record;
  }

  async listTasks(actor: Principal, limit = 30): Promise<{ tasks: RemoteA2ADelegationRecord[] }> {
    if (!actor.scopes.includes("a2a:read")) throw new Error("INSUFFICIENT_SCOPE:a2a:read");
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("INVALID_A2A_TASK_LIMIT");
    const records = await this.store.list<RemoteA2ADelegationRecord>(
      actor.tenantId, actor.subject, "remote-a2a-delegation"
    );
    records.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return { tasks: records.slice(0, limit) };
  }

  async getSubmissionAttempt(
    actor: Principal,
    id: string
  ): Promise<RemoteA2ASubmissionAttemptRecord> {
    if (!actor.scopes.includes("a2a:read")) throw new Error("INSUFFICIENT_SCOPE:a2a:read");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
      throw new Error("REMOTE_A2A_SUBMISSION_ATTEMPT_NOT_FOUND");
    }
    const attempt = await this.store.get<RemoteA2ASubmissionAttemptRecord>(
      actor.tenantId, actor.subject, "remote-a2a-submission-attempt", id
    );
    if (!attempt || attempt.id !== id || attempt.tenantId !== actor.tenantId ||
        attempt.ownerId !== actor.subject) {
      throw new Error("REMOTE_A2A_SUBMISSION_ATTEMPT_NOT_FOUND");
    }
    return attempt;
  }

  async getTask(actor: Principal, id: string): Promise<RemoteA2ADelegationRecord> {
    if (!actor.scopes.includes("a2a:read")) throw new Error("INSUFFICIENT_SCOPE:a2a:read");
    return this.ownedRecord(actor, id);
  }

  async delegate(
    actor: Principal,
    input: {
      integrationId: string;
      task: string;
      confirmExternalDataSharing: boolean;
      confirmMandate: boolean;
      mandate: unknown;
      mandateNonce: string;
      ownerSignature: { keyId: string; signature: string };
      skillId?: string;
    }
  ): Promise<DelegationResult> {
    if (!actor.scopes.includes("a2a:delegate")) throw new Error("INSUFFICIENT_SCOPE:a2a:delegate");
    if (input.confirmExternalDataSharing !== true) throw new Error("A2A_EXTERNAL_SHARING_CONSENT_REQUIRED");
    if (input.confirmMandate !== true) throw new Error("A2A_MANDATE_CONFIRMATION_REQUIRED");
    if (input.task.trim().length < 2 || input.task.length > 12_000) throw new Error("INVALID_A2A_TASK_LENGTH");
    const mandate = normalizeMandate(input.mandate);
    const mandateDigest = createHash("sha256").update(stableJson(mandate)).digest("hex");
    const agent = await this.findAgent(actor, input.integrationId);
    if (input.skillId && !agent.allowedSkills.includes(input.skillId)) {
      throw new Error("REMOTE_A2A_SKILL_NOT_ALLOWLISTED");
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.mandateNonce)) {
      throw new Error("INVALID_A2A_MANDATE_NONCE");
    }
    const ownerKey = await this.store.get<A2AOwnerSigningKeyRecord>(
      actor.tenantId, actor.subject, "a2a-owner-signing-key", "active"
    );
    if (!ownerKey || ownerKey.tenantId !== actor.tenantId || ownerKey.ownerId !== actor.subject) {
      throw new Error("A2A_OWNER_SIGNING_KEY_REQUIRED");
    }
    if (input.ownerSignature.keyId !== ownerKey.keyId) throw new Error("A2A_OWNER_SIGNING_KEY_MISMATCH");
    const submittedAt = new Date().toISOString();
    const signingMessage = stableJson({
      domain: "TOMAN-A2A-MANDATE-V1",
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      integrationId: input.integrationId,
      remoteAgentBaseUrl: agent.baseUrl,
      confirmExternalDataSharing: input.confirmExternalDataSharing,
      confirmMandate: input.confirmMandate,
      taskDigest: taskDigest(input),
      mandateDigest,
      mandateNonce: input.mandateNonce,
      mandate
    });
    if (!verifyOwnerSignature(ownerKey.publicKeyJwk, signingMessage, input.ownerSignature.signature)) {
      throw new Error("A2A_MANDATE_OWNER_SIGNATURE_INVALID");
    }
    const signedPayloadDigest = createHash("sha256").update(signingMessage).digest("hex");
    const nonceReserved = await this.store.putIfAbsent(
      actor.tenantId, actor.subject, "a2a-mandate-nonce", input.mandateNonce,
      { id: input.mandateNonce, tenantId: actor.tenantId, ownerId: actor.subject, keyId: ownerKey.keyId,
        mandateDigest, createdAt: submittedAt }
    );
    if (!nonceReserved) throw new Error("A2A_MANDATE_SIGNATURE_REPLAYED");
    const attemptId = input.mandateNonce;
    const messageId = randomUUID();
    const attemptCreatedAt = new Date().toISOString();
    const attempt: RemoteA2ASubmissionAttemptRecord = {
      id: attemptId,
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      integrationId: agent.id,
      messageId,
      taskDigest: taskDigest(input),
      mandateDigest,
      status: "submission_unknown",
      createdAt: attemptCreatedAt,
      updatedAt: attemptCreatedAt
    };
    const attemptCreated = await this.store.putIfAbsent(
      actor.tenantId, actor.subject, "remote-a2a-submission-attempt", attemptId, attempt
    );
    if (!attemptCreated) throw new Error("A2A_MANDATE_SIGNATURE_REPLAYED");
    const mandateSignature = {
      algorithm: "ECDSA-P256-SHA256" as const,
      keyId: ownerKey.keyId,
      nonce: input.mandateNonce,
      signature: input.ownerSignature.signature,
      signedAt: submittedAt,
      signedPayloadDigest
    };

    const client = await this.createClient(agent);
    const remoteCard = await client.getAgentCard();
    const agentCardVerification = await verifyPinnedAgentCard(agent, remoteCard);
    const callbackBaseUrl = this.callbackBaseUrl();
    const recordTaskDigest = taskDigest(input);
    const acceptanceChallenge: RemoteA2ACounterpartyChallenge | undefined =
      agent.mandateAcceptancePublicKeyJwk
        ? {
            nonce: randomBytes(32).toString("base64url"),
            issuedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 5 * 60_000).toISOString()
          }
        : undefined;
    const acceptanceChallengeNotice = acceptanceChallenge ? {
      protocol: "TOMAN-A2A-MANDATE-DECISION-V1",
      protocolVersion: 1,
      remoteAgentId: agent.id,
      remoteAgentBaseUrl: agent.baseUrl,
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      taskDigest: recordTaskDigest,
      mandateDigest,
      challengeNonce: acceptanceChallenge.nonce,
      issuedAt: acceptanceChallenge.issuedAt,
      expiresAt: acceptanceChallenge.expiresAt
    } : undefined;
    const selectedSkill = input.skillId
      ? remoteCard.skills.find((skill) => skill.id === input.skillId)
      : undefined;
    if (input.skillId && !selectedSkill) throw new Error("REMOTE_A2A_SKILL_NOT_PUBLISHED");
    const mandateNotice = [
      "TOMAN DELEGATION MANDATE (owner-signed local policy; not transaction signing authority):",
      stableJson({ ...mandate, mandateDigest, mandateNonce: input.mandateNonce }),
      stableJson({ mandateSignature, ownerPublicKeyJwk: ownerKey.publicKeyJwk }),
      ...(acceptanceChallengeNotice ? [stableJson({ TOMAN_A2A_MANDATE_DECISION_CHALLENGE: acceptanceChallengeNotice })] : []),
      "The delegated agent may only produce the allowed output classes. It has no authority to make payments, transfer assets, sign contracts, submit government filings, execute blockchain transactions, or issue binding legal decisions."
    ].join("\n");
    const delegatedText = [
      input.skillId ? `Requested published skill: ${selectedSkill!.name} (id: ${selectedSkill!.id})` : "",
      mandateNotice,
      input.task
    ].filter(Boolean).join("\n\n");
    const message: SendMessageRequest = {
      tenant: "",
      metadata: {},
      message: {
        messageId,
        role: Role.ROLE_USER,
        parts: [{
          content: { $case: "text", value: delegatedText },
          metadata: undefined,
          filename: "",
          mediaType: "text/plain"
        }],
        taskId: "",
        contextId: "",
        extensions: [],
        metadata: {
          tomanDelegationMandate: mandate,
          tomanMandateDigest: mandateDigest,
          tomanMandateSignature: mandateSignature,
          tomanOwnerPublicKey: ownerKey.publicKeyJwk,
          tomanTaskDigest: recordTaskDigest,
          ...(acceptanceChallengeNotice ? { tomanMandateAcceptanceChallenge: acceptanceChallengeNotice } : {})
        },
        referenceTaskIds: []
      },
      configuration: undefined
    };
    let result: Awaited<ReturnType<typeof client.sendMessage>>;
    let resource: ReturnType<typeof taskResource>;
    try {
      result = await client.sendMessage(message);
      resource = taskResource(result);
    } catch (error) {
      attempt.updatedAt = new Date().toISOString();
      attempt.lastErrorCode = error instanceof Error && error.message === "REMOTE_A2A_REQUEST_TIMEOUT"
        ? "REMOTE_A2A_REQUEST_TIMEOUT"
        : "REMOTE_A2A_TRANSPORT_ERROR";
      await this.store.put(actor.tenantId, actor.subject, "remote-a2a-submission-attempt", attemptId, attempt);
      throw new Error(`REMOTE_A2A_SUBMISSION_OUTCOME_UNKNOWN:${attemptId}`, { cause: error });
    }
    attempt.status = "remote_responded";
    attempt.remoteTaskId = resource.id;
    attempt.updatedAt = new Date().toISOString();
    await this.store.put(actor.tenantId, actor.subject, "remote-a2a-submission-attempt", attemptId, attempt);
    const counterpartyAcceptance = verifyCounterpartyAcceptance({
      agent,
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      remoteTaskId: resource.id,
      taskDigest: recordTaskDigest,
      mandateDigest,
      ownerMandateSignature: mandateSignature,
      challenge: acceptanceChallenge,
      response: result
    });
    const acceptanceBlocksTask =
      counterpartyAcceptance.status === "rejected" ||
      counterpartyAcceptance.status === "invalid" ||
      (counterpartyAcceptance.required && counterpartyAcceptance.status !== "accepted");
    let resultForRecord = result;
    if (acceptanceBlocksTask && resource.resourceType === "task" &&
        ["submitted", "working", "input_required"].includes(stateCategory(stateName(result)))) {
      try {
        const cancellation = await client.cancelTask({ tenant: "", id: resource.id, metadata: {} });
        assertRemoteTaskIdentity(cancellation, resource.id);
        resultForRecord = cancellation;
      } catch {
        // The local mandate remains unaccepted; do not claim remote cancellation succeeded.
      }
    }
    const now = new Date().toISOString();
    const delegationId = randomUUID();
    const taskCallbackBaseUrl = resource.resourceType === "task" && !acceptanceBlocksTask
      ? callbackBaseUrl
      : undefined;
    const canPush = Boolean(
      taskCallbackBaseUrl && remoteCard.capabilities?.pushNotifications === true &&
      client.createTaskPushNotificationConfig
    );
    const callbackId = canPush ? randomUUID() : undefined;
    const callbackToken = canPush ? randomBytes(32).toString("base64url") : undefined;
    const callbackTokenHash = callbackToken
      ? createHash("sha256").update(callbackToken).digest("hex")
      : undefined;
    const record: RemoteA2ADelegationRecord = {
      id: delegationId,
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      integrationId: agent.id,
      remoteAgentName: agent.name,
      remoteTaskId: resource.id,
      remoteContextId: resource.contextId,
      resourceType: resource.resourceType,
      state: stateName(resultForRecord),
      stateCategory: stateCategory(stateName(resultForRecord)),
      taskDigest: recordTaskDigest,
      mandate,
      mandateDigest,
      mandateStatus: "owner_signed",
      mandateSignature,
      counterpartyAcceptanceRequired: counterpartyAcceptance.required,
      counterpartyAcceptanceStatus: counterpartyAcceptance.status,
      ...(counterpartyAcceptance.proof ? { counterpartyAcceptance: counterpartyAcceptance.proof } : {}),
      ...(acceptanceChallenge ? { counterpartyAcceptanceChallenge: acceptanceChallenge } : {}),
      ...(agentCardVerification ? { agentCardVerification } : {}),
      outputText: acceptanceBlocksTask ? [] : collectText(result, mandate.maxOutputCharacters),
      trust: "untrusted_external_agent_content",
      sharingConsent: "explicitly_confirmed",
      pushNotifications: canPush ? "failed" : taskCallbackBaseUrl ? "unsupported" : "not_configured",
      ...(callbackId ? {
        callbackId, callbackConfigured: false,
        callbackCredentialVersion: 1, callbackCredentialStatus: "active" as const
      } : {}),
      createdAt: now,
      updatedAt: now,
      ...(resource.resourceType === "task" ? { lastSyncedAt: now } : {})
    };
    await this.store.put(actor.tenantId, actor.subject, "remote-a2a-delegation", record.id, record);
    attempt.status = "submitted";
    attempt.delegationId = record.id;
    attempt.remoteTaskId = record.remoteTaskId;
    attempt.updatedAt = new Date().toISOString();
    await this.store.put(actor.tenantId, actor.subject, "remote-a2a-submission-attempt", attemptId, attempt);

    if (callbackId && callbackToken && callbackTokenHash && taskCallbackBaseUrl) {
      const route: RemoteA2ACallbackRoute = {
        id: callbackId,
        tenantId: actor.tenantId,
        ownerId: actor.subject,
        integrationId: agent.id,
        delegationId: record.id,
        remoteTaskId: record.remoteTaskId,
        tokenHash: callbackTokenHash,
        credentialVersion: 1,
        credentialStatus: "active",
        expiresAt: mandate.expiresAt
      };
      await this.store.put("__system__", "__system__", "remote-a2a-callback-route", callbackId, route);
      try {
        await client.createTaskPushNotificationConfig!({
          tenant: "",
          id: callbackId,
          taskId: record.remoteTaskId,
          url: `${taskCallbackBaseUrl}/v1/integrations/a2a/callbacks/${encodeURIComponent(callbackId)}`,
          token: callbackId,
          authentication: { scheme: "Bearer", credentials: callbackToken }
        });
        record.pushNotifications = "configured";
        record.callbackConfigured = true;
      } catch {
        // Polling remains available. Do not retry SendMessage or claim push delivery.
        record.pushNotifications = "failed";
        record.callbackConfigured = false;
      }
    }
    record.updatedAt = new Date().toISOString();
    await this.store.put(actor.tenantId, actor.subject, "remote-a2a-delegation", record.id, record);
    await this.store.appendAudit({
      id: randomUUID(),
      tenantId: actor.tenantId,
      actorId: actor.subject,
      agentId: "remote-a2a",
      eventType: counterpartyAcceptance.status === "rejected"
        ? "a2a.remote_task.counterparty_rejected"
        : acceptanceBlocksTask
          ? "a2a.remote_task.counterparty_acceptance_denied"
          : "a2a.remote_task.delegated",
      targetId: record.id,
      inputDigest: createHash("sha256").update(stableJson({
        taskDigest: record.taskDigest,
        mandateDigest,
        counterpartyAcceptanceStatus: counterpartyAcceptance.status,
        counterpartyAcceptanceDigest: counterpartyAcceptance.proof?.signedPayloadDigest ?? null,
        pushNotifications: record.pushNotifications
      })).digest("hex"),
      outcome: counterpartyAcceptance.status === "rejected"
        ? "denied"
        : acceptanceBlocksTask ? "failure" : "success",
      createdAt: record.updatedAt
    });
    return { ...record, delegationId: record.id };
  }

  async revokeMandate(
    actor: Principal,
    id: string,
    input: { keyId: string; signature: string; revokedAt: string }
  ): Promise<RemoteA2ADelegationRecord> {
    if (!actor.scopes.includes("a2a:delegate")) throw new Error("INSUFFICIENT_SCOPE:a2a:delegate");
    const record = await this.ownedRecord(actor, id);
    if (!record.mandate || !record.mandateDigest || !record.mandateSignature) {
      throw new Error("A2A_SIGNED_MANDATE_NOT_FOUND");
    }
    const revokedTime = Date.parse(input.revokedAt);
    const serverNow = Date.now();
    if (!Number.isFinite(revokedTime) || revokedTime < serverNow - 5 * 60_000 ||
        revokedTime > serverNow + 60_000) {
      throw new Error("INVALID_A2A_MANDATE_REVOCATION_TIMESTAMP");
    }
    const activeKey = await this.store.get<A2AOwnerSigningKeyRecord>(
      actor.tenantId, actor.subject, "a2a-owner-signing-key", "active"
    );
    const key = activeKey?.keyId === input.keyId
      ? activeKey
      : await this.store.get<A2AOwnerSigningKeyRecord>(
          actor.tenantId, actor.subject, "a2a-owner-signing-key-history", input.keyId
        );
    if (!key || key.keyId !== input.keyId || key.tenantId !== actor.tenantId || key.ownerId !== actor.subject) {
      throw new Error("A2A_OWNER_SIGNING_KEY_MISMATCH");
    }
    const signingMessage = stableJson({
      domain: "TOMAN-A2A-MANDATE-REVOCATION-V1",
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      delegationId: record.id,
      mandateDigest: record.mandateDigest,
      revokedAt: new Date(revokedTime).toISOString()
    });
    if (!verifyOwnerSignature(key.publicKeyJwk, signingMessage, input.signature)) {
      throw new Error("A2A_MANDATE_REVOCATION_SIGNATURE_INVALID");
    }
    const signedPayloadDigest = createHash("sha256").update(signingMessage).digest("hex");
    const revokedAt = new Date(revokedTime).toISOString();
    const commit: RemoteA2AMandateRevocationCommitInput = {
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      delegationId: record.id,
      expectedMandateDigest: record.mandateDigest,
      revokedAt,
      revocation: {
        keyId: key.keyId,
        signature: input.signature,
        signedPayloadDigest
      },
      audit: {
        id: randomUUID(),
        tenantId: actor.tenantId,
        actorId: actor.subject,
        agentId: "remote-a2a",
        eventType: "a2a.mandate.revoked",
        targetId: record.id,
        inputDigest: signedPayloadDigest,
        outcome: "success",
        createdAt: new Date().toISOString()
      }
    };
    await this.store.revokeRemoteA2AMandate(commit);
    return this.ownedRecord(actor, id);
  }

  async rotateCallbackCredential(
    actor: Principal,
    id: string,
    input: { expectedVersion: number; confirmCredentialRotation: true }
  ): Promise<{
    task: RemoteA2ADelegationRecord;
    callbackCredential: { callbackId: string; version: number; token: string };
    pushNotifications: "configured" | "failed";
  }> {
    if (!actor.scopes.includes("a2a:delegate")) throw new Error("INSUFFICIENT_SCOPE:a2a:delegate");
    if (input.confirmCredentialRotation !== true ||
        !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
      throw new Error("INVALID_A2A_CALLBACK_CREDENTIAL_ROTATION");
    }
    const record = await this.ownedRecord(actor, id);
    if (record.mandateStatus === "revoked" || record.callbackCredentialStatus === "revoked") {
      throw new Error("REMOTE_A2A_MANDATE_REVOKED");
    }
    if (record.resourceType !== "task" || !record.callbackId) {
      throw new Error("REMOTE_A2A_CALLBACK_NOT_CONFIGURED");
    }
    const route = await this.store.get<RemoteA2ACallbackRoute>(
      "__system__", "__system__", "remote-a2a-callback-route", record.callbackId
    );
    if (!route || route.delegationId !== record.id || route.remoteTaskId !== record.remoteTaskId ||
        route.tenantId !== record.tenantId || route.ownerId !== record.ownerId) {
      throw new Error("REMOTE_A2A_CALLBACK_NOT_FOUND");
    }
    if (route.credentialStatus === "revoked") throw new Error("REMOTE_A2A_CALLBACK_CREDENTIAL_REVOKED");
    const currentVersion = record.callbackCredentialVersion ?? route.credentialVersion ?? 1;
    if (currentVersion !== input.expectedVersion) throw new Error("REMOTE_A2A_CALLBACK_CREDENTIAL_VERSION_CONFLICT");

    const token = randomBytes(32).toString("base64url");
    const nextTokenHash = createHash("sha256").update(token).digest("hex");
    const rotatedAt = new Date().toISOString();
    const auditBase = {
      id: randomUUID(),
      tenantId: actor.tenantId,
      actorId: actor.subject,
      agentId: "remote-a2a",
      targetId: record.id,
      inputDigest: createHash("sha256").update(stableJson({
        callbackId: record.callbackId,
        expectedVersion: input.expectedVersion,
        nextVersion: input.expectedVersion + 1
      })).digest("hex"),
      createdAt: rotatedAt
    };
    const rotationInput: RemoteA2ACallbackCredentialRotationCommitInput = {
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      delegationId: record.id,
      callbackId: record.callbackId,
      expectedRemoteTaskId: record.remoteTaskId,
      expectedCredentialVersion: input.expectedVersion,
      nextTokenHash,
      rotatedAt,
      audit: { ...auditBase, eventType: "a2a.callback_credential.rotated", outcome: "success" }
    };
    const rotation = await this.store.rotateRemoteA2ACallbackCredential(rotationInput);
    if (rotation.status === "conflict") throw new Error("REMOTE_A2A_CALLBACK_CREDENTIAL_VERSION_CONFLICT");
    if (rotation.status === "revoked") throw new Error("REMOTE_A2A_CALLBACK_CREDENTIAL_REVOKED");
    if (rotation.status !== "rotated") throw new Error("REMOTE_A2A_CALLBACK_NOT_FOUND");

    let pushStatus: "configured" | "failed" = "failed";
    try {
      const agent = await this.findAgent(actor, record.integrationId);
      const client = await this.createClient(agent);
      if (!client.createTaskPushNotificationConfig || !client.deleteTaskPushNotificationConfig) {
        throw new Error("REMOTE_A2A_PUSH_CREDENTIAL_ROTATION_UNSUPPORTED");
      }
      await client.deleteTaskPushNotificationConfig({
        tenant: "", id: record.callbackId, taskId: record.remoteTaskId
      }).catch(() => undefined);
      const callbackBaseUrl = this.callbackBaseUrl();
      if (!callbackBaseUrl) throw new Error("REMOTE_A2A_CALLBACK_BASE_URL_NOT_CONFIGURED");
      await client.createTaskPushNotificationConfig({
        tenant: "",
        id: record.callbackId,
        taskId: record.remoteTaskId,
        url: `${callbackBaseUrl}/v1/integrations/a2a/callbacks/${encodeURIComponent(record.callbackId)}`,
        token: record.callbackId,
        authentication: { scheme: "Bearer", credentials: token }
      });
      pushStatus = "configured";
    } catch {
      // The new local credential remains active; polling is the safe fallback.
    }

    const finishedAt = new Date().toISOString();
    const finish: RemoteA2ACallbackCredentialRotationStatusCommitInput = {
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      delegationId: record.id,
      expectedCredentialVersion: rotation.credentialVersion,
      pushStatus,
      updatedAt: finishedAt,
      audit: {
        ...auditBase,
        id: randomUUID(),
        eventType: pushStatus === "configured"
          ? "a2a.callback_credential.push_reconfigured"
          : "a2a.callback_credential.push_reconfiguration_failed",
        inputDigest: createHash("sha256").update(stableJson({
          callbackId: record.callbackId,
          credentialVersion: rotation.credentialVersion,
          pushStatus
        })).digest("hex"),
        outcome: pushStatus === "configured" ? "success" : "failure",
        createdAt: finishedAt
      }
    };
    const finishStatus = await this.store.finishRemoteA2ACallbackCredentialRotation(finish);
    if (finishStatus === "revoked") {
      if (pushStatus === "configured") {
        try {
          const agent = await this.findAgent(actor, record.integrationId);
          const client = await this.createClient(agent);
          await client.deleteTaskPushNotificationConfig?.({
            tenant: "", id: record.callbackId, taskId: record.remoteTaskId
          });
        } catch { /* local route is already revoked; late delivery is rejected */ }
      }
      throw new Error("REMOTE_A2A_MANDATE_REVOKED");
    }
    if (finishStatus === "superseded") {
      throw new Error("REMOTE_A2A_CALLBACK_CREDENTIAL_VERSION_CONFLICT");
    }
    const task = await this.ownedRecord(actor, id);
    return {
      task,
      callbackCredential: { callbackId: record.callbackId, version: rotation.credentialVersion, token },
      pushNotifications: pushStatus
    };
  }

  async receiveCallback(
    callbackId: string,
    authorization: string | undefined,
    body: unknown
  ): Promise<RemoteA2ACallbackResult> {
    const route = await this.store.get<RemoteA2ACallbackRoute>(
      "__system__", "__system__", "remote-a2a-callback-route", callbackId
    );
    if (!route || route.id !== callbackId) throw new Error("REMOTE_A2A_CALLBACK_NOT_FOUND");
    if (route.credentialStatus === "revoked") throw new Error("REMOTE_A2A_CALLBACK_CREDENTIAL_REVOKED");
    const credentialVersion = route.credentialVersion ?? 1;
    const presented = authorization?.match(/^Bearer[ ]+(.+)$/i)?.[1]?.trim() ?? "";
    if (!presented || !/^[0-9a-f]{64}$/.test(route.tokenHash)) {
      throw new Error("REMOTE_A2A_CALLBACK_UNAUTHORIZED");
    }
    const candidateHash = createHash("sha256").update(presented).digest();
    const expectedHash = Buffer.from(route.tokenHash, "hex");
    if (candidateHash.length !== expectedHash.length || !timingSafeEqual(candidateHash, expectedHash)) {
      throw new Error("REMOTE_A2A_CALLBACK_UNAUTHORIZED");
    }
    if (Date.parse(route.expiresAt) <= Date.now()) throw new Error("REMOTE_A2A_CALLBACK_EXPIRED");

    const record = await this.store.get<RemoteA2ADelegationRecord>(
      route.tenantId, route.ownerId, "remote-a2a-delegation", route.delegationId
    );
    if (!record || !record.mandate || record.id !== route.delegationId || record.callbackId !== callbackId ||
        record.integrationId !== route.integrationId || record.remoteTaskId !== route.remoteTaskId ||
        record.tenantId !== route.tenantId || record.ownerId !== route.ownerId ||
        record.resourceType !== "task") {
      throw new Error("REMOTE_A2A_CALLBACK_BINDING_NOT_FOUND");
    }
    if (record.mandateStatus === "revoked" || record.callbackCredentialStatus === "revoked") {
      throw new Error("REMOTE_A2A_CALLBACK_CREDENTIAL_REVOKED");
    }
    if ((record.callbackCredentialVersion ?? credentialVersion) !== credentialVersion) {
      throw new Error("REMOTE_A2A_CALLBACK_CREDENTIAL_ROTATED");
    }
    if (record.counterpartyAcceptanceStatus === "rejected" ||
        record.counterpartyAcceptanceStatus === "invalid" ||
        (record.counterpartyAcceptanceRequired === true && record.counterpartyAcceptanceStatus !== "accepted")) {
      throw new Error("REMOTE_A2A_COUNTERPARTY_ACCEPTANCE_REQUIRED");
    }

    const parsed = parseA2APushEvent(body, record.mandate.maxOutputCharacters);
    if (parsed.taskId !== record.remoteTaskId) throw new Error("REMOTE_A2A_CALLBACK_TASK_ID_MISMATCH");
    if (parsed.timestamp) {
      const timestamp = Date.parse(parsed.timestamp);
      if (!Number.isFinite(timestamp) || timestamp > Date.now() + 60_000) {
        throw new Error("REMOTE_A2A_CALLBACK_INVALID_TIMESTAMP");
      }
    }

    const receivedAt = new Date().toISOString();
    const expired = Date.parse(record.mandate.expiresAt) <= Date.now();
    const eventDigest = createHash("sha256").update(stableJson(body)).digest("hex");
    const eventId = createHash("sha256").update(`${record.id}:${eventDigest}`).digest("hex");
    const patch: RemoteA2ACallbackCommitInput["patch"] = {
      ...(parsed.state ? { state: parsed.state, stateCategory: stateCategory(parsed.state) } : {}),
      ...(parsed.outputText && !expired ? {
        outputText: parsed.outputText,
        outputLimit: record.mandate.maxOutputCharacters,
        ...(parsed.appendOutputText ? { appendOutputText: true } : {})
      } : {}),
      ...(expired ? { mandateStatus: "expired" as const } : {})
    };
    const result = await this.store.commitRemoteA2ACallback({
      tenantId: record.tenantId,
      ownerId: record.ownerId,
      delegationId: record.id,
      expectedRemoteTaskId: record.remoteTaskId,
      eventId,
      eventDigest,
      eventType: parsed.eventType,
      ...(parsed.timestamp ? { eventTimestamp: new Date(parsed.timestamp).toISOString() } : {}),
      credentialVersion,
      receivedAt,
      patch,
      audit: {
        id: randomUUID(),
        tenantId: record.tenantId,
        actorId: record.ownerId,
        agentId: "remote-a2a",
        eventType: "a2a.remote_task.callback_received",
        targetId: record.id,
        inputDigest: eventDigest,
        outcome: "success",
        createdAt: receivedAt
      }
    });
    if (result === "revoked") throw new Error("REMOTE_A2A_MANDATE_REVOKED");
    if (result === "credential_rotated") throw new Error("REMOTE_A2A_CALLBACK_CREDENTIAL_ROTATED");
    return { status: result, delegationId: record.id, eventType: parsed.eventType };
  }

  async refreshTask(actor: Principal, id: string): Promise<RemoteA2ADelegationRecord> {
    if (!actor.scopes.includes("a2a:read")) throw new Error("INSUFFICIENT_SCOPE:a2a:read");
    const record = await this.ownedRecord(actor, id);
    if (record.resourceType !== "task") throw new Error("REMOTE_A2A_RESPONSE_IS_NOT_A_TASK");
    const agent = await this.findAgent(actor, record.integrationId);
    const client = await this.createClient(agent);
    const remoteTask = await client.getTask({ tenant: "", id: record.remoteTaskId, historyLength: 10 });
    assertRemoteTaskIdentity(remoteTask, record.remoteTaskId);
    const now = new Date().toISOString();
    const state = stateName(remoteTask);
    const mandateExpired = record.mandate
      ? Date.parse(record.mandate.expiresAt) <= Date.now()
      : false;
    const acceptanceCandidate = findCounterpartyAcceptance(remoteTask);
    const refreshedAcceptance = acceptanceCandidate.found && record.mandate &&
        record.mandateDigest && record.mandateSignature && record.counterpartyAcceptanceChallenge
      ? verifyCounterpartyAcceptance({
          agent,
          tenantId: record.tenantId,
          ownerId: record.ownerId,
          remoteTaskId: record.remoteTaskId,
          taskDigest: record.taskDigest,
          mandateDigest: record.mandateDigest,
          ownerMandateSignature: record.mandateSignature,
          challenge: record.counterpartyAcceptanceChallenge,
          response: remoteTask
        })
      : undefined;
    const effectiveAcceptanceStatus =
      refreshedAcceptance?.status ?? record.counterpartyAcceptanceStatus ?? "not_configured";
    const acceptanceBlocksOutput =
      effectiveAcceptanceStatus === "rejected" || effectiveAcceptanceStatus === "invalid" ||
      (record.counterpartyAcceptanceRequired === true && effectiveAcceptanceStatus !== "accepted");
    const sync: RemoteA2ATaskSyncCommitInput = {
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      delegationId: id,
      expectedRemoteTaskId: record.remoteTaskId,
      patch: {
        state,
        stateCategory: stateCategory(state),
        ...(mandateExpired ? { mandateStatus: "expired" as const } : !acceptanceBlocksOutput ? {
          outputText: collectText(remoteTask, record.mandate?.maxOutputCharacters ?? 32_000)
        } : {}),
        ...(refreshedAcceptance ? {
          counterpartyAcceptanceStatus: refreshedAcceptance.status,
          ...(refreshedAcceptance.proof ? { counterpartyAcceptance: refreshedAcceptance.proof } : {})
        } : {}),
        updatedAt: now,
        lastSyncedAt: now
      },
      audit: {
        id: randomUUID(),
        tenantId: actor.tenantId,
        actorId: actor.subject,
        agentId: "remote-a2a",
        eventType: "a2a.remote_task.refreshed",
        targetId: id,
        inputDigest: createHash("sha256").update(JSON.stringify({
          integrationId: record.integrationId,
          remoteTaskId: record.remoteTaskId,
          state
        })).digest("hex"),
        outcome: "success",
        createdAt: now
      }
    };
    await this.store.commitRemoteA2ATaskSync(sync);
    return this.ownedRecord(actor, id);
  }

  async cancelTask(
    actor: Principal,
    id: string,
    confirmRemoteCancellation: boolean
  ): Promise<RemoteA2ADelegationRecord> {
    if (!actor.scopes.includes("a2a:cancel")) throw new Error("INSUFFICIENT_SCOPE:a2a:cancel");
    if (confirmRemoteCancellation !== true) throw new Error("A2A_REMOTE_CANCELLATION_CONFIRMATION_REQUIRED");
    const record = await this.ownedRecord(actor, id);
    if (record.resourceType !== "task") throw new Error("REMOTE_A2A_RESPONSE_IS_NOT_A_TASK");
    if (!["submitted", "working", "input_required"].includes(record.stateCategory)) {
      throw new Error("REMOTE_A2A_TASK_NOT_CANCELLABLE");
    }
    const agent = await this.findAgent(actor, record.integrationId);
    const client = await this.createClient(agent);
    const result = await client.cancelTask({ tenant: "", id: record.remoteTaskId, metadata: {} });
    assertRemoteTaskIdentity(result, record.remoteTaskId);
    const now = new Date().toISOString();
    const state = stateName(result);
    const mandateExpired = record.mandate
      ? Date.parse(record.mandate.expiresAt) <= Date.now()
      : false;
    const sync: RemoteA2ATaskSyncCommitInput = {
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      delegationId: id,
      expectedRemoteTaskId: record.remoteTaskId,
      patch: {
        state,
        stateCategory: stateCategory(state),
        ...(mandateExpired ? { mandateStatus: "expired" as const } :
          record.counterpartyAcceptanceStatus === "rejected" ||
          record.counterpartyAcceptanceStatus === "invalid" ||
          (record.counterpartyAcceptanceRequired === true && record.counterpartyAcceptanceStatus !== "accepted")
            ? {}
            : { outputText: collectText(result, record.mandate?.maxOutputCharacters ?? 32_000) }),
        updatedAt: now,
        lastSyncedAt: now
      },
      audit: {
        id: randomUUID(),
        tenantId: actor.tenantId,
        actorId: actor.subject,
        agentId: "remote-a2a",
        eventType: "a2a.remote_task.cancel_requested",
        targetId: id,
        inputDigest: createHash("sha256").update(JSON.stringify({
          integrationId: record.integrationId,
          remoteTaskId: record.remoteTaskId
        })).digest("hex"),
        outcome: "success",
        createdAt: now
      }
    };
    await this.store.commitRemoteA2ATaskSync(sync);
    return this.ownedRecord(actor, id);
  }
}

export function createRemoteA2AService(env: NodeJS.ProcessEnv, store: AgentStore): RemoteA2AService {
  return new RemoteA2AService(env.AGENT_REMOTE_A2A_REGISTRY_JSON ?? "", env, store);
}
