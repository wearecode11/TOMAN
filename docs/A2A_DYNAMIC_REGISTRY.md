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
resolved address is globally routable at connection time. Live activation
requires a pinned, revalidated outbound transport (including DNS resolution,
IPv4/IPv6 reserved-range checks, redirect denial and connection-time address
pinning). This fail-closed boundary prevents the new admin API from creating
an SSRF-capable outbound integration before that transport is implemented.

## API

- `GET /v1/admin/a2a/agents`
- `POST /v1/admin/a2a/agents`
- `GET /v1/admin/a2a/agents/:id`
- `PATCH /v1/admin/a2a/agents/:id`
- `DELETE /v1/admin/a2a/agents/:id`

The existing static registry and its outbound behavior are unchanged. Dynamic
records are configuration/catalog entries only until the connection-time
SSRF guard is completed and independently tested.
