# TOMAN Agent Platform — initial Stage 8 service

This package is the first executable backend foundation for the TOMAN Agent Platform. It is an incremental development release, not a finished production legal agent or an autonomous government/banking service.

## Included in this release

- Authenticated REST API and a Server-Sent Events (SSE) chat route for listing specialist agents, sending normal or streaming chat requests, retrieving conversations, searching/ingesting legal sources and reviewing approval requests.
- OpenAI-compatible chat-completions provider with tool calling, SSE text/tool-call streaming, bounded timeouts, an ordered provider registry, and opt-in transient-error failover. Provider credentials are resolved only from server-side environment-variable references.
- Central tool allowlist and specialist selection for legal research, contract drafting, tax/accounting preparation, commerce/logistics, dispute preparation and administrative workflows. Selected specialists run as separate parallel model calls with isolated no-tool prompts; their reports are handed to the coordinator as untrusted analytical context and surfaced in the response/UI.
- Draft-only contract and general-document generation (letters, memos, reports, checklists, commercial offers, invoice drafts and meeting minutes). Generated Markdown artifacts are private per-user records encrypted in PostgreSQL at rest and retrievable through a scoped API. Approval-request creation records a human decision only; it does not execute a carrier booking, bank transfer, government filing, escrow release or blockchain transaction.
- Private conversation attachments: PDF text extraction and UTF-8 TXT/Markdown/CSV/JSON extraction, file SHA-256, 8 MiB per file, five files per chat request and 100,000 extracted characters total. Original bytes and extracted text are stored inside the encrypted record payload. Scanned PDFs return `no_text` and require OCR/manual review; DOCX, image uploads and OCR are not supported in this initial version.
- Tenant-owned conversation, private approval records and persistent workflow plans with ordered steps, dependencies, revision history, pause/resume/cancel and owner-reported progress. Workflow mutations use revision compare-and-swap; PostgreSQL commits the encrypted record update and audit event in one transaction. Approved execution Jobs can be bound to a workflow step and their state/result digest is projected back with retry-safe reconciliation.
- Durable PostgreSQL execution queue with AES-256-GCM encrypted job payloads/results, idempotency constraints, atomic `FOR UPDATE SKIP LOCKED` claims, expiring worker leases/heartbeats, bounded retries and dead-letter states. Local development uses a non-durable in-memory queue.
- PostgreSQL record storage with AES-256-GCM encrypted payloads, plus a non-persistent in-memory adapter for local development.
- Tenant legal-source registry with publication/effective dates, document status, issuing authority, HTTPS source reference and SHA-256 content digest. Only sources explicitly marked active by a principal with `legal:sources:verify` are returned in legal search.
- A2A v1.0 server endpoint and discovery card, using the official `@a2a-js/sdk` package.
- Optional inbound MCP Streamable HTTP server with bearer-token verification and per-tool scope checks.

## Not included yet

- No legal texts are automatically fetched from official sites; the corpus is empty until a qualified curator ingests and verifies sources. The registry does not currently crawl, parse, consolidate or monitor amendments automatically.
- No law library can truthfully be described as exhaustive or fully current yet.
- No external LLM provider or credentials are configured by default. A single OpenAI-compatible provider remains supported; up to five ordered providers can be registered through `AGENT_AI_PROVIDERS_JSON`, with API keys resolved from named environment variables. Automatic failover is disabled unless `AGENT_AI_ALLOW_PROVIDER_FAILOVER=true` is set by an administrator. Per-data-classification routing, model evaluation and provider-specific contractual/privacy controls are not implemented.
- Outbound MCP client and A2A delegation client foundations are implemented for administrator-registered integrations. MCP execution is read-only-only; A2A task submission requires explicit per-request data-sharing consent. No external partner is preconfigured or connected.
- A2A inbound task records use the tenant/user-scoped AgentStore adapter; they persist in PostgreSQL mode and use the development memory adapter locally.
- No real government, tax, bank, carrier, inspector or arbitration-provider integration is connected. No external `ActionExecutor` is registered in the repository runtime; dispatch therefore fails closed with `EXECUTOR_NOT_CONFIGURED` until an audited server-side adapter is added.
- Approval dispatch and worker infrastructure are implemented, but worker execution is disabled by default. An embedding server must pass code-registered `ActionExecutor` implementations to `createAgentPlatform(env, executors)` and enable the worker pool. The stock `src/server.ts` entrypoint currently registers no external executor.
- The Agent UI is a separate Vite client with a Persian ChatGPT-style conversational workspace, SSE token streaming, supported document attachments, specialist reports, citations and downloadable private Markdown artifacts. A full rich artifact editor/version compare and production SSO host integration are still pending.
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
AGENT_DEV_SCOPES=agent:chat agent:read legal:read legal:sources:write legal:sources:verify contracts:draft documents:draft actions:request approval:read approval:decide actions:execute execution:read workflow:create workflow:read workflow:write tax:read commerce:read commerce:request logistics:read disputes:read admin:read
AGENT_AI_BASE_URL=https://your-approved-provider.example/v1
AGENT_AI_API_KEY=secret-from-your-local-secret-manager
AGENT_AI_MODEL=your-chat-model
AGENT_AI_TIMEOUT_MS=45000
# Worker execution remains disabled until audited ActionExecutor adapters are registered in server code.
AGENT_WORKER_ENABLED=false
AGENT_WORKER_CONCURRENCY=2
AGENT_WORKER_LEASE_MS=30000
AGENT_WORKER_POLL_MS=1000
# Optional multi-provider registry (alternative to the single-provider variables above):
# AGENT_AI_PROVIDERS_JSON=[{"id":"primary","baseUrl":"https://primary.example/v1","apiKeyEnv":"AGENT_AI_PRIMARY_KEY","model":"primary-model"},{"id":"backup","baseUrl":"https://backup.example/v1","apiKeyEnv":"AGENT_AI_BACKUP_KEY","model":"backup-model"}]
# AGENT_AI_PRIMARY_KEY=inject-from-secret-manager
# AGENT_AI_BACKUP_KEY=inject-from-secret-manager
# AGENT_AI_ALLOW_PROVIDER_FAILOVER=true  # explicit opt-in; forwards prompts to the next registered provider only for retryable failures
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
AGENT_TOKEN_MAX_AGE_SECONDS=3600
AGENT_PUBLIC_BASE_URL=https://agent-api.example.com
```

Production requires a HTTPS JWKS endpoint, issuer, audience, PostgreSQL and a 32-byte encryption key. JWT access tokens must include both `iat` and `exp`; the verifier rejects tokens older than `AGENT_TOKEN_MAX_AGE_SECONDS` (default 3,600 seconds, configurable from 60 to 86,400 seconds), in addition to normal issuer, audience, signature and expiry checks. The DB encryption key is currently supplied as one service secret; a production KMS envelope-encryption/key-rotation design is still required. Use separate database migration privileges and restricted runtime credentials.

### A2A and MCP

Current provisional deployment hostname and production acceptance checklist: [TOMAN MCP deployment runbook](../docs/TOMAN_MCP_DEPLOYMENT.md). Current MCP resource: `https://toman.uptobox.online/mcp`. Owner-key challenge and browser signing boundary: [A2A owner-signing handoff](../docs/A2A_OWNER_SIGNING_HANDOFF.md).

A2A discovery and authenticated RPC/HTTP+JSON routes are mounted when `AGENT_PUBLIC_BASE_URL` is set:
- Agent Card: `/.well-known/agent-card.json`
- JSON-RPC endpoint: `/a2a/rpc`
- HTTP+JSON endpoint: `/a2a`

Before a live outbound partner is used, call the authenticated `GET /v1/integrations/a2a/:id/preflight` route with `a2a:read`. It performs a real Agent Card fetch without submitting a task and fails readiness unless the server-side bearer credential, pinned signed Agent Card key and mandatory pinned mandate-acceptance key are configured and verified. Callback ingress is checked separately; when it is absent, polling remains the fallback. See [the live partner preflight and acceptance protocol](../docs/A2A_OWNER_SIGNING_HANDOFF.md#live-partner-preflight).

MCP is mounted when either `AGENT_MCP_RESOURCE_URL` or `AGENT_OAUTH_METADATA_JSON` is set; both are then required and startup validates them. The MCP resource URL must be a canonical HTTPS URL ending in `/mcp`, for example `https://agent-api.example.com/mcp`. The external Authorization Server metadata must advertise its issuer, authorization endpoint, token endpoint, PKCE `S256`, supported token endpoint client-auth methods, and either Client ID Metadata Documents (CIMD), Dynamic Client Registration (DCR), or an explicitly administrator-enabled preconfigured client.

For production, configure all of the following against the same identity provider:
```dotenv
AGENT_PUBLIC_BASE_URL=https://toman.uptobox.online
AGENT_MCP_RESOURCE_URL=https://toman.uptobox.online/mcp
AGENT_TOKEN_ISSUER=https://identity.example.com/
AGENT_TOKEN_AUDIENCE=https://toman.uptobox.online/mcp
AGENT_JWKS_URL=https://identity.example.com/.well-known/jwks.json
AGENT_OAUTH_METADATA_JSON={"issuer":"https://identity.example.com/","authorization_endpoint":"https://identity.example.com/authorize","token_endpoint":"https://identity.example.com/token","code_challenge_methods_supported":["S256"],"token_endpoint_auth_methods_supported":["none","private_key_jwt"],"client_id_metadata_document_supported":true}
```
The current provisional public host for TOMAN is `https://toman.uptobox.online`; the MCP resource is therefore `https://toman.uptobox.online/mcp`. The hostname is intentionally centralized in environment configuration so it can be replaced later without changing the MCP tool implementation. Do not enable production MCP until DNS resolves to the deployed service, TLS is valid, and the OAuth issuer/JWKS are live and verified.

The JSON above is a configuration shape only; replace the example issuer/endpoints with the real provider's published metadata. The Authorization Server must echo the `resource` parameter in both authorization and token requests and copy it into the access-token audience. The token must contain the exact MCP resource audience, a valid issuer and the per-user scopes granted by the identity provider. The MCP verifier uses the same JWKS/issuer/audience authenticator as the REST API; no second trust store or user-supplied tenant ID is accepted. Set `authorization_response_iss_parameter_supported=true` only if the IdP returns the exact `iss` issuer value on every successful and error authorization response; otherwise leave that field absent and register the ChatGPT callback URI shown by the host. Do not set `AGENT_OAUTH_PRECONFIGURED_CLIENT=true` unless an administrator has actually registered the ChatGPT client with the identity provider.

The configured OAuth metadata describes an existing Authorization Server; this package does not implement a new OAuth Authorization Server, issue tokens or create ChatGPT credentials. OAuth discovery metadata is public, but every MCP request and tool call is bearer-authenticated. Production endpoints must use HTTPS. The default development bearer token is disabled in production.

The MCP server exposes:
- `get_profile`: a stable opaque profile ID scoped to the authenticated tenant/user (no name, email or other PII).
- `toman_agent_chat`: a direct route into TOMAN's existing multi-agent coordinator.
- The allowlisted platform tools for legal search, drafts, workflows and configured read-only integrations.
- `commerce_purchase_request`: records the exact merchant/product reference, quantity, asset and maximum total as a pending approval; it does not fetch a live quote, verify stock, place an order or pay.
- `toman_approval_status` and `toman_approval_decide`: view and decide an exact digest-bound request. Approval alone never dispatches it.
- `toman_approval_dispatch`: advertised only when a Worker pool and server-registered executors exist; it additionally requires an explicit confirmation phrase, exact approved digest and, for purchase, `commerce:execute`.

Each tool publishes its OAuth scope requirements and risk annotations. Missing scopes return an MCP `www-authenticate` challenge so a compatible client can request additional permission. Read-only tools are annotated read-only; approval and dispatch tools are not. TOMAN checks the scope again on the server for every call.

To connect this server to ChatGPT, deploy the MCP endpoint to a public HTTPS host, configure the OAuth Authorization Server as above, register the ChatGPT OAuth client at that IdP (or enable CIMD/DCR there), and add the MCP server URL ending in `/mcp` to the ChatGPT connector/app configuration supported by the target ChatGPT workspace. Other MCP-compatible assistants can use the same endpoint. Merely adding the code or setting a URL in this repository does not connect ChatGPT: public deployment, real IdP client registration, token scopes and the host-side connector setup remain external steps.

No live merchant catalog, pricing, inventory, carrier, bank, tax or payment adapter is registered in the stock server. There is no default ActionExecutor and the Worker pool is disabled by default. Purchase requests therefore remain pending approvals; there is no real purchase or token transfer yet.

### Outbound MCP connections

External MCP servers are registered by the tenant/platform administrator through `AGENT_REMOTE_MCP_REGISTRY_JSON`. Each entry includes an ID, tenant ID, HTTPS endpoint, token environment-variable reference, allowlisted tool names and enabled state. The bearer token is stored under the referenced secret variable (for example `AGENT_REMOTE_MCP_TOKEN_COMPANY_KNOWLEDGE`) or injected from a secret manager; it is never stored in the JSON registry or returned by the API.

Routes:
- `GET /v1/integrations/mcp` — `mcp:read`
- `GET /v1/integrations/mcp/:id/tools` — `mcp:read`
- `POST /v1/integrations/mcp/:id/tools/:toolName/call` — `mcp:call`

Only tools present in the integration allowlist and explicitly annotated by the live MCP server with `readOnlyHint=true` and without `destructiveHint=true` can run in this first release. Write/destructive MCP calls are rejected until a transaction-specific approval and authorized-executor path exists. Remote descriptions and results are untrusted data. The server enforces tenant scoping, HTTPS (except localhost development), same-origin redirect policy and audit logging.

Example (development only):
```dotenv
AGENT_REMOTE_MCP_REGISTRY_JSON=[{"id":"company-knowledge","tenantId":"local-development","name":"Company Knowledge","url":"https://mcp.example.com/mcp","tokenEnv":"AGENT_REMOTE_MCP_TOKEN_COMPANY_KNOWLEDGE","allowedTools":["search_policies","lookup_vendor"],"enabled":true}]
AGENT_REMOTE_MCP_TOKEN_COMPANY_KNOWLEDGE=inject-from-secret-manager
```

### Outbound A2A agent delegation

External A2A agents are registered in `AGENT_REMOTE_A2A_REGISTRY_JSON`. Each entry includes an ID, tenant, agent base URL, a token environment-variable reference, enabled state and allowed skill IDs. An optional `agentCardVerificationPublicKeyJwk` independently pins the Agent Card signing key; setting `agentCardSignatureRequired=true` fails closed if a valid ES256/JWS Agent Card is not returned. The verifier uses the pinned key only, requires a matching declared `supportedInterfaces[].url`, and never fetches a key from the remote `jku`. A pinned counterparty P-256 key verifies a task-bound, single-use signed accept/reject decision that covers the tenant, owner, integration ID, exact endpoint, task digest, mandate digest, owner mandate signature digest and a five-minute server nonce. If acceptance is required and missing, expired, rejected or invalid, TOMAN stores no task output and does not configure Push; it attempts remote cancellation but does not claim cancellation succeeded unless the remote service confirms it. The A2A Agent Card is retrieved from the configured endpoint; an explicitly requested skill must also exist in the remote card.

Routes:
- `GET /v1/integrations/a2a` — `a2a:read`
- `GET /v1/integrations/a2a/:id/preflight` — `a2a:read`; performs a live readiness check without submitting a task.
- `GET /v1/integrations/a2a/mandate-keys/active` — `a2a:read`.
- `POST /v1/integrations/a2a/mandate-keys/challenge` and `POST /v1/integrations/a2a/mandate-keys/register` — enroll the initial browser-owned P-256 key.
- `POST /v1/integrations/a2a/mandate-keys/rotate/challenge` and `POST /v1/integrations/a2a/mandate-keys/rotate` — rotate it using proofs from both old and new keys.
- `POST /v1/integrations/a2a/:id/tasks` — `a2a:delegate`.
- `GET /v1/integrations/a2a/submission-attempts/:attemptId` — inspect an ambiguous outbound submission.

Every delegation must include `confirmExternalDataSharing: true`; this confirms that the current task text is being sent to the named external agent. Do not send private counterparty strategy, personal data or legal evidence unless the user has authority and has explicitly approved that exact disclosure. The remote agent's result is marked as untrusted. A2A task submission does not grant the remote agent access to TOMAN APIs, conversations or files. The server uses an origin-bound authenticated fetch, blocks cross-origin requests/redirects and records an audit digest.

Example (development only):
```dotenv
AGENT_REMOTE_A2A_REGISTRY_JSON=[{"id":"contract-reviewer","tenantId":"local-development","name":"External Contract Reviewer","baseUrl":"https://agent.example.com","tokenEnv":"AGENT_REMOTE_A2A_TOKEN_REVIEWER","enabled":true,"allowedSkills":["contract-review"]}]
AGENT_REMOTE_A2A_TOKEN_REVIEWER=inject-from-secret-manager
```

These integrations are disabled unless explicitly registered and the relevant token is configured. No external MCP or A2A partner is preconfigured or connected in the repository.

## Database migration

Apply `migrations/001_agent_platform.sql`, `migrations/002_agent_execution.sql` and `migrations/003_workflow_revision_cas.sql` before production runtime. Migration 003 adds nullable revision metadata; existing encrypted workflow records are backfilled lazily from their decrypted `revision` field. The application currently also ensures the tables exist on startup for initial development. Use a migration role for schema changes; the runtime DB role should have only required SELECT/INSERT/UPDATE privileges. `toman_agent_jobs` stores only operational metadata in clear text; encrypted payload/result blobs use the same AES-256-GCM key configuration as AgentStore.

## Run locally

```sh
cd agent-platform
npm install
npm test
npm run test:postgres # requires TEST_DATABASE_URL pointing to an isolated PostgreSQL database
npm run typecheck
npm start
```

Default development listener: `http://127.0.0.1:8790`.

## Main routes

- `GET /healthz`
- `GET /v1/agents` — `agent:read`
- `POST /v1/agent/chat` — `agent:chat`, JSON response.
- `POST /v1/agent/chat/stream` — `agent:chat`, SSE events: `meta` (conversation ID), `delta` (incremental text), `complete` (full structured result), `error` (safe error code).
- `POST /v1/workflows` — `workflow:create`, saves a draft workflow plan; no action is executed.
- `GET /v1/workflows` and `GET /v1/workflows/:id` — `workflow:read`, owner/tenant-scoped records.
- `POST /v1/workflows/:id/activate`, `/pause`, `/resume`, `/cancel` — `workflow:write`.
- `PATCH /v1/workflows/:id/steps/:stepId` — `workflow:write`, advances a step's tracking state after dependency checks.
- `POST /v1/workflows/:id/steps/:stepId/dispatch` — `workflow:write` + `actions:execute`, binds an approved external-action Job to that step; Worker must be enabled.
- `POST /v1/workflows/:id/steps/:stepId/compensation` — `workflow:write` + `actions:request`, creates a separate pending approval for a provider-specific compensating action after a successful original execution; it never sends the reversal.
- `POST /v1/workflows/:id/steps/:stepId/compensation/dispatch` — `workflow:write` + `actions:execute`, queues that separately approved compensation; Worker and a matching audited executor are still required.
- `GET /v1/notifications?limit=...&unreadOnly=true` — `notifications:read`, owner-scoped in-app workflow notification inbox.
- `POST /v1/notifications/:id/read` — `notifications:write`, marks an owner-scoped notification read.
- `GET /v1/conversations/:id` — `agent:read`
- `GET /v1/artifacts/:id` — `artifacts:read`, private to the authenticated tenant/user
- `POST /v1/conversations/:id/attachments?fileName=...` — `attachments:write`, raw `application/octet-stream` body and `x-file-mime` header
- `GET /v1/conversations/:id/attachments` — `attachments:read`
- `GET /v1/approvals` — `approval:read`
- `POST /v1/approvals/:id/approve` and `/reject` — `approval:decide`; approval alone never executes an action.
- `POST /v1/approvals/:id/dispatch` — `actions:execute`, queues a still-valid approved record for a server-registered executor; requires an enabled Worker pool.
- `GET /v1/execution/jobs/:id` and `GET /v1/execution/capabilities` — `execution:read`, owner-scoped job status/capability metadata.
- `GET /v1/legal/sources/search?q=...` — `legal:read`
- `POST /v1/legal/sources` — `legal:sources:write`; marking a source active additionally requires `legal:sources:verify`

Workflow plans can also be created from chat through the `workflow_plan_create` tool and queried with `workflow_get`. A successful execution Job records its status and result digest on the linked WorkflowStep but does not automatically complete the step; `completed_reported` still requires explicit owner review/confirmation and is not independent proof of a real-world outcome. A step waiting for approval cannot be marked complete through the workflow API.

Every route requires a bearer token. Legal source search only queries this tenant's curated registry. A missing result means the current tenant corpus does not contain a matching approved record; it does not mean no law exists.

The streaming endpoint sends actual provider text deltas as they arrive. If a configured provider does not implement streaming, the server emits its completed response as one delta. Ordered provider failover is available only when explicitly enabled; a streaming request never switches providers after any text has been emitted.

## Durable execution queue and Execution Gateway

The approval path has three separate operations: (1) a principal creates an approval request, (2) a principal with `approval:decide` approves the exact persisted request, and (3) a principal with `actions:execute` explicitly dispatches it. Dispatch is rejected if the approval is pending/rejected/expired or if no matching server-registered executor exists. The approval digest binds its tenant, owner, tool name, risk, parameters, decision and expiry; the worker recomputes this digest immediately before calling the adapter.

The queue uses PostgreSQL in production and encrypts job payload/result JSON with AES-256-GCM. Unique `(tenant, owner, job type, idempotency key)` constraints prevent duplicate enqueue; `SKIP LOCKED` claims, worker leases, heartbeats and lease expiry support multi-worker processing/recovery. Delivery remains **at least once**, not exactly once. Every `ActionExecutor` must declare a destination-enforced idempotency namespace/retention window and implement a read-only `lookup()` by the exact stable SHA-256 destination key that `execute()` receives. A confirmed destination completion is returned without resubmission; pending operations are retried without resubmission; unknown outcomes fail closed; a new submission is allowed only after an authoritative `not_found` within the destination's guaranteed key-retention window. A lookup outage is retried without sending the operation. This protects the crash-after-provider-commit/before-database-commit boundary only when the destination actually honors its idempotency key and lookup semantics. Only explicitly typed `RetryableExecutionError` failures are retried with bounded exponential delay; unknown execution errors fail closed. Exhausted retries enter `dead` state. Job/audit APIs expose status without exposing secrets. See [the adapter idempotency contract](../docs/AGENT_EXECUTOR_IDEMPOTENCY.md).

Workflow mutations now use revision CAS. PostgreSQL updates the encrypted workflow payload, advances `record_revision`, and appends the corresponding audit event in one database transaction. Concurrent stale writes receive HTTP `409 WORKFLOW_REVISION_CONFLICT` instead of silently overwriting one another. The in-memory adapter provides the same compare-and-swap behavior for tests/development.

Workflow dispatch uses the linked approval ID and a workflow/step binding stored in the encrypted job payload. The worker CAS-persists the `running` snapshot before calling the external adapter. If a pause/cancel wins before that start fence, the action is not sent. Job state transitions are synchronized with the linked step; workflow reads reconcile from the authoritative job row if a worker stops after updating the queue but before updating the workflow record. Only a result digest is copied into the workflow; the full result stays in the encrypted Job row.

Worker execution is off by default. `AGENT_WORKER_ENABLED=true` requires at least one executor registered in code using `createAgentPlatform(env, executors)`; the stock main entrypoint intentionally registers none. The repository currently ships no real bank, government, tax, carrier, arbitration or blockchain executor. Until an audited adapter is registered and its required signature/consent checks are implemented, dispatch is blocked: with the stock server the Worker is disabled (`EXECUTION_WORKER_DISABLED`), and if a Worker is enabled without a matching adapter the gateway returns `EXECUTOR_NOT_CONFIGURED`. Nothing external is sent.

## Document attachments

The UI uploads supported files as raw `application/octet-stream` bytes to the conversation-specific endpoint. The server validates the extension/MIME combination, size and PDF signature, extracts text, computes SHA-256 and stores the original bytes plus extracted text in the tenant/user-scoped attachment record. In PostgreSQL mode the entire record is encrypted with AES-256-GCM. Chat requests may reference up to five IDs, and the server verifies that every attachment belongs to the authenticated tenant/user and same conversation before adding its bounded extracted text to model context. Document contents are explicitly treated as untrusted data.

Supported initial formats: PDF (selectable text only), TXT, Markdown, CSV and JSON. Limits: 8 MiB per file, 40 PDF pages, 80,000 extracted characters per file and 100,000 total characters per chat request. A scanned PDF with no selectable text is retained but marked `no_text`; no OCR is run. DOCX, spreadsheets, image files, malware scanning and automatic document classification are not implemented. Before production uploads, add antivirus/quarantine scanning, object-storage lifecycle policies, malware sandboxing, retention/deletion controls, quota/rate limits and a reviewed PDF parser isolation strategy.

## Specialist orchestration

The orchestrator uses keyword/scope-based specialist selection (maximum three workers). Each selected specialist receives an independent no-tools model call; reports are length-limited, audit-logged, and delivered to the coordinator as untrusted analysis. The coordinator remains responsible for source verification, tool execution, approvals and final synthesis. This first selector is rule-based and must be expanded/evaluated against real multilingual request datasets before production.

## Private artifacts

Contract and document draft tools return draft-only Markdown. The orchestrator validates the tool result, computes a SHA-256 digest and stores it in the tenant/user-scoped `artifact` record collection. In PostgreSQL mode the JSON payload (including content) is encrypted with AES-256-GCM. The API returns artifact metadata in the chat response and exposes the full text only through `GET /v1/artifacts/:id` after `artifacts:read` permission. The browser uses that endpoint to download a Markdown file; it does not render generated Markdown as trusted HTML. An artifact remains a draft and must be reviewed before signature, submission or issuance.

## Security model and known limitations

- API credentials are server-side environment secrets, not UI input fields.
- Tool execution is allowlisted and scope-checked. Model-supplied tool arguments are parsed and validated before execution.
- Retrieved content is untrusted data and cannot grant tools or scopes.
- External action requests create approval records. Approval does not itself execute an action. A durable PostgreSQL queue, lease-based Worker pool and approval-bound Execution Gateway now exist. No external executor is registered by default; dispatch fails closed until an audited server-side adapter exists. Adapters must re-check current permissions and exact immutable parameters, honor approval expiry, use job idempotency keys and require transaction-specific wallet/authorized-service signatures.
- Conversation records are scoped by tenant and user. The curated legal corpus is shared within a tenant. Private counterparty evidence and strategy are not shared by the default conversation API.
- The initial in-memory AgentStore and JobQueue modes are for development only; production startup requires PostgreSQL. Job delivery is at least once; adapter idempotency is mandatory.
- In-memory A2A task storage is not durable. Outbound task records and authenticated remote A2A task callbacks use encrypted AgentStore records in PostgreSQL mode. The workflow notification inbox is durable and in-app only; it is not an email/mobile-push transport.
- Add a production KMS/key rotation, TLS ingress, WAF, shared rate limiter, immutable audit export, backups, retention/deletion workflow, malware scanning for future uploads, SSO integration and threat-model review before handling real legal/evidence material. Add reviewed idempotent adapters and incident/reconciliation runbooks before enabling live execution.
- Independent security audit and qualified jurisdictional legal review remain required.


### PostgreSQL integration and destination-side idempotency

GitHub Actions runs the PostgreSQL integration suite against a real PostgreSQL 16 service. It exercises encrypted job payload/result persistence, enqueue deduplication and payload-conflict rejection, owner/tenant isolation, concurrent `SKIP LOCKED` claims, lease expiry/reclaim and stale-worker rejection. It also races two independent AgentStore pools on one WorkflowRecord revision and verifies that the winning transaction alone persists its linked notification and audit event. The notification and linked compensation approval are stored as AES-256-GCM encrypted AgentStore records; no separate notification plaintext table is introduced. Set `TEST_DATABASE_URL` to an isolated test database to run it locally.

The Execution Gateway now refuses adapters that do not declare a destination-enforced idempotency contract and a reconciliation lookup. This is a mandatory adapter interface, not proof that a future provider implements its promise: each bank, government, tax, carrier, arbitration and blockchain adapter still requires a provider-specific review, sandbox/evidence tests and operational approval. No real external executor is registered or connected in this repository.


Workflow pause/cancel semantics are bounded by the execution start fence. A queued Job will not call its adapter if the workflow is paused or cancelled before the worker records its `running` snapshot. Once that CAS start fence has committed, the external operation is considered in flight and cannot be assumed cancellable; cancellation is rejected while a linked execution is running. Pause may be recorded during an in-flight operation, but it does not reverse or guarantee cancellation of that already-started destination action. Always reconcile the Job result before deciding the next workflow step.


### Per-step retry policy, compensating actions and owner notification inbox

Each WorkflowStep persists its own bounded retry policy: `maxAttempts` (1–10), `initialDelayMs` (250–60,000) and `maxDelayMs` (at least the initial delay and at most 300,000). The policy is copied into the encrypted Execution Job payload and sets the queue's maximum attempt count. Typed transient failures use exponential backoff capped by `maxDelayMs`; permanent/unknown errors fail closed. Existing workflows without this field receive the conservative default policy (5 attempts, 1 second initial delay, 5 minute cap) when read.

A compensating operation is never inferred from the original action and is never executed automatically. The owner must first have a successful original Job, then request a new compensation approval with an explicit server-side executor tool name, exact provider parameters and reason. WorkflowRecord, the new pending approval and its in-app notification are committed in one revision-CAS transaction. A principal with `approval:decide` must separately approve that compensation; only then may a principal with `actions:execute` dispatch it to a registered server adapter. The compensation Job uses a distinct destination idempotency key and is bound to the original workflow step, original Job ID and original result digest. The adapter must independently verify that the requested reverse operation is supported by the destination. A refund, bank reversal, shipment cancellation or blockchain reversal is not assumed to be possible or successful merely because a compensation request exists.

Workflow notifications are stored as owner/tenant-scoped encrypted AgentStore records and inserted in the same PostgreSQL transaction as the WorkflowRecord revision and audit event. The Persian Agent UI includes an in-app notification inbox, workflow deep-link/status view and read/unread controls. This does not send email, mobile push or webhooks. Notifications report adapter/job status, not independent proof of a real-world outcome.


## Remote A2A task lifecycle

- Each successful outbound A2A delegation is stored as an owner/tenant-scoped `remote-a2a-delegation` record through the AgentStore. With PostgreSQL, the record uses the same AES-256-GCM encrypted storage path as other AgentStore records.
- The record keeps the integration and remote task/context identifiers, status, timestamps, bounded text output, explicit sharing-consent marker and SHA-256 digest of the submitted task. The raw prompt is not copied into the delegation record. Returned remote text is always marked as untrusted external-agent content.
- `GET /v1/integrations/a2a/tasks` lists the caller's recent delegations; `GET /v1/integrations/a2a/tasks/:delegationId` reads one. `POST .../:delegationId/refresh` calls A2A `GetTask` and persists the current remote status/output, allowing recovery after the original request or browser session ends.
- `POST .../:delegationId/cancel` calls A2A `CancelTask` only when the caller has the separate `a2a:cancel` scope, explicitly submits `confirmRemoteCancellation: true`, owns the delegation, and the last known task status is submitted/working/input-required. Terminal tasks and message-only responses cannot be cancelled.
- SDK methods: `listRemoteA2ATasks`, `getRemoteA2ATask`, `refreshRemoteA2ATask` and `cancelRemoteA2ATask`.

- Outbound transport is pinned to the configured HTTPS origin, injects the partner Bearer token only for that origin, rejects redirects and uses a 30-second deadline. It never automatically retries an ambiguous `SendMessage`.
- Every outbound send has an encrypted, tenant/owner-scoped `remote-a2a-submission-attempt` record keyed by the single-use mandate nonce. A timeout returns `REMOTE_A2A_SUBMISSION_OUTCOME_UNKNOWN` with the attempt ID; read it using `GET /v1/integrations/a2a/submission-attempts/:attemptId`. The journal records `submission_unknown`, `remote_responded` or `submitted`, plus a stable A2A message ID and task/mandate digests. This is durable ambiguity tracking, not exactly-once delivery: automatic recovery requires the partner to support message-ID deduplication or authoritative lookup.

**Push callback delivery and security:** when the remote Agent Card declares `capabilities.pushNotifications=true` and `AGENT_PUBLIC_BASE_URL` is configured, TOMAN registers the standard A2A `CreateTaskPushNotificationConfig` for that task. Each task receives an opaque callback URL plus a fresh 256-bit Bearer credential. The remote agent receives that credential only in the A2A push configuration's `authentication` object; TOMAN stores only its SHA-256 hash in an encrypted system callback-route record. Callback routes are bound to one tenant, owner, integration and remote task ID. The receiver accepts only known A2A task/status/artifact event shapes, rejects a mismatched task ID, enforces the mandate expiry, caps output, and never starts a TOMAN action from callback content.

The callback payload is treated as untrusted. Its canonical JSON digest is the durable deduplication key; identical deliveries are committed once. Status events with an older timestamp than the latest accepted status are recorded as stale and cannot roll task state backwards. Callback receipt, delegation projection and Audit row commit atomically in PostgreSQL. The route returns a successful duplicate acknowledgment so the remote sender does not retry the same event indefinitely. If the remote card does not advertise push notifications, the callback URL is not configured and owner-initiated `GetTask` polling remains the fallback.

**Important delivery boundary:** the A2A push authentication uses a task-scoped Bearer secret over HTTPS; it is not a provider-signed event or mTLS identity proof. Digest deduplication prevents replay of identical payloads, and monotonic status timestamps prevent stale status regression, but a stolen Bearer credential could still submit a fabricated event for that one task until its mandate expires. Production deployment still needs TLS ingress/WAF/rate limits, secret rotation and independent security review. No callback can approve or execute a financial, legal, government, carrier or blockchain action. No remote agent is configured or contacted by CI.


## Owner-signed A2A mandate, key enrollment and revocation

Every new outbound A2A delegation requires explicit external-data-sharing consent and a bounded mandate covering purpose, owner-declared data classes, allowed output classes, expiry (one minute to seven days) and cumulative output cap (500–32,000 characters). TOMAN fixes the non-delegable actions to payments, asset transfers, contract signatures, government filings, blockchain transactions and binding legal decisions.

Before a mandate can be delegated, the authenticated owner must enroll one P-256 ECDSA public key. TOMAN issues a five-minute, owner/tenant-bound challenge; the browser proves possession by signing the canonical challenge message. The server verifies the proof, stores only the public JWK in encrypted AgentStore storage and rejects replacement of an already-enrolled key. The private key is generated as a non-extractable WebCrypto key and stored by the Agent UI in the browser's IndexedDB. It is not uploaded to TOMAN. Each mandate signature binds the tenant, owner, remote integration, exact task digest, normalized mandate digest and a fresh UUID nonce. The remote message includes the signature, public key and digests so a protocol-aware counterpart can verify the owner proof independently. Reusing the same nonce is rejected.

The owner may revoke a signed mandate with a separate P-256 signature bound to the exact delegation ID and mandate digest. Revocation, its audit row, and deletion of that task's encrypted callback route are committed atomically while the delegation row is locked. The callback receiver and remote-task polling/cancellation projection use the same row lock; a callback or stale polling write that races with revocation either commits before revocation or observes the revoked state and cannot add new output. The transport status is recorded as revoked, rather than as a push-configuration failure. Subsequent refresh may continue to reconcile remote task status but does not ingest new output; the UI presents the revocation state. Revoking the TOMAN mandate does not prove the external agent stopped work. Remote CancelTask remains a separate explicit operation with its own scope and confirmation.

**Owner-key rotation:** an enrolled owner can rotate the P-256 mandate-signing key without server-side private-key escrow. The owner submits the proposed public JWK to `POST /v1/integrations/a2a/mandate-keys/rotate/challenge`; TOMAN returns a five-minute challenge bound to the tenant, owner, current key ID and exact proposed public key. The browser must sign that same canonical challenge with both the current private key and the proposed private key, then submit both proofs to `POST /v1/integrations/a2a/mandate-keys/rotate`. The store atomically compares the active key ID, replaces the encrypted public-key record and appends the audit event; a concurrent/stale rotation fails closed. The challenge is single-use and the old key immediately stops authorizing new mandates. Its public key is retained in encrypted, owner-scoped history solely to verify revocation signatures for mandates originally signed by that key; it cannot authorize new delegations. This is key rotation, not account recovery: if the old private key is lost, the owner cannot self-rotate. Account recovery, cross-device key synchronization and a separately governed recovery ceremony remain production gates.

**Bilateral trust boundary:** when an integration has `mandateAcceptancePublicKeyJwk` pinned and `mandateAcceptanceRequired=true`, TOMAN verifies the remote agent's P-256 signed accept/reject proof against the exact task, tenant, owner, mandate digest, owner signature and one-time challenge. Integrations without this requirement may still operate without cryptographic counterparty acceptance, so administrators must enable it for partners where bilateral acceptance is mandatory. A valid acceptance proves possession of the configured key and approval of the signed payload; it does not prove that the remote agent internally enforces the non-delegable list or behaves safely. The owner-declared data classes are not an automatic PII/confidentiality scan. Remote content remains untrusted and cannot authorize TOMAN side effects. TLS ingress/WAF/rate limits, key lifecycle/recovery, independently verified counterpart keys, independent security review and qualified legal review remain production gates.

The Persian Agent UI includes the owner-key enrollment flow, signs the exact mandate before delegation, gates delegation on the local private key, displays the signature status, and provides a separately signed revoke action. A user who has lost the local key is shown a recovery limitation; no account or server-side key escrow exists.

**ChatGPT-to-browser handoff:** MCP exposes \`toman_a2a_handoff_create\` to prepare a proposed task and mandate for the owner. The server stores that payload in encrypted, tenant/owner-scoped AgentStore storage and returns only a first-party portal URL containing a 256-bit opaque token in the URL fragment. The token is SHA-256-digested at rest, expires after three minutes and can be consumed once through authenticated \`POST /v1/integrations/a2a/handoffs/consume\`. The browser removes the fragment token from history before the request, then pre-fills the TOMAN review form. It does not sign or dispatch automatically: the owner must review the exact destination, task and mandate and perform the separate signing action. After submission, TOMAN verifies and stores the handoff-to-delegation correlation through `POST /v1/integrations/a2a/handoffs/:handoffId/result`. ChatGPT can poll `toman_a2a_handoff_status` with the non-secret handoff ID and receive the correlated delegation ID and task view. This is authenticated polling, not a signed asynchronous callback or unsolicited push into the ChatGPT conversation.


### Bilateral A2A mandate decisions

The remote agent receives `tomanMandateAcceptanceChallenge` in A2A message metadata. A counterpart returns `tomanMandateAcceptance` with `algorithm`, `keyId`, `signature`, `decision` (`accept` or `reject`) and `decidedAt`. The P-256 signature payload is produced by `createA2ACounterpartyMandateAcceptanceMessage()` in the SDK. It is bound to the exact remote task, tenant, owner, destination URL, mandate digest, owner mandate signature and random five-minute challenge nonce. Replaying a proof for another task/challenge fails verification. If a configured mandate requires acceptance, missing, expired, rejected or invalid proof prevents output ingestion and Push callback registration; TOMAN best-effort requests remote cancellation and records that attempt separately from confirmed cancellation.


Agent Card signature verification uses the official `@a2a-js/sdk` detached-JWS verifier and its protobuf-aware canonicalization/JCS implementation (RFC 8785). The Agent Card key is independent from the mandate-acceptance key. The server does not trust a key merely because it appears in the card or is referenced by a remote URL. Before enabling `agentCardSignatureRequired`, the administrator must independently verify the partner's signing public key and install it in the server-side registry.


### Callback credential rotation

The owner can rotate a task callback credential with `POST /v1/integrations/a2a/tasks/:delegationId/callback-credentials/rotate`, requiring `a2a:delegate`, an explicit `confirmCredentialRotation=true`, and the current `expectedVersion`. The API returns the new 256-bit bearer token once; only its SHA-256 hash is stored. The old token is invalidated before the remote push configuration is refreshed. If remote push reconfiguration fails, `pushNotifications=failed` and polling remains the fallback; this does not reactivate the old credential. PostgreSQL locks the delegation row while it compares and increments the credential version, and callback commits re-check that version in the same transaction, so an already-read old callback cannot commit after rotation. Mandate revocation marks the credential status `revoked` and deletes the callback route in the existing transaction.


OpenAI-managed mTLS is an optional additional client-authentication layer at the public ingress/reverse proxy. When enabled for ChatGPT, validate the OpenAI Connectors client certificate chain, client-auth EKU and SAN against the current OpenAI-published CA chain at the TLS termination point; do not trust a client-certificate header forwarded from an untrusted network. Keep user OAuth and per-tool scopes enabled as a separate user authorization layer. If the deployment platform terminates TLS before this Node process, perform mTLS validation at that trusted edge rather than pretending the Express process can inspect the original peer certificate.


## Tenant-admin dynamic A2A registry

The authenticated tenant-admin API can register, inspect, update, and remove remote A2A connection metadata using the existing encrypted AgentStore. Grant either the `a2a:admin` scope or `tenant_admin` role. Credentials remain in server environment variables and only their variable names are stored; API responses never expose credential references or pinned keys. New entries are disabled and marked `registered_not_activated`. They are not yet used for outbound calls: connection-time DNS/IP pinning and SSRF-resistant transport must pass before activation. See [dynamic registry security boundary](../docs/A2A_DYNAMIC_REGISTRY.md).


### In-process request limits

The service applies bounded fixed-window limits to general API requests, carrier webhooks and A2A callback ingress. The in-memory limiter caps its key table and evicts least-recently-used entries, preventing unbounded per-IP map growth. These limits are per process and use the direct socket address; they are not a distributed abuse-control boundary. Production deployments must enforce trusted-proxy IP handling, shared/edge rate limits and WAF rules at the ingress layer.
