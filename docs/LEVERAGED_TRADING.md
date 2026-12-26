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
- Emergency pause blocks new exposure but does not block position close or liquidation. When a market circuit breaker is active, 3-of-5 Emergency Council signatures may set a visible emergency settlement price for at most 24 hours; this permits controlled close/liquidation but never new positions. The council action itself has a separate short signature deadline.

This is a risk-limited synthetic leveraged market foundation, **not an order-book exchange or a production perpetual DEX**. No market is enabled by deployment defaults, no price pair is created or activated by this contract, and no insurance capital is presumed to exist.

## Accounting and risk model

- Notional, collateral, profit reserves, open interest, funding and settlement amounts are all TOMAN base units (18 decimals).
- The price oracle pair must represent TOMAN paid for one whole base unit. The engine does not accept USDT, DAI, DOTO or any external asset as collateral or settlement currency.
- The opening fee is removed from posted collateral and credited to the insurance pool.
- Each position reserves `notional × maxProfitBps / 10,000` from unreserved insurance liquidity. If that reserve is unavailable, the position cannot open.
- Positive PnL is capped at that reserved profit amount. Negative PnL consumes only the isolated position collateral; any excess loss is not recorded as debt against the trader.
- Funding is a configured per-hour financing charge, accrued through a cumulative market index and debited from each position's isolated collateral when settled. Paid funding accrues to insurance. The engine now exposes read-only `getCurrentFundingIndex` and `getPositionFunding` previews, including gross due, payable amount capped by collateral and remaining isolated collateral. These views do not settle funding or change storage. They are additive selectors; an existing deployed engine does not gain them automatically and must be replaced with a deployment of the updated source before the UI/SDK preview can be used. This is not a symmetric long-pays-short / short-pays-long funding exchange in this version.
- On close, remaining collateral plus capped profit (less close fee) is returned to the trader. Losses, funding and fees are credited to insurance. The engine has no insurance withdrawal function.
- Liquidation compares equity after accrued funding and oracle PnL with the market maintenance margin. A liquidator receives a bounded portion of the remaining isolated equity; the remaining equity is returned to the trader.
- Market price references are advanced by an explicit public `refreshMarketPrice` call. A move above the configured deviation threshold trips the market breaker and blocks new positions. Close, health and liquidation use only a current 3-of-5 Council emergency settlement price while the override is valid; otherwise settlement is fail-closed. Governance reviews the upstream feed, resets the breaker and seeds a fresh oracle reference before the market reopens. `configureMarket` also prevents changing a market's oracle pair while open interest is non-zero. When governance changes the pair at zero open interest, the engine clears the previous pair's `lastMarkPriceWad` and any old emergency settlement price, emits `MarketPriceReferenceInvalidated`, and requires a fresh `refreshMarketPrice` on the new pair before positions can open or settle using a normal oracle price. If a circuit breaker was already active, the pair change does not clear it; governance must still review and explicitly reset the breaker.

## Operational gates

- Every market pair must be configured in `TomanPriceOracle` with independent source signer quorums, median aggregation, freshness limits and its own circuit-breaker policy. This engine does not create, attest or repair a price feed.
- `margin-keeper/` contains a polling monitor that scans active position IDs, reads on-chain health and emits JSON/webhook alerts with persisted success cooldowns and exponential failure backoff. It is read-only by default; optional liquidation execution requires both `EXECUTE_LIQUIDATIONS=true` and a dedicated environment-supplied EOA key. Submitted liquidation hashes are journaled atomically and reconciled after restart; transactions are only considered confirmed after the configured confirmation depth and a canonical block-hash recheck; the versioned journal is bound to the configured Chain ID and engine address, unknown receipts suppress duplicate submissions, and confirmed reverts start a configurable retry cooldown. Market reference refresh is a separate opt-in. The keeper recognizes the contract's `MarketPriceRefreshed` and `MarketCircuitBreakerTriggered` events separately, so a non-reverting breaker result is not reported as an accepted reference update. It also checks `getMarket.circuitBroken` before a new refresh and stops submitting refresh transactions until the market is reset. Confirmed refresh failures and unexpected receipts also trigger a persistent retry cooldown.
- Insurance capital must be funded before users open positions. The contract does not promise returns, guarantee that a market is solvent under arbitrary oracle compromise, or insure against validator/source collusion.
- No automated market maker, order book, matching engine, LP-share product, funding payer/receiver settlement, fee withdrawal, liquidation auction or cross-margin feature is implemented.
- The full-system Foundry deployment script and MetaMask deployment UI deploy and record the engine, bind the Emergency Council for 3-of-5 pause and emergency settlement-price authority, and verify Timelock administration. A MetaMask trading workspace is available in `margin-ui/`, typed viem client in `margin-sdk/`, and monitor/liquidator process in `margin-keeper/`. Independent market-data adapters and high-availability keeper deployment remain outstanding. The keeper can use chain- and bytecode-checked read-RPC fallback endpoints, but this is not a consensus quorum.
- The market is synthetic: no base asset is purchased, borrowed, custodied or delivered. The price feed defines the reference exposure; PnL is paid only in TOMAN. `TomanMarginEngine` is not a proxy in this deployment design. A previously deployed engine does not inherit this pair-reference invalidation fix; any engine deployment that predates this source revision must be replaced through a separately approved deployment/migration plan before this behavior is relied upon.
- Foundry unit/fuzz/invariant tests, fork tests, liquidation simulations, solvency stress tests and independent audit are deferred to final validation. Do not configure production markets or accept user funds before those reviews.

## Deployment prerequisites

1. Deploy `TomanMarginEngine` with TOMAN, the deployed `TomanPriceOracle`, the dual-chamber Timelock as governance admin and the Emergency Council as pauser/emergency-settlement authority. Verify `PAUSER_ROLE` and `EMERGENCY_SETTLEMENT_ROLE` are held by the Council and `UNPAUSER_ROLE` by Timelock.
2. Transfer/confirm roles and verify that no deployer retains a privileged role.
3. Fund the insurance pool with TOMAN; verify `insuranceBalance`, `reservedInsurance` and the token balance reconciliation.
4. Configure each market with an independently attested TOMAN-denominated pair, conservative leverage/margin/funding/profit caps and an open-interest cap.
5. Seed the market's reference price and monitor deviation/freshness before enabling new positions.
6. Keep the market disabled until the monitor is deployed with independent RPCs/alerts, the liquidation execution key is secured, and the complete operational runbook has been reviewed.


## Keeper service deployment

`margin-keeper/` provides a polling monitor with structured logs and optional HTTPS alert delivery. Docker Compose mounts a persistent named volume for its atomic pending-liquidation journal. The service defaults to read-only monitoring; transaction execution is disabled unless both `EXECUTE_LIQUIDATIONS=true` and an environment-supplied dedicated keeper key are configured. Keep market reference refresh disabled unless there is an approved oracle operations process.

The current keeper scans an explicit position-ID range and refuses an oversized scan instead of silently truncating it. Large installations should run non-overlapping shards with independent RPC providers and monitor scan lag. The included deployment is single-instance. The keeper signs each transaction locally, computes its deterministic transaction hash and persists that hash atomically before broadcasting the signed payload. This removes the prior crash window between broadcast and journal persistence: after restart, an ambiguous or missing receipt leaves the exact transaction hash pending rather than constructing a replacement. The keeper locks its journal and each configured execution EOA per chain. Shards that share an EOA must point KEEPER_WALLET_LOCK_DIR at the same shared local volume, or use distinct EOAs. This coordinates nonce allocation only where the filesystem lock is genuinely shared; it is not a distributed lease across hosts. A transaction journaled but never accepted by an RPC can remain pending and requires operator reconciliation. Production requires redundant RPCs, failover, alert delivery guarantees, operator reconciliation and a rehearsed incident runbook.
