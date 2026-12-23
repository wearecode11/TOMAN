# TOMAN Oracle Gateway (initial service core)

This package is an off-chain orchestration core. It is intentionally provider-neutral and ships with **no live bank, government, credit-bureau, or identity adapter**.

## Implemented

- Explicit, purpose- and scope-bound consent consumption before sensitive provider calls.
- Configurable claim policy, mandatory provider list, independent issuer quorum, and maximum attestation lifetime.
- Fail-closed handling for provider conflicts, missing adapters, stale responses, disabled claim types, and unavailable signer quorum.
- Evidence encryption and storage through injected interfaces; only ciphertext digests enter the attestation payload.
- EIP-712 digest generation and signing delegated to injected encoder/KMS-HSM signer interfaces. No private key handling is implemented in this package.
- Request rate limiting, idempotency, and append-only audit interfaces.
- No raw provider response, evidence, account number, or personal data is written to application logs.

## Run tests

Requires Node.js 22.6+ and npm:

```sh
npm test
npm run typecheck
```

## Required production adapters

Implement and independently review concrete implementations for:

1. `ConsentService`: durable consent storage with atomic use consumption, revocation, requester/purpose/scope/subject matching, expiry, and replay protection.
2. `PolicyRegistry`: signed/controlled claim policy and provider-independence metadata.
3. `ProviderAdapter`: one adapter per officially authorized provider; no scraping or access-control bypass.
4. `EvidenceCipher`: envelope encryption using KMS/HSM-managed keys and authenticated encryption (for example AES-256-GCM); never store plaintext evidence.
5. `EncryptedEvidenceStore`: private object storage, strict IAM, retention/deletion policy, and auditable retrieval.
6. `AttestationEncoder`: exact EIP-712 domain and struct compatibility with the deployed verifier, including chain ID and verifying contract.
7. `OracleSigner`: KMS/HSM-backed signing with rotation, revocation, and signer/claim authorization.
8. `RateLimiter`, `IdempotencyStore`, and `AuditSink`: durable shared infrastructure (e.g. Redis/Postgres/WORM audit storage), not process-local memory.

## Important integration boundary

The current Solidity verifier expects its own exact attestation struct and signature encoding. This package deliberately defines an encoder interface rather than guessing that ABI. Before connecting it, reconcile payload fields, EIP-712 type hash, domain name/version, chain ID, verifying contract, nonce semantics, requester binding, and signature sorting against `src/oracle/AttestationVerifier.sol`. Do not deploy or sign production attestations until that compatibility test passes.

The gateway core is not a production-ready public HTTP service. Put it behind authenticated service-to-service transport, mTLS, network policy, request-size limits, schema validation, and operational monitoring. Never expose provider credentials or signer APIs to browsers.

No real provider integration is enabled by this repository change. A provider may only be enabled after formal access rights, contract, technical documentation, test credentials, privacy review, and legal approval have been verified.
