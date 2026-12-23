# TOMAN implementation roadmap

This roadmap is the delivery order for the proposed TOMAN system. A phase is complete only when code, tests, documentation, and review evidence exist.

| Phase | Scope | Exit criteria |
| --- | --- | --- |
| 1 | Core reserve-backed token, issuance, redemption, dual-chamber governance | Existing core tests pass; trust boundaries and deployment wiring reviewed |
| 2 | Emergency council, narrowly scoped pause/freeze, appeals | Role separation, delay/limits, recovery and appeal tests |
| 3 | Oracle network foundation | Versioned claim schemas, adapter SDK, consent policy, mock providers, signature verification |
| 4 | Identity and government-provider adapters | Official access path confirmed; consent, privacy, expiry, revocation, and source validation tested |
| 5 | Banking and credit adapters | Explicit scoped consent, authorized provider access, encrypted evidence, no public raw data |
| 6 | Business, tax, license, and sector credentials | Provider-specific authorization and adapter conformance tests |
| 7 | TradeFactory and isolated TOMAN escrow | Per-trade accounting invariants, safe funding/release/refund, no admin withdrawal |
| 8 | Multi-party agreements and milestones | EIP-712/versioned agreement approvals, nonce/replay protection, milestone invariants |
| 9 | Delivery, disputes, and adjudication | Multi-source evidence, dispute isolation, explicit resolution policy |
| 10 | Merchant APIs and dashboards | Authenticated API, audit trail, consent UI, merchant and holder views |
| 11 | Cross-chain messaging | Canonical supply model, audited bridge, replay protection, rate limits, pause/recovery tests |
| 12 | Independent audit, legal review, testnet and controlled launch | All critical findings resolved; operational and legal gates documented |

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

The development branch contains the Solidity oracle registry, consent registry, and attestation verifier, plus a provider-neutral TypeScript gateway core under `oracle-gateway/`. It now includes concrete viem EIP-712 hashing, scope/evidence hashing, claim-specific signer selection, a verifier-backed nonce source, and a client that checks the on-chain digest before submitting `verifyAndStore`. Gateway CI runs Node tests and TypeScript type-check. Phase 3 is still partial: durable nonce reservations, consent/policy/idempotency/audit services, KMS/HSM signing, authenticated transport, encrypted evidence backend, a local-chain end-to-end test, and authorized provider adapters remain outstanding.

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
