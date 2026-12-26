# TOMAN organization access model

## Purpose and boundary

This document defines the first organization-aware access layer for Stage 8 logistics. The organization identity and membership are derived from the verified JWT tenant and subject claims, then checked against the encrypted server-side membership record on each request. JWT role claims are not treated as authoritative organization membership.

All organization, membership, shipment-share and tracking records are scoped by the authenticated `tenantId`. A tenant identifier is not accepted from request bodies. PostgreSQL persists organization and ACL payloads through the existing AES-256-GCM encrypted-record store; Audit rows are inserted in the same transaction as the corresponding mutation.

## Roles

| Role | Organization administration | Create organization shipments | Read explicitly shared shipment | Write explicitly shared shipment |
| --- | --- | --- | --- | --- |
| `org_admin` | Manage members, roles and shipment grants | Yes | Yes | Yes, only with a write grant |
| `logistics_operator` | No | Yes | Yes | Yes, only with a write grant |
| `driver` | No | No | Only the driver's accepted, active trip | Only that assigned trip, through authenticated driver-event routes |
| `observer` | No | No | Only explicitly shared shipments | No |
| `inspector` | No | No | Explicitly shared shipments and fleet records for review | No |

Roles are assigned per organization and may be combined. Organization-wide membership never implies access to all shipments. A member must have an active per-shipment grant unless they are the shipment's creator. Even an organization administrator is subject to the same explicit shipment-share rule for another member's shipment.

The initial organization creator receives `org_admin`. The last active administrator cannot be demoted or revoked. Membership revocation is soft and preserves history; access checks reject revoked members immediately.

## Persistence and concurrency

- Organization records are encrypted under `toman_agent_records` with the fixed internal owner key `__toman_org_registry__`.
- Memberships are embedded in one revisioned organization record. This intentionally makes role/last-admin changes a single compare-and-swap operation; Audit insertion is atomic with that mutation.
- Shipment shares are separate encrypted, revisioned records under `__toman_shipment_acl__`, keyed by a SHA-256 digest of shipment ID and member subject. Raw user identifiers are not used as record keys.
- The existing shipment snapshot has an optional organization ID. Event append preserves that binding.
- The organization aggregate also stores driver profiles, vehicle profiles and trip assignments. The accepted-driver lookup is a separate encrypted tenant record keyed by a digest of tenant, driver subject and shipment ID.
- Driver acceptance commits the organization revision, shipment `assigned` event, assignment lookup index and related Audit events in one PostgreSQL transaction. A proposal alone grants no shipment access.
- Fleet registry reads are limited to organization admins, logistics operators and inspectors. A driver sees only their own profile, vehicles on their offers/active trips and their own assignments.
- A share is revalidated against the current active organization membership and the current shipment's organization binding on each read/write. A revoked membership therefore invalidates its old grants without requiring destructive cleanup.
- The store rejects un-audited direct writes to organization and shipment-access record kinds. No plaintext role or ACL table was introduced.

## REST API

All endpoints require a valid authenticated bearer token and the scopes listed below.

| Method and path | Scope | Purpose |
| --- | --- | --- |
| `POST /v1/organizations` | `organizations:create` | Create organization; creator becomes `org_admin` |
| `GET /v1/organizations/:id` | `organizations:read` | Read organization metadata as a member |
| `GET /v1/organizations/:id/members` | `organizations:read` | List active and revoked membership records |
| `POST /v1/organizations/:id/members` | `organizations:members:write` | Add or reactivate a member with approved roles |
| `PATCH /v1/organizations/:id/members/:subjectId` | `organizations:members:write` | Change a member's roles |
| `DELETE /v1/organizations/:id/members/:subjectId` | `organizations:members:write` | Revoke membership without deleting its history |
| `POST /v1/organizations/:id/shipments/:shipmentId/shares` | `organizations:shipments:share` | Create or update explicit read/write grant; body includes shipment owner subject ID and grantee subject ID |
| `DELETE /v1/organizations/:id/shipments/:shipmentId/shares/:subjectId` | `organizations:shipments:share` | Revoke the grant |
| `POST /v1/shipments` | `logistics:write` | Create personal shipment or organization shipment when `organizationId` is supplied |
| `GET /v1/shipments/:id` | `logistics:read` | Read own shipment or a shipment explicitly shared with the caller |
| `POST /v1/shipments/:id/events` | `logistics:write` | Append event as owner or a member with a write grant and writer role |
| `GET /v1/organizations/:id/fleet` | `fleet:read` | Read fleet registry as admin, operator or inspector |
| `GET /v1/organizations/:id/fleet/my-assignments` | `fleet:driver:write` | List only the caller's own dispatch offers and trip assignments |
| `POST /v1/organizations/:id/fleet/drivers` | `fleet:write` | Register a member with driver role; credential evidence is pending review |
| `POST /v1/organizations/:id/fleet/drivers/:subjectId/review` | `fleet:write` | Inspector/admin verifies, rejects or suspends the driver profile |
| `POST /v1/organizations/:id/fleet/vehicles` | `fleet:write` | Register vehicle, capacity, capabilities, registration and insurance evidence digests |
| `POST /v1/organizations/:id/fleet/vehicles/:vehicleId/review` | `fleet:write` | Inspector/admin reviews vehicle credentials |
| `POST /v1/organizations/:id/shipments/:shipmentId/assignments` | `fleet:write` + `logistics:write` | Create an expiring dispatch offer against a booked shipment |
| `POST /v1/organizations/:id/shipments/:shipmentId/assignment-response` | `fleet:driver:write` | Assigned driver accepts or declines the offer |
| `POST /v1/shipments/:id/driver-events` | `logistics:driver:write` | Append a self-reported driver event for the accepted active trip |
| `GET /v1/shipments/:id/assignment` | `fleet:read` + `logistics:read` | Read assignment when shipment access is authorized |
| `POST /v1/organizations/:id/shipments/:shipmentId/carrier-waybill-reference` | `fleet:write` | Record an external waybill reference as unverified |
| `POST /v1/carriers/:providerId/webhooks` | Provider HMAC signature | Verify raw-body signature/timestamp and place event in encrypted quarantine |
| `GET /v1/organizations/:id/carrier-webhooks/quarantine` | `carrier:webhooks:review` | List quarantined callbacks for human review |
| `POST /v1/organizations/:id/carrier-webhooks/quarantine/:webhookId/review` | `carrier:webhooks:review` | Accept for mapping or reject; does not automatically alter shipment state |

A missing/inactive share is returned as not found to avoid exposing the existence of another user's shipment. An existing read-only grant or a role without write authority is denied with 403. The assigned driver gains write access only after accepting the specific active assignment; the store rechecks driver membership, assignment and event source inside the transaction. Driver events remain unverified self-reports.

## Audit events

The organization service emits `organization.created`, `organization.membership.created`, `organization.membership.reactivated`, `organization.membership.roles_changed`, `organization.membership.revoked`, `organization.shipment_access.granted`, `organization.shipment_access.updated`, and `organization.shipment_access.revoked`. Each includes a digest of the mutation input; the raw sensitive payload is not copied into the Audit event.

## Deliberate limitations and next work

- Driver and vehicle assignment, driver-authenticated tracking submissions, GPS visibility rules and official waybill issuance are the next logistics workstream. Driver write access remains disabled until assignment can be verified server-side.
- Memberships currently live in one encrypted organization aggregate for revision-safe last-admin enforcement. This is appropriate for the initial Stage 8 foundation, but a large-scale tenant requiring very high membership cardinality may need a normalized encrypted membership table and a separately reviewed migration.
- The APIs use subject identifiers provisioned by the configured identity provider. No invitation/email delivery, identity-provider tenant provisioning, or user-directory lookup is implemented.
- `organizations:*` and `logistics:*` token scopes remain an independent coarse capability gate; stored roles and per-shipment grants provide the organization-specific authorization layer.
- These endpoints are development code, not a production identity or carrier integration. No external connector, webhook, KMS/HSM, mainnet transaction, or operational deployment is enabled.

## Fleet, trip and carrier-ingress boundaries

- Credential records store evidence digests and metadata, not government/insurance verification. A human inspector/admin decision changes the profile status.
- Active/offered driver and vehicle reservations are unique across the organization's assignments. Offers expire after at most 24 hours and are released when declined, expired or closed.
- A driver can submit only `source=driver` events for the accepted active trip. Those events have `verified=false`; they are not independent delivery attestation.
- The generated TOMAN operational trip record carries `NOT_AN_OFFICIAL_TRANSPORT_WAYBILL`. A separately supplied carrier serial remains `unverified`.
- Carrier webhook HMAC covers `timestamp.eventId.rawBody` and uses `x-toman-timestamp`, `x-toman-event-id`, and `x-toman-signature: sha256=<hex>`. The timestamp is Unix seconds and must fall inside the provider's configured skew window. Exact replays are idempotent; same event ID with a different digest is a conflict.
- Signed payloads are AES-256-GCM encrypted in quarantine with their Audit event in the same store transaction. Invalid signatures and stale timestamps are rejected without persistence. Signed malformed JSON is quarantined for review.
- `accepted_for_mapping` is a human review outcome only. It does not create a shipment tracking event and does not provide an escrow delivery proof.
- Provider configuration is empty by default. The optional `TOMAN_CARRIER_WEBHOOK_CONFIG_JSON` secret must only be provisioned after an official provider contract and signing specification are confirmed; never commit its secret values.
