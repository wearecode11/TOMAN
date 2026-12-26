import type { Address } from "viem";
import type { Hex } from "./types.ts";
import type {
  PriceSourceAdapter,
  PriceSourceObservation,
} from "./price-gateway.ts";

type JsonRecord = Record<string, unknown>;
export type MarketDataFetch = typeof fetch;

export class MarketDataAdapterError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "MarketDataAdapterError";
    this.code = code;
  }
}

interface HttpAdapterOptions {
  readonly fetch?: MarketDataFetch;
  readonly timeoutMs?: number;
  readonly reportTtlSeconds?: number;
}

function record(value: unknown, label: string): JsonRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new MarketDataAdapterError("INVALID_RESPONSE", `${label} must be an object`);
  }
  return value as JsonRecord;
}

function decimalToWad(value: unknown, label: string): bigint {
  const raw = typeof value === "string"
    ? value
    : typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : "";
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(raw);
  if (!match) {
    throw new MarketDataAdapterError("INVALID_PRICE", `${label} must be a positive decimal string or number`);
  }
  const whole = BigInt(match[1]!);
  const fraction = (match[2] ?? "").slice(0, 18).padEnd(18, "0");
  const priceWad = whole * 10n ** 18n + BigInt(fraction || "0");
  if (priceWad <= 0n) {
    throw new MarketDataAdapterError("INVALID_PRICE", `${label} must be greater than zero`);
  }
  return priceWad;
}

function unixSecondsFromIso(value: unknown, label: string): number {
  if (typeof value !== "string") {
    throw new MarketDataAdapterError("INVALID_TIMESTAMP", `${label} must be an ISO-8601 string`);
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) {
    throw new MarketDataAdapterError("INVALID_TIMESTAMP", `${label} is not a valid timestamp`);
  }
  return Math.floor(milliseconds / 1_000);
}

function unixSecondsFromMilliseconds(value: unknown, label: string): number {
  const milliseconds = typeof value === "number"
    ? value
    : typeof value === "string" && /^[0-9]+$/.test(value)
      ? Number(value)
      : NaN;
  if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0) {
    throw new MarketDataAdapterError("INVALID_TIMESTAMP", `${label} must be a positive Unix-millisecond timestamp`);
  }
  return Math.floor(milliseconds / 1_000);
}

async function getJson(
  url: string,
  fetchImpl: MarketDataFetch,
  timeoutMs: number,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new MarketDataAdapterError(
      "PROVIDER_UNAVAILABLE",
      error instanceof Error ? error.message : "market-data request failed",
    );
  }
  if (!response.ok) {
    throw new MarketDataAdapterError("PROVIDER_HTTP_ERROR", `market-data provider returned HTTP ${response.status}`);
  }
  try {
    return await response.json() as unknown;
  } catch {
    throw new MarketDataAdapterError("INVALID_JSON", "market-data provider returned invalid JSON");
  }
}

abstract class HttpPriceSourceAdapter implements PriceSourceAdapter {
  readonly sourceId: Hex;
  protected readonly pairId: Hex;
  protected readonly fetchImpl: MarketDataFetch;
  protected readonly timeoutMs: number;
  protected readonly reportTtlSeconds: number;

  protected constructor(
    sourceId: Hex,
    pairId: Hex,
    options: HttpAdapterOptions = {},
  ) {
    this.sourceId = sourceId;
    this.pairId = pairId;
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.reportTtlSeconds = options.reportTtlSeconds ?? 60;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 100 || this.timeoutMs > 30_000) {
      throw new MarketDataAdapterError("INVALID_CONFIG", "timeoutMs must be between 100 and 30000");
    }
    if (!Number.isSafeInteger(this.reportTtlSeconds) || this.reportTtlSeconds < 1 || this.reportTtlSeconds > 300) {
      throw new MarketDataAdapterError("INVALID_CONFIG", "reportTtlSeconds must be between 1 and 300");
    }
  }

  protected assertPair(pairId: Hex): void {
    if (pairId.toLowerCase() !== this.pairId.toLowerCase()) {
      throw new MarketDataAdapterError("UNSUPPORTED_PAIR", "adapter was called for an unsupported pair");
    }
  }

  protected observation(priceWad: bigint, observedAt: number): PriceSourceObservation {
    return {
      priceWad,
      observedAt,
      validUntil: observedAt + this.reportTtlSeconds,
    };
  }

  abstract fetch(pairId: Hex): Promise<PriceSourceObservation>;
}

/**
 * Nobitex public USDTIRT order book.
 * The reported price is the midpoint of best bid/ask, denominated in IRR per USDT.
 * The provider's lastUpdate field is Unix milliseconds.
 */
export class NobitexUsdtIrrAdapter extends HttpPriceSourceAdapter {
  constructor(
    sourceId: Hex,
    pairId: Hex,
    options: HttpAdapterOptions = {},
  ) {
    super(sourceId, pairId, options);
  }

  async fetch(pairId: Hex): Promise<PriceSourceObservation> {
    this.assertPair(pairId);
    const payload = record(
      await getJson("https://apiv2.nobitex.ir/v3/orderbook/USDTIRT", this.fetchImpl, this.timeoutMs),
      "Nobitex response",
    );
    if (payload.status !== "ok") {
      throw new MarketDataAdapterError("PROVIDER_REJECTED", "Nobitex did not return status=ok");
    }

    const bids = payload.bids;
    const asks = payload.asks;
    if (!Array.isArray(bids) || !Array.isArray(asks) || bids.length === 0 || asks.length === 0) {
      throw new MarketDataAdapterError("EMPTY_ORDERBOOK", "Nobitex USDTIRT order book has no two-sided liquidity");
    }

    const bidPrices = bids.map((entry) => {
      if (!Array.isArray(entry) || entry.length < 2) {
        throw new MarketDataAdapterError("INVALID_ORDERBOOK", "Nobitex bid entry is malformed");
      }
      return decimalToWad(entry[0], "Nobitex bid price");
    });
    const askPrices = asks.map((entry) => {
      if (!Array.isArray(entry) || entry.length < 2) {
        throw new MarketDataAdapterError("INVALID_ORDERBOOK", "Nobitex ask entry is malformed");
      }
      return decimalToWad(entry[0], "Nobitex ask price");
    });

    const bestBid = bidPrices.reduce((best, price) => price > best ? price : best);
    const bestAsk = askPrices.reduce((best, price) => price < best ? price : best);
    if (bestAsk < bestBid) {
      throw new MarketDataAdapterError("CROSSED_ORDERBOOK", "Nobitex best ask is below its best bid");
    }
    const observedAt = unixSecondsFromMilliseconds(payload.lastUpdate, "Nobitex lastUpdate");
    return this.observation(bestBid + (bestAsk - bestBid) / 2n, observedAt);
  }
}

/**
 * Wallex public USDTTMN recent trades.
 * Wallex quotes this market in common toman (TMN); multiply by 10 to normalize
 * to the TOMAN project's canonical IRR-per-USDT unit.
 */
export class WallexUsdtIrrAdapter extends HttpPriceSourceAdapter {
  constructor(
    sourceId: Hex,
    pairId: Hex,
    options: HttpAdapterOptions = {},
  ) {
    super(sourceId, pairId, options);
  }

  async fetch(pairId: Hex): Promise<PriceSourceObservation> {
    this.assertPair(pairId);
    const url = "https://api.wallex.ir/v1/trades?symbol=USDTTMN";
    const payload = record(await getJson(url, this.fetchImpl, this.timeoutMs), "Wallex response");
    if (payload.success !== true) {
      throw new MarketDataAdapterError("PROVIDER_REJECTED", "Wallex did not return success=true");
    }
    const result = record(payload.result, "Wallex result");
    if (!Array.isArray(result.latestTrades) || result.latestTrades.length === 0) {
      throw new MarketDataAdapterError("EMPTY_TRADES", "Wallex returned no recent USDTTMN trades");
    }

    const trades = result.latestTrades.map((item) => record(item, "Wallex trade"));
    const validTrades = trades
      .filter((trade) => trade.symbol === "USDTTMN")
      .map((trade) => ({
        priceWad: decimalToWad(trade.price, "Wallex trade price") * 10n,
        observedAt: unixSecondsFromIso(trade.timestamp, "Wallex trade timestamp"),
      }))
      .sort((a, b) => b.observedAt - a.observedAt);

    const latest = validTrades[0];
    if (!latest) {
      throw new MarketDataAdapterError("NO_MATCHING_TRADES", "Wallex returned no USDTTMN trades");
    }
    return this.observation(latest.priceWad, latest.observedAt);
  }
}

export interface DotOneSwapDotoAdapterOptions extends HttpAdapterOptions {
  /** Must be supplied from an independently verified DotOne deployment manifest. */
  readonly expectedPoolAddress: Address;
  /** Optional wrapped-DOTO token address allowlist from the verified deployment manifest. */
  readonly expectedWrappedTokenAddress: Address;
}

/**
 * DotOne Swap's public DOTO token endpoint, linked by Blockspot's "API Information".
 * Its price is USDT per DOTO, not IRR per USDT. Use a distinct USDT_PER_DOTO pair.
 * Pool and wrapped-token addresses must be checked against the verified deployment
 * manifest before this source can be enabled for reserve valuation.
 */
export class DotOneSwapDotoUsdtAdapter extends HttpPriceSourceAdapter {
  private readonly expectedPoolAddress: Address;
  private readonly expectedWrappedTokenAddress: Address;

  constructor(
    sourceId: Hex,
    pairId: Hex,
    options: DotOneSwapDotoAdapterOptions,
  ) {
    super(sourceId, pairId, options);
    if (!/^0x[0-9a-fA-F]{40}$/.test(options.expectedPoolAddress)) {
      throw new MarketDataAdapterError("INVALID_CONFIG", "expectedPoolAddress must be a verified EVM address");
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(options.expectedWrappedTokenAddress)) {
      throw new MarketDataAdapterError("INVALID_CONFIG", "expectedWrappedTokenAddress is required and must be a verified EVM address");
    }
    this.expectedPoolAddress = options.expectedPoolAddress;
    this.expectedWrappedTokenAddress = options.expectedWrappedTokenAddress;
  }

  async fetch(pairId: Hex): Promise<PriceSourceObservation> {
    this.assertPair(pairId);
    const payload = record(
      await getJson("https://swap.dotone.online/api/tokens/doto", this.fetchImpl, this.timeoutMs),
      "DotOne Swap response",
    );
    if (payload.chainId !== 505 || payload.symbol !== "DOTO" || payload.tokenType !== "native") {
      throw new MarketDataAdapterError("WRONG_MARKET", "DotOne Swap endpoint did not identify native DOTO on chain 505");
    }
    const pool = record(payload.pool, "DotOne pool");
    if (typeof pool.address !== "string" || pool.address.toLowerCase() !== this.expectedPoolAddress.toLowerCase()) {
      throw new MarketDataAdapterError("UNVERIFIED_POOL", "DotOne DOTO/USDT pool does not match the configured verified address");
    }
    if (pool.quoteSymbol !== "USDT") {
      throw new MarketDataAdapterError("WRONG_QUOTE_ASSET", "DotOne DOTO pool is not quoted in USDT");
    }

    const wrapped = record(payload.wrappedToken, "DotOne wrapped token");
    if (
      typeof wrapped.contractAddress !== "string" ||
      wrapped.contractAddress.toLowerCase() !== this.expectedWrappedTokenAddress.toLowerCase()
    ) {
      throw new MarketDataAdapterError("UNVERIFIED_WRAPPED_TOKEN", "DotOne wrapped-DOTO token does not match the configured verified address");
    }

    const priceWad = decimalToWad(payload.price, "DotOne DOTO/USDT price");
    const observedAt = unixSecondsFromIso(payload.lastUpdate, "DotOne lastUpdate");
    return this.observation(priceWad, observedAt);
  }
}
