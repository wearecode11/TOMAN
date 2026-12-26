import { createHash, randomUUID } from "node:crypto";
import type { AgentStore } from "./store.ts";
import type { AgentAuditEvent, Principal } from "./types.ts";
import type { ShipmentTrackingSnapshot } from "./logistics.ts";
import type { OrganizationFleetState } from "./fleet.ts";

export const ORGANIZATION_ROLES = [
  "org_admin",
  "logistics_operator",
  "driver",
  "observer",
  "inspector"
] as const;
export type OrganizationRole = typeof ORGANIZATION_ROLES[number];
export type ShipmentSharePermission = "read" | "write";

const ORGANIZATION_OWNER = "__toman_org_registry__";
const SHIPMENT_ACCESS_OWNER = "__toman_shipment_acl__";

export interface OrganizationMember {
  subjectId: string;
  roles: OrganizationRole[];
  status: "active" | "revoked";
  joinedAt: string;
  updatedAt: string;
  updatedBy: string;
}

export interface OrganizationRecord {
  id: string;
  tenantId: string;
  ownerId: typeof ORGANIZATION_OWNER;
  name: string;
  status: "active";
  revision: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  members: Record<string, OrganizationMember>;
  fleet?: OrganizationFleetState;
}

export interface ShipmentAccessGrant {
  id: string;
  tenantId: string;
  ownerId: typeof SHIPMENT_ACCESS_OWNER;
  organizationId: string;
  shipmentId: string;
  shipmentOwnerId: string;
  subjectId: string;
  permission: ShipmentSharePermission;
  status: "active" | "revoked";
  revision: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

export interface ResolvedShipment {
  ownerId: string;
  snapshot: ShipmentTrackingSnapshot;
}

function recordId(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\u0000"), "utf8").digest("hex");
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function auditEvent(
  actor: Principal,
  eventType: string,
  targetId: string,
  input: unknown,
  createdAt: string
): AgentAuditEvent {
  return {
    id: randomUUID(),
    tenantId: actor.tenantId,
    actorId: actor.subject,
    agentId: "organization-access",
    eventType,
    targetId,
    inputDigest: digest(input),
    outcome: "success",
    createdAt
  };
}

function validateSubject(subjectId: string): void {
  if (typeof subjectId !== "string" || subjectId.trim().length === 0 ||
      subjectId.length > 128 || /[\u0000-\u001f\u007f]/.test(subjectId)) {
    throw new Error("INVALID_ORGANIZATION_SUBJECT");
  }
}

function normalizeRoles(roles: readonly string[]): OrganizationRole[] {
  if (!Array.isArray(roles) || roles.length === 0 || roles.length > ORGANIZATION_ROLES.length) {
    throw new Error("INVALID_ORGANIZATION_ROLES");
  }
  const normalized = [...new Set(roles)];
  if (normalized.length !== roles.length ||
      normalized.some((role) => !ORGANIZATION_ROLES.includes(role as OrganizationRole))) {
    throw new Error("INVALID_ORGANIZATION_ROLES");
  }
  return normalized.sort() as OrganizationRole[];
}

function memberOf(record: OrganizationRecord, subjectId: string): OrganizationMember | undefined {
  if (!Object.hasOwn(record.members, subjectId)) return undefined;
  const member = record.members[subjectId];
  return member?.status === "active" ? member : undefined;
}

function isWriter(member: OrganizationMember): boolean {
  return member.roles.includes("org_admin") || member.roles.includes("logistics_operator");
}

function assertRecord(record: OrganizationRecord | undefined, tenantId: string, id: string): OrganizationRecord {
  if (!record || record.id !== id || record.tenantId !== tenantId ||
      record.ownerId !== ORGANIZATION_OWNER || record.status !== "active" ||
      !Number.isSafeInteger(record.revision) || record.revision < 1 ||
      !record.members || typeof record.members !== "object") {
    throw new Error("ORGANIZATION_NOT_FOUND");
  }
  return record;
}

export function publicOrganization(record: OrganizationRecord): Omit<OrganizationRecord, "members" | "ownerId"> & {
  memberCount: number;
} {
  return {
    id: record.id,
    tenantId: record.tenantId,
    name: record.name,
    status: record.status,
    revision: record.revision,
    createdBy: record.createdBy,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    memberCount: Object.values(record.members).filter((member) => member.status === "active").length
  };
}

/**
 * Organization membership and role changes are stored in one encrypted, revisioned
 * tenant record. This makes last-admin protection and audit insertion a single CAS.
 * Per-shipment grants are separate encrypted records and are always revalidated
 * against current membership before access is granted.
 */
export class OrganizationAccessService {
  constructor(private readonly store: AgentStore) {}

  private async load(tenantId: string, organizationId: string): Promise<OrganizationRecord> {
    const record = await this.store.get<OrganizationRecord>(
      tenantId, ORGANIZATION_OWNER, "organization", organizationId
    );
    return assertRecord(record, tenantId, organizationId);
  }

  private requireMembership(record: OrganizationRecord, subjectId: string): OrganizationMember {
    const member = memberOf(record, subjectId);
    if (!member) throw new Error("ORGANIZATION_MEMBERSHIP_REQUIRED");
    return member;
  }

  private requireAdmin(record: OrganizationRecord, actor: Principal): OrganizationMember {
    const member = this.requireMembership(record, actor.subject);
    if (!member.roles.includes("org_admin")) throw new Error("ORGANIZATION_ADMIN_REQUIRED");
    return member;
  }

  private async commitOrganization(
    actor: Principal,
    current: OrganizationRecord,
    next: OrganizationRecord,
    eventType: string,
    input: unknown,
    now: string
  ): Promise<void> {
    const committed = await this.store.compareAndSwapWithAudit(
      actor.tenantId,
      ORGANIZATION_OWNER,
      "organization",
      current.id,
      current.revision,
      next,
      auditEvent(actor, eventType, current.id, input, now)
    );
    if (!committed) throw new Error("ORGANIZATION_REVISION_CONFLICT");
  }

  async create(actor: Principal, nameInput: string): Promise<OrganizationRecord> {
    const name = nameInput.trim();
    if (name.length < 2 || name.length > 120 || /[\u0000-\u001f\u007f]/.test(name)) {
      throw new Error("INVALID_ORGANIZATION_NAME");
    }
    validateSubject(actor.subject);
    const now = new Date().toISOString();
    const id = randomUUID();
    const owner: OrganizationMember = {
      subjectId: actor.subject,
      roles: ["org_admin"],
      status: "active",
      joinedAt: now,
      updatedAt: now,
      updatedBy: actor.subject
    };
    const organization: OrganizationRecord = {
      id,
      tenantId: actor.tenantId,
      ownerId: ORGANIZATION_OWNER,
      name,
      status: "active",
      revision: 1,
      createdBy: actor.subject,
      createdAt: now,
      updatedAt: now,
      members: { [actor.subject]: owner },
      fleet: { drivers: {}, vehicles: {}, assignments: {} }
    };
    const inserted = await this.store.putIfAbsentWithAudit(
      actor.tenantId,
      ORGANIZATION_OWNER,
      "organization",
      id,
      organization,
      auditEvent(actor, "organization.created", id, { name }, now)
    );
    if (!inserted) throw new Error("ORGANIZATION_ALREADY_EXISTS");
    return organization;
  }

  async getForMember(actor: Principal, organizationId: string): Promise<OrganizationRecord> {
    const record = await this.load(actor.tenantId, organizationId);
    this.requireMembership(record, actor.subject);
    return record;
  }

  async listMembers(actor: Principal, organizationId: string): Promise<OrganizationMember[]> {
    const record = await this.getForMember(actor, organizationId);
    return Object.values(record.members)
      .map((member) => structuredClone(member))
      .sort((left, right) => left.subjectId.localeCompare(right.subjectId));
  }

  async addMember(
    actor: Principal,
    organizationId: string,
    subjectId: string,
    rolesInput: readonly string[]
  ): Promise<OrganizationMember> {
    validateSubject(subjectId);
    const roles = normalizeRoles(rolesInput);
    const current = await this.load(actor.tenantId, organizationId);
    this.requireAdmin(current, actor);
    const existing = Object.hasOwn(current.members, subjectId) ? current.members[subjectId] : undefined;
    if (existing?.status === "active") throw new Error("ORGANIZATION_MEMBERSHIP_ALREADY_EXISTS");
    const now = new Date().toISOString();
    const member: OrganizationMember = {
      subjectId,
      roles,
      status: "active",
      joinedAt: existing?.joinedAt ?? now,
      updatedAt: now,
      updatedBy: actor.subject
    };
    const next: OrganizationRecord = {
      ...current,
      revision: current.revision + 1,
      updatedAt: now,
      members: { ...current.members, [subjectId]: member }
    };
    await this.commitOrganization(
      actor, current, next,
      existing ? "organization.membership.reactivated" : "organization.membership.created",
      { subjectId, roles, previousStatus: existing?.status ?? "absent" },
      now
    );
    return member;
  }

  async updateMember(
    actor: Principal,
    organizationId: string,
    subjectId: string,
    rolesInput: readonly string[]
  ): Promise<OrganizationMember> {
    validateSubject(subjectId);
    const roles = normalizeRoles(rolesInput);
    const current = await this.load(actor.tenantId, organizationId);
    this.requireAdmin(current, actor);
    const existing = Object.hasOwn(current.members, subjectId) ? current.members[subjectId] : undefined;
    if (!existing || existing.status !== "active") throw new Error("ORGANIZATION_MEMBERSHIP_NOT_FOUND");
    const wasAdmin = existing.roles.includes("org_admin");
    const remainsAdmin = roles.includes("org_admin");
    if (wasAdmin && !remainsAdmin && this.activeAdminCount(current) <= 1) {
      throw new Error("LAST_ORGANIZATION_ADMIN_REQUIRED");
    }
    const now = new Date().toISOString();
    const member: OrganizationMember = { ...existing, roles, updatedAt: now, updatedBy: actor.subject };
    const next: OrganizationRecord = {
      ...current,
      revision: current.revision + 1,
      updatedAt: now,
      members: { ...current.members, [subjectId]: member }
    };
    await this.commitOrganization(actor, current, next, "organization.membership.roles_changed", {
      subjectId, previousRoles: existing.roles, roles
    }, now);
    return member;
  }

  async revokeMember(actor: Principal, organizationId: string, subjectId: string): Promise<OrganizationMember> {
    validateSubject(subjectId);
    const current = await this.load(actor.tenantId, organizationId);
    this.requireAdmin(current, actor);
    const existing = Object.hasOwn(current.members, subjectId) ? current.members[subjectId] : undefined;
    if (!existing || existing.status !== "active") throw new Error("ORGANIZATION_MEMBERSHIP_NOT_FOUND");
    if (existing.roles.includes("org_admin") && this.activeAdminCount(current) <= 1) {
      throw new Error("LAST_ORGANIZATION_ADMIN_REQUIRED");
    }
    const now = new Date().toISOString();
    const member: OrganizationMember = { ...existing, status: "revoked", updatedAt: now, updatedBy: actor.subject };
    const next: OrganizationRecord = {
      ...current,
      revision: current.revision + 1,
      updatedAt: now,
      members: { ...current.members, [subjectId]: member }
    };
    await this.commitOrganization(actor, current, next, "organization.membership.revoked", {
      subjectId, previousRoles: existing.roles
    }, now);
    return member;
  }

  private activeAdminCount(record: OrganizationRecord): number {
    return Object.values(record.members).filter((member) =>
      member.status === "active" && member.roles.includes("org_admin")
    ).length;
  }

  async assertCanCreateShipment(actor: Principal, organizationId: string): Promise<OrganizationRecord> {
    const record = await this.load(actor.tenantId, organizationId);
    const member = this.requireMembership(record, actor.subject);
    if (!isWriter(member)) throw new Error("ORGANIZATION_ROLE_FORBIDDEN");
    return record;
  }

  async shareShipment(
    actor: Principal,
    organizationId: string,
    shipmentId: string,
    shipmentOwnerId: string,
    subjectId: string,
    permission: ShipmentSharePermission
  ): Promise<ShipmentAccessGrant> {
    const organization = await this.load(actor.tenantId, organizationId);
    this.requireAdmin(organization, actor);
    validateSubject(shipmentOwnerId);
    validateSubject(subjectId);
    const targetMember = memberOf(organization, subjectId);
    if (!targetMember) throw new Error("ORGANIZATION_MEMBERSHIP_REQUIRED");
    const shipment = await this.store.get<ShipmentTrackingSnapshot>(
      actor.tenantId, shipmentOwnerId, "shipment-tracking", shipmentId
    );
    if (!shipment || shipment.shipmentId !== shipmentId) throw new Error("SHIPMENT_NOT_FOUND");
    if (shipment.organizationId !== organizationId) throw new Error("SHIPMENT_ORGANIZATION_MISMATCH");
    if (permission !== "read" && permission !== "write") throw new Error("INVALID_SHIPMENT_SHARE_PERMISSION");

    const id = recordId(shipmentId, subjectId);
    const current = await this.store.get<ShipmentAccessGrant>(
      actor.tenantId, SHIPMENT_ACCESS_OWNER, "shipment-access", id
    );
    const now = new Date().toISOString();
    const grant: ShipmentAccessGrant = current ? {
      ...current,
      shipmentOwnerId,
      permission,
      status: "active",
      revision: current.revision + 1,
      updatedAt: now,
      updatedBy: actor.subject
    } : {
      id,
      tenantId: actor.tenantId,
      ownerId: SHIPMENT_ACCESS_OWNER,
      organizationId,
      shipmentId,
      shipmentOwnerId,
      subjectId,
      permission,
      status: "active",
      revision: 1,
      createdBy: actor.subject,
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.subject
    };
    if (current) {
      if (current.organizationId !== organizationId || current.shipmentId !== shipmentId ||
          current.shipmentOwnerId !== shipmentOwnerId || current.subjectId !== subjectId) {
        throw new Error("SHIPMENT_ACCESS_CONFLICT");
      }
      const committed = await this.store.compareAndSwapWithAudit(
        actor.tenantId, SHIPMENT_ACCESS_OWNER, "shipment-access", id, current.revision, grant,
        auditEvent(actor, "organization.shipment_access.updated", id, {
          organizationId, shipmentId, subjectId, permission, status: "active"
        }, now)
      );
      if (!committed) throw new Error("SHIPMENT_ACCESS_REVISION_CONFLICT");
    } else {
      const inserted = await this.store.putIfAbsentWithAudit(
        actor.tenantId, SHIPMENT_ACCESS_OWNER, "shipment-access", id, grant,
        auditEvent(actor, "organization.shipment_access.granted", id, {
          organizationId, shipmentId, subjectId, permission
        }, now)
      );
      if (!inserted) throw new Error("SHIPMENT_ACCESS_REVISION_CONFLICT");
    }
    return grant;
  }

  async revokeShipmentShare(
    actor: Principal,
    organizationId: string,
    shipmentId: string,
    subjectId: string
  ): Promise<ShipmentAccessGrant> {
    const organization = await this.load(actor.tenantId, organizationId);
    this.requireAdmin(organization, actor);
    validateSubject(subjectId);
    const id = recordId(shipmentId, subjectId);
    const current = await this.store.get<ShipmentAccessGrant>(
      actor.tenantId, SHIPMENT_ACCESS_OWNER, "shipment-access", id
    );
    if (!current || current.organizationId !== organizationId || current.shipmentId !== shipmentId ||
        current.subjectId !== subjectId || current.status !== "active") {
      throw new Error("SHIPMENT_SHARE_NOT_FOUND");
    }
    const now = new Date().toISOString();
    const next: ShipmentAccessGrant = {
      ...current, status: "revoked", revision: current.revision + 1, updatedAt: now, updatedBy: actor.subject
    };
    const committed = await this.store.compareAndSwapWithAudit(
      actor.tenantId, SHIPMENT_ACCESS_OWNER, "shipment-access", id, current.revision, next,
      auditEvent(actor, "organization.shipment_access.revoked", id, {
        organizationId, shipmentId, subjectId
      }, now)
    );
    if (!committed) throw new Error("SHIPMENT_ACCESS_REVISION_CONFLICT");
    return next;
  }

  async resolveShipment(
    actor: Principal,
    shipmentId: string,
    permission: ShipmentSharePermission
  ): Promise<ResolvedShipment | undefined> {
    const own = await this.store.get<ShipmentTrackingSnapshot>(
      actor.tenantId, actor.subject, "shipment-tracking", shipmentId
    );
    if (own?.shipmentId === shipmentId) {
      if (own.organizationId) {
        const organization = await this.load(actor.tenantId, own.organizationId).catch(() => undefined);
        const member = organization ? memberOf(organization, actor.subject) : undefined;
        if (!organization || !member) return undefined;
        const assignment = organization.fleet?.assignments[shipmentId];
        const assignedDriver = member.roles.includes("driver") &&
          assignment?.status === "active" && assignment.driverSubjectId === actor.subject;
        if (permission === "write" && !isWriter(member) && !assignedDriver) {
          throw new Error("SHIPMENT_ACCESS_DENIED");
        }
      }
      return { ownerId: actor.subject, snapshot: own };
    }

    const driverIndexId = recordId(actor.tenantId, actor.subject, shipmentId);
    const driverIndex = await this.store.get<{
      id: string; tenantId: string; ownerId: string; organizationId: string;
      shipmentId: string; shipmentOwnerId: string; driverSubjectId: string; assignmentId: string;
    }>(actor.tenantId, "__toman_fleet_registry__", "fleet-driver-assignment", driverIndexId);
    if (driverIndex && driverIndex.tenantId === actor.tenantId &&
        driverIndex.ownerId === "__toman_fleet_registry__" &&
        driverIndex.shipmentId === shipmentId && driverIndex.driverSubjectId === actor.subject) {
      const organization = await this.load(actor.tenantId, driverIndex.organizationId).catch(() => undefined);
      const member = organization ? memberOf(organization, actor.subject) : undefined;
      const assignment = organization?.fleet?.assignments[shipmentId];
      const assignedDriver = member?.roles.includes("driver") &&
        assignment?.status === "active" && assignment.id === driverIndex.assignmentId &&
        assignment.driverSubjectId === actor.subject &&
        assignment.shipmentOwnerId === driverIndex.shipmentOwnerId;
      if (assignedDriver) {
        const snapshot = await this.store.get<ShipmentTrackingSnapshot>(
          actor.tenantId, driverIndex.shipmentOwnerId, "shipment-tracking", shipmentId
        );
        if (snapshot?.shipmentId === shipmentId &&
            snapshot.organizationId === driverIndex.organizationId) {
          return { ownerId: driverIndex.shipmentOwnerId, snapshot };
        }
      }
    }

    const id = recordId(shipmentId, actor.subject);
    const grant = await this.store.get<ShipmentAccessGrant>(
      actor.tenantId, SHIPMENT_ACCESS_OWNER, "shipment-access", id
    );
    if (!grant || grant.status !== "active" || grant.shipmentId !== shipmentId ||
        grant.subjectId !== actor.subject || grant.tenantId !== actor.tenantId) return undefined;
    const organization = await this.load(actor.tenantId, grant.organizationId).catch(() => undefined);
    const member = organization ? memberOf(organization, actor.subject) : undefined;
    if (!organization || !member) return undefined;
    if (permission === "write" && (grant.permission !== "write" || !isWriter(member))) {
      throw new Error("SHIPMENT_ACCESS_DENIED");
    }
    const snapshot = await this.store.get<ShipmentTrackingSnapshot>(
      actor.tenantId, grant.shipmentOwnerId, "shipment-tracking", shipmentId
    );
    if (!snapshot || snapshot.shipmentId !== shipmentId || snapshot.organizationId !== grant.organizationId) {
      return undefined;
    }
    return { ownerId: grant.shipmentOwnerId, snapshot };
  }
}
