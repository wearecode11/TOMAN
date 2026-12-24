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

## Important activation limitation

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
transport does not implement decompression. The most recent transport hardening
is awaiting its CI run.

`RemoteA2AService` reads tenant-scoped registry records for the catalog and
only accepts a record for delegation when both `enabled=true` and
`status=active`; tenant ID is always taken from the caller. New records remain
`registered_not_activated`. A new read-only administrator preflight endpoint
(`GET /v1/admin/a2a/agents/:id/preflight`) checks the registered endpoint
through the same pinned transport without changing either activation field.
A missing token, unreachable endpoint, invalid signed Agent Card, missing
pinned keys or invalid callback ingress remains a blocker.

Preflight readiness is not equivalent to proof that the counterparty will
honor mandate signatures. TOMAN verifies the counterparty's signed acceptance
for each submitted mandate and rejects the task if that proof is absent or
invalid. No endpoint currently activates a dynamic registration: the
activation gate remains deliberately closed until an explicit trust-approval
flow can bind a fresh preflight result to the exact registration revision and
record an auditable operator approval. This keeps registration, reachability,
cryptographic verification and operational trust as separate states.

## API

- `GET /v1/admin/a2a/agents`
- `POST /v1/admin/a2a/agents`
- `GET /v1/admin/a2a/agents/:id`
- `GET /v1/admin/a2a/agents/:id/preflight` (read-only; never activates)
- `PATCH /v1/admin/a2a/agents/:id`
- `DELETE /v1/admin/a2a/agents/:id`

The existing static registry and its outbound behavior are unchanged. Dynamic
records remain configuration/catalog entries until the separate, audited trust-
approval flow is implemented; the read-only preflight and pinned transport do
not activate them.
