# Stage 10 — TOMAN-only Leveraged Markets

## Implementation status

The first on-chain isolated-margin foundation is implemented in `src/markets/TomanMarginEngine.sol`.

It uses:
- Canonical TOMAN as the **only collateral and settlement asset**.
- A market-specific pair ID read from the existing source-aware `TomanPriceOracle`; each configured pair must quote TOMAN per one whole base unit in 18-decimal fixed point.
- Isolated user positions, with no cross-account collateral netting.
- Maximum 5x leverage, explicit maintenance margin, bounded trading/funding parameters, market open-interest caps and oracle reference-price deviation breakers.
- An insurance pool that must reserve each open position's maximum capped profit before that position can be opened.
- Time-accrued financing fees paid to the insurance pool. This first version intentionally does not transfer funding credits between long and short holders.
- Permissionless liquidation, capped to the isolated collateral; positions never create a debt claim against a trader's other TOMAN.
- Emergency pause blocks new exposure but does not block position close or liquidation.

This is a risk-limited synthetic leveraged market foundation, **not an order-book exchange or a production perpetual DEX**. No market is enabled by deployment defaults, no price pair is created or activated by this contract, and no insurance capital is presumed to exist.

## Accounting and risk model

- Notional, collateral, profit reserves, open interest, funding and settlement amounts are all TOMAN base units (18 decimals).
- The price oracle pair must represent TOMAN paid for one whole base unit. The engine does not accept USDT, DAI, DOTO or any external asset as collateral or settlement currency.
- The opening fee is removed from posted collateral and credited to the insurance pool.
- Each position reserves `notional × maxProfitBps / 10,000` from unreserved insurance liquidity. If that reserve is unavailable, the position cannot open.
- Positive PnL is capped at that reserved profit amount. Negative PnL consumes only the isolated position collateral; any excess loss is not recorded as debt against the trader.
- Funding is a configured per-hour financing charge, accrued through a cumulative market index and debited from each position's isolated collateral when settled. Paid funding accrues to insurance. This is not a symmetric long-pays-short / short-pays-long funding exchange in this version.
- On close, remaining collateral plus capped profit (less close fee) is returned to the trader. Losses, funding and fees are credited to insurance. The engine has no insurance withdrawal function.
- Liquidation compares equity after accrued funding and oracle PnL with the market maintenance margin. A liquidator receives a bounded portion of the remaining isolated equity; the remaining equity is returned to the trader.
- Market price references are advanced by an explicit public `refreshMarketPrice` call. A move above the configured deviation threshold trips the market breaker. Governance must review the upstream oracle and reset the breaker; a new reference must then be seeded before positions can open, close or liquidate.

## Operational gates

- Every market pair must be configured in `TomanPriceOracle` with independent source signer quorums, median aggregation, freshness limits and its own circuit-breaker policy. This engine does not create, attest or repair a price feed.
- A keeper/monitor service must refresh price references, track margin health, identify liquidatable positions, and submit liquidation transactions. The repository does not yet include that service.
- Insurance capital must be funded before users open positions. The contract does not promise returns, guarantee that a market is solvent under arbitrary oracle compromise, or insure against validator/source collusion.
- No automated market maker, order book, matching engine, LP-share product, funding payer/receiver settlement, fee withdrawal, liquidation auction or cross-margin feature is implemented.
- The full-system Foundry deployment script and MetaMask deployment UI now deploy and record the engine, bind the Emergency Council for 3-of-5 emergency pause, and verify Timelock administration. The user trading UI, SDK, market-data adapters and position monitoring/keeper service are still outstanding.
- The market is synthetic: no base asset is purchased, borrowed, custodied or delivered. The price feed defines the reference exposure; PnL is paid only in TOMAN.
- Foundry unit/fuzz/invariant tests, fork tests, liquidation simulations, solvency stress tests and independent audit are deferred to final validation. Do not configure production markets or accept user funds before those reviews.

## Deployment prerequisites

1. Deploy `TomanMarginEngine` with TOMAN, the deployed `TomanPriceOracle`, the dual-chamber Timelock as governance admin and the Emergency Council as pauser. The deployment flow also binds the council to this engine exactly once.
2. Transfer/confirm roles and verify that no deployer retains a privileged role.
3. Fund the insurance pool with TOMAN; verify `insuranceBalance`, `reservedInsurance` and the token balance reconciliation.
4. Configure each market with an independently attested TOMAN-denominated pair, conservative leverage/margin/funding/profit caps and an open-interest cap.
5. Seed the market's reference price and monitor deviation/freshness before enabling new positions.
6. Keep the market disabled until the keeper/monitor and liquidation execution path are live and reviewed.
