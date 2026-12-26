export type AgentRisk = "read_only" | "draft_only" | "reversible" | "external" | "binding";

export interface AgentDefinition {
  id: string;
  name: string;
  description: string;
  available: boolean;
}

export interface AgentCitation {
  sourceId: string;
  title: string;
  issuingAuthority: string;
  jurisdiction: string;
  documentType: string;
  officialIdentifier?: string;
  url: string;
  publicationDate: string;
  effectiveFrom?: string;
  effectiveTo?: string;
  status: string;
  sourceSha256: string;
}

export interface AgentApproval {
  id: string;
  toolName: string;
  risk: "external" | "binding";
  summary: string;
  input: Record<string, unknown>;
  status: "pending" | "approved" | "rejected" | "expired";
  createdAt: string;
  expiresAt: string;
}

export interface AgentArtifactMetadata {
  id: string;
  artifactType: string;
  title: string;
  mimeType: string;
  status: "draft_only" | "reviewed" | "final";
  sha256: string;
  createdAt: string;
}

export interface AgentArtifact extends AgentArtifactMetadata {
  content: string;
}

export interface SpecialistReport {
  agentId: string;
  name: string;
  summary: string;
  status: "completed" | "unavailable";
}

export interface AgentAttachmentMetadata {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  extractionStatus: "extracted" | "no_text";
  extractedCharacters: number;
  createdAt: string;
}

export interface AgentChatResponse {
  conversationId: string;
  message: string;
  specialistAgents: string[];
  specialistReports: SpecialistReport[];
  toolResults: Array<{ name: string; result: unknown }>;
  pendingApprovals: AgentApproval[];
  requiresHumanReview: boolean;
  citations: AgentCitation[];
  artifacts: AgentArtifactMetadata[];
  attachments: AgentAttachmentMetadata[];
}

export type AgentChatStreamEvent =
  | { type: "delta"; text: string }
  | { type: "complete"; response: AgentChatResponse };

export interface LegalSourceSearchResponse {
  query: string;
  jurisdiction: string;
  asOf: string;
  results: Array<{
    sourceId: string;
    title: string;
    issuingAuthority: string;
    jurisdiction: string;
    documentType: string;
    officialIdentifier?: string;
    sourceUrl: string;
    publicationDate: string;
    effectiveFrom?: string;
    effectiveTo?: string;
    status: string;
    sourceSha256: string;
    excerpt: string;
  }>;
  verifiedCoverage: string;
}

export interface RemoteA2AAgent {
  id: string;
  name: string;
  baseUrl: string;
  enabled: boolean;
  allowedSkills: string[];
  mandateAcceptanceConfigured: boolean;
  mandateAcceptanceRequired: boolean;
}

export type A2ADelegationState =
  | "submitted" | "working" | "input_required" | "completed"
  | "canceled" | "failed" | "rejected" | "unknown" | "message";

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

export interface A2ADelegatedTask {
  id: string;
  tenantId: string;
  ownerId: string;
  integrationId: string;
  remoteAgentName: string;
  remoteTaskId: string;
  remoteContextId: string;
  resourceType: "task" | "message";
  state: string;
  stateCategory: A2ADelegationState;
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
  counterpartyAcceptanceStatus?: "accepted" | "rejected" | "not_configured" | "missing" | "invalid";
  counterpartyAcceptance?: {
    algorithm: "ECDSA-P256-SHA256";
    keyId: string;
    signature: string;
    decision: "accept" | "reject";
    decidedAt: string;
    signedPayloadDigest: string;
  };
  counterpartyAcceptanceChallenge?: { nonce: string; issuedAt: string; expiresAt: string };
  agentCardVerification?: {
    algorithm: "A2A-JWS";
    keyId: string;
    endpoint: string;
    signedPayloadDigest: string;
    verifiedAt: string;
  };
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

export interface A2ADelegationResult extends A2ADelegatedTask {
  delegationId: string;
}

export interface A2ACounterpartyMandateAcceptanceInput {
  remoteAgentId: string;
  remoteAgentBaseUrl: string;
  tenantId: string;
  ownerId: string;
  remoteTaskId: string;
  taskDigest: string;
  mandateDigest: string;
  challengeNonce: string;
  ownerMandateSignature: NonNullable<A2ADelegatedTask["mandateSignature"]>;
  decision: "accept" | "reject";
  decidedAt: string;
}

export async function createA2ACounterpartyMandateAcceptanceMessage(
  input: A2ACounterpartyMandateAcceptanceInput
): Promise<string> {
  const decidedTime = Date.parse(input.decidedAt);
  if (!/^[a-zA-Z0-9._-]{3,80}$/.test(input.remoteAgentId) ||
      !input.tenantId.trim() || !input.ownerId.trim() || !input.remoteTaskId.trim() ||
      !/^[0-9a-f]{64}$/.test(input.taskDigest) ||
      !/^[0-9a-f]{64}$/.test(input.mandateDigest) ||
      !/^[A-Za-z0-9_-]{43}$/.test(input.challengeNonce) ||
      !Number.isFinite(decidedTime) || !input.ownerMandateSignature) {
    throw new Error("INVALID_A2A_COUNTERPARTY_ACCEPTANCE_INPUT");
  }
  const endpoint = new URL(input.remoteAgentBaseUrl);
  if ((endpoint.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(endpoint.hostname)) ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("INVALID_A2A_COUNTERPARTY_ACCEPTANCE_INPUT");
  }
  const ownerMandateSignatureDigestBytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(a2aStableJson(input.ownerMandateSignature))
  );
  const ownerMandateSignatureDigest = a2aHex(new Uint8Array(ownerMandateSignatureDigestBytes));
  return a2aStableJson({
    domain: "TOMAN-A2A-MANDATE-DECISION-V1",
    protocolVersion: 1,
    decision: input.decision,
    remoteAgentId: input.remoteAgentId,
    remoteAgentBaseUrl: input.remoteAgentBaseUrl,
    tenantId: input.tenantId,
    ownerId: input.ownerId,
    remoteTaskId: input.remoteTaskId,
    taskDigest: input.taskDigest,
    mandateDigest: input.mandateDigest,
    challengeNonce: input.challengeNonce,
    ownerMandateSignatureDigest,
    decidedAt: new Date(decidedTime).toISOString()
  });
}

export interface A2AOwnerSigningKeyStatus {
  configured: boolean;
  tenantId: string;
  ownerId: string;
  keyId?: string;
  algorithm?: "ECDSA-P256-SHA256";
  createdAt?: string;
}

export interface A2AOwnerSigningKeyChallenge {
  challengeId: string;
  message: string;
  expiresAt: string;
}

export interface A2AOwnerPublicJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

export const A2A_NON_DELEGABLE_ACTIONS = [
  "payments", "asset_transfers", "contract_signatures",
  "government_filings", "blockchain_transactions", "binding_legal_decisions"
] as const;

export interface A2AMandateSignatureInput {
  tenantId: string;
  ownerId: string;
  integrationId: string;
  remoteAgentBaseUrl: string;
  task: string;
  skillId?: string;
  mandateNonce: string;
  mandate: {
    purpose: string;
    dataClasses: A2ADelegationMandate["dataClasses"];
    allowedOutputs: A2ADelegationMandate["allowedOutputs"];
    expiresAt: string;
    maxOutputCharacters?: number;
  };
}

function a2aStableJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(a2aStableJson).join(",") + "]";
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().map((key) =>
      JSON.stringify(key) + ":" + a2aStableJson(record[key])
    ).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

function a2aHex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

function a2aBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function createA2AMandateSigningMessageAsync(input: A2AMandateSignatureInput): Promise<{
  message: string;
  taskDigest: string;
  mandateDigest: string;
  mandate: A2ADelegationMandate;
}> {
  const expiry = Date.parse(input.mandate.expiresAt);
  if (!Number.isFinite(expiry)) throw new Error("INVALID_A2A_MANDATE_EXPIRY");
  const mandate: A2ADelegationMandate = {
    purpose: input.mandate.purpose.trim(),
    dataClasses: [...input.mandate.dataClasses],
    allowedOutputs: [...input.mandate.allowedOutputs],
    expiresAt: new Date(expiry).toISOString(),
    maxOutputCharacters: input.mandate.maxOutputCharacters ?? 12_000,
    nonDelegableActions: A2A_NON_DELEGABLE_ACTIONS
  };
  if (new Set(mandate.dataClasses).size !== mandate.dataClasses.length ||
      new Set(mandate.allowedOutputs).size !== mandate.allowedOutputs.length ||
      mandate.maxOutputCharacters < 500 || mandate.maxOutputCharacters > 32_000) {
    throw new Error("INVALID_A2A_MANDATE");
  }
  const canonicalTask = JSON.stringify({
    integrationId: input.integrationId,
    skillId: input.skillId ?? null,
    task: input.task
  });
  const [taskDigestBytes, mandateDigestBytes] = await Promise.all([
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalTask)),
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(a2aStableJson(mandate)))
  ]);
  const taskDigest = a2aHex(new Uint8Array(taskDigestBytes));
  const mandateDigest = a2aHex(new Uint8Array(mandateDigestBytes));
  const message = a2aStableJson({
    domain: "TOMAN-A2A-MANDATE-V1",
    tenantId: input.tenantId,
    ownerId: input.ownerId,
    integrationId: input.integrationId,
    remoteAgentBaseUrl: input.remoteAgentBaseUrl,
    confirmExternalDataSharing: true,
    confirmMandate: true,
    taskDigest,
    mandateDigest,
    mandateNonce: input.mandateNonce,
    mandate
  });
  return { message, taskDigest, mandateDigest, mandate };
}

export function createA2AMandateRevocationMessage(input: {
  tenantId: string;
  ownerId: string;
  delegationId: string;
  mandateDigest: string;
  revokedAt: string;
}): string {
  const timestamp = Date.parse(input.revokedAt);
  if (!Number.isFinite(timestamp)) throw new Error("INVALID_A2A_MANDATE_REVOCATION_TIMESTAMP");
  return a2aStableJson({
    domain: "TOMAN-A2A-MANDATE-REVOCATION-V1",
    tenantId: input.tenantId,
    ownerId: input.ownerId,
    delegationId: input.delegationId,
    mandateDigest: input.mandateDigest,
    revokedAt: new Date(timestamp).toISOString()
  });
}

export async function generateA2AOwnerSigningKeyPair(): Promise<{
  privateKey: CryptoKey;
  publicKeyJwk: A2AOwnerPublicJwk;
  keyId: string;
}> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]
  ) as CryptoKeyPair;
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  if (exported.kty !== "EC" || exported.crv !== "P-256" || !exported.x || !exported.y) {
    throw new Error("A2A_OWNER_PUBLIC_KEY_EXPORT_FAILED");
  }
  const publicKeyJwk: A2AOwnerPublicJwk = {
    kty: "EC", crv: "P-256", x: exported.x, y: exported.y
  };
  const keyIdDigest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(a2aStableJson(publicKeyJwk))
  );
  return { privateKey: pair.privateKey, publicKeyJwk, keyId: a2aHex(new Uint8Array(keyIdDigest)) };
}

export async function signA2AOwnerMessage(privateKey: CryptoKey, message: string): Promise<string> {
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(message)
  );
  return a2aBase64Url(new Uint8Array(signature));
}

export type AgentWorkflowStatus = "draft" | "active" | "paused" | "completed_reported" | "cancelled";
export type AgentWorkflowStepStatus =
  | "pending"
  | "in_progress"
  | "waiting_for_user"
  | "waiting_for_approval"
  | "blocked"
  | "completed_reported";
export type AgentWorkflowActionClass =
  | "read_only"
  | "draft_only"
  | "requires_human_approval"
  | "external";

export type AgentWorkflowExecutionStatus = "queued" | "running" | "succeeded" | "failed" | "dead";

export interface AgentWorkflowExecution {
  jobId: string;
  status: AgentWorkflowExecutionStatus;
  attempts: number;
  maxAttempts: number;
  updatedAt: string;
  resultDigest?: string;
  errorCode?: string;
}

export interface AgentWorkflowRetryPolicy {
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
}

export interface AgentNotification {
  id: string;
  tenantId: string;
  ownerId: string;
  kind: string;
  title: string;
  message: string;
  resource: { type: "workflow"; id: string; stepId?: string };
  createdAt: string;
  readAt?: string;
}

export interface AgentNotificationList {
  notifications: AgentNotification[];
  unreadCount: number;
}

export interface AgentWorkflowStep {
  id: string;
  order: number;
  title: string;
  description: string;
  actionClass: AgentWorkflowActionClass;
  dependsOn: string[];
  requiredInputs: string[];
  retryPolicy: AgentWorkflowRetryPolicy;
  status: AgentWorkflowStepStatus;
  createdAt: string;
  updatedAt: string;
  completionNote?: string;
  completionBasis?: "owner_reported";
  approvalId?: string;
  compensationApprovalId?: string;
  compensationExecution?: AgentWorkflowExecution;
  blockedReason?: string;
  execution?: AgentWorkflowExecution;
}

export interface AgentWorkflow {
  id: string;
  tenantId: string;
  ownerId: string;
  conversationId?: string;
  title: string;
  goal: string;
  status: AgentWorkflowStatus;
  revision: number;
  steps: AgentWorkflowStep[];
  history: Array<{
    id: string;
    type: string;
    actorId: string;
    stepId?: string;
    note?: string;
    createdAt: string;
    revision: number;
  }>;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAgentWorkflowInput {
  title: string;
  goal: string;
  conversationId?: string;
  steps: Array<{
    id: string;
    title: string;
    description: string;
    actionClass: AgentWorkflowActionClass;
    dependsOn?: string[];
    requiredInputs?: string[];
    retryPolicy?: Partial<AgentWorkflowRetryPolicy>;
  }>;
}

export type AgentExecutionJobStatus = "queued" | "running" | "succeeded" | "failed" | "dead";

export interface AgentExecutionJob {
  id: string;
  tenantId: string;
  ownerId: string;
  jobType: string;
  payload: {
    approvalId: string;
    approvalDigest: string;
    workflowBinding?: { workflowId: string; stepId: string; purpose?: "primary" | "compensation" };
    retryPolicy?: AgentWorkflowRetryPolicy;
  };
  status: AgentExecutionJobStatus;
  attempts: number;
  maxAttempts: number;
  idempotencyKey: string;
  runAt: string;
  createdAt: string;
  updatedAt: string;
  workerId?: string;
  leaseExpiresAt?: string;
  errorCode?: string;
  result?: unknown;
}

export interface AgentExecutionCapabilities {
  workerEnabled: boolean;
  queue: "postgresql" | "development-memory-only";
  registeredExecutors: string[];
}

export interface TomanAgentClientConfig {
  baseUrl: string;
  getAccessToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
}

export interface A2ACallbackCredentialRotationInput {
  expectedVersion: number;
  confirmCredentialRotation: true;
}

export interface A2ACallbackCredentialRotationResponse {
  task: A2ADelegatedTask;
  callbackCredential: { callbackId: string; version: number; token: string };
  pushNotifications: "configured" | "failed";
}

export class TomanAgentApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
    this.name = "TomanAgentApiError";
  }
}

/** SDK never stores credentials. The host application supplies a short-lived access token per request. */
export class TomanAgentClient {
  private readonly baseUrl: string;
  private readonly getAccessToken: () => Promise<string>;
  private readonly fetchImpl: typeof fetch;

  constructor(config: TomanAgentClientConfig) {
    const url = new URL(config.baseUrl);
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
      throw new Error("Agent API must use HTTPS except for local development");
    }
    this.baseUrl = url.toString().replace(/\/$/, "");
    this.getAccessToken = config.getAccessToken;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = await this.getAccessToken();
    if (!token) throw new Error("ACCESS_TOKEN_REQUIRED");
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("accept", "application/json");
    if (init.body) headers.set("content-type", "application/json");
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, { ...init, headers, cache: "no-store" });
    const body: unknown = await response.json().catch(() => ({}));
    if (!response.ok) {
      const code = body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error : "AGENT_API_ERROR";
      throw new TomanAgentApiError(response.status, code);
    }
    return body as T;
  }

  async listAgents(): Promise<{ agents: AgentDefinition[] }> {
    return this.request("/v1/agents");
  }

  async chat(input: { message: string; conversationId?: string; attachmentIds?: string[] }): Promise<AgentChatResponse> {
    return this.request("/v1/agent/chat", { method: "POST", body: JSON.stringify(input) });
  }

  /**
   * Streams assistant text deltas and then yields the complete structured chat result.
   * The access token is requested for each call and is never persisted by the SDK.
   */
  async *chatStream(
    input: { message: string; conversationId?: string; attachmentIds?: string[] },
    signal?: AbortSignal
  ): AsyncGenerator<AgentChatStreamEvent, void, void> {
    const token = await this.getAccessToken();
    if (!token) throw new Error("ACCESS_TOKEN_REQUIRED");
    const response = await this.fetchImpl(`${this.baseUrl}/v1/agent/chat/stream`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "text/event-stream",
        "content-type": "application/json"
      },
      body: JSON.stringify(input),
      cache: "no-store",
      ...(signal ? { signal } : {})
    });

    if (!response.ok) {
      const body: unknown = await response.json().catch(() => ({}));
      const code = body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error : "AGENT_API_ERROR";
      throw new TomanAgentApiError(response.status, code);
    }
    if (!response.body) throw new TomanAgentApiError(502, "AGENT_STREAM_BODY_MISSING");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let receivedBytes = 0;
    let completed = false;
    const maxBytes = 8 * 1024 * 1024;

    const parseFrame = (frame: string): AgentChatStreamEvent | { type: "error"; code: string } | null => {
      let event = "message";
      const data: string[] = [];
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      }
      if (!data.length) return null;
      let payload: unknown;
      try {
        payload = JSON.parse(data.join("\n"));
      } catch {
        throw new TomanAgentApiError(502, "AGENT_STREAM_INVALID_EVENT");
      }
      if (!payload || typeof payload !== "object") return null;
      if (event === "delta" && "text" in payload && typeof payload.text === "string") {
        return { type: "delta", text: payload.text };
      }
      if (event === "complete") return { type: "complete", response: payload as AgentChatResponse };
      if (event === "error") {
        const code = "error" in payload && typeof payload.error === "string" ? payload.error : "AGENT_STREAM_FAILED";
        return { type: "error", code };
      }
      return null;
    };

    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        receivedBytes += chunk.value.byteLength;
        if (receivedBytes > maxBytes) throw new TomanAgentApiError(502, "AGENT_STREAM_TOO_LARGE");
        buffer += decoder.decode(chunk.value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const event = parseFrame(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary + 2);
          if (event?.type === "error") throw new TomanAgentApiError(502, event.code);
          if (event?.type === "complete") completed = true;
          if (event) yield event;
          boundary = buffer.indexOf("\n\n");
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        const event = parseFrame(buffer);
        if (event?.type === "error") throw new TomanAgentApiError(502, event.code);
        if (event?.type === "complete") completed = true;
        if (event) yield event;
      }
      if (!completed) throw new TomanAgentApiError(502, "AGENT_STREAM_INCOMPLETE");
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  async listNotifications(input: { limit?: number; unreadOnly?: boolean } = {}): Promise<AgentNotificationList> {
    const params = new URLSearchParams();
    if (input.limit !== undefined) params.set("limit", String(input.limit));
    if (input.unreadOnly) params.set("unreadOnly", "true");
    const suffix = params.size ? "?" + params.toString() : "";
    return this.request("/v1/notifications" + suffix);
  }

  async markNotificationRead(id: string): Promise<{ notification: AgentNotification }> {
    return this.request(`/v1/notifications/${encodeURIComponent(id)}/read`, {
      method: "POST", body: JSON.stringify({})
    });
  }

  async createWorkflow(input: CreateAgentWorkflowInput): Promise<{ workflow: AgentWorkflow; execution: "not_started" }> {
    return this.request("/v1/workflows", { method: "POST", body: JSON.stringify(input) });
  }

  async listWorkflows(): Promise<{ workflows: AgentWorkflow[] }> {
    return this.request("/v1/workflows");
  }

  async getWorkflow(id: string): Promise<{ workflow: AgentWorkflow }> {
    return this.request(`/v1/workflows/${encodeURIComponent(id)}`);
  }

  async activateWorkflow(id: string): Promise<{ workflow: AgentWorkflow; execution: "manual_step_tracking_only" }> {
    return this.request(`/v1/workflows/${encodeURIComponent(id)}/activate`, { method: "POST", body: "{}" });
  }

  async pauseWorkflow(id: string, note?: string): Promise<{ workflow: AgentWorkflow }> {
    return this.request(`/v1/workflows/${encodeURIComponent(id)}/pause`, {
      method: "POST",
      body: JSON.stringify(note ? { note } : {})
    });
  }

  async resumeWorkflow(id: string): Promise<{ workflow: AgentWorkflow; execution: "manual_step_tracking_only" }> {
    return this.request(`/v1/workflows/${encodeURIComponent(id)}/resume`, { method: "POST", body: "{}" });
  }

  async cancelWorkflow(id: string, note?: string): Promise<{ workflow: AgentWorkflow }> {
    return this.request(`/v1/workflows/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
      body: JSON.stringify(note ? { note } : {})
    });
  }

  async updateWorkflowStep(
    workflowId: string,
    stepId: string,
    input: {
      status: Exclude<AgentWorkflowStepStatus, "pending">;
      note?: string;
      approvalId?: string;
    }
  ): Promise<{ workflow: AgentWorkflow; completionBasis?: "owner_reported" }> {
    return this.request(
      `/v1/workflows/${encodeURIComponent(workflowId)}/steps/${encodeURIComponent(stepId)}`,
      { method: "PATCH", body: JSON.stringify(input) }
    );
  }

  async dispatchWorkflowStep(workflowId: string, stepId: string): Promise<{
    workflow: AgentWorkflow;
    job: Pick<AgentExecutionJob, "id" | "status" | "attempts" | "maxAttempts" | "runAt" | "createdAt">;
    execution: "workflow_step_bound_to_execution_job";
  }> {
    return this.request(
      `/v1/workflows/${encodeURIComponent(workflowId)}/steps/${encodeURIComponent(stepId)}/dispatch`,
      { method: "POST", body: JSON.stringify({}) }
    );
  }

  async createWorkflowCompensation(
    workflowId: string,
    stepId: string,
    input: { toolName: string; summary: string; reason: string; input: Record<string, unknown> }
  ): Promise<{
    workflow: AgentWorkflow;
    approval: AgentApproval;
    execution: "not_executed_waiting_for_separate_human_approval";
  }> {
    return this.request(
      `/v1/workflows/${encodeURIComponent(workflowId)}/steps/${encodeURIComponent(stepId)}/compensation`,
      { method: "POST", body: JSON.stringify(input) }
    );
  }

  async dispatchWorkflowCompensation(workflowId: string, stepId: string): Promise<{
    workflow: AgentWorkflow;
    job: Pick<AgentExecutionJob, "id" | "status" | "attempts" | "maxAttempts" | "runAt" | "createdAt">;
    execution: "compensation_job_bound_to_workflow_step";
  }> {
    return this.request(
      `/v1/workflows/${encodeURIComponent(workflowId)}/steps/${encodeURIComponent(stepId)}/compensation/dispatch`,
      { method: "POST", body: JSON.stringify({}) }
    );
  }

  async getExecutionCapabilities(): Promise<AgentExecutionCapabilities> {
    return this.request("/v1/execution/capabilities");
  }

  async dispatchApproval(approvalId: string): Promise<{
    job: Pick<AgentExecutionJob, "id" | "status" | "attempts" | "maxAttempts" | "createdAt">;
    execution: "queued_for_registered_server_executor";
  }> {
    return this.request(`/v1/approvals/${encodeURIComponent(approvalId)}/dispatch`, {
      method: "POST",
      body: JSON.stringify({})
    });
  }

  async getExecutionJob(id: string): Promise<{ job: AgentExecutionJob }> {
    return this.request(`/v1/execution/jobs/${encodeURIComponent(id)}`);
  }

  async getConversation(id: string): Promise<unknown> {
    return this.request(`/v1/conversations/${encodeURIComponent(id)}`);
  }

  async getArtifact(id: string): Promise<AgentArtifact> {
    return this.request(`/v1/artifacts/${encodeURIComponent(id)}`);
  }

  async uploadAttachment(input: {
    conversationId: string;
    fileName: string;
    mimeType: string;
    bytes: Uint8Array;
  }): Promise<{ attachment: AgentAttachmentMetadata }> {
    const token = await this.getAccessToken();
    if (!token) throw new Error("ACCESS_TOKEN_REQUIRED");
    const params = new URLSearchParams({ fileName: input.fileName });
    const response = await this.fetchImpl(
      `${this.baseUrl}/v1/conversations/${encodeURIComponent(input.conversationId)}/attachments?${params.toString()}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          "content-type": "application/octet-stream",
          "x-file-mime": input.mimeType
        },
        body: input.bytes as BodyInit,
        cache: "no-store"
      }
    );
    const body: unknown = await response.json().catch(() => ({}));
    if (!response.ok) {
      const code = body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error : "ATTACHMENT_UPLOAD_FAILED";
      throw new TomanAgentApiError(response.status, code);
    }
    return body as { attachment: AgentAttachmentMetadata };
  }

  async listAttachments(conversationId: string): Promise<{ attachments: AgentAttachmentMetadata[] }> {
    return this.request(`/v1/conversations/${encodeURIComponent(conversationId)}/attachments`);
  }

  async listApprovals(): Promise<{ approvals: AgentApproval[] }> {
    return this.request("/v1/approvals");
  }

  async approve(id: string): Promise<{ approval: AgentApproval; execution: "not_executed"; nextStep: string }> {
    return this.request(`/v1/approvals/${encodeURIComponent(id)}/approve`, {
      method: "POST", body: JSON.stringify({})
    });
  }

  async reject(id: string, reason?: string): Promise<{ approval: AgentApproval }> {
    return this.request(`/v1/approvals/${encodeURIComponent(id)}/reject`, {
      method: "POST", body: JSON.stringify(reason ? { reason } : {})
    });
  }

  async searchLegalSources(input: { query: string; jurisdiction?: string; asOf?: string }): Promise<LegalSourceSearchResponse> {
    const params = new URLSearchParams({ q: input.query });
    if (input.jurisdiction) params.set("jurisdiction", input.jurisdiction);
    if (input.asOf) params.set("asOf", input.asOf);
    return this.request(`/v1/legal/sources/search?${params.toString()}`);
  }

  async listRemoteMcpIntegrations(): Promise<{ integrations: Array<{ id: string; name: string; url: string; enabled: boolean; allowedTools: string[] }> }> {
    return this.request("/v1/integrations/mcp");
  }

  async listRemoteA2AAgents(): Promise<{ agents: RemoteA2AAgent[] }> {
    return this.request("/v1/integrations/a2a");
  }

  async getA2AOwnerSigningKeyStatus(): Promise<A2AOwnerSigningKeyStatus> {
    return this.request("/v1/integrations/a2a/mandate-keys/active");
  }

  async createA2AOwnerSigningKeyChallenge(): Promise<A2AOwnerSigningKeyChallenge> {
    return this.request("/v1/integrations/a2a/mandate-keys/challenge", {
      method: "POST", body: JSON.stringify({})
    });
  }

  async registerA2AOwnerSigningKey(input: {
    challengeId: string;
    publicKeyJwk: A2AOwnerPublicJwk;
    proofSignature: string;
  }): Promise<{ configured: true; keyId: string; algorithm: "ECDSA-P256-SHA256"; createdAt: string }> {
    return this.request("/v1/integrations/a2a/mandate-keys/register", {
      method: "POST", body: JSON.stringify(input)
    });
  }

  async delegateToRemoteAgent(input: {
    integrationId: string;
    task: string;
    confirmExternalDataSharing: true;
    confirmMandate: true;
    mandate: Omit<A2ADelegationMandate, "nonDelegableActions">;
    mandateNonce: string;
    ownerSignature: { keyId: string; signature: string };
    skillId?: string;
  }): Promise<A2ADelegationResult> {
    const { integrationId, ...body } = input;
    return this.request(`/v1/integrations/a2a/${encodeURIComponent(integrationId)}/tasks`, {
      method: "POST",
      body: JSON.stringify(body)
    });
  }

  async listRemoteA2ATasks(input: { limit?: number } = {}): Promise<{ tasks: A2ADelegatedTask[] }> {
    const params = new URLSearchParams();
    if (input.limit !== undefined) params.set("limit", String(input.limit));
    const suffix = params.size ? "?" + params.toString() : "";
    return this.request("/v1/integrations/a2a/tasks" + suffix);
  }

  async getRemoteA2ATask(id: string): Promise<{ task: A2ADelegatedTask }> {
    return this.request(`/v1/integrations/a2a/tasks/${encodeURIComponent(id)}`);
  }

  async refreshRemoteA2ATask(id: string): Promise<{
    task: A2ADelegatedTask;
    trust: "untrusted_external_agent_content";
  }> {
    return this.request(`/v1/integrations/a2a/tasks/${encodeURIComponent(id)}/refresh`, {
      method: "POST", body: JSON.stringify({})
    });
  }

  async cancelRemoteA2ATask(
    id: string,
    confirmRemoteCancellation: true
  ): Promise<{ task: A2ADelegatedTask; remoteOperation: "cancel_requested" }> {
    return this.request(`/v1/integrations/a2a/tasks/${encodeURIComponent(id)}/cancel`, {
      method: "POST", body: JSON.stringify({ confirmRemoteCancellation })
    });
  }

  async rotateRemoteA2ACallbackCredential(
    id: string,
    input: A2ACallbackCredentialRotationInput
  ): Promise<A2ACallbackCredentialRotationResponse> {
    return this.request(
      `/v1/integrations/a2a/tasks/${encodeURIComponent(id)}/callback-credentials/rotate`,
      { method: "POST", body: JSON.stringify(input) }
    );
  }

  async revokeRemoteA2AMandate(id: string, input: {
    keyId: string;
    signature: string;
    revokedAt: string;
    confirmMandateRevocation: true;
  }): Promise<{
    task: A2ADelegatedTask;
    authority: "revoked_locally";
    remoteTaskCancellation: "separate_operation";
  }> {
    return this.request(
      `/v1/integrations/a2a/tasks/${encodeURIComponent(id)}/revoke-mandate`,
      { method: "POST", body: JSON.stringify(input) }
    );
  }

  async listRemoteMcpTools(integrationId: string): Promise<{ tools: Array<{ name: string; description: string; inputSchema: unknown; readOnly: boolean; destructive: boolean }> }> {
    return this.request(`/v1/integrations/mcp/${encodeURIComponent(integrationId)}/tools`);
  }

  async callRemoteMcpReadOnlyTool(input: {
    integrationId: string;
    toolName: string;
    arguments?: Record<string, unknown>;
  }): Promise<{ result: unknown; trust: "untrusted_external_mcp_content" }> {
    return this.request(
      `/v1/integrations/mcp/${encodeURIComponent(input.integrationId)}/tools/${encodeURIComponent(input.toolName)}/call`,
      { method: "POST", body: JSON.stringify({ arguments: input.arguments ?? {} }) }
    );
  }
}
