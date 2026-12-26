# TOMAN price-oracle architecture

**Status:** On-chain aggregation core and temporary HTTP provider adapters are implemented and covered by tests. No production signer service or live feed is connected.

## 1. Scope and price conventions

The price-oracle subsystem is separate from the claims/identity oracle (OracleRegistry + AttestationVerifier). The claims oracle verifies signed facts about a subject; it does not provide market prices.

The first required reference is:

- Pair ID: **IRR_PER_USDT**
- Orientation: **IRR per one whole USDT**
- Unit: 18-decimal fixed-point (1 USDT = P × 10^18 IRR base units)
- Indicative price: **USDT per TOMAN = 1,000 / IRR-per-USDT**
- Project denomination: **1 TOMAN = 1,000 IRR**.

Additional pair IDs must be separately defined and configured. In particular, DotOne's DOTO/USDT quote is **USDT per DOTO**, not IRR per USDT. It must use a distinct pair such as **USDT_PER_DOTO** and must never be submitted under IRR_PER_USDT.

## 2. On-chain components

The contract src/oracle/TomanPriceOracle.sol provides:

- EIP-712 typed price reports bound to chain ID and verifying contract.
- Source-specific signer authorization by reusing OracleRegistry with a claim type derived from the exact pair and source IDs.
- Distinct source IDs, sorted source submission, per-source nonce monotonicity, unique report IDs, and signer uniqueness across sources in one update.
- Per-pair minimum source count, maximum report age, future-clock skew tolerance, and maximum accepted price deviation.
- Median aggregation; even-sized batches use the arithmetic mean of the two middle observations.
- Fail-closed getPrice: disabled, missing, stale, or circuit-broken pairs are unavailable.
- A circuit breaker that preserves the last accepted price when a proposed median exceeds the configured deviation. Clearing the breaker resets the price baseline; the next valid batch must seed a new baseline.

Every price report contains:

| Field | Meaning |
| --- | --- |
| reportId | Unique, nonzero report identifier |
| pairId | Price pair and orientation |
| sourceId | Stable identifier for the upstream market-data provider |
| priceWad | Positive price in 18-decimal fixed-point units |
| observedAt | Upstream observation time (Unix seconds) |
| validUntil | Signed report expiry |
| nonce | Strictly increasing nonce for this pair/source |

The digest is signed by the source's configured signer quorum. The contract checks signatures against the exact report before accepting it.

## 3. Temporary public sources for IRR_PER_USDT

The public Bit3/BitBank interface and its DOTO market are discoverable, but this review did not locate an official, machine-readable Bit3 API specification that confirms a public ticker endpoint, response schema, units, timestamp semantics, rate limits, or service-level guarantees. No Bit3 endpoint is guessed or implemented.

Until Bit3 supplies a documented interface, the initial temporary IRR_PER_USDT pair can use two independent Iranian exchange market-data sources:

### 3.1 Nobitex

- Official public endpoint: `GET https://apiv2.nobitex.ir/v3/orderbook/USDTIRT`
- No API token is required for public market data.
- The response provides bids, asks, and `lastUpdate` as a Unix-millisecond timestamp.
- The adapter selects the highest bid and lowest ask and reports their midpoint, denominated in IRR per USDT.
- The published documentation specifies a limit of 300 requests per minute for the order-book endpoint.

### 3.2 Wallex

- Official public endpoint: `GET https://api.wallex.ir/v1/trades?symbol=USDTTMN`
- The response provides recent trades with a price and ISO-8601 trade timestamp.
- `USDTTMN` is quoted in common toman per USDT. The adapter multiplies the trade price by 10 to normalize it to this project's IRR-per-USDT unit.
- The adapter selects the newest timestamped trade and lets the gateway reject it if it is stale.

These are two different exchange operators and are more independent than two API routes from the same operator. They are still centralized exchange observations in one local market; they are not a global FX benchmark and do not by themselves establish redemption capacity or reserve solvency.

## 4. DotOne Swap source for DOTO/USDT

The supplied Blockspot page lists an `API Information` link. That link resolves directly to:

`GET https://swap.dotone.online/api/tokens/doto`

This endpoint returned a JSON object containing:

- `chainId: 505`, `symbol: DOTO`, and `tokenType: native`;
- `price`, which is USDT per DOTO;
- `lastUpdate`, an ISO-8601 timestamp;
- the DOTO/USDT pool address and 24-hour reported volume;
- the wrapped-DOTO token contract address.

The adapter is implemented as `DotOneSwapDotoUsdtAdapter`. It requires an expected pool address from an independently verified deployment manifest and can also check an expected wrapped-DOTO contract address. It fails closed if the chain, market, quote asset, pool address, or configured wrapped-token address does not match.

Important limits:

- The Blockspot link is a data endpoint, not a complete technical API specification.
- Blockspot states that exchange market volumes are self-reported. Its listing is not proof of on-chain liquidity or price integrity.
- The API-returned pool and wrapped-token addresses must be independently verified against DotOne's official deployment information and on-chain bytecode before use.
- This source reports USDT per DOTO. It cannot replace the IRR_PER_USDT feed and is not sufficient by itself to value DOTO reserves for issuance.

Use this source only for a separately configured USDT_PER_DOTO pair and only after the pool/token verification step. For reserve valuation, corroborate it with direct on-chain pool reads or another independent DOTO/USDT source.

## 5. Adapter and gateway behavior

Implemented in `oracle-gateway/src/market-data-adapters.ts`:

- `NobitexUsdtIrrAdapter`
- `WallexUsdtIrrAdapter`
- `DotOneSwapDotoUsdtAdapter`

The adapters use explicit provider URLs, bounded HTTP timeouts, JSON/schema checks, strict positive-price checks, provider observation timestamps, and short report TTLs. The provider adapter does not create its own signer or submit a report.

The provider-neutral `TomanPriceGateway` then enforces the configured pair freshness and future-clock limits, source count, source-specific signer quorum, nonce reservation, EIP-712 signing, median aggregation, and deviation alert. A source outage or stale observation is excluded; if the configured minimum source count is not met, batch generation fails closed.

A suitable temporary IRR_PER_USDT gateway configuration requires both Nobitex and Wallex as two different source IDs, separate signer sets, and `minSources: 2`. Do not set `minSources: 1` for reserve issuance or derivatives.

The DotOne Swap adapter belongs to a different pair and must be instantiated in a separate pair-scoped gateway. Do not mix its USDT-per-DOTO value into the IRR-per-USDT median.

## 6. Source diversity and launch configuration

For production:

- Use multiple genuinely independent market-data sources for spot valuation.
- For leveraged trading and liquidations, require multiple independent, sufficiently liquid sources; never use one exchange feed as the sole trigger.
- A quorum of several signers for one exchange is signer redundancy, **not** multiple independent price sources.
- Each signer is permanently bound to one source for a given pair; signer rotation uses a new key.
- Source IDs, signer quorums, pair configuration, and admin roles must be governed and timelocked.
- A stale, missing, divergent, or circuit-broken price must halt issuance and new risk-increasing actions.

The contract's minSources value is configuration, not a hard-coded promise. The deployment configuration must state the source count and signer quorum for every pair.

## 7. Circuit-breaker behavior

A proposed median whose deviation from the last accepted price exceeds maxDeviationBps:

1. consumes the signed report IDs and source nonces;
2. records the source observations for audit;
3. activates the pair's circuit breaker;
4. does not replace the last accepted price;
5. causes getPrice to revert until the configured price administrator resets the breaker.

The reset operation clears the accepted price baseline. A fresh, valid source batch is required to establish the next price. In production, the price administrator should be the governance timelock, not an operator-controlled hot wallet.

## 8. Implementation boundary

Implemented in this stage:

- Signed, source-aware on-chain aggregation and pair configuration.
- Provider-neutral TypeScript price gateway for source collection, freshness validation, EIP-712 report signing, and batch construction.
- Temporary public HTTP adapters for Nobitex USDT/IRR, Wallex USDT/TMN, and DotOne Swap DOTO/USDT.
- Unit tests for response parsing, unit conversion, timestamp handling, pair separation, provider errors, and pool-address allowlisting.

Not implemented:

- Bit3's official provider adapter; it remains pending a documented endpoint/schema and provider confirmation.
- Runtime source configuration, a production off-chain signer service, KMS/HSM, durable production nonce storage, monitoring, alerting, or key-rotation runbook.
- On-chain verification of the DotOne V3 DOTO/USDT pool and wrapped-DOTO deployment addresses.
- Live feed polling, production report signing/submission, and reserve/issuance runtime configuration. `ReserveRegistry` now reads the configured on-chain oracle for each enabled priced asset, but the upstream adapters are not running as a live feed.
- A derivatives-grade multi-source index and mark-price service.

The multi-asset `ReserveRegistry` reads `IRR_PER_USDT`, `IRR_PER_DAI`, and the composed `USDT_PER_DOTO` × `IRR_PER_USDT` pairs when calculating backing. No price from this subsystem should be represented as a live TOMAN feed until provider polling, source identity, signer configuration, monitoring, and on-chain submission have been deployed and independently reviewed.
