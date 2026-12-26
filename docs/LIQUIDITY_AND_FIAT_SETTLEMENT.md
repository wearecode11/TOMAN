# TOMAN liquidity, multi-asset reserves, and redemption

## Status

This document defines the required implementation and operating model for TOMAN's first market, multi-asset reserve backing, and redemption paths. The canonical denomination and reserve valuation rules are defined in [TOMAN_ECONOMIC_SPEC.md](TOMAN_ECONOMIC_SPEC.md).

**This is an implementation specification, not evidence that a pool, bank account, reserve, payment integration, or redemption service is live.** The repository now also contains Stage 6 `OracleRegistry`, `TomanPriceOracle`, `TomanMarketRegistry`, minimal official DotOne V3 interfaces, and `TomanGovernedLiquidityVault`. Oracle signer/quorum and price-pair administration is transferred to the dual-chamber Timelock. MarketRegistry checks chain 505, external code, Factory and WETH9 links, Factory fee tiers, quote-token runtime code hashes and decimals. It reads a fresh price from TomanPriceOracle when a pool is created or LP is increased; stale, disabled or circuit-broken pairs fail closed. All market price pairs, quote tokens and TOMAN fee tiers start disabled; no live feed service is connected and no pool or LP position is created or funded. The Vault holds V3 position NFTs and allows only the dual-chamber Timelock to create, increase, decrease, collect or unwind positions; collected assets go only to Timelock. The official broadcast addresses are candidates; MetaMask preflight repeats live runtime-code/factory/WETH9 checks. Per-asset reserve quantities and evidence hashes remain off-chain attestations, not independent proof of custody. Bank/payment integration and production payout operations remain unimplemented.

## 1. Market design: TOMAN / USDT first; DAI and W-DOTO later

The approved rollout is TOMAN/USDT as the first market, followed by TOMAN/DAI and then TOMAN/W-DOTO only when each token mapping, route, contract, liquidity budget, and operational risk has been verified. This is a rollout priority, not a claim that any market is deployed or liquid.

A V3-style pool is an ERC-20-to-ERC-20 pool. DOTO is the chain's native gas asset, so any future TOMAN/DOTO market must identify and verify the official wrapped-DOTO ERC-20 contract (W-DOTO) used by the DotOne Swap periphery. Do not invent or copy a wrapped-token address from another chain.

Before any transaction, verify on DotOne chain ID 505:

- The official V3 factory address and deployed bytecode.
- The official NonfungiblePositionManager/periphery address and deployed bytecode.
- The official W-DOTO address, name, symbol, decimals, and wrap/unwrap behavior.
- The factory's enabled fee tiers and tick spacing.
- The pool address returned by the factory for the exact TOMAN/W-DOTO/fee tuple.
- The explorer verification/source match for each external contract.

The DotOne core repository's public broadcast record lists a V3 factory deployment at \`0x97dbc1528eba37d8c35ae54bd21f2c9fe08d6e5e\`. Treat this as a candidate reference only: a deployment record is not a substitute for checking \`eth_getCode\`, the live factory, and the explorer on chain 505. Do not hard-code it into production configuration until those checks pass.


## 2A. Supported dollar-market assets: USDT and DAI

The market design supports more than one dollar-denominated quote asset, while keeping fiat backing separate.

- **Primary launch market:** TOMAN/USDT, subject to verified USDT contract mapping on DotOne and adequate initial market-making capital.
- **Additional market:** TOMAN/DAI, enabled after the official bridged DAI contract, bridge route, token behavior, liquidity and redemption path are verified.
- **Optional ecosystem market:** TOMAN/W-DOTO, funded from a separately approved DOTO budget and never counted as fiat reserve.
- **Future compatibility:** keep token/market configuration extensible for Sky USDS, the successor stablecoin that can be converted to/from DAI at 1:1 under the Sky protocol's published mechanism.

DotOne's official Bridge page lists USDT and DAI among the supported assets between DotOne Smart Chain and BNB Smart Chain. This is a route-level capability, not proof that a particular token contract or deep DEX pool is already deployed on DotOne. Resolve and verify the exact DotOne-side token addresses from the official bridge mapping and explorer before approving any pool.

Do not split a small initial liquidity budget across three or four shallow pools. Start with one adequately funded TOMAN/USDT market; add TOMAN/DAI when there is separate capital and demonstrated demand. W-DOTO may be a later ecosystem pair or receive only a modest allocation.

**Accounting rule:** USDT, DAI, USDS, and DOTO held in a trading pool are market-liquidity assets and do not count as reserve backing. Separately held USDT, DAI, and DOTO may be considered reserve assets only under the multi-asset policy in [TOMAN_ECONOMIC_SPEC.md](TOMAN_ECONOMIC_SPEC.md), with verified quantity, independent valuation, haircuts, concentration caps, custody evidence, and freshness controls. Pool balances never increase issuance capacity.

**Price reference:** the canonical denomination is **1 TOMAN = 1,000 IRR**. Its indicative dollar quote is calculated from a validated IRR-per-USDT reference (for example, if 1 USDT = 1,000,000 IRR, then 1 TOMAN is approximately 0.001 USDT). USDT and DAI pools are market venues; they do not themselves guarantee this price. Redemption at the published denomination, reserve quality, and controlled issuance are mechanisms that may support convergence; they do not guarantee a market price.

## 2. Initial liquidity: where each asset comes from

The initial position requires two independently funded assets:

1. **TOMAN inventory:** may be minted only after eligible reserve assets have actually been received into approved custody, reconciled, valued, haircut-adjusted, and attested under the multi-asset reserve policy. A planned deposit, an investor commitment, a market LP position, or an unverified balance is not backing.
2. **USDT quote inventory:** comes from a separately approved market-making budget and funds the initial TOMAN/USDT pool. TOMAN/DAI and TOMAN/W-DOTO require their own approved quote-asset budgets and are added later; market-pool balances never count as reserve backing.

The initial TOMAN/USDT ratio must be derived from the canonical denomination (1 TOMAN = 1,000 IRR) and a validated IRR-per-USDT reference price, then independently reviewed before pool initialization. Do not choose an arbitrary starting ratio: the first V3 pool initialization fixes the initial on-chain exchange price and can be vulnerable to arbitrage if it differs from external markets.

No fixed token quantity, USDT quantity, fee tier, or price range is pre-approved by this document. Those values must be generated from live, independently checked inputs and explicitly reviewed before signing.

### V3 position rules

- Read fee tiers and tick spacing from the deployed factory; never assume a fee tier.
- Set the initial price from a reviewed oracle/reference quote, respecting token0/token1 address ordering.
- Select a range wide enough for the intended launch risk and operational capacity. A concentrated position can become out of range and stop earning trading fees; it may also become mostly one asset as price moves.
- Set non-zero minimum amounts, a short transaction deadline, and a reviewed slippage limit.
- Test exact factory/periphery behavior and the token order on a fork before using real funds.
- Do not advertise a pool as deep or stable merely because the first position exists.

## 3. LP-position custody and governance

A V3 liquidity position is normally represented by an NFT. The NFT is control over the position: its holder can increase/decrease liquidity and collect fees.

The target custody is the TOMAN governance timelock (or a dedicated vault whose only manager is that timelock). This keeps the LP position outside any one operator's personal wallet and subjects material changes to both governance chambers and the existing minimum 72-hour timelock.

The integration must prove that the selected position manager can mint/transfer the position to the chosen custody contract. If it cannot safely do so, stop and implement/test a receiver-compatible governed vault; do not leave the NFT in an operator wallet as a shortcut.

Only governance-approved operations may:
- create or increase the governance-approved TOMAN/USDT, TOMAN/DAI, or TOMAN/W-DOTO position;
- change a fee tier or price range by closing/reopening a position;
- collect trading fees;
- remove liquidity or transfer the position NFT.

Emergency pauser roles do not receive LP-NFT ownership and must not gain a direct withdrawal path. Emergency token pause and LP custody are separate controls.

## 4. Accounting: market liquidity is not reserve backing

Keep three ledgers separate:

| Ledger | What it contains | Can authorize TOMAN minting? |
| --- | --- | --- |
| Reserve backing | Separately held IRR, USDT, DAI, and DOTO balances accepted under the multi-asset reserve policy, valued with haircuts and caps | Yes, up to verified unused eligible backing |
| Market liquidity | TOMAN and the quote asset (USDT, DAI, or W-DOTO) deposited into the relevant pool | No |
| Treasury/revenue | Market-making budget, collected swap fees, and other operating assets | No, unless separately transferred into eligible reserve custody, reconciled, valued, and attested |

The invariant is measured in consistent IRR fixed-point units:

`totalSupply(TOMAN) × 1,000 IRR <= aggregateEligibleBackingIRR`

Aggregate eligible backing is calculated asset-by-asset using verified quantity, validated IRR price, configured haircut, caps, and freshness. Pool balances, LP NFT estimated value, uncollected fees, expected future revenue, and market capitalization must never be counted as reserve backing. Trading fees are treasury income, not proof of reserve.

## 5. Reserve custody and issuance flow

The required issuance sequence is:

1. A reserve asset is transferred or otherwise demonstrably held in its approved, segregated custody arrangement.
2. The custodian/provider record is reconciled for quantity, asset identifier, chain/network, value date, restrictions, and beneficial control. For IRR, this includes the legally designated bank account and actual settlement.
3. Independent reserve custodians/reconcilers prepare a complete asset balance snapshot and encrypted evidence. The report ID, evidence hash and observation time are approved by five independently controlled reserve signers under a 3-of-5 EIP-712 policy; raw bank data, custody secrets and personal information remain off-chain and encrypted.
4. `ReserveAttestationController.attestBalance` verifies the 3-of-5 signatures, sequential per-asset nonce, unique report ID and short signature expiry, then calls `ReserveRegistry.reconcileAssetBalanceAt` with the signed `observedAt`. The Registry refuses future or stale observation times and does not replace them with the submission timestamp. Asset pair, decimals, haircut, quantity/value/concentration caps, price freshness and the global reserve cap determine the counted value.
5. An authorized issuer may mint no more than `availableBacking()`: the lesser of the aggregate eligible IRR value and the configured global cap, converted to TOMAN base units by dividing by 10, less outstanding supply. Unique issuance IDs remain mandatory.
6. Reconciliation, bank statements, attestations, and on-chain report IDs are retained for independent audit.

`ReserveRegistry` implements per-asset quantity accounting, oracle-based price conversion, haircuts, quantity/value/concentration caps, freshness checks, and aggregate issuance limits. New deployments grant `ATTESTOR_ROLE` exclusively to `ReserveAttestationController`; reserve signers cannot update balances individually. Each full snapshot is approved by a 3-of-5 EIP-712 quorum and retains the signed observation timestamp. Its report/evidence hash still does **not** independently prove a bank balance or token custody. Production issuance therefore depends on genuine segregated custody, independent reconciliation, protected evidence storage, secure signer operations, live oracle operations, and an audit trail outside the chain.

Before launch, publish the canonical denomination (**1 TOMAN = 1,000 IRR**), eligible reserve assets, fees, cutoff times, redemption limits, payout assets, and customer eligibility. Do not infer live market value or guaranteed redemption from the token ticker or decimals.

## 6. Fiat redemption flow

The intended customer path is:

1. The holder creates a redemption request and transfers TOMAN into the redemption contract's escrow.
2. The off-chain service validates eligibility, beneficiary instructions, sanctions/AML requirements where applicable, and the bank payout route under the approved legal policy.
3. The payout is made in the selected supported asset (IRR, USDT, DAI, or DOTO) only if the corresponding approved custody and settlement route is available.
4. A payout confirmation is matched to the exact on-chain request, amount, beneficiary commitment, currency, nonce, and expiry.
5. The required independent settlement signers attest to the completed payout.
6. The contract burns the escrowed TOMAN and reduces the corresponding reserve liability/eligible backing according to the selected payout asset and the approved valuation snapshot in one atomic transaction.
7. The holder receives a receipt containing the on-chain request ID and a private off-chain payment reference.

Only minimal hashes/commitments go on-chain. Do not place bank account numbers, names, national IDs, statements, or payment-provider credentials in transaction calldata or events.

### Implemented RedemptionController controls and remaining trust boundary

The development branch replaces the prior single-operator/hash path with:
- request-bound asset ID, exact oracle-derived payout quantity, quote price/timestamp, beneficiary commitment, minimum payout and expiry;
- reserve quantity locking at request creation, with overbooking prevention and protection against unrelated custody reductions below locked quantities; an attested shortfall outside reserved units is recorded and makes new issuance fail closed;
- five unique settlement signers with a 3-of-5 threshold in the MetaMask and Foundry deployment paths;
- EIP-712 processing approval before the payment service sends funds, and a second EIP-712 payout attestation after actual payment;
- per-request nonces, signer uniqueness/order, globally unique payout-reference hashes and bounded attestation expiry;
- a signed `payoutCompletedAt` timestamp. A proof may be submitted after request expiry only if the quorum attests that the external payment actually completed before the deadline;
- Pending, Processing, Disputed, Completed, Rejected, Cancelled and Expired states;
- atomic TOMAN burn plus consumption of the exact previously reserved asset quantity; any under-backed residual is reported honestly and blocks new issuance rather than reverting a completed payout attestation;
- safe cancellation before processing and quorum rejection or timeout/refund paths that release locked reserve units. Only Pending requests may be automatically expired and refunded; Processing/Disputed requests remain locked until threshold completion or rejection.

The EVM still cannot independently observe a bank transfer. A signed payout attestation is an accountable claim by the settlement signer quorum about an external event; it is not cryptographic proof of a bank balance or transfer. The bank/payment rail, beneficiary validation, reconciliation, HSM-backed signer service, signer rotation operations, complaint procedures and legal authorization must be integrated and tested before production.

If an account is frozen while a redemption is pending or being processed, ordinary transfers to that account are blocked. The token grants a narrow `FROZEN_REFUND_ROLE` only to `RedemptionController`, allowing that contract to return TOMAN already escrowed for a cancelled or rejected request. The role does not let a person, issuer or other application transfer to the frozen account; the frozen holder still cannot spend the refunded TOMAN until the freeze is released or expires.

An external payout and an EVM transaction are not atomic. If payment is made before expiry but on-chain completion is delayed, the quorum must attest the actual pre-expiry payment timestamp. If no payment was made, signers must issue a threshold rejection before the escrow can be refunded after processing started. If the settlement signer quorum becomes unavailable, the request remains locked rather than being auto-refunded, creating a liveness risk that the payment-service runbook must address. The Stage 5 Emergency Council is a separate trust group and cannot complete, reject, unlock or refund a RedemptionController request; it must not be treated as a recovery quorum for Phase 4 settlement. See [REDEMPTION_SETTLEMENT.md](REDEMPTION_SETTLEMENT.md).

## 7. Oracle and operational controls

- For spot valuation, use the approved price-oracle policy for IRR/USDT and each reserve asset. For leveraged positions, require independent corroborating sources; never liquidate from a single exchange feed.
- For any future TOMAN/W-DOTO market, use multiple independent price sources for DOTO/fiat.
- Reject stale, divergent, or insufficient oracle observations; halt new issuance on reserve or oracle uncertainty.
- Five independent reserve attestation signers, issuer, five redemption settlement signers, five independent emergency signers, and LP custodians are separate roles. Reserve reports, redemption settlement and emergency actions each use their own 3-of-5 EIP-712 quorum; no signer group is implicitly authorized for another.
- Keep provider credentials in a KMS/HSM-backed off-chain service, never in contracts, a browser bundle, Git, or chat.
- Publish reserve reports, outstanding TOMAN supply, redemption queue totals, LP token ID/range/fee tier, and collected fees in a read-only transparency dashboard. Redact personal and bank data.
- Define incident handling for bank outages, delayed redemptions, signer compromise, stale price feeds, pool manipulation, and loss of the LP NFT.

## 8. Launch gates

Do not seed the mainnet pool or market the token as redeemable until all applicable gates pass:

- [ ] The legal unit and fiat redemption terms are published and reviewed.
- [ ] Every enabled reserve asset has a live, segregated custody arrangement, independent reconciliation, and verified valuation/haircut/cap configuration.
- [ ] ReserveAttestationController's 3-of-5 signer quorum, issuer separation, key rotation/revocation, evidence retention and timestamp-bound reconciliation are configured and tested.
- [ ] Redemption threshold attestations and safe refund/timeout behavior are implemented and tested.
- [ ] DotOne V3 factory, position manager, W-DOTO, fee tiers, and pool behavior are verified on chain 505.
- [ ] The LP NFT is held by the timelock/governed vault, not an individual operator.
- [ ] Fork tests cover pool initialization, liquidity mint, collect, increase/decrease, out-of-range behavior, and custody.
- [ ] Independent smart-contract/security audit and operational/legal review are complete.
- [ ] A controlled launch limit and incident/rollback procedure are approved.

DotOne's developer guide currently labels its dedicated testnet as coming soon. Until a supported testnet is available, use local/fork testing against a pinned mainnet block and treat every mainnet transaction as a real irreversible action.

## 9. Current implementation boundary

| Capability | Repository status |
| --- | --- |
| ERC-20 TOMAN and reserve-capped issuance | Implemented; reserve truth still depends on off-chain attestations |
| Reserve report references, 3-of-5 EIP-712 snapshot attestations and backing invariant | Contract and deployment path implemented; not a bank proof and operational signer/custody controls remain outstanding |
| Request-bound redemption, quote and reserve lock, 3-of-5 EIP-712 processing/payout attestations, dispute, reject, cancel, expiry, atomic burn and exact asset consumption | Contract/state machine implemented and Foundry-tested; no live payment rail or production signer operation |
| OracleRegistry/TomanPriceOracle integration, DotOne V3 interfaces, MarketRegistry and Timelock position vault | Implemented; 162 Foundry tests and 14 deployment artifacts passed CI on the validated source revision |
| Governed LP-NFT custody | Timelock-only vault implemented; no LP NFT minted or funded |
| Bank custody/API and fiat settlement | Not implemented |
| Production oracle/price feeds and reserve dashboard | Not implemented |
| Audit and legal authorization | Not completed |

The canonical denomination, source-aware price-oracle core, multi-asset reserve accounting, request-bound redemption, Stage 5 emergency council, and Stage 6 OracleRegistry/TomanPriceOracle/V3 MarketRegistry/Timelock position vault are implemented in the development branch. Stage 6 deployment tooling now checks official V3 candidate addresses and WETH9 wrapper against the connected RPC, deploys fourteen TOMAN contracts, and links OracleRegistry, TomanPriceOracle, MarketRegistry and LP vault to the existing Timelock. Price pairs, quote-asset mappings and fee tiers remain disabled until independent source signers/quorums, verified token mappings and explicit governance approval are completed; no live market feed service is connected. No TOMAN pool has been created or funded, no LP NFT exists, and no mainnet deployment/funding was performed by these changes. CI validation is complete for the tested source revision, but independent security review remains mandatory before production. See [SPOT_MARKETS_AND_LIQUIDITY.md](SPOT_MARKETS_AND_LIQUIDITY.md) for precise interfaces and launch gates.
