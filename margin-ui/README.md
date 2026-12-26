# TOMAN Margin UI

A local MetaMask frontend for the Stage 10 `TomanMarginEngine`. It reads market and insurance state, approves exact TOMAN collateral, opens isolated positions, checks position health, closes owned positions, invokes permissionless liquidation and contributes to the insurance pool.

## Run locally

```sh
cd margin-ui
npm install
cp .env.example .env
# Set the verified TomanMarginEngine and canonical TomanToken addresses in .env.
npm run dev
```

Open the local Vite URL with MetaMask connected to DotOne Smart Chain (chain ID 505). The UI checks that the token address equals the immutable `toman()` address returned by the engine before enabling interactions.

## Before opening any position

- Governance must configure the market and its approved `TomanPriceOracle` pair.
- The oracle must be fresh and a reference price must be initialized.
- The market must be enabled and not circuit-broken.
- The insurance pool must have unreserved liquidity for the position's maximum-profit cap.
- The user must have enough TOMAN for the complete gross isolated collateral plus transaction fees.
- The trader must understand that a long's price limit is a maximum and a short's price limit is a minimum.

The interface does not configure governance, oracle sources, market risk parameters, bridge routes, a keeper or an external data provider. Market refresh is permissionless and can trip the configured breaker after a large deviation; it is exposed as an operational control, not a routine trading action.

## Security scope

The wallet signs locally; this app never requests a private key or seed phrase. Contract amounts are parsed as 18-decimal bigint values. The user interface is not an audit, a market-making service, price oracle, liquidation keeper, or a guarantee of transaction execution. It is not production-ready until the contracts and full lifecycle have passed independent review and final integration tests.
