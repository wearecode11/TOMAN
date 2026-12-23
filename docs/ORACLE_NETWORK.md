# TOMAN Oracle & Verification Network

**Status:** Solidity registry, consent, and attestation primitives plus an initial off-chain TypeScript gateway core are implemented on the development branch. No live provider connection or production deployment is claimed.

## Accepted architecture decisions

1. **Multi-oracle:** provider adapters are independent, replaceable modules. No single API vendor is a permanent protocol dependency.
2. **Privacy-minimal:** raw identity, bank, credit, tax, and document data stay off-chain in encrypted systems. Public-chain data is limited to the minimum signed claim/attestation metadata needed for verification, expiry, audit, and revocation.
3. **Consent-based banking and credit:** a bank or credit inquiry requires a valid, purpose-bound user consent and an authorized provider route. No background or blanket account monitoring.

## Trust and data flow

`User / Business` -> `Consent & Identity API` -> `Oracle Gateway` -> `Provider Adapter` -> `Authorized data source`

The normalized response is checked by the attestation service, signed by an authorized oracle key, and optionally anchored on the canonical chain:

`Provider response` -> `Schema + signature + policy validation` -> `Attestation` -> `OracleRegistry / claim registry` -> `Consumer contract`

The chain must never call a government, bank, or credit-provider API directly. API credentials, OAuth tokens, mTLS keys, encryption keys, and raw responses must never be placed in Solidity storage, calldata, events, frontend bundles, or public logs.

## Modular components

### Off-chain services

- **Oracle Gateway:** authentication, authorization, consent checks, request routing, rate limits, retries, circuit breakers, provider health, request idempotency, and audit records.
- **Provider Adapter SDK:** a versioned interface for each government, bank, credit, or private provider. Adapters normalize provider-specific schemas without exposing vendor details to consumer contracts.
- **Consent Service:** records the subject, relying party, purpose, claim scopes, provider scope, issue time, expiry, withdrawal time, and proof of consent.
- **Attestation Service:** validates source authenticity, schema version, subject binding, freshness, signer authorization, and policy before signing.
- **Encrypted Evidence Store:** encrypted raw responses and supporting documents with strict access controls, retention limits, and auditable access. Store only a content digest on-chain when anchoring is necessary.
- **Key Management:** KMS/HSM-backed signing keys, rotation, threshold signing for high-impact claims, and emergency key revocation.

### On-chain contracts (implemented in the development branch)

- `OracleRegistry`: authorized oracle identities, signer keys, supported claim types, status, and key-rotation/revocation.
- `ConsentRegistry` (optional anchoring): consent commitment, scope hash, relying-party commitment, expiry, and withdrawal marker. Detailed consent records remain off-chain.
- `AttestationRegistry`: attestation digest, subject commitment, claim type, issuer, issue/expiry times, schema version, and revocation reference.
- `AttestationVerifier`: reusable verification of issuer authorization, expiry, revocation, subject, claim type, and threshold-signature policy.
- `OracleDisputeRegistry`: dispute status and adjudication reference; it does not autonomously decide real-world facts.

Contracts should store only what downstream contracts actually need. Avoid emitting bank balances, turnover, national identifiers, credit scores, phone numbers, addresses, or document contents in events.

## Attestation envelope

The canonical signed payload should include:

| Field | Meaning |
| --- | --- |
| `schemaVersion` | Versioned claim schema |
| `attestationId` | Unique, non-reusable identifier |
| `subjectCommitment` | Keyed or privacy-preserving subject binding; never a plain hash of a guessable identifier |
| `claimType` | Typed claim such as identity-match or account-owner-match |
| `claimValue` | Minimal result or coarse category only; sensitive details stay encrypted off-chain |
| `issuerId` | Registered provider/oracle identity |
| `issuedAt`, `expiresAt` | Freshness window |
| `nonce` | Replay protection |
| `purposeHash`, `consentId` | Purpose and consent binding where applicable |
| `evidenceHash` | Digest of encrypted evidence, not the evidence itself |
| `jurisdiction` | Applicable jurisdiction/source domain |
| `signature` | Oracle signature or threshold signature |

A consumer must verify the subject, claim type, issuer, expiry, revocation, nonce, purpose, and required oracle threshold. Expired claims must fail closed for risk-sensitive actions.

## Claim families and provider adapters

Initial claim taxonomy:

- **Identity:** identity match, active/liveness status where legally available, age threshold, phone-to-identity match, legal-person existence, authorized signatory.
- **Banking:** IBAN/account ownership match, user-authorized payment confirmation, account activity summary, turnover band, returned-check/arrears indicator where legally available.
- **Credit:** score band, risk band, repayment/obligation status, eligibility threshold. Do not publish a raw score unless strictly required and explicitly consented to.
- **Business and tax:** registration status, tax/economic identifier validation, license validity, invoice authenticity.
- **Employment and social security:** narrowly scoped employment or contribution status when a lawful provider route exists.
- **Agriculture and logistics:** permits, supplier credentials, shipment milestones, carrier/inspector attestations, product batch provenance.

Provider examples such as Civil Registration services, banks/open-banking providers, tax and licensing services, and private credit-information companies (including providers such as Etebarito) are integration targets, not confirmed live integrations. Every adapter remains disabled until its official API, contract/permission, data-processing basis, technical documentation, and test credentials are verified. No access-control bypass or scraping of restricted government systems is permitted.

## Consent policy

A consent grant is not a blanket authorization. It must bind:

- the verified subject;
- the requesting business/application;
- exact claim scopes (for example, account ownership versus 90-day turnover band);
- stated purpose (for example, credit assessment for one trade);
- provider/source scope where applicable;
- expiry and maximum request count;
- withdrawal and deletion/retention policy.

Withdrawal blocks future requests. Previously issued attestations remain verifiable only until expiry or revocation; relying parties must re-check status at decision time. A withdrawal cannot undo a lawful, completed transaction record, but it must stop future access and trigger the applicable data-retention workflow.

## Multi-oracle policy

- Use independent provider adapters and independent signing keys.
- Critical claims (identity uniqueness, reserve evidence, high-value payment or delivery claims) may require a configurable threshold, e.g. 2-of-3 independent attestations.
- Multiple keys operated by the same provider do not count as independent sources.
- Define source independence, conflict handling, freshness, fallback, and quorum per claim type.
- If the required quorum is unavailable or sources conflict, return **unknown / pending review**, never fabricate a positive result.
- Provider outage must not silently downgrade a multi-source rule to a single source.

## Security and operations

- OAuth2/mTLS where supported; secrets in KMS/HSM-backed secret stores.
- Signed webhooks, request IDs, idempotency keys, replay protection, timestamp windows, rate limits, and immutable audit trails.
- Key rotation, revocation, incident response, provider suspension, and schema migration.
- Data minimization, encryption at rest/in transit, role-based access, least privilege, retention/deletion schedules, and access logging.
- Never put PII or secrets in application logs, analytics, crash reports, or public issue trackers.
- Do not use a credit or identity result as an automatic irreversible sanction. Provide a review/appeal path for disputed or stale information.

## Delivery sequence

1. Define claim schemas, threat model, consent policy, and provider-independent adapter interface.
2. Implement mock providers and deterministic integration tests.
3. Implement gateway, consent service, encrypted evidence store, and attestation signing/verification.
4. Implement registry/verifier contracts and test expiry, revocation, threshold, replay, and issuer compromise.
5. Add one real provider only after formal access and technical validation; then add providers independently.
6. Conduct privacy, security, legal, and independent smart-contract reviews before production use.

## Implemented gateway core (development branch)

The initial implementation lives in `oracle-gateway/` and is a provider-neutral service core, not a public HTTP server.

- Gateway performs a read-only consent preflight before sensitive provider calls; the final use is consumed exactly once by `AttestationVerifier -> ConsentRegistry` when the requester submits the signed attestation.
- Claim policies define mandatory provider IDs, quorum, consent requirement, and maximum lifetime. Missing providers or conflicting source values fail closed.
- Provider evidence is passed through an injected encryption interface and stored via an encrypted-evidence interface; only digests are included in the attestation.
- The output payload mirrors the Solidity `AttestationVerifier.Attestation` field set. `ViemAttestationEncoder` computes the EIP-712 digest with the exact domain and field widths. Claim policy selects exact registered signer addresses and signatures are sorted for `OracleRegistry.verifyQuorum`.
- `AttestationVerifierClient` re-reads the deployed contract's `digest(a)` and refuses submission on mismatch, then submits `verifyAndStore` from the requester wallet. `VerifierNonceSource` checks the on-chain `usedNonce` mapping and delegates atomic reservations to a durable-store interface. Durable production adapters, KMS/HSM signing, and an executed local-chain integration test remain outstanding.
- Unit tests cover consent requirement, source disagreement, expiry, claim lifetime, payload fields, and signer ordering.

Do not deploy the gateway as a public endpoint or issue production signatures until the injected adapters are implemented and independently reviewed.

## Explicit non-goals

This design does not assert that TOMAN currently has access to Civil Registration, Central Bank, bank, tax, credit bureau, Etebarito, or other government/private databases. Access depends on provider availability, contracts, official authorization, user consent, and applicable law. A signed oracle statement is evidence from an issuer, not cryptographic proof that a bank balance or real-world fact is true.


## Repository implementation status

The Solidity components now include `OracleRegistry.sol`, `ConsentRegistry.sol`, and `AttestationVerifier.sol`, with Foundry tests. The verifier enforces consent policy, claim-specific maximum lifetime, nonce/attestation replay protection, quorum signatures, and signer-specific revocation. These contracts and the gateway core remain development components and require deployment wiring, independent review, and production adapter implementations.
