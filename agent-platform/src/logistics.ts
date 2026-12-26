export const SHIPMENT_STATUSES = [
  "quoted", "booked", "assigned", "pickup_confirmed", "in_transit",
  "delivery_attempted", "delivered", "returned", "cancelled", "disputed"
] as const;

export type ShipmentStatus = typeof SHIPMENT_STATUSES[number];
export type TrackingSource = "provider" | "driver" | "operator" | "system";

export interface ShipmentTrackingEvent {
  id: string;
  shipmentId: string;
  source: TrackingSource;
  sourceId: string;
  sourceEventId: string;
  eventType: string;
  status?: ShipmentStatus | undefined;
  occurredAt: string;
  receivedAt: string;
  payloadDigest: string;
  verified: boolean;
  latitude?: number;
  longitude?: number;
  accuracyMeters?: number;
  correctsEventId?: string;
}

export interface ShipmentTrackingSnapshot {
  shipmentId: string;
  status: ShipmentStatus;
  events: ShipmentTrackingEvent[];
  organizationId?: string;
}

export type AppendTrackingResult =
  | { outcome: "appended"; snapshot: ShipmentTrackingSnapshot }
  | { outcome: "duplicate"; snapshot: ShipmentTrackingSnapshot };

const transitions: Readonly<Record<ShipmentStatus, readonly ShipmentStatus[]>> = {
  quoted: ["booked", "cancelled"],
  booked: ["assigned", "cancelled"],
  assigned: ["pickup_confirmed", "cancelled", "disputed"],
  pickup_confirmed: ["in_transit", "disputed"],
  in_transit: ["delivery_attempted", "delivered", "returned", "disputed"],
  delivery_attempted: ["in_transit", "delivered", "returned", "disputed"],
  delivered: ["disputed"],
  returned: ["disputed"],
  cancelled: [],
  disputed: []
};

function boundedText(value: unknown, field: string, max = 160): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw new Error("INVALID_TRACKING_EVENT:" + field);
  }
}

function validTimestamp(value: string, field: string): void {
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new Error("INVALID_TRACKING_EVENT:" + field);
  }
}

export function validateShipmentTrackingEvent(
  input: ShipmentTrackingEvent,
  expectedShipmentId: string
): ShipmentTrackingEvent {
  if (!input || typeof input !== "object") throw new Error("INVALID_TRACKING_EVENT:object");
  boundedText(input.id, "id");
  boundedText(input.shipmentId, "shipmentId");
  boundedText(input.sourceId, "sourceId");
  boundedText(input.sourceEventId, "sourceEventId");
  boundedText(input.eventType, "eventType", 80);
  if (input.shipmentId !== expectedShipmentId) throw new Error("TRACKING_SHIPMENT_MISMATCH");
  if (!["provider", "driver", "operator", "system"].includes(input.source)) {
    throw new Error("INVALID_TRACKING_EVENT:source");
  }
  validTimestamp(input.occurredAt, "occurredAt");
  validTimestamp(input.receivedAt, "receivedAt");
  if (!/^[a-f0-9]{64}$/.test(input.payloadDigest)) {
    throw new Error("INVALID_TRACKING_EVENT:payloadDigest");
  }
  if (typeof input.verified !== "boolean") throw new Error("INVALID_TRACKING_EVENT:verified");
  if (input.status !== undefined && !SHIPMENT_STATUSES.includes(input.status)) {
    throw new Error("INVALID_TRACKING_EVENT:status");
  }
  const hasLatitude = input.latitude !== undefined;
  const hasLongitude = input.longitude !== undefined;
  if (hasLatitude !== hasLongitude) throw new Error("INVALID_TRACKING_EVENT:coordinate_pair");
  if (hasLatitude && (!Number.isFinite(input.latitude) || input.latitude! < -90 || input.latitude! > 90)) {
    throw new Error("INVALID_TRACKING_EVENT:latitude");
  }
  if (hasLongitude && (!Number.isFinite(input.longitude) || input.longitude! < -180 || input.longitude! > 180)) {
    throw new Error("INVALID_TRACKING_EVENT:longitude");
  }
  if (input.accuracyMeters !== undefined &&
      (!Number.isFinite(input.accuracyMeters) || input.accuracyMeters < 0 || input.accuracyMeters > 100_000)) {
    throw new Error("INVALID_TRACKING_EVENT:accuracyMeters");
  }
  if (input.correctsEventId !== undefined) boundedText(input.correctsEventId, "correctsEventId");
  if (input.source === "provider" && !input.verified) {
    throw new Error("UNVERIFIED_PROVIDER_EVENT");
  }
  return structuredClone(input);
}

/** Appends immutable events. External identity is source + sourceId + sourceEventId. */
export function appendShipmentTrackingEvent(
  current: ShipmentTrackingSnapshot,
  incoming: ShipmentTrackingEvent
): AppendTrackingResult {
  if (!current || typeof current.shipmentId !== "string" ||
      !Array.isArray(current.events) || !SHIPMENT_STATUSES.includes(current.status)) {
    throw new Error("INVALID_SHIPMENT_TRACKING_SNAPSHOT");
  }
  const event = validateShipmentTrackingEvent(incoming, current.shipmentId);
  const existingExternal = current.events.find((item) =>
    item.source === event.source &&
    item.sourceId === event.sourceId &&
    item.sourceEventId === event.sourceEventId
  );
  if (existingExternal) {
    if (existingExternal.payloadDigest !== event.payloadDigest) {
      throw new Error("TRACKING_EVENT_IDEMPOTENCY_CONFLICT");
    }
    return { outcome: "duplicate", snapshot: structuredClone(current) };
  }
  if (current.events.some((item) => item.id === event.id)) {
    throw new Error("TRACKING_EVENT_ID_ALREADY_EXISTS");
  }
  if (event.correctsEventId &&
      !current.events.some((item) => item.id === event.correctsEventId)) {
    throw new Error("TRACKING_CORRECTION_TARGET_NOT_FOUND");
  }
  let nextStatus = current.status;
  if (event.status !== undefined && event.correctsEventId === undefined) {
    if (!transitions[current.status].includes(event.status)) {
      throw new Error("INVALID_SHIPMENT_STATUS_TRANSITION:" + current.status + "->" + event.status);
    }
    nextStatus = event.status;
  }
  return {
    outcome: "appended",
    snapshot: {
      ...structuredClone(current),
      status: nextStatus,
      events: [...structuredClone(current.events), event]
    }
  };
}
