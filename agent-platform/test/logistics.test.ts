import assert from "node:assert/strict";
import test from "node:test";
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
    payloadDigest: "e".repeat(64)
  }));
  assert.equal(second.outcome, "appended");
  assert.equal(second.snapshot.events.length, 2);
});
