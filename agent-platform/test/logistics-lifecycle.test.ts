import assert from "node:assert/strict";
import test from "node:test";
import { appendShipmentTrackingEvent, type ShipmentTrackingEvent, type ShipmentTrackingSnapshot } from "../src/logistics.ts";

function makeEvent(id: string, status: ShipmentTrackingEvent["status"], sourceEventId: string): ShipmentTrackingEvent {
  return {
    id,
    shipmentId: "trip-42",
    source: "operator",
    sourceId: "ops-console",
    sourceEventId,
    eventType: status ?? "note",
    ...(status === undefined ? {} : { status }),
    occurredAt: "2026-12-25T10:00:00.000Z",
    receivedAt: "2026-12-25T10:00:01.000Z",
    payloadDigest: Array.from(id).map((character) => character.charCodeAt(0).toString(16).padStart(2, "0")).join("").padEnd(64, "0").slice(0, 64),
    verified: true
  };
}

test("accepts the complete ordinary freight lifecycle in order", () => {
  let snapshot: ShipmentTrackingSnapshot = { shipmentId: "trip-42", status: "quoted", events: [] };
  const steps: Array<ShipmentTrackingEvent["status"]> = [
    "booked", "assigned", "pickup_confirmed", "in_transit",
    "delivery_attempted", "delivered"
  ];
  steps.forEach((status, index) => {
    snapshot = appendShipmentTrackingEvent(
      snapshot,
      makeEvent("event-" + index, status, "source-" + index)
    ).snapshot;
  });
  assert.equal(snapshot.status, "delivered");
  assert.equal(snapshot.events.length, steps.length);
});

test("allows cancellation before pickup but not after pickup confirmation", () => {
  const quoted: ShipmentTrackingSnapshot = { shipmentId: "trip-42", status: "quoted", events: [] };
  const cancelled = appendShipmentTrackingEvent(quoted, makeEvent("cancel-1", "cancelled", "cancel-1"));
  assert.equal(cancelled.snapshot.status, "cancelled");

  const pickedUp: ShipmentTrackingSnapshot = {
    shipmentId: "trip-42", status: "pickup_confirmed", events: []
  };
  assert.throws(
    () => appendShipmentTrackingEvent(pickedUp, makeEvent("cancel-2", "cancelled", "cancel-2")),
    /INVALID_SHIPMENT_STATUS_TRANSITION/
  );
});

test("allows a dispute after delivery without rewriting delivery evidence", () => {
  const deliveredEvent = makeEvent("delivered-1", "delivered", "delivered-1");
  const delivered: ShipmentTrackingSnapshot = {
    shipmentId: "trip-42", status: "delivered", events: [deliveredEvent]
  };
  const disputed = appendShipmentTrackingEvent(
    delivered,
    makeEvent("dispute-1", "disputed", "dispute-1")
  );
  assert.equal(disputed.snapshot.status, "disputed");
  assert.equal(disputed.snapshot.events[0]?.id, "delivered-1");
  assert.equal(disputed.snapshot.events.length, 2);
  assert.throws(
    () => appendShipmentTrackingEvent(disputed.snapshot, makeEvent("late-1", "in_transit", "late-1")),
    /INVALID_SHIPMENT_STATUS_TRANSITION/
  );
});
