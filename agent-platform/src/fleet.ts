import { createHash, randomUUID } from "node:crypto";
import type { AgentStore } from "./store.ts";
import {
  OrganizationAccessService,
  type OrganizationMember,
  type OrganizationRecord
} from "./organizations.ts";
import type { AgentAuditEvent, Principal } from "./types.ts";
import type { ShipmentTrackingEvent, ShipmentTrackingSnapshot } from "./logistics.ts";

const ORGANIZATION_OWNER = "__toman_org_registry__";
const FLEET_VEHICLE_TYPES = [
  "motorcycle", "car", "pickup", "van", "truck", "refrigerated_truck", "trailer"
] as const;
const FLEET_CAPABILITIES = ["refrigerated", "hazmat", "fragile", "oversized"] as const;
const FLEET_CURRENCIES = ["IRR", "TOMAN", "USDT", "DAI"] as const;

export type FleetVehicleType = typeof FLEET_VEHICLE_TYPES[number];
export type FleetCapability = typeof FLEET_CAPABILITIES[number];
export type FleetCurrency = typeof FLEET_CURRENCIES[number];
export type FleetVerificationStatus = "pending" | "verified" | "rejected" | "suspended";

export interface FleetDriverProfile {
  subjectId: string;
  licenceExpiresAt: string;
  licenceEvidenceDigest: string;
  status: FleetVerificationStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  reviewedBy?: string;
  reviewedAt?: string;
  reviewEvidenceDigest?: string;
}

export interface FleetVehicleProfile {
  vehicleId: string;
  registrationReference: string;
  vehicleType: FleetVehicleType;
  maxPayloadKg: number;
  capabilities: FleetCapability[];
  registrationExpiresAt: string;
  insuranceExpiresAt: string;
  registrationEvidenceDigest: string;
  insuranceEvidenceDigest: string;
  status: FleetVerificationStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  reviewedBy?: string;
  reviewedAt?: string;
  reviewEvidenceDigest?: string;
}

export interface TomanOperationalTripRecord {
  id: string;
  documentType: "toman_operational_trip_record";
  label: "TOMAN operational trip record";
  legalNotice: "NOT_AN_OFFICIAL_TRANSPORT_WAYBILL";
  status: "dispatch_offered" | "assigned" | "completed" | "returned" | "cancelled";
  organizationId: string;
  shipmentId: string;
  driverSubjectId: string;
  vehicleId: string;
  pickupAt: string;
  deliveryDueAt: string;
  cargoWeightKg: number;
  freightAmountMinor: number;
  currencyCode: FleetCurrency;
  termsDigest: string;
  createdAt: string;
  updatedAt: string;
}

export interface CarrierWaybillReference {
  issuerName: string;
  documentSerial: string;
  issuedAt: string;
  documentDigest: string;
  verificationStatus: "unverified";
  recordedBy: string;
  recordedAt: string;
}

export interface FleetAssignmentRecord {
  id: string;
  revision: number;
  shipmentId: string;
  shipmentOwnerId: string;
  driverSubjectId: string;
  vehicleId: string;
  status: "offered" | "active" | "declined" | "completed" | "returned" | "cancelled";
  pickupAt: string;
  deliveryDueAt: string;
  offerExpiresAt: string;
  cargoWeightKg: number;
  requiredCapabilities: FleetCapability[];
  freightAmountMinor: number;
  currencyCode: FleetCurrency;
  termsDigest: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  acceptedAt?: string;
  waybillReferences: CarrierWaybillReference[];
  trip: TomanOperationalTripRecord;
}

export interface OrganizationFleetState {
  drivers: Record<string, FleetDriverProfile>;
  vehicles: Record<string, FleetVehicleProfile>;
  assignments: Record<string, FleetAssignmentRecord>;
}

export interface CreateFleetAssignmentInput {
  shipmentId: string;
  driverSubjectId: string;
  vehicleId: string;
  pickupAt: string;
  deliveryDueAt: string;
  cargoWeightKg: number;
  requiredCapabilities: readonly FleetCapability[];
  freightAmountMinor: number;
  currencyCode: FleetCurrency;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function validDigest(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

function validInstant(value: string, field: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || !/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    throw new Error("INVALID_FLEET_FIELD:" + field);
  }
  return parsed;
}

function assertFutureExpiry(value: string, field: string, comparedTo = Date.now()): void {
  if (validInstant(value, field) <= comparedTo) throw new Error("FLEET_CREDENTIAL_EXPIRED:" + field);
}

function assertText(value: string, field: string, max = 160): void {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max ||
      /[\u0000-\u001f\u007f]/.test(value)) throw new Error("INVALID_FLEET_FIELD:" + field);
}

function fleetState(record: OrganizationRecord): OrganizationFleetState {
  return record.fleet ?? { drivers: {}, vehicles: {}, assignments: {} };
}

function activeMember(record: OrganizationRecord, subjectId: string): OrganizationMember {
  const member = Object.hasOwn(record.members, subjectId) ? record.members[subjectId] : undefined;
  if (!member || member.status !== "active") throw new Error("ORGANIZATION_MEMBERSHIP_REQUIRED");
  return member;
}

function requireRole(member: OrganizationMember, roles: readonly string[], code = "ORGANIZATION_ROLE_FORBIDDEN"): void {
  if (!roles.some((role) => member.roles.includes(role as OrganizationMember["roles"][number]))) {
    throw new Error(code);
  }
}

function fleetAudit(
  actor: Principal, eventType: string, organizationId: string, payload: unknown, at: string
): AgentAuditEvent {
  return {
    id: randomUUID(), tenantId: actor.tenantId, actorId: actor.subject,
    agentId: "fleet-logistics", eventType, targetId: organizationId,
    inputDigest: sha256(payload), outcome: "success", createdAt: at
  };
}

function normalizeCapabilities(values: readonly string[]): FleetCapability[] {
  if (!Array.isArray(values) || values.length > FLEET_CAPABILITIES.length) {
    throw new Error("INVALID_FLEET_CAPABILITIES");
  }
  const normalized = [...new Set(values)];
  if (normalized.length !== values.length ||
      normalized.some((value) => !FLEET_CAPABILITIES.includes(value as FleetCapability))) {
    throw new Error("INVALID_FLEET_CAPABILITIES");
  }
  return normalized.sort() as FleetCapability[];
}

function activeReservation(assignments: Record<string, FleetAssignmentRecord>, shipmentId: string,
  driverSubjectId: string, vehicleId: string): boolean {
  const now = Date.now();
  return Object.values(assignments).some((assignment) =>
    assignment.shipmentId !== shipmentId &&
    (assignment.status === "active" ||
      (assignment.status === "offered" && Date.parse(assignment.offerExpiresAt) > now)) &&
    (assignment.driverSubjectId === driverSubjectId || assignment.vehicleId === vehicleId)
  );
}

export class FleetService {
  private readonly organizations: OrganizationAccessService;

  constructor(private readonly store: AgentStore) {
    this.organizations = new OrganizationAccessService(store);
  }

  private async load(actor: Principal, organizationId: string): Promise<OrganizationRecord> {
    return this.organizations.getForMember(actor, organizationId);
  }

  private async commit(
    actor: Principal,
    current: OrganizationRecord,
    next: OrganizationRecord,
    eventType: string,
    payload: unknown,
    at: string
  ): Promise<void> {
    const committed = await this.store.compareAndSwapWithAudit(
      actor.tenantId, ORGANIZATION_OWNER, "organization", current.id, current.revision, next,
      fleetAudit(actor, eventType, current.id, payload, at)
    );
    if (!committed) throw new Error("ORGANIZATION_REVISION_CONFLICT");
  }

  async registerDriver(
    actor: Principal,
    organizationId: string,
    input: { subjectId: string; licenceExpiresAt: string; licenceEvidenceDigest: string }
  ): Promise<FleetDriverProfile> {
    assertText(input.subjectId, "subjectId", 128);
    if (!validDigest(input.licenceEvidenceDigest)) throw new Error("INVALID_FLEET_EVIDENCE_DIGEST");
    assertFutureExpiry(input.licenceExpiresAt, "licenceExpiresAt");
    const current = await this.load(actor, organizationId);
    const target = activeMember(current, input.subjectId);
    if (!target.roles.includes("driver")) throw new Error("FLEET_DRIVER_ROLE_REQUIRED");
    if (actor.subject !== input.subjectId) {
      requireRole(activeMember(current, actor.subject), ["org_admin", "logistics_operator"]);
    }
    const fleet = fleetState(current);
    if (Object.hasOwn(fleet.drivers, input.subjectId)) throw new Error("FLEET_DRIVER_PROFILE_EXISTS");
    const now = new Date().toISOString();
    const profile: FleetDriverProfile = {
      subjectId: input.subjectId,
      licenceExpiresAt: new Date(validInstant(input.licenceExpiresAt, "licenceExpiresAt")).toISOString(),
      licenceEvidenceDigest: input.licenceEvidenceDigest,
      status: "pending",
      createdBy: actor.subject,
      createdAt: now,
      updatedAt: now
    };
    const next: OrganizationRecord = {
      ...current, revision: current.revision + 1, updatedAt: now,
      fleet: { ...fleet, drivers: { ...fleet.drivers, [input.subjectId]: profile } }
    };
    await this.commit(actor, current, next, "fleet.driver.profile.created", {
      subjectId: input.subjectId, licenceExpiresAt: profile.licenceExpiresAt,
      licenceEvidenceDigest: input.licenceEvidenceDigest
    }, now);
    return profile;
  }

  async reviewDriver(
    actor: Principal,
    organizationId: string,
    subjectId: string,
    status: Exclude<FleetVerificationStatus, "pending">,
    reviewEvidenceDigest: string
  ): Promise<FleetDriverProfile> {
    assertText(subjectId, "subjectId", 128);
    if (!validDigest(reviewEvidenceDigest)) throw new Error("INVALID_FLEET_EVIDENCE_DIGEST");
    const current = await this.load(actor, organizationId);
    requireRole(activeMember(current, actor.subject), ["org_admin", "inspector"]);
    activeMember(current, subjectId);
    const fleet = fleetState(current);
    const existing = fleet.drivers[subjectId];
    if (!existing) throw new Error("FLEET_DRIVER_PROFILE_NOT_FOUND");
    if (status === "verified") assertFutureExpiry(existing.licenceExpiresAt, "licenceExpiresAt");
    const now = new Date().toISOString();
    const profile: FleetDriverProfile = {
      ...existing, status, reviewedBy: actor.subject, reviewedAt: now,
      reviewEvidenceDigest, updatedAt: now
    };
    const next: OrganizationRecord = {
      ...current, revision: current.revision + 1, updatedAt: now,
      fleet: { ...fleet, drivers: { ...fleet.drivers, [subjectId]: profile } }
    };
    await this.commit(actor, current, next, "fleet.driver.profile.reviewed", {
      subjectId, status, reviewEvidenceDigest
    }, now);
    return profile;
  }

  async registerVehicle(
    actor: Principal,
    organizationId: string,
    input: {
      registrationReference: string;
      vehicleType: FleetVehicleType;
      maxPayloadKg: number;
      capabilities: readonly FleetCapability[];
      registrationExpiresAt: string;
      insuranceExpiresAt: string;
      registrationEvidenceDigest: string;
      insuranceEvidenceDigest: string;
    }
  ): Promise<FleetVehicleProfile> {
    assertText(input.registrationReference, "registrationReference");
    if (!FLEET_VEHICLE_TYPES.includes(input.vehicleType)) throw new Error("INVALID_FLEET_VEHICLE_TYPE");
    if (!Number.isSafeInteger(input.maxPayloadKg) || input.maxPayloadKg < 1 || input.maxPayloadKg > 100_000) {
      throw new Error("INVALID_FLEET_PAYLOAD_CAPACITY");
    }
    const capabilities = normalizeCapabilities(input.capabilities);
    if (!validDigest(input.registrationEvidenceDigest) || !validDigest(input.insuranceEvidenceDigest)) {
      throw new Error("INVALID_FLEET_EVIDENCE_DIGEST");
    }
    assertFutureExpiry(input.registrationExpiresAt, "registrationExpiresAt");
    assertFutureExpiry(input.insuranceExpiresAt, "insuranceExpiresAt");
    const current = await this.load(actor, organizationId);
    requireRole(activeMember(current, actor.subject), ["org_admin", "logistics_operator"]);
    const fleet = fleetState(current);
    const vehicleId = randomUUID();
    const now = new Date().toISOString();
    const vehicle: FleetVehicleProfile = {
      vehicleId,
      registrationReference: input.registrationReference.trim(),
      vehicleType: input.vehicleType,
      maxPayloadKg: input.maxPayloadKg,
      capabilities,
      registrationExpiresAt: new Date(validInstant(input.registrationExpiresAt, "registrationExpiresAt")).toISOString(),
      insuranceExpiresAt: new Date(validInstant(input.insuranceExpiresAt, "insuranceExpiresAt")).toISOString(),
      registrationEvidenceDigest: input.registrationEvidenceDigest,
      insuranceEvidenceDigest: input.insuranceEvidenceDigest,
      status: "pending",
      createdBy: actor.subject,
      createdAt: now,
      updatedAt: now
    };
    const next: OrganizationRecord = {
      ...current, revision: current.revision + 1, updatedAt: now,
      fleet: { ...fleet, vehicles: { ...fleet.vehicles, [vehicleId]: vehicle } }
    };
    await this.commit(actor, current, next, "fleet.vehicle.profile.created", {
      vehicleId, vehicleType: vehicle.vehicleType, maxPayloadKg: vehicle.maxPayloadKg,
      capabilities, registrationExpiresAt: vehicle.registrationExpiresAt,
      insuranceExpiresAt: vehicle.insuranceExpiresAt,
      registrationEvidenceDigest: vehicle.registrationEvidenceDigest,
      insuranceEvidenceDigest: vehicle.insuranceEvidenceDigest
    }, now);
    return vehicle;
  }

  async reviewVehicle(
    actor: Principal,
    organizationId: string,
    vehicleId: string,
    status: Exclude<FleetVerificationStatus, "pending">,
    reviewEvidenceDigest: string
  ): Promise<FleetVehicleProfile> {
    assertText(vehicleId, "vehicleId", 128);
    if (!validDigest(reviewEvidenceDigest)) throw new Error("INVALID_FLEET_EVIDENCE_DIGEST");
    const current = await this.load(actor, organizationId);
    requireRole(activeMember(current, actor.subject), ["org_admin", "inspector"]);
    const fleet = fleetState(current);
    const existing = fleet.vehicles[vehicleId];
    if (!existing) throw new Error("FLEET_VEHICLE_PROFILE_NOT_FOUND");
    if (status === "verified") {
      assertFutureExpiry(existing.registrationExpiresAt, "registrationExpiresAt");
      assertFutureExpiry(existing.insuranceExpiresAt, "insuranceExpiresAt");
    }
    const now = new Date().toISOString();
    const vehicle: FleetVehicleProfile = {
      ...existing, status, reviewedBy: actor.subject, reviewedAt: now,
      reviewEvidenceDigest, updatedAt: now
    };
    const next: OrganizationRecord = {
      ...current, revision: current.revision + 1, updatedAt: now,
      fleet: { ...fleet, vehicles: { ...fleet.vehicles, [vehicleId]: vehicle } }
    };
    await this.commit(actor, current, next, "fleet.vehicle.profile.reviewed", {
      vehicleId, status, reviewEvidenceDigest
    }, now);
    return vehicle;
  }

  async createAssignment(
    actor: Principal,
    organizationId: string,
    input: CreateFleetAssignmentInput
  ): Promise<FleetAssignmentRecord> {
    assertText(input.shipmentId, "shipmentId", 160);
    assertText(input.driverSubjectId, "driverSubjectId", 128);
    assertText(input.vehicleId, "vehicleId", 128);
    const pickupAtMs = validInstant(input.pickupAt, "pickupAt");
    const deliveryDueAtMs = validInstant(input.deliveryDueAt, "deliveryDueAt");
    if (pickupAtMs <= Date.now() || deliveryDueAtMs <= pickupAtMs) {
      throw new Error("INVALID_FLEET_SCHEDULE");
    }
    if (!Number.isSafeInteger(input.cargoWeightKg) || input.cargoWeightKg < 0 ||
        input.cargoWeightKg > 100_000) throw new Error("INVALID_FLEET_CARGO_WEIGHT");
    if (!Number.isSafeInteger(input.freightAmountMinor) || input.freightAmountMinor < 0 ||
        input.freightAmountMinor > Number.MAX_SAFE_INTEGER) throw new Error("INVALID_FREIGHT_AMOUNT");
    if (!FLEET_CURRENCIES.includes(input.currencyCode)) throw new Error("INVALID_FREIGHT_CURRENCY");
    const requiredCapabilities = normalizeCapabilities(input.requiredCapabilities);
    let current = await this.load(actor, organizationId);
    requireRole(activeMember(current, actor.subject), ["org_admin", "logistics_operator"]);
    let fleet = fleetState(current);
    const previousOffer = fleet.assignments[input.shipmentId];
    if (previousOffer?.status === "offered" &&
        Date.parse(previousOffer.offerExpiresAt) <= Date.now()) {
      const expiredAt = new Date().toISOString();
      const expired: FleetAssignmentRecord = {
        ...previousOffer, status: "cancelled", revision: previousOffer.revision + 1,
        updatedAt: expiredAt, trip: { ...previousOffer.trip, status: "cancelled", updatedAt: expiredAt }
      };
      const expiredOrganization: OrganizationRecord = {
        ...current, revision: current.revision + 1, updatedAt: expiredAt,
        fleet: { ...fleet, assignments: { ...fleet.assignments, [input.shipmentId]: expired } }
      };
      await this.commit(actor, current, expiredOrganization, "fleet.assignment.offer_expired", {
        shipmentId: input.shipmentId, assignmentId: previousOffer.id,
        offerExpiresAt: previousOffer.offerExpiresAt
      }, expiredAt);
      current = expiredOrganization;
      fleet = fleetState(current);
    }
    const resolved = await this.organizations.resolveShipment(actor, input.shipmentId, "write");
    if (!resolved || resolved.snapshot.organizationId !== organizationId) {
      throw new Error("SHIPMENT_NOT_FOUND");
    }
    if (resolved.snapshot.status !== "booked") throw new Error("SHIPMENT_NOT_READY_FOR_ASSIGNMENT");

    const driverMember = activeMember(current, input.driverSubjectId);
    if (!driverMember.roles.includes("driver")) throw new Error("FLEET_DRIVER_ROLE_REQUIRED");
    const driver = fleet.drivers[input.driverSubjectId];
    if (!driver || driver.status !== "verified") throw new Error("FLEET_DRIVER_NOT_VERIFIED");
    assertFutureExpiry(driver.licenceExpiresAt, "licenceExpiresAt", deliveryDueAtMs);

    const vehicle = fleet.vehicles[input.vehicleId];
    if (!vehicle || vehicle.status !== "verified") throw new Error("FLEET_VEHICLE_NOT_VERIFIED");
    assertFutureExpiry(vehicle.registrationExpiresAt, "registrationExpiresAt", deliveryDueAtMs);
    assertFutureExpiry(vehicle.insuranceExpiresAt, "insuranceExpiresAt", deliveryDueAtMs);
    if (vehicle.maxPayloadKg < input.cargoWeightKg) throw new Error("FLEET_VEHICLE_CAPACITY_EXCEEDED");
    if (requiredCapabilities.some((capability) => !vehicle.capabilities.includes(capability))) {
      throw new Error("FLEET_VEHICLE_CAPABILITY_MISMATCH");
    }
    const existing = fleet.assignments[input.shipmentId];
    if (existing?.status === "offered" || existing?.status === "active") {
      throw new Error("FLEET_ASSIGNMENT_ALREADY_ACTIVE");
    }
    if (activeReservation(fleet.assignments, input.shipmentId, input.driverSubjectId, input.vehicleId)) {
      throw new Error("FLEET_RESOURCE_ALREADY_RESERVED");
    }

    const now = new Date().toISOString();
    const assignmentId = randomUUID();
    const termsDigest = sha256({
      organizationId, shipmentId: input.shipmentId, shipmentOwnerId: resolved.ownerId,
      driverSubjectId: input.driverSubjectId, vehicleId: input.vehicleId,
      pickupAt: new Date(pickupAtMs).toISOString(),
      deliveryDueAt: new Date(deliveryDueAtMs).toISOString(),
      cargoWeightKg: input.cargoWeightKg, requiredCapabilities,
      freightAmountMinor: input.freightAmountMinor, currencyCode: input.currencyCode
    });
    const trip: TomanOperationalTripRecord = {
      id: randomUUID(),
      documentType: "toman_operational_trip_record",
      label: "TOMAN operational trip record",
      legalNotice: "NOT_AN_OFFICIAL_TRANSPORT_WAYBILL",
      status: "dispatch_offered",
      organizationId,
      shipmentId: input.shipmentId,
      driverSubjectId: input.driverSubjectId,
      vehicleId: input.vehicleId,
      pickupAt: new Date(pickupAtMs).toISOString(),
      deliveryDueAt: new Date(deliveryDueAtMs).toISOString(),
      cargoWeightKg: input.cargoWeightKg,
      freightAmountMinor: input.freightAmountMinor,
      currencyCode: input.currencyCode,
      termsDigest,
      createdAt: now,
      updatedAt: now
    };
    const assignment: FleetAssignmentRecord = {
      id: assignmentId,
      revision: (existing?.revision ?? 0) + 1,
      shipmentId: input.shipmentId,
      shipmentOwnerId: resolved.ownerId,
      driverSubjectId: input.driverSubjectId,
      vehicleId: input.vehicleId,
      status: "offered",
      pickupAt: trip.pickupAt,
      deliveryDueAt: trip.deliveryDueAt,
      offerExpiresAt: new Date(Math.min(pickupAtMs, Date.now() + 24 * 60 * 60 * 1000)).toISOString(),
      cargoWeightKg: input.cargoWeightKg,
      requiredCapabilities,
      freightAmountMinor: input.freightAmountMinor,
      currencyCode: input.currencyCode,
      termsDigest,
      createdBy: actor.subject,
      createdAt: now,
      updatedAt: now,
      waybillReferences: [],
      trip
    };
    const next: OrganizationRecord = {
      ...current, revision: current.revision + 1, updatedAt: now,
      fleet: { ...fleet, assignments: { ...fleet.assignments, [input.shipmentId]: assignment } }
    };
    await this.commit(actor, current, next, "fleet.assignment.offered", {
      shipmentId: input.shipmentId, assignmentId, driverSubjectId: input.driverSubjectId,
      vehicleId: input.vehicleId, termsDigest
    }, now);
    return assignment;
  }

  async respondToAssignment(
    actor: Principal,
    organizationId: string,
    shipmentId: string,
    accept: boolean
  ): Promise<FleetAssignmentRecord> {
    assertText(shipmentId, "shipmentId", 160);
    const current = await this.load(actor, organizationId);
    const member = activeMember(current, actor.subject);
    requireRole(member, ["driver"], "FLEET_DRIVER_ROLE_REQUIRED");
    const fleet = fleetState(current);
    const existing = fleet.assignments[shipmentId];
    if (!existing || existing.status !== "offered" || existing.driverSubjectId !== actor.subject) {
      throw new Error("FLEET_ASSIGNMENT_NOT_FOUND");
    }
    const driver = fleet.drivers[actor.subject];
    const vehicle = fleet.vehicles[existing.vehicleId];
    if (Date.parse(existing.offerExpiresAt) <= Date.now()) {
      const now = new Date().toISOString();
      const expired: FleetAssignmentRecord = {
        ...existing, status: "cancelled", revision: existing.revision + 1, updatedAt: now,
        trip: { ...existing.trip, status: "cancelled", updatedAt: now }
      };
      const next: OrganizationRecord = {
        ...current, revision: current.revision + 1, updatedAt: now,
        fleet: { ...fleet, assignments: { ...fleet.assignments, [shipmentId]: expired } }
      };
      await this.commit(actor, current, next, "fleet.assignment.offer_expired", {
        shipmentId, assignmentId: existing.id, offerExpiresAt: existing.offerExpiresAt
      }, now);
      return expired;
    }
    if (!driver || driver.status !== "verified" || !vehicle || vehicle.status !== "verified") {
      throw new Error("FLEET_CREDENTIALS_NOT_VALID");
    }
    assertFutureExpiry(driver.licenceExpiresAt, "licenceExpiresAt", Date.parse(existing.deliveryDueAt));
    assertFutureExpiry(vehicle.registrationExpiresAt, "registrationExpiresAt", Date.parse(existing.deliveryDueAt));
    assertFutureExpiry(vehicle.insuranceExpiresAt, "insuranceExpiresAt", Date.parse(existing.deliveryDueAt));
    const now = new Date().toISOString();
    const accepted = accept;
    const updated: FleetAssignmentRecord = {
      ...existing,
      status: accepted ? "active" : "declined",
      updatedAt: now,
      ...(accepted ? { acceptedAt: now } : {}),
      trip: {
        ...existing.trip, status: accepted ? "assigned" : "cancelled", updatedAt: now
      }
    };
    const next: OrganizationRecord = {
      ...current, revision: current.revision + 1, updatedAt: now,
      fleet: { ...fleet, assignments: { ...fleet.assignments, [shipmentId]: updated } }
    };
    if (!accepted) {
      await this.commit(actor, current, next, "fleet.assignment.declined", {
        shipmentId, assignmentId: existing.id
      }, now);
      return updated;
    }
    const event: ShipmentTrackingEvent = {
      id: randomUUID(), shipmentId, source: "system", sourceId: "toman-fleet-dispatch",
      sourceEventId: "fleet-assignment:" + existing.id,
      eventType: "shipment.assigned", status: "assigned",
      occurredAt: now, receivedAt: now, payloadDigest: sha256({
        assignmentId: existing.id, termsDigest: existing.termsDigest
      }), verified: true
    };
    const audits: AgentAuditEvent[] = [
      fleetAudit(actor, "fleet.assignment.accepted", current.id, {
        shipmentId, assignmentId: existing.id, termsDigest: existing.termsDigest
      }, now),
      {
        id: randomUUID(), tenantId: actor.tenantId, actorId: actor.subject,
        agentId: "fleet-logistics", eventType: "shipment.assigned", targetId: shipmentId,
        inputDigest: event.payloadDigest, outcome: "success", createdAt: now
      }
    ];
    const committed = await this.store.commitFleetAssignmentAcceptance({
      tenantId: actor.tenantId,
      organizationId: current.id,
      actorId: actor.subject,
      expectedOrganizationRevision: current.revision,
      nextOrganization: next,
      shipmentOwnerId: existing.shipmentOwnerId,
      shipmentId,
      event,
      audits,
      assignmentIndex: {
        id: createHash("sha256").update([actor.tenantId, actor.subject, shipmentId].join("\u0000"), "utf8").digest("hex"),
        tenantId: actor.tenantId,
        ownerId: "__toman_fleet_registry__",
        organizationId: current.id,
        shipmentId,
        shipmentOwnerId: existing.shipmentOwnerId,
        driverSubjectId: actor.subject,
        assignmentId: existing.id
      }
    });
    if (!committed) throw new Error("FLEET_ASSIGNMENT_REVISION_CONFLICT");
    return updated;
  }

  async cancelAssignment(
    actor: Principal,
    organizationId: string,
    shipmentId: string
  ): Promise<FleetAssignmentRecord> {
    const current = await this.load(actor, organizationId);
    requireRole(activeMember(current, actor.subject), ["org_admin", "logistics_operator"]);
    const fleet = fleetState(current);
    const existing = fleet.assignments[shipmentId];
    if (!existing || existing.status !== "offered") throw new Error("FLEET_ASSIGNMENT_NOT_OFFERED");
    const now = new Date().toISOString();
    const cancelled: FleetAssignmentRecord = {
      ...existing, status: "cancelled", revision: existing.revision + 1, updatedAt: now,
      trip: { ...existing.trip, status: "cancelled", updatedAt: now }
    };
    const next: OrganizationRecord = {
      ...current, revision: current.revision + 1, updatedAt: now,
      fleet: { ...fleet, assignments: { ...fleet.assignments, [shipmentId]: cancelled } }
    };
    await this.commit(actor, current, next, "fleet.assignment.cancelled", {
      shipmentId, assignmentId: existing.id
    }, now);
    return cancelled;
  }

  async recordCarrierWaybillReference(
    actor: Principal,
    organizationId: string,
    shipmentId: string,
    input: { issuerName: string; documentSerial: string; issuedAt: string; documentDigest: string }
  ): Promise<CarrierWaybillReference> {
    assertText(input.issuerName, "issuerName", 160);
    assertText(input.documentSerial, "documentSerial", 160);
    const issuedAt = new Date(validInstant(input.issuedAt, "issuedAt")).toISOString();
    if (!validDigest(input.documentDigest)) throw new Error("INVALID_FLEET_EVIDENCE_DIGEST");
    const current = await this.load(actor, organizationId);
    requireRole(activeMember(current, actor.subject), ["org_admin", "logistics_operator"]);
    const fleet = fleetState(current);
    const existing = fleet.assignments[shipmentId];
    if (!existing || existing.status !== "active") throw new Error("FLEET_ASSIGNMENT_NOT_ACTIVE");
    if (existing.waybillReferences.some((reference) =>
      reference.issuerName === input.issuerName && reference.documentSerial === input.documentSerial
    )) throw new Error("FLEET_WAYBILL_REFERENCE_DUPLICATE");
    const now = new Date().toISOString();
    const reference: CarrierWaybillReference = {
      issuerName: input.issuerName.trim(),
      documentSerial: input.documentSerial.trim(),
      issuedAt,
      documentDigest: input.documentDigest,
      verificationStatus: "unverified",
      recordedBy: actor.subject,
      recordedAt: now
    };
    const updated: FleetAssignmentRecord = {
      ...existing, revision: existing.revision + 1, updatedAt: now,
      waybillReferences: [...existing.waybillReferences, reference]
    };
    const next: OrganizationRecord = {
      ...current, revision: current.revision + 1, updatedAt: now,
      fleet: { ...fleet, assignments: { ...fleet.assignments, [shipmentId]: updated } }
    };
    await this.commit(actor, current, next, "fleet.waybill_reference.recorded", {
      shipmentId, issuerName: reference.issuerName, documentSerial: reference.documentSerial,
      documentDigest: reference.documentDigest, verificationStatus: "unverified"
    }, now);
    return reference;
  }

  async completeAssignment(
    actor: Principal,
    organizationId: string,
    shipmentId: string
  ): Promise<FleetAssignmentRecord> {
    const current = await this.load(actor, organizationId);
    const fleet = fleetState(current);
    const existing = fleet.assignments[shipmentId];
    const member = activeMember(current, actor.subject);
    const dispatcher = member.roles.includes("org_admin") || member.roles.includes("logistics_operator");
    const assignedDriver = member.roles.includes("driver") &&
      existing?.status === "active" && existing.driverSubjectId === actor.subject;
    if (!dispatcher && !assignedDriver) throw new Error("ORGANIZATION_ROLE_FORBIDDEN");
    const resolved = await this.organizations.resolveShipment(actor, shipmentId, "read");
    if (!resolved || resolved.snapshot.organizationId !== organizationId) throw new Error("SHIPMENT_NOT_FOUND");
    if (!["delivered", "returned", "cancelled"].includes(resolved.snapshot.status)) {
      throw new Error("FLEET_ASSIGNMENT_TERMINAL_SHIPMENT_REQUIRED");
    }
    if (!existing || existing.status !== "active") throw new Error("FLEET_ASSIGNMENT_NOT_ACTIVE");
    const now = new Date().toISOString();
    const status = resolved.snapshot.status === "delivered" ? "completed"
      : resolved.snapshot.status === "returned" ? "returned" : "cancelled";
    const updated: FleetAssignmentRecord = {
      ...existing, status, revision: existing.revision + 1, updatedAt: now,
      trip: { ...existing.trip, status, updatedAt: now }
    };
    const next: OrganizationRecord = {
      ...current, revision: current.revision + 1, updatedAt: now,
      fleet: { ...fleet, assignments: { ...fleet.assignments, [shipmentId]: updated } }
    };
    await this.commit(actor, current, next, "fleet.assignment.closed", {
      shipmentId, assignmentId: existing.id, status
    }, now);
    return updated;
  }

  async getFleet(actor: Principal, organizationId: string): Promise<OrganizationFleetState> {
    const current = await this.load(actor, organizationId);
    const member = activeMember(current, actor.subject);
    if (!member.roles.some((role) =>
      role === "org_admin" || role === "logistics_operator" || role === "inspector"
    )) {
      throw new Error("FLEET_READ_FORBIDDEN");
    }
    return structuredClone(fleetState(current));
  }

  async getFleetView(actor: Principal, organizationId: string): Promise<OrganizationFleetState> {
    const current = await this.load(actor, organizationId);
    const member = activeMember(current, actor.subject);
    const fleet = fleetState(current);
    if (member.roles.some((role) =>
      ["org_admin", "logistics_operator", "inspector"].includes(role)
    )) return structuredClone(fleet);
    if (!member.roles.includes("driver")) {
      return { drivers: {}, vehicles: {}, assignments: {} };
    }
    const assignments = Object.fromEntries(
      Object.entries(fleet.assignments).filter(([, assignment]) =>
        assignment.driverSubjectId === actor.subject
      )
    );
    const vehicleIds = new Set(Object.values(assignments).map((assignment) => assignment.vehicleId));
    return {
      drivers: Object.hasOwn(fleet.drivers, actor.subject)
        ? { [actor.subject]: structuredClone(fleet.drivers[actor.subject]!) } : {},
      vehicles: Object.fromEntries(Object.entries(fleet.vehicles)
        .filter(([vehicleId]) => vehicleIds.has(vehicleId))),
      assignments: structuredClone(assignments)
    };
  }

  async getAssignment(
    actor: Principal,
    organizationId: string,
    shipmentId: string
  ): Promise<FleetAssignmentRecord | undefined> {
    const current = await this.load(actor, organizationId);
    return fleetState(current).assignments[shipmentId];
  }
}

export const FLEET_ENUMS = {
  vehicleTypes: FLEET_VEHICLE_TYPES,
  capabilities: FLEET_CAPABILITIES,
  currencies: FLEET_CURRENCIES
} as const;
