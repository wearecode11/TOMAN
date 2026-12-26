# TOMAN multi-asset reserve ledger

## Status

**Implemented in the development branch:** per-asset reserve balances and evidence reports, oracle-based valuation, haircuts, quantity and value caps, concentration limits, a global aggregate cap, issuance-capacity calculation, and a 3-of-5 EIP-712 ReserveAttestationController with timestamp-bound complete-balance snapshots.

**Not operational:** no reserve custodian/bank account or independent reconciliation provider is connected; no production reserve signer/KMS/HSM service or key ceremony is connected; no live price polling/signing/submission service is connected; the supported DotOne-side USDT/DAI/WDOTO token addresses have not all been independently verified; no independent reserve audit is complete.

## 1. Canonical denomination and liability

- 1 TOMAN = 1,000 IRR.
- TOMAN has 18 decimals.
- `totalSupply()` is in TOMAN base units.
- Reserve valuations are 18-decimal IRR WAD.
- TOMAN liability in 18-decimal IRR WAD is `totalSupply * 1_000` (because 1 TOMAN = 1,000 IRR).
- Backing converted to TOMAN base units is `eligibleBackingIrrWad / 1,000`, rounded down. For example, 1,000 whole IRR is `1,000e18` IRR WAD and supports at most `1e18` TOMAN base units (1 TOMAN), before any caps or other risk constraints.

The contract exposes:

- `aggregateEligibleBackingIrrWad()` — sum of eligible asset values after per-asset haircut/value caps and concentration checks, before the global cap.
- `eligibleBackingIrrWad()` — the aggregate value capped by `aggregateReserveCapIrrWad`.
- `verifiedBacking()` — eligible global-capped backing in TOMAN base units.
- `availableBacking()` — `max(verifiedBacking() - token.totalSupply(), 0)`.
- `assetValuation(assetId)` — price, gross value, eligible value, and observation timestamp for one enabled reserve asset.

`IssuanceController.issue` remains the only mint entry point and uses `availableBacking()`. If an attested custody snapshot, fresh oracle correction or governance-approved policy tightening (higher haircut, asset disablement, lower per-asset cap or lower aggregate cap) reveals that existing TOMAN supply is under-backed, the Registry records that updated quantity/policy instead of reverting to preserve an obsolete solvency ratio. `availableBacking()` becomes zero (or its valuation call fails closed when data is stale/invalid), so new issuance stops; `isFullyBacked()` exposes the shortfall. A decrease cannot consume quantities already locked for pending redemptions.

## 2. Supported asset identifiers and price orientation

Asset IDs are fixed hashes of `IRR`, `USDT`, `DAI`, and `DOTO`.

| Asset | Quantity unit | Price pair used | Price orientation | Asset kind |
| --- | --- | --- | --- | --- |
| IRR | whole rial (decimals 0) | none; fixed 1 IRR/IRR | IRR per IRR | Offchain |
| USDT | configured token base units (normally 6 decimals) | `IRR_PER_USDT` | IRR per USDT | ERC20 |
| DAI | configured token base units (normally 18 decimals) | `IRR_PER_DAI` | IRR per DAI | ERC20 |
| DOTO | configured native or wrapped-token base units (normally 18 decimals) | `USDT_PER_DOTO` × `IRR_PER_USDT` | (USDT per DOTO) × (IRR per USDT) | Native or ERC20 |

`IRR_PER_DOTO` is not used by the new DOTO reserve path. The orientation is deliberately explicit so that USDT-per-DOTO cannot be confused with IRR-per-USDT.

For DOTO, the effective IRR price is:

`IRRPerDOTO = (USDTPerDOTO × IRRPerUSDT) / 10^18`

Both prices must be present and fresh. The oldest of the two observation timestamps is used as the DOTO valuation timestamp.

## 3. Asset policy configuration

Each configured asset has:

| Field | Meaning |
| --- | --- |
| `kind` | `Offchain`, `ERC20`, or `Native` |
| `assetAddress` | Exact token address for ERC20; zero for IRR off-chain balance or native DOTO |
| `decimals` | Native smallest-unit precision, 0 to 36 |
| `haircutBps` | Conservative reserve discount, 0 to 10,000 |
| `maxConcentrationBps` | Maximum share of the aggregate eligible reserve value |
| `maxPriceAgeSeconds` | Maximum age for the source price; IRR uses zero because its conversion is fixed |
| `maxReportAgeSeconds` | Maximum age for a reserve custody snapshot; required for each asset and capped at 30 days |
| `maxQuantity` | Maximum reported quantity in native smallest units |
| `maxEligibleValueIrrWad` | Maximum eligible value counted for that asset, in IRR WAD |
| `pricePairId` | Exact pair ID for the price-oracle contract |
| `enabled` | Whether the asset contributes to backing and can accept new reports |

The policy is configured through `configureAsset`. For ERC-20 assets, the contract requires deployed bytecode and reads `decimals()` from the token; the configured decimal count must match the on-chain value. This check prevents an incorrect decimal setting from artificially inflating or shrinking reserve valuation. Asset identity (kind, token address, decimals, and price pair) cannot change while a balance is recorded. Haircuts, risk caps, price age, and enabled status can be adjusted by the admin; on mainnet that admin is intended to be the governance timelock. The `maxReportAgeSeconds` policy is separate from oracle price freshness: it limits how long the last custody observation may support backing. The value is also enforced when a new signed snapshot is submitted.

The global `aggregateReserveCapIrrWad` is set separately by `setAggregateReserveCap`. A zero global cap is invalid and prevents backing/issuance calculation.

No default haircut or cap is hard-coded as an investment or risk-policy decision. The governance process must approve values after legal, custody, liquidity, and stress review.

## 4. Reserve reports and custody trust boundary

New deployments route reserve balance updates through `ReserveAttestationController`; reserve signers do not receive `ATTESTOR_ROLE` individually. Five independently controlled EOA signers approve a complete custody snapshot with a 3-of-5 EIP-712 quorum:

```solidity
attestBalance(
    reportId,
    assetId,
    verifiedQuantity,
    evidenceHash,
    observedAt,
    validUntil,
    nonce,
    signatures
)
```

The signed `ReserveBalanceAttestation` payload binds the report ID, asset ID, full verified quantity, evidence hash, exact observation timestamp, short signature expiry and sequential per-asset nonce. The controller checks the signer set and strictly ascending recovered EOA addresses, rejects reused report IDs/nonces and expired signatures, then calls `ReserveRegistry.reconcileAssetBalanceAt`. The Registry verifies that the signed observation time is neither future-dated nor older than that asset's configured `maxReportAgeSeconds`, and stores that exact time in the balance/report record. A late submission cannot make an old custody snapshot appear fresh. It also rejects a snapshot whose `observedAt` is earlier than the last stored observation for that asset, so a delayed report with a newer nonce cannot overwrite a newer balance with older custody data.

In the new Foundry and MetaMask deployment paths, the controller is the sole `ATTESTOR_ROLE` holder; the temporary bootstrap deployer relinquishes the role before finalization. Its signer rotation, quorum changes and administration are transferred to the dual-chamber Timelock. The controller currently accepts complete quantity snapshots rather than exposing separate delta-signing operations; the reconciler must submit a complete verified balance for the selected asset.

These values are **quorum-attested claims**, not proof generated by the EVM that a bank or custodian holds the asset. The 3-of-5 signatures establish that the configured reserve signers approved the exact snapshot and timestamp; they do not let the EVM inspect an off-chain bank balance or custodial account. Production still needs segregated custody, genuinely independent source reconciliation/signers, access-controlled evidence storage, key custody and rotation, monitoring, and independent audit.

A verified reserve decrease is recorded even if it reveals that eligible backing has fallen below outstanding TOMAN supply; reverting a truthful custody report would leave an overstated reserve quantity on-chain. In that case availableBacking() becomes zero and IssuanceController cannot mint until fresh eligible backing again exceeds supply. Reductions below quantities already locked for pending redemptions remain rejected.

## 5. Risk and failure behavior

- Missing price oracle: any valuation requiring an external price fails closed.
- Missing, zero, future-dated, or stale oracle price: valuation fails closed.
- DOTO: both DOTO/USDT and IRR/USDT prices must be fresh.
- Quantity increase above `maxQuantity`: rejected.
- Price-driven eligible value above the per-asset cap: only the configured cap is counted.
- Portfolio concentration above an asset's configured limit: aggregate valuation and issuance fail closed.
- Aggregate eligible value above the global cap: only the configured global cap is counted for issuance.
- Attested reserve decrease that reveals a backing shortfall: recorded; availableBacking() becomes zero and issuance fails closed until the shortfall is repaired.
- Disabled asset: excluded from backing and cannot accept a new increase report.

A source outage, stale report, or breached concentration limit must stop new issuance; it must not silently fall back to a manually supplied reserve figure.

## 6. Redemption boundary

The current `RedemptionController` interface only provides the TOMAN amount and payout-reference hash. It does not specify which reserve asset left custody or the exact asset quantity paid.

The multi-asset registry therefore rejects the legacy `consumeRedemptionBacking` callback with `AssetSpecificRedemptionRequired`. This intentionally blocks completion through the old single-operator flow rather than silently reducing the wrong asset's balance.

Stage 4 must add:
- selected payout asset ID and exact payout quantity;
- a request-bound quote/valuation snapshot and beneficiary commitment;
- independent threshold payout attestations and expiry/nonces;
- replay protection and a race-safe cancellation/settlement state machine;
- atomic burn and exact asset-balance reduction;
- partial payout, rejection, timeout and dispute policy.

No real-value redemption should use the current legacy flow.

## 7. Required operational steps before enabling an asset

1. Confirm legal rights and the exact custody arrangement for that asset.
2. Verify its chain/network and token contract, including the on-chain ERC-20 `decimals()` value and bridge/custody mapping.
3. Establish an independent reconciliation process and reserve evidence retention.
4. Configure the matching oracle pair, source quorum, price-age and deviation policy.
5. Approve haircut, quantity cap, eligible-value cap and concentration limit through governance.
6. Verify test vectors and fork/invariant tests for that asset.
7. Only then enable the asset and allow the reconciler to submit a complete custody snapshot through the 3-of-5 ReserveAttestationController.

## 8. Implementation files

- `src/ReserveRegistry.sol`
- `src/ReserveAttestationController.sol`
- `src/IssuanceController.sol`
- `src/libraries/TomanPricing.sol`
- `src/oracle/TomanPriceOracle.sol`
- `test/MultiAssetReserveRegistry.t.sol`
- `test/TomanCore.t.sol`

The contract remains unaudited and has not been deployed as part of this change.
