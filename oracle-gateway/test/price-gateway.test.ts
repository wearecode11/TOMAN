import assert from "node:assert/strict";
import { test } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex, OracleSigner } from "../src/types.ts";
import {
  PriceGatewayError,
  TomanPriceGateway,
  type PriceGatewayConfig,
  type PriceNonceReservationStore,
  type PriceSourceAdapter,
  type PriceSourceObservation,
  type PriceSignerSet,
} from "../src/price-gateway.ts";

const NOW = 1_700_000_000;
const PAIR = `0x${"11".repeat(32)}` as Hex;
const SOURCE_A = `0x${"00".repeat(31)}01` as Hex;
const SOURCE_B = `0x${"00".repeat(31)}02` as Hex;
const VERIFIER = `0x${"22".repeat(20)}` as `0x${string}`;
const KEY_A = (`0x${"0".repeat(63)}1`) as Hex;
const KEY_B = (`0x${"0".repeat(63)}2`) as Hex;
const KEY_FAIL = (`0x${"0".repeat(63)}3`) as Hex;
const KEY_SHARED = (`0x${"0".repeat(63)}4`) as Hex;

function signer(privateKey: Hex, fail = false): OracleSigner {
  const account = privateKeyToAccount(privateKey);
  return {
    address: account.address,
    signDigest: async (digest) => {
      if (fail) throw new Error("HSM unavailable");
      return account.sign({ hash: digest });
    },
  };
}

function adapter(sourceId: Hex, priceWad: bigint, overrides: Partial<PriceSourceObservation> = {}): PriceSourceAdapter {
  return {
    sourceId,
    fetch: async () => ({
      priceWad,
      observedAt: NOW,
      validUntil: NOW + 120,
      ...overrides,
    }),
  };
}

class NonceStore implements PriceNonceReservationStore {
  private readonly counters = new Map<string, bigint>();
  async reserveNext(pairId: Hex, sourceId: Hex): Promise<bigint> {
    const key = `${pairId}:${sourceId}`;
    const next = (this.counters.get(key) ?? 0n) + 1n;
    this.counters.set(key, next);
    return next;
  }
}

function config(minSources = 2): PriceGatewayConfig {
  return {
    pairId: PAIR,
    chainId: 505,
    verifyingContract: VERIFIER,
    minSources,
    maxAgeSeconds: 300,
    maxFutureSkewSeconds: 15,
    maxDeviationBps: 1_000,
  };
}

function signerSets(): PriceSignerSet[] {
  return [
    { sourceId: SOURCE_A, quorum: 1, signers: [signer(KEY_A)] },
    { sourceId: SOURCE_B, quorum: 1, signers: [signer(KEY_B)] },
  ];
}

function gateway(
  adapters: readonly PriceSourceAdapter[],
  minimumSources = 2,
  sets = signerSets(),
): TomanPriceGateway {
  return new TomanPriceGateway(config(minimumSources), adapters, sets, new NonceStore(), () => NOW);
}

test("collects source reports, sorts them, signs EIP-712 payloads, and computes median", async () => {
  const instance = gateway([
    adapter(SOURCE_B, 1_002_000n * 10n ** 18n),
    adapter(SOURCE_A, 1_000_000n * 10n ** 18n),
  ]);
  const result = await instance.fetchAndSign();

  assert.equal(result.sourceCount, 2);
  assert.equal(result.reports[0]?.sourceId, SOURCE_A);
  assert.equal(result.reports[1]?.sourceId, SOURCE_B);
  assert.equal(result.medianPriceWad, 1_001_000n * 10n ** 18n);
  assert.equal(result.reports[0]?.nonce, 1n);
  assert.equal(result.signers[0]?.length, 1);
  assert.match(result.reports[0]?.reportId ?? "", /^0x[0-9a-f]{64}$/i);
  assert.equal(result.unavailableSources.length, 0);
});

test("rejects stale provider observations when minimum source count is not met", async () => {
  const instance = gateway([
    adapter(SOURCE_A, 1_000_000n, { observedAt: NOW - 301 }),
    adapter(SOURCE_B, 1_002_000n, { observedAt: NOW - 301 }),
  ]);
  await assert.rejects(
    () => instance.fetchAndSign(),
    (error: unknown) => error instanceof PriceGatewayError && error.code === "INSUFFICIENT_FRESH_SOURCES",
  );
});

test("allows a configured degraded single-source spot batch and reports unavailable sources", async () => {
  const broken: PriceSourceAdapter = {
    sourceId: SOURCE_B,
    fetch: async () => { throw new Error("provider unavailable"); },
  };
  const instance = gateway([adapter(SOURCE_A, 1_000_000n), broken], 1);
  const result = await instance.fetchAndSign();

  assert.equal(result.sourceCount, 1);
  assert.deepEqual(result.unavailableSources, [SOURCE_B]);
  assert.equal(result.wouldTriggerCircuitBreaker, false);
});

test("flags a deviation that will trigger the on-chain circuit breaker", async () => {
  const instance = gateway([
    adapter(SOURCE_A, 1_200_000n * 10n ** 18n),
    adapter(SOURCE_B, 1_202_000n * 10n ** 18n),
  ]);
  const result = await instance.fetchAndSign(1_001_000n * 10n ** 18n);

  assert.equal(result.wouldTriggerCircuitBreaker, true);
  assert.ok((result.deviationBps ?? 0n) > 1_000n);
});

test("rejects signer reuse across independent source sets", () => {
  const shared = signer(KEY_SHARED);
  assert.throws(
    () => gateway(
      [adapter(SOURCE_A, 1n), adapter(SOURCE_B, 1n)],
      2,
      [
        { sourceId: SOURCE_A, quorum: 1, signers: [shared] },
        { sourceId: SOURCE_B, quorum: 1, signers: [shared] },
      ],
    ),
    (error: unknown) => error instanceof PriceGatewayError && error.code === "SIGNER_SOURCE_COLLISION",
  );
});

test("fails closed when a source cannot meet its signing quorum", async () => {
  const sets: PriceSignerSet[] = [
    {
      sourceId: SOURCE_A,
      quorum: 2,
      signers: [
        signer(KEY_A),
        signer(KEY_FAIL, true),
      ],
    },
    { sourceId: SOURCE_B, quorum: 1, signers: [signer(KEY_B)] },
  ];
  const instance = gateway([
    adapter(SOURCE_A, 1_000_000n),
    adapter(SOURCE_B, 1_002_000n),
  ], 2, sets);

  await assert.rejects(
    () => instance.fetchAndSign(),
    (error: unknown) => error instanceof PriceGatewayError && error.code === "SIGNER_QUORUM_UNAVAILABLE",
  );
});

test("rejects future-dated source observations outside configured clock skew", async () => {
  const instance = gateway([
    adapter(SOURCE_A, 1_000_000n, { observedAt: NOW + 16 }),
    adapter(SOURCE_B, 1_002_000n),
  ]);
  await assert.rejects(
    () => instance.fetchAndSign(),
    (error: unknown) => error instanceof PriceGatewayError && error.code === "INSUFFICIENT_FRESH_SOURCES",
  );
});
