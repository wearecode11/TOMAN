# TOMAN Agent Platform — Legal, Commerce and Multi-Agent Operating Layer

**Status:** Approved product and architecture direction for Stage 8. This is a target design, not a statement that an AI assistant, legal corpus, external model provider, MCP endpoint, A2A endpoint or automated government/banking integration is already deployed. The design does not change the approved stage order.

## 1. Product definition

TOMAN will provide one independent, first-class **TOMAN Agent** workspace, visually and functionally comparable to a professional conversational workbench. It is not merely a FAQ chatbot or a legal-help widget. It is the natural-language operating interface to TOMAN's commerce, contracts, logistics, escrow, dispute, identity, governance and external integrations.

A user can either operate the conventional site/application or tell the Agent what outcome they want. The Agent should:
- understand the intent and identify the relevant TOMAN workflows;
- create a plan with dependencies, required information, expected outputs and any consequential actions;
- ask concise, contextual questions only when required data, authority or consent is missing;
- retrieve current applicable rules and source documents;
- draft contracts, notices, forms, invoices, checklists, reports, correspondence and structured records;
- call approved platform tools, external APIs and authorized agents;
- show progress, results, errors, source citations and pending approvals;
- monitor active contracts, milestones, shipments, deadlines, disputes and obligations through closure.

The normal TOMAN user interface and the Agent must use the same domain services and authorization rules. The Agent is an alternative interaction surface, not a parallel system that bypasses business logic.

## 2. Chat workspace experience

Provide a separate route/workspace (target example: `/agent`) with:
- persistent conversation history and searchable workspaces;
- file upload, document extraction, citations and private project context;
- rich artifacts inside the conversation: editable contracts, forms, tables, invoices, task plans, legal research notes, shipment timelines, dispute bundles and downloadable documents;
- visible execution plans, step status, tool results and error recovery;
- approval cards that show exactly what an external action will do, which account or organization will be affected, what information will be shared, and whether it is reversible;
- connected services, model/provider selection policy, usage/permission settings and integration management;
- notifications and task monitoring for due dates, missing documents, shipment events and contract obligations.

The conversation should feel continuous, but work products must remain structured objects with version history, owners, permissions and links to the relevant TOMAN entities. A generated draft is not silently treated as a signed agreement or a submitted official form.

## 3. Multi-agent orchestration

A central orchestrator decomposes the request, selects specialist agents, controls the workflow and merges outputs. Specialist agents are separately permissioned services, not simply labels in one prompt.

Initial specialist roles:

| Agent | Responsibilities | Required controls |
| --- | --- | --- |
| Legal research agent | Find, compare and explain applicable laws, regulations, circulars and official guidance | Source hierarchy, jurisdiction/effective-date checks, citations and uncertainty flags |
| Contract architect/drafter | Draft commercial, employment, logistics, service, purchase, sale, NDA and international-trade agreements | Party identity, authority, jurisdiction, required clauses, versioning and human review |
| Contract monitor | Extract obligations, deadlines, renewal, penalties, milestones and evidence requirements; monitor performance | Obligation-to-source links, reminders, dispute alerts and no silent term changes |
| Tax and accounting agent | Prepare tax/accounting analyses, draft declarations and invoices, map relevant reporting requirements | Tax-period and taxpayer-context checks, official sources, qualified review and explicit filing approval |
| Banking and administrative workflow agent | Prepare forms, requests, correspondence and permitted banking/government workflows | Purpose-bound access, step-up verification and per-submission consent |
| Commerce and escrow agent | Create and monitor TOMAN commerce trades, milestones, claims, refunds and authorized actions | Wallet/contract checks, exact amount and beneficiary confirmation, no custody of user keys |
| Logistics and driver agent | Quotes, carrier selection, load ads, driver/vehicle records, dispatch, tracking and document references | Provider capability checks, credentials, location privacy, source provenance and waybill issuer verification |
| Dispute preparation agent | Organize pleadings, evidence timelines, contract clauses, chronology and neutral issue summaries | Strict party-data separation; no binding award; human arbitrator remains independent |
| Compliance and risk agent | Cross-check a proposed workflow against relevant legal, policy, identity, privacy and sanctions requirements | Explain findings and source dates; escalate unresolved/high-impact issues |
| Independent review agent | Challenge the proposed answer, check citations, missing terms, contradictory sources and unsafe actions | Separate review pass; cannot approve its own high-risk action |

The orchestrator should support sequential workflows, parallel specialist research, critic/reviewer passes, resumable long-running tasks, cancellation, retries, deadlines and escalation to a human. Every agent has a declared role, tools, data scopes and output schema. An agent must not gain access to all user or counterparty data merely because it participates in a workflow.

## 4. Legal knowledge and research infrastructure

The legal capability must be built as a maintained knowledge and source system, not a static prompt or an unverified collection of model memories.

### Source registry

For every document, retain at minimum:
- jurisdiction and issuing authority;
- source title, document type, official identifier and publication reference;
- publication/approval date, effective-from date, effective-to or repeal status where known;
- amendment/repeal relationships and current consolidated version;
- official source URL or authenticated source record;
- retrieval time, source hash, language, parser quality and review status;
- article/section/paragraph anchors for precise citations.

### Source hierarchy and temporal reasoning

Prioritize official primary sources: enacted statutes and official publications; approved regulations and executive by-laws; binding directives/circulars from competent authorities; official tax, customs, banking, labor, company-registration and other government guidance; then court or authoritative tribunal materials where legally appropriate. Secondary commentary and commercial legal databases can help discovery, but must be labelled as secondary and checked against primary sources.

The system must answer **which rule applied to which person, transaction, jurisdiction and date**. It must handle amendments, repeal, transition periods, conflicting rules and historical "law as of date" questions. It must never cite a current text for an old transaction without checking whether that text was in force at the relevant time.

Initial coverage should include, subject to verified source availability:
- Iranian civil, commercial, company, contract, labor and consumer rules;
- tax, VAT, invoicing, accounting and reporting regulations;
- banking, payment, foreign-exchange and financial-service rules;
- customs, import/export, trade, transport, insurance and logistics regulations;
- e-commerce, electronic records, electronic signatures, privacy and cyber rules;
- licensing, government administration and company-registration procedures;
- international trade contracts, governing law, jurisdiction, customs and trade terms, cross-border data and applicable sanctions rules.

For an international transaction, the Agent must first resolve relevant countries, parties' places of business, governing law, forum/arbitration clause, route, goods, currencies and relevant mandatory rules. It must not present "international law" as one universal rulebook.

### Answer contract

A legal research answer should state:
1. conclusion or practical answer;
2. applicable jurisdiction and relevant date;
3. cited legal instrument and exact article/section;
4. source status (binding law, regulation, official guidance, secondary commentary or unverified);
5. assumptions and facts still needed;
6. conflicts, uncertainty or need for qualified counsel.

When a current official source cannot be retrieved or its version cannot be established, the Agent must say so and request or identify the missing source. It must not fabricate articles, circular numbers, filing deadlines, legal permissions or government procedures.

The Agent may provide legal information, issue spotting, drafting assistance and procedural guidance. It must not claim to be a licensed attorney, guarantee legal outcomes or replace qualified counsel where a formal legal opinion, representation, regulated service or professional signature is required.

## 5. Continuous contract lifecycle

The Agent should assist each party from the first request through closure:

1. **Intake:** identify parties, beneficial/authorized representatives, purpose, subject matter, goods/services, price, currency, territory and intended governing law.
2. **Due diligence:** request necessary corporate, identity, licensing, tax, banking, insurance and authority evidence using purpose-bound permissions.
3. **Drafting:** create a structured term sheet and contract draft from approved templates, source-backed clauses and the parties' instructions.
4. **Negotiation:** compare redlines, identify conflicts, propose alternatives, explain legal/commercial effects and manage counteroffers.
5. **Validation:** run legal, tax, compliance, privacy, logistics, payment and TOMAN escrow checks; identify missing or contradictory terms.
6. **Approval and signature:** collect explicit party approval and the required authorized electronic/digital signatures. The Agent can prepare the envelope, but cannot forge or silently apply a person's signature.
7. **Execution:** create the TOMAN trade/escrow and associated logistics, invoice or administrative records only after the required approvals and on-chain/wallet checks.
8. **Monitoring:** track deadlines, payments, shipment events, inspection requirements, milestones, renewals, insurance/license expiry and other obligations.
9. **Exception handling:** identify breach, delay, missing evidence or dispute triggers; prepare a notice, evidence bundle and next-step options; obtain authorization before external communications or binding actions.
10. **Closure:** reconcile claims, documents, deliveries and obligations; record final status, archive according to retention rules and schedule any post-contract action.

Each obligation extracted from a contract must retain its clause reference, responsible party, due date, evidence requirement, status and last verification time. The Agent must distinguish an inferred deadline from one expressly written in the contract.

## 6. Tool execution and authority levels

The Agent's tools are divided into capability scopes. A natural-language request is not by itself proof that the user has authority over a company, another party's data, a wallet or an official account.

| Action class | Examples | Default execution policy |
| --- | --- | --- |
| Read-only | Search laws, read own trade, inspect shipment status, retrieve own documents | May run automatically within current user scopes |
| Draft-only | Draft contract, invoice, tax worksheet, letter, legal notice or load advertisement | May prepare automatically; user reviews the artifact |
| Reversible operational | Save a draft, create a private task, request a quote, configure a non-public workflow | May require confirmation depending on external effects |
| External state change | Book carrier, publish load listing, send a notice, share evidence, create a trade or submit a non-binding request | Show the payload, recipient, effects and data disclosures; obtain explicit confirmation |
| Legally or financially binding | Sign a contract, submit a tax/government filing, send funds, approve TOMAN release/refund, make a binding arbitration submission or award | Require the legally authorized person/entity, explicit transaction-specific approval and their normal signature/authentication mechanism. Some actions require qualified professional review or may be unavailable to the Agent |

Use least-privilege delegated credentials with audience, scope, tenant, amount/value limits, expiry and revocation. A tool should receive only the minimum fields needed for its operation. The Agent must not store seed phrases, private keys, bank passwords or unrestricted government credentials. Blockchain transactions must be constructed for the user to sign through their wallet or an explicitly authorized institutional custody/signing process; the Agent never asks users to paste a seed phrase into chat.

Every tool execution must log the requesting principal, authenticated actor, agent identity, tool name/version, purpose, approved scope, input digest, output/status, timestamp, external correlation ID and approval reference. Use idempotency keys, replay protection, rate limits, allowlists, timeouts, circuit breakers and compensation/reversal workflows where possible.

## 7. External model/provider architecture

Separate the orchestration platform from the LLM provider. A provider adapter/registry should support:
- hosted providers with official APIs;
- OpenAI-compatible API endpoints where their compatibility is verified;
- organization-owned/private inference endpoints;
- local/self-hosted models;
- multiple providers configured by an organization or tenant.

Each provider record includes endpoint, protocol/adapter, supported models/capabilities, region/data handling, context limits, authentication secret reference, timeout, cost and availability policy. The user/organization can configure an approved provider or bring its own key where permitted. Secrets are encrypted in a vault and never returned to the browser or written to logs.

A policy router may select different models for legal retrieval synthesis, document drafting, code/tool orchestration, classification and lower-cost tasks. It can fail over only to providers approved for the same data classification. The routing layer must not send confidential legal evidence or personal data to an unapproved provider. Keep provider adapters independent so a provider can be added, changed, suspended or removed without rewriting the agent workflows.

## 8. REST API, MCP and agent-to-agent interoperability

These are complementary integration surfaces:

### REST API and SDK
Publish versioned HTTPS APIs, OpenAPI schemas, typed SDKs, OAuth/OIDC or scoped service credentials, signed webhooks, idempotency keys, pagination and audit events. Expose domain operations rather than direct database tables. Separate public partner APIs from internal administrative APIs.

### MCP
Provide:
- an **outbound MCP client** so approved TOMAN agents can discover and use external MCP servers;
- an **inbound TOMAN MCP server** exposing selected TOMAN resources and tools to external agents;
- per-user and per-organization consent, per-server scopes, allowlisted tool catalogs, tenant isolation and per-tool policy checks.

MCP tool discovery must not imply permission to execute a tool. Tool descriptions and external content are untrusted input. Never forward a token intended for one MCP server to another server. Use resource/audience-bound authorization and narrowly scoped, short-lived credentials. The current protocol's authorization and security requirements should be followed for HTTP transports.

### Agent-to-agent (A2A)
Implement A2A-compatible agent discovery and task exchange for communication with independent agents. Use authenticated agent identities, declared skills, task states, artifact references, delegation scopes and revocation. Agent A can ask Agent B to prepare a draft or perform a scoped task without gaining access to Agent B's internal prompts, memory or private tools.

MCP is primarily the agent-to-tool/context interface; A2A is the agent-to-agent delegation/interface. Keep both behind the same trust, policy, audit and data-isolation layer.

## 9. Agent-to-agent contract design and negotiation

TOMAN must support agents representing different organizations or users to prepare and negotiate contracts with one another. The target workflow is:
1. Each agent authenticates its principal and proves a scoped mandate.
2. Each principal defines permitted contract types, counterparties, price/range limits, delivery terms, jurisdiction, negotiation boundaries, expiry and whether human review is mandatory.
3. Agents exchange structured proposals, clause references, redlines and counteroffers through the approved API/A2A channel.
4. A contract agent creates a canonical versioned agreement and a human-readable document, with a clause-to-source map and a complete negotiation history.
5. Each side's agent validates the final terms against its own principal's mandate and returns a structured approval result or unresolved issues.
6. The agreement becomes binding only after the authorized parties or representatives complete the required signature process under the applicable law and contract rules.

An agent may negotiate inside a clearly delegated envelope; it may not invent authority, exceed a price/value ceiling, change a governing law, waive rights or bind a principal unless that precise authority has been granted and the applicable legal requirements have been met. Maintain separate, encrypted workspaces for the two parties. Never disclose one party's private instructions, legal advice, internal reservation price or evidence to the other party.

## 10. AI's role in arbitration and legal supervision

The AI may continuously:
- explain the arbitration clause and procedure;
- detect whether the dispute notice and filing are complete;
- organize each party's evidence and timeline in that party's private workspace;
- identify relevant contract clauses and cited legal materials;
- prepare neutral procedural summaries, issue lists and document bundles;
- remind parties and the appointed arbitrator of deadlines;
- help a human arbitrator compare submissions against the agreed terms and identify missing evidence.

The AI must not secretly communicate one party's confidential strategy to the other side, decide credibility as a substitute for the human decision-maker, select a winner, issue a binding award or sign a legal decision as if it were the arbitrator. Any shared neutral case assistant requires explicit agreement by the parties, strict access boundaries, transparent logs and rules approved by counsel and the arbitral procedure. The final binding award remains the responsibility of the properly appointed, credential-verified human arbitrator.

The system may offer separate AI agents to each party. These are party-side assistants and must remain confidential to their respective user. A neutral case-management agent is a distinct service with a separate mandate; it must not inherit the private memory of either party.

## 11. Security, privacy and governance

- Organization/tenant isolation for conversations, contracts, files, credentials, model provider settings and agent memory.
- Role-based and attribute-based access for user, company administrator, legal staff, carrier, driver, inspector, arbitrator and external agent.
- Purpose-bound consent for personal data, banking data, government records, location and evidence sharing.
- No unrestricted agent access to the blockchain, database, shell or arbitrary network. Tools are explicit, typed, constrained and monitored.
- Treat retrieved documents, emails, websites, MCP tool descriptions and A2A messages as untrusted data; defend against prompt injection and cross-tenant data exfiltration.
- Human-in-the-loop for every legally binding or high-value irreversible action, with explicit approval of exact action parameters.
- Encryption in transit/at rest, secret vault, key rotation, backups, retention/deletion, legal holds, incident response and independently reviewed access logs.
- Model outputs, source citations, tool inputs/outputs and approvals are traceable, but private chain-of-thought or hidden model reasoning is not used as the system's audit evidence. Audit the decisions, sources, actions and artifacts instead.
- AI provider changes, knowledge-base updates, tool permission changes and agent-version updates have release controls and regression/evaluation tests.

## 12. Stage 8 implementation boundary

Stage 8 remains the approved next stage. Its scope is expanded to include the Agent Platform foundation, in addition to the public API/SDK:

1. Agent workspace UI, conversation/task/artifact persistence and resumable orchestrator.
2. Agent identity, role/skill registry, per-agent tool scopes and execution/approval policy engine.
3. Provider-neutral model adapter and organization-managed provider configuration.
4. Legal knowledge source registry, ingestion/versioning/citation model, retrieval and evaluation harness; initial coverage must be explicitly scoped rather than claiming complete knowledge of every law.
5. Internal REST/OpenAPI endpoints and SDK with scoped keys, webhooks and audit events.
6. MCP client/server integration with user consent and authorization.
7. A2A discovery and delegated task exchange for external agents.
8. Contract lifecycle workflows, agent-to-agent draft negotiation and human signature gates.
9. Specialist agent integration for commerce, logistics, tax/admin preparation and arbitration support.
10. Security, prompt-injection, permission-escalation, cross-tenant isolation, citation accuracy, tool-call safety, provider failover and long-running workflow tests.

Stage 8 should first build the secure platform primitives and one end-to-end workflow (for example: request → legal/source research → contract draft → counterparty negotiation draft → human approval/signature → TOMAN trade creation → monitoring). Additional specialist skills and live provider integrations can then be added incrementally without redesigning the Agent workspace.

## 13. Initial implementation status — repository baseline

The first executable Stage 8 foundation is now present in the repository:

- `agent-platform/`: Node 22 + TypeScript backend with OIDC/JWKS bearer validation, tenant-scoped REST and SSE endpoints, OpenAI-compatible streaming provider adapter, ordered provider registry with opt-in transient-error failover, allowlisted typed tools, approval records, owner-scoped persistent workflow plans, encrypted PostgreSQL record storage and audit events, plus an approval-bound Execution Gateway and durable PostgreSQL JobQueue.
- Specialist workers: keyword/scope-based selection currently supports legal research, contract drafting, tax/accounting preparation, commerce/logistics, dispute support and administrative workflows. Up to three selected workers run independent, no-tool model calls in parallel. Their bounded reports are audit-logged and passed to the coordinator as untrusted analytical context. This remains an initial orchestrator; the new workflow service persists plans and owner-reported step states but does not yet execute durable background jobs.
- Legal source registry: metadata and source content with publication/effective dates, status, HTTPS reference and digest. Only tenant-curated sources explicitly activated by an authorized verifier are searchable. No official law crawler, amendment monitor or preloaded comprehensive Iranian legal corpus is included.
- Draft artifacts: contract and general-document draft tools produce private Markdown artifacts with SHA-256 digest and owner/tenant binding; the API exposes scoped retrieval and the UI has a download card. No artifact signing, formal electronic issuance or government filing is performed.
- `agent-ui/`: separate Persian ChatGPT-style Vite workspace with conversation ID, incremental SSE/token rendering, workflow-plan cards, specialist reports, source citations, approvals, PDF/TXT/Markdown/CSV/JSON uploads and draft downloads. Host SSO token provider and API URL must be injected. A full rich editor/version comparison remains outstanding.
- `agent-sdk/`: typed REST SDK for chat, legal search, approvals, artifacts, MCP and A2A integrations.
- MCP: authenticated inbound Streamable HTTP server with legal search and draft tools; outbound MCP registry and read-only-only tool calling. Write/destructive remote MCP operations are rejected in this release.
- A2A: authenticated inbound A2A v1.0 Agent Card/JSON-RPC/HTTP+JSON endpoints; outbound A2A task submission to an administrator-registered agent requires explicit per-request consent. Inbound tasks use the tenant/user-scoped AgentStore adapter, which is durable in PostgreSQL mode.
- Tests and CI on commit `755a5cb9a9238bf305b870beb51930a8e727e965`: [Agent Platform CI run 269](https://github.com/wearecode11/TOMAN/actions/runs/51563305404) passed 71 backend tests, two PostgreSQL 16 integration tests, Backend/SDK/UI typechecks and Vite production build. [Solidity CI run 691](https://github.com/wearecode11/TOMAN/actions/runs/51563305439) passed contract build, Foundry tests and MetaMask UI build.

The initial release is not a production-ready public agent network. The model endpoint, identity provider, MCP/A2A counterparties and PostgreSQL instance must be configured by the operator. There are no live bank, tax, government, carrier, inspector or arbitration-provider integrations, and no server-side ActionExecutor is registered by default. Approval, workflow completion and dispatch are separate states: an approval alone never sends an operation; dispatch additionally requires an enabled Worker and an audited server-code adapter. Workflow step completion remains owner-reported. Workflow mutations now use revision-based compare-and-swap; PostgreSQL commits the encrypted record update and audit event in one transaction. Execution Jobs can bind to a WorkflowStep and synchronize their status/result digest back to the step, with read-time reconciliation if a worker stops between the queue commit and workflow projection. The durable job queue provides at-least-once delivery, so external adapters must implement destination-side idempotency and reconciliation. No independent audit or legal opinion has been completed.

### Remaining Stage 8 implementation work

1. Per-task/data-classification provider policy, usage budgets, evaluation/monitoring and controls ensuring each fallback provider is approved for the same data classification. The initial ordered registry and explicitly enabled transient-error failover exist.
2. Official legal-source connectors/crawler, amendment/version monitoring, source review queue and citation evaluation dataset.
3. Rich document editor, DOCX/spreadsheet/image support, malware scanning/quarantine, OCR for scanned PDFs and file artifact versioning. The initial text attachment path and SSE chat streaming exist but are not yet a production malware-scanned document pipeline.
4. Delegated task callbacks, external email/mobile push/webhook notifications and workflow-level saga orchestration across independently approved actions. WorkflowRecord writes use transactional revision compare-and-swap with atomic audit insertion; each step has a bounded retry policy; approved primary and compensation Jobs bind to the exact step, and status/result digests are synchronized with read-time reconciliation. Compensation is a separate approval linked to the original Job/result and is never auto-triggered. The Queue/Worker still provides at-least-once delivery; live execution requires separately audited server adapters, destination idempotency and reconciliation.
5. Formal OAuth/OIDC tenant onboarding, org-level RBAC/ABAC, admin UI for tools, models, MCP/A2A integrations and secrets manager/KMS.
6. Read/write MCP tools with per-action approval and executor model; outbound A2A task lifecycle/polling and agent trust/mandate exchange.
7. Structured contract schema, negotiation/redline history, approval envelope and integration with authorized signature provider/wallet.
8. Real domain services for tax, government, bank, commerce and logistics; each connector gated on official API access, legal basis, consent and contracts.
9. Security hardening: Redis/shared rate limits, egress allowlists/private-IP protections, KMS key rotation, immutable audit export, tenant isolation penetration tests, prompt injection/evaluation suite and independent audit.

## 14. External standards and reference specifications

- [Model Context Protocol specification](https://modelcontextprotocol.io/specification/2026-07-28) — tools, resources, prompts and protocol versioning.
- [MCP HTTP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) — scoped HTTP authorization and resource-server requirements.
- [MCP security and trust guidance](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/index.mdx) — user consent, privacy and tool safety.
- [Agent2Agent (A2A) protocol](https://a2a-protocol.org/v1.0.0/) — interoperable task delegation and communication between agents.
- [A2A project](https://github.com/a2aproject/A2A) — protocol specification and SDKs.

These standards describe interoperability interfaces; adopting a protocol does not by itself make an external tool, agent, model provider or legal action trustworthy or authorized. TOMAN's own consent, identity, policy, auditing and legal controls remain mandatory.


## PostgreSQL execution validation and adapter idempotency hardening

The durable queue now has a dedicated integration test that runs against PostgreSQL 16 in CI, rather than relying only on the in-memory development adapter. It checks AES-256-GCM ciphertext persistence for both payloads and results, unique enqueue behavior and conflicting-payload rejection, tenant/owner read isolation, two concurrent `SKIP LOCKED` claims, lease recovery and stale-worker fencing.

The Execution Gateway's server-side `ActionExecutor` contract requires:
- a stable destination idempotency namespace and a declared minimum key-retention window;
- a read-only `lookup()` function that reconciles the exact stable SHA-256 destination key;
- `execute()` to submit the exact approved operation using that same key.

Before any attempt, the worker queries the destination. A confirmed completion is returned locally; pending operations do not trigger resubmission; an unknown outcome fails closed; only an authoritative `not_found` within the destination retention window permits submission. A lookup failure may be retried, but never falls through to a new external send. The namespace is captured at dispatch and revalidated by the worker, so changing provider/account configuration cannot silently redirect an already-approved job.

This does not create distributed exactly-once semantics by itself. A future adapter must prove that its bank/government/tax/carrier/arbitration provider or blockchain destination enforces uniqueness for the supplied key (or equivalent unique transaction reference/nonce) and exposes authoritative reconciliation. If it cannot, automated execution must remain disabled for that operation. No live provider adapter is currently registered. See [AGENT_EXECUTOR_IDEMPOTENCY.md](AGENT_EXECUTOR_IDEMPOTENCY.md).


## Transactional WorkflowRecord concurrency and Job projection

All mutating workflow operations now commit through `AgentStore.compareAndSwapWithAudit`. The encrypted record stores a small plaintext `record_revision` metadata value used only for concurrency fencing; record content remains AES-256-GCM encrypted. PostgreSQL updates the encrypted payload and revision and appends the corresponding audit event in one transaction. Legacy rows with no revision metadata are lazily initialized from the decrypted workflow payload. A stale writer receives `WORKFLOW_REVISION_CONFLICT` (HTTP 409) instead of replacing a newer workflow state.

The workflow-specific dispatch endpoint binds one approved action Job to one workflow step. The worker persists the `running` binding with CAS before calling an external adapter; if a pause/cancel or stale step state wins before that fence, the worker fails closed. Queue transitions are projected with Job ID, attempt count, status, error code and result digest. The full result remains in the encrypted Job row and is retrieved through the owner-scoped execution-job API. A workflow read reconciles the projection from that Job row, covering the crash window after a Queue commit but before the WorkflowRecord projection.

A Job marked `succeeded` does not silently convert the workflow step to completed. The adapter's result and digest are recorded separately; the owner still explicitly reviews and marks `completed_reported`. That label is still an owner assertion, not an independent proof of a real-world outcome.


### Workflow pause/cancel start fence

A queued workflow-bound Job must persist its `running` snapshot through WorkflowRecord CAS before the Worker invokes an external adapter. If pause/cancel changes the workflow first, the worker sees a non-active workflow and fails the Job without invoking the adapter. If the running CAS commits first, the destination call is considered in flight: pause does not imply remote cancellation, and WorkflowService rejects workflow cancellation while a linked Job is running. This ordering avoids falsely reporting that an already-started bank/carrier/government/blockchain action was cancelled. A destination-specific cancellation/reversal would require its own approved adapter operation and must not be inferred from local workflow state.


## Per-step retries, compensation approvals and durable in-app notifications

A WorkflowStep carries a bounded retry policy (`maxAttempts` 1–10, `initialDelayMs` 250–60,000 and `maxDelayMs` between the initial delay and 300,000). Dispatch snapshots the validated policy into the encrypted Job payload and applies the same max-attempt count to the durable queue. Only typed retryable failures receive capped exponential backoff; unknown exceptions remain permanent/fail-closed. Legacy workflow records are normalized with a 5-attempt, 1-second initial, 5-minute maximum default.

Compensation is intentionally a new action rather than an implicit inverse. The workflow service only prepares a compensation approval after the original Job has succeeded. The record binds the new approval to the workflow, step, original Job ID and original result digest, while the actual provider parameters remain separate in the approval input. WorkflowRecord revision, the linked pending approval, a durable owner notification and the audit row commit in one CAS transaction. The new operation requires a distinct `approval:decide` decision and a later `actions:execute` dispatch to a server-registered ActionExecutor. The new Job gets a separate destination idempotency key. A provider-specific adapter must confirm that the reverse operation (for example refund/cancel/revoke) is actually supported, and must independently reconcile its result. No automatic reversal is attempted, no cancellation is inferred from local workflow status, and a pending compensation approval does not mean a refund or cancellation has happened.

The notification inbox exposes `GET /v1/notifications` and `POST /v1/notifications/:id/read`. Notification contents are owner/tenant scoped and encrypted in the existing AgentStore record collection. Workflow transition, audit and notification writes (plus a linked pending compensation approval where relevant) are committed atomically. The Persian Agent UI provides an in-app notification panel and a workflow status deep-link; the SDK provides list/read/compensation methods. This is not an external push/email/webhook transport and it does not constitute independent evidence that a provider or real-world counterparty completed the operation.


### Stage 8 implementation update — outbound A2A task lifecycle

The provider-neutral outbound A2A client now persists each successful remote delegation as a tenant/owner-scoped encrypted AgentStore record. The record contains the remote task and context IDs, integration identifier, task digest, bounded text output, timestamps and explicit `untrusted_external_agent_content` marker. The original task prompt is not duplicated into this record. The service exposes owner-scoped listing and retrieval, explicit refresh through the A2A `GetTask` operation, and remote cancellation through `CancelTask`.

Remote cancellation is deliberately separated from ordinary delegation: it requires the `a2a:cancel` scope, a request body containing `confirmRemoteCancellation: true`, a matching owner-bound delegation record, a task resource (not a message-only response), and a last observed non-terminal state. No automatic task cancellation or re-submission takes place.

This implementation uses polling initiated by the caller. It does not yet implement A2A push callbacks, signed callback identity verification, a durable callback inbox/outbox, delegated mandate exchange, or UI task history controls. A remote task's returned state and text are claims made by the remote agent, not independent evidence that a real-world action completed. An ambiguous transport failure during the initial SendMessage call remains a reconciliation case; the platform does not claim exactly-once delegation.


### Stage 8 continuation — authenticated A2A Push Notifications and delegation mandates

Outbound A2A delegation now has an owner-confirmed, bounded local mandate. The envelope contains the task purpose, explicitly allowed data classes (`public`, `business_confidential`, `personal_data`), allowed output classes (`analysis`, `draft`, `structured_data`, `status_updates`), an expiry between one minute and seven days, and an output character cap from 500 to 32,000. TOMAN adds a fixed non-delegable list for payments, asset transfers, contract signatures, government filings, blockchain transactions and binding legal decisions. Both external-data-sharing consent and mandate confirmation are required at the API boundary. The mandate and its canonical digest are stored with the task and sent in A2A message text and metadata.

This is an auditable TOMAN-side policy envelope, not a private-key signature by the owner, not a bilateral contract, and not proof that the remote agent will comply. A remote agent can ignore instructions or metadata. TOMAN treats every remote output as untrusted; it cannot approve or execute any local side effect. Financial/legal actions continue to require the independent local approval and server-side executor pipeline.

When a remote Agent Card advertises `capabilities.pushNotifications=true` and the platform has a valid public HTTPS base URL, the outbound client registers the standard A2A `CreateTaskPushNotificationConfig` for the exact remote task. The callback URL contains an opaque route ID. Each delegation receives a fresh 256-bit Bearer credential, passed in the A2A push configuration authentication object; only a SHA-256 hash is retained in an encrypted system route record. Route records bind the callback to its tenant, owner, integration, delegation and remote task ID.

The callback receiver accepts standard A2A task, status-update and artifact-update events. It checks task-specific Bearer authentication with constant-time hash comparison, route expiry, exact remote task identity and valid non-future event timestamps. A canonical body digest creates an idempotent event ID. The callback receipt, encrypted delegation status/output update and audit event commit together in PostgreSQL; identical retries return a duplicate acknowledgment, while older status timestamps are durably marked stale and cannot move state backwards. Artifact output is appended within the mandate character limit. When the mandate expires, new callback output is no longer accepted, although task status can still be reconciled.

**Security boundary:** the A2A callback is task-scoped Bearer authentication over HTTPS, not a remote provider signature or mTLS-authenticated identity. A holder of a stolen task token could fabricate callbacks for that one task until expiry. Production deployment still requires controlled TLS ingress/WAF/rate limits, credential rotation/revocation, a verified remote-agent trust registry and independent security review. Callback content never grants execution permission. Where the destination does not advertise push notification support, caller-initiated A2A `GetTask` polling remains the fallback.

### Stage 8 continuation — owner-signed A2A mandates and revocation

Owner mandate signatures use ECDSA P-256/SHA-256. A tenant/owner-bound challenge expires after five minutes and proves possession of a public-key pair before registration. The private key is generated as a non-extractable WebCrypto CryptoKey in the browser and persisted only in that browser's IndexedDB. TOMAN stores the public JWK in its encrypted AgentStore under the exact tenant and owner. This initial enrollment is one-key-only: rotation, recovery, key backup and cross-device synchronization are not implemented. Loss of the browser private key means the owner cannot sign additional delegations or revocations with that key; no server-side escrow or bypass exists.

Every delegation includes a signature over a canonical payload with the fixed domain TOMAN-A2A-MANDATE-V1, tenant ID, owner ID, remote integration ID, SHA-256 digest of the exact task/skill, normalized mandate digest, UUID nonce and normalized mandate. The owner key ID and raw P-256 signature are stored with the encrypted delegation. The nonce is reserved with create-if-absent storage before remote submission, preventing reuse of the same mandate signature. The public JWK, signature and digests are also sent in the A2A message metadata and task text, allowing a counterpart that understands this envelope to verify the owner's signature independently.

The owner can revoke a mandate with a separate signature over the fixed domain TOMAN-A2A-MANDATE-REVOCATION-V1, tenant, owner, exact delegation ID, mandate digest and revocation timestamp. PostgreSQL locks the delegation row, updates the encrypted mandate status/proof, deletes that task's encrypted callback route, marks the callback transport revoked and inserts the audit event in one transaction. Callback ingestion and remote-task polling/cancellation projections lock the same row. Thus, a callback or stale poll that commits first is ordered before revocation; once revocation commits, the callback route is gone, late callback receipts are rejected, and later polling can reconcile remote state without adding output or restoring the revoked mandate. A remote cancellation remains an independent, explicitly confirmed CancelTask request. A remote cancellation remains an independent, explicitly confirmed CancelTask request.

**Trust and lifecycle boundaries:** this proves that the owner key signed a particular TOMAN mandate; it does not prove that the external agent accepted it or will obey it. A counterpart identity registry and signed counterpart acceptance are not yet implemented. Data-class labels remain owner declarations, not automated PII scanning. Key rotation/recovery and independent cryptographic/security review remain mandatory production work. No counterpart agent or production key is configured or contacted by CI.