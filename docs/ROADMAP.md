# TOMAN implementation roadmap

This roadmap follows the approved 11-stage delivery order. A phase is complete only when code, tests, documentation, and review evidence exist.

| Phase | Scope | Exit criteria |
| --- | --- | --- |
| 1 | Canonical denomination, economic specification, price conversion primitives, reserve/liquidity/escrow accounting rules | One authoritative unit definition; fixed-point math tests; no conflicting denomination references |
| 2 | Price Oracle and valuation infrastructure | Verified provider adapters, stale/outlier/circuit-breaker tests, independent sources for derivatives |
| 3 | Multi-asset reserve ledger and issuance | Separate IRR/USDT/DAI/DOTO balances, verified valuation, haircuts, caps, freshness and solvency invariants |
| 4 | Redemption and actual settlement | Request-bound payout attestations, threshold signers, timeout/refund and replay/race tests |
| 5 | Emergency security and dual-chamber governance completion | 3-of-5 emergency council, bounded pause/freeze powers, appeal/recovery and privilege-boundary tests (Foundry CI passed; independent security review and operational runbooks remain pending) |
| 6 | Spot markets and liquidity | Live price-oracle integration, verified DotOne V3 Factory/Periphery linkage checks, Timelock-only LP-NFT custody, quote-token code-hash gates, permissionless swap interface and liquidity tests (162 Foundry tests + 14 deployment artifacts passed CI; token mappings/pools/liquidity not live) |
| 7 | Public trade escrow | TradeFactory/TradeEscrow, milestones, 24-hour delay, disputes, arbitration and refund invariants |
| 8 | Public API and SDK | Authenticated developer API, scoped keys, webhooks, audit events and integration tests |
| 9 | Cross-chain bridge | Canonical supply controls, audited messaging, replay protection, rate limits and recovery tests |
| 10 | TOMAN-only leveraged trading | TOMAN-only collateral and markets, isolated margin, funding, robust oracle, liquidation and insurance tests |
| 11 | Final validation and controlled launch | Fork/fuzz/invariant tests, independent audit, legal review, deployment preflight and operational runbooks |

## Fixed architectural decisions

- Canonical denomination: **1 TOMAN = 10 IRR**; 1,000 TOMAN = 10,000 IRR. See [TOMAN_ECONOMIC_SPEC.md](TOMAN_ECONOMIC_SPEC.md), which supersedes older 1,000-IRR-per-TOMAN text.
- Intended reserve asset classes are IRR, USDT, DAI, and DOTO, each with separate accounting, valuation, haircuts, caps, freshness rules, and eligibility. This is a target policy, not a claim that any reserve is currently held or verified.
- Reserve backing, market liquidity, and per-trade escrow are three distinct ledgers. Only verified haircut-adjusted eligible reserve value can support issuance.

- DotOne is the intended canonical chain; no live chain ID or RPC is assumed until verified.
- TOMAN is the governance voting asset; Token Chamber and one-verified-human-one-vote Holder Assembly both approve governance proposals.
- Multi-oracle, provider-independent adapters are mandatory for the verification network.
- Privacy-minimal on-chain data; sensitive source data remains encrypted off-chain.
- Bank and credit queries require explicit, purpose-bound, time-limited consent and authorized access.
- TradeFactory creates isolated escrow instances; administrators cannot arbitrarily withdraw or redirect trade funds.
- Cross-chain issuance remains disabled until a real bridge and canonical supply controls are audited.
- No deployment with real funds until legal permissions, reserve custody, redemption operations, security audit, and network configuration are verified.

## Current implementation snapshot

**Phase 1:** canonical denomination and fixed-point calculation primitives are implemented. The latest full GitHub Actions validation for the Phase 1 baseline passed 65/65 Foundry tests and the MetaMask deployment UI build.

**Phase 2 (core implemented; operational connection outstanding):** the source-aware EIP-712 price aggregation contract and provider-neutral TypeScript collection/signing core are implemented. Temporary HTTP adapter implementations and tests now cover:
- Nobitex public USDTIRT order-book midpoint, with provider `lastUpdate` in Unix milliseconds.
- Wallex public USDTTMN recent trades, with timestamped trade prices converted from common toman to IRR using the fixed factor of 10.
- DotOne Swap's DOTO/USDT data endpoint, isolated to a separate USDT_PER_DOTO pair and guarded by configured pool/wrapped-token address checks.

The Nobitex and Wallex adapters are the proposed temporary two-source configuration for IRR_PER_USDT. DotOne Swap is a separate DOTO valuation observation and cannot replace the IRR/USDT feed. Bit3's official API remains pending; no Bit3 endpoint has been guessed. These adapters are tested code, not a connected live feed. Runtime configuration, production signing, monitoring, independent address verification, and on-chain submission remain outstanding.

The repository contains a reusable `OracleRegistry` for claim-specific signer authorization and quorums. `TomanPriceOracle` is the separate market-price aggregation contract: it uses the shared registry to verify independent source quorums and exposes fresh median prices to the Stage 6 MarketRegistry. `ConsentRegistry` and `AttestationVerifier` remain the separate claims/identity attestation subsystem with its provider-neutral TypeScript gateway. Durable nonce reservations, consent/policy/idempotency/audit services, KMS/HSM signing, authenticated transport, encrypted evidence backend, local-chain end-to-end tests, and authorized identity-provider adapters remain outstanding.

**Phase 3 (reserve ledger and issuance capacity implemented):** `ReserveRegistry` now maintains independent IRR/USDT/DAI/DOTO balances and audit reports, values USDT/DAI with their IRR price pairs, values DOTO through USDT-per-DOTO × IRR-per-USDT, applies per-asset haircuts, quantity and eligible-value caps, concentration limits, price-age checks, and a global aggregate reserve cap. `IssuanceController` consumes the resulting `availableBacking()` in TOMAN base units. `TomanPricing` now uses full-precision direct normalization to avoid intermediate overflow. Foundry coverage includes multi-asset aggregation, DOTO cross-price composition, haircuts, caps, stale prices, concentration and solvency.

**Phase 6 (DotOneSwap V3 spot-market foundation and live-oracle pricing implemented; independent security review pending):** official DotOne V3 Core/Periphery repository interfaces are wrapped by minimal TOMAN interfaces. `TomanMarketRegistry` is chain-505-only and verifies deployed bytecode, Factory links, the matching PositionManager/SwapRouter `WETH9()` wrapper, and Factory-reported fee tiers; those tiers are discovered but disabled until governance explicitly enables them. Quote-token configuration requires the exact runtime code hash and on-chain decimals. `TomanPriceOracle` is deployed with `OracleRegistry` and administered by the dual-chamber Timelock. MarketRegistry reads current fresh on-chain prices: `IRR_PER_USDT` for USDT, `IRR_PER_DAI` for DAI, and `USDT_PER_DOTO × IRR_PER_USDT` for W-DOTO. It computes raw Q96 pool price from the verified token order and decimals at execution time; there is no static operator-supplied sqrt price. Missing, stale, disabled or circuit-broken oracle pairs block pool creation and liquidity increases. `TomanGovernedLiquidityVault` is immutably controlled by Timelock, holds V3 position NFTs, checks live `slot0` price against the approved price-deviation policy, enforces tick spacing, uses exact temporary approvals, sends collected assets only to Timelock, and permits decreases/collection/closure as safe exit paths even when new exposure is disabled. Official Router exact-input/exact-output methods are exposed for direct permissionless trading; transfers and swaps do not require TOMAN council signatures. The allowlist governs TOMAN-endorsed pools and LP custody, not arbitrary third-party pools that anyone can create on the public V3 DEX. Deployment now includes fourteen TOMAN contracts (OracleRegistry, TomanPriceOracle, TomanMarketRegistry and LP vault among them), validates the official V3 Factory/Periphery/WETH9 linkage, and verifies that all quote assets, price pairs and TOMAN fee tiers start disabled. Oracle source signers/quorums and USDT/DAI token mappings remain unconfigured; no live feed service, pool, LP NFT or liquidity has been created/funded. See [SPOT_MARKETS_AND_LIQUIDITY.md](SPOT_MARKETS_AND_LIQUIDITY.md). Market liquidity is not reserve backing and does not increase issuance capacity. CI validation on source commit `019869ff14844039b1fb6a347d1c012726507d45`: Solidity CI run 394 passed **162 Foundry tests (0 failed, 0 skipped)**, contract/deployment-script compilation and MetaMask build with **14 deployment artifacts**; Oracle Gateway CI run 242 passed **23 Node tests** and TypeScript `tsc --noEmit`. Subsequent branch-head changes after that commit were documentation-only.

**Phase 5 (emergency controls implemented and CI-validated; independent security review pending):** a new `TomanEmergencyCouncil` uses five emergency signers and a fixed 3-of-5 EIP-712 threshold, separate from the five redemption settlement signers. Its bounded actions pause/unpause TOMAN, freeze one account for at most 72 hours, and decide a recorded account-freeze appeal. It cannot mint, seize, transfer or withdraw reserve assets. The token enforces temporary freezes on outgoing and incoming token updates; an expired temporary freeze stops applying automatically. An accepted appeal releases only the emergency freeze; an upheld appeal leaves it until expiry. Longer restrictions use a governance-only token function administered by the dual-chamber Governor through the minimum 72-hour Timelock. The deployer bootstrap pause roles are revoked; EmergencyCouncil receives pause/unpause/account-freezer roles, while Timelock has only delayed pause/unpause recovery rights. Deployment tooling now requires thirteen independent, unique role/signer addresses and deploys ten core contracts. The on-chain appeal stores only an evidence hash; actual case handling, evidence review, incident monitoring and independent legal/security review remain off-chain production requirements. See [EMERGENCY_COUNCIL.md](EMERGENCY_COUNCIL.md). CI run 319 on the current branch head passed the full Foundry suite: 131 tests passed, 0 failed, 0 skipped; the deployment script build and all ten MetaMask deployment artifacts also passed. Oracle Gateway CI run 176 passed 23 Node tests and TypeScript type-checking. These results validate CI only; they are not an independent security audit or production readiness sign-off.

**Phase 4 (redemption contract and settlement state machine implemented):** requests bind the selected asset, exact oracle-derived payout quantity, beneficiary commitment, quote snapshot and expiry. `ReserveRegistry` locks the matching asset quantity to prevent overbooking; the holder can cancel only before threshold-approved processing starts. The deployed configuration path initializes five distinct settlement signers with a 3-of-5 EIP-712 quorum. A processing approval is required before off-chain payout; after the actual payout, a second request-bound attestation binds the exact asset/amount, beneficiary commitment, unique payout-reference hash, signed payout-completion timestamp, nonce and short submission expiry. Completion may be submitted after request expiry only when the signers attest that payment occurred before that deadline. Completion atomically burns TOMAN and consumes the exact reserved reserve quantity. Pending requests can auto-expire; Processing/Disputed requests require threshold-signed payout or rejection resolution and are not auto-refunded solely on timeout. Foundry coverage includes quote conversion for IRR/USDT/DAI/DOTO, overbooking prevention, exact consumption, signature quorum, replay/nonces, duplicate payout references, dispute and race-state boundaries.

The contract does not make an external bank transfer atomic or independently prove that payment occurred. The signer quorum attests to off-chain evidence. Production still requires a legally authorized payment rail, independent settlement keys, signer/HSM operations, reserve custody and reconciliation. The current reserve quantity reporting path still accepts one authorized reserve attestor per update. No live bank, payment, custodian, price feed or signer service is connected; no asset balance is claimed as actual funds.

Detailed redemption interface, states and operational boundaries: [REDEMPTION_SETTLEMENT.md](REDEMPTION_SETTLEMENT.md).

Detailed reserve contract and operating boundaries: [MULTI_ASSET_RESERVES.md](MULTI_ASSET_RESERVES.md).

Phase 2 price-oracle design and provider limitations: [PRICE_ORACLE.md](PRICE_ORACLE.md).

## Completion reporting

For each phase, report: changed files, contract/service interfaces, test commands and results, unresolved risks, deployment status, and whether any external provider is actually connected. Never describe a mock adapter or a planned integration as a live connection.

## Liquidity and fiat settlement extension

These work items are required before TOMAN can be presented as a live, reserve-backed and redeemable asset:

| Work item | Required completion evidence | Current status |
| --- | --- | --- |
| DotOne Swap V3 market | Verify factory, position manager, wrapped DOTO, fee tiers, pool and source bytecode on chain 505; fork tests for pool creation and position lifecycle | Not implemented / external addresses not yet verified |
| Governed LP custody | LP position NFT held by TomanTimelock or a dedicated vault controlled only by it; no individual operator withdrawal path | Not implemented |
| Initial liquidity funding | TOMAN inventory issued only against eligible, reconciled multi-asset backing; market-making inventory held in a separate ledger | Not funded |
| Reserve operations | Segregated custody per enabled reserve asset, reconciliation, independent valuations/attestations, haircuts, caps and auditable reporting | Not operational |
| Redemption settlement | Request-bound asset quote/lock, 3-of-5 EIP-712 processing and payout attestations, replay protection, dispute, timeout/refund and race-condition tests | Contract/state machine implemented; production bank/payment rail, signer service and independent audit outstanding |
| Legal and security gates | Published denomination/terms, legal authorization, independent contract audit and controlled-launch procedure | Not completed |

Accounting invariant: only verified, haircut-adjusted eligible reserve value under the multi-asset policy may support issuance. DOTO, liquidity positions, market value and trading fees are not reserve backing. See [LIQUIDITY_AND_FIAT_SETTLEMENT.md](LIQUIDITY_AND_FIAT_SETTLEMENT.md) for the full design and launch gates.

The official DotOne Swap product describes concentrated-liquidity positions with selectable fee tiers and price ranges. The pool must be integrated against the verified DotOne V3 contracts. Since native DOTO is not an ERC-20 token, the implementation must verify the official wrapped-DOTO ERC-20 used by the V3 periphery rather than assuming an address or using the native-coin ticker as a contract address.

RedemptionController now requires a 3-of-5 request-bound EIP-712 approval before processing and a second 3-of-5 payout attestation after the external payment. This is stronger on-chain accountability, not proof generated by the EVM that a bank transfer occurred. Real-money use still requires authorized payment rails, independent reconciliation, signer key management, incident procedures, legal review and an audit.

### Supported dollar-market assets

The intended initial primary market is TOMAN/USDT. TOMAN/DAI is an additional supported market after the official DotOne-side DAI token mapping, bridge route, contract behavior, and pool liquidity are verified. Do not divide a small launch budget among several shallow pools. Keep future compatibility for Sky USDS. USDT, DAI, USDS and DOTO in pools are trading/liquidity assets, not fiat reserve backing; only verified, haircut-adjusted eligible reserve value under the approved multi-asset policy supports issuance; TOMAN liability is 10 IRR per token.
