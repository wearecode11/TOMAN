import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { MemoryAgentStore } from "../src/store.ts";
import {
  OrganizationAccessService,
} from "../src/organizations.ts";
import type { Principal } from "../src/types.ts";
import type { ShipmentTrackingSnapshot } from "../src/logistics.ts";

function principal(tenantId: string, subject: string): Principal {
  return {
    tenantId, subject,
    scopes: ["organizations:create", "organizations:read", "organizations:members:write",
      "organizations:shipments:share", "logistics:read", "logistics:write"],
    roles: []
  };
}

test("organization roles, last-admin protection and shipment grants are tenant-scoped", async () => {
  const store = new MemoryAgentStore();
  const access = new OrganizationAccessService(store);
  const admin = principal("tenant-one", "org-admin");
  const operator = principal("tenant-one", "logistics-operator");
  const observer = principal("tenant-one", "observer");
  const foreignTenant = principal("tenant-two", "logistics-operator");

  const organization = await access.create(admin, "TOMAN Freight");
  assert.equal(organization.members[admin.subject]?.roles[0], "org_admin");
  await assert.rejects(
    () => access.updateMember(admin, organization.id, admin.subject, ["observer"]),
    /LAST_ORGANIZATION_ADMIN_REQUIRED/
  );
  await assert.rejects(
    () => access.revokeMember(admin, organization.id, admin.subject),
    /LAST_ORGANIZATION_ADMIN_REQUIRED/
  );

  const operatorMember = await access.addMember(admin, organization.id, operator.subject, ["logistics_operator"]);
  assert.deepEqual(operatorMember.roles, ["logistics_operator"]);
  await access.addMember(admin, organization.id, observer.subject, ["observer", "inspector"]);
  await assert.rejects(
    () => access.addMember(operator, organization.id, "unauthorized-user", ["driver"]),
    /ORGANIZATION_ADMIN_REQUIRED/
  );
  assert.equal((await access.assertCanCreateShipment(operator, organization.id)).id, organization.id);
  await assert.rejects(
    () => access.assertCanCreateShipment(observer, organization.id),
    /ORGANIZATION_ROLE_FORBIDDEN/
  );

  const shipmentId = "shipment-organization-001";
  const snapshot: ShipmentTrackingSnapshot = {
    shipmentId, status: "quoted", events: [], organizationId: organization.id
  };
  const now = new Date().toISOString();
  assert.equal(await store.createShipmentTracking(admin.tenantId, admin.subject, snapshot, {
    id: randomUUID(), tenantId: admin.tenantId, actorId: admin.subject,
    agentId: "organization-test", eventType: "shipment.created", targetId: shipmentId,
    outcome: "success", createdAt: now
  }), true);

  const readGrant = await access.shareShipment(
    admin, organization.id, shipmentId, admin.subject, operator.subject, "read"
  );
  assert.equal(readGrant.permission, "read");
  const readAccess = await access.resolveShipment(operator, shipmentId, "read");
  assert.equal(readAccess?.ownerId, admin.subject);
  await assert.rejects(
    () => access.resolveShipment(operator, shipmentId, "write"),
    /SHIPMENT_ACCESS_DENIED/
  );

  const writeGrant = await access.shareShipment(
    admin, organization.id, shipmentId, admin.subject, operator.subject, "write"
  );
  assert.equal(writeGrant.revision, 2);
  assert.equal((await access.resolveShipment(operator, shipmentId, "write"))?.snapshot.organizationId, organization.id);

  const bookedAt = new Date().toISOString();
  await store.appendShipmentTrackingEvent(admin.tenantId, admin.subject, shipmentId, {
    id: randomUUID(), shipmentId, source: "operator", sourceId: operator.subject,
    sourceEventId: "operator-booking-1", eventType: "shipment.booked", status: "booked",
    occurredAt: bookedAt, receivedAt: bookedAt, payloadDigest: "ab".repeat(32), verified: true
  }, {
    id: randomUUID(), tenantId: admin.tenantId, actorId: operator.subject,
    agentId: "organization-test", eventType: "shipment.tracking_event", targetId: shipmentId,
    outcome: "success", createdAt: bookedAt
  });

  await access.updateMember(admin, organization.id, operator.subject, ["observer"]);
  await assert.rejects(
    () => access.resolveShipment(operator, shipmentId, "write"),
    /SHIPMENT_ACCESS_DENIED/
  );
  const unauthorizedAt = new Date().toISOString();
  await assert.rejects(() => store.appendShipmentTrackingEvent(admin.tenantId, admin.subject, shipmentId, {
    id: randomUUID(), shipmentId, source: "operator", sourceId: operator.subject,
    sourceEventId: "operator-after-downgrade", eventType: "shipment.assigned", status: "assigned",
    occurredAt: unauthorizedAt, receivedAt: unauthorizedAt, payloadDigest: "cd".repeat(32), verified: true
  }, {
    id: randomUUID(), tenantId: admin.tenantId, actorId: operator.subject,
    agentId: "organization-test", eventType: "shipment.tracking_event", targetId: shipmentId,
    outcome: "success", createdAt: unauthorizedAt
  }), /SHIPMENT_ACCESS_DENIED/);
  assert.ok(await access.resolveShipment(operator, shipmentId, "read"),
    "read remains available to a current observer with a read/write share");

  await access.revokeShipmentShare(admin, organization.id, shipmentId, operator.subject);
  assert.equal(await access.resolveShipment(operator, shipmentId, "read"), undefined);
  assert.equal(await access.resolveShipment(foreignTenant, shipmentId, "read"), undefined);
  await assert.rejects(
    () => access.getForMember(foreignTenant, organization.id),
    /ORGANIZATION_MEMBERSHIP_REQUIRED/
  );

  const eventTypes = store.auditEvents().map((event) => event.eventType);
  assert.ok(eventTypes.includes("organization.created"));
  assert.ok(eventTypes.includes("organization.membership.created"));
  assert.ok(eventTypes.includes("organization.membership.roles_changed"));
  assert.ok(eventTypes.includes("organization.shipment_access.granted"));
  assert.ok(eventTypes.includes("organization.shipment_access.updated"));
  assert.ok(eventTypes.includes("organization.shipment_access.revoked"));
});

test("revoked organization membership immediately removes a previously granted shipment view", async () => {
  const store = new MemoryAgentStore();
  const access = new OrganizationAccessService(store);
  const admin = principal("tenant-revoke", "admin");
  const member = principal("tenant-revoke", "member");
  const organization = await access.create(admin, "Revocation Test");
  await access.addMember(admin, organization.id, member.subject, ["inspector"]);
  const shipmentId = "shipment-revoke-001";
  const snapshot: ShipmentTrackingSnapshot = {
    shipmentId, status: "quoted", events: [], organizationId: organization.id
  };
  const now = new Date().toISOString();
  await store.createShipmentTracking(admin.tenantId, admin.subject, snapshot, {
    id: randomUUID(), tenantId: admin.tenantId, actorId: admin.subject,
    agentId: "organization-test", eventType: "shipment.created", targetId: shipmentId,
    outcome: "success", createdAt: now
  });
  await access.shareShipment(admin, organization.id, shipmentId, admin.subject, member.subject, "read");
  assert.ok(await access.resolveShipment(member, shipmentId, "read"));
  await access.revokeMember(admin, organization.id, member.subject);
  assert.equal(await access.resolveShipment(member, shipmentId, "read"), undefined);
});
