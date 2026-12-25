# Tenant-scoped outbound A2A registry — security boundary

This change adds tenant-admin CRUD for remote A2A connection metadata using the
existing AgentStore. PostgreSQL AgentStore encrypts all stored record payloads
with the existing AES-256-GCM key. No schema migration, new service, package,
KMS, or paid dependency is introduced.

## Authorization

Only principals with the `a2a:admin` scope or `tenant_admin` role can manage
the tenant registry. Records are stored under a dedicated tenant-scoped
registry owner key, not under the requesting administrator's personal owner
key. Tenant ID is always taken from the authenticated principal; request bodies
cannot select another tenant.

## Credentials and trust

The registry stores only a credential environment-variable name, never the
bearer token itself. The API never returns that reference, either public key,
or secret. The server operator must configure the referenced
`AGENT_REMOTE_A2A_TOKEN_*` environment variable out of band. Missing values
remain a preflight blocker.

Both counterparty mandate-acceptance and Agent Card verification P-256 public
keys are mandatory. New registrations are disabled by default. HTTP, IP
literal, localhost, local/internal suffixes, URL credentials, query/fragment,
and nonstandard ports are rejected.

## Activation trust boundary

A registration is marked `registered_not_activated`. It is deliberately not
inserted into the live outbound A2A client registry yet. Domain validation at
registration time alone does not defeat DNS rebinding or guarantee that every
resolved address is globally routable at connection time. A pinned-IP HTTPS transport has now been added in `agent-platform/src/a2a-safe-transport.ts`.
It resolves DNS for each request, rejects mixed/private/reserved IPv4 and IPv6
answers, pins the selected address at the HTTPS connection layer while retaining
TLS hostname verification, blocks redirects, and bounds request/response sizes.
The transport also bounds DNS resolution with the request deadline, supports
abort during DNS lookup, rejects the IPv6 IETF protocol-assignment block
(`2001::/23`) conservatively, and rejects compressed responses because the
transport does not implement decompression. Automated tests cover the address
policy and transport behavior; a live TLS session with an actual partner has not
been exercised.

`RemoteA2AService` reads tenant-scoped registry records for the catalog and
only accepts a record for delegation when both `enabled=true` and
`status=active`; tenant ID is always taken from the caller. New records remain
`registered_not_activated`. The administrator preflight endpoint
(`POST /v1/admin/a2a/agents/:id/preflight`) checks the registered endpoint
through the same pinned transport and persists a short-lived, digest-bound
proof. Because it changes registry state and revision, it is a POST operation.
A missing token, unreachable endpoint, invalid signed Agent Card, missing
pinned keys, a registered skill absent from the verified Agent Card, or invalid
callback ingress remains a blocker.

### Explicit activation protocol

- Registration records carry a monotonically increasing revision.
- A preflight result is persisted as a digest-bound snapshot with the exact
  configuration digest and timestamp.
- Activation requires the returned registration revision, preflight digest,
  and explicit `confirmActivation: true`.
- The preflight proof expires after 120 seconds. A changed endpoint, key,
  skill allowlist, credential reference, or credential value invalidates it.
- Initial registration inserts the encrypted record and its audit event in one
  PostgreSQL transaction. Concurrent attempts to register the same tenant/agent
  ID have one winner; an audit insert failure rolls the record insert back.
- Preflight, activation, update and removal use compare-and-swap writes. In
  PostgreSQL, each state change and its audit event commit in the same
  transaction. Concurrent activation attempts have one winner; replay and stale
  revisions are rejected.
- Updating a registration always disables it, clears its preflight proof and
  returns it to `registered_not_activated`. Removal is a versioned,
  auditable soft-delete.

Preflight readiness is not equivalent to proof that the counterparty will
honor mandate signatures. TOMAN verifies the counterparty's signed acceptance
for each submitted mandate and rejects the task if that proof is absent or
invalid. Activation enables delegation only after the operator explicitly
confirms the exact, fresh preflight proof. This does not manufacture a partner
connection or waive per-task mandate acceptance.

## API

- `GET /v1/admin/a2a/agents`
- `POST /v1/admin/a2a/agents`
- `GET /v1/admin/a2a/agents/:id`
- `POST /v1/admin/a2a/agents/:id/preflight` (records a short-lived proof)
- `POST /v1/admin/a2a/agents/:id/activate` (requires explicit confirmation)
- `PATCH /v1/admin/a2a/agents/:id`
- `DELETE /v1/admin/a2a/agents/:id`

The existing static registry and its outbound behavior are unchanged. Dynamic
records remain disabled until the explicit, audited activation protocol above
succeeds. Only records with both `enabled=true` and `status=active` are eligible
for delegation; the preflight itself never activates a connection.
