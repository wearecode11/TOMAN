# TOMAN MetaMask Deployment on DotOne

## Scope and mainnet safety

The local deployment UI deploys twelve TOMAN contracts through MetaMask: the reserve/governance core plus the V3 market registry and governed liquidity-position vault. It does not request, import, store or transmit a private key or seed phrase. Every contract creation and configuration transaction is sent by the connected MetaMask account and must be approved individually.

**Mainnet deployment is irreversible.** The repository currently states that the contracts are unaudited and that reserve custody, legal approvals, banking integrations and fiat redemption operations are incomplete. Deploying the contracts does not create verified reserves or make TOMAN redeemable. Do not issue or distribute TOMAN, accept fiat, or promise redemption until those controls exist and the code has received independent security and legal review.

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

The script runs `forge build --sizes`, copies the twelve ABI/bytecode artifacts into the local UI's public directory, installs UI dependencies on first use, and starts Vite on `127.0.0.1:5173`.

Open `http://127.0.0.1:5173` in the same browser profile that contains the TOMAN MetaMask account. Keep the local server running. Do not expose the dev server to a public network.

## Role addresses required

Before deploying, prepare **thirteen** separate, non-zero EVM addresses, all distinct from the deployer and from one another. The five Emergency Council signers must be independent from the five RedemptionController settlement signers:

| Role | Contract permission |
|---|---|
| RESERVE_ATTESTOR | May record reserve attestations |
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

The five emergency signers must be independent from the five redemption signers. The current 3-of-5 contracts use ECDSA recovery, so all ten threshold signers must be EOA addresses with separate private signing keys; hardware wallets can protect those EOA keys. Safe/ERC-1271 contract-wallet addresses are not supported by this version. Accounts derived from one recovery phrase or controlled by one person are not independent security domains. These wallets do not need DOTO merely to hold a role, but they will need gas if they submit transactions. Do not use the deployer address for any of the thirteen addresses.

## DotOneSwap V3 market contracts

The deployment app starts with these candidate addresses from the official DotOne V3 Core/Periphery deployment broadcast records on chain 505:

| Contract | Candidate address |
|---|---|
| DotOneSwap V3 Factory | `0x97dbc1528eba37d8c35ae54bd21f2c9fe08d6e5e` |
| NonfungiblePositionManager | `0x3668cf0db95bc8ffa866bda1cac49b30a1d63071` |
| SwapRouter | `0x4f61f2bc2c265fd7d62066c5361499f8a036abc7` |

The corresponding transaction hashes and source manifest URLs are documented in [SPOT_MARKETS_AND_LIQUIDITY.md](SPOT_MARKETS_AND_LIQUIDITY.md). These are deployment-record candidates, not a live verification claim. The MetaMask preflight uses the connected chain 505 RPC to require runtime bytecode at all three addresses, checks that both periphery contracts reference the configured Factory, requires PositionManager.WETH9() and SwapRouter.WETH9() to return the same non-zero contract with runtime bytecode, and reads Factory fee-tier tick spacing for 500, 3000 and 10000. The discovered WETH9 wrapper address is recorded in the public deployment manifest; it is not copied from the Bridge page's BNB Smart Chain destination token. The TOMAN MarketRegistry constructor repeats the runtime-code and factory-link checks.

The MarketRegistry receives its `DEFAULT_ADMIN_ROLE` as the existing TomanTimelock at deployment. The LP vault is immutably bound to that same Timelock. USDT and DAI token addresses are deliberately not configured by deployment: each must be added later with its independently verified runtime code hash and decimals, then enabled by governance together with a reference market price. W-DOTO is constrained to the exact V3 periphery WETH9() wrapper discovered during preflight, but it too remains unconfigured and disabled until governance approves its price reference. Initial verification confirms all three quote-asset kinds are empty/disabled and all TOMAN fee tiers are disabled. A V3 Router or MarketRegistry deployment does not by itself create a pool or fund liquidity.

## Execution phases

1. **Connect and preflight:** connect MetaMask, switch/add DotOne, confirm the deployer address, enter thirteen unique operational/attestor/signer addresses and the three DotOne V3 candidate contract addresses, acknowledge the mainnet warning, and run preflight. Preflight checks chain ID, connected account, both independent five-key signer groups, all twelve local artifacts, V3 runtime code, periphery Factory links and fee tiers. It reads the live DOTO balance; it does not claim that a fixed balance is sufficient.
2. **Deploy contracts:** deploy TomanToken, TomanEmergencyCouncil, ReserveRegistry, IssuanceController, RedemptionController, TomanTimelock, IdentityRegistry, HolderAssembly, CoalitionManager, DualChamberGovernor, TomanMarketRegistry and TomanGovernedLiquidityVault. The market registry is assigned to Timelock at construction; the LP vault is immutably controlled by Timelock. Each creation is a separate MetaMask confirmation. Each mined address and transaction receipt is saved in browser local storage so the sequence can resume after interruption.
3. **Configure:** set the one-time token issuance controller; grant RedemptionController reserve-consumption and frozen-refund roles; grant EmergencyCouncil the pause, unpause and temporary-freeze roles; give Timelock the pause/unpause recovery roles; configure HolderAssembly and Governor permissions; ensure core-contract and MarketRegistry administration belongs to Timelock; then remove the deployer's bootstrap privileges. USDT, DAI and W-DOTO remain disabled until their official DotOne token addresses and runtime code hashes are verified and approved.
4. **Verify:** read code for all twelve TOMAN contracts and the three external V3 contracts; verify TOMAN/registry/position-manager/router links, both independent 3-of-5 signer configurations, temporary-freeze/appeal role holders, Timelock-owned LP vault, Timelock recovery roles, admin role holders, Governor proposer/canceller permissions, open executor role, supported fee tiers and the 72-hour minimum delay.
5. **Export:** export the public deployment manifest with contract addresses and transaction hashes, then independently verify each address and transaction in DotScan.

The UI records each submitted transaction hash in browser storage before waiting for its receipt. On reload, it reconciles the saved hashes with DotOne, requires two confirmations, records a successfully deployed contract address from the receipt, and refuses to retry while the original transaction is still pending or cannot be found by the RPC. This avoids blindly deploying a duplicate contract after an interrupted browser session.\n\nIf a MetaMask transaction is rejected or fails, stop and inspect the log and current on-chain state. Re-open the local app and use the resume buttons; already recorded contract deployments and completed role operations are skipped after on-chain checks. Never clear browser storage or reset the local deployment state while a deployment is in progress.

## Why Timelock administration does not self-lock

OpenZeppelin TimelockController grants the Timelock contract itself the `DEFAULT_ADMIN_ROLE` at construction. The deployer is initially a temporary bootstrap admin. The deployment flow grants the Governor `PROPOSER_ROLE` and `CANCELLER_ROLE`, retains the Timelock's self-admin role, confirms `EXECUTOR_ROLE` is open to address zero, and only then makes the deployer renounce its bootstrap admin role. Governance actions can therefore be scheduled by the Governor and executed through the Timelock after its delay; role administration must itself be executed by the Timelock through a successful governance operation.

The verifier blocks completion unless it confirms these role assignments and the 72-hour minimum delay on-chain.

The initial five redemption signer addresses and threshold are constructor parameters. The Emergency Council also receives five independent signer addresses and has a fixed 3-of-5 threshold. Redemption signer membership/threshold changes and emergency signer rotations are controlled by their respective contract admins, which the deployment flow transfers to TomanTimelock. Subsequent changes therefore require the two-chamber governance/timelock path. Emergency freezes expire automatically within 72 hours; longer-term account restrictions require a two-chamber governance proposal and the same timelock delay. See [EMERGENCY_COUNCIL.md](EMERGENCY_COUNCIL.md).

## Contracts not included in this core deployment

This deployer does not deploy OracleRegistry, ConsentRegistry, AttestationVerifier, Smart Commerce/escrow, any bridge, a fiat custody system, bank/provider adapters, or a reserve proof service. These components must not be represented as deployed or operational. A bridge must remain disabled until a separately reviewed canonical-supply and cross-chain security design is implemented.

## Deployment-state storage

The current deployer uses a v4 local-storage schema because it adds the DotOne V3 MarketRegistry and governed LP vault and records the external V3 contract addresses. If this browser already contains v2 or v3 deployment data, the new app deliberately blocks deployment rather than silently ignoring prior contract addresses or pending transactions. Inspect/export the previous manifest and transaction hashes, verify the on-chain state, and plan a deliberate migration or clean new deployment before proceeding. Do not clear the old browser storage as a workaround.

The app stores only public addresses, transaction hashes, role addresses and V3 external contract addresses in this browser's local storage. It never stores wallet credentials. Export the JSON deployment manifest as an additional operational record. The manifest is not proof of reserve backing, audit completion, licensing or fiat redemption.
