# TOMAN Spot Markets and Governed V3 Liquidity

## Status and scope

Stage 6 adds the TOMAN spot-market allowlist, DotOneSwap V3 interfaces, and a Timelock-only vault for V3 liquidity-position NFTs. The approved market order remains:

1. **TOMAN/USDT** as the first target market.
2. **TOMAN/DAI** only after its official DotOne token mapping and separate market budget are verified.
3. **TOMAN/W-DOTO** only after the official wrapped-DOTO ERC-20 used by the V3 periphery is verified.

This is contract and deployment-tooling implementation. It does **not** mean any TOMAN market has been created, initialized, funded, seeded with liquidity, or opened to trading. TOMAN itself has not been deployed.

## 1. Official DotOne V3 source references

DotOne's public GitHub organization contains separate V3 core and periphery repositories:

- [dotOneDexV3-core](https://github.com/dotOneSmartChain/dotOneDexV3-core)
- [dotOneDexV3-periphery](https://github.com/dotOneSmartChain/dotOneDexV3-periphery)

The TOMAN integration uses minimal interfaces based on those repositories and does not copy their entire codebase into the TOMAN repository.

### Public deployment-broadcast candidates on chain 505

| Contract | Candidate address | Public broadcast transaction |
| --- | --- | --- |
| DotOneSwap V3 Factory | `0x97dbc1528eba37d8c35ae54bd21f2c9fe08d6e5e` | `0x255aca64be99254f87c61d62f73a21bf0cdc9519b667d9b414c057912fa10140` |
| NonfungiblePositionManager | `0x3668cf0db95bc8ffa866bda1cac49b30a1d63071` | `0xd43e1f90a393cb32f04fb7accbb7371d2979da1447fb3dd79b8e341152a26fc5` |
| SwapRouter | `0x4f61f2bc2c265fd7d62066c5361499f8a036abc7` | `0xc7607c8a41cee2f5f6b7a9a844ab804c3f3b2e8b497b9ff30505bc38a1f614e6` |
| Quoter (reference only; not required by the registry) | `0xa76ad6f128ee05149f7d3f06439e13f79aaaaa55` | `0x59d4ba7b3add599a5cb24f20891fc650cd0e1ba13f1a5ee2528a7b2fece34539` |

The Factory broadcast is recorded in [the official V3 Core deployment manifest](https://github.com/dotOneSmartChain/dotOneDexV3-core/blob/main/broadcast/DotOneSwapFactoryV3.s.sol/505/run-latest.json). The PositionManager, SwapRouter and Quoter broadcast records are in [the official V3 Periphery deployment manifest](https://github.com/dotOneSmartChain/dotOneDexV3-periphery/blob/main/broadcast/DeployPeriphery.s.sol/505/run-latest.json).

The public source shows the standard V3 fee tiers and tick spacing:
- 500 → 10 ticks;
- 3,000 → 60 ticks;
- 10,000 → 200 ticks.

These are public deployment records and source-code references, **not an independent live RPC/explorer verification performed by this document**. Before any deployment, the MetaMask preflight must read runtime code at all three configured addresses, check that PositionManager and SwapRouter both return the configured Factory address, and confirm the three expected fee tiers on the connected chain 505 RPC. The constructor of `TomanMarketRegistry` repeats the code and factory-link checks on-chain.

DotOne Smart Chain's expected network ID is 505. Use the official chain/RPC configuration and explorer shown in the deployment application; never substitute BSC or another chain's V3 addresses.

## 2. Implemented contracts

### `TomanMarketRegistry`

- Immutable links to TOMAN, V3 Factory, NonfungiblePositionManager, SwapRouter and the single W-DOTO address returned by the matching periphery `WETH9()` getters.
- Constructor requires chain ID 505, non-zero addresses, runtime code at each external contract, and matching Factory references from both periphery contracts.
- Reads and caches the fee tiers/tick spacing available in the live Factory, but leaves every TOMAN fee tier disabled by default. A fee tier must be explicitly enabled by the dual-chamber Timelock before the MarketRegistry will accept it.
- Supports three quote-asset classes: USDT, DAI and W-DOTO.
- Quote-asset configuration requires an administrator-supplied expected runtime code hash matching the token's current `codehash`; it reads and stores the token's on-chain `decimals()`.
- Quote assets are disabled by default after configuration. Enabling one also requires a governance-set price reference.
- An address cannot be simultaneously configured as two different quote-asset kinds.
- Supported markets are only TOMAN paired with an enabled, configured quote asset and a Factory fee tier that has been separately enabled by governance.

The current contract configuration deliberately does not pre-fill or enable USDT, DAI or W-DOTO token addresses. A market token is not accepted from a symbol or a bridge route description alone; its exact DotOne address, deployed code, code hash, decimals, canonical bridge mapping and custody/transfer behavior must be independently reviewed.

### `TomanGovernedLiquidityVault`

- Immutable reference to the TOMAN Timelock, MarketRegistry and official position manager.
- Accepts ERC-721 callbacks only from the configured position manager.
- The only caller allowed to create, increase, decrease, collect or close a position is the governance Timelock. In the deployed TOMAN design, actions must be approved by both governance chambers and wait the existing minimum 72-hour delay.
- New pool initialization is bound to the reference `sqrtPriceX96` set in MarketRegistry; after pool initialization, the live pool's `slot0` price is checked against the approved price range before position minting.
- The price deviation check squares the Q96 square-root ratio so the configured BPS limit is a **price** deviation, not a linear square-root deviation.
- Tick bounds must be ordered and aligned with the Factory's reported tick spacing.
- ERC-20 approvals are set to the exact requested amounts for the NPM call and reset to zero after it.
- Position NFTs are minted to this vault, not an operator wallet.
- Fee and principal collection is sent only to the Timelock.
- A position can be closed through Timelock: reduce all remaining liquidity, collect all owed tokens to Timelock, then burn the empty position NFT.
- There is no public NFT transfer, arbitrary call, generic token sweep, arbitrary recipient or operator withdrawal function.

The quote tokens must first be transferred to the vault by a Timelock-approved token transfer. The vault does not mint TOMAN or count pool inventory as reserve backing.

## 3. Price, token order and initial pool safety

V3 stores pool price as Q96 square-root price and orders assets by address (`token0 < token1`). The price input is the raw ratio `token1/token0` in the token contract units after decimal normalization, not necessarily a human-readable TOMAN-per-USDT number.

Before initializing a pool:
1. Determine the actual token0/token1 order from the verified token addresses.
2. Read the live token decimals from both contracts.
3. Obtain a fresh IRR/USDT or IRR/DAI reference from the approved price-oracle pipeline. For W-DOTO, compose the approved DOTO/USDT and IRR/USDT observations; do not use an unverified wrapper or single source.
4. Convert the human-unit reference into raw token1/token0 units and compute the Q96 square-root value off-chain with independently reviewed arithmetic.
5. Present the price, token ordering, raw amounts, fee tier, tick range and minimum amounts for explicit two-chamber governance approval.
6. Set the value in MarketRegistry through the Timelock. MarketRegistry caps the permitted deviation at 10% (1,000 BPS); a tighter value should be used when justified by the observed market and risk analysis.
7. Initialize the pool and mint the position only through the vault.

The canonical liability denomination remains **1 TOMAN = 10 IRR**. An LP price is a market quote and does not create an unconditional peg guarantee. Pool price can diverge from redemption value and arbitrage can occur.

No TOMAN/USDT starting ratio, liquidity quantity, fee tier, slippage limit or liquidity budget is pre-approved in this repository. Do not select arbitrary amounts or fund a pool just to make a deployment appear complete.

## 4. Market rollout and token mapping gates

### TOMAN/USDT — first target

Before enabling USDT:
- verify the official DotOne-side USDT token address using the official bridge mapping and explorer;
- verify code, `name`, `symbol`, `decimals`, runtime code hash and bridge/canonical-token relationship;
- test normal transfer and approval behavior;
- obtain a fresh IRR/USDT reference and derive the correct raw pool price;
- approve the token mapping, price reference, fee tier, range and separate market-liquidity budget through governance.

### TOMAN/DAI — second target

DAI is not enabled just because DotOne or a bridge lists DAI as a supported asset. Its exact destination token mapping, canonical/bridged semantics, decimals, code, bridge route, transfer behavior and liquidity depth must be verified independently. It requires a separate market-making budget and price configuration.

### TOMAN/W-DOTO — later ecosystem pair

DOTO is the native gas asset, while V3 pools require ERC-20 tokens. The V3-side W-DOTO token is discovered directly from the official V3 `NonfungiblePositionManager.WETH9()` and `SwapRouter.WETH9()` getters. The TOMAN Registry requires both getters to return the same non-zero deployed ERC-20 address, stores it as `wrappedNativeToken`, and accepts only that exact address for the `WDOTO` quote-asset kind. The MetaMask preflight verifies runtime bytecode at the wrapper and records the address in the deployment manifest. A wrapped-DOTO address shown by DotOne Bridge on the BNB Smart Chain is a token on the destination chain; it must not be copied as a DotOne-side market token.

## 5. Separate accounting ledgers

| Ledger | Contains | Can increase TOMAN issuance capacity? |
| --- | --- | --- |
| Reserve backing | Separately held IRR, USDT, DAI and DOTO accepted by the reserve policy, verified by authorized custody/attestation procedures and valued with haircuts | Yes, only unused eligible backing |
| Market liquidity | TOMAN plus USDT, DAI or W-DOTO held in a V3 pool/LP position | **No** |
| Per-trade escrow | Assets locked for one Smart Commerce transaction (Stage 7) | **No** |

LP positions, trading fees, pool balances and their market mark-to-market value are not reserve backing. Removing or collecting liquidity does not authorize token minting. Stage 7 public escrow remains a separate later implementation stage.

## 6. Deployment integration

The current development deployment flow adds two TOMAN contracts:
- `TomanMarketRegistry`, whose DEFAULT_ADMIN_ROLE is assigned to the existing Timelock at construction;
- `TomanGovernedLiquidityVault`, whose immutable governance authority is the existing Timelock.

The deployment preflight accepts the three candidate DotOne V3 addresses, requires live runtime code, verifies the periphery factory links, and confirms the 500/3000/10000 fee tiers before deploying TOMAN contracts. Deployment then verifies the TOMAN token, Timelock, Registry, Vault and external contract links. The tool records the addresses and transaction hashes in the public deployment manifest.

The deployment app's v4 local-storage schema deliberately blocks if a previous v2/v3 deployment record exists. Do not clear the old record to bypass the migration guard or deploy a second system accidentally.

## 7. Remaining Stage 6 gates

| Item | Status |
| --- | --- |
| Minimal V3 Factory/Pool/PositionManager/Router interfaces | Implemented from official DotOne V3 repositories |
| Registry with chain/code/factory/fee/token-codehash checks | Implemented; fee tiers are discovered but disabled until governance enables one; Foundry validation pending |
| Timelock-only LP-NFT custody contract | Implemented; Foundry validation pending |
| MetaMask/Foundry deployment integration | Implemented; CI validation pending |
| Official V3 deployment addresses | Candidate addresses recorded in official broadcast manifests; live runtime/source verification is repeated by the deployment preflight, including the matching WETH9() wrapper getters |
| Exact DotOne USDT token address and code hash | Not verified/configured |
| Exact DotOne DAI token address and code hash | Not verified/configured |
| Exact V3 W-DOTO token address and code hash | Not verified/configured |
| TOMAN/USDT pool initialization | Not created |
| TOMAN/DAI and TOMAN/W-DOTO pools | Not created |
| Reserve-backed TOMAN and separate quote-asset liquidity budget | Not funded |
| LP position NFT custody | Vault implemented; no LP NFT minted or funded |
| Independent audit, legal review and operational controls | Not complete |

No mainnet transaction, market creation or liquidity funding was performed by this Stage 6 code change. This document and CI results do not replace independent security audit, governance approval, verified token mappings or legal/operational launch authorization.
