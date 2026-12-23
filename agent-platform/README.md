# TOMAN Agent Platform — initial Stage 8 service

This package is the first executable backend foundation for the TOMAN Agent Platform. It is an incremental development release, not a finished production legal agent or an autonomous government/banking service.

## Included in this release

- Authenticated REST API for listing specialist agents, sending chat requests, retrieving conversations, searching/ingesting legal sources and reviewing approval requests.
- Provider adapter for an OpenAI-compatible chat-completions API with explicit tool calling and bounded request timeouts.
- Central tool allowlist and specialist selection for legal research, contract drafting, tax/accounting preparation, commerce/logistics, dispute preparation and administrative workflows.
- Draft-only contract generation and approval-request creation. The approval endpoint records a human decision only; it does not execute a carrier booking, bank transfer, government filing, escrow release or blockchain transaction.
- Tenant-owned conversation and private approval records.
- PostgreSQL record storage with AES-256-GCM encrypted payloads, plus a non-persistent in-memory adapter for local development.
- Tenant legal-source registry with publication/effective dates, document status, issuing authority, HTTPS source reference and SHA-256 content digest. Only sources explicitly marked active by a principal with `legal:sources:verify` are returned in legal search.
- A2A v1.0 server endpoint and discovery card, using the official `@a2a-js/sdk` package.
- Optional inbound MCP Streamable HTTP server with bearer-token verification and per-tool scope checks.

## Not included yet

- No legal texts are automatically fetched from official sites; the corpus is empty until a qualified curator ingests and verifies sources. The registry does not currently crawl, parse, consolidate or monitor amendments automatically.
- No law library can truthfully be described as exhaustive or fully current yet.
- No external LLM provider is configured by default. Configure a verified OpenAI-compatible endpoint to enable chat.
- No outbound MCP client/discovery flow or A2A client/remote-agent delegation workflow is implemented in this initial service.
- A2A task storage currently uses the SDK's in-memory task store and is not durable across service restarts.
- No real government, tax, bank, carrier, inspector or arbitration-provider integration is connected.
- The Agent UI is a separate Vite client; file attachments, token streaming, rich artifact editor and production SSO host integration are still pending.
- No legal advice, legal opinion, binding signature, official filing or binding arbitral decision is produced by the model.

## Environment configuration

### Required for local REST chat

```dotenv
NODE_ENV=development
AGENT_HOST=127.0.0.1
AGENT_PORT=8790
AGENT_DEV_BEARER_TOKEN=replace-with-a-long-local-only-token
AGENT_DEV_TENANT_ID=local-development
AGENT_DEV_SUBJECT=local-user
AGENT_DEV_SCOPES=agent:chat agent:read legal:read legal:sources:write legal:sources:verify contracts:draft actions:request approval:read approval:decide tax:read commerce:read logistics:read disputes:read admin:read
AGENT_AI_BASE_URL=https://your-approved-provider.example/v1
AGENT_AI_API_KEY=secret-from-your-local-secret-manager
AGENT_AI_MODEL=your-chat-model
AGENT_AI_TIMEOUT_MS=45000
AGENT_CORS_ORIGINS=http://127.0.0.1:5182,http://localhost:5182
```

The example development bearer token is a local-only bootstrap mechanism. Never enable it in production or put it in a deployed client bundle.

### Production authentication and storage

```dotenv
NODE_ENV=production
AGENT_DATABASE_URL=postgresql://...
AGENT_DATA_ENCRYPTION_KEY=<32-byte-hex-key-from-a-secret-manager>
AGENT_JWKS_URL=https://identity.example/.well-known/jwks.json
AGENT_TOKEN_ISSUER=https://identity.example/
AGENT_TOKEN_AUDIENCE=https://agent-api.example.com
AGENT_PUBLIC_BASE_URL=https://agent-api.example.com
```

Production requires a HTTPS JWKS endpoint, issuer, audience, PostgreSQL and a 32-byte encryption key. The DB encryption key is currently supplied as one service secret; a production KMS envelope-encryption/key-rotation design is still required. Use separate database migration privileges and restricted runtime credentials.

### A2A and MCP

A2A discovery and authenticated RPC/HTTP+JSON routes are mounted when `AGENT_PUBLIC_BASE_URL` is set:
- Agent Card: `/.well-known/agent-card.json`
- JSON-RPC endpoint: `/a2a/rpc`
- HTTP+JSON endpoint: `/a2a`

MCP is mounted only when both values are configured:
- `AGENT_MCP_RESOURCE_URL`: canonical HTTPS resource URL, e.g. `https://agent-api.example.com/mcp`.
- `AGENT_OAUTH_METADATA_JSON`: JSON Authorization Server metadata for the identity provider used to issue audience-bound, expiring MCP access tokens.

The MCP JWT audience must match the configured resource URL. The MCP bearer verifier validates signature, issuer, audience and expiry via the same JWKS authenticator. The configured OAuth metadata describes the existing authorization server; this package does not implement a new OAuth authorization server.

## Database migration

Apply `migrations/001_agent_platform.sql` before production runtime. The application currently also ensures the tables exist on startup for initial development. Use a migration role for schema changes; the runtime DB role should have only required SELECT/INSERT/UPDATE privileges.

## Run locally

```sh
cd agent-platform
npm install
npm test
npm run typecheck
npm start
```

Default development listener: `http://127.0.0.1:8790`.

## Main routes

- `GET /healthz`
- `GET /v1/agents` — `agent:read`
- `POST /v1/agent/chat` — `agent:chat`
- `GET /v1/conversations/:id` — `agent:read`
- `GET /v1/approvals` — `approval:read`
- `POST /v1/approvals/:id/approve` and `/reject` — `approval:decide`
- `GET /v1/legal/sources/search?q=...` — `legal:read`
- `POST /v1/legal/sources` — `legal:sources:write`; marking a source active additionally requires `legal:sources:verify`

Every route requires a bearer token. Legal source search only queries this tenant's curated registry. A missing result means the current tenant corpus does not contain a matching approved record; it does not mean no law exists.

## Security model and known limitations

- API credentials are server-side environment secrets, not UI input fields.
- Tool execution is allowlisted and scope-checked. Model-supplied tool arguments are parsed and validated before execution.
- Retrieved content is untrusted data and cannot grant tools or scopes.
- External action requests create approval records. An approval does not execute the action. A future executor must re-check current permissions and exact parameters and require a transaction-specific wallet/authorized-service signature.
- Conversation records are scoped by tenant and user. The curated legal corpus is shared within a tenant. Private counterparty evidence and strategy are not shared by the default conversation API.
- The initial in-memory storage mode is for development only; production startup requires PostgreSQL.
- In-memory A2A tasks are not durable. Production A2A task persistence and push-notification storage need to be implemented before relying on long-running delegated tasks.
- Add a production KMS, key rotation, TLS ingress, WAF, shared rate limiter, immutable audit export, backups, retention/deletion workflow, malware scanning for future uploads, SSO integration and threat-model review before handling real legal/evidence material.
- Independent security audit and qualified jurisdictional legal review remain required.
