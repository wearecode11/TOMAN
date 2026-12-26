# TOMAN — Iranian Toman Token System

A Foundry/Solidity codebase for a proposed reserve-backed TOMAN token on an EVM-compatible network. DotOne Smart Chain is the intended canonical network. The local MetaMask deployment app targets DotOne mainnet (chain ID 505) and checks the connected wallet's chain before every transaction.

> **Not audited. Not deployed. Not a legal or banking approval.** Do not use real funds or represent TOMAN as redeemable until reserve custody, redemption operations, legal permissions, security review, and independent audits are in place.

## Implemented contracts

### Reserve-backed token core

- **TomanToken** — ERC-20 named `Iranian Toman`, symbol `TOMAN`, 18 decimals, Permit, Votes checkpoints, holder burn, emergency global pause (maximum 72 hours per approval), temporary per-account freeze (maximum 72 hours), appeal records, governance-only long-term freeze, and a redemption-contract-only exception for returning already-escrowed refunds to frozen requesters. Normal transfers remain permissionless unless the token is globally paused or one endpoint is frozen.
- **ReserveRegistry (multi-asset ledger)** — records separate IRR/USDT/DAI/DOTO quantities, values priced assets through the source-aware oracle, applies haircuts, per-asset quantity/value caps, concentration limits and a global reserve cap, then exposes unused backing in TOMAN base units. It can quote, lock, release and consume exact per-asset quantities for redemption. Quantities remain off-chain custody attestations, not on-chain proof of bank or custodian balances.
- **ReserveAttestationController (3-of-5)** — accepts a complete, EIP-712-signed reserve quantity snapshot from five independently configured reserve signers. Each report binds asset ID, exact quantity, evidence hash, observation timestamp, expiry and per-asset nonce. The controller is the only `ATTESTOR_ROLE` holder in the new deployment flow and records the signed observation time, preventing a delayed attestation from refreshing stale custody data. Signatures attest to off-chain evidence; they do not prove a bank or custodian balance.
- **Reserve SDK (`reserve-sdk/`)** — builds the matching EIP-712 digest, reads the next per-asset nonce, verifies the on-chain quorum and signer allowlist, obtains signatures through injected external signer adapters, recovers signer identities, and creates a checked `attestBalance` transaction request. It does not contain private keys or provide a durable distributed nonce allocator.
- **IssuanceController** — only authorized issuers can mint, and each issuance is capped by `verifiedBacking - totalSupply`. Each issuance ID is single-use.
- **RedemptionController (request-bound threshold settlement)** — fixes the selected payout asset, oracle quote, exact payout quantity, beneficiary commitment and expiry at request time; locks the matching reserve amount; requires 3-of-5 EIP-712 approvals to start processing and a separate 3-of-5 attestation after the external payout; supports requester cancellation, rejection, disputes and expiry; then atomically burns TOMAN and consumes the exact reserved asset quantity. The signature quorum attests to an off-chain payment and does not independently prove a bank transfer. The signed payout timestamp must fall before the request deadline; it may be submitted later with a fresh quorum attestation. Only Pending requests can be auto-refunded on expiry; Processing/Disputed requests require threshold resolution.
- **TomanEmergencyCouncil** — separate from the redemption signer group. Exactly five configured signers, fixed 3-of-5 EIP-712 threshold, fresh action deadlines and replay-protected nonces. It can pause/unpause the token for a maximum of 72 hours per approval, temporarily freeze one account for at most 72 hours and resolve appeals. It can also pause the margin engine and set a short-lived, settlement-only emergency price after a market circuit breaker. It cannot mint, seize, transfer or withdraw assets. Signer rotation belongs to the governance timelock.

### Public Smart Commerce escrow

- **TradeFactory** — verifies the seller's EIP-712/ERC-1271 acceptance of buyer-specific trade terms, including a distinct delivery-attestor address, then creates a unique minimal-proxy escrow clone. Factory administration is held by the dual-chamber Timelock; the factory cannot withdraw trade funds or upgrade existing escrows.
- **TradeEscrow** — each trade has its own immutable-code escrow and TOMAN-only balance. Each milestone release requires an EIP-712 delivery attestation from the separate attestor named in the signed agreement; refund, dispute, arbitration delay and beneficiary-only pull claims remain isolated per trade. Trade balances are separate from reserve backing and spot-market liquidity.
- **Evidence and arbitration API** — participant-signed evidence upload/read, AES-256-GCM local storage, attestor verification, and a signed dispute docket/decision workflow. The API never holds wallet keys or submits a decision transaction for the arbitrator.
- **Commerce UI and SDK** — a MetaMask buyer/seller/delivery-attestor/arbitrator workspace and a repository-local viem TypeScript SDK.
- Delivery signatures prove control of the configured attestor key, not physical delivery. No carrier/inspector provider or independent arbitration firm is connected. Local evidence storage and nonce reservations are development/single-host adapters; KMS/HSM/object storage/shared database and authenticated production ingress remain required.
- Implementation and trust boundaries: [docs/SMART_COMMERCE.md](docs/SMART_COMMERCE.md), [docs/COMMERCE_OPERATIONS.md](docs/COMMERCE_OPERATIONS.md), [docs/LOGISTICS_AND_ARBITRATION_ARCHITECTURE.md](docs/LOGISTICS_AND_ARBITRATION_ARCHITECTURE.md), [docs/TOMAN_AGENT_PLATFORM_ARCHITECTURE.md](docs/TOMAN_AGENT_PLATFORM_ARCHITECTURE.md), [docs/SECURITY_REVIEW_PACKAGE.md](docs/SECURITY_REVIEW_PACKAGE.md), [docs/LEGAL_REVIEW_CHECKLIST.md](docs/LEGAL_REVIEW_CHECKLIST.md).

## Stage 8 — TOMAN Agent Platform (initial foundation)

The current development branch includes an initial executable foundation for the standalone TOMAN Agent:
- authenticated REST service and provider-neutral model adapter;
- independent specialist worker calls and a central tool/approval coordinator;
- tenant-scoped encrypted storage, legal-source registry and audit events;
- draft-only contract/document artifacts with private retrieval;
- ChatGPT-style Persian Vite workspace and typed SDK;
- inbound/outbound MCP and A2A integration foundations.

The current branch head was CI-validated on **26 December 2026**: Solidity CI passed production-contract/deployment-script compilation, **200 Foundry tests (0 failed, 0 skipped)** and the MetaMask deployment UI build with **17 generated contract artifacts**; Oracle Gateway CI, Reserve SDK typecheck, Smart Commerce CI and TOMAN Agent Platform CI also passed. This is development validation, not an independent security audit, legal opinion, or controlled-launch authorization. The standalone Validator/Relayer/Keeper still require route-specific testnet and failure/reorg/recovery exercises; no real validator signer, custody provider or production operator is connected. No model provider, identity provider, official legal-source corpus, external MCP/A2A partner, or government/bank/tax/carrier/arbitration integration is connected. File upload, rich artifact editing, verified live provider routing and live workflow connectors remain in the Stage 8 work plan. See [Stage 8 implementation details](docs/TOMAN_AGENT_PLATFORM_ARCHITECTURE.md), [Agent Platform runbook](agent-platform/README.md), and the [off-chain cryptographic agility policy](docs/CRYPTO_AGILITY.md).

### Smart Commerce local development

The Commerce API, MetaMask workspace and viem SDK are Stage 7 development components, not the general-purpose developer API and integration platform planned for Stage 8. See [Commerce API setup](commerce-api/README.md), [Commerce SDK setup](commerce-sdk/README.md) and [the operations runbook](docs/COMMERCE_OPERATIONS.md).

No real delivery provider, independent arbitration institution, legal opinion or independent security audit is connected. No Smart Commerce escrow has been deployed/funded on mainnet. Do not use real funds until independent review and external provider/operations gates are closed.

### Stage 9 — Cross-chain bridge foundation

- `TomanBridge` and `TomanWrappedToken` implement canonical lock/wrapped mint and wrapped burn/canonical release with destination-domain EIP-712 quorum signatures, route allowlists, amount/daily caps, expiry and replay protection.
- Separate Foundry deployment scripts exist for the destination wrapped token and each bridge endpoint. `bridge-sdk/` supports typed message verification/signing; `bridge-validator/` adds a single-route validator daemon that independently checks source receipts/finality and requests signatures from a separately operated signer gateway; `bridge-relayer/` collects approvals and exposes the quorum relay API.
- The validator daemon is an initial executable operations foundation, not a production signer/KMS integration or light client. No bridge endpoint is deployed or route-enabled. Independent validator operations, cryptographic source proofs, HA relaying and independent audit remain production gates. See [docs/CROSS_CHAIN_BRIDGE.md](docs/CROSS_CHAIN_BRIDGE.md) and [bridge-validator/README.md](bridge-validator/README.md).

### Stage 10 — TOMAN-only leveraged markets

- `TomanMarginEngine` implements isolated synthetic exposure with canonical TOMAN collateral/settlement, capped leverage, insurance-backed profit reserves, bounded losses, funding charges, maintenance margin and liquidation.
- Deployment and verification include the margin engine and its Emergency Council roles. The Council can apply a temporary emergency settlement price after a circuit breaker; new positions remain blocked until Timelock governance resets and reseeds the market.
- `margin-ui/`, `margin-sdk/` and `margin-keeper/` provide a MetaMask workspace, typed viem client and monitor-first position watcher. The keeper submits liquidations only with explicit opt-in and a dedicated environment key; submitted liquidation hashes are journaled and reconciled before another attempt. Independent feed operations and high-availability monitoring remain open.
- No market is enabled by default and no real asset is purchased or delivered by this synthetic engine. See [docs/LEVERAGED_TRADING.md](docs/LEVERAGED_TRADING.md).

## Dual-chamber governance

- **IdentityRegistry** — binds one active identity commitment to one wallet. Attestors must perform off-chain uniqueness checks; raw personal data must never be published on-chain.
- **HolderAssembly** — gives each verified identity one checkpointed human vote. Members can delegate only to another currently verified member, directly or by EIP-712 signature. Direct delegation, revocation, and wallet recovery invalidate stale signed delegations. Delegation changes are checkpointed, so a proposal uses the delegation state at its snapshot.
- **CoalitionManager** — lets verified members create and join coalitions and select a representative. Coalition membership itself does not create votes or move votes; every member must separately delegate their HolderAssembly vote to the representative.
- **DualChamberGovernor** — uses historical TOMAN voting power and historical verified-human voting power. Both chambers must independently reach quorum and a two-thirds supermajority. Token quorum is 10% of historical supply; Holder Assembly quorum is 20% of historical verified members. Abstentions count toward quorum but not the decisive-vote denominator. Voting lasts seven days.
- **TomanTimelock** — enforces at least 72 hours between scheduling and execution. Every governance proposal is subject to the delay. It also holds delayed pause/unpause recovery rights and the administration of the Emergency Council.

## Governance rules in this release

1. **Token Chamber:** voting weight is TOMAN voting power from the token's ERC20Votes checkpoint. A holder must delegate their token votes before the proposal snapshot to activate voting power.
2. **Holder Assembly:** each active identity commitment contributes one vote. One address can represent multiple people only where those people separately delegate to it.
3. **Snapshot:** both chambers use the block immediately before proposal creation. Membership, token voting power, and human delegations changed after that block do not affect that proposal.
4. **Dual approval:** failure to reach quorum or the two-thirds approval threshold in either chamber defeats the proposal.
5. **Coalitions:** a coalition is an organizing tool, not a voting entity. It cannot manufacture or multiply voting units.
6. **Execution:** a successful proposal must be queued and executed through the timelock. Execution is permissionless after the minimum delay.
7. **Administration:** the deployment script transfers token, Emergency Council, reserve, issuance, redemption, and identity-registry administration to the timelock. The temporary deployer renounces admin and bootstrap pause roles.

Long-term account restrictions can be set only by the two-chamber Governor through the 72-hour Timelock. An accepted emergency appeal releases only the temporary emergency freeze; it cannot bypass a separate governance freeze. A frozen account can submit an evidence commitment on-chain, but the actual case evidence and personal data must stay off-chain. See [docs/EMERGENCY_COUNCIL.md](docs/EMERGENCY_COUNCIL.md).

## Identity and privacy limitations

The on-chain registry prevents the same active commitment from being registered to multiple wallets. It does **not** independently prove that two different commitments belong to different real-world people. That uniqueness guarantee depends on the off-chain identity-verification provider and attestors. Commitments should be generated using a keyed, deterministic provider process—not a plain hash of a national ID, passport, phone number, or other guessable identifier. A future ZK or multi-provider credential system is still required for stronger privacy and trust minimization.

Wallet recovery is handled by the identity attestor calling `replaceWallet` after an off-chain recovery check. This preserves the identity's one-vote unit and the historical checkpoint before the wallet change.

## Build and test

Requires [Foundry](https://getfoundry.sh/).

```bash
forge install OpenZeppelin/openzeppelin-contracts@v5.6.0 --no-commit
forge install foundry-rs/forge-std@v1.9.7 --no-commit
forge build --sizes
forge test -vvv
```

## Deployment

Canonical economic rules and Phase 1 status: [docs/TOMAN_ECONOMIC_SPEC.md](docs/TOMAN_ECONOMIC_SPEC.md).  
Liquidity, multi-asset reserve, and redemption design: [docs/LIQUIDITY_AND_FIAT_SETTLEMENT.md](docs/LIQUIDITY_AND_FIAT_SETTLEMENT.md).  
Redemption contract and settlement runbook: [docs/REDEMPTION_SETTLEMENT.md](docs/REDEMPTION_SETTLEMENT.md).  
Emergency council, temporary freezes and appeals: [docs/EMERGENCY_COUNCIL.md](docs/EMERGENCY_COUNCIL.md).
Delivery plan: [docs/ROADMAP.md](docs/ROADMAP.md).

Liquidity, multi-asset reserve, redemption and spot-market details: [docs/LIQUIDITY_AND_FIAT_SETTLEMENT.md](docs/LIQUIDITY_AND_FIAT_SETTLEMENT.md).  
DotOne V3 markets, token mapping gates and governed LP-NFT custody: [docs/SPOT_MARKETS_AND_LIQUIDITY.md](docs/SPOT_MARKETS_AND_LIQUIDITY.md).  

The preferred path for a MetaMask account is the local browser deployer:

1. Read [MetaMask mainnet deployment instructions](docs/METAMASK_MAINNET_DEPLOYMENT.md).
2. From PowerShell at the repository root, run `.\script\prepare-metamask-deploy.ps1`.
3. Open `http://127.0.0.1:5173` in the same browser profile as MetaMask.
4. Connect the intended deployer wallet, switch to DotOne (chain ID 505), and enter seventeen unique role/signing addresses: five reserve attestation signers, issuer, five redemption settlement signers, identity attestor and five independent emergency signers. Reserve, redemption and emergency signers form three distinct 3-of-5 quorums. The existing `REDEMPTION_OPERATOR` field remains settlement signer 1. Confirm the three DotOne V3 candidate contract addresses for Factory, NonfungiblePositionManager and SwapRouter.
5. Run preflight. It checks all external V3 runtime code, PositionManager/SwapRouter Factory linkage, matching WETH9() wrapper and Factory fee tiers 500/3000/10000, validates fifteen EOA quorum signers and loads seventeen deployment artifacts. It then deploys seventeen TOMAN top-level contracts with individual MetaMask confirmations, including ReserveAttestationController, OracleRegistry, TomanPriceOracle, TomanMarketRegistry, TomanGovernedLiquidityVault, TradeFactory and TomanMarginEngine. The reserve controller receives `ATTESTOR_ROLE`; the bootstrap deployer relinquishes that role before Timelock administration is finalized. TradeFactory also deploys the shared TradeEscrow implementation. Oracle, market, reserve-controller, commerce-factory and margin administration is Timelock-controlled; the Emergency Council has 3-of-5 margin pause/emergency-settlement authority. The app verifies the links and exports the deployment manifest.

The local app never handles private keys. It stores public deployment addresses, transaction hashes and role addresses in browser local storage so a partially completed process can resume. Generated ABI/bytecode artifacts are copied from Foundry's `out/` directory and are ignored by Git.

**Mainnet caution:** this repository is not audited, and reserve custody, fiat redemption settlement, legal approvals and banking/provider integrations are not complete. Do not treat deployment as launch authorization or issue TOMAN until independent audit, reserve operations and legal/compliance controls are established.

### Foundry CLI alternative

`script/DeployToman.s.sol` remains available for local keystore or other Foundry-supported signing workflows. It reads `PRIVATE_KEY` from the process environment and is **not** the MetaMask signing path. Never put a MetaMask secret phrase or private key in GitHub, source files, chat, or a committed `.env`.

## Still not implemented

- A multi-provider or zero-knowledge identity credential system. Current uniqueness depends on trusted attestors.
- A staffed off-chain emergency case-management service, external evidence review portal, and operational incident-response team. The on-chain 3-of-5 council, 72-hour bounded global pause, temporary freeze and appeal primitives are implemented; independent audit and legal review are still outstanding.
- Production cross-chain operations: bridge/wrapped-token contracts, endpoint deployment scripts, validator SDK, an initial single-route validator daemon and relayer are implemented, but no endpoints or routes are deployed/enabled. The daemon requires an independently operated signer gateway; no KMS/HSM implementation or validator key ceremony is supplied. Cryptographic source-chain finality proofs/light clients, independent validator operators/RPCs, multi-chain deployment UI, HA relayer operations and independent bridge audit remain outstanding.
- Live DotOne V3 markets and funded liquidity. The V3 MarketRegistry, Timelock-only LP-position vault and live TomanPriceOracle price path are implemented; OracleRegistry source/quorum policies and market price pairs remain disabled, official USDT/DAI mappings remain unconfigured, and no pool or LP NFT has been created.
- Live reserve custody integrations, independent reconciliation and evidence review, production KMS/HSM-backed reserve signer operations/rotation, authorized bank/payment APIs, production price-oracle polling/signing/submission, and production settlement signer key-management/payment operations.
- Management dashboard and public holder/governance UI. Stage 10 has a dedicated experimental margin UI, but this is not a general-purpose protocol dashboard.
- Legal assessment, independent audits, and testnet/mainnet launch procedures.

Leveraged markets must remain disabled until market feeds are configured, insurance is funded, keeper operations are staffed, circuit-breaker recovery has been rehearsed and the contracts are independently reviewed. Cross-chain support must not be enabled until source finality, validator operations and bridge recovery are independently reviewed and tested.

## Phase 1 economic primitives

- `TomanUnits` defines the canonical 1 TOMAN = 1,000 IRR denomination and exact fixed-point conversion.
- `TomanPricing` provides indicative TOMAN/USDT conversion and conservative per-asset reserve valuation arithmetic with configurable haircut input.
- `TomanPricing` is used by `ReserveRegistry` to value each configured reserve asset in IRR WAD with full-precision base-unit normalization and conservative round-down. It does not provide a live price or custody proof.
- Foundry tests are included in `test/TomanUnits.t.sol` and `test/TomanPricing.t.sol`.

## Phase 2 price-oracle core

- `TomanPriceOracle` accepts EIP-712 signed reports from source-scoped signer quorums, permanently binds each signer to one source per pair, validates freshness and replay protection, aggregates source prices by median, and activates a circuit breaker on excessive deviation.
- `oracle-gateway/src/price-gateway.ts` provides provider-neutral source collection, freshness checks, durable nonce-store/signing interfaces, and EIP-712 report signing.
- `oracle-gateway/src/market-data-adapters.ts` includes temporary public-data adapters: Nobitex `USDTIRT` order-book midpoint and Wallex `USDTTMN` timestamped trades for the common IRR/USDT pair, plus DotOne Swap's DOTO/USDT endpoint for a separate USDT-per-DOTO pair. Wallex's common-toman quote is multiplied by 10 to normalize to IRR.
- The Nobitex and Wallex adapters can be configured as two separate source IDs with a pair quorum of two. DotOne's returned pool and wrapped-DOTO addresses still require independent on-chain verification. These adapters are not yet connected to a live polling/signer/submission service.
- Bit3's official machine-readable market-data API remains unverified; no undocumented endpoint or scraping is used.
- Details and operating boundaries: [docs/PRICE_ORACLE.md](docs/PRICE_ORACLE.md).

## Phase 3 multi-asset reserve ledger

- `ReserveRegistry` maintains independent asset balances and evidence reports for IRR, USDT, DAI and DOTO; it verifies ERC-20 contract code and decimal metadata before accepting a token asset configuration.
- IRR is valued at 1 IRR per IRR. USDT and DAI use their own IRR price pairs. DOTO is valued by composing USDT per DOTO with IRR per USDT.
- Each asset has a configurable haircut, maximum quantity, maximum eligible IRR value, maximum portfolio concentration, price-age limit and explicit asset identity. A global aggregate IRR cap bounds the amount counted for issuance.
- `IssuanceController` consumes `availableBacking()` from the new multi-asset calculation. A stale/missing required price or breached concentration limit fails closed.
- Asset reports remain quorum-attested statements with evidence hashes; on-chain code does not independently prove a bank balance or custodian control. No actual custody provider, independent reconciliation provider or live price feed is connected.
- Stage 4 redemption is implemented in the development branch: requests bind the selected asset and exact payout amount, lock those reserve units, require threshold-signed processing and payout attestations, and atomically burn TOMAN with the matching reserve reduction. The off-chain payment itself is not atomic with the EVM transaction.
- The new deployment path requires every reserve snapshot to pass through the `ReserveAttestationController` 3-of-5 EIP-712 quorum. The controller is the only `ATTESTOR_ROLE` holder and writes the signed observation timestamp into `ReserveRegistry`; signer key custody, independent source reconciliation and custody evidence review remain off-chain production requirements. The report hash is not proof of custody.

## Phase 4 request-bound redemption

- `RedemptionController` binds each redemption to TOMAN amount, payout asset, oracle quote/timestamp, exact payout quantity, beneficiary commitment and expiry.
- `ReserveRegistry` reserves the exact asset quantity at request creation and prevents reserve reductions or concurrent redemptions from consuming those locked units.
- The deployment tooling configures five unique settlement signers with a 3-of-5 threshold. One quorum approves processing before external payment; a second quorum attests to the completed payment and its payout reference.
- `payoutCompletedAt` is part of the EIP-712 payout proof. A proof may be submitted late only if signers attest that the external payment actually completed before request expiry. Pending requests can auto-expire; Processing/Disputed requests are not auto-refunded and require threshold-signed completion or rejection.
- Successful settlement burns TOMAN and consumes the exact reserved asset quantity atomically. Off-chain payment itself is not atomic or independently proven by the EVM.
- Contract interface, state transitions and operational trust boundaries: [docs/REDEMPTION_SETTLEMENT.md](docs/REDEMPTION_SETTLEMENT.md).

## Stage 6 — DotOneSwap V3 spot-market foundation

- `TomanMarketRegistry` binds to the official V3 Factory, NonfungiblePositionManager, SwapRouter, matching periphery `WETH9()` wrapper and on-chain `TomanPriceOracle`. It validates chain 505, deployed bytecode and Factory links; Factory fee tiers are discovered but disabled until governance explicitly enables them.
- `TomanPriceOracle` provides fresh source-quorum prices: `IRR_PER_USDT` for TOMAN/USDT, `IRR_PER_DAI` for TOMAN/DAI, and `USDT_PER_DOTO × IRR_PER_USDT` for TOMAN/W-DOTO. Source authorization and price-pair configuration are controlled by the Timelock; all pairs start disabled and the gateway has no live polling/signing/submission service connected.
- Quote asset classes for USDT, DAI and W-DOTO remain disabled until exact DotOne token addresses/runtime hashes and decimals are independently verified; W-DOTO must match both official V3 periphery `WETH9()` getters.
- `TomanGovernedLiquidityVault` is immutably controlled by the dual-chamber Timelock. It holds V3 position NFTs, derives the pool initialization price from fresh on-chain oracle data at execution time, checks live `slot0` price against the approved deviation, and aligns tick ranges with Factory spacing. It also requires fresh oracle price before increasing an existing LP position. It sends collected assets only to Timelock and has no operator NFT-transfer or arbitrary token-sweep path.
- `IDotOneV3SwapRouter` exposes the official exact-input/exact-output single-hop and multi-hop V3 swap methods. Users trade directly via the permissionless external Router with their own slippage/deadline settings; ordinary swaps do not need TOMAN council or governance signatures. The Registry/Vault govern endorsed TOMAN pools and project LP custody, not every possible external pool on the public DEX.
- The deployment flow includes fifteen top-level contracts (OracleRegistry, TomanPriceOracle and TradeFactory included), plus the shared TradeEscrow implementation created by TradeFactory; v5 local-storage schema blocks stale v2/v3/v4 deployment records. Official candidate addresses, oracle source setup and token mapping gates: [docs/SPOT_MARKETS_AND_LIQUIDITY.md](docs/SPOT_MARKETS_AND_LIQUIDITY.md).
- This is not a live market launch. No TOMAN pool has been created, initialized or funded; market liquidity is not reserve backing and does not increase issuance capacity.

## Unit conventions

- TOMAN uses 18 decimals: `1 TOMAN = 1e18` token base units.
- Canonical denomination: **1 TOMAN = 1,000 IRR**; **1,000 TOMAN = 1,000,000 IRR**. The colloquial market toman (10 IRR) is a separate quote convention.
- Older repository references to 1 TOMAN = 10 IRR describe the colloquial toman and are incorrect for the TOMAN token unit.
- The authoritative economic and accounting rules are in [docs/TOMAN_ECONOMIC_SPEC.md](docs/TOMAN_ECONOMIC_SPEC.md).
- Token decimals are computational precision; they do not establish custody, a live FX rate, a legal redemption guarantee, or market price.


## Operational packaging

The Bridge Validator, Bridge Relayer and Margin Keeper each include a Dockerfile and Docker Compose deployment. Validator and relayer publish only on host loopback and persist their state journals in named volumes; both refuse a second local process using the same state file. The relayer pre-journals signed destination transactions before broadcast and confirms the exact BridgeMessageExecuted event plus safe processedMessages state before marking a message relayed. The keeper remains monitor-only by default and persists pending-liquidation transactions in a named volume. See the service READMEs for configuration and operational constraints.
