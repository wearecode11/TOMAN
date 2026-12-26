# TOMAN Oracle Gateway (initial service core)

This package is an off-chain orchestration core. It is intentionally provider-neutral and ships with **no live bank, government, credit-bureau, or identity adapter**.

## Implemented

- Explicit, purpose- and scope-bound, read-only consent preflight before sensitive provider calls; final use consumption remains authoritative in `AttestationVerifier -> ConsentRegistry`.
- Configurable claim policy, mandatory provider list, independent issuer quorum, and maximum attestation lifetime.
- Fail-closed handling for provider conflicts, missing adapters, stale responses, disabled claim types, and unavailable signer quorum.
- Evidence encryption and storage through injected interfaces; only ciphertext digests enter the attestation payload.
- Concrete EIP-712 digest generation via viem, matching the Solidity domain and exact Attestation field widths; nonce allocation and signing remain injected interfaces. Claim signing attempts every configured authorized signer, tolerates individual HSM/KMS endpoint failures, verifies each 65-byte ECDSA response by address recovery, and returns a sorted threshold subset only when the configured quorum is met.
- The market-price gateway follows the same signer-failure and recovered-address checks for each independent source's EIP-712 PriceReport quorum.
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

1. `ConsentService`: read-only consent preflight that reads the authoritative ConsentRegistry state and checks requester/purpose/scope/subject matching, expiry, revocation, and remaining uses. Do not consume off-chain; `AttestationVerifier` consumes exactly once on-chain.
2. `PolicyRegistry`: signed/controlled claim policy and provider-independence metadata.
3. `ProviderAdapter`: one adapter per officially authorized provider; no scraping or access-control bypass.
4. `EvidenceCipher`: envelope encryption using KMS/HSM-managed keys and authenticated encryption (for example AES-256-GCM); never store plaintext evidence.
5. `EncryptedEvidenceStore`: private object storage, strict IAM, retention/deletion policy, and auditable retrieval.
6. `NonceReservationStore`: durable, atomic reservation storage (e.g. Redis Lua or a serializable Postgres transaction). The included `VerifierNonceSource` checks the contract's `usedNonce` mapping before reservation; do not use an in-memory counter in production.
7. `ViemAttestationEncoder`: configured with the exact chain ID and verifier address; its EIP-712 struct/domain match `AttestationVerifier.digest`. Scope hashes use `keccak256(abi.encode(string[]))`; evidence bytes and canonical claim JSON use Keccak-256.
8. `AttestationVerifierClient`: re-reads the deployed verifier's digest, refuses a mismatch, requires the requester wallet, and submits `verifyAndStore` with sorted signers.
9. `OracleSigner`: KMS/HSM-backed signing with rotation, revocation, and signer/claim authorization. The gateway verifies that each returned signature recovers the configured signer address; provider adapters must still enforce their own key custody and service authorization.
10. `RateLimiter`, `IdempotencyStore`, and `AuditSink`: durable shared infrastructure (e.g. Redis/Postgres/WORM audit storage), not process-local memory.

## Important integration boundary

The payload mirrors the Solidity `Attestation` struct field-for-field. A deterministic cross-language fixture is asserted by both the TypeScript viem test and the Foundry verifier test; both produce `0xef560c5c7b3007fadd3104daeb2992c1eaaf0cb8abf2094b3389a8162d81e5b8` for the same payload, chain ID, and verifier address. The concrete viem encoder builds the EIP-712 digest using domain name `TOMAN Attestation Verifier`, version `1`, the configured chain ID, and verifier address. The verifier client independently reads `digest(a)` from the target contract and refuses submission if it differs from the signed digest. The nonce source reads `usedNonce(keccak256(abi.encode(subjectCommitment, claimType)), nonce)` and delegates atomic reservation to an injected durable store. A local chain integration test and production adapters are still required before production signing.

The gateway core is not a production-ready public HTTP service. Put it behind authenticated service-to-service transport, mTLS, network policy, request-size limits, schema validation, and operational monitoring. Never expose provider credentials or signer APIs to browsers.

No real provider integration is enabled by this repository change. A provider may only be enabled after formal access rights, contract, technical documentation, test credentials, privacy review, and legal approval have been verified.
