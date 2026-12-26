import assert from "node:assert/strict";
import { test } from "node:test";
import type { Hex } from "../src/types.ts";
import {
  DotOneSwapDotoUsdtAdapter,
  MarketDataAdapterError,
  NobitexUsdtIrrAdapter,
  WallexUsdtIrrAdapter,
  type MarketDataFetch,
} from "../src/market-data-adapters.ts";

const SOURCE = `0x${"01".repeat(32)}` as Hex;
const OTHER_SOURCE = `0x${"02".repeat(32)}` as Hex;
const IRR_PER_USDT = `0x${"11".repeat(32)}` as Hex;
const USDT_PER_DOTO = `0x${"22".repeat(32)}` as Hex;
const POOL = "0xb33ab49a8c0b1b22a6adc8db50595de3221c2a5c" as const;
const WRAPPED = "0x044b2ED77214aeA517e811f5c80980511F8ff326" as const;

function jsonFetch(payload: unknown): MarketDataFetch {
  return async () => new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("Nobitex adapter normalizes USDTIRT best bid/ask midpoint to IRR per USDT", async () => {
  const adapter = new NobitexUsdtIrrAdapter(SOURCE, IRR_PER_USDT, {
    fetch: jsonFetch({
      status: "ok",
      lastUpdate: 1_700_000_000_000,
      bids: [["100000", "2"], ["99900", "3"]],
      asks: [["102000", "1"], ["102100", "3"]],
    }),
  });
  const result = await adapter.fetch(IRR_PER_USDT);
  assert.equal(result.priceWad, 101_000n * 10n ** 18n);
  assert.equal(result.observedAt, 1_700_000_000);
  assert.equal(result.validUntil, 1_700_000_060);
});

test("Wallex adapter selects the newest USDTTMN trade and converts TMN to IRR", async () => {
  const adapter = new WallexUsdtIrrAdapter(OTHER_SOURCE, IRR_PER_USDT, {
    fetch: jsonFetch({
      success: true,
      result: {
        latestTrades: [
          { symbol: "USDTTMN", price: "32000.5", timestamp: "2026-12-23T12:00:00Z" },
          { symbol: "USDTTMN", price: "32100", timestamp: "2026-12-23T12:01:00Z" },
        ],
      },
    }),
  });
  const result = await adapter.fetch(IRR_PER_USDT);
  assert.equal(result.priceWad, 321_000n * 10n ** 18n);
  assert.equal(result.observedAt, Math.floor(Date.parse("2026-12-23T12:01:00Z") / 1_000));
});

test("DotOne adapter accepts only configured chain, DOTO/USDT market, and pool address", async () => {
  const adapter = new DotOneSwapDotoUsdtAdapter(SOURCE, USDT_PER_DOTO, {
    expectedPoolAddress: POOL,
    expectedWrappedTokenAddress: WRAPPED,
    fetch: jsonFetch({
      chainId: 505,
      symbol: "DOTO",
      tokenType: "native",
      price: 0.030224943983044563,
      lastUpdate: "2026-12-23T16:42:42.000Z",
      pool: { address: POOL, quoteSymbol: "USDT", volume24hUsd: 2_653_957.75 },
      wrappedToken: { contractAddress: WRAPPED },
    }),
  });
  const result = await adapter.fetch(USDT_PER_DOTO);
  assert.equal(result.priceWad, 30_224_943_983_044_563n);
  assert.equal(result.observedAt, Math.floor(Date.parse("2026-12-23T16:42:42.000Z") / 1_000));
});

test("DotOne adapter fails closed when the pool address changes", async () => {
  const adapter = new DotOneSwapDotoUsdtAdapter(SOURCE, USDT_PER_DOTO, {
    expectedPoolAddress: POOL,
    expectedWrappedTokenAddress: WRAPPED,
    fetch: jsonFetch({
      chainId: 505,
      symbol: "DOTO",
      tokenType: "native",
      price: 0.03,
      lastUpdate: "2026-12-23T16:42:42.000Z",
      pool: { address: "0x0000000000000000000000000000000000000001", quoteSymbol: "USDT" },
      wrappedToken: { contractAddress: WRAPPED },
    }),
  });
  await assert.rejects(
    () => adapter.fetch(USDT_PER_DOTO),
    (error: unknown) => error instanceof MarketDataAdapterError && error.code === "UNVERIFIED_POOL",
  );
});

test("market-data adapters reject requests for a different oracle pair", async () => {
  const adapter = new NobitexUsdtIrrAdapter(SOURCE, IRR_PER_USDT, { fetch: jsonFetch({}) });
  await assert.rejects(
    () => adapter.fetch(USDT_PER_DOTO),
    (error: unknown) => error instanceof MarketDataAdapterError && error.code === "UNSUPPORTED_PAIR",
  );
});

test("market-data adapters reject malformed or failed provider responses", async () => {
  const badNobitex = new NobitexUsdtIrrAdapter(SOURCE, IRR_PER_USDT, {
    fetch: jsonFetch({ status: "ok", lastUpdate: 1_700_000_000_000, bids: [], asks: [] }),
  });
  await assert.rejects(
    () => badNobitex.fetch(IRR_PER_USDT),
    (error: unknown) => error instanceof MarketDataAdapterError && error.code === "EMPTY_ORDERBOOK",
  );

  const failedWallex = new WallexUsdtIrrAdapter(OTHER_SOURCE, IRR_PER_USDT, {
    fetch: jsonFetch({ success: false }),
  });
  await assert.rejects(
    () => failedWallex.fetch(IRR_PER_USDT),
    (error: unknown) => error instanceof MarketDataAdapterError && error.code === "PROVIDER_REJECTED",
  );
});

test("DotOne adapter requires an independently verified wrapped-token address", async () => {
  assert.throws(
    () => new DotOneSwapDotoUsdtAdapter(SOURCE, USDT_PER_DOTO, {
      expectedPoolAddress: POOL,
    } as never),
    (error: unknown) => error instanceof MarketDataAdapterError && error.code === "INVALID_CONFIG",
  );
});
