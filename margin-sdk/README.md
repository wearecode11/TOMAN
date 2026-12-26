# TOMAN Margin SDK

Repository-local TypeScript/viem SDK for the Stage 10 isolated-margin engine. It does not custody keys and does not create or enable markets.

## Requirements

- Node.js 22.6+
- viem v2
- A PublicClient and WalletClient connected to the same chain as the deployed engine
- A configured market with a fresh TOMAN-denominated oracle pair, an initialized price reference, and sufficient free insurance

## Initialize

```ts
import { createPublicClient, createWalletClient, custom, http } from "viem";
import { TomanMarginSdk } from "./src/index.ts";

const chain = {
  id: 505,
  name: "DotOne Smart Chain",
  nativeCurrency: { name: "DOTO", symbol: "DOTO", decimals: 18 },
  rpcUrls: { default: { http: [process.env.DOTONE_RPC_URL!] } }
};

const publicClient = createPublicClient({
  chain,
  transport: http(process.env.DOTONE_RPC_URL!)
});
const walletClient = createWalletClient({
  chain,
  transport: custom(window.ethereum)
});

const margin = new TomanMarginSdk({
  publicClient,
  walletClient,
  chainId: 505,
  engine: process.env.TOMAN_MARGIN_ENGINE as `0x${string}`
});
```

## User operations

Before opening a position:
1. Read `readMarket(marketId)` and confirm the market is enabled and its circuit breaker is clear.
2. Read `readInsurance()`; free insurance must cover the engine's maximum-profit reserve for the requested notional.
3. Approve the TOMAN token for the exact gross collateral amount using the token's ERC-20 allowance interface.
4. Call `openPosition({ marketId, isLong, notionalWad, collateralWad, limitPriceWad })`. The user must wait for finality, then discover the created position ID from `PositionOpened`.
5. Track `readPosition(positionId)` and `readPositionHealth(positionId)`; the health function includes funding accrued to the current block timestamp. `readPositionFunding(positionId)` exposes the current funding index, gross accrued charge, charge payable from isolated collateral and remaining collateral without sending a transaction. `readCurrentFundingIndex(marketId)` exposes the current projected market index.

Closing uses `closePosition(positionId, minPayoutWad)`; liquidations are permissionless through `liquidatePosition(positionId)`. `fundInsurance(amountWad)` is a public contribution operation and has no withdrawal counterpart. `refreshMarketPrice(marketId)` advances the market reference or trips its breaker.

The SDK includes `getTraderPositionIds()`, which queries historical `PositionOpened` events. Use an indexed log service for a large production history; the SDK intentionally does not store user data or run a background indexer.

## Security and scope

- Amounts and prices are bigint TOMAN base units / 18-decimal WAD values. Convert display strings carefully and never use JavaScript floating-point arithmetic for transaction amounts.
- `limitPriceWad` is a hard price bound: a long rejects an oracle price above the limit, and a short rejects a price below it.
- This is a synthetic quote market. It does not purchase, custody, lend or deliver the referenced base asset.
- PnL is capped by the position's pre-reserved insurance amount; isolated losses cannot debit another wallet balance.
- The initial funding rate is a time-based financing fee paid to insurance, not symmetric long/short funding settlement. Funding preview methods are read-only and use the exact same cumulative index and collateral cap as the contract settlement path.
- The SDK does not configure markets, oracle sources, insurance policy, governance roles, or emergency controls.
- No live keeper/monitor is included. Production operators must monitor oracle freshness, market breakers, margin health, funding, open interest, insurance solvency and liquidation liveness.
- This package has not been type-checked or tested in this development pass; that validation is intentionally deferred until the final testing stage.

Funding preview methods are additive view selectors. Existing deployed engine instances do not gain them automatically; deploy the updated contract and point the SDK at the new engine address before calling these methods.
