# TOMAN implementation roadmap

This roadmap follows the approved 11-stage delivery order. A phase is complete only when code, tests, documentation, and review evidence exist.

| Phase | Scope | Exit criteria |
| --- | --- | --- |
| 1 | Canonical denomination, economic specification, price conversion primitives, reserve/liquidity/escrow accounting rules | One authoritative unit definition; fixed-point math tests; no conflicting denomination references |
| 2 | Price Oracle and valuation infrastructure | Verified provider adapters, stale/outlier/circuit-breaker tests, independent sources for derivatives |
| 3 | Multi-asset reserve ledger and issuance | Separate IRR/USDT/DAI/DOTO balances, verified valuation, haircuts, caps, freshness and solvency invariants |
| 4 | Redemption and actual settlement | Request-bound payout attestations, threshold signers, timeout/refund and replay/race tests |
| 5 | Emergency security and dual-chamber governance completion | 3-of-5 emergency council, narrow pause/freeze powers, appeal/recovery and privilege-boundary tests |
| 6 | Spot markets and liquidity | Verified DotOne contracts, TOMAN/USDT then TOMAN/DAI and TOMAN/W-DOTO, governed LP custody and fork tests |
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

The repository also contains a separate claims/identity oracle subsystem: Solidity OracleRegistry, ConsentRegistry, AttestationVerifier, and a provider-neutral TypeScript gateway under `oracle-gateway/`. This subsystem is not a market-price oracle. Durable nonce reservations, consent/policy/idempotency/audit services, KMS/HSM signing, authenticated transport, encrypted evidence backend, local-chain end-to-end tests, and authorized provider adapters remain outstanding.

**Phase 3 (reserve ledger and issuance capacity implemented):** `ReserveRegistry` now maintains independent IRR/USDT/DAI/DOTO balances and audit reports, values USDT/DAI with their IRR price pairs, values DOTO through USDT-per-DOTO × IRR-per-USDT, applies per-asset haircuts, quantity and eligible-value caps, concentration limits, price-age checks, and a global aggregate reserve cap. `IssuanceController` consumes the resulting `availableBacking()` in TOMAN base units. `TomanPricing` now uses full-precision direct normalization to avoid intermediate overflow. Foundry coverage includes multi-asset aggregation, DOTO cross-price composition, haircuts, caps, stale prices, concentration and solvency.

The legacy redemption callback that does not identify the payout asset now fails closed. Stage 4 must add asset-specific payout quantity, request-bound threshold settlement attestations, and a race-safe redemption state machine. No reserve custody or market-price feed has been connected, and no asset balances are recorded as actual funds.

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
| Redemption settlement | Request-bound threshold payout attestations, signer rotation/revocation, replay protection, timeout/refund and race-condition tests | Current operator/hash flow is insufficient for production |
| Legal and security gates | Published denomination/terms, legal authorization, independent contract audit and controlled-launch procedure | Not completed |

Accounting invariant: only verified, haircut-adjusted eligible reserve value under the multi-asset policy may support issuance. DOTO, liquidity positions, market value and trading fees are not reserve backing. See [LIQUIDITY_AND_FIAT_SETTLEMENT.md](LIQUIDITY_AND_FIAT_SETTLEMENT.md) for the full design and launch gates.

The official DotOne Swap product describes concentrated-liquidity positions with selectable fee tiers and price ranges. The pool must be integrated against the verified DotOne V3 contracts. Since native DOTO is not an ERC-20 token, the implementation must verify the official wrapped-DOTO ERC-20 used by the V3 periphery rather than assuming an address or using the native-coin ticker as a contract address.

The existing RedemptionController only accepts a non-zero payout-reference hash from one operator; this is not cryptographic proof of a fiat payment. Threshold, request-bound payout attestations and a race-safe redemption state machine are required before real-money use.

### Supported dollar-market assets

The intended initial primary market is TOMAN/USDT. TOMAN/DAI is an additional supported market after the official DotOne-side DAI token mapping, bridge route, contract behavior, and pool liquidity are verified. Do not divide a small launch budget among several shallow pools. Keep future compatibility for Sky USDS. USDT, DAI, USDS and DOTO in pools are trading/liquidity assets, not fiat reserve backing; only verified, haircut-adjusted eligible reserve value under the approved multi-asset policy supports issuance; TOMAN liability is 10 IRR per token.
