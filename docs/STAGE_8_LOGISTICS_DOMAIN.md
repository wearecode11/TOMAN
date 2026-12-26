# Stage 8 Logistics Domain Core

This module is the first executable, provider-neutral logistics domain primitive. It is independent of Postex, DotOne Logistics, SnappBox, Tipax and Iran Post. No provider credentials, live endpoints or partner claims are included.

## Shipment lifecycle

The state machine is `quoted → booked → assigned → pickup_confirmed → in_transit → delivery_attempted → delivered`. Cancellation is permitted before pickup. Return and dispute paths are explicit. Invalid jumps and regressions are rejected. Delivered or returned shipments may enter dispute; dispute is terminal in this initial domain version. Dispute resolution and appeal states require the arbitration roster and appointment service.

## Tracking event integrity

Each authoritative event carries a TOMAN event ID and shipment ID; source class, source ID and source event ID; event type and optional normalized status; source occurrence time and TOMAN receipt time; SHA-256 digest of the original source payload; verification result; optional paired GPS coordinates and accuracy; and an optional correction reference.

Provider event identity is scoped by `source + sourceId + sourceEventId`. Exact replays are idempotent; a replay with a different payload digest fails as an integrity conflict. Corrections append a new event and never rewrite history. A correction does not silently change shipment status.

Unverified provider callbacks are rejected from the authoritative timeline. A future ingress adapter may retain them in a separate quarantine store, but must not promote them without signature/authentication verification.

## Production gates

The domain now has tenant/owner-scoped encrypted persistence and authenticated REST routes, but it is not a carrier integration, driver PWA or live GPS service. The operator API and its scope/ownership/idempotency behavior have HTTP integration coverage; PostgreSQL transaction, rollback and concurrency behavior has separate database integration coverage. These tests do not prove physical delivery and must never by themselves release escrow.

Before live operation, add provider-specific webhook signature verification, timestamp tolerance and replay retention, quarantine and operator review, carrier-specific schema normalization, operational reconciliation, privacy/retention controls and an independently reviewed organization/dispatcher/driver authorization policy. Carrier-issued waybill references must remain distinct from TOMAN operational trip records.

## Implemented persistence and HTTP surface

The AgentStore now persists the encrypted shipment snapshot under the existing tenant/owner partition and uses AES-256-GCM payload encryption in the PostgreSQL adapter. Shipment creation is an insert-if-absent transaction with its audit row. Appending an event locks the shipment row with `SELECT … FOR UPDATE`, applies the same domain transition function, updates the encrypted snapshot and inserts the audit event in one transaction. A failed audit insert rolls back the state update. Exact duplicate events do not create a second timeline entry or a second audit row.

The authenticated REST surface is:
- `POST /v1/shipments` — create a quoted shipment (scope `logistics:write`).
- `GET /v1/shipments/:id` — read the caller-owned shipment (scope `logistics:read`).
- `POST /v1/shipments/:id/events` — append an operator-attested event (scope `logistics:write`).

The first HTTP write surface intentionally accepts operator events only. It does not expose a public provider webhook that trusts a caller-supplied `verified: true`. Provider ingress requires a separate adapter with provider-specific signature verification, timestamp/replay policy and quarantine handling. The operator endpoint computes a SHA-256 digest server-side from the normalized, schema-validated event fields. This provides a stable integrity reference for the accepted event, but is not proof that the event originated from a carrier.

Tenant and owner IDs come exclusively from the authenticated principal, never from request JSON. The current ownership model is one owner per shipment record; shared organization roles and dispatcher/driver delegation require a separately reviewed authorization policy.


## API verification coverage

The HTTP integration suite exercises unauthenticated rejection, independent read/write scopes, shipment creation conflict, owner/tenant partition selection, paired GPS coordinate validation, valid lifecycle progression, invalid transition rejection and exact event replay idempotency. The suite runs with the Agent Platform test command and uses the in-memory store; it complements, rather than replaces, the PostgreSQL integration tests.

## 4. Implemented organization, fleet and webhook foundation

The Agent Platform now includes a tenant-scoped organization membership/role model and shipment ACLs. `org_admin` and `logistics_operator` can dispatch; `driver` can respond only to their own offer; `inspector` can review driver/vehicle credentials and carrier callbacks; `observer` has no fleet-registry visibility. Organization membership is stored in the encrypted, revisioned organization record. Role mutations, share mutations and fleet updates write Audit records through CAS or purpose-specific transactions.

### Driver and vehicle registry

- Driver onboarding records a subject-bound license expiry and SHA-256 evidence digest. Vehicle onboarding records vehicle type, capacity, capabilities, registration/insurance expiry and evidence digests.
- Profiles start in `pending`; only an organization admin or inspector can set `verified`, `rejected` or `suspended`. TOMAN validates expiry/capacity/capability rules, but a digest is not a document verification service. Credential evidence still needs an independently authenticated upload/review channel before real operations.
- Assignment offers bind a booked shipment, driver, vehicle, schedule, declared weight, capabilities and freight amount into a terms digest. Offers expire within 24 hours or before pickup. A driver accepts or declines; acceptance atomically advances shipment state to `assigned`, updates the organization assignment, writes an encrypted driver/shipment lookup record and emits Audit events.
- Driver and vehicle resources cannot be assigned to more than one offered/active trip in an organization. Decline, expiration and terminal closure release the reservation.
- Drivers can retrieve only their own dispatch offers through `GET /v1/organizations/:id/fleet/my-assignments`. Each new dispatch attempt sweeps expired offers across the organization and commits cancellation before reusing a released driver or vehicle.
- An accepted driver may submit only `source=driver` events for that assigned active trip. Driver events are marked `verified=false` and are not independent proof of delivery.

### Trip record and carrier waybill

TOMAN generates a separate operational trip record labelled `NOT_AN_OFFICIAL_TRANSPORT_WAYBILL`. A carrier-issued waybill serial can be recorded only as an external reference with `verificationStatus=unverified`. No official transport document is issued by TOMAN in this foundation.

### Carrier webhook verification and quarantine

- Public ingress: `POST /v1/carriers/:providerId/webhooks`, using raw JSON bytes and the headers `x-toman-event-id`, `x-toman-timestamp` (Unix seconds), and `x-toman-signature: sha256=<hex>`.
- HMAC-SHA256 is calculated over `timestamp.eventId.rawBody`; the timestamp must be inside the configured 30–900 second window. The adapter checks signature length and uses constant-time comparison. Event IDs are deduplicated per provider/tenant; a repeat with a different payload digest is rejected as a replay conflict.
- Signed payloads are stored in the existing AES-256-GCM encrypted AgentStore quarantine and Audit is inserted atomically. Invalid signatures/stale timestamps are not persisted. Signed malformed JSON is quarantined with the reason `INVALID_JSON`.
- Review: `GET /v1/organizations/:id/carrier-webhooks/quarantine` and `POST /v1/organizations/:id/carrier-webhooks/quarantine/:webhookId/review`. Only active organization admins/inspectors can review. Approval changes the record to `accepted_for_mapping`; it intentionally does not append an authoritative tracking event.
- Ingress is limited to 60 requests per remote IP per minute before body parsing, with a 256 KiB raw-body cap. This process-local limit is a development baseline; production still requires shared rate limiting/WAF and provider-specific abuse controls.
- `TOMAN_CARRIER_WEBHOOK_CONFIG_JSON` is empty by default and stores provider signing secrets only in deployment secrets. No provider is configured, no external request is sent, and no Postex/DotOne/SnappBox/Iran Post/Tipax connector is claimed.

## 5. Production gates still open

Official provider API schemas, partner contracts/sandbox credentials, provider-specific signature canonicalization, external shipment-reference mapping, independent callback identity, automated reconciliation, rate limiting/WAF, evidence upload/scanning/retention, live GPS device integration and operational incident procedures remain required. Webhook review is not the final normalization step. Delivery evidence must be verified independently and reviewed by authorized humans before it can enter any escrow release or arbitration workflow.
