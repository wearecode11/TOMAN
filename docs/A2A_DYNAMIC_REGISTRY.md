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
The transport has passed the Agent Platform test and type-check jobs on the
validated code revision. `RemoteA2AService` now reads tenant-scoped registry
records for the catalog and only accepts a record for delegation when both
`enabled=true` and `status=active`; tenant ID is always taken from the caller.
The admin registry API still cannot set either activation state, so new records
remain `registered_not_activated`. The activation gate stays closed until an
explicit activation workflow performs live preflight over this same transport
and verifies the counterparty card and mandate configuration. This keeps
registration separate from trust and prevents accidental activation.

## API

- `GET /v1/admin/a2a/agents`
- `POST /v1/admin/a2a/agents`
- `GET /v1/admin/a2a/agents/:id`
- `PATCH /v1/admin/a2a/agents/:id`
- `DELETE /v1/admin/a2a/agents/:id`

The existing static registry and its outbound behavior are unchanged. Dynamic
records are configuration/catalog entries only until the connection-time
SSRF guard is completed and independently tested.
