import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import type { AgentAuditEvent, PendingApproval } from "./types.ts";
import { pendingApprovalDigest } from "./approvals.ts";
import { appendShipmentTrackingEvent as applyShipmentTrackingEvent, type AppendTrackingResult, type ShipmentTrackingEvent, type ShipmentTrackingSnapshot } from "./logistics.ts";

export interface AgentStoreCommitOptions {
  linkedRecords?: Array<{ kind: "approval" | "notification"; id: string; value: unknown }>;
}

export interface FleetAssignmentAcceptanceCommitInput {
  tenantId: string;
  organizationId: string;
  actorId: string;
  expectedOrganizationRevision: number;
  nextOrganization: unknown;
  shipmentOwnerId: string;
  shipmentId: string;
  event: ShipmentTrackingEvent;
  audits: AgentAuditEvent[];
  assignmentIndex: {
    id: string; tenantId: string; ownerId: string; organizationId: string;
    shipmentId: string; shipmentOwnerId: string; driverSubjectId: string; assignmentId: string;
  };
}

export interface ApprovalDecisionCommitInput {
  tenantId: string;
  ownerId: string;
  approvalId: string;
  expectedApprovalDigest: string;
  decision: "approved" | "rejected";
  decidedAt: string;
  decisionReason?: string;
  audit: AgentAuditEvent;
}

export interface RemoteA2AMandateRevocationCommitInput {
  tenantId: string;
  ownerId: string;
  delegationId: string;
  expectedMandateDigest: string;
  revokedAt: string;
  revocation: {
    keyId: string;
    signature: string;
    signedPayloadDigest: string;
  };
  audit: AgentAuditEvent;
}

export interface RemoteA2ATaskSyncCommitInput {
  tenantId: string;
  ownerId: string;
  delegationId: string;
  expectedRemoteTaskId: string;
  patch: {
    state: string;
    stateCategory: string;
    outputText?: string[];
    mandateStatus?: "expired";
    counterpartyAcceptanceStatus?: "accepted" | "rejected" | "not_configured" | "missing" | "invalid";
    counterpartyAcceptance?: {
      algorithm: "ECDSA-P256-SHA256";
      keyId: string;
      signature: string;
      decision: "accept" | "reject";
      decidedAt: string;
      signedPayloadDigest: string;
    };
    updatedAt: string;
    lastSyncedAt: string;
  };
  audit: AgentAuditEvent;
}

export interface RemoteA2ACallbackCommitInput {
  tenantId: string;
  ownerId: string;
  delegationId: string;
  expectedRemoteTaskId: string;
  eventId: string;
  eventDigest: string;
  eventType: string;
  eventTimestamp?: string;
  credentialVersion: number;
  receivedAt: string;
  patch: {
    state?: string;
    stateCategory?: string;
    outputText?: string[];
    appendOutputText?: boolean;
    outputLimit?: number;
    mandateStatus?: "owner_signed" | "owner_confirmed_local_policy" | "expired" | "revoked";
  };
  audit: AgentAuditEvent;
}

export interface RemoteA2ACallbackCredentialRotationCommitInput {
  tenantId: string;
  ownerId: string;
  delegationId: string;
  callbackId: string;
  expectedRemoteTaskId: string;
  expectedCredentialVersion: number;
  nextTokenHash: string;
  rotatedAt: string;
  audit: AgentAuditEvent;
}

export interface RemoteA2ACallbackCredentialRotationStatusCommitInput {
  tenantId: string;
  ownerId: string;
  delegationId: string;
  expectedCredentialVersion: number;
  pushStatus: "configured" | "failed";
  updatedAt: string;
  audit: AgentAuditEvent;
}

export interface AgentStore {
  get<T>(tenantId: string, ownerId: string, kind: string, id: string): Promise<T | undefined>;
  put<T>(tenantId: string, ownerId: string, kind: string, id: string, value: T): Promise<void>;
  putIfAbsent<T>(tenantId: string, ownerId: string, kind: string, id: string, value: T): Promise<boolean>;
  putIfAbsentWithAudit<T>(tenantId: string, ownerId: string, kind: string, id: string, value: T, event: AgentAuditEvent): Promise<boolean>;
  compareAndSwapWithAudit<T>(
    tenantId: string,
    ownerId: string,
    kind: string,
    id: string,
    expectedRevision: number,
    value: T,
    event: AgentAuditEvent,
    options?: AgentStoreCommitOptions
  ): Promise<boolean>;
  list<T>(tenantId: string, ownerId: string, kind: string): Promise<T[]>;
  decideApproval(input: ApprovalDecisionCommitInput): Promise<"approved" | "rejected" | "conflict" | "expired" | "not_found">;
  commitRemoteA2ACallback(input: RemoteA2ACallbackCommitInput): Promise<"applied" | "stale" | "duplicate" | "revoked" | "credential_rotated">;
  rotateRemoteA2ACallbackCredential(input: RemoteA2ACallbackCredentialRotationCommitInput): Promise<
    { status: "rotated"; credentialVersion: number } | { status: "conflict" | "revoked" | "not_found" }
  >;
  finishRemoteA2ACallbackCredentialRotation(input: RemoteA2ACallbackCredentialRotationStatusCommitInput): Promise<
    "updated" | "revoked" | "superseded"
  >;
  commitRemoteA2ATaskSync(input: RemoteA2ATaskSyncCommitInput): Promise<"updated" | "revoked">;
  revokeRemoteA2AMandate(input: RemoteA2AMandateRevocationCommitInput): Promise<"revoked" | "already_revoked">;
  rotateA2AOwnerSigningKey(input: {
    tenantId: string;
    ownerId: string;
    expectedKeyId: string;
    nextKey: unknown;
    audit: AgentAuditEvent;
  }): Promise<"rotated" | "conflict" | "not_found">;
  createShipmentTracking(
    tenantId: string, ownerId: string, snapshot: ShipmentTrackingSnapshot, audit: AgentAuditEvent
  ): Promise<boolean>;
  appendShipmentTrackingEvent(
    tenantId: string, ownerId: string, shipmentId: string,
    event: ShipmentTrackingEvent, audit: AgentAuditEvent
  ): Promise<AppendTrackingResult>;
  commitFleetAssignmentAcceptance(input: FleetAssignmentAcceptanceCommitInput): Promise<boolean>;
  appendAudit(event: AgentAuditEvent): Promise<void>;
  close(): Promise<void>;
}

function validateA2ARegistrationInsert(
  tenantId: string,
  ownerId: string,
  kind: string,
  id: string,
  value: unknown,
  event: AgentAuditEvent
): void {
  const candidate = value as { id?: unknown; tenantId?: unknown; ownerId?: unknown; revision?: unknown } | null;
  if (kind !== "tenant-a2a-registration" || ownerId !== "__tenant_a2a_registry__" ||
      !candidate || candidate.id !== id || candidate.tenantId !== tenantId ||
      candidate.ownerId !== ownerId || candidate.revision !== 1 ||
      event.tenantId !== tenantId || event.targetId !== id ||
      !event.actorId || !event.agentId || !event.eventType || !event.id) {
    throw new Error("INVALID_A2A_REGISTRATION_CREATE");
  }
}


function validateAuditedRecordInsert(
  tenantId: string, ownerId: string, kind: string, id: string, value: unknown, event: AgentAuditEvent
): void {
  if (kind === "tenant-a2a-registration") {
    validateA2ARegistrationInsert(tenantId, ownerId, kind, id, value, event);
    return;
  }
  const candidate = value as {
    id?: unknown; tenantId?: unknown; ownerId?: unknown; revision?: unknown;
    createdBy?: unknown; members?: Record<string, { roles?: unknown; status?: unknown }>;
    organizationId?: unknown; shipmentId?: unknown; subjectId?: unknown; permission?: unknown; status?: unknown;
  } | null;
  if (!candidate || candidate.id !== id || candidate.tenantId !== tenantId ||
      candidate.ownerId !== ownerId || candidate.revision !== 1 ||
      event.tenantId !== tenantId || event.targetId !== id ||
      !event.actorId || !event.agentId || !event.eventType || !event.id) {
    throw new Error("INVALID_AUDITED_RECORD_INSERT");
  }
  if (kind === "organization") {
    const member = candidate.members && Object.hasOwn(candidate.members, event.actorId)
      ? candidate.members[event.actorId] : undefined;
    if (ownerId !== "__toman_org_registry__" || candidate.createdBy !== event.actorId ||
        candidate.status !== "active" || !member || member.status !== "active" ||
        !Array.isArray(member.roles) || !member.roles.includes("org_admin")) {
      throw new Error("INVALID_ORGANIZATION_CREATE");
    }
    return;
  }
  if (kind === "shipment-access") {
    if (ownerId !== "__toman_shipment_acl__" || candidate.createdBy !== event.actorId ||
        candidate.status !== "active" || typeof candidate.organizationId !== "string" ||
        typeof candidate.shipmentId !== "string" || typeof candidate.subjectId !== "string" ||
        (candidate.permission !== "read" && candidate.permission !== "write")) {
      throw new Error("INVALID_SHIPMENT_ACCESS_CREATE");
    }
    return;
  }
  if (kind === "carrier-webhook-quarantine") {
    const webhook = candidate as typeof candidate & {
      providerId?: unknown; eventId?: unknown; organizationId?: unknown;
      payloadDigest?: unknown; payloadBase64?: unknown; quarantineReason?: unknown;
      signatureTimestamp?: unknown; receivedAt?: unknown;
    };
    if (ownerId !== "__toman_carrier_webhook__" || webhook.status !== "pending_review" ||
        typeof webhook.providerId !== "string" || !/^[a-z0-9][a-z0-9._-]{1,63}$/.test(webhook.providerId) ||
        typeof webhook.eventId !== "string" || webhook.eventId.length < 1 || webhook.eventId.length > 160 ||
        typeof webhook.organizationId !== "string" || webhook.organizationId.length < 1 ||
        typeof webhook.payloadDigest !== "string" || !/^[a-f0-9]{64}$/.test(webhook.payloadDigest) ||
        typeof webhook.payloadBase64 !== "string" || webhook.payloadBase64.length > 350_000 ||
        (webhook.quarantineReason !== "INVALID_JSON" &&
          webhook.quarantineReason !== "AWAITING_PROVIDER_MAPPING_AND_HUMAN_REVIEW") ||
        typeof webhook.signatureTimestamp !== "string" || !/^\d{1,12}$/.test(webhook.signatureTimestamp) ||
        typeof webhook.receivedAt !== "string" || !Number.isFinite(Date.parse(webhook.receivedAt)) ||
        event.actorId !== "carrier:" + webhook.providerId ||
        event.eventType !== "carrier.webhook.quarantined") {
      throw new Error("INVALID_CARRIER_WEBHOOK_QUARANTINE_RECORD");
    }
    return;
  }
  throw new Error("AUDITED_INSERT_KIND_NOT_ALLOWED");
}

function validateRevisionedRecord(
  tenantId: string, ownerId: string, kind: string, id: string,
  expectedRevision: number, value: unknown, event: AgentAuditEvent
): void {
  const validKind = ["workflow", "tenant-a2a-registration", "organization", "shipment-access",
    "carrier-webhook-quarantine"].includes(kind);
  const validOwner =
    kind === "tenant-a2a-registration" ? ownerId === "__tenant_a2a_registry__" :
    kind === "organization" ? ownerId === "__toman_org_registry__" :
    kind === "shipment-access" ? ownerId === "__toman_shipment_acl__" :
    kind === "carrier-webhook-quarantine" ? ownerId === "__toman_carrier_webhook__" :
    kind === "workflow";
  const candidate = value as { id?: unknown; tenantId?: unknown; ownerId?: unknown; revision?: unknown } | null;
  if (!validKind || !validOwner || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    throw new Error("INVALID_REVISIONED_RECORD");
  }
  if (!candidate || candidate.id !== id || candidate.tenantId !== tenantId || candidate.ownerId !== ownerId ||
      event.tenantId !== tenantId || event.targetId !== id) {
    throw new Error("REVISIONED_RECORD_OWNER_MISMATCH");
  }
  if (candidate.revision !== expectedRevision + 1) throw new Error("INVALID_NEXT_RECORD_REVISION");
}

function assertGenericWriteAllowed(kind: string): void {
  if (kind === "tenant-a2a-registration") {
    throw new Error("A2A_REGISTRATION_REQUIRES_ATOMIC_AUDIT_INSERT");
  }
  if (kind === "organization" || kind === "shipment-access" || kind === "carrier-webhook-quarantine") {
    throw new Error("RECORD_REQUIRES_ATOMIC_AUDIT_INSERT");
  }
}


interface StoredOrganizationAccess {
  id: string;
  tenantId: string;
  ownerId: string;
  status: string;
  revision?: number;
  members: Record<string, { roles: string[]; status: string }>;
  fleet?: {
    drivers: Record<string, { status: string; licenceExpiresAt: string }>;
    vehicles: Record<string, {
      status: string; maxPayloadKg: number; capabilities: string[];
      registrationExpiresAt: string; insuranceExpiresAt: string;
    }>;
    assignments: Record<string, {
      id: string; shipmentId: string; shipmentOwnerId: string; driverSubjectId: string;
      vehicleId: string; createdBy: string; status: string; deliveryDueAt: string;
      offerExpiresAt: string; cargoWeightKg: number; requiredCapabilities: string[]; termsDigest: string;
    }>;
  };
}
interface StoredShipmentAccessGrant {
  id: string;
  tenantId: string;
  ownerId: string;
  organizationId: string;
  shipmentId: string;
  shipmentOwnerId: string;
  subjectId: string;
  permission: string;
  status: string;
}
function shipmentAccessRecordId(shipmentId: string, subjectId: string): string {
  return createHash("sha256").update([shipmentId, subjectId].join("\u0000"), "utf8").digest("hex");
}
function assertShipmentWriteAuthorization(
  tenantId: string,
  ownerId: string,
  actorId: string,
  shipment: ShipmentTrackingSnapshot,
  organization?: StoredOrganizationAccess,
  grant?: StoredShipmentAccessGrant,
  event?: ShipmentTrackingEvent
): void {
  if (!shipment.organizationId) {
    if (ownerId !== actorId) throw new Error("SHIPMENT_ACCESS_DENIED");
    return;
  }
  if (!organization || organization.tenantId !== tenantId ||
      organization.ownerId !== "__toman_org_registry__" ||
      organization.id !== shipment.organizationId || organization.status !== "active") {
    throw new Error("SHIPMENT_ACCESS_DENIED");
  }
  const member = Object.hasOwn(organization.members ?? {}, actorId)
    ? organization.members[actorId]
    : undefined;
  if (!member || member.status !== "active" || !Array.isArray(member.roles)) {
    throw new Error("SHIPMENT_ACCESS_DENIED");
  }
  const assignment = organization.fleet?.assignments?.[shipment.shipmentId];
  const assignedDriver = member.roles.includes("driver") &&
    assignment?.status === "active" && assignment.driverSubjectId === actorId &&
    assignment.shipmentOwnerId === ownerId && assignment.shipmentId === shipment.shipmentId;
  const writer = member.roles.includes("org_admin") || member.roles.includes("logistics_operator");
  if (!writer && !assignedDriver) throw new Error("SHIPMENT_ACCESS_DENIED");
  if (!writer && assignedDriver && event &&
      (event.source !== "driver" || event.sourceId !== actorId)) {
    throw new Error("SHIPMENT_ACCESS_DENIED");
  }
  if (ownerId !== actorId && !assignedDriver) {
    if (!grant || grant.tenantId !== tenantId || grant.ownerId !== "__toman_shipment_acl__" ||
        grant.organizationId !== organization.id || grant.shipmentId !== shipment.shipmentId ||
        grant.shipmentOwnerId !== ownerId || grant.subjectId !== actorId ||
        grant.permission !== "write" || grant.status !== "active") {
      throw new Error("SHIPMENT_ACCESS_DENIED");
    }
  }
}

function assertShipmentShareMutation(
  tenantId: string,
  actorId: string,
  grant: StoredShipmentAccessGrant,
  shipment: ShipmentTrackingSnapshot | undefined,
  organization: StoredOrganizationAccess | undefined
): void {
  if (!shipment || shipment.shipmentId !== grant.shipmentId ||
      shipment.organizationId !== grant.organizationId ||
      grant.tenantId !== tenantId || grant.ownerId !== "__toman_shipment_acl__" ||
      grant.id !== shipmentAccessRecordId(grant.shipmentId, grant.subjectId) ||
      (grant.permission !== "read" && grant.permission !== "write") ||
      (grant.status !== "active" && grant.status !== "revoked")) {
    throw new Error("SHIPMENT_ORGANIZATION_MISMATCH");
  }
  if (!organization || organization.tenantId !== tenantId ||
      organization.ownerId !== "__toman_org_registry__" ||
      organization.id !== grant.organizationId || organization.status !== "active") {
    throw new Error("ORGANIZATION_NOT_FOUND");
  }
  const actor = Object.hasOwn(organization.members ?? {}, actorId)
    ? organization.members[actorId]
    : undefined;
  if (!actor || actor.status !== "active") throw new Error("ORGANIZATION_MEMBERSHIP_REQUIRED");
  if (!Array.isArray(actor.roles) || !actor.roles.includes("org_admin")) {
    throw new Error("ORGANIZATION_ADMIN_REQUIRED");
  }
  if (grant.status === "active") {
    const recipient = Object.hasOwn(organization.members ?? {}, grant.subjectId)
      ? organization.members[grant.subjectId]
      : undefined;
    if (!recipient || recipient.status !== "active") {
      throw new Error("ORGANIZATION_MEMBERSHIP_REQUIRED");
    }
  }
}

function validateFleetAssignmentAcceptance(
  current: StoredOrganizationAccess, next: StoredOrganizationAccess,
  tenantId: string, actorId: string, shipment: ShipmentTrackingSnapshot,
  event: ShipmentTrackingEvent, input: FleetAssignmentAcceptanceCommitInput,
  dispatchGrant?: StoredShipmentAccessGrant
): void {
  if (current.id !== input.organizationId || current.tenantId !== tenantId ||
      current.ownerId !== "__toman_org_registry__" || current.status !== "active" ||
      current.revision !== input.expectedOrganizationRevision) {
    throw new Error("FLEET_ASSIGNMENT_REVISION_CONFLICT");
  }
  const actor = Object.hasOwn(current.members ?? {}, actorId) ? current.members[actorId] : undefined;
  const assignment = next.fleet?.assignments?.[input.shipmentId];
  const previous = current.fleet?.assignments?.[input.shipmentId];
  const driver = current.fleet?.drivers?.[actorId];
  const vehicle = assignment ? current.fleet?.vehicles?.[assignment.vehicleId] : undefined;
  if (previous && shipment) {
    assertShipmentWriteAuthorization(
      tenantId, previous.shipmentOwnerId, previous.createdBy, shipment, current, dispatchGrant
    );
  }
  if (!actor || actor.status !== "active" || !actor.roles?.includes("driver") ||
      !driver || driver.status !== "verified" || !vehicle || vehicle.status !== "verified" ||
      !assignment || assignment.status !== "active" || assignment.shipmentId !== input.shipmentId ||
      assignment.shipmentOwnerId !== input.shipmentOwnerId || assignment.driverSubjectId !== actorId ||
      previous?.status !== "offered" || previous.id !== assignment.id ||
      next.revision !== input.expectedOrganizationRevision + 1 ||
      shipment.shipmentId !== input.shipmentId || shipment.organizationId !== input.organizationId ||
      shipment.status !== "booked" || event.shipmentId !== input.shipmentId ||
      event.status !== "assigned" || event.source !== "system" ||
      event.sourceEventId !== "fleet-assignment:" + assignment.id ||
      !/^[a-f0-9]{64}$/.test(event.payloadDigest) ||
      !Number.isFinite(Date.parse(assignment.deliveryDueAt)) ||
      Date.parse(driver.licenceExpiresAt) <= Date.parse(assignment.deliveryDueAt) ||
      Date.parse(vehicle.registrationExpiresAt) <= Date.parse(assignment.deliveryDueAt) ||
      Date.parse(vehicle.insuranceExpiresAt) <= Date.parse(assignment.deliveryDueAt) ||
      vehicle.maxPayloadKg < assignment.cargoWeightKg ||
      assignment.requiredCapabilities.some((capability) => !vehicle.capabilities.includes(capability))) {
    throw new Error("FLEET_ASSIGNMENT_ACCEPTANCE_INVALID");
  }
  const drivers = new Set<string>();
  const vehicles = new Set<string>();
  const now = Date.now();
  for (const candidate of Object.values(next.fleet?.assignments ?? {})) {
    if (candidate.status !== "active" &&
        !(candidate.status === "offered" && Date.parse(candidate.offerExpiresAt ?? "") > now)) continue;
    if (drivers.has(candidate.driverSubjectId) || vehicles.has(candidate.vehicleId)) {
      throw new Error("FLEET_RESOURCE_ALREADY_RESERVED");
    }
    drivers.add(candidate.driverSubjectId);
    vehicles.add(candidate.vehicleId);
  }
  if (input.assignmentIndex.id !== createHash("sha256")
      .update([tenantId, actorId, input.shipmentId].join("\u0000"), "utf8").digest("hex") ||
      input.assignmentIndex.tenantId !== tenantId ||
      input.assignmentIndex.ownerId !== "__toman_fleet_registry__" ||
      input.assignmentIndex.organizationId !== input.organizationId ||
      input.assignmentIndex.shipmentId !== input.shipmentId ||
      input.assignmentIndex.shipmentOwnerId !== input.shipmentOwnerId ||
      input.assignmentIndex.driverSubjectId !== actorId ||
      input.assignmentIndex.assignmentId !== assignment.id) {
    throw new Error("FLEET_ASSIGNMENT_INDEX_INVALID");
  }
  if (!input.audits.length || input.audits.some((audit) =>
    audit.tenantId !== tenantId || !audit.actorId || !audit.agentId || !audit.id ||
    !audit.eventType || (audit.eventType === "shipment.assigned" ? audit.targetId !== input.shipmentId
      : audit.targetId !== input.organizationId))) {
    throw new Error("FLEET_ASSIGNMENT_AUDIT_INVALID");
  }
}

function assertStableShipmentGrant(current: StoredShipmentAccessGrant, next: StoredShipmentAccessGrant): void {
  if (current.id !== next.id || current.tenantId !== next.tenantId ||
      current.ownerId !== next.ownerId || current.organizationId !== next.organizationId ||
      current.shipmentId !== next.shipmentId || current.shipmentOwnerId !== next.shipmentOwnerId ||
      current.subjectId !== next.subjectId) {
    throw new Error("SHIPMENT_ACCESS_CONFLICT");
  }
}

function recordKey(tenantId: string, ownerId: string, kind: string, id: string): string {
  return [tenantId, ownerId, kind, id].join("\u0000");
}

/** In-memory adapter is for local development and tests only; data is lost at process exit. */
export class MemoryAgentStore implements AgentStore {
  private readonly records = new Map<string, unknown>();
  private readonly audit: AgentAuditEvent[] = [];

  async get<T>(tenantId: string, ownerId: string, kind: string, id: string): Promise<T | undefined> {
    const value = this.records.get(recordKey(tenantId, ownerId, kind, id));
    return value === undefined ? undefined : structuredClone(value as T);
  }

  async put<T>(tenantId: string, ownerId: string, kind: string, id: string, value: T): Promise<void> {
    assertGenericWriteAllowed(kind);
    this.records.set(recordKey(tenantId, ownerId, kind, id), structuredClone(value));
  }

  async putIfAbsent<T>(tenantId: string, ownerId: string, kind: string, id: string, value: T): Promise<boolean> {
    assertGenericWriteAllowed(kind);
    const key = recordKey(tenantId, ownerId, kind, id);
    if (this.records.has(key)) return false;
    this.records.set(key, structuredClone(value));
    return true;
  }

  async putIfAbsentWithAudit<T>(
    tenantId: string, ownerId: string, kind: string, id: string, value: T, event: AgentAuditEvent
  ): Promise<boolean> {
    validateAuditedRecordInsert(tenantId, ownerId, kind, id, value, event);
    if (kind === "shipment-access") {
      const grant = value as StoredShipmentAccessGrant;
      const shipment = this.records.get(recordKey(
        tenantId, grant.shipmentOwnerId, "shipment-tracking", grant.shipmentId
      )) as ShipmentTrackingSnapshot | undefined;
      const organization = this.records.get(recordKey(
        tenantId, "__toman_org_registry__", "organization", grant.organizationId
      )) as StoredOrganizationAccess | undefined;
      assertShipmentShareMutation(tenantId, event.actorId, grant, shipment, organization);
    }
    const key = recordKey(tenantId, ownerId, kind, id);
    if (this.records.has(key)) return false;
    // The memory adapter has no await between the uniqueness check and both writes.
    this.records.set(key, structuredClone(value));
    this.audit.push(structuredClone(event));
    return true;
  }

  async compareAndSwapWithAudit<T>(
    tenantId: string,
    ownerId: string,
    kind: string,
    id: string,
    expectedRevision: number,
    value: T,
    event: AgentAuditEvent,
    options: AgentStoreCommitOptions = {}
  ): Promise<boolean> {
    validateRevisionedRecord(tenantId, ownerId, kind, id, expectedRevision, value, event);
    const candidate = value as { id?: unknown; tenantId?: unknown; ownerId?: unknown; revision?: unknown };
    const key = recordKey(tenantId, ownerId, kind, id);
    const current = this.records.get(key) as { revision?: unknown } | undefined;
    if (!current || current.revision !== expectedRevision) return false;
    if (kind === "shipment-access") {
      const previous = current as StoredShipmentAccessGrant;
      const next = value as StoredShipmentAccessGrant;
      assertStableShipmentGrant(previous, next);
      const shipment = this.records.get(recordKey(
        tenantId, next.shipmentOwnerId, "shipment-tracking", next.shipmentId
      )) as ShipmentTrackingSnapshot | undefined;
      const organization = this.records.get(recordKey(
        tenantId, "__toman_org_registry__", "organization", next.organizationId
      )) as StoredOrganizationAccess | undefined;
      assertShipmentShareMutation(tenantId, event.actorId, next, shipment, organization);
    }
    if (candidate.revision !== expectedRevision + 1) throw new Error("INVALID_NEXT_RECORD_REVISION");
    for (const linked of options.linkedRecords ?? []) {
      const row = linked.value as {
        id?: unknown; tenantId?: unknown; ownerId?: unknown;
        context?: { type?: unknown; workflowId?: unknown };
        resource?: { type?: unknown; id?: unknown };
      };
      const correctBinding = linked.kind === "approval"
        ? row.context?.type === "workflow_compensation" && row.context.workflowId === id
        : row.resource?.type === "workflow" && row.resource.id === id;
      if (!["approval", "notification"].includes(linked.kind) || row.id !== linked.id ||
          row.tenantId !== tenantId || row.ownerId !== ownerId || !correctBinding ||
          this.records.has(recordKey(tenantId, ownerId, linked.kind, linked.id))) {
        throw new Error("LINKED_WORKFLOW_RECORD_INVALID");
      }
    }
    // No await occurs between compare and all related writes in the memory adapter.
    this.records.set(key, structuredClone(value));
    for (const linked of options.linkedRecords ?? []) {
      this.records.set(recordKey(tenantId, ownerId, linked.kind, linked.id), structuredClone(linked.value));
    }
    this.audit.push(structuredClone(event));
    return true;
  }

  async list<T>(tenantId: string, ownerId: string, kind: string): Promise<T[]> {
    const prefix = [tenantId, ownerId, kind].join("\u0000") + "\u0000";
    return [...this.records.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, value]) => structuredClone(value as T));
  }

  async decideApproval(
    input: ApprovalDecisionCommitInput
  ): Promise<"approved" | "rejected" | "conflict" | "expired" | "not_found"> {
    if (!/^[0-9a-f]{64}$/.test(input.expectedApprovalDigest) ||
        input.audit.tenantId !== input.tenantId || input.audit.actorId !== input.ownerId ||
        input.audit.targetId !== input.approvalId) {
      throw new Error("INVALID_APPROVAL_DECISION");
    }
    const key = recordKey(input.tenantId, input.ownerId, "approval", input.approvalId);
    const current = this.records.get(key) as PendingApproval | undefined;
    if (!current || current.id !== input.approvalId || current.tenantId !== input.tenantId ||
        current.ownerId !== input.ownerId) return "not_found";
    if (current.status !== "pending" || pendingApprovalDigest(current) !== input.expectedApprovalDigest) {
      return "conflict";
    }
    if (Date.parse(current.expiresAt) <= Date.parse(input.decidedAt)) {
      const expired: PendingApproval = { ...current, status: "expired", decidedAt: input.decidedAt };
      this.records.set(key, structuredClone(expired));
      this.audit.push(structuredClone({
        ...input.audit, eventType: "approval.expired", outcome: "failure"
      }));
      return "expired";
    }
    const updated: PendingApproval = {
      ...current,
      status: input.decision,
      decidedAt: input.decidedAt,
      decisionBy: input.ownerId,
      ...(input.decisionReason ? { decisionReason: input.decisionReason } : {})
    };
    this.records.set(key, structuredClone(updated));
    this.audit.push(structuredClone(input.audit));
    return input.decision;
  }

  async commitRemoteA2ACallback(
    input: RemoteA2ACallbackCommitInput
  ): Promise<"applied" | "stale" | "duplicate" | "revoked" | "credential_rotated"> {
    if (!/^[0-9a-f]{64}$/.test(input.eventId) || input.audit.tenantId !== input.tenantId ||
        input.audit.actorId !== input.ownerId || input.audit.targetId !== input.delegationId) {
      throw new Error("INVALID_A2A_CALLBACK_COMMIT");
    }
    const delegationKey = recordKey(input.tenantId, input.ownerId, "remote-a2a-delegation", input.delegationId);
    const receiptKey = recordKey(input.tenantId, input.ownerId, "remote-a2a-callback", input.eventId);
    const current = this.records.get(delegationKey) as Record<string, unknown> | undefined;
    if (!current || current.id !== input.delegationId || current.tenantId !== input.tenantId ||
        current.ownerId !== input.ownerId || current.remoteTaskId !== input.expectedRemoteTaskId) {
      throw new Error("REMOTE_A2A_CALLBACK_BINDING_NOT_FOUND");
    }
    if (current.mandateStatus === "revoked" || current.callbackCredentialStatus === "revoked") return "revoked";
    const currentCredentialVersion = Number.isSafeInteger(current.callbackCredentialVersion)
      ? Number(current.callbackCredentialVersion) : 1;
    if (currentCredentialVersion !== input.credentialVersion) return "credential_rotated";
    if (this.records.has(receiptKey)) return "duplicate";
    const previousTimestamp = typeof current.remoteEventTimestamp === "string"
      ? Date.parse(current.remoteEventTimestamp) : 0;
    const incomingTimestamp = input.eventTimestamp ? Date.parse(input.eventTimestamp) : 0;
    const stale = Boolean(incomingTimestamp && previousTimestamp && incomingTimestamp <= previousTimestamp);
    const receipt = {
      id: input.eventId,
      tenantId: input.tenantId,
      ownerId: input.ownerId,
      delegationId: input.delegationId,
      eventDigest: input.eventDigest,
      eventType: input.eventType,
      eventTimestamp: input.eventTimestamp,
      receivedAt: input.receivedAt,
      result: stale ? "stale" : "applied"
    };
    this.records.set(receiptKey, structuredClone(receipt));
    if (!stale) {
      const { appendOutputText, outputLimit, ...patch } = input.patch;
      const cap = Number.isInteger(outputLimit) ? Math.max(500, Math.min(32_000, outputLimit!)) : 32_000;
      const nextOutput = input.patch.outputText === undefined
        ? current.outputText
        : appendOutputText && Array.isArray(current.outputText)
          ? [...current.outputText as string[], ...input.patch.outputText].join("").slice(0, cap)
          : input.patch.outputText.map((value) => value.slice(0, cap));
      this.records.set(delegationKey, structuredClone({
        ...current,
        ...patch,
        ...(input.patch.outputText !== undefined ? { outputText: Array.isArray(nextOutput) ? nextOutput : [nextOutput] } : {}),
        ...(input.eventTimestamp ? { remoteEventTimestamp: input.eventTimestamp } : {}),
        updatedAt: input.receivedAt,
        lastSyncedAt: input.receivedAt,
        lastCallbackAt: input.receivedAt
      }));
    }
    this.audit.push(structuredClone({
      ...input.audit,
      eventType: stale ? "a2a.remote_task.callback_stale" : input.audit.eventType
    }));
    return stale ? "stale" : "applied";
  }

  async rotateRemoteA2ACallbackCredential(
    input: RemoteA2ACallbackCredentialRotationCommitInput
  ): Promise<{ status: "rotated"; credentialVersion: number } | { status: "conflict" | "revoked" | "not_found" }> {
    if (!/^[0-9a-f]{64}$/.test(input.nextTokenHash) ||
        !Number.isSafeInteger(input.expectedCredentialVersion) || input.expectedCredentialVersion < 1 ||
        input.audit.tenantId !== input.tenantId || input.audit.actorId !== input.ownerId ||
        input.audit.targetId !== input.delegationId) throw new Error("INVALID_A2A_CALLBACK_CREDENTIAL_ROTATION");
    const delegationKey = recordKey(input.tenantId, input.ownerId, "remote-a2a-delegation", input.delegationId);
    const routeKey = recordKey("__system__", "__system__", "remote-a2a-callback-route", input.callbackId);
    const current = this.records.get(delegationKey) as Record<string, unknown> | undefined;
    const route = this.records.get(routeKey) as Record<string, unknown> | undefined;
    if (!current || !route || current.id !== input.delegationId || current.tenantId !== input.tenantId ||
        current.ownerId !== input.ownerId || current.remoteTaskId !== input.expectedRemoteTaskId ||
        current.callbackId !== input.callbackId || route.id !== input.callbackId ||
        route.delegationId !== input.delegationId || route.tenantId !== input.tenantId ||
        route.ownerId !== input.ownerId || route.remoteTaskId !== input.expectedRemoteTaskId) return { status: "not_found" };
    if (current.mandateStatus === "revoked" || current.callbackCredentialStatus === "revoked" ||
        route.credentialStatus === "revoked") return { status: "revoked" };
    const currentVersion = Number.isSafeInteger(current.callbackCredentialVersion)
      ? Number(current.callbackCredentialVersion)
      : Number.isSafeInteger(route.credentialVersion) ? Number(route.credentialVersion) : 1;
    const routeVersion = Number.isSafeInteger(route.credentialVersion) ? Number(route.credentialVersion) : currentVersion;
    if (currentVersion !== input.expectedCredentialVersion || routeVersion !== input.expectedCredentialVersion) {
      return { status: "conflict" };
    }
    const credentialVersion = input.expectedCredentialVersion + 1;
    this.records.set(routeKey, structuredClone({
      ...route, tokenHash: input.nextTokenHash, credentialVersion,
      credentialStatus: "active", rotatedAt: input.rotatedAt
    }));
    this.records.set(delegationKey, structuredClone({
      ...current,
      callbackCredentialVersion: credentialVersion,
      callbackCredentialStatus: "active",
      callbackCredentialRotatedAt: input.rotatedAt,
      callbackConfigured: false,
      pushNotifications: "failed",
      updatedAt: input.rotatedAt
    }));
    this.audit.push(structuredClone(input.audit));
    return { status: "rotated", credentialVersion };
  }

  async finishRemoteA2ACallbackCredentialRotation(
    input: RemoteA2ACallbackCredentialRotationStatusCommitInput
  ): Promise<"updated" | "revoked" | "superseded"> {
    if (!Number.isSafeInteger(input.expectedCredentialVersion) || input.expectedCredentialVersion < 2 ||
        input.audit.tenantId !== input.tenantId || input.audit.actorId !== input.ownerId ||
        input.audit.targetId !== input.delegationId) throw new Error("INVALID_A2A_CALLBACK_CREDENTIAL_ROTATION_STATUS");
    const key = recordKey(input.tenantId, input.ownerId, "remote-a2a-delegation", input.delegationId);
    const current = this.records.get(key) as Record<string, unknown> | undefined;
    if (!current || current.id !== input.delegationId || current.tenantId !== input.tenantId ||
        current.ownerId !== input.ownerId) throw new Error("REMOTE_A2A_CALLBACK_BINDING_NOT_FOUND");
    if (current.mandateStatus === "revoked" || current.callbackCredentialStatus === "revoked") return "revoked";
    if (current.callbackCredentialVersion !== input.expectedCredentialVersion) return "superseded";
    this.records.set(key, structuredClone({
      ...current,
      pushNotifications: input.pushStatus,
      callbackConfigured: input.pushStatus === "configured",
      updatedAt: input.updatedAt
    }));
    this.audit.push(structuredClone(input.audit));
    return "updated";
  }

  async commitRemoteA2ATaskSync(
    input: RemoteA2ATaskSyncCommitInput
  ): Promise<"updated" | "revoked"> {
    if (input.audit.tenantId !== input.tenantId || input.audit.actorId !== input.ownerId ||
        input.audit.targetId !== input.delegationId) {
      throw new Error("INVALID_A2A_TASK_SYNC_COMMIT");
    }
    const key = recordKey(input.tenantId, input.ownerId, "remote-a2a-delegation", input.delegationId);
    const current = this.records.get(key) as Record<string, unknown> | undefined;
    if (!current || current.id !== input.delegationId || current.tenantId !== input.tenantId ||
        current.ownerId !== input.ownerId || current.remoteTaskId !== input.expectedRemoteTaskId) {
      throw new Error("REMOTE_A2A_TASK_SYNC_BINDING_NOT_FOUND");
    }
    const revoked = current.mandateStatus === "revoked";
    const updated = {
      ...current,
      state: input.patch.state,
      stateCategory: input.patch.stateCategory,
      ...(!revoked && input.patch.outputText !== undefined ? { outputText: input.patch.outputText } : {}),
      ...(!revoked && input.patch.mandateStatus ? { mandateStatus: input.patch.mandateStatus } : {}),
      ...(!revoked && input.patch.counterpartyAcceptanceStatus
        ? { counterpartyAcceptanceStatus: input.patch.counterpartyAcceptanceStatus } : {}),
      ...(!revoked && input.patch.counterpartyAcceptance
        ? { counterpartyAcceptance: input.patch.counterpartyAcceptance } : {}),
      updatedAt: input.patch.updatedAt,
      lastSyncedAt: input.patch.lastSyncedAt
    };
    this.records.set(key, structuredClone(updated));
    this.audit.push(structuredClone(input.audit));
    return revoked ? "revoked" : "updated";
  }

  async revokeRemoteA2AMandate(
    input: RemoteA2AMandateRevocationCommitInput
  ): Promise<"revoked" | "already_revoked"> {
    if (input.audit.tenantId !== input.tenantId || input.audit.actorId !== input.ownerId ||
        input.audit.targetId !== input.delegationId || !/^[0-9a-f]{64}$/.test(input.expectedMandateDigest)) {
      throw new Error("INVALID_A2A_MANDATE_REVOCATION");
    }
    const key = recordKey(input.tenantId, input.ownerId, "remote-a2a-delegation", input.delegationId);
    const current = this.records.get(key) as Record<string, unknown> | undefined;
    if (!current || current.id !== input.delegationId || current.tenantId !== input.tenantId ||
        current.ownerId !== input.ownerId || current.mandateDigest !== input.expectedMandateDigest) {
      throw new Error("REMOTE_A2A_MANDATE_BINDING_NOT_FOUND");
    }
    if (current.mandateStatus === "revoked") return "already_revoked";
    this.records.set(key, structuredClone({
      ...current,
      mandateStatus: "revoked",
      mandateRevocation: input.revocation,
      revokedAt: input.revokedAt,
      updatedAt: input.revokedAt,
      pushNotifications: current.callbackId ? "revoked" : current.pushNotifications,
      callbackConfigured: current.callbackId ? false : current.callbackConfigured,
      ...(current.callbackId ? { callbackCredentialStatus: "revoked" } : {})
    }));
    // Revoke the task-scoped callback credential atomically with the mandate.
    if (typeof current.callbackId === "string") {
      this.records.delete(recordKey("__system__", "__system__", "remote-a2a-callback-route", current.callbackId));
    }
    this.audit.push(structuredClone(input.audit));
    return "revoked";
  }

  async rotateA2AOwnerSigningKey(input: {
    tenantId: string; ownerId: string; expectedKeyId: string; nextKey: unknown; audit: AgentAuditEvent;
  }): Promise<"rotated" | "conflict" | "not_found"> {
    const key = recordKey(input.tenantId, input.ownerId, "a2a-owner-signing-key", "active");
    const current = this.records.get(key) as { keyId?: unknown; tenantId?: unknown; ownerId?: unknown } | undefined;
    if (!current) return "not_found";
    if (current.tenantId !== input.tenantId || current.ownerId !== input.ownerId ||
        current.keyId !== input.expectedKeyId) return "conflict";
    const next = input.nextKey as { keyId?: unknown; tenantId?: unknown; ownerId?: unknown; id?: unknown };
    if (next.id !== "active" || next.tenantId !== input.tenantId || next.ownerId !== input.ownerId ||
        typeof next.keyId !== "string" || input.audit.tenantId !== input.tenantId ||
        input.audit.actorId !== input.ownerId || input.audit.targetId !== next.keyId) {
      throw new Error("INVALID_A2A_OWNER_KEY_ROTATION");
    }
    this.records.set(recordKey(input.tenantId, input.ownerId, "a2a-owner-signing-key-history", input.expectedKeyId), structuredClone(current));
    this.records.set(key, structuredClone(input.nextKey));
    this.audit.push(structuredClone(input.audit));
    return "rotated";
  }

  async commitFleetAssignmentAcceptance(input: FleetAssignmentAcceptanceCommitInput): Promise<boolean> {
    const organizationKey = recordKey(input.tenantId, "__toman_org_registry__", "organization", input.organizationId);
    const shipmentKey = recordKey(input.tenantId, input.shipmentOwnerId, "shipment-tracking", input.shipmentId);
    const currentOrganization = this.records.get(organizationKey) as StoredOrganizationAccess | undefined;
    const currentShipment = this.records.get(shipmentKey) as ShipmentTrackingSnapshot | undefined;
    if (!currentOrganization || !currentShipment) return false;
    const previousAssignment = currentOrganization.fleet?.assignments?.[input.shipmentId];
    const dispatchGrant = previousAssignment && previousAssignment.shipmentOwnerId !== previousAssignment.createdBy
      ? this.records.get(recordKey(
          input.tenantId, "__toman_shipment_acl__", "shipment-access",
          shipmentAccessRecordId(input.shipmentId, previousAssignment.createdBy)
        )) as StoredShipmentAccessGrant | undefined
      : undefined;
    validateFleetAssignmentAcceptance(
      currentOrganization, input.nextOrganization as StoredOrganizationAccess,
      input.tenantId, input.actorId, currentShipment, input.event, input, dispatchGrant
    );
    const result = applyShipmentTrackingEvent(currentShipment, input.event);
    if (result.outcome !== "appended") throw new Error("FLEET_ASSIGNMENT_TRACKING_EVENT_DUPLICATE");
    const auditIds = new Set(this.audit.map((event) => event.id));
    if (input.audits.some((audit) => auditIds.has(audit.id))) throw new Error("AUDIT_EVENT_ID_CONFLICT");
    const indexKey = recordKey(input.tenantId, input.assignmentIndex.ownerId,
      "fleet-driver-assignment", input.assignmentIndex.id);
    // No await occurs between validation and all writes in the memory adapter.
    this.records.set(organizationKey, structuredClone(input.nextOrganization));
    this.records.set(shipmentKey, structuredClone(result.snapshot));
    this.records.set(indexKey, structuredClone(input.assignmentIndex));
    this.audit.push(...structuredClone(input.audits));
    return true;
  }

  async appendAudit(event: AgentAuditEvent): Promise<void> {
    this.audit.push(structuredClone(event));
  }

  async createShipmentTracking(
    tenantId: string, ownerId: string, snapshot: ShipmentTrackingSnapshot, audit: AgentAuditEvent
  ): Promise<boolean> {
    if (!tenantId || !ownerId || snapshot.shipmentId.length < 8 || snapshot.status !== "quoted" ||
        snapshot.events.length !== 0 || audit.tenantId !== tenantId || audit.actorId !== ownerId ||
        audit.targetId !== snapshot.shipmentId || !audit.id) throw new Error("INVALID_SHIPMENT_TRACKING_CREATE");
    if (snapshot.organizationId) {
      const organization = this.records.get(recordKey(
        tenantId, "__toman_org_registry__", "organization", snapshot.organizationId
      )) as StoredOrganizationAccess | undefined;
      assertShipmentWriteAuthorization(tenantId, ownerId, ownerId, snapshot, organization);
    }
    const key = recordKey(tenantId, ownerId, "shipment-tracking", snapshot.shipmentId);
    if (this.records.has(key)) return false;
    if (this.audit.some((item) => item.id === audit.id)) throw new Error("AUDIT_EVENT_ID_CONFLICT");
    this.records.set(key, structuredClone(snapshot));
    this.audit.push(structuredClone(audit));
    return true;
  }

  async appendShipmentTrackingEvent(
    tenantId: string, ownerId: string, shipmentId: string,
    event: ShipmentTrackingEvent, audit: AgentAuditEvent
  ): Promise<AppendTrackingResult> {
    if (!tenantId || !ownerId || audit.tenantId !== tenantId || !audit.actorId ||
        audit.targetId !== shipmentId || !audit.id) {
      throw new Error("INVALID_SHIPMENT_TRACKING_COMMIT");
    }
    const kind = "shipment-tracking";
    const key = recordKey(tenantId, ownerId, kind, shipmentId);
    const current = this.records.get(key) as ShipmentTrackingSnapshot | undefined;
    if (!current) throw new Error("SHIPMENT_TRACKING_NOT_FOUND");
    const organization = current.organizationId
      ? this.records.get(recordKey(tenantId, "__toman_org_registry__", "organization", current.organizationId)) as StoredOrganizationAccess | undefined
      : undefined;
    const grant = current.organizationId && ownerId !== audit.actorId
      ? this.records.get(recordKey(
          tenantId, "__toman_shipment_acl__", "shipment-access", shipmentAccessRecordId(shipmentId, audit.actorId)
        )) as StoredShipmentAccessGrant | undefined
      : undefined;
    assertShipmentWriteAuthorization(tenantId, ownerId, audit.actorId, current, organization, grant, event);
    const result = applyShipmentTrackingEvent(current, event);
    if (result.outcome === "duplicate") return result;
    if (this.audit.some((item) => item.id === audit.id)) throw new Error("AUDIT_EVENT_ID_CONFLICT");
    this.records.set(key, structuredClone(result.snapshot));
    this.audit.push(structuredClone(audit));
    return result;
  }

  async close(): Promise<void> {}
  auditEvents(): readonly AgentAuditEvent[] { return this.audit; }
}

export interface PostgresStoreConfig {
  connectionString: string;
  encryptionKeyHex: string;
}

/** PostgreSQL adapter encrypts every record payload with AES-256-GCM before persistence. */
export class PostgresAgentStore implements AgentStore {
  private readonly pool: Pool;
  private readonly key: Buffer;

  constructor(config: PostgresStoreConfig) {
    if (!/^[0-9a-fA-F]{64}$/.test(config.encryptionKeyHex)) {
      throw new Error("AGENT_DATA_ENCRYPTION_KEY must be a 32-byte hexadecimal key");
    }
    this.key = Buffer.from(config.encryptionKeyHex, "hex");
    this.pool = new Pool({ connectionString: config.connectionString, max: 10, idleTimeoutMillis: 30_000 });
  }

  async initialize(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS toman_agent_records (
        tenant_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        record_kind TEXT NOT NULL,
        record_id TEXT NOT NULL,
        payload_ciphertext BYTEA NOT NULL,
        payload_iv BYTEA NOT NULL,
        payload_tag BYTEA NOT NULL,
        record_revision BIGINT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id, owner_id, record_kind, record_id)
      )
    `);
    await this.pool.query("ALTER TABLE toman_agent_records ADD COLUMN IF NOT EXISTS record_revision BIGINT");
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS toman_agent_audit (
        event_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        target_id TEXT,
        input_digest TEXT,
        outcome TEXT NOT NULL CHECK (outcome IN ('success','denied','pending','failure')),
        created_at TIMESTAMPTZ NOT NULL
      )
    `);
    await this.pool.query("CREATE INDEX IF NOT EXISTS toman_agent_audit_tenant_created_idx ON toman_agent_audit (tenant_id, created_at DESC)");
  }

  private async assertShipmentShareMutationLocked(
    client: PoolClient,
    tenantId: string,
    actorId: string,
    grant: StoredShipmentAccessGrant
  ): Promise<void> {
    const shipmentResult = await client.query(
      `SELECT payload_ciphertext,payload_iv,payload_tag FROM toman_agent_records
       WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='shipment-tracking' AND record_id=$3
       FOR UPDATE`,
      [tenantId, grant.shipmentOwnerId, grant.shipmentId]
    );
    const shipmentRow = shipmentResult.rows[0] as {
      payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer;
    } | undefined;
    const shipment = shipmentRow ? this.open<ShipmentTrackingSnapshot>(shipmentRow) : undefined;
    const organizationResult = await client.query(
      `SELECT payload_ciphertext,payload_iv,payload_tag FROM toman_agent_records
       WHERE tenant_id=$1 AND owner_id='__toman_org_registry__'
         AND record_kind='organization' AND record_id=$2
       FOR UPDATE`,
      [tenantId, grant.organizationId]
    );
    const organizationRow = organizationResult.rows[0] as {
      payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer;
    } | undefined;
    const organization = organizationRow
      ? this.open<StoredOrganizationAccess>(organizationRow)
      : undefined;
    assertShipmentShareMutation(tenantId, actorId, grant, shipment, organization);
  }

  private seal(value: unknown): { ciphertext: Buffer; iv: Buffer; tag: Buffer } {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return { ciphertext, iv, tag: cipher.getAuthTag() };
  }

  private open<T>(row: { payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer }): T {
    const decipher = createDecipheriv("aes-256-gcm", this.key, row.payload_iv);
    decipher.setAuthTag(row.payload_tag);
    const plain = Buffer.concat([decipher.update(row.payload_ciphertext), decipher.final()]);
    return JSON.parse(plain.toString("utf8")) as T;
  }

  async get<T>(tenantId: string, ownerId: string, kind: string, id: string): Promise<T | undefined> {
    const result = await this.pool.query(
      "SELECT payload_ciphertext, payload_iv, payload_tag, record_revision FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind=$3 AND record_id=$4",
      [tenantId, ownerId, kind, id]
    );
    const row = result.rows[0] as {
      payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer; record_revision: string | number | null;
    } | undefined;
    if (!row) return undefined;
    const value = this.open<T>(row);
    if (["workflow", "tenant-a2a-registration", "organization", "shipment-access", "carrier-webhook-quarantine"].includes(kind) && row.record_revision === null) {
      const candidate = value as {
        revision?: unknown; tenantId?: unknown; ownerId?: unknown; id?: unknown;
      };
      const revision = candidate.revision;
      const validOwnerBinding =
        (kind !== "tenant-a2a-registration" || ownerId === "__tenant_a2a_registry__") &&
        (kind !== "organization" || ownerId === "__toman_org_registry__") &&
        (kind !== "shipment-access" || ownerId === "__toman_shipment_acl__") &&
        candidate.tenantId === tenantId && candidate.ownerId === ownerId && candidate.id === id;
      if (!validOwnerBinding || !Number.isSafeInteger(revision) || (revision as number) < 1) {
        throw new Error(kind === "workflow"
          ? "WORKFLOW_REVISION_METADATA_INVALID"
          : "A2A_REGISTRY_REVISION_METADATA_INVALID");
      }
      // Backfill older encrypted rows lazily. Competing readers set the same
      // revision, and the conditional update prevents overwriting a newer writer.
      await this.pool.query(
        "UPDATE toman_agent_records SET record_revision=$5 WHERE tenant_id=$1 AND owner_id=$2 AND record_kind=$3 AND record_id=$4 AND record_revision IS NULL",
        [tenantId, ownerId, kind, id, revision]
      );
    }
    return value;
  }

  async put<T>(tenantId: string, ownerId: string, kind: string, id: string, value: T): Promise<void> {
    assertGenericWriteAllowed(kind);
    const sealed = this.seal(value);
    const revision = ["workflow", "tenant-a2a-registration", "organization", "shipment-access", "carrier-webhook-quarantine"].includes(kind)
      ? (value as { revision?: unknown }).revision : null;
    if (["workflow", "tenant-a2a-registration", "organization", "shipment-access", "carrier-webhook-quarantine"].includes(kind) &&
        (!Number.isSafeInteger(revision) || (revision as number) < 1)) {
      throw new Error("REVISION_METADATA_INVALID");
    }
    await this.pool.query(
      `INSERT INTO toman_agent_records
        (tenant_id, owner_id, record_kind, record_id, payload_ciphertext, payload_iv, payload_tag, record_revision)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (tenant_id, owner_id, record_kind, record_id)
       DO UPDATE SET payload_ciphertext=EXCLUDED.payload_ciphertext, payload_iv=EXCLUDED.payload_iv,
                     payload_tag=EXCLUDED.payload_tag, record_revision=EXCLUDED.record_revision, updated_at=now()`,
      [tenantId, ownerId, kind, id, sealed.ciphertext, sealed.iv, sealed.tag, revision]
    );
  }

  async putIfAbsent<T>(tenantId: string, ownerId: string, kind: string, id: string, value: T): Promise<boolean> {
    assertGenericWriteAllowed(kind);
    const sealed = this.seal(value);
    const result = await this.pool.query(
      `INSERT INTO toman_agent_records
        (tenant_id, owner_id, record_kind, record_id, payload_ciphertext, payload_iv, payload_tag, record_revision)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (tenant_id, owner_id, record_kind, record_id) DO NOTHING`,
      [tenantId, ownerId, kind, id, sealed.ciphertext, sealed.iv, sealed.tag,
        kind === "tenant-a2a-registration" ? (value as { revision: number }).revision : null]
    );
    return result.rowCount === 1;
  }

  async putIfAbsentWithAudit<T>(
    tenantId: string, ownerId: string, kind: string, id: string, value: T, event: AgentAuditEvent
  ): Promise<boolean> {
    validateAuditedRecordInsert(tenantId, ownerId, kind, id, value, event);
    const sealed = this.seal(value);
    const revision = (value as { revision?: unknown }).revision;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (kind === "shipment-access") {
        const grant = value as StoredShipmentAccessGrant;
        await this.assertShipmentShareMutationLocked(client, tenantId, event.actorId, grant);
      }
      const inserted = await client.query(
        `INSERT INTO toman_agent_records
          (tenant_id, owner_id, record_kind, record_id, payload_ciphertext, payload_iv, payload_tag, record_revision)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (tenant_id, owner_id, record_kind, record_id) DO NOTHING`,
        [tenantId, ownerId, kind, id, sealed.ciphertext, sealed.iv, sealed.tag, revision]
      );
      if (inserted.rowCount !== 1) {
        await client.query("ROLLBACK");
        return false;
      }
      await client.query(
        `INSERT INTO toman_agent_audit
         (event_id, tenant_id, actor_id, agent_id, event_type, target_id, input_digest, outcome, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [event.id, event.tenantId, event.actorId, event.agentId, event.eventType,
          event.targetId ?? null, event.inputDigest ?? null, event.outcome, event.createdAt]
      );
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async compareAndSwapWithAudit<T>(
    tenantId: string,
    ownerId: string,
    kind: string,
    id: string,
    expectedRevision: number,
    value: T,
    event: AgentAuditEvent,
    options: AgentStoreCommitOptions = {}
  ): Promise<boolean> {
    validateRevisionedRecord(tenantId, ownerId, kind, id, expectedRevision, value, event);
    const candidate = value as { id?: unknown; tenantId?: unknown; ownerId?: unknown; revision?: unknown };
    const nextRevision = candidate.revision as number;
    const sealed = this.seal(value);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (kind === "shipment-access") {
        const nextGrant = value as StoredShipmentAccessGrant;
        await this.assertShipmentShareMutationLocked(client, tenantId, event.actorId, nextGrant);
        const previousResult = await client.query(
          `SELECT payload_ciphertext,payload_iv,payload_tag FROM toman_agent_records
           WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='shipment-access' AND record_id=$3
           FOR UPDATE`,
          [tenantId, ownerId, id]
        );
        const previousRow = previousResult.rows[0] as {
          payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer;
        } | undefined;
        if (!previousRow) {
          await client.query("ROLLBACK");
          return false;
        }
        assertStableShipmentGrant(this.open<StoredShipmentAccessGrant>(previousRow), nextGrant);
      }
      const updated = await client.query(
        `UPDATE toman_agent_records
         SET payload_ciphertext=$5, payload_iv=$6, payload_tag=$7, record_revision=$8, updated_at=now()
         WHERE tenant_id=$1 AND owner_id=$2 AND record_kind=$3 AND record_id=$4 AND record_revision=$9`,
        [tenantId, ownerId, kind, id, sealed.ciphertext, sealed.iv, sealed.tag, nextRevision, expectedRevision]
      );
      if (updated.rowCount !== 1) {
        await client.query("ROLLBACK");
        return false;
      }
      for (const linked of options.linkedRecords ?? []) {
        const row = linked.value as {
          id?: unknown; tenantId?: unknown; ownerId?: unknown;
          context?: { type?: unknown; workflowId?: unknown };
          resource?: { type?: unknown; id?: unknown };
        };
        const correctBinding = linked.kind === "approval"
          ? row.context?.type === "workflow_compensation" && row.context.workflowId === id
          : row.resource?.type === "workflow" && row.resource.id === id;
        if (!["approval", "notification"].includes(linked.kind) || row.id !== linked.id ||
            row.tenantId !== tenantId || row.ownerId !== ownerId || !correctBinding) {
          throw new Error("LINKED_WORKFLOW_RECORD_INVALID");
        }
        const linkedSealed = this.seal(linked.value);
        await client.query(
          `INSERT INTO toman_agent_records
            (tenant_id, owner_id, record_kind, record_id, payload_ciphertext, payload_iv, payload_tag, record_revision)
           VALUES ($1,$2,$3,$4,$5,$6,$7,NULL)`,
          [tenantId, ownerId, linked.kind, linked.id,
            linkedSealed.ciphertext, linkedSealed.iv, linkedSealed.tag]
        );
      }
      await client.query(
        `INSERT INTO toman_agent_audit
         (event_id, tenant_id, actor_id, agent_id, event_type, target_id, input_digest, outcome, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [event.id, event.tenantId, event.actorId, event.agentId, event.eventType,
          event.targetId ?? null, event.inputDigest ?? null, event.outcome, event.createdAt]
      );
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async list<T>(tenantId: string, ownerId: string, kind: string): Promise<T[]> {
    const result = await this.pool.query(
      "SELECT payload_ciphertext, payload_iv, payload_tag FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind=$3 ORDER BY updated_at DESC LIMIT 200",
      [tenantId, ownerId, kind]
    );
    return result.rows.map((row) => this.open<T>(row as { payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer }));
  }

  async decideApproval(
    input: ApprovalDecisionCommitInput
  ): Promise<"approved" | "rejected" | "conflict" | "expired" | "not_found"> {
    if (!/^[0-9a-f]{64}$/.test(input.expectedApprovalDigest) ||
        input.audit.tenantId !== input.tenantId || input.audit.actorId !== input.ownerId ||
        input.audit.targetId !== input.approvalId) {
      throw new Error("INVALID_APPROVAL_DECISION");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const selected = await client.query(
        `SELECT payload_ciphertext,payload_iv,payload_tag
         FROM toman_agent_records
         WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='approval' AND record_id=$3
         FOR UPDATE`,
        [input.tenantId, input.ownerId, input.approvalId]
      );
      const row = selected.rows[0] as {
        payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer;
      } | undefined;
      if (!row) {
        await client.query("ROLLBACK");
        return "not_found";
      }
      const current = this.open<PendingApproval>(row);
      if (current.id !== input.approvalId || current.tenantId !== input.tenantId ||
          current.ownerId !== input.ownerId) {
        await client.query("ROLLBACK");
        return "not_found";
      }
      if (current.status !== "pending" || pendingApprovalDigest(current) !== input.expectedApprovalDigest) {
        await client.query("ROLLBACK");
        return "conflict";
      }
      const expired = Date.parse(current.expiresAt) <= Date.parse(input.decidedAt);
      const updated: PendingApproval = expired
        ? { ...current, status: "expired", decidedAt: input.decidedAt }
        : {
            ...current,
            status: input.decision,
            decidedAt: input.decidedAt,
            decisionBy: input.ownerId,
            ...(input.decisionReason ? { decisionReason: input.decisionReason } : {})
          };
      const sealed = this.seal(updated);
      await client.query(
        `UPDATE toman_agent_records
         SET payload_ciphertext=$4,payload_iv=$5,payload_tag=$6,updated_at=now()
         WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='approval' AND record_id=$3`,
        [input.tenantId,input.ownerId,input.approvalId,sealed.ciphertext,sealed.iv,sealed.tag]
      );
      const audit = expired
        ? { ...input.audit, eventType: "approval.expired", outcome: "failure" as const }
        : input.audit;
      await client.query(
        `INSERT INTO toman_agent_audit
         (event_id,tenant_id,actor_id,agent_id,event_type,target_id,input_digest,outcome,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [audit.id,audit.tenantId,audit.actorId,audit.agentId,audit.eventType,
          audit.targetId ?? null,audit.inputDigest ?? null,audit.outcome,audit.createdAt]
      );
      await client.query("COMMIT");
      return expired ? "expired" : input.decision;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async commitRemoteA2ACallback(
    input: RemoteA2ACallbackCommitInput
  ): Promise<"applied" | "stale" | "duplicate" | "revoked" | "credential_rotated"> {
    if (!/^[0-9a-f]{64}$/.test(input.eventId) || input.audit.tenantId !== input.tenantId ||
        input.audit.actorId !== input.ownerId || input.audit.targetId !== input.delegationId) {
      throw new Error("INVALID_A2A_CALLBACK_COMMIT");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const selected = await client.query(
        `SELECT payload_ciphertext, payload_iv, payload_tag
         FROM toman_agent_records
         WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='remote-a2a-delegation' AND record_id=$3
         FOR UPDATE`,
        [input.tenantId, input.ownerId, input.delegationId]
      );
      const row = selected.rows[0] as {
        payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer;
      } | undefined;
      if (!row) throw new Error("REMOTE_A2A_CALLBACK_BINDING_NOT_FOUND");
      const current = this.open<Record<string, unknown>>(row);
      if (current.id !== input.delegationId || current.tenantId !== input.tenantId ||
          current.ownerId !== input.ownerId || current.remoteTaskId !== input.expectedRemoteTaskId) {
        throw new Error("REMOTE_A2A_CALLBACK_BINDING_NOT_FOUND");
      }
      if (current.mandateStatus === "revoked" || current.callbackCredentialStatus === "revoked") {
        await client.query("ROLLBACK");
        return "revoked";
      }
      const currentCredentialVersion = Number.isSafeInteger(current.callbackCredentialVersion)
        ? Number(current.callbackCredentialVersion) : 1;
      if (currentCredentialVersion !== input.credentialVersion) {
        await client.query("ROLLBACK");
        return "credential_rotated";
      }
      const existing = await client.query(
        `SELECT 1 FROM toman_agent_records
         WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='remote-a2a-callback' AND record_id=$3`,
        [input.tenantId, input.ownerId, input.eventId]
      );
      if (existing.rowCount) {
        await client.query("ROLLBACK");
        return "duplicate";
      }
      const previousTimestamp = typeof current.remoteEventTimestamp === "string"
        ? Date.parse(current.remoteEventTimestamp) : 0;
      const incomingTimestamp = input.eventTimestamp ? Date.parse(input.eventTimestamp) : 0;
      const stale = Boolean(incomingTimestamp && previousTimestamp && incomingTimestamp <= previousTimestamp);
      const receipt = {
        id: input.eventId,
        tenantId: input.tenantId,
        ownerId: input.ownerId,
        delegationId: input.delegationId,
        eventDigest: input.eventDigest,
        eventType: input.eventType,
        eventTimestamp: input.eventTimestamp,
        receivedAt: input.receivedAt,
        result: stale ? "stale" : "applied"
      };
      const receiptSealed = this.seal(receipt);
      await client.query(
        `INSERT INTO toman_agent_records
         (tenant_id, owner_id, record_kind, record_id, payload_ciphertext, payload_iv, payload_tag, record_revision)
         VALUES ($1,$2,'remote-a2a-callback',$3,$4,$5,$6,NULL)`,
        [input.tenantId, input.ownerId, input.eventId,
          receiptSealed.ciphertext, receiptSealed.iv, receiptSealed.tag]
      );
      if (!stale) {
        const { appendOutputText, outputLimit, ...patch } = input.patch;
        const cap = Number.isInteger(outputLimit) ? Math.max(500, Math.min(32_000, outputLimit!)) : 32_000;
        const nextOutput = input.patch.outputText === undefined
          ? current.outputText
          : appendOutputText && Array.isArray(current.outputText)
            ? [...current.outputText as string[], ...input.patch.outputText].join("").slice(0, cap)
            : input.patch.outputText.map((value) => value.slice(0, cap));
        const updatedRecord = {
          ...current,
          ...patch,
          ...(input.patch.outputText !== undefined ? { outputText: Array.isArray(nextOutput) ? nextOutput : [nextOutput] } : {}),
          ...(input.eventTimestamp ? { remoteEventTimestamp: input.eventTimestamp } : {}),
          updatedAt: input.receivedAt,
          lastSyncedAt: input.receivedAt,
          lastCallbackAt: input.receivedAt
        };
        const sealed = this.seal(updatedRecord);
        await client.query(
          `UPDATE toman_agent_records
           SET payload_ciphertext=$4, payload_iv=$5, payload_tag=$6, updated_at=now()
           WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='remote-a2a-delegation' AND record_id=$3`,
          [input.tenantId, input.ownerId, input.delegationId,
            sealed.ciphertext, sealed.iv, sealed.tag]
        );
      }
      const event = {
        ...input.audit,
        eventType: stale ? "a2a.remote_task.callback_stale" : input.audit.eventType
      };
      await client.query(
        `INSERT INTO toman_agent_audit
         (event_id, tenant_id, actor_id, agent_id, event_type, target_id, input_digest, outcome, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [event.id, event.tenantId, event.actorId, event.agentId, event.eventType,
          event.targetId ?? null, event.inputDigest ?? null, event.outcome, event.createdAt]
      );
      await client.query("COMMIT");
      return stale ? "stale" : "applied";
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (typeof error === "object" && error !== null && "code" in error &&
          (error as { code?: unknown }).code === "23505") return "duplicate";
      throw error;
    } finally {
      client.release();
    }
  }

  async rotateRemoteA2ACallbackCredential(
    input: RemoteA2ACallbackCredentialRotationCommitInput
  ): Promise<{ status: "rotated"; credentialVersion: number } | { status: "conflict" | "revoked" | "not_found" }> {
    if (!/^[0-9a-f]{64}$/.test(input.nextTokenHash) ||
        !Number.isSafeInteger(input.expectedCredentialVersion) || input.expectedCredentialVersion < 1 ||
        input.audit.tenantId !== input.tenantId || input.audit.actorId !== input.ownerId ||
        input.audit.targetId !== input.delegationId) throw new Error("INVALID_A2A_CALLBACK_CREDENTIAL_ROTATION");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const selected = await client.query(
        `SELECT payload_ciphertext,payload_iv,payload_tag FROM toman_agent_records
         WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='remote-a2a-delegation' AND record_id=$3 FOR UPDATE`,
        [input.tenantId, input.ownerId, input.delegationId]
      );
      const row = selected.rows[0] as { payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer } | undefined;
      if (!row) {
        await client.query("ROLLBACK");
        return { status: "not_found" };
      }
      const current = this.open<Record<string, unknown>>(row);
      if (current.id !== input.delegationId || current.tenantId !== input.tenantId ||
          current.ownerId !== input.ownerId || current.remoteTaskId !== input.expectedRemoteTaskId ||
          current.callbackId !== input.callbackId) {
        await client.query("ROLLBACK");
        return { status: "not_found" };
      }
      if (current.mandateStatus === "revoked" || current.callbackCredentialStatus === "revoked") {
        await client.query("ROLLBACK");
        return { status: "revoked" };
      }
      const selectedRoute = await client.query(
        `SELECT payload_ciphertext,payload_iv,payload_tag FROM toman_agent_records
         WHERE tenant_id='__system__' AND owner_id='__system__'
           AND record_kind='remote-a2a-callback-route' AND record_id=$1 FOR UPDATE`,
        [input.callbackId]
      );
      const routeRow = selectedRoute.rows[0] as { payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer } | undefined;
      if (!routeRow) {
        await client.query("ROLLBACK");
        return { status: "not_found" };
      }
      const route = this.open<Record<string, unknown>>(routeRow);
      if (route.id !== input.callbackId || route.delegationId !== input.delegationId ||
          route.tenantId !== input.tenantId || route.ownerId !== input.ownerId ||
          route.remoteTaskId !== input.expectedRemoteTaskId) {
        await client.query("ROLLBACK");
        return { status: "not_found" };
      }
      if (route.credentialStatus === "revoked") {
        await client.query("ROLLBACK");
        return { status: "revoked" };
      }
      const currentVersion = Number.isSafeInteger(current.callbackCredentialVersion)
        ? Number(current.callbackCredentialVersion)
        : Number.isSafeInteger(route.credentialVersion) ? Number(route.credentialVersion) : 1;
      const routeVersion = Number.isSafeInteger(route.credentialVersion) ? Number(route.credentialVersion) : currentVersion;
      if (currentVersion !== input.expectedCredentialVersion || routeVersion !== input.expectedCredentialVersion) {
        await client.query("ROLLBACK");
        return { status: "conflict" };
      }
      const credentialVersion = input.expectedCredentialVersion + 1;
      const updatedRoute = {
        ...route, tokenHash: input.nextTokenHash, credentialVersion,
        credentialStatus: "active", rotatedAt: input.rotatedAt
      };
      const updatedRecord = {
        ...current,
        callbackCredentialVersion: credentialVersion,
        callbackCredentialStatus: "active",
        callbackCredentialRotatedAt: input.rotatedAt,
        callbackConfigured: false,
        pushNotifications: "failed",
        updatedAt: input.rotatedAt
      };
      const sealedRoute = this.seal(updatedRoute);
      const sealedRecord = this.seal(updatedRecord);
      await client.query(
        `UPDATE toman_agent_records SET payload_ciphertext=$1,payload_iv=$2,payload_tag=$3,updated_at=now()
         WHERE tenant_id='__system__' AND owner_id='__system__'
           AND record_kind='remote-a2a-callback-route' AND record_id=$4`,
        [sealedRoute.ciphertext, sealedRoute.iv, sealedRoute.tag, input.callbackId]
      );
      await client.query(
        `UPDATE toman_agent_records SET payload_ciphertext=$4,payload_iv=$5,payload_tag=$6,updated_at=now()
         WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='remote-a2a-delegation' AND record_id=$3`,
        [input.tenantId, input.ownerId, input.delegationId,
          sealedRecord.ciphertext, sealedRecord.iv, sealedRecord.tag]
      );
      await client.query(
        `INSERT INTO toman_agent_audit
         (event_id,tenant_id,actor_id,agent_id,event_type,target_id,input_digest,outcome,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [input.audit.id,input.audit.tenantId,input.audit.actorId,input.audit.agentId,
          input.audit.eventType,input.audit.targetId ?? null,input.audit.inputDigest ?? null,
          input.audit.outcome,input.audit.createdAt]
      );
      await client.query("COMMIT");
      return { status: "rotated", credentialVersion };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async finishRemoteA2ACallbackCredentialRotation(
    input: RemoteA2ACallbackCredentialRotationStatusCommitInput
  ): Promise<"updated" | "revoked" | "superseded"> {
    if (!Number.isSafeInteger(input.expectedCredentialVersion) || input.expectedCredentialVersion < 2 ||
        input.audit.tenantId !== input.tenantId || input.audit.actorId !== input.ownerId ||
        input.audit.targetId !== input.delegationId) throw new Error("INVALID_A2A_CALLBACK_CREDENTIAL_ROTATION_STATUS");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const selected = await client.query(
        `SELECT payload_ciphertext,payload_iv,payload_tag FROM toman_agent_records
         WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='remote-a2a-delegation' AND record_id=$3 FOR UPDATE`,
        [input.tenantId, input.ownerId, input.delegationId]
      );
      const row = selected.rows[0] as { payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer } | undefined;
      if (!row) throw new Error("REMOTE_A2A_CALLBACK_BINDING_NOT_FOUND");
      const current = this.open<Record<string, unknown>>(row);
      if (current.id !== input.delegationId || current.tenantId !== input.tenantId ||
          current.ownerId !== input.ownerId) throw new Error("REMOTE_A2A_CALLBACK_BINDING_NOT_FOUND");
      if (current.mandateStatus === "revoked" || current.callbackCredentialStatus === "revoked") {
        await client.query("ROLLBACK");
        return "revoked";
      }
      if (current.callbackCredentialVersion !== input.expectedCredentialVersion) {
        await client.query("ROLLBACK");
        return "superseded";
      }
      const updated = {
        ...current,
        pushNotifications: input.pushStatus,
        callbackConfigured: input.pushStatus === "configured",
        updatedAt: input.updatedAt
      };
      const sealed = this.seal(updated);
      await client.query(
        `UPDATE toman_agent_records SET payload_ciphertext=$4,payload_iv=$5,payload_tag=$6,updated_at=now()
         WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='remote-a2a-delegation' AND record_id=$3`,
        [input.tenantId,input.ownerId,input.delegationId,sealed.ciphertext,sealed.iv,sealed.tag]
      );
      await client.query(
        `INSERT INTO toman_agent_audit
         (event_id,tenant_id,actor_id,agent_id,event_type,target_id,input_digest,outcome,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [input.audit.id,input.audit.tenantId,input.audit.actorId,input.audit.agentId,
          input.audit.eventType,input.audit.targetId ?? null,input.audit.inputDigest ?? null,
          input.audit.outcome,input.audit.createdAt]
      );
      await client.query("COMMIT");
      return "updated";
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async commitRemoteA2ATaskSync(
    input: RemoteA2ATaskSyncCommitInput
  ): Promise<"updated" | "revoked"> {
    if (input.audit.tenantId !== input.tenantId || input.audit.actorId !== input.ownerId ||
        input.audit.targetId !== input.delegationId) {
      throw new Error("INVALID_A2A_TASK_SYNC_COMMIT");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const selected = await client.query(
        `SELECT payload_ciphertext, payload_iv, payload_tag
         FROM toman_agent_records
         WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='remote-a2a-delegation' AND record_id=$3
         FOR UPDATE`,
        [input.tenantId, input.ownerId, input.delegationId]
      );
      const row = selected.rows[0] as {
        payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer;
      } | undefined;
      if (!row) throw new Error("REMOTE_A2A_TASK_SYNC_BINDING_NOT_FOUND");
      const current = this.open<Record<string, unknown>>(row);
      if (current.id !== input.delegationId || current.tenantId !== input.tenantId ||
          current.ownerId !== input.ownerId || current.remoteTaskId !== input.expectedRemoteTaskId) {
        throw new Error("REMOTE_A2A_TASK_SYNC_BINDING_NOT_FOUND");
      }
      const revoked = current.mandateStatus === "revoked";
      const updated = {
        ...current,
        state: input.patch.state,
        stateCategory: input.patch.stateCategory,
        ...(!revoked && input.patch.outputText !== undefined ? { outputText: input.patch.outputText } : {}),
        ...(!revoked && input.patch.mandateStatus ? { mandateStatus: input.patch.mandateStatus } : {}),
        ...(!revoked && input.patch.counterpartyAcceptanceStatus
          ? { counterpartyAcceptanceStatus: input.patch.counterpartyAcceptanceStatus } : {}),
        ...(!revoked && input.patch.counterpartyAcceptance
          ? { counterpartyAcceptance: input.patch.counterpartyAcceptance } : {}),
        updatedAt: input.patch.updatedAt,
        lastSyncedAt: input.patch.lastSyncedAt
      };
      const sealed = this.seal(updated);
      await client.query(
        `UPDATE toman_agent_records
         SET payload_ciphertext=$4, payload_iv=$5, payload_tag=$6, updated_at=now()
         WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='remote-a2a-delegation' AND record_id=$3`,
        [input.tenantId, input.ownerId, input.delegationId,
          sealed.ciphertext, sealed.iv, sealed.tag]
      );
      await client.query(
        `INSERT INTO toman_agent_audit
         (event_id, tenant_id, actor_id, agent_id, event_type, target_id, input_digest, outcome, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [input.audit.id, input.audit.tenantId, input.audit.actorId, input.audit.agentId,
          input.audit.eventType, input.audit.targetId ?? null, input.audit.inputDigest ?? null,
          input.audit.outcome, input.audit.createdAt]
      );
      await client.query("COMMIT");
      return revoked ? "revoked" : "updated";
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async revokeRemoteA2AMandate(
    input: RemoteA2AMandateRevocationCommitInput
  ): Promise<"revoked" | "already_revoked"> {
    if (input.audit.tenantId !== input.tenantId || input.audit.actorId !== input.ownerId ||
        input.audit.targetId !== input.delegationId || !/^[0-9a-f]{64}$/.test(input.expectedMandateDigest)) {
      throw new Error("INVALID_A2A_MANDATE_REVOCATION");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const selected = await client.query(
        `SELECT payload_ciphertext, payload_iv, payload_tag
         FROM toman_agent_records
         WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='remote-a2a-delegation' AND record_id=$3
         FOR UPDATE`,
        [input.tenantId, input.ownerId, input.delegationId]
      );
      const row = selected.rows[0] as {
        payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer;
      } | undefined;
      if (!row) throw new Error("REMOTE_A2A_MANDATE_BINDING_NOT_FOUND");
      const current = this.open<Record<string, unknown>>(row);
      if (current.id !== input.delegationId || current.tenantId !== input.tenantId ||
          current.ownerId !== input.ownerId || current.mandateDigest !== input.expectedMandateDigest) {
        throw new Error("REMOTE_A2A_MANDATE_BINDING_NOT_FOUND");
      }
      if (current.mandateStatus === "revoked") {
        await client.query("ROLLBACK");
        return "already_revoked";
      }
      const updated = {
        ...current,
        mandateStatus: "revoked",
        mandateRevocation: input.revocation,
        revokedAt: input.revokedAt,
        updatedAt: input.revokedAt,
        pushNotifications: current.callbackId ? "revoked" : current.pushNotifications,
        callbackConfigured: current.callbackId ? false : current.callbackConfigured,
        ...(current.callbackId ? { callbackCredentialStatus: "revoked" } : {})
      };
      // Delete the exact callback route in the same PostgreSQL transaction.
      if (typeof current.callbackId === "string") {
        await client.query(
          "DELETE FROM toman_agent_records WHERE tenant_id='__system__' AND owner_id='__system__' AND record_kind='remote-a2a-callback-route' AND record_id=$1",
          [current.callbackId]
        );
      }
      const sealed = this.seal(updated);
      await client.query(
        `UPDATE toman_agent_records
         SET payload_ciphertext=$4, payload_iv=$5, payload_tag=$6, updated_at=now()
         WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='remote-a2a-delegation' AND record_id=$3`,
        [input.tenantId, input.ownerId, input.delegationId,
          sealed.ciphertext, sealed.iv, sealed.tag]
      );
      await client.query(
        `INSERT INTO toman_agent_audit
         (event_id, tenant_id, actor_id, agent_id, event_type, target_id, input_digest, outcome, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [input.audit.id, input.audit.tenantId, input.audit.actorId, input.audit.agentId,
          input.audit.eventType, input.audit.targetId ?? null, input.audit.inputDigest ?? null,
          input.audit.outcome, input.audit.createdAt]
      );
      await client.query("COMMIT");
      return "revoked";
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async rotateA2AOwnerSigningKey(input: {
    tenantId: string; ownerId: string; expectedKeyId: string; nextKey: unknown; audit: AgentAuditEvent;
  }): Promise<"rotated" | "conflict" | "not_found"> {
    const next = input.nextKey as { id?: unknown; tenantId?: unknown; ownerId?: unknown; keyId?: unknown };
    if (next.id !== "active" || next.tenantId !== input.tenantId || next.ownerId !== input.ownerId ||
        typeof next.keyId !== "string" || input.audit.tenantId !== input.tenantId ||
        input.audit.actorId !== input.ownerId || input.audit.targetId !== next.keyId) {
      throw new Error("INVALID_A2A_OWNER_KEY_ROTATION");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const selected = await client.query(
        "SELECT payload_ciphertext, payload_iv, payload_tag FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='a2a-owner-signing-key' AND record_id='active' FOR UPDATE",
        [input.tenantId, input.ownerId]
      );
      const row = selected.rows[0] as { payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer } | undefined;
      if (!row) { await client.query("ROLLBACK"); return "not_found"; }
      const current = this.open<{ keyId?: unknown; tenantId?: unknown; ownerId?: unknown }>(row);
      if (current.tenantId !== input.tenantId || current.ownerId !== input.ownerId ||
          current.keyId !== input.expectedKeyId) {
        await client.query("ROLLBACK");
        return "conflict";
      }
      const historical = this.seal(current);
      await client.query(
        "INSERT INTO toman_agent_records (tenant_id,owner_id,record_kind,record_id,payload_ciphertext,payload_iv,payload_tag) VALUES ($1,$2,'a2a-owner-signing-key-history',$3,$4,$5,$6) ON CONFLICT (tenant_id,owner_id,record_kind,record_id) DO NOTHING",
        [input.tenantId, input.ownerId, input.expectedKeyId, historical.ciphertext, historical.iv, historical.tag]
      );
      const sealed = this.seal(input.nextKey);
      await client.query(
        "UPDATE toman_agent_records SET payload_ciphertext=$3, payload_iv=$4, payload_tag=$5, updated_at=now() WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='a2a-owner-signing-key' AND record_id='active'",
        [input.tenantId, input.ownerId, sealed.ciphertext, sealed.iv, sealed.tag]
      );
      await client.query(
        "INSERT INTO toman_agent_audit (event_id,tenant_id,actor_id,agent_id,event_type,target_id,input_digest,outcome,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [input.audit.id,input.audit.tenantId,input.audit.actorId,input.audit.agentId,input.audit.eventType,
         input.audit.targetId ?? null,input.audit.inputDigest ?? null,input.audit.outcome,input.audit.createdAt]
      );
      await client.query("COMMIT");
      return "rotated";
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async createShipmentTracking(
    tenantId: string, ownerId: string, snapshot: ShipmentTrackingSnapshot, audit: AgentAuditEvent
  ): Promise<boolean> {
    if (!tenantId || !ownerId || snapshot.shipmentId.length < 8 || snapshot.status !== "quoted" ||
        snapshot.events.length !== 0 || audit.tenantId !== tenantId || audit.actorId !== ownerId ||
        audit.targetId !== snapshot.shipmentId || !audit.id) throw new Error("INVALID_SHIPMENT_TRACKING_CREATE");
    const sealed = this.seal(snapshot);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (snapshot.organizationId) {
        const organizationResult = await client.query(
          `SELECT payload_ciphertext,payload_iv,payload_tag FROM toman_agent_records
           WHERE tenant_id=$1 AND owner_id='__toman_org_registry__'
             AND record_kind='organization' AND record_id=$2
           FOR UPDATE`,
          [tenantId, snapshot.organizationId]
        );
        const organizationRow = organizationResult.rows[0] as {
          payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer;
        } | undefined;
        const organization = organizationRow
          ? this.open<StoredOrganizationAccess>(organizationRow)
          : undefined;
        assertShipmentWriteAuthorization(tenantId, ownerId, ownerId, snapshot, organization);
      }
      const inserted = await client.query(
        `INSERT INTO toman_agent_records
         (tenant_id,owner_id,record_kind,record_id,payload_ciphertext,payload_iv,payload_tag)
         VALUES ($1,$2,'shipment-tracking',$3,$4,$5,$6)
         ON CONFLICT (tenant_id,owner_id,record_kind,record_id) DO NOTHING`,
        [tenantId,ownerId,snapshot.shipmentId,sealed.ciphertext,sealed.iv,sealed.tag]
      );
      if (inserted.rowCount !== 1) { await client.query("ROLLBACK"); return false; }
      await client.query(
        `INSERT INTO toman_agent_audit
         (event_id,tenant_id,actor_id,agent_id,event_type,target_id,input_digest,outcome,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [audit.id,audit.tenantId,audit.actorId,audit.agentId,audit.eventType,
          audit.targetId ?? null,audit.inputDigest ?? null,audit.outcome,audit.createdAt]
      );
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async commitFleetAssignmentAcceptance(input: FleetAssignmentAcceptanceCommitInput): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const shipmentResult = await client.query(
        `SELECT payload_ciphertext,payload_iv,payload_tag FROM toman_agent_records
         WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='shipment-tracking' AND record_id=$3
         FOR UPDATE`,
        [input.tenantId, input.shipmentOwnerId, input.shipmentId]
      );
      const shipmentRow = shipmentResult.rows[0] as {
        payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer;
      } | undefined;
      if (!shipmentRow) { await client.query("ROLLBACK"); return false; }
      const shipment = this.open<ShipmentTrackingSnapshot>(shipmentRow);
      const organizationResult = await client.query(
        `SELECT payload_ciphertext,payload_iv,payload_tag,record_revision FROM toman_agent_records
         WHERE tenant_id=$1 AND owner_id='__toman_org_registry__'
           AND record_kind='organization' AND record_id=$2
         FOR UPDATE`,
        [input.tenantId, input.organizationId]
      );
      const organizationRow = organizationResult.rows[0] as {
        payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer; record_revision: number | string | null;
      } | undefined;
      if (!organizationRow) { await client.query("ROLLBACK"); return false; }
      const organization = this.open<StoredOrganizationAccess>(organizationRow);
      if (organizationRow.record_revision !== null &&
          Number(organizationRow.record_revision) !== input.expectedOrganizationRevision) {
        await client.query("ROLLBACK"); return false;
      }
      const previousAssignment = organization.fleet?.assignments?.[input.shipmentId];
      const dispatchGrantResult = previousAssignment &&
          previousAssignment.shipmentOwnerId !== previousAssignment.createdBy
        ? await client.query(
            `SELECT payload_ciphertext,payload_iv,payload_tag FROM toman_agent_records
             WHERE tenant_id=$1 AND owner_id='__toman_shipment_acl__'
               AND record_kind='shipment-access' AND record_id=$2
             FOR UPDATE`,
            [input.tenantId, shipmentAccessRecordId(input.shipmentId, previousAssignment.createdBy)]
          )
        : undefined;
      const dispatchGrantRow = dispatchGrantResult?.rows[0] as {
        payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer;
      } | undefined;
      const dispatchGrant = dispatchGrantRow
        ? this.open<StoredShipmentAccessGrant>(dispatchGrantRow)
        : undefined;
      const nextOrganization = input.nextOrganization as StoredOrganizationAccess;
      validateFleetAssignmentAcceptance(
        organization, nextOrganization, input.tenantId, input.actorId,
        shipment, input.event, input, dispatchGrant
      );
      const result = applyShipmentTrackingEvent(shipment, input.event);
      if (result.outcome !== "appended") throw new Error("FLEET_ASSIGNMENT_TRACKING_EVENT_DUPLICATE");
      const sealedOrganization = this.seal(input.nextOrganization);
      const sealedShipment = this.seal(result.snapshot);
      const updatedOrganization = await client.query(
        `UPDATE toman_agent_records SET payload_ciphertext=$4,payload_iv=$5,payload_tag=$6,
           record_revision=$7,updated_at=now()
         WHERE tenant_id=$1 AND owner_id='__toman_org_registry__' AND record_kind='organization'
           AND record_id=$2 AND (record_revision=$3 OR record_revision IS NULL)`,
        [input.tenantId,input.organizationId,input.expectedOrganizationRevision,
          sealedOrganization.ciphertext,sealedOrganization.iv,sealedOrganization.tag,
          nextOrganization.revision]
      );
      if (updatedOrganization.rowCount !== 1) { await client.query("ROLLBACK"); return false; }
      await client.query(
        `UPDATE toman_agent_records SET payload_ciphertext=$4,payload_iv=$5,payload_tag=$6,updated_at=now()
         WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='shipment-tracking' AND record_id=$3`,
        [input.tenantId,input.shipmentOwnerId,input.shipmentId,
          sealedShipment.ciphertext,sealedShipment.iv,sealedShipment.tag]
      );
      const indexSealed = this.seal(input.assignmentIndex);
      await client.query(
        `INSERT INTO toman_agent_records
         (tenant_id,owner_id,record_kind,record_id,payload_ciphertext,payload_iv,payload_tag)
         VALUES ($1,'__toman_fleet_registry__','fleet-driver-assignment',$2,$3,$4,$5)
         ON CONFLICT (tenant_id,owner_id,record_kind,record_id)
         DO UPDATE SET payload_ciphertext=EXCLUDED.payload_ciphertext,payload_iv=EXCLUDED.payload_iv,
           payload_tag=EXCLUDED.payload_tag,updated_at=now()`,
        [input.tenantId,input.assignmentIndex.id,indexSealed.ciphertext,indexSealed.iv,indexSealed.tag]
      );
      for (const audit of input.audits) {
        await client.query(
          `INSERT INTO toman_agent_audit
           (event_id,tenant_id,actor_id,agent_id,event_type,target_id,input_digest,outcome,created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [audit.id,audit.tenantId,audit.actorId,audit.agentId,audit.eventType,
            audit.targetId ?? null,audit.inputDigest ?? null,audit.outcome,audit.createdAt]
        );
      }
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async appendShipmentTrackingEvent(
    tenantId: string, ownerId: string, shipmentId: string,
    event: ShipmentTrackingEvent, audit: AgentAuditEvent
  ): Promise<AppendTrackingResult> {
    if (!tenantId || !ownerId || audit.tenantId !== tenantId || !audit.actorId ||
        audit.targetId !== shipmentId || !audit.id) {
      throw new Error("INVALID_SHIPMENT_TRACKING_COMMIT");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const selected = await client.query(
        `SELECT payload_ciphertext,payload_iv,payload_tag
         FROM toman_agent_records
         WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='shipment-tracking' AND record_id=$3
         FOR UPDATE`,
        [tenantId, ownerId, shipmentId]
      );
      const row = selected.rows[0] as {payload_ciphertext:Buffer;payload_iv:Buffer;payload_tag:Buffer}|undefined;
      if (!row) throw new Error("SHIPMENT_TRACKING_NOT_FOUND");
      const current = this.open<ShipmentTrackingSnapshot>(row);
      if (current.shipmentId !== shipmentId) throw new Error("SHIPMENT_TRACKING_OWNER_MISMATCH");
      const organization = current.organizationId
        ? await client.query(
            `SELECT payload_ciphertext,payload_iv,payload_tag
             FROM toman_agent_records
             WHERE tenant_id=$1 AND owner_id='__toman_org_registry__'
               AND record_kind='organization' AND record_id=$2
             FOR UPDATE`,
            [tenantId, current.organizationId]
          )
        : undefined;
      const organizationRow = organization?.rows[0] as {
        payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer;
      } | undefined;
      const organizationRecord = organizationRow
        ? this.open<StoredOrganizationAccess>(organizationRow)
        : undefined;
      const grantResult = current.organizationId && ownerId !== audit.actorId
        ? await client.query(
            `SELECT payload_ciphertext,payload_iv,payload_tag
             FROM toman_agent_records
             WHERE tenant_id=$1 AND owner_id='__toman_shipment_acl__'
               AND record_kind='shipment-access' AND record_id=$2
             FOR UPDATE`,
            [tenantId, shipmentAccessRecordId(shipmentId, audit.actorId)]
          )
        : undefined;
      const grantRow = grantResult?.rows[0] as {
        payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer;
      } | undefined;
      const grant = grantRow ? this.open<StoredShipmentAccessGrant>(grantRow) : undefined;
      assertShipmentWriteAuthorization(tenantId, ownerId, audit.actorId, current, organizationRecord, grant, event);
      const result = applyShipmentTrackingEvent(current, event);
      if (result.outcome === "duplicate") {
        await client.query("ROLLBACK");
        return result;
      }
      const sealed = this.seal(result.snapshot);
      await client.query(
        `UPDATE toman_agent_records SET payload_ciphertext=$4,payload_iv=$5,payload_tag=$6,updated_at=now()
         WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='shipment-tracking' AND record_id=$3`,
        [tenantId,ownerId,shipmentId,sealed.ciphertext,sealed.iv,sealed.tag]
      );
      await client.query(
        `INSERT INTO toman_agent_audit
         (event_id,tenant_id,actor_id,agent_id,event_type,target_id,input_digest,outcome,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [audit.id,audit.tenantId,audit.actorId,audit.agentId,audit.eventType,
          audit.targetId ?? null,audit.inputDigest ?? null,audit.outcome,audit.createdAt]
      );
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async appendAudit(event: AgentAuditEvent): Promise<void> {
    await this.pool.query(
      `INSERT INTO toman_agent_audit
       (event_id, tenant_id, actor_id, agent_id, event_type, target_id, input_digest, outcome, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [event.id, event.tenantId, event.actorId, event.agentId, event.eventType,
        event.targetId ?? null, event.inputDigest ?? null, event.outcome, event.createdAt]
    );
  }

  async close(): Promise<void> { await this.pool.end(); }
}

export async function createAgentStore(env: NodeJS.ProcessEnv): Promise<AgentStore> {
  const connectionString = env.AGENT_DATABASE_URL ?? "";
  if (connectionString) {
    const store = new PostgresAgentStore({
      connectionString,
      encryptionKeyHex: env.AGENT_DATA_ENCRYPTION_KEY ?? ""
    });
    await store.initialize();
    return store;
  }
  if (env.NODE_ENV === "production") {
    throw new Error("Production requires AGENT_DATABASE_URL and AGENT_DATA_ENCRYPTION_KEY");
  }
  return new MemoryAgentStore();
}
