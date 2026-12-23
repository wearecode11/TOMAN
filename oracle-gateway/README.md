# TOMAN Oracle Gateway (initial service core)

This package is an off-chain orchestration core. It is intentionally provider-neutral and ships with **no live bank, government, credit-bureau, or identity adapter**.

## Implemented

- Explicit, purpose- and scope-bound, read-only consent preflight before sensitive provider calls; final use consumption remains authoritative in `AttestationVerifier -> ConsentRegistry`.
- Configurable claim policy, mandatory provider list, independent issuer quorum, and maximum attestation lifetime.
- Fail-closed handling for provider conflicts, missing adapters, stale responses, disabled claim types, and unavailable signer quorum.
- Evidence encryption and storage through injected interfaces; only ciphertext digests enter the attestation payload.
- Concrete EIP-712 digest generation via viem, matching the Solidity domain and exact Attestation field widths; nonce allocation and signing remain injected interfaces.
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
6. `NonceReservationStore`: a durable, atomic reservation store (e.g. Redis with Lua or a serializable Postgres transaction). The included on-chain nonce source checks the verifier mapping before reservation; do not use an in-memory counter in production.
7. `NonceSource`: durable, concurrency-safe nonce allocation that checks `usedNonce(keccak256(abi.encode(subjectCommitment, claimType)), nonce)` on the target verifier.
8. `AttestationEncoder`: configured with the exact chain ID and verifier address; its EIP-712 struct and domain match `AttestationVerifier.digest`. Scope hashes use `keccak256(abi.encode(string[]))`; encrypted evidence bytes and canonical claim JSON use Keccak-256.
9. `OracleSigner`: KMS/HSM-backed signing with rotation, revocation, and signer/claim authorization.
10. `RateLimiter`, `IdempotencyStore`, and `AuditSink`: durable shared infrastructure (e.g. Redis/Postgres/WORM audit storage), not process-local memory.

## Important integration boundary

The payload now mirrors the Solidity `Attestation` struct field-for-field, including consent ID, scopes hash, nonce, and integer widths. The encoder must still implement the exact EIP-712 type hash/domain (name `TOMAN Attestation Verifier`, version `1`, chain ID, verifier address), `keccak256(abi.encode(scopes))` compatibility with ConsentRegistry, and a durable nonce allocator. Signatures are sorted by signer address for OracleRegistry quorum validation. A concrete encoder/chain compatibility test is still required before production signing.

The gateway core is not a production-ready public HTTP service. Put it behind authenticated service-to-service transport, mTLS, network policy, request-size limits, schema validation, and operational monitoring. Never expose provider credentials or signer APIs to browsers.

No real provider integration is enabled by this repository change. A provider may only be enabled after formal access rights, contract, technical documentation, test credentials, privacy review, and legal approval have been verified.
