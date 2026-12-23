# TOMAN price-oracle architecture

**Status:** On-chain aggregation core implemented; no production provider adapter or live price feed is connected.

## 1. Scope and price conventions

The price-oracle subsystem is separate from the claims/identity oracle (OracleRegistry + AttestationVerifier). The claims oracle verifies signed facts about a subject; it does not provide market prices.

The first required reference is:

- Pair ID: **IRR_PER_USDT**
- Orientation: **IRR per one whole USDT**
- Unit: 18-decimal fixed-point (1 USDT = P × 10^18 IRR base units)
- Indicative price: **USDT per TOMAN = 10 / IRR-per-USDT**

Additional pair IDs are defined for IRR_PER_DAI and IRR_PER_DOTO. Their values must be independently sourced and normalized before they can support reserve valuation.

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

## 3. Initial BitBank/Bit3 provider

Bit3 is the user's selected initial market-data source. The public Bit3 trading interface and DOTO/USDT market are discoverable, but this implementation review did **not** locate an official, machine-readable API specification that confirms a public ticker endpoint, response schema, units, timestamp semantics, rate limits, or service-level guarantees.

Therefore:
- No Bit3 API URL or JSON schema has been guessed or hard-coded.
- No HTML scraping, undocumented private endpoint, login session, or API credential is used as an oracle.
- The Bit3 provider adapter remains **not implemented / not connected** until the official API specification or a provider-confirmed endpoint and sample payload are supplied and verified.
- A browser market page is not itself a safe oracle input; its display format, caching, and update frequency may be unknown.

The adapter, when verified, must normalize the provider response to IRR per USDT, preserve the provider's source timestamp, reject malformed/zero/negative prices, enforce request timeout and rate limits, and sign a report only after schema and freshness validation.

## 4. Source diversity and launch configuration

The contract supports multiple independent sources. A single-source configuration is technically possible for an explicitly limited initial spot pilot, but it does not provide independent corroboration and must be treated as degraded trust.

For production:
- Use at least two genuinely independent market-data sources for spot valuation where available.
- For leveraged trading and liquidations, require multiple independent sources; never use one exchange feed as the sole trigger.
- A quorum of several signers for one exchange is signer redundancy, **not** multiple independent price sources.
- Each signer is permanently bound to one source for a given pair; signer rotation uses a new key. This prevents a single key from being presented as independent corroboration across sources.
- Source IDs, signer quorums, pair configuration, and admin roles must be governed and timelocked.
- A stale, missing, divergent, or circuit-broken price must halt issuance and new risk-increasing actions.

The contract's minSources value is configuration, not a hard-coded promise. The deployment configuration must state the source count and signer quorum for every pair.

## 5. Circuit-breaker behavior

A proposed median whose deviation from the last accepted price exceeds maxDeviationBps:
1. consumes the signed report IDs and source nonces;
2. records the source observations for audit;
3. activates the pair's circuit breaker;
4. does not replace the last accepted price;
5. causes getPrice to revert until the configured price administrator resets the breaker.

The reset operation clears the accepted price baseline. A fresh, valid source batch is required to establish the next price. In production, the price administrator should be the governance timelock, not an operator-controlled hot wallet.

## 6. Implementation boundary

Implemented in this stage:
- Signed, source-aware on-chain aggregation and pair configuration.
- Provider-neutral TypeScript price gateway for source collection, freshness validation, EIP-712 digest generation/signing, and batch construction; durable nonce storage and production signers remain injected interfaces.
- Freshness, replay, signer/source separation, median, deviation, and circuit-breaker logic.
- Foundry unit tests.

Not implemented:
- Bit3's official provider adapter or any live exchange connection.
- A production off-chain signer service, KMS/HSM, monitoring, alerting, or key rotation runbook.
- An independent secondary market-data provider.
- Automatic wiring from this oracle into multi-asset reserve accounting or issuance.
- A derivatives-grade multi-source index and mark-price service.

No price from this contract should be represented as a live market quote until a real adapter is connected, tested against the official provider, and its signer configuration is independently reviewed.
