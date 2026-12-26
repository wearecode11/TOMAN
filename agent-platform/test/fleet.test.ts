import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { MemoryAgentStore } from "../src/store.ts";
import { OrganizationAccessService } from "../src/organizations.ts";
import { FleetService } from "../src/fleet.ts";
import type { Principal } from "../src/types.ts";
import type { ShipmentTrackingEvent, ShipmentTrackingSnapshot } from "../src/logistics.ts";

const digest = "ab".repeat(32);
function principal(tenantId: string, subject: string): Principal {
  return {
    tenantId, subject, scopes: [
      "organizations:create", "organizations:read", "organizations:members:write",
      "organizations:shipments:share", "fleet:read", "fleet:write", "fleet:driver:write",
      "logistics:read", "logistics:write", "logistics:driver:write"
    ], roles: []
  };
}
function future(hours: number): string {
  return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
}
async function createBookedShipment(
  store: MemoryAgentStore, owner: Principal, organizationId: string, shipmentId: string
): Promise<void> {
  const snapshot: ShipmentTrackingSnapshot = {
    shipmentId, status: "quoted", events: [], organizationId
  };
  const createdAt = new Date().toISOString();
  assert.equal(await store.createShipmentTracking(owner.tenantId, owner.subject, snapshot, {
    id: randomUUID(), tenantId: owner.tenantId, actorId: owner.subject,
    agentId: "fleet-test", eventType: "shipment.created", targetId: shipmentId,
    outcome: "success", createdAt
  }), true);
  const event: ShipmentTrackingEvent = {
    id: randomUUID(), shipmentId, source: "operator", sourceId: owner.subject,
    sourceEventId: "book-" + shipmentId, eventType: "shipment.booked", status: "booked",
    occurredAt: createdAt, receivedAt: createdAt, payloadDigest: digest, verified: true
  };
  await store.appendShipmentTrackingEvent(owner.tenantId, owner.subject, shipmentId, event, {
    id: randomUUID(), tenantId: owner.tenantId, actorId: owner.subject,
    agentId: "fleet-test", eventType: "shipment.booked", targetId: shipmentId,
    inputDigest: digest, outcome: "success", createdAt
  });
}

test("fleet dispatch verifies credentials, prevents double-booking and scopes driver tracking to accepted trips", async () => {
  const store = new MemoryAgentStore();
  const organizations = new OrganizationAccessService(store);
  const fleet = new FleetService(store);
  const admin = principal("fleet-tenant", "org-admin");
  const driver = principal("fleet-tenant", "driver-001");
  const unrelatedDriver = principal("other-tenant", "driver-001");

  const organization = await organizations.create(admin, "TOMAN Fleet");
  await organizations.addMember(admin, organization.id, driver.subject, ["driver"]);
  const observer = principal("fleet-tenant", "fleet-observer");
  await organizations.addMember(admin, organization.id, observer.subject, ["observer"]);
  const inspector = principal("fleet-tenant", "fleet-inspector");
  await organizations.addMember(admin, organization.id, inspector.subject, ["inspector"]);
  assert.deepEqual(await fleet.getFleet(admin, organization.id), {
    drivers: {}, vehicles: {}, assignments: {}
  });
  assert.deepEqual(await fleet.getFleet(inspector, organization.id), {
    drivers: {}, vehicles: {}, assignments: {}
  });
  await assert.rejects(
    () => fleet.getFleet(observer, organization.id),
    /FLEET_READ_FORBIDDEN/
  );
  await assert.rejects(
    () => fleet.getFleet(driver, organization.id),
    /FLEET_READ_FORBIDDEN/
  );

  const driverProfile = await fleet.registerDriver(driver, organization.id, {
    subjectId: driver.subject,
    licenceExpiresAt: future(24 * 60),
    licenceEvidenceDigest: digest
  });
  assert.equal(driverProfile.status, "pending");
  const verifiedDriver = await fleet.reviewDriver(
    admin, organization.id, driver.subject, "verified", digest
  );
  assert.equal(verifiedDriver.status, "verified");

  const vehicleProfile = await fleet.registerVehicle(admin, organization.id, {
    registrationReference: "fleet-reg-ref-001",
    vehicleType: "truck",
    maxPayloadKg: 8000,
    capabilities: ["refrigerated", "fragile"],
    registrationExpiresAt: future(24 * 60),
    insuranceExpiresAt: future(24 * 60),
    registrationEvidenceDigest: digest,
    insuranceEvidenceDigest: digest
  });
  assert.equal(vehicleProfile.status, "pending");
  const verifiedVehicle = await fleet.reviewVehicle(
    admin, organization.id, vehicleProfile.vehicleId, "verified", digest
  );
  assert.equal(verifiedVehicle.status, "verified");

  const shipmentId = "shipment-fleet-accept-001";
  await createBookedShipment(store, admin, organization.id, shipmentId);
  const assignment = await fleet.createAssignment(admin, organization.id, {
    shipmentId,
    driverSubjectId: driver.subject,
    vehicleId: vehicleProfile.vehicleId,
    pickupAt: future(2),
    deliveryDueAt: future(6),
    cargoWeightKg: 2400,
    requiredCapabilities: ["refrigerated"],
    freightAmountMinor: 12500000,
    currencyCode: "IRR"
  });
  assert.equal(assignment.status, "offered");
  assert.deepEqual((await fleet.getMyAssignments(driver, organization.id)).map((item) => item.id), [assignment.id]);
  await assert.rejects(() => fleet.getMyAssignments(observer, organization.id), /FLEET_DRIVER_ROLE_REQUIRED/);
  assert.equal(assignment.trip.documentType, "toman_operational_trip_record");
  assert.equal(assignment.trip.legalNotice, "NOT_AN_OFFICIAL_TRANSPORT_WAYBILL");
  assert.equal(assignment.trip.status, "dispatch_offered");
  assert.equal(await organizations.resolveShipment(driver, shipmentId, "read"), undefined,
    "a dispatch offer must not grant the driver shipment access");

  const reservedShipmentId = "shipment-fleet-reserve-002";
  await createBookedShipment(store, admin, organization.id, reservedShipmentId);
  await assert.rejects(() => fleet.createAssignment(admin, organization.id, {
    shipmentId: reservedShipmentId,
    driverSubjectId: driver.subject,
    vehicleId: vehicleProfile.vehicleId,
    pickupAt: future(3),
    deliveryDueAt: future(7),
    cargoWeightKg: 1200,
    requiredCapabilities: [],
    freightAmountMinor: 100,
    currencyCode: "IRR"
  }), /FLEET_RESOURCE_ALREADY_RESERVED/);

  const accepted = await fleet.respondToAssignment(driver, organization.id, shipmentId, true);
  assert.equal(accepted.status, "active");
  assert.equal(accepted.trip.status, "assigned");
  const assignedShipment = await store.get<ShipmentTrackingSnapshot>(
    admin.tenantId, admin.subject, "shipment-tracking", shipmentId
  );
  assert.equal(assignedShipment?.status, "assigned");
  assert.equal((await organizations.resolveShipment(driver, shipmentId, "read"))?.ownerId, admin.subject);
  assert.equal((await organizations.resolveShipment(driver, shipmentId, "write"))?.ownerId, admin.subject);
  assert.equal(await organizations.resolveShipment(unrelatedDriver, shipmentId, "read"), undefined);

  const eventAt = new Date().toISOString();
  const pickup: ShipmentTrackingEvent = {
    id: randomUUID(), shipmentId, source: "driver", sourceId: driver.subject,
    sourceEventId: "driver-pickup-001", eventType: "shipment.pickup_confirmed",
    status: "pickup_confirmed", occurredAt: eventAt, receivedAt: eventAt,
    payloadDigest: digest, verified: false
  };
  const pickupResult = await store.appendShipmentTrackingEvent(admin.tenantId, admin.subject, shipmentId, pickup, {
    id: randomUUID(), tenantId: admin.tenantId, actorId: driver.subject,
    agentId: "fleet-driver", eventType: "shipment.driver_tracking_event",
    targetId: shipmentId, inputDigest: digest, outcome: "success", createdAt: eventAt
  });
  assert.equal(pickupResult.snapshot.status, "pickup_confirmed");

  const spoofed: ShipmentTrackingEvent = {
    ...pickup, id: randomUUID(), source: "operator", sourceEventId: "driver-spoof-001",
    eventType: "shipment.in_transit", status: "in_transit"
  };
  await assert.rejects(
    () => store.appendShipmentTrackingEvent(admin.tenantId, admin.subject, shipmentId, spoofed, {
      id: randomUUID(), tenantId: admin.tenantId, actorId: driver.subject,
      agentId: "fleet-driver", eventType: "shipment.driver_tracking_event",
      targetId: shipmentId, inputDigest: digest, outcome: "success", createdAt: eventAt
    }),
    /SHIPMENT_ACCESS_DENIED/
  );

  const inTransitAt = new Date().toISOString();
  await store.appendShipmentTrackingEvent(admin.tenantId, admin.subject, shipmentId, {
    ...pickup, id: randomUUID(), sourceEventId: "driver-transit-001",
    eventType: "shipment.in_transit", status: "in_transit", occurredAt: inTransitAt,
    receivedAt: inTransitAt
  }, {
    id: randomUUID(), tenantId: admin.tenantId, actorId: driver.subject,
    agentId: "fleet-driver", eventType: "shipment.driver_tracking_event",
    targetId: shipmentId, inputDigest: digest, outcome: "success", createdAt: inTransitAt
  });

  const waybill = await fleet.recordCarrierWaybillReference(admin, organization.id, shipmentId, {
    issuerName: "Carrier stated by operator",
    documentSerial: "WB-UNVERIFIED-001",
    issuedAt: new Date().toISOString(),
    documentDigest: digest
  });
  assert.equal(waybill.verificationStatus, "unverified");

  const deliveredAt = new Date().toISOString();
  await store.appendShipmentTrackingEvent(admin.tenantId, admin.subject, shipmentId, {
    ...pickup, id: randomUUID(), sourceEventId: "driver-delivered-001",
    eventType: "shipment.delivered", status: "delivered", occurredAt: deliveredAt,
    receivedAt: deliveredAt
  }, {
    id: randomUUID(), tenantId: admin.tenantId, actorId: driver.subject,
    agentId: "fleet-driver", eventType: "shipment.driver_tracking_event",
    targetId: shipmentId, inputDigest: digest, outcome: "success", createdAt: deliveredAt
  });
  const closed = await fleet.completeAssignment(driver, organization.id, shipmentId);
  assert.equal(closed.status, "completed");
  assert.equal(closed.trip.status, "completed");
  assert.equal(await organizations.resolveShipment(driver, shipmentId, "read"), undefined,
    "closing a trip removes the driver's access even though the encrypted index remains");

  const released = await fleet.createAssignment(admin, organization.id, {
    shipmentId: reservedShipmentId,
    driverSubjectId: driver.subject,
    vehicleId: vehicleProfile.vehicleId,
    pickupAt: future(3),
    deliveryDueAt: future(7),
    cargoWeightKg: 1200,
    requiredCapabilities: [],
    freightAmountMinor: 100,
    currencyCode: "IRR"
  });
  assert.equal(released.status, "offered", "completed assignments release driver and vehicle reservations");

  const auditEvents = store.auditEvents().map((entry) => entry.eventType);
  assert.ok(auditEvents.includes("fleet.driver.profile.created"));
  assert.ok(auditEvents.includes("fleet.vehicle.profile.created"));
  assert.ok(auditEvents.includes("fleet.assignment.offered"));
  assert.ok(auditEvents.includes("fleet.assignment.accepted"));
  assert.ok(auditEvents.includes("fleet.waybill_reference.recorded"));
  assert.ok(auditEvents.includes("fleet.assignment.closed"));
});

test("expired dispatch offers release driver and vehicle reservations without an external scheduler", async () => {
  const store = new MemoryAgentStore();
  const organizations = new OrganizationAccessService(store);
  const fleet = new FleetService(store);
  const admin = principal("fleet-expiry-tenant", "org-admin");
  const driver = principal("fleet-expiry-tenant", "driver-expiry");
  const organization = await organizations.create(admin, "Offer Expiry");
  await organizations.addMember(admin, organization.id, driver.subject, ["driver"]);
  await fleet.registerDriver(driver, organization.id, {
    subjectId: driver.subject, licenceExpiresAt: future(24 * 60), licenceEvidenceDigest: digest
  });
  await fleet.reviewDriver(admin, organization.id, driver.subject, "verified", digest);
  const vehicle = await fleet.registerVehicle(admin, organization.id, {
    registrationReference: "expiry-vehicle",
    vehicleType: "van", maxPayloadKg: 3000, capabilities: [],
    registrationExpiresAt: future(24 * 60), insuranceExpiresAt: future(24 * 60),
    registrationEvidenceDigest: digest, insuranceEvidenceDigest: digest
  });
  await fleet.reviewVehicle(admin, organization.id, vehicle.vehicleId, "verified", digest);
  const firstShipment = "fleet-expired-offer-001";
  const secondShipment = "fleet-expired-offer-002";
  await createBookedShipment(store, admin, organization.id, firstShipment);
  await createBookedShipment(store, admin, organization.id, secondShipment);
  const first = await fleet.createAssignment(admin, organization.id, {
    shipmentId: firstShipment, driverSubjectId: driver.subject, vehicleId: vehicle.vehicleId,
    pickupAt: future(48), deliveryDueAt: future(72), cargoWeightKg: 900,
    requiredCapabilities: [], freightAmountMinor: 1, currencyCode: "IRR"
  });
  const orgKey = await store.get<any>(admin.tenantId, "__toman_org_registry__", "organization", organization.id);
  const edited = structuredClone(orgKey);
  edited.fleet.assignments[firstShipment].offerExpiresAt = new Date(Date.now() - 1000).toISOString();
  edited.revision = orgKey.revision + 1;
  await store.compareAndSwapWithAudit(
    admin.tenantId, "__toman_org_registry__", "organization", organization.id,
    orgKey.revision, edited, {
      id: randomUUID(), tenantId: admin.tenantId, actorId: admin.subject,
      agentId: "fleet-test", eventType: "fleet.test.expire_offer", targetId: organization.id,
      inputDigest: digest, outcome: "success", createdAt: new Date().toISOString()
    }
  );
  const next = await fleet.createAssignment(admin, organization.id, {
    shipmentId: secondShipment, driverSubjectId: driver.subject, vehicleId: vehicle.vehicleId,
    pickupAt: future(48), deliveryDueAt: future(72), cargoWeightKg: 900,
    requiredCapabilities: [], freightAmountMinor: 1, currencyCode: "IRR"
  });
  assert.equal(next.status, "offered");
  assert.notEqual(next.id, first.id);
  const updatedOrganization = await store.get<any>(
    admin.tenantId, "__toman_org_registry__", "organization", organization.id
  );
  assert.equal(updatedOrganization.fleet.assignments[firstShipment].status, "cancelled",
    "expired offers are cancelled and release their resources during the next dispatch operation");
  assert.equal(updatedOrganization.fleet.assignments[secondShipment].status, "offered");
});
