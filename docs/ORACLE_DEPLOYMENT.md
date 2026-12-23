# Oracle network deployment and operations guide

This guide describes deployment wiring for the initial on-chain oracle primitives. It is not a production deployment checklist or evidence of provider access.

## Contracts

- `OracleRegistry`: claim-scoped signer allowlist, expiry, and quorum.
- `ConsentRegistry`: user-wallet consent grants, exact requester, purpose, scope, expiry, max uses, and revocation.
- `AttestationVerifier`: EIP-712 signature verification, nonce/replay protection, consent enforcement by claim type, and minimal attestation anchoring.

## Deployment order and role wiring

1. Deploy `OracleRegistry(admin, oracleAdmin)`.
2. Deploy `ConsentRegistry(admin, temporaryConsumer)`. The temporary consumer can be the deployer multisig for setup; remove it after the verifier is authorized.
3. Deploy `AttestationVerifier(admin, attestationAdmin, oracleRegistry, consentRegistry)`.
4. Grant `CONSENT_CONSUMER_ROLE` on ConsentRegistry to the AttestationVerifier address.
5. Revoke `CONSENT_CONSUMER_ROLE` from the temporary consumer and any deployer EOA.
6. Configure each claim type in OracleRegistry: authorized signer addresses, signer expiry, and quorum threshold.
7. Set a non-zero maximum lifetime for every enabled claim type using `setMaxAttestationLifetime`. The verifier rejects claim types without this policy and rejects attestations whose `expiresAt - issuedAt` exceeds the configured maximum. Use shorter limits for volatile bank and credit claims.
8. Set `consentRequiredForClaim[claimType]` through `setConsentRequired` for all bank, credit, and other consent-gated claim types. Treat this as a deny-by-default deployment policy; do not enable a sensitive claim until its consent rule is set and tested.
9. Transfer admin and oracle-admin roles to reviewed multisig/timelock governance. Do not leave production roles on a single EOA.
10. Verify deployment bytecode, constructor arguments, role holders, signer set, quorum values, and consent flags independently before enabling any consumer.

## Signing and verification protocol

Oracle signers sign the EIP-712 digest returned by `AttestationVerifier.digest(attestation)`. The signer address array and signatures array must have the same length and matching index order. Signer addresses must be strictly ascending, unique, and currently authorized for the exact claim type in OracleRegistry. A successful verification consumes the attestation ID and the subject+claim nonce.

The caller must equal the `requester` argument. For consent-required claims, the consent must match the subject commitment, requester, purpose hash, and scopes hash; it must be unexpired, unrevoked, and below its use limit.

## Important boundaries

- The contract does not authenticate that a wallet is the real-world owner of a subject commitment. Identity proofing and wallet binding are responsibilities of the authorized identity provider and the off-chain gateway.
- The EVM verifies that registered keys signed a claim; it cannot prove the source database's underlying facts are true.
- Consent withdrawal blocks future verification, but already anchored attestations require expiry/revocation checks by every consumer.
- Raw PII, bank statements, credit scores, API credentials, and source responses must never be passed in calldata or events.
- Claim schemas, key-compromise response, source independence, and legal retention rules still require formal policy and independent review. Maximum attestation lifetime is enforced per claim type by the verifier.
- A claim type must not be used by a consumer until its quorum, consent requirement, freshness policy, and dispute path have been explicitly configured and tested.

## Current implementation limitations

The verifier anchors a hash of the claim value and evidence digest, not raw claim values or evidence. It enforces a configured non-zero maximum lifetime per claim type and restricts revocation to the attestation admin or an actual signer of that specific attestation. Provider source metadata registry, threshold signing service, off-chain gateway, encrypted evidence store, and provider adapters remain required before production.
