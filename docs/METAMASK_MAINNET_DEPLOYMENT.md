# TOMAN MetaMask Deployment on DotOne

## Scope and mainnet safety

The local deployment UI v6 deploys seventeen TOMAN top-level contracts through MetaMask, including the 3-of-5 ReserveAttestationController: the reserve/governance core, shared OracleRegistry, TomanPriceOracle, V3 MarketRegistry, governed liquidity-position vault and Timelock-administered TradeFactory. TradeFactory deploys the shared TradeEscrow implementation from its constructor. It does not request, import, store or transmit a private key or seed phrase. Every contract creation and configuration transaction is sent by the connected MetaMask account and must be approved individually.

**Mainnet deployment is irreversible.** The repository currently states that the contracts are unaudited and that reserve custody, legal approvals, banking integrations and fiat redemption operations are incomplete. Deploying the contracts does not create verified reserves or make TOMAN redeemable. Do not issue or distribute TOMAN, accept fiat, or promise redemption until those controls exist and the code has received independent security and legal review.

**Reserve controller v6 is not an in-place upgrade.** The new ReserveRegistry report-age field and timestamp-bound reconciliation method are part of the deployed contract code, and the controller calls that new method. Existing ReserveRegistry deployments from earlier versions do not acquire this behavior by granting them a role. The v6 browser deployer detects v5 and earlier deployment records and blocks automatic resume; reconcile any prior deployment manifest and transactions before approving a replacement/migration plan. Never clear browser state or redeploy over an existing system merely to bypass this guard.

## DotOne network parameters

The deployment app uses the DotOne mainnet details in the DotOne developer API reference:

- Network: DotOne Smart Chain
- Chain ID: `505` (`0x1f9`)
- RPC: `https://rpc.dotone.online`
- Native currency: `DOTO`, 18 decimals
- Explorer: `https://dotscan.one`

The app checks the chain ID from MetaMask before every transaction. Do not approve a transaction if MetaMask displays another network or an unexpected deployer account.

## Windows startup

Requirements: the TOMAN Git checkout, Foundry, Node.js/npm and the MetaMask browser extension.

From the repository root in PowerShell, run:

~~~powershell
.\script\prepare-metamask-deploy.ps1
~~~

The script runs `forge build --sizes`, copies the seventeen ABI/bytecode artifacts into the local UI's public directory, installs UI dependencies on first use, and starts Vite on `127.0.0.1:5173`.

Open `http://127.0.0.1:5173` in the same browser profile that contains the TOMAN MetaMask account. Keep the local server running. Do not expose the dev server to a public network.

## Role addresses required

Before deploying, prepare **seventeen** separate, non-zero EVM addresses, all distinct from the deployer and from one another. Reserve attestation, RedemptionController settlement and Emergency Council are three independent 3-of-5 EIP-712 signer groups:

| Role | Contract permission |
|---|---|
| RESERVE_ATTESTOR (reserve signer 1) | One of five reserve snapshot signers; 3-of-5 approval is required |
| RESERVE_ATTESTOR_2 | Reserve snapshot signer 2 |
| RESERVE_ATTESTOR_3 | Reserve snapshot signer 3 |
| RESERVE_ATTESTOR_4 | Reserve snapshot signer 4 |
| RESERVE_ATTESTOR_5 | Reserve snapshot signer 5; initial threshold is 3-of-5 |
| ISSUER_OPERATOR | May issue TOMAN up to available attested backing |
| REDEMPTION_OPERATOR (settlement signer 1) | One of five independent settlement signers; not sufficient to process or complete alone |
| REDEMPTION_SIGNER_2 | Settlement signer 2 |
| REDEMPTION_SIGNER_3 | Settlement signer 3 |
| REDEMPTION_SIGNER_4 | Settlement signer 4 |
| REDEMPTION_SIGNER_5 | Settlement signer 5; initial threshold is 3-of-5 |
| IDENTITY_ATTESTOR | May register, revoke and recover verified identities |
| EMERGENCY_SIGNER_1 | One of five emergency signers; cannot act alone |
| EMERGENCY_SIGNER_2 | Emergency signer 2 |
| EMERGENCY_SIGNER_3 | Emergency signer 3 |
| EMERGENCY_SIGNER_4 | Emergency signer 4 |
| EMERGENCY_SIGNER_5 | Emergency signer 5; fixed threshold is 3-of-5 |

`PAUSER_ROLE`, `UNPAUSER_ROLE` and `ACCOUNT_FREEZER_ROLE` are not assigned to a single person's wallet. They are assigned to the TomanEmergencyCouncil contract, which requires three of the five emergency signers. TomanTimelock also receives only pause/unpause as a delayed governance recovery path. It does not receive the temporary account-freezer role.

The five reserve attestation signers, five redemption settlement signers and five emergency signers must be three separate groups. The current contracts use ECDSA recovery, so all fifteen threshold signers must be EOA addresses with separate private signing keys; hardware wallets can protect those EOA keys. Safe/ERC-1271 contract-wallet addresses are not supported by this version. Accounts derived from one recovery phrase or controlled by one person are not independent security domains. These wallets do not need DOTO merely to hold a role, but they will need gas if they submit transactions. Do not use the deployer address for any of the seventeen role/signing addresses.

## DotOneSwap V3 market contracts

The deployment app starts with these candidate addresses from the official DotOne V3 Core/Periphery deployment broadcast records on chain 505:

| Contract | Candidate address |
|---|---|
| DotOneSwap V3 Factory | `0x97dbc1528eba37d8c35ae54bd21f2c9fe08d6e5e` |
| NonfungiblePositionManager | `0x3668cf0db95bc8ffa866bda1cac49b30a1d63071` |
| SwapRouter | `0x4f61f2bc2c265fd7d62066c5361499f8a036abc7` |

The corresponding transaction hashes and source manifest URLs are documented in [SPOT_MARKETS_AND_LIQUIDITY.md](SPOT_MARKETS_AND_LIQUIDITY.md). These are deployment-record candidates, not a live verification claim. The MetaMask preflight uses the connected chain 505 RPC to require runtime bytecode at all three addresses, checks that both periphery contracts reference the configured Factory, requires PositionManager.WETH9() and SwapRouter.WETH9() to return the same non-zero contract with runtime bytecode, and reads Factory fee-tier tick spacing for 500, 3000 and 10000. The discovered WETH9 wrapper address is recorded in the public deployment manifest; it is not copied from the Bridge page's BNB Smart Chain destination token. The TOMAN MarketRegistry constructor repeats the runtime-code and factory-link checks.

The MarketRegistry receives its `DEFAULT_ADMIN_ROLE` as the existing TomanTimelock at construction. The LP vault is immutably bound to that same Timelock. OracleRegistry's signer/quorum administration and TomanPriceOracle's pair/price administration are transferred to Timelock and the deployer renounces both temporary roles. The market quote tokens remain unconfigured, all three market-price pairs (`IRR_PER_USDT`, `IRR_PER_DAI`, `USDT_PER_DOTO`) remain disabled, and all TOMAN fee tiers remain disabled at deployment. The Timelock must configure independent source claim quorums in OracleRegistry and pair policy in TomanPriceOracle; fresh signed source reports are required before price reads work. USDT and DAI are added later with independently verified runtime code hashes and decimals. W-DOTO is constrained to the exact V3 periphery WETH9() wrapper discovered during preflight. A V3 Router or MarketRegistry deployment does not by itself create a pool or fund liquidity.

## Execution phases

1. **Connect and preflight:** connect MetaMask, switch/add DotOne, confirm the deployer address, enter seventeen unique operational/attestor/signer addresses and the three DotOne V3 candidate contract addresses, acknowledge the mainnet warning, and run preflight. Preflight checks chain ID, connected account, three independent five-key signer groups, all seventeen local artifacts, V3 runtime code, periphery Factory and WETH9 links and Factory fee tiers. It reads the live DOTO balance; it does not claim that a fixed balance is sufficient.
2. **Deploy contracts:** deploy the seventeen top-level contracts: TomanToken, TomanEmergencyCouncil, ReserveRegistry, ReserveAttestationController, IssuanceController, RedemptionController, TomanTimelock, TradeFactory, OracleRegistry, TomanPriceOracle, TomanMarginEngine, IdentityRegistry, HolderAssembly, CoalitionManager, DualChamberGovernor, TomanMarketRegistry and TomanGovernedLiquidityVault. The reserve controller is configured for 3-of-5 and becomes the sole `ATTESTOR_ROLE` holder; the temporary deployer role is relinquished. The MarketRegistry is assigned to Timelock at construction; the LP vault is immutably controlled by Timelock. Each creation is a separate MetaMask confirmation. Each mined address and transaction receipt is saved in browser local storage so the sequence can resume after interruption.
3. **Configure:** set the one-time token issuance controller; grant RedemptionController reserve-consumption and frozen-refund roles; ensure `ReserveAttestationController` alone holds `ATTESTOR_ROLE`; transfer reserve-controller, ReserveRegistry, controller and other admin roles to Timelock; grant EmergencyCouncil the pause, unpause and temporary-freeze roles; give Timelock pause/unpause recovery roles; configure HolderAssembly and Governor permissions; transfer OracleRegistry and TomanPriceOracle administration to Timelock; ensure core-contract and MarketRegistry administration belongs to Timelock; then remove the deployer's bootstrap privileges. Price pairs, quote assets and TOMAN fee tiers remain disabled until source quorums, pair freshness/circuit-breaker policy, token mappings and market configuration are approved through governance.
4. **Verify:** read code for all seventeen TOMAN top-level contracts plus the shared TradeEscrow implementation and the three external V3 contracts; verify TOMAN/registry/oracle/position-manager/router/WETH9 links, all three independent 3-of-5 signer configurations, exclusive ReserveRegistry attestor role, timestamp-bound reserve reporting controller and its Timelock admin, temporary-freeze/appeal role holders, Timelock-owned LP vault, OracleRegistry and TomanPriceOracle admin roles, disabled market-price pairs, unmapped quote assets, disabled fee tiers, Governor proposer/canceller permissions, open executor role and the 72-hour minimum delay.
5. **Export:** export the public deployment manifest with contract addresses and transaction hashes, then independently verify each address and transaction in DotScan.

The UI records each submitted transaction hash in browser storage before waiting for its receipt. On reload, it reconciles the saved hashes with DotOne, requires two confirmations, records a successfully deployed contract address from the receipt, and refuses to retry while the original transaction is still pending or cannot be found by the RPC. This avoids blindly deploying a duplicate contract after an interrupted browser session.\n\nIf a MetaMask transaction is rejected or fails, stop and inspect the log and current on-chain state. Re-open the local app and use the resume buttons; already recorded contract deployments and completed role operations are skipped after on-chain checks. Never clear browser storage or reset the local deployment state while a deployment is in progress.

## Why Timelock administration does not self-lock

OpenZeppelin TimelockController grants the Timelock contract itself the `DEFAULT_ADMIN_ROLE` at construction. The deployer is initially a temporary bootstrap admin. The deployment flow grants the Governor `PROPOSER_ROLE` and `CANCELLER_ROLE`, retains the Timelock's self-admin role, confirms `EXECUTOR_ROLE` is open to address zero, and only then makes the deployer renounce its bootstrap admin role. Governance actions can therefore be scheduled by the Governor and executed through the Timelock after its delay; role administration must itself be executed by the Timelock through a successful governance operation.

The verifier blocks completion unless it confirms these role assignments and the 72-hour minimum delay on-chain.

The initial five reserve attestation signer addresses and 3-of-5 threshold are constructor parameters of ReserveAttestationController. The initial five redemption signer addresses and threshold are constructor parameters of RedemptionController. The Emergency Council also receives five independent signer addresses and has a fixed 3-of-5 threshold. Reserve signer membership/threshold changes, redemption signer membership/threshold changes and emergency signer rotations are controlled by their respective contract admins, which the deployment flow transfers to TomanTimelock. Subsequent changes therefore require the two-chamber governance/timelock path. Emergency freezes expire automatically within 72 hours; longer-term account restrictions require a two-chamber governance proposal and the same timelock delay. See [EMERGENCY_COUNCIL.md](EMERGENCY_COUNCIL.md).

## Contracts not included in this core deployment

This deployer does deploy the shared OracleRegistry and TomanPriceOracle used for market-price aggregation, but it does not deploy ConsentRegistry, AttestationVerifier, Smart Commerce/escrow, any bridge, a fiat custody system, bank/provider adapters, or an independent custody-proof service. The ReserveAttestationController and Reserve SDK only verify quorum signatures over off-chain reserve snapshots; they do not prove custodian balances. The OracleRegistry and TomanPriceOracle are deployed with all market pairs disabled; no live provider polling, signer service or price submission is connected. These components must not be represented as operational feeds or verified reserves. A bridge must remain disabled until a separately reviewed canonical-supply and cross-chain security design is implemented.

## Deployment-state storage

The current deployer uses a v5 local-storage schema because it adds OracleRegistry and TomanPriceOracle to the V3 MarketRegistry/LP vault deployment and records the V3 periphery wrapper address. If this browser already contains v2, v3 or v4 deployment data, the new app deliberately blocks deployment rather than silently ignoring prior contract addresses or pending transactions. Inspect/export the previous manifest and transaction hashes, verify the on-chain state, and plan a deliberate migration or clean new deployment before proceeding. Do not clear the old browser storage as a workaround.

The app stores only public addresses, transaction hashes, role addresses, V3 external contract addresses and the discovered W-DOTO wrapper address in this browser's local storage. It never stores wallet credentials. Export the JSON deployment manifest as an additional operational record. The manifest is not proof of reserve backing, audit completion, licensing or fiat redemption.
