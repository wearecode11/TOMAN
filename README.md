# TOMAN — Iranian Toman Token System

A Foundry/Solidity codebase for a proposed reserve-backed TOMAN token on an EVM-compatible network. DotOne Smart Chain is the intended canonical network. The local MetaMask deployment app targets DotOne mainnet (chain ID 505) and checks the connected wallet's chain before every transaction.

> **Not audited. Not deployed. Not a legal or banking approval.** Do not use real funds or represent TOMAN as redeemable until reserve custody, redemption operations, legal permissions, security review, and independent audits are in place.

## Implemented contracts

### Reserve-backed token core

- **TomanToken** — ERC-20 named `Iranian Toman`, symbol `TOMAN`, 18 decimals, Permit, Votes checkpoints, holder burn, and emergency pause. Pausing and unpausing are separate roles. The mint controller is configured exactly once.
- **ReserveRegistry (multi-asset ledger)** — records separate IRR/USDT/DAI/DOTO quantities, values priced assets through the source-aware oracle, applies haircuts, per-asset quantity/value caps, concentration limits and a global reserve cap, then exposes unused backing in TOMAN base units. It can quote, lock, release and consume exact per-asset quantities for redemption. Quantities remain off-chain custody attestations, not on-chain proof of bank or custodian balances.
- **IssuanceController** — only authorized issuers can mint, and each issuance is capped by `verifiedBacking - totalSupply`. Each issuance ID is single-use.
- **RedemptionController (request-bound threshold settlement)** — fixes the selected payout asset, oracle quote, exact payout quantity, beneficiary commitment and expiry at request time; locks the matching reserve amount; requires 3-of-5 EIP-712 approvals to start processing and a separate 3-of-5 attestation after the external payout; supports requester cancellation, rejection, disputes and expiry; then atomically burns TOMAN and consumes the exact reserved asset quantity. The signature quorum attests to an off-chain payment and does not independently prove a bank transfer. The signed payout timestamp must fall before the request deadline; it may be submitted later with a fresh quorum attestation. Only Pending requests can be auto-refunded on expiry; Processing/Disputed requests require threshold resolution.

### Dual-chamber governance

- **IdentityRegistry** — binds one active identity commitment to one wallet. Attestors must perform off-chain uniqueness checks; raw personal data must never be published on-chain.
- **HolderAssembly** — gives each verified identity one checkpointed human vote. Members can delegate only to another currently verified member, directly or by EIP-712 signature. Direct delegation, revocation, and wallet recovery invalidate stale signed delegations. Delegation changes are checkpointed, so a proposal uses the delegation state at its snapshot.
- **CoalitionManager** — lets verified members create and join coalitions and select a representative. Coalition membership itself does not create votes or move votes; every member must separately delegate their HolderAssembly vote to the representative.
- **DualChamberGovernor** — uses historical TOMAN voting power and historical verified-human voting power. Both chambers must independently reach quorum and a two-thirds supermajority. Token quorum is 10% of historical supply; Holder Assembly quorum is 20% of historical verified members. Abstentions count toward quorum but not the decisive-vote denominator. Voting lasts seven days.
- **TomanTimelock** — enforces at least 72 hours between scheduling and execution. Every governance proposal is subject to the delay.

## Governance rules in this release

1. **Token Chamber:** voting weight is TOMAN voting power from the token's ERC20Votes checkpoint. A holder must delegate their token votes before the proposal snapshot to activate voting power.
2. **Holder Assembly:** each active identity commitment contributes one vote. One address can represent multiple people only where those people separately delegate to it.
3. **Snapshot:** both chambers use the block immediately before proposal creation. Membership, token voting power, and human delegations changed after that block do not affect that proposal.
4. **Dual approval:** failure to reach quorum or the two-thirds approval threshold in either chamber defeats the proposal.
5. **Coalitions:** a coalition is an organizing tool, not a voting entity. It cannot manufacture or multiply voting units.
6. **Execution:** a successful proposal must be queued and executed through the timelock. Execution is permissionless after the minimum delay.
7. **Administration:** the deployment script transfers token, reserve, issuance, redemption, and identity-registry administration to the timelock. The temporary deployer renounces admin roles.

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
Delivery plan: [docs/ROADMAP.md](docs/ROADMAP.md).

The preferred path for a MetaMask account is the local browser deployer:

1. Read [MetaMask mainnet deployment instructions](docs/METAMASK_MAINNET_DEPLOYMENT.md).
2. From PowerShell at the repository root, run `.\script\prepare-metamask-deploy.ps1`.
3. Open `http://127.0.0.1:5173` in the same browser profile as MetaMask.
4. Connect the intended deployer wallet, switch to DotOne (chain ID 505), and enter ten unique operational/settlement addresses: the six existing role addresses plus four additional redemption signers. The existing `REDEMPTION_OPERATOR` field is settlement signer 1; the deployment creates a 3-of-5 signer quorum.
5. Run preflight, deploy the nine contracts with individual MetaMask confirmations, run the configuration/admin-transfer phase, verify on-chain permissions, and export the public deployment manifest.

The local app never handles private keys. It stores public deployment addresses, transaction hashes and role addresses in browser local storage so a partially completed process can resume. Generated ABI/bytecode artifacts are copied from Foundry's `out/` directory and are ignored by Git.

**Mainnet caution:** this repository is not audited, and reserve custody, fiat redemption settlement, legal approvals and banking/provider integrations are not complete. Do not treat deployment as launch authorization or issue TOMAN until independent audit, reserve operations and legal/compliance controls are established.

### Foundry CLI alternative

`script/DeployToman.s.sol` remains available for local keystore or other Foundry-supported signing workflows. It reads `PRIVATE_KEY` from the process environment and is **not** the MetaMask signing path. Never put a MetaMask secret phrase or private key in GitHub, source files, chat, or a committed `.env`.

## Still not implemented

- A multi-provider or zero-knowledge identity credential system. Current uniqueness depends on trusted attestors.
- A formal emergency council, selective freezing, appeals/dispute handling, and narrowly scoped emergency powers.
- Cross-chain burn/mint bridge and replay-protected messaging. No bridge or destination-chain minting is enabled.
- DotOne Swap V3 pool/LP-position integration and governed liquidity-NFT custody.
- Live reserve custody integrations, independent threshold reserve attestation, authorized bank/payment APIs, production price-oracle polling/signing/submission, and production settlement signer key-management/payment operations.
- Management dashboard and public holder/governance UI.
- Legal assessment, independent audits, and testnet/mainnet launch procedures.

Cross-chain support must not be enabled until the canonical supply model and bridge provider are independently reviewed and tested.

## Phase 1 economic primitives

- `TomanUnits` defines the canonical 1 TOMAN = 10 IRR denomination and exact fixed-point conversion.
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
- Asset reports remain authorized-attestor statements with evidence hashes; on-chain code does not independently prove a bank balance or custodian control. No actual custody provider or live price feed is connected.
- Stage 4 redemption is implemented in the development branch: requests bind the selected asset and exact payout amount, lock those reserve units, require threshold-signed processing and payout attestations, and atomically burn TOMAN with the matching reserve reduction. The off-chain payment itself is not atomic with the EVM transaction.
- Each current reserve quantity report is submitted by one authorized `ATTESTOR_ROLE` account. Independent threshold reserve attestations and custody reconciliation remain production requirements; the report hash is not proof of custody.

## Phase 4 request-bound redemption

- `RedemptionController` creates a request bound to a payout asset, current oracle quote, exact payout quantity, beneficiary commitment, minimum payout and expiry.
- `ReserveRegistry` locks the quoted asset amount so several pending requests cannot overbook the same reserve units. Reserve attestors cannot reduce locked quantities.
- The deployment path configures five unique settlement signers with a 3-of-5 threshold. EIP-712 approvals are required to start processing before the payment service sends funds; a second threshold attestation binds the exact completed payout and a globally unique payout-reference hash.
- Successful completion burns the escrowed TOMAN and consumes the exact locked asset amount in one atomic EVM transaction. Rejection, requester cancellation before processing, dispute, and expiry/refund paths release the reserve lock.
- Off-chain payment remains a trust boundary: the signer quorum attests to payment-provider/bank evidence; the EVM cannot independently prove a bank transfer. No payment rail, production signer service, bank API or custodian is connected.
- Implementation and runbook: [docs/REDEMPTION_SETTLEMENT.md](docs/REDEMPTION_SETTLEMENT.md).

## Phase 4 request-bound redemption

- `RedemptionController` binds each redemption to TOMAN amount, payout asset, oracle quote/timestamp, exact payout quantity, beneficiary commitment and expiry.
- `ReserveRegistry` reserves the exact asset quantity at request creation and prevents reserve reductions or concurrent redemptions from consuming those locked units.
- The deployment tooling configures five unique settlement signers with a 3-of-5 threshold. One quorum approves processing before external payment; a second quorum attests the completed payment and its payout reference.
- `payoutCompletedAt` is part of the EIP-712 payout proof. A proof may be submitted late only if the signers attest that the external payment actually completed before request expiry. Pending requests can auto-expire; Processing/Disputed requests are not auto-refunded and require threshold-signed completion or rejection.
- Successful settlement burns TOMAN and consumes the exact reserved asset quantity atomically. Off-chain payment itself is not atomic or independently proven by the EVM.
- Contract interface, state transitions and operational trust boundaries: [docs/REDEMPTION_SETTLEMENT.md](docs/REDEMPTION_SETTLEMENT.md).

## Unit conventions

- TOMAN uses 18 decimals: `1 TOMAN = 1e18` token base units.
- Canonical denomination: **1 TOMAN = 10 IRR** (one commonly used toman); **1,000 TOMAN = 10,000 IRR**.
- This denomination supersedes any older repository reference to 1 TOMAN = 1,000 IRR.
- The authoritative economic and accounting rules are in [docs/TOMAN_ECONOMIC_SPEC.md](docs/TOMAN_ECONOMIC_SPEC.md).
- Token decimals are computational precision; they do not establish custody, a live FX rate, a legal redemption guarantee, or market price.
