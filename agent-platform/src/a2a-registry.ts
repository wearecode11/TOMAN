import { createHash, createPublicKey, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import type { AgentStore } from "./store.ts";
import type { AgentAuditEvent, Principal } from "./types.ts";

const publicKeySchema = z.object({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  y: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
}).strict();

const registrationSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9._-]{3,80}$/),
  name: z.string().trim().min(2).max(160),
  baseUrl: z.string().url().max(2048),
  tokenEnv: z.string().regex(/^AGENT_REMOTE_A2A_TOKEN_[A-Z0-9_]{2,80}$/),
  allowedSkills: z.array(z.string().trim().min(1).max(128)).max(50).default([]),
  mandateAcceptancePublicKeyJwk: publicKeySchema,
  agentCardVerificationPublicKeyJwk: publicKeySchema,
  agentCardVerificationKeyId: z.string().trim().min(1).max(128).optional(),
  enabled: z.boolean().default(false)
}).strict();

export interface TenantA2ARegistration {
  id: string;
  tenantId: string;
  ownerId: string;
  name: string;
  baseUrl: string;
  tokenEnv: string;
  allowedSkills: string[];
  mandateAcceptancePublicKeyJwk: z.infer<typeof publicKeySchema>;
  mandateAcceptanceRequired: true;
  agentCardVerificationPublicKeyJwk: z.infer<typeof publicKeySchema>;
  agentCardVerificationKeyId?: string;
  agentCardSignatureRequired: true;
  enabled: boolean;
  status: "registered_not_activated" | "active" | "removed";
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  preflight?: {
    checkedAt: string;
    ready: boolean;
    blockers: string[];
    digest: string;
    configDigest: string;
  };
  activatedAt?: string;
  activatedBy?: string;
}

const REGISTRY_OWNER = "__tenant_a2a_registry__";
const RECORD_KIND = "tenant-a2a-registration";

function requireTenantAdmin(actor: Principal): void {
  if (!actor.scopes.includes("a2a:admin") && !actor.roles.includes("tenant_admin")) {
    throw new Error("A2A_TENANT_ADMIN_REQUIRED");
  }
}

function validatePublicKey(jwk: z.infer<typeof publicKeySchema>): void {
  const key = createPublicKey({ key: jwk, format: "jwk" });
  if (key.asymmetricKeyType !== "ec" ||
      key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("A2A_REGISTRY_PUBLIC_KEY_INVALID");
  }
}

function normalizeEndpoint(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password ||
      url.search || url.hash || (url.port && url.port !== "443")) {
    throw new Error("A2A_REGISTRY_ENDPOINT_INVALID");
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (isIP(hostname) || hostname === "localhost" || hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new Error("A2A_REGISTRY_ENDPOINT_HOST_INVALID");
  }
  url.hostname = hostname;
  url.port = "";
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url.toString().replace(/\/$/, "");
}

export class TenantA2ARegistry {
  constructor(private readonly store: AgentStore, private readonly env: NodeJS.ProcessEnv = process.env) {}

  async list(actor: Principal): Promise<Array<Omit<TenantA2ARegistration, "tokenEnv" | "mandateAcceptancePublicKeyJwk" | "agentCardVerificationPublicKeyJwk"> & {
    credentialConfigured: boolean;
    mandateAcceptanceKeyPinned: boolean;
    agentCardKeyPinned: boolean;
  }>> {
    requireTenantAdmin(actor);
    const records = (await this.store.list<TenantA2ARegistration>(
      actor.tenantId, REGISTRY_OWNER, RECORD_KIND
    )).filter((record) => record.status !== "removed");
    return records.map(({ tokenEnv, mandateAcceptancePublicKeyJwk, agentCardVerificationPublicKeyJwk, ...item }) => ({
      ...item,
      credentialConfigured: Boolean(this.env[tokenEnv]?.trim()),
      mandateAcceptanceKeyPinned: Boolean(mandateAcceptancePublicKeyJwk),
      agentCardKeyPinned: Boolean(agentCardVerificationPublicKeyJwk)
    }));
  }

  async register(actor: Principal, input: unknown) {
    requireTenantAdmin(actor);
    const parsed = registrationSchema.parse(input);
    if (parsed.enabled) throw new Error("A2A_REGISTRY_ACTIVATION_NOT_AVAILABLE_VIA_REGISTRATION");
    const baseUrl = normalizeEndpoint(parsed.baseUrl);
    validatePublicKey(parsed.mandateAcceptancePublicKeyJwk);
    validatePublicKey(parsed.agentCardVerificationPublicKeyJwk);
    const now = new Date().toISOString();
    const registration: TenantA2ARegistration = {
      id: parsed.id,
      tenantId: actor.tenantId,
      ownerId: REGISTRY_OWNER,
      name: parsed.name,
      baseUrl,
      tokenEnv: parsed.tokenEnv,
      allowedSkills: parsed.allowedSkills,
      mandateAcceptancePublicKeyJwk: parsed.mandateAcceptancePublicKeyJwk,
      mandateAcceptanceRequired: true,
      agentCardVerificationPublicKeyJwk: parsed.agentCardVerificationPublicKeyJwk,
      ...(parsed.agentCardVerificationKeyId
        ? { agentCardVerificationKeyId: parsed.agentCardVerificationKeyId } : {}),
      agentCardSignatureRequired: true,
      enabled: false,
      status: "registered_not_activated",
      createdBy: actor.subject,
      createdAt: now,
      updatedAt: now,
      revision: 1
    };
    const created = await this.store.putIfAbsent(
      actor.tenantId, REGISTRY_OWNER, RECORD_KIND, registration.id, registration
    );
    if (!created) throw new Error("A2A_REGISTRY_ENTRY_ALREADY_EXISTS");
    await this.store.appendAudit(this.auditEvent(actor, "a2a.registry.registered", registration.id, registration));
    return { registration: this.publicView(registration) };
  }

  async get(actor: Principal, id: string) {
    requireTenantAdmin(actor);
    const record = await this.owned(actor, id);
    return this.publicView(record);
  }

  async update(actor: Principal, id: string, input: unknown) {
    requireTenantAdmin(actor);
    const current = await this.owned(actor, id);
    const parsed = registrationSchema.omit({ id: true }).partial().strict().parse(input);
    if (parsed.enabled === true) throw new Error("A2A_REGISTRY_ACTIVATION_NOT_AVAILABLE_VIA_REGISTRATION");
    const {
      agentCardVerificationKeyId,
      mandateAcceptancePublicKeyJwk,
      agentCardVerificationPublicKeyJwk,
      name,
      baseUrl,
      tokenEnv,
      allowedSkills
    } = parsed;
    const next: TenantA2ARegistration = {
      ...current,
      name: name ?? current.name,
      baseUrl: baseUrl ? normalizeEndpoint(baseUrl) : current.baseUrl,
      tokenEnv: tokenEnv ?? current.tokenEnv,
      allowedSkills: allowedSkills ?? current.allowedSkills,
      enabled: false,
      ...(agentCardVerificationKeyId ? { agentCardVerificationKeyId } : {}),
      ...(mandateAcceptancePublicKeyJwk ? { mandateAcceptancePublicKeyJwk } : {}),
      ...(agentCardVerificationPublicKeyJwk ? { agentCardVerificationPublicKeyJwk } : {}),
      updatedAt: new Date().toISOString(),
      status: "registered_not_activated",
      revision: current.revision + 1
    };
    delete next.preflight;
    delete next.activatedAt;
    delete next.activatedBy;
    if (mandateAcceptancePublicKeyJwk) validatePublicKey(mandateAcceptancePublicKeyJwk);
    if (agentCardVerificationPublicKeyJwk) validatePublicKey(agentCardVerificationPublicKeyJwk);
    const event = this.auditEvent(actor, "a2a.registry.updated", id, next);
    const committed = await this.store.compareAndSwapWithAudit(
      actor.tenantId, REGISTRY_OWNER, RECORD_KIND, id, current.revision, next, event
    );
    if (!committed) throw new Error("A2A_REGISTRY_REVISION_CONFLICT");
    return this.publicView(next);
  }

  async recordPreflight(actor: Principal, id: string, result: {
    checkedAt: string; ready: boolean; blockers: string[];
  }): Promise<{ registrationRevision: number; preflightDigest: string }> {
    requireTenantAdmin(actor);
    const current = await this.owned(actor, id);
    const configDigest = this.configDigest(current);
    const digest = createHash("sha256").update(JSON.stringify({
      id, tenantId: actor.tenantId, configDigest, result
    })).digest("hex");
    const next: TenantA2ARegistration = {
      ...current,
      revision: current.revision + 1,
      updatedAt: new Date().toISOString(),
      preflight: {
        checkedAt: result.checkedAt,
        ready: result.ready,
        blockers: [...new Set(result.blockers)].slice(0, 50),
        digest,
        configDigest
      }
    };
    const event = this.auditEvent(actor, "a2a.registry.preflight_recorded", id, {
      revision: next.revision, digest, ready: result.ready, blockers: result.blockers
    });
    const committed = await this.store.compareAndSwapWithAudit(
      actor.tenantId, REGISTRY_OWNER, RECORD_KIND, id, current.revision, next, event
    );
    if (!committed) throw new Error("A2A_REGISTRY_REVISION_CONFLICT");
    return { registrationRevision: next.revision, preflightDigest: digest };
  }

  async activate(actor: Principal, id: string, input: {
    expectedRevision: number; preflightDigest: string; confirmActivation: true;
  }) {
    requireTenantAdmin(actor);
    if (input.confirmActivation !== true || !Number.isSafeInteger(input.expectedRevision) ||
        !/^[0-9a-f]{64}$/.test(input.preflightDigest)) {
      throw new Error("A2A_ACTIVATION_CONFIRMATION_INVALID");
    }
    const current = await this.owned(actor, id);
    if (current.revision !== input.expectedRevision) throw new Error("A2A_REGISTRY_REVISION_CONFLICT");
    const proof = current.preflight;
    if (!proof || proof.digest !== input.preflightDigest ||
        proof.configDigest !== this.configDigest(current)) {
      throw new Error("A2A_PREFLIGHT_PROOF_MISSING_OR_STALE");
    }
    const checkedAt = Date.parse(proof.checkedAt);
    const ageMs = Date.now() - checkedAt;
    if (!Number.isFinite(checkedAt) || ageMs < 0 || ageMs > 120_000) {
      throw new Error("A2A_PREFLIGHT_PROOF_EXPIRED");
    }
    if (!proof.ready || proof.blockers.length > 0) {
      throw new Error("A2A_PREFLIGHT_BLOCKERS_PRESENT");
    }
    if (current.status !== "registered_not_activated" || current.enabled) {
      throw new Error("A2A_REGISTRY_NOT_ACTIVATABLE");
    }
    const now = new Date().toISOString();
    const next: TenantA2ARegistration = {
      ...current, enabled: true, status: "active", revision: current.revision + 1,
      activatedAt: now, activatedBy: actor.subject, updatedAt: now
    };
    const event = this.auditEvent(actor, "a2a.registry.activated", id, {
      revision: next.revision, preflightDigest: proof.digest, configDigest: proof.configDigest
    });
    const committed = await this.store.compareAndSwapWithAudit(
      actor.tenantId, REGISTRY_OWNER, RECORD_KIND, id, current.revision, next, event
    );
    if (!committed) throw new Error("A2A_REGISTRY_REVISION_CONFLICT");
    return this.publicView(next);
  }

  async remove(actor: Principal, id: string): Promise<void> {
    requireTenantAdmin(actor);
    const current = await this.owned(actor, id);
    const removedAt = new Date().toISOString();
    const next: TenantA2ARegistration = {
      ...current, status: "removed", enabled: false, revision: current.revision + 1,
      updatedAt: removedAt
    };
    delete next.preflight;
    const event = this.auditEvent(actor, "a2a.registry.removed", id, { id, tenantId: actor.tenantId, removedAt });
    const committed = await this.store.compareAndSwapWithAudit(
      actor.tenantId, REGISTRY_OWNER, RECORD_KIND, id, current.revision, next, event
    );
    if (!committed) throw new Error("A2A_REGISTRY_REVISION_CONFLICT");
  }

  private configDigest(record: TenantA2ARegistration): string {
    return createHash("sha256").update(JSON.stringify({
      id: record.id, tenantId: record.tenantId, name: record.name, baseUrl: record.baseUrl,
      tokenEnv: record.tokenEnv, allowedSkills: record.allowedSkills,
      mandateAcceptancePublicKeyJwk: record.mandateAcceptancePublicKeyJwk,
      mandateAcceptanceRequired: record.mandateAcceptanceRequired,
      credentialFingerprint: createHash("sha256").update(this.env[record.tokenEnv]?.trim() ?? "").digest("hex"),
      agentCardVerificationPublicKeyJwk: record.agentCardVerificationPublicKeyJwk,
      agentCardVerificationKeyId: record.agentCardVerificationKeyId,
      agentCardSignatureRequired: record.agentCardSignatureRequired
    })).digest("hex");
  }

  private auditEvent(actor: Principal, eventType: string, targetId: string, value: unknown): AgentAuditEvent {
    return {
      id: randomUUID(), tenantId: actor.tenantId, actorId: actor.subject,
      agentId: "a2a-registry", eventType, targetId,
      inputDigest: createHash("sha256").update(JSON.stringify(value)).digest("hex"),
      outcome: "success", createdAt: new Date().toISOString()
    };
  }

  private async owned(actor: Principal, id: string): Promise<TenantA2ARegistration> {
    const record = await this.store.get<TenantA2ARegistration>(
      actor.tenantId, REGISTRY_OWNER, RECORD_KIND, id
    );
    if (!record || record.tenantId !== actor.tenantId || record.id !== id ||
        (record as unknown as { status?: string }).status === "removed") {
      throw new Error("A2A_REGISTRY_ENTRY_NOT_FOUND");
    }
    return record;
  }

  private publicView(record: TenantA2ARegistration) {
    const {
      ownerId: _ownerId,
      tokenEnv: _tokenEnv,
      mandateAcceptancePublicKeyJwk: _acceptanceKey,
      agentCardVerificationPublicKeyJwk: _cardKey,
      ...safe
    } = record;
    return {
      ...safe,
      credentialConfigured: Boolean(this.env[record.tokenEnv]?.trim()),
      mandateAcceptanceKeyPinned: true,
      agentCardKeyPinned: true
    };
  }
}
