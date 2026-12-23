# TOMAN MetaMask Deployment on DotOne

## Scope and mainnet safety

The local deployment UI deploys the nine core TOMAN contracts through MetaMask. It does not request, import, store or transmit a private key or seed phrase. Every contract creation and configuration transaction is sent by the connected MetaMask account and must be approved individually.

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

The script runs `forge build --sizes`, copies the nine ABI/bytecode artifacts into the local UI's public directory, installs UI dependencies on first use, and starts Vite on `127.0.0.1:5173`.

Open `http://127.0.0.1:5173` in the same browser profile that contains the TOMAN MetaMask account. Keep the local server running. Do not expose the dev server to a public network.

## Role addresses required

Before deploying, prepare six separate, non-zero EVM addresses, all distinct from the deployer and from one another:

| Role | Contract permission |
|---|---|
| PAUSER | May pause TOMAN transfers |
| UNPAUSER | May unpause TOMAN transfers |
| RESERVE_ATTESTOR | May record reserve attestations |
| ISSUER_OPERATOR | May issue TOMAN up to available attested backing |
| REDEMPTION_OPERATOR | May complete/reject redemption requests |
| IDENTITY_ATTESTOR | May register, revoke and recover verified identities |

These operational role wallets do not need DOTO simply to hold a role. They will need DOTO later when they send transactions. Do not use the deployer address for any of the six roles. Prefer independent keys, hardware wallets or separately governed multisigs; six accounts derived from the same MetaMask recovery phrase are not six independent security domains.

## Execution phases

1. **Connect and preflight:** connect MetaMask, switch/add DotOne, confirm the deployer address, enter six role wallets, acknowledge the mainnet warning, and run preflight. Preflight checks chain ID, connected account, role addresses and all nine local artifacts. It reads the live DOTO balance; it does not claim that a fixed balance is sufficient.
2. **Deploy core:** deploy TomanToken, ReserveRegistry, IssuanceController, RedemptionController, TomanTimelock, IdentityRegistry, HolderAssembly, CoalitionManager and DualChamberGovernor. Each creation is a separate MetaMask confirmation. Each mined address and transaction receipt is saved in browser local storage so the sequence can resume after interruption.
3. **Configure:** set the one-time token issuance controller; grant RedemptionController its reserve-consumption role; set HolderAssembly; grant Governor proposer/canceller permissions; grant Timelock the default-admin role on the core contracts; then remove the deployer's default-admin privileges.
4. **Verify:** read contract code, contract links, operational role holders, admin role holders, Timelock self-admin, Governor proposer/canceller permissions, open executor role and the 72-hour minimum delay.
5. **Export:** export the public deployment manifest with contract addresses and transaction hashes, then independently verify each address and transaction in DotScan.

The UI records each submitted transaction hash in browser storage before waiting for its receipt. On reload, it reconciles the saved hashes with DotOne, requires two confirmations, records a successfully deployed contract address from the receipt, and refuses to retry while the original transaction is still pending or cannot be found by the RPC. This avoids blindly deploying a duplicate contract after an interrupted browser session.\n\nIf a MetaMask transaction is rejected or fails, stop and inspect the log and current on-chain state. Re-open the local app and use the resume buttons; already recorded contract deployments and completed role operations are skipped after on-chain checks. Never clear browser storage or reset the local deployment state while a deployment is in progress.

## Why Timelock administration does not self-lock

OpenZeppelin TimelockController grants the Timelock contract itself the `DEFAULT_ADMIN_ROLE` at construction. The deployer is initially a temporary bootstrap admin. The deployment flow grants the Governor `PROPOSER_ROLE` and `CANCELLER_ROLE`, retains the Timelock's self-admin role, confirms `EXECUTOR_ROLE` is open to address zero, and only then makes the deployer renounce its bootstrap admin role. Governance actions can therefore be scheduled by the Governor and executed through the Timelock after its delay; role administration must itself be executed by the Timelock through a successful governance operation.

The verifier blocks completion unless it confirms these role assignments and the 72-hour minimum delay on-chain.

## Contracts not included in this core deployment

This deployer does not deploy OracleRegistry, ConsentRegistry, AttestationVerifier, Smart Commerce/escrow, any bridge, a fiat custody system, bank/provider adapters, or a reserve proof service. These components must not be represented as deployed or operational. A bridge must remain disabled until a separately reviewed canonical-supply and cross-chain security design is implemented.

## Deployment-state storage

The app stores only public addresses, transaction hashes and role-address inputs in this browser's local storage. It never stores wallet credentials. Export the JSON deployment manifest as an additional operational record. The manifest is not proof of reserve backing, audit completion, licensing or fiat redemption.
