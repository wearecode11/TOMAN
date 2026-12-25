# Stage 8 Logistics Domain Core

This module is the first executable, provider-neutral logistics domain primitive. It is independent of Postex, DotOne Logistics, SnappBox, Tipax and Iran Post. No provider credentials, live endpoints or partner claims are included.

## Shipment lifecycle

The state machine is `quoted → booked → assigned → pickup_confirmed → in_transit → delivery_attempted → delivered`. Cancellation is permitted before pickup. Return and dispute paths are explicit. Invalid jumps and regressions are rejected. Delivered or returned shipments may enter dispute; dispute is terminal in this initial domain version. Dispute resolution and appeal states require the arbitration roster and appointment service.

## Tracking event integrity

Each authoritative event carries a TOMAN event ID and shipment ID; source class, source ID and source event ID; event type and optional normalized status; source occurrence time and TOMAN receipt time; SHA-256 digest of the original source payload; verification result; optional paired GPS coordinates and accuracy; and an optional correction reference.

Provider event identity is scoped by `source + sourceId + sourceEventId`. Exact replays are idempotent; a replay with a different payload digest fails as an integrity conflict. Corrections append a new event and never rewrite history. A correction does not silently change shipment status.

Unverified provider callbacks are rejected from the authoritative timeline. A future ingress adapter may retain them in a separate quarantine store, but must not promote them without signature/authentication verification.

## Production gates

This is a pure domain module, not yet a REST API, durable database repository, provider adapter, driver PWA or live GPS service. It does not prove physical delivery and must never by itself release escrow. Before live operation, add tenant-scoped PostgreSQL persistence with atomic event+audit writes, provider-specific webhook verification, replay retention, rate limits, authorization, privacy/retention controls and operational reconciliation. Carrier-issued waybill references must remain distinct from TOMAN operational trip records.
