# TOMAN Smart Commerce & Escrow

**Status:** architecture specification; marketplace, factory, escrow, delivery, and dispute contracts are not yet implemented in this repository.

## Design

TOMAN is the settlement asset. A central `TradeFactory` creates a separate `TradeEscrow` instance for each trade. The factory provides a common entry point and registry; each escrow isolates the assets, parties, milestones, and dispute state of one transaction.

## Planned components

- `TradeFactory`: validates trade parameters, deploys or clones a per-trade escrow, assigns a unique trade ID, and emits the canonical trade-created event.
- `TradeEscrow`: holds TOMAN for one trade and enforces the state machine, milestone accounting, refund rules, and release conditions.
- `MultiSigAgreement`: records buyer/seller (and optional guarantor/inspector) approval of a versioned agreement digest. It does not store confidential contract documents.
- `DeliveryManager`: accepts authorized carrier, buyer, or inspector attestations for delivery milestones.
- `DisputeResolution`: freezes only the disputed trade's settlement path and applies a defined resolution or arbitration outcome.
- `SettlementManager`: coordinates milestone release, refunds, and final settlement.
- Optional later modules: invoice registry, guarantee/insurance, fee manager, reputation, recurring orders, batch settlement.

## Trade state machine

`Created -> Funded -> InProgress -> Delivered -> Settled`

Alternative terminal or exceptional paths:

- `Created -> Cancelled` before funding, subject to agreement.
- `Funded / InProgress -> Disputed` when a valid dispute is opened.
- `Disputed -> Settled` or `Disputed -> Refunded` only after the configured resolution authority acts.
- `Funded -> Refunded` only under explicit cancellation, timeout, or adjudication rules.

No privileged operator may withdraw arbitrary user escrow funds. Emergency controls may pause new trade creation or a narrowly defined transition, but must not redirect or confiscate escrowed funds. Every state transition must be explicit, evented, and covered by tests.

## Funding and release invariants

- Escrow accepts only the configured TOMAN token address and exact measured amounts.
- Use checks-effects-interactions, reentrancy protection, pull-based claims, and safe token transfer wrappers.
- Track per-trade deposits, released amounts, refunded amounts, fees, and remaining escrow; enforce conservation of funds.
- Reject duplicate trade IDs, duplicate milestone IDs, replayed signatures, stale agreement versions, and unauthorized transitions.
- Agreement changes require the required parties to sign the new digest; no unilateral mutation after funding.
- A release must satisfy the exact milestone rule agreed before funding (e.g. buyer confirmation, authorized inspector attestation, or adjudicator decision).
- A timeout must not imply physical delivery. Timeout outcomes must be explicitly negotiated and encoded.
- Disputes affect only the relevant trade and must preserve a complete audit trail.

## Delivery evidence and oracles

A blockchain oracle cannot independently observe that goods physically arrived or match their quality. Delivery can be supported by multiple independent signed claims: carrier scan, buyer confirmation, authorized warehouse receipt, or independent inspector. Evidence files stay encrypted off-chain; only their digest and the minimum attestation metadata may be anchored on-chain.

For high-value trades, policy may require 2-of-3 independent delivery attestations. A dispute path remains available for contradictory evidence, missing delivery, damaged/short shipments, or quality disagreement. Oracle quorum is evidence policy, not a substitute for legal adjudication.

## Optional credit-enabled purchase

A business may request a narrowly scoped credit assessment before offering deferred payment. The flow is:

1. Buyer reviews the stated purpose, data scopes, providers, and expiry.
2. Buyer grants explicit consent for the exact credit/bank claims needed.
3. Oracle Gateway obtains permitted data from authorized providers.
4. The attestation layer returns only the minimum eligibility/risk claim required by the seller's policy.
5. The seller decides whether to offer credit; the raw score and bank records are not published on-chain.
6. If accepted, the agreement and repayment milestones are signed and funded/secured under the selected product terms.

A credit attestation is not itself a loan, guarantee, or proof of repayment capacity. Do not enable automatic bank monitoring or undisclosed credit checks.

## Factory and escrow security

- Prefer audited minimal-proxy clones with immutable implementation/version tracking, or deterministic deployment where operationally justified.
- Factory upgrades must not silently alter existing escrow semantics. Each escrow records its implementation/version and immutable core parameters.
- No factory owner or emergency role may arbitrarily change beneficiaries, token address, amount, or release conditions after funding.
- Restrict roles to pause creation, register approved implementations, and perform narrowly scoped maintenance.
- Use per-trade isolation, non-reentrant state transitions, signature domain separation, nonces, deadlines, and chain/factory binding.
- Add invariant/fuzz tests for conservation, unauthorized releases, partial fills, refunds, disputes, and adversarial callback/reentrancy behavior.

## Build order

1. Define typed trade terms, agreement digest, state machine, and accounting invariants.
2. Implement `TradeFactory` and per-trade `TradeEscrow` with TOMAN-only funding and release/refund.
3. Implement agreement signatures and milestone payments.
4. Implement delivery attestations and dispute/adjudication interface.
5. Integrate Oracle Gateway attestations using the claim-verification interface.
6. Add dashboards, merchant APIs, invoice flows, and optional credit-enabled purchases.
7. Perform independent contract audit and legal review before handling real funds.
