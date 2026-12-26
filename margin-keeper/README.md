# TOMAN Margin Keeper

A small Node.js service that scans Stage 10 isolated positions and reports positions whose on-chain health is below maintenance margin. It can optionally submit the protocol's permissionless liquidation transaction, but it is **monitor-only by default**.

## Install and configure

```sh
cd margin-keeper
npm install
cp .env.example .env
```

Set `DOTONE_RPC_URL`, `DOTONE_CHAIN_ID` and the verified `TOMAN_MARGIN_ENGINE_ADDRESS`. Optional comma-separated `DOTONE_FALLBACK_RPC_URLS` are independently checked for matching chain ID and matching engine runtime bytecode before being added to viem's RPC fallback transport. A failed secondary endpoint is excluded and logged; the primary endpoint must pass startup checks. RPC failover is availability protection, not an independent consensus quorum. The process does not need a private key for read-only monitoring.

## Monitoring-only (default)

```sh
npm run once
npm start
```

- Scans active position IDs between `POSITION_SCAN_START_ID` and `POSITION_SCAN_END_ID`; if no end is supplied it scans through `nextPositionId - 1`.
- Refuses a scan range above `MAX_POSITION_SCAN` instead of silently skipping older positions. Run multiple shards with non-overlapping start/end ranges for larger deployments. When shards share an execution EOA, set the same `KEEPER_WALLET_LOCK_DIR` to a shared local volume so the account-scoped lock serializes their nonce allocation; alternatively use a distinct execution EOA per shard. Separate local directories do not coordinate across hosts or containers without a shared filesystem.
- Reads each active position and calls `getPositionHealth`. It never infers liquidation from an off-chain price or local approximation.
- Emits structured JSON logs and optionally sends an HTTPS webhook event to `ALERT_WEBHOOK_URL`. Successful delivery cooldowns and exponential retry backoff for failed webhook calls are persisted in the keeper journal, so restarts do not reset alert retry pressure. The journal is versioned and bound to the configured Chain ID and engine address; mismatched state fails startup. Legacy files without identity metadata can migrate only when no liquidation transaction is pending.
- If a market circuit breaker has no valid emergency settlement price, health reads revert; the keeper records the unavailable status and deliberately does not attempt liquidation.

## Explicit transaction mode

To submit liquidations, set both:
- `EXECUTE_LIQUIDATIONS=true`
- `LIQUIDATION_PRIVATE_KEY` to a dedicated funded liquidation EOA loaded through the process environment or secret manager.

The process checks on-chain health before every liquidation; the contract repeats the maintenance-margin check atomically. The keeper prepares and signs each transaction locally, computes its deterministic transaction hash, and persists that hash in the journal before broadcasting the signed transaction. A crash or ambiguous RPC response therefore cannot cause the keeper to construct a second transaction for the same position/market; an unresolved hash remains pending for operator reconciliation. A liquidation is counted as confirmed only when its finalized receipt contains exactly one matching `PositionLiquidated` event emitted by the configured engine for the expected position and trader. A successful receipt without that event remains pending for manual reconciliation. `MIN_TRANSACTION_CONFIRMATIONS` controls the destination receipt depth for both market refresh and liquidation; a receipt that is not yet canonical/final at that depth remains journaled and suppresses duplicate submissions. If the receipt is not yet available (including after a process restart), the keeper suppresses another transaction for that position until the previous hash can be reconciled. A confirmed revert starts the `LIQUIDATION_RETRY_COOLDOWN_MS` before another attempt. If an RPC never returns a receipt, operator reconciliation is required; do not delete the pending journal entry until the transaction hash/nonce has been checked on-chain. Use a dedicated key with only the gas funds required for keeper operations. Do not store the private key in Git or a committed `.env`. Keep the flag false for monitoring-only.

Market reference refresh is a separate transaction capability. Set `REFRESH_MARKET_PRICES=true`, `MARKET_REFRESH_PRIVATE_KEY` and `TOMAN_MARGIN_MARKET_IDS` to submit `refreshMarketPrice` for explicitly named markets before each scan. This key is independent from `LIQUIDATION_PRIVATE_KEY`; enabling market refresh does not enable liquidation, and enabling liquidation does not enable market refresh. This can trip a market circuit breaker when the observed price deviates too far from the prior reference. Do not enable this casually or run it on a production system until oracle and emergency settlement operations have been reviewed.

## Important boundaries

- The keeper acquires an exclusive `<KEEPER_STATE_PATH>.lock` file before its first scan and refuses to start when another process owns the same journal. It also acquires a second lock per execution wallet and chain; the default wallet-lock directory is the journal directory, while `KEEPER_WALLET_LOCK_DIR` lets separate scan shards use one shared local lock directory. This prevents concurrent local shards that share an EOA from racing nonce allocation, provided they actually share the same lock filesystem. It is not a distributed lease across hosts or independent container volumes. Locks are released on graceful shutdown; after an unclean termination, verify the recorded PID/process and remove stale locks manually. Do not remove a lock while its owner may still be running.
- Multiple RPC endpoints with matching chain ID and engine bytecode can improve read availability, but they do not form a consensus quorum or replace independent monitoring.
- This keeper is a simple polling process, not a high-availability service. Run redundant instances with separate RPC providers, alerting and monitoring before production.
- No liquidation transaction is submitted unless `EXECUTE_LIQUIDATIONS=true` and `LIQUIDATION_PRIVATE_KEY` is provided. Market refresh transactions require the independent `REFRESH_MARKET_PRICES=true` and `MARKET_REFRESH_PRIVATE_KEY` settings.
- It does not configure or change any market, oracle pair, leverage, margin, insurance, breaker, settlement price or governance role.
- A liquidation attempt may revert if the position becomes healthy before mining, the market price is unavailable, the market is paused in a future implementation, the account lacks gas, or RPC/chain conditions change.
- Market refresh is opt-in. A circuit breaker stops new risk and requires a short-lived Timelock-set emergency settlement price for controlled close/liquidation until governance reviews and resets the market.
- No keeper execution tests, load tests, failover tests or production incident exercises are included in this development pass; they are deferred to final validation.


## Docker deployment

The repository includes a non-root, read-only Docker image and Compose file:

```sh
cd margin-keeper
cp .env.example .env
# Configure the read-only RPC, chain ID and verified engine address.
docker compose up -d --build
docker compose logs -f
```

Compose mounts a persistent named volume at `/app/.state` for the pending-transaction journal. The default deployment is monitoring-only. Do not set `EXECUTE_LIQUIDATIONS=true` unless a dedicated keeper key has been provisioned through a secret manager and the operator intentionally accepts transaction risk. Keep market reference refresh disabled unless there is an approved oracle operations process. The included Compose file is single-instance, not HA.
