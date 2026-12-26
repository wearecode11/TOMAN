import assert from "node:assert/strict";
import test from "node:test";
import { MemoryAgentStore } from "../src/store.ts";
import {
  appendShipmentTrackingEvent,
  type ShipmentTrackingEvent,
  type ShipmentTrackingSnapshot
} from "../src/logistics.ts";

const digest = "a".repeat(64);
const base = (): ShipmentTrackingSnapshot => ({
  shipmentId: "shipment-1",
  status: "booked",
  events: []
});
const event = (overrides: Partial<ShipmentTrackingEvent> = {}): ShipmentTrackingEvent => ({
  id: "evt-1",
  shipmentId: "shipment-1",
  source: "provider",
  sourceId: "postex",
  sourceEventId: "provider-evt-1",
  eventType: "assignment",
  status: "assigned",
  occurredAt: "2026-12-25T08:00:00.000Z",
  receivedAt: "2026-12-25T08:00:02.000Z",
  payloadDigest: digest,
  verified: true,
  ...overrides
});

test("appends a valid event and advances shipment state", () => {
  const result = appendShipmentTrackingEvent(base(), event());
  assert.equal(result.outcome, "appended");
  assert.equal(result.snapshot.status, "assigned");
  assert.equal(result.snapshot.events.length, 1);
});

test("treats an exact provider event replay as idempotent", () => {
  const first = appendShipmentTrackingEvent(base(), event());
  const second = appendShipmentTrackingEvent(first.snapshot, event({ id: "evt-replay" }));
  assert.equal(second.outcome, "duplicate");
  assert.equal(second.snapshot.events.length, 1);
});

test("rejects reuse of an external event id with a different payload digest", () => {
  const first = appendShipmentTrackingEvent(base(), event());
  assert.throws(
    () => appendShipmentTrackingEvent(first.snapshot, event({ payloadDigest: "b".repeat(64) })),
    /TRACKING_EVENT_IDEMPOTENCY_CONFLICT/
  );
});

test("rejects status regression and skipped lifecycle transitions", () => {
  assert.throws(
    () => appendShipmentTrackingEvent(base(), event({ status: "delivered" })),
    /INVALID_SHIPMENT_STATUS_TRANSITION/
  );
});

test("rejects events for another shipment", () => {
  assert.throws(
    () => appendShipmentTrackingEvent(base(), event({ shipmentId: "other" })),
    /TRACKING_SHIPMENT_MISMATCH/
  );
});

test("rejects unverified provider events from the authoritative timeline", () => {
  assert.throws(
    () => appendShipmentTrackingEvent(base(), event({ verified: false })),
    /UNVERIFIED_PROVIDER_EVENT/
  );
});

test("requires paired, in-range coordinates", () => {
  assert.throws(
    () => appendShipmentTrackingEvent(base(), event({ latitude: 35.7 })),
    /coordinate_pair/
  );
  assert.throws(
    () => appendShipmentTrackingEvent(base(), event({ latitude: 95, longitude: 51 })),
    /latitude/
  );
});

test("correction events append without rewriting history or changing state", () => {
  const first = appendShipmentTrackingEvent(base(), event());
  const corrected = appendShipmentTrackingEvent(first.snapshot, event({
    id: "evt-correction",
    sourceEventId: "provider-evt-2",
    eventType: "correction",
    status: undefined,
    correctsEventId: "evt-1",
    payloadDigest: "c".repeat(64)
  }));
  assert.equal(corrected.snapshot.status, "assigned");
  assert.equal(corrected.snapshot.events.length, 2);
  assert.equal(corrected.snapshot.events[0]?.id, "evt-1");
  assert.equal(corrected.snapshot.events[1]?.correctsEventId, "evt-1");
});

test("rejects corrections for unknown events", () => {
  assert.throws(
    () => appendShipmentTrackingEvent(base(), event({
      correctsEventId: "missing",
      status: undefined
    })),
    /TRACKING_CORRECTION_TARGET_NOT_FOUND/
  );
});

test("rejects invalid timestamps and malformed payload digests", () => {
  assert.throws(
    () => appendShipmentTrackingEvent(base(), event({ occurredAt: "yesterday" })),
    /occurredAt/
  );
  assert.throws(
    () => appendShipmentTrackingEvent(base(), event({ payloadDigest: "xyz" })),
    /payloadDigest/
  );
});

test("does not mutate the caller's existing snapshot", () => {
  const original = base();
  appendShipmentTrackingEvent(original, event());
  assert.equal(original.status, "booked");
  assert.equal(original.events.length, 0);
});

test("rejects an internal event id collision even when the provider event id differs", () => {
  const first = appendShipmentTrackingEvent(base(), event());
  assert.throws(
    () => appendShipmentTrackingEvent(first.snapshot, event({
      sourceEventId: "provider-evt-2",
      id: "evt-1",
      payloadDigest: "d".repeat(64)
    })),
    /TRACKING_EVENT_ID_ALREADY_EXISTS/
  );
});

test("scopes provider replay detection to the source identity", () => {
  const first = appendShipmentTrackingEvent(base(), event());
  const second = appendShipmentTrackingEvent(first.snapshot, event({
    id: "evt-other-source",
    sourceId: "another-provider",
    sourceEventId: "provider-evt-1",
    status: undefined,
    payloadDigest: "e".repeat(64)
  }));
  assert.equal(second.outcome, "appended");
  assert.equal(second.snapshot.events.length, 2);
});

test("memory store creates shipment and audit atomically, then appends event with audit", async () => {
  const store = new MemoryAgentStore();
  const tenantId = "tenant-a";
  const ownerId = "owner-a";
  const shipmentId = "shipment-123";
  const created = await store.createShipmentTracking(tenantId, ownerId, {
    shipmentId, status: "quoted", events: []
  }, {
    id: "audit-create-1", tenantId, actorId: ownerId, agentId: "logistics-domain",
    eventType: "shipment.created", targetId: shipmentId, outcome: "success",
    createdAt: "2026-12-25T08:00:00.000Z"
  });
  assert.equal(created, true);
  assert.equal(await store.createShipmentTracking(tenantId, ownerId, {
    shipmentId, status: "quoted", events: []
  }, {
    id: "audit-create-2", tenantId, actorId: ownerId, agentId: "logistics-domain",
    eventType: "shipment.created", targetId: shipmentId, outcome: "success",
    createdAt: "2026-12-25T08:00:00.000Z"
  }), false);

  const booked = await store.appendShipmentTrackingEvent(tenantId, ownerId, shipmentId, event({
    id: "evt-booked", shipmentId, sourceEventId: "booked-1", status: "booked",
    eventType: "shipment.booked", payloadDigest: "b".repeat(64)
  }), {
    id: "audit-event-booked", tenantId, actorId: ownerId, agentId: "logistics-domain",
    eventType: "shipment.tracking_event", targetId: shipmentId, inputDigest: "b".repeat(64),
    outcome: "success", createdAt: "2026-12-25T08:00:03.000Z"
  });
  assert.equal(booked.outcome, "appended");

  const appended = await store.appendShipmentTrackingEvent(tenantId, ownerId, shipmentId, event({ shipmentId }), {
    id: "audit-event-1", tenantId, actorId: ownerId, agentId: "logistics-domain",
    eventType: "shipment.tracking_event", targetId: shipmentId, inputDigest: digest,
    outcome: "success", createdAt: "2026-12-25T08:00:04.000Z"
  });
  assert.equal(appended.outcome, "appended");
  assert.equal((await store.get<ShipmentTrackingSnapshot>(tenantId, ownerId, "shipment-tracking", shipmentId))?.status, "assigned");
  assert.equal(store.auditEvents().length, 3);

  const duplicate = await store.appendShipmentTrackingEvent(tenantId, ownerId, shipmentId, event({
    id: "evt-replay", shipmentId
  }), {
    id: "audit-event-2", tenantId, actorId: ownerId, agentId: "logistics-domain",
    eventType: "shipment.tracking_event", targetId: shipmentId, inputDigest: digest,
    outcome: "success", createdAt: "2026-12-25T08:00:05.000Z"
  });
  assert.equal(duplicate.outcome, "duplicate");
  assert.equal(store.auditEvents().length, 3);
});

test("shipment tracking records are isolated by tenant and owner", async () => {
  const store = new MemoryAgentStore();
  const snapshot: ShipmentTrackingSnapshot = { shipmentId: "shipment-isolated", status: "quoted", events: [] };
  await store.createShipmentTracking("tenant-a", "owner-a", snapshot, {
    id: "audit-isolated", tenantId: "tenant-a", actorId: "owner-a", agentId: "logistics-domain",
    eventType: "shipment.created", targetId: snapshot.shipmentId, outcome: "success",
    createdAt: "2026-12-25T08:00:00.000Z"
  });
  assert.equal(await store.get("tenant-b", "owner-a", "shipment-tracking", snapshot.shipmentId), undefined);
  assert.equal(await store.get("tenant-a", "owner-b", "shipment-tracking", snapshot.shipmentId), undefined);
});
