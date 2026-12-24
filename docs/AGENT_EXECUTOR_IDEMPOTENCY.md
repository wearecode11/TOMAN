# TOMAN Agent Executor — destination idempotency contract

**Status:** Implemented as a fail-closed adapter contract and covered by tests. No real bank, government, tax, carrier, arbitration or blockchain executor is registered or connected.

## Why this contract exists

The PostgreSQL Queue provides durable, at-least-once delivery. A worker can lose its lease or crash after a destination has committed an operation but before the worker records the result in TOMAN's database. Re-running the job is safe only when the destination deduplicates the same operation key and the adapter can reconcile the destination's actual state.

A local database transaction cannot atomically commit both TOMAN's job row and a remote bank transfer, government filing, carrier booking, arbitration docket or blockchain transaction. The platform therefore does not claim distributed exactly-once delivery.

## Required server-side adapter contract

Every registered `ActionExecutor` must provide:

1. `idempotency.strategy = "destination-enforced"`.
2. A stable `idempotency.namespace` identifying the upstream provider/account/operation scope. It must not contain secrets and cannot be changed for an already-dispatched operation.
3. `idempotency.retentionMs`, the provider-guaranteed minimum period during which a repeated key is deduplicated. The worker refuses a new send outside this window.
4. `lookup(context)`, a read-only authoritative lookup using `context.idempotencyKey`.
5. `execute(input, context)`, which must submit the exact approved operation with that same key to the destination's deduplication mechanism.

The destination key is a stable SHA-256 digest scoped to TOMAN tenant, owner, approved action, tool name and the adapter's namespace. The key is stable across worker retries. The queue's own enqueue key remains bound to the approval record so dispatching the same approval again cannot create a second job. The namespace is snapshotted in the encrypted job payload and checked again before execution.

## Worker decision table

| Destination lookup | Worker behavior |
| --- | --- |
| `completed` | Return the destination's recorded result; do not call `execute()` again. |
| `pending` | Schedule a retry; do not submit another operation while the destination says it is pending. |
| `not_found` | Submit using the same stable key only while the declared retention window remains valid. |
| `unknown` | Fail closed and require reconciliation; no new submission. |
| Lookup throws / times out | Retry reconciliation only; never interpret an outage as `not_found`. |
| Namespace changed or retention expired | Fail closed; do not redirect or resubmit the approved operation. |

The provider lookup must distinguish an authoritative `not_found` from an unavailable or eventually consistent read. If the destination cannot offer a reliable lookup, the adapter must rely on a separately verified destination-enforced unique reference/nonce and implement an equivalent reconciliation path. Otherwise automated execution is not eligible.

## Provider-specific completion evidence

Before activating a production adapter, record the provider's official technical contract, endpoint/chain identity, account/tenant scope, key length/character limits, deduplication scope, retention duration, duplicate-response behavior, reconciliation API, authentication/signature requirements, sandbox test results, rate limits, incident contact and operational runbook.

| Domain | Required destination-side evidence before activation |
| --- | --- |
| Banking / payment | Official payment API contract; transfer reference or idempotency key accepted by the bank; authoritative transfer-status query; maker/checker or transaction-signature requirements; reconciliation and reversal procedure. |
| Government | Official authorized API; filing/request identifier deduplicated by the portal; authoritative filing receipt/status query; legal authority and consent for the exact filing. |
| Tax | Official tax API and authorized taxpayer delegation; stable filing/payment reference; read-back status/receipt; correction and duplicate-submission procedure. |
| Transport / carrier | Carrier sandbox and booking/waybill contract; stable booking key; query by client reference; duplicate booking and cancellation handling; tracking reference reconciliation. |
| Arbitration | Named institution/arbitrator's authorized case-management interface; unique docket/request reference; evidence access controls and audit trail. The model/worker never issues the binding arbitral decision. |
| Blockchain | Verified chain ID, contract address and ABI; transaction intent digest; controlled signer; nonce reservation and transaction-hash tracking; receipt/finality/reorg reconciliation. A transaction submission timeout must be reconciled before another transaction is constructed. |

This table defines evidence requirements, not existing integrations. Provider URLs, credentials, account identifiers, deployed addresses and legal permissions must not be guessed.

## PostgreSQL integration test

The dedicated `agent-platform/test/postgres-jobs.integration.ts` suite runs against a real PostgreSQL 16 service in GitHub Actions. It verifies:

- payload and result are persisted as AES-256-GCM ciphertext and can be read back through the queue;
- same idempotency key + same payload returns the original job, while a changed payload is rejected;
- tenant/owner scoping is enforced;
- two concurrent workers claim distinct rows;
- expired leases are recovered, attempts advance, and the previous worker cannot complete after its lease was taken over.

Run locally against an isolated disposable database:

```sh
cd agent-platform
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/toman_test npm run test:postgres
```

The test drops and recreates the `toman_agent_jobs` table in the configured database. Never point `TEST_DATABASE_URL` at a production or shared database.

## Current operational boundary

- The stock Agent Platform server registers no external `ActionExecutor`.
- The Worker pool remains disabled by default.
- No external bank, government, tax, transport, arbitration or blockchain side effect is currently available through this service.
- A generic interface, a passing fake-provider test or a job marked `succeeded` in a development test is not evidence that a real provider is connected.
- Every production adapter still needs provider-specific conformance tests, credentials from a secret manager, legal/consent review, security review, monitoring, reconciliation and a controlled activation decision.
