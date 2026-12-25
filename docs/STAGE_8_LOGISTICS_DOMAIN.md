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

## Implemented persistence and HTTP surface

The AgentStore now persists the encrypted shipment snapshot under the existing tenant/owner partition and uses AES-256-GCM payload encryption in the PostgreSQL adapter. Shipment creation is an insert-if-absent transaction with its audit row. Appending an event locks the shipment row with `SELECT … FOR UPDATE`, applies the same domain transition function, updates the encrypted snapshot and inserts the audit event in one transaction. A failed audit insert rolls back the state update. Exact duplicate events do not create a second timeline entry or a second audit row.

The authenticated REST surface is:
- `POST /v1/shipments` — create a quoted shipment (scope `logistics:write`).
- `GET /v1/shipments/:id` — read the caller-owned shipment (scope `logistics:read`).
- `POST /v1/shipments/:id/events` — append an operator-attested event (scope `logistics:write`).

The first HTTP write surface intentionally accepts operator events only. It does not expose a public provider webhook that trusts a caller-supplied `verified: true`. Provider ingress requires a separate adapter with provider-specific signature verification, timestamp/replay policy and quarantine handling. The current operator endpoint hashes neither the raw body nor its canonical representation itself: the caller supplies a SHA-256 digest, so the digest is an integrity reference, not proof that the body originated from a carrier. Production API hardening should compute and retain a canonical request digest server-side.

Tenant and owner IDs come exclusively from the authenticated principal, never from request JSON. The current ownership model is one owner per shipment record; shared organization roles and dispatcher/driver delegation require a separately reviewed authorization policy.
