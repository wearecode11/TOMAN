import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { AgentStore } from "./store.ts";
import type { AgentAuditEvent, Principal } from "./types.ts";
import { OrganizationAccessService, type OrganizationRecord } from "./organizations.ts";

const RECORD_OWNER = "__toman_carrier_webhook__";
const RECORD_KIND = "carrier-webhook-quarantine";
const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_SKEW_SECONDS = 300;

export type CarrierWebhookReviewStatus =
  | "pending_review"
  | "accepted_for_mapping"
  | "rejected";

export interface CarrierWebhookProviderConfig {
  providerId: string;
  tenantId: string;
  organizationId: string;
  secretHex: string;
  maxSkewSeconds: number;
}

export interface QuarantinedCarrierWebhook {
  id: string;
  tenantId: string;
  ownerId: typeof RECORD_OWNER;
  organizationId: string;
  providerId: string;
  eventId: string;
  signatureTimestamp: string;
  payloadDigest: string;
  payloadBase64: string;
  payloadBytes: number;
  quarantineReason: "INVALID_JSON" | "AWAITING_PROVIDER_MAPPING_AND_HUMAN_REVIEW";
  status: CarrierWebhookReviewStatus;
  revision: number;
  receivedAt: string;
  reviewedAt?: string;
  reviewedBy?: string;
  reviewEvidenceDigest?: string;
}

export interface PublicCarrierWebhook {
  id: string;
  organizationId: string;
  providerId: string;
  eventId: string;
  signatureTimestamp: string;
  payloadDigest: string;
  payloadBytes: number;
  quarantineReason: QuarantinedCarrierWebhook["quarantineReason"];
  status: CarrierWebhookReviewStatus;
  revision: number;
  receivedAt: string;
  reviewedAt?: string;
  reviewedBy?: string;
  reviewEvidenceDigest?: string;
  authoritativeTimeline: "not_appended";
}

export interface CarrierWebhookHeaders {
  eventId: string;
  timestamp: string;
  signature: string;
}

export interface CarrierWebhookIngressResult {
  duplicate: boolean;
  webhook: PublicCarrierWebhook;
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeHeader(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength ||
      /[\r\n\u0000]/.test(value)) {
    throw new Error("INVALID_CARRIER_WEBHOOK_HEADER:" + name);
  }
  return value;
}

function webhookRecordId(providerId: string, eventId: string): string {
  return sha256(providerId + "\u0000" + eventId);
}

function auditEvent(
  actor: { tenantId: string; subject: string },
  eventType: string,
  recordId: string,
  payload: unknown,
  at: string
): AgentAuditEvent {
  return {
    id: randomUUID(),
    tenantId: actor.tenantId,
    actorId: actor.subject,
    agentId: "carrier-webhook-ingress",
    eventType,
    targetId: recordId,
    inputDigest: sha256(Buffer.from(JSON.stringify(payload), "utf8")),
    outcome: "success",
    createdAt: at
  };
}

function publicRecord(record: QuarantinedCarrierWebhook): PublicCarrierWebhook {
  return {
    id: record.id,
    organizationId: record.organizationId,
    providerId: record.providerId,
    eventId: record.eventId,
    signatureTimestamp: record.signatureTimestamp,
    payloadDigest: record.payloadDigest,
    payloadBytes: record.payloadBytes,
    quarantineReason: record.quarantineReason,
    status: record.status,
    revision: record.revision,
    receivedAt: record.receivedAt,
    ...(record.reviewedAt ? { reviewedAt: record.reviewedAt } : {}),
    ...(record.reviewedBy ? { reviewedBy: record.reviewedBy } : {}),
    ...(record.reviewEvidenceDigest ? { reviewEvidenceDigest: record.reviewEvidenceDigest } : {}),
    authoritativeTimeline: "not_appended"
  };
}

function parseProviderConfigs(env: NodeJS.ProcessEnv): CarrierWebhookProviderConfig[] {
  const raw = env.TOMAN_CARRIER_WEBHOOK_CONFIG_JSON ?? "";
  if (!raw.trim()) return [];
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    throw new Error("TOMAN_CARRIER_WEBHOOK_CONFIG_JSON_INVALID");
  }
  if (!Array.isArray(decoded) || decoded.length > 32) {
    throw new Error("TOMAN_CARRIER_WEBHOOK_CONFIG_JSON_INVALID");
  }
  const seen = new Set<string>();
  return decoded.map((item): CarrierWebhookProviderConfig => {
    if (!item || typeof item !== "object") throw new Error("TOMAN_CARRIER_WEBHOOK_CONFIG_JSON_INVALID");
    const row = item as Record<string, unknown>;
    const providerId = typeof row.providerId === "string" ? row.providerId : "";
    const tenantId = typeof row.tenantId === "string" ? row.tenantId : "";
    const organizationId = typeof row.organizationId === "string" ? row.organizationId : "";
    const secretHex = typeof row.secretHex === "string" ? row.secretHex : "";
    const maxSkewSeconds = row.maxSkewSeconds === undefined ? DEFAULT_SKEW_SECONDS : row.maxSkewSeconds;
    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(providerId) ||
        !/^[a-zA-Z0-9._:-]{1,128}$/.test(tenantId) ||
        !/^[0-9a-fA-F-]{16,64}$/.test(organizationId) ||
        !/^[a-fA-F0-9]{64,128}$/.test(secretHex) ||
        typeof maxSkewSeconds !== "number" || !Number.isInteger(maxSkewSeconds) ||
        maxSkewSeconds < 30 || maxSkewSeconds > 900) {
      throw new Error("TOMAN_CARRIER_WEBHOOK_CONFIG_JSON_INVALID");
    }
    const key = providerId;
    if (seen.has(key)) throw new Error("TOMAN_CARRIER_WEBHOOK_PROVIDER_DUPLICATE");
    seen.add(key);
    return { providerId, tenantId, organizationId, secretHex, maxSkewSeconds };
  });
}

/**
 * Provider-neutral HMAC ingress. It accepts no unsigned callback, stores no
 * authoritative shipment event, and keeps signed payloads encrypted in the
 * AgentStore quarantine until a human reviewer approves normalization.
 */
export class CarrierWebhookService {
  private readonly providers: Map<string, CarrierWebhookProviderConfig>;
  private readonly organizations: OrganizationAccessService;

  constructor(
    private readonly store: AgentStore,
    env: NodeJS.ProcessEnv = process.env
  ) {
    this.providers = new Map(parseProviderConfigs(env).map((provider) => [provider.providerId, provider]));
    this.organizations = new OrganizationAccessService(store);
  }

  configuredProviders(): string[] {
    return [...this.providers.keys()].sort();
  }

  async verifyAndQuarantine(
    providerIdInput: string,
    rawBody: Buffer,
    headersInput: CarrierWebhookHeaders
  ): Promise<CarrierWebhookIngressResult> {
    const providerId = safeHeader(providerIdInput, "provider", 64);
    const config = this.providers.get(providerId);
    if (!config) throw new Error("CARRIER_WEBHOOK_PROVIDER_NOT_CONFIGURED");
    if (!Buffer.isBuffer(rawBody) || rawBody.length === 0 || rawBody.length > MAX_BODY_BYTES) {
      throw new Error("CARRIER_WEBHOOK_BODY_SIZE_INVALID");
    }

    const eventId = safeHeader(headersInput.eventId, "event-id", 160);
    if (!/^[A-Za-z0-9._:-]{1,160}$/.test(eventId)) {
      throw new Error("INVALID_CARRIER_WEBHOOK_HEADER:event-id");
    }
    const timestamp = safeHeader(headersInput.timestamp, "timestamp", 12);
    if (!/^\d{1,12}$/.test(timestamp)) throw new Error("CARRIER_WEBHOOK_TIMESTAMP_INVALID");
    const timestampSeconds = Number(timestamp);
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(timestampSeconds) ||
        Math.abs(nowSeconds - timestampSeconds) > config.maxSkewSeconds) {
      throw new Error("CARRIER_WEBHOOK_TIMESTAMP_OUT_OF_WINDOW");
    }

    const signature = safeHeader(headersInput.signature, "signature", 80);
    const match = /^sha256=([a-f0-9]{64})$/.exec(signature);
    if (!match) throw new Error("CARRIER_WEBHOOK_SIGNATURE_INVALID");
    const secret = Buffer.from(config.secretHex, "hex");
    const supplied = Buffer.from(match[1]!, "hex");
    const expected = createHmac("sha256", secret)
      .update(timestamp + "." + eventId + ".", "utf8")
      .update(rawBody)
      .digest();
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw new Error("CARRIER_WEBHOOK_SIGNATURE_INVALID");
    }

    let quarantineReason: QuarantinedCarrierWebhook["quarantineReason"] =
      "AWAITING_PROVIDER_MAPPING_AND_HUMAN_REVIEW";
    try {
      JSON.parse(rawBody.toString("utf8"));
    } catch {
      quarantineReason = "INVALID_JSON";
    }
    const id = webhookRecordId(providerId, eventId);
    const payloadDigest = sha256(rawBody);
    const existing = await this.store.get<QuarantinedCarrierWebhook>(
      config.tenantId, RECORD_OWNER, RECORD_KIND, id
    );
    if (existing) {
      if (existing.payloadDigest !== payloadDigest) throw new Error("CARRIER_WEBHOOK_REPLAY_CONFLICT");
      return { duplicate: true, webhook: publicRecord(existing) };
    }

    const receivedAt = new Date().toISOString();
    const record: QuarantinedCarrierWebhook = {
      id,
      tenantId: config.tenantId,
      ownerId: RECORD_OWNER,
      organizationId: config.organizationId,
      providerId,
      eventId,
      signatureTimestamp: timestamp,
      payloadDigest,
      payloadBase64: rawBody.toString("base64"),
      payloadBytes: rawBody.length,
      quarantineReason,
      status: "pending_review",
      revision: 1,
      receivedAt
    };
    const audit = auditEvent(
      { tenantId: config.tenantId, subject: "carrier:" + providerId },
      "carrier.webhook.quarantined", id,
      { providerId, eventId, payloadDigest, payloadBytes: rawBody.length, quarantineReason },
      receivedAt
    );
    const inserted = await this.store.putIfAbsentWithAudit(
      config.tenantId, RECORD_OWNER, RECORD_KIND, id, record, audit
    );
    if (inserted) return { duplicate: false, webhook: publicRecord(record) };

    const raced = await this.store.get<QuarantinedCarrierWebhook>(
      config.tenantId, RECORD_OWNER, RECORD_KIND, id
    );
    if (!raced) throw new Error("CARRIER_WEBHOOK_REPLAY_STATE_UNAVAILABLE");
    if (raced.payloadDigest !== payloadDigest) throw new Error("CARRIER_WEBHOOK_REPLAY_CONFLICT");
    return { duplicate: true, webhook: publicRecord(raced) };
  }

  async listQuarantine(actor: Principal, organizationId: string): Promise<PublicCarrierWebhook[]> {
    const organization = await this.organizations.getForMember(actor, organizationId);
    this.requireReviewer(organization, actor.subject);
    const records = await this.store.list<QuarantinedCarrierWebhook>(
      actor.tenantId, RECORD_OWNER, RECORD_KIND
    );
    return records
      .filter((record) => record.organizationId === organizationId)
      .sort((left, right) => right.receivedAt.localeCompare(left.receivedAt))
      .slice(0, 100)
      .map(publicRecord);
  }

  async review(
    actor: Principal,
    organizationId: string,
    webhookId: string,
    decision: "accepted_for_mapping" | "rejected",
    reviewEvidenceDigest: string
  ): Promise<PublicCarrierWebhook> {
    if (!/^[a-f0-9]{64}$/.test(reviewEvidenceDigest)) {
      throw new Error("INVALID_CARRIER_WEBHOOK_REVIEW_DIGEST");
    }
    const organization = await this.organizations.getForMember(actor, organizationId);
    this.requireReviewer(organization, actor.subject);
    const current = await this.store.get<QuarantinedCarrierWebhook>(
      actor.tenantId, RECORD_OWNER, RECORD_KIND, webhookId
    );
    if (!current || current.organizationId !== organizationId) {
      throw new Error("CARRIER_WEBHOOK_QUARANTINE_NOT_FOUND");
    }
    if (current.status !== "pending_review") throw new Error("CARRIER_WEBHOOK_ALREADY_REVIEWED");
    const now = new Date().toISOString();
    const next: QuarantinedCarrierWebhook = {
      ...current,
      status: decision,
      revision: current.revision + 1,
      reviewedAt: now,
      reviewedBy: actor.subject,
      reviewEvidenceDigest
    };
    const eventType = decision === "rejected"
      ? "carrier.webhook.review.rejected"
      : "carrier.webhook.review.accepted_for_mapping";
    const committed = await this.store.compareAndSwapWithAudit(
      actor.tenantId, RECORD_OWNER, RECORD_KIND, webhookId, current.revision, next,
      auditEvent(actor, eventType, webhookId, {
        organizationId, providerId: current.providerId, eventId: current.eventId,
        decision, reviewEvidenceDigest
      }, now)
    );
    if (!committed) throw new Error("CARRIER_WEBHOOK_REVIEW_REVISION_CONFLICT");
    return publicRecord(next);
  }

  private requireReviewer(organization: OrganizationRecord, subjectId: string): void {
    const member = Object.hasOwn(organization.members, subjectId)
      ? organization.members[subjectId]
      : undefined;
    if (!member || member.status !== "active" ||
        (!member.roles.includes("org_admin") && !member.roles.includes("inspector"))) {
      throw new Error("CARRIER_WEBHOOK_REVIEW_FORBIDDEN");
    }
  }
}

