# TOMAN canonical economic specification

**Status:** Phase 1 baseline specification. This document is authoritative for denomination and accounting terminology until superseded by a governance-approved version. It is not proof of reserve custody, redemption capability, legal authorization, or a live market.

## 1. Canonical denomination

- Token: `TOMAN`, ERC-20 with 18 decimals.
- **1 TOMAN = 10 Iranian rial (IRR)**, i.e. one commonly used toman.
- **1,000 TOMAN = 10,000 IRR.**
- The token's 18 decimals are computational precision; they do not change the economic denomination.
- All on-chain token amounts are expressed in TOMAN base units (`1 TOMAN = 10^18` base units).
- IRR amounts used in software and oracle calculations must state whether they are whole rial or 18-decimal fixed-point amounts. Never mix whole units and base units implicitly.

This denomination supersedes any older repository text that says 1 TOMAN = 1,000 IRR. Such text is incorrect and must not be used by contracts, interfaces, APIs, pricing, tests, or legal copy.

## 2. Price relationship to USDT

Let `P_IRR_per_USDT` be the validated market reference price expressed as whole IRR for one USDT. The indicative price of one TOMAN in USDT is:

`P_USDT_per_TOMAN = 10 / P_IRR_per_USDT`

The Solidity helper `TomanPricing.usdtPerTomanWad` implements this conversion using 18-decimal fixed-point values and full-precision multiplication/division. It does not fetch, validate, or attest to a live price.

The inverse is:

`P_IRR_per_TOMAN = 10`

Example only: if 1 USDT = 1,000,000 IRR, then 1 TOMAN = 0.00001 USDT. This is a calculation example, not a live quote or a guaranteed market price.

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

The Solidity helper `TomanPricing.eligibleReserveValueIrrWad` implements fixed-point arithmetic for asset decimals from 0 through 36, rejects haircuts above 100%, and rounds down. It does not establish custody, eligibility, price freshness, concentration caps, or attestation quorum; those belong to later reserve/oracle contracts.

The implementation must use full-precision arithmetic, explicit asset decimals, checked bounds, and a documented rounding direction that never overstates backing. The current arithmetic library is a calculation primitive only; the current ReserveRegistry does not yet call it or maintain per-asset balances.

The aggregate eligible backing is the sum of eligible values across approved reserve assets, after concentration limits and any asset-specific caps. The liability represented by circulating TOMAN is:

`TOMAN liability in IRR = totalSupply(TOMAN) × 10 IRR`

Both sides must use consistent fixed-point units. The solvency invariant is:

`aggregateEligibleBackingIRR >= totalSupply(TOMAN) × 10 IRR`

The initial haircuts, caps, oracle quorum, and asset eligibility are configuration decisions for a later reviewed implementation; they must not be invented or silently hard-coded in Phase 1. DOTO is volatile and must have conservative haircut/caps and stress controls. USDT and DAI have depeg, issuer, bridge, custody, and chain risks. No asset is automatically eligible merely because it is accepted by a wallet or DEX.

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
- Enforce asset eligibility, haircuts, caps, freshness, signer quorum, unique report IDs, and replay protection.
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

Spot valuation may begin with the user-selected BitBank/Bit3 source only after its official API, symbols, units, availability, and access terms are verified. The adapter must reject stale or malformed data, enforce bounds, record timestamps and source identity, and halt issuance on uncertainty. A single source is not sufficient for leveraged-trading liquidations; that module requires independent corroborating sources and fail-closed behavior.

## 8. Security, privacy, and governance

- No raw identity, bank account, statement, credential, or personal document data on-chain.
- On-chain records should contain only minimal identifiers, commitments, evidence hashes, timestamps, expiry, schema version, and revocation references.
- Off-chain evidence must be encrypted, access-controlled, purpose-limited, and auditable.
- Material reserve policy changes, asset eligibility, caps, and risk parameters are governed through both chambers and the 72-hour timelock.
- Emergency controls must not grant an operator unilateral minting, reserve withdrawal, or governance bypass powers.

## 9. Implementation boundary

The current single-value `ReserveRegistry.verifiedBacking` and the current issuance controller do not yet implement this multi-asset accounting model. The current redemption controller's single-operator payout-reference flow does not satisfy the threshold settlement rules above. This document specifies the target; subsequent phases must implement and test it. No bank, oracle, bridge, DEX, or custodian integration is represented as live by this specification.

## 10. Required consistency rule

Any older document, UI label, API schema, test fixture, or contract comment that conflicts with this specification must be corrected before production deployment. In particular, do not reintroduce the obsolete 1,000-IRR-per-TOMAN definition.
