# TOMAN canonical economic specification

**Status:** Phase 1 baseline specification. This document is authoritative for denomination and accounting terminology until superseded by a governance-approved version. It is not proof of reserve custody, redemption capability, legal authorization, or a live market.

## 1. Canonical denomination

- Token: `TOMAN`, ERC-20 with 18 decimals.
- **1 project TOMAN = 1,000 Iranian rial (IRR)**. This is the token's defined unit and is intentionally distinct from the colloquial toman used in everyday Iranian market quotes (10 IRR).
- **1,000 TOMAN = 1,000,000 IRR.**
- The token's 18 decimals are computational precision; they do not change the economic denomination.
- All on-chain token amounts are expressed in TOMAN base units (`1 TOMAN = 10^18` base units).
- IRR amounts used in software and oracle calculations must state whether they are whole rial or 18-decimal fixed-point amounts. Never mix whole units and base units implicitly.

This denomination supersedes older repository text that says 1 TOMAN = 10 IRR. Such text describes the colloquial toman, not the TOMAN token unit, and must not be used by contracts, interfaces, APIs, pricing, tests, or legal copy.

## 2. Price relationship to USDT

Let `P_IRR_per_USDT` be the validated market reference price expressed as whole IRR for one USDT. The indicative price of one TOMAN in USDT is:

`P_USDT_per_TOMAN = 1,000 / P_IRR_per_USDT`

The Solidity helper `TomanPricing.usdtPerTomanWad` implements this conversion using 18-decimal fixed-point values and full-precision multiplication/division. It does not fetch, validate, or attest to a live price.

The inverse is:

`P_IRR_per_TOMAN = 1,000`

Example only: if 1 USDT = 1,000,000 IRR, then 1 TOMAN = 0.001 USDT. This is a calculation example, not a live quote or a guaranteed market price.

The nominal IRR denomination does not guarantee a USDT exchange rate. Market price, redemption access, reserve quality, fees, liquidity, and legal/operational restrictions can cause deviations.

## 3. Reserve assets and valuation

The intended reserve asset classes are:
- IRR cash/bank balances that are legally held, settled, reconciled, and independently attested;
- USDT;
- DAI;
- DOTO.

Each asset must have its own ledger entry and independently configured:
- verified asset contract/currency identifier and decimals;
- verified quantity and evidence reference;
- valuation source and timestamp;
- haircut in basis points;
- concentration cap and total exposure cap;
- eligibility status, expiry/staleness policy, and attestor set.

For each asset, calculate conservative eligible value in IRR:

`eligibleValueIRR = quantity × priceIRRPerAsset × (10,000 - haircutBps) / 10,000`

The Solidity helper `TomanPricing.eligibleReserveValueIrrWad` implements full-precision base-unit normalization for asset decimals from 0 through 36, rejects haircuts above 100%, and rounds down. `ReserveRegistry` now calls this helper for its multi-asset ledger and applies configured asset and aggregate caps, concentration limits, and price-age checks. It does not establish custody, bank settlement, or the truth of an off-chain attestation.

The implementation uses full-precision arithmetic, explicit asset decimals, checked bounds, and round-down behavior that never overstates backing. `ReserveRegistry` calls the arithmetic helper for each configured asset and verifies ERC-20 contract code plus the token's on-chain `decimals()` value before accepting the asset configuration. This is software enforcement of reported quantities and configured prices; it is not proof of off-chain custody.

The aggregate eligible backing is the sum of eligible values across approved reserve assets, after concentration limits and any asset-specific caps. The liability represented by circulating TOMAN is:

`TOMAN liability in IRR = totalSupply(TOMAN) × 1,000 IRR`

Both sides must use consistent fixed-point units. The issuance authorization rule is:

`newMint <= max(aggregateEligibleBackingIRR / 1,000 - totalSupply(TOMAN), 0)`

Full backing is the target operating policy, not a condition that may prevent the Registry from recording a truthful loss or governance risk reduction. If an attested custody decrease, oracle correction, haircut increase, asset disablement or aggregate-cap reduction makes existing TOMAN under-backed, the Registry records the updated facts/policy, `availableBacking()` becomes zero, and `IssuanceController` blocks all new minting until eligible backing is restored. Existing liabilities remain visible through `isFullyBacked() == false`; they are not hidden by reverting a truthful reserve update. Quantities already locked for pending redemptions cannot be reduced by a separate custody decrease.

The contract now exposes the haircut, cap, concentration, price-age and asset-eligibility controls; their actual values must be approved and configured through the governance process before an asset is enabled. No default haircut or cap is silently hard-coded. DOTO is volatile and must have conservative haircut/caps and stress controls. USDT and DAI have depeg, issuer, bridge, custody, and chain risks. No asset is automatically eligible merely because it is accepted by a wallet or DEX.

**Important distinction:** accepting USDT, DAI, or DOTO as reserve assets is a proposed collateral policy, not proof that the token is redeemable for those assets or that the IRR denomination is guaranteed. Actual custody, price feeds, legal rights, liquidity, and redemption operations are required.

## 4. Three separate accounting ledgers

These ledgers must never be merged:

1. **Reserve backing:** assets eligible under the reserve policy. Only verified, eligible, haircut-adjusted value may support issuance.
2. **Market liquidity:** assets deposited in TOMAN/USDT, TOMAN/DAI, or TOMAN/W-DOTO pools. Pool balances and LP positions do not count as backing.
3. **Trade escrow:** TOMAN deposited by a buyer for a specific trade. It is a user liability held for that trade, not protocol reserve or market-making capital.

Trading fees and treasury assets are also not reserve backing unless separately transferred into eligible custody, reconciled, valued, and attested under the reserve policy.

## 5. Issuance rules

- Issue only after the reserve asset is actually received, settled, reconciled, verified, and accepted under the reserve policy.
- Calculate unused issuance capacity from aggregate eligible backing minus outstanding TOMAN liability, not from a manually entered untyped number.
- Enforce asset eligibility, haircuts, caps, freshness, price-source signer quorum, unique report IDs, and replay protection. The new deployment path routes reserve quantity updates through `ReserveAttestationController`: five independent EOA signers approve a complete custody snapshot with a 3-of-5 EIP-712 quorum, per-asset sequential nonce, unique report ID, evidence hash, `observedAt` and short `validUntil`. The controller is the only `ATTESTOR_ROLE` holder; `ReserveRegistry.reconcileAssetBalanceAt` stores the signed observation time rather than transaction submission time. This is an on-chain approval of off-chain custody evidence, not proof of the underlying balance. Production still requires independent reconciliation, protected evidence storage, key custody/rotation and audit.
- Stop new issuance if reserve data is stale, disputed, over cap, insufficient, or the valuation service is unavailable.
- A report hash is an audit reference; it is not cryptographic proof that a bank or custodian holds the stated asset.

## 6. Redemption rules

A redemption request must bind at minimum:
- unique request ID and requester;
- TOMAN amount;
- selected payout asset/currency;
- normalized payout amount and quote/version;
- beneficiary commitment (not raw personal data);
- fees, expiry, nonce, and state;
- threshold settlement attestations tied to that exact request.

The selected payout asset must be available and legally/operationally payable. Burning TOMAN and reducing the corresponding reserve liability must be atomic. A hash supplied by one operator is not proof of payment. Cancellation, timeout, rejection, disputes, signer revocation, and payment-vs-cancellation races require explicit state transitions and tests.

## 7. Oracle requirements

The source-aware signed price aggregation core is documented in [PRICE_ORACLE.md](PRICE_ORACLE.md). It is separate from the claims/identity attestation subsystem.

Temporary source adapters for Nobitex USDT/IRR and Wallex USDT/common-toman exist for `IRR_PER_USDT`; DotOne Swap's public DOTO endpoint is isolated to `USDT_PER_DOTO`. The DotOne DOTO pair must be corroborated/verified on-chain, and DAI needs its own `IRR_PER_DAI` feed. These adapters are not connected to a live polling/signing/submission service. Bit3 remains the target provider after its official API contract is supplied and verified. A single source is not sufficient for leveraged-trading liquidations; that module requires independent corroborating sources and fail-closed behavior.

## 8. Security, privacy, and governance

- No raw identity, bank account, statement, credential, or personal document data on-chain.
- On-chain records should contain only minimal identifiers, commitments, evidence hashes, timestamps, expiry, schema version, and revocation references.
- Off-chain evidence must be encrypted, access-controlled, purpose-limited, and auditable.
- Material reserve policy changes, asset eligibility, caps, and risk parameters are governed through both chambers and the 72-hour timelock.
- Emergency controls must not grant an operator unilateral minting, reserve withdrawal, or governance bypass powers.

## 9. Implementation boundary

The current `ReserveRegistry` maintains independent IRR/USDT/DAI/DOTO quantities, uses `TomanPricing` and `TomanPriceOracle` reads for eligible valuation, applies configurable per-asset haircuts/caps/concentration limits and a global aggregate cap, and converts IRR backing to TOMAN base units by dividing by 1,000. `IssuanceController` consumes this computed `availableBacking`. New deployments add `ReserveAttestationController`, which requires a 3-of-5 EIP-712 quorum for each full reserve quantity snapshot, enforces a per-asset nonce and short signature lifetime, and persists the exact signed observation timestamp in the Registry. The signer quorum authenticates the attestation, but reserve quantities still depend on off-chain custody evidence and independent reconciliation. The old redemption callback without a payout-asset identifier is deliberately rejected; Stage 4 must implement asset-specific, request-bound redemption settlement. No bank, oracle feed, bridge, DEX, or custodian integration is represented as live.

## 10. Required consistency rule

Any older document, UI label, API schema, test fixture, or contract comment that conflicts with this specification must be corrected before production deployment. In particular, do not reintroduce the obsolete 1,000-IRR-per-TOMAN definition.
