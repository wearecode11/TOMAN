# TOMAN Stage 7 — Independent Security Review Package

**Purpose:** scope and evidence checklist for an independent Solidity/application security firm. This document is not a completed audit, certification, or guarantee.

## Code in scope

- src/commerce/TradeFactory.sol
- src/commerce/TradeEscrow.sol
- test/TradeEscrow.t.sol
- commerce-api/src/server.ts
- commerce-api/src/attestations.ts
- commerce-api/src/evidence-store.ts
- commerce-api/src/nonce-store.ts
- commerce-api/src/case-store.ts
- commerce-ui/src/main.js
- commerce-sdk/src/index.ts
- Deployment integration: script/DeployToman.s.sol, deployment-ui/src/main.js, generated ABI/bytecode artifact flow.

## Main protocol invariants

1. Every trade is a separate clone with factory-pinned implementation and isolated storage.
2. Seller approval is EIP-712/ERC-1271 and binds chain, Factory, buyer, seller, arbitrator, delivery attestor, total amount, milestone array, funding deadline, refund-after time, agreement digest and signature expiry.
3. Funding is buyer-only, exact, single-use, and must occur before the signed deadline.
4. Funding deadline is at least 24h after creation; refund-after must be at least 24h after the funding deadline.
5. The 1–32 milestone amounts sum exactly to the signed total.
6. Milestone release requires the separately named attestor's EIP-712 signature over trade ID, milestone ID, evidence hash, delivery time and validity.
7. Delivery proofs are not accepted from the future, older than 30 days, or outside the bounded signature-validity window.
8. The buyer's 24h challenge window precedes release; an open dispute freezes the affected trade's settlement.
9. Buyer refund requests only open after the signed refund-after timestamp and are subject to a 24h seller challenge window.
10. A named arbitrator or mutually signed buyer/seller decision allocates exactly the remaining balance and has a 24h execution delay.
11. Claims are pull-based and beneficiary-bound; no generic factory/administrator sweep/redirect exists.
12. Escrow token balance must be at least remaining escrow liability plus claimable amounts after settlement operations.

## Off-chain trust assumptions

- The delivery-attestor private key represents a real carrier, inspector or other authorized evidence verifier. The EVM verifies the signature, not the physical delivery.
- The arbitrator is genuinely independent, has accepted the published rules, and will remain available. If absent and no mutual resolution exists, funds remain locked.
- The current API evidence key is process-managed and local. The current nonce reservation and case docket are filesystem-backed. These are development/single-host adapters, not hardened distributed production services.
- The API must run behind authenticated ingress. It does not implement full user login, organization administration, mTLS, KMS/HSM, object-storage retention controls or a distributed database.
- Client-side validation is convenience only. The contract is authoritative for state transitions.
- EIP-712 signatures prove key authorization, not truthfulness, legal identity or legal enforceability.

## CI evidence to record

Latest CI links and exact source revisions must be copied into the final independent audit report after the current workflow run completes:
- Solidity build/test + deploy UI artifact build.
- Commerce API tests and TypeScript typecheck.
- Commerce UI Vite production build.
- Commerce SDK TypeScript typecheck.
- Existing oracle gateway checks are a separate package.
- Fork/invariant/fuzz tests for all escrow transitions and deployed DotOne bytecode should be added by the auditor / release pipeline.

## Required independent audit work

- Clone initialization, factory immutable pinning, signature replay/domain separation, EIP-1271 handling.
- Exact funding, malicious/non-standard ERC-20 behavior, fee-on-transfer handling and reentrancy.
- State-machine reachability, settlement conservation, milestone overlap, pending release vs refund, dispute race conditions, and arithmetic bounds.
- EIP-712 delivery attestation field binding, signer substitution, time bounds, freshness and replay across clone/trade/milestone/chain.
- Arbitrator key compromise, arbitrator unavailability, signed mutual resolution, nonce reuse, split bounds and stale decisions.
- Token global pause/freeze interaction with escrow claims; stuck-claim recovery; token upgrade assumptions (if applicable).
- Minimal-proxy initcode/implementation address, bytecode verification and Factory deployment trust.
- API path traversal, SSRF, DoS, rate-limit bypass, CORS, content-type spoofing, evidence upload/read authorization, nonce races, case tampering, private file permissions, encryption key exposure and log leakage.
- UI transaction parameter tampering, user wallet/role confusion, chain mismatch, signature replay, API-origin spoofing and malicious browser extensions.
- SDK EIP-712 digest equality, ABI compatibility and transport errors.
- Deployed bytecode/source/constructor args must match audited release tag and commit.

## Explicit non-claims

- Green CI is not a security audit.
- Local AES-GCM is not KMS/HSM-grade key management.
- A delivery signature is not automatic evidence that a package physically arrived.
- A named arbitrator wallet is not proof of an independent licensed arbitration organization.
- No mainnet deployment or funded escrow is part of this implementation.
