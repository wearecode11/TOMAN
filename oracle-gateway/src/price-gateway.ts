import { randomBytes } from "node:crypto";
import {
  bytesToHex,
  hashTypedData,
  keccak256,
  recoverAddress,
  type Address,
  type Hex as ViemHex,
} from "viem";
import type { Hex, OracleSigner } from "./types.ts";

const PRICE_REPORT_TYPES = {
  PriceReport: [
    { name: "reportId", type: "bytes32" },
    { name: "pairId", type: "bytes32" },
    { name: "sourceId", type: "bytes32" },
    { name: "priceWad", type: "uint256" },
    { name: "observedAt", type: "uint64" },
    { name: "validUntil", type: "uint64" },
    { name: "nonce", type: "uint64" },
  ],
} as const;

export interface PriceSourceObservation {
  priceWad: bigint;
  observedAt: number;
  validUntil: number;
}

export interface PriceSourceAdapter {
  readonly sourceId: Hex;
  fetch(pairId: Hex): Promise<PriceSourceObservation>;
}

export interface PriceSignerSet {
  readonly sourceId: Hex;
  readonly quorum: number;
  readonly signers: readonly OracleSigner[];
}

export interface PriceNonceReservationStore {
  /** Must atomically reserve a nonce greater than the latest on-chain nonce for this pair/source. */
  reserveNext(pairId: Hex, sourceId: Hex): Promise<bigint>;
}

export interface PriceGatewayConfig {
  readonly pairId: Hex;
  readonly chainId: number;
  readonly verifyingContract: Address;
  readonly minSources: number;
  readonly maxAgeSeconds: number;
  readonly maxFutureSkewSeconds: number;
  readonly maxDeviationBps: number;
}

export interface PriceReport {
  reportId: Hex;
  pairId: Hex;
  sourceId: Hex;
  priceWad: bigint;
  observedAt: bigint;
  validUntil: bigint;
  nonce: bigint;
}

export interface SignedPriceBatch {
  pairId: Hex;
  medianPriceWad: bigint;
  oldestObservedAt: bigint;
  sourceCount: number;
  deviationBps: bigint | null;
  wouldTriggerCircuitBreaker: boolean;
  reports: readonly PriceReport[];
  signers: readonly (readonly Address[])[];
  signatures: readonly (readonly ViemHex[])[];
  unavailableSources: readonly Hex[];
}

export class PriceGatewayError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "PriceGatewayError";
    this.code = code;
  }
}

function isBytes32(value: string): value is Hex {
  return /^0x[0-9a-fA-F]{64}$/.test(value);
}

function isAddress(value: string): value is Address {
  return /^0x[0-9a-fA-F]{40}$/.test(value);
}

function median(values: readonly bigint[]): bigint {
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle]!;
  return sorted[middle - 1]! + (sorted[middle]! - sorted[middle - 1]!) / 2n;
}

function deviationBps(next: bigint, previous: bigint): bigint {
  if (previous <= 0n) return 0n;
  const delta = next >= previous ? next - previous : previous - next;
  return (delta * 10_000n) / previous;
}

/**
 * Provider-neutral off-chain price collection and EIP-712 report signing.
 * It deliberately contains no HTTP endpoint assumptions and no built-in Bit3 adapter.
 */
export class TomanPriceGateway {
  private readonly signerSets = new Map<Hex, PriceSignerSet>();
  private readonly config: PriceGatewayConfig;
  private readonly adapters: readonly PriceSourceAdapter[];
  private readonly nonces: PriceNonceReservationStore;
  private readonly now: () => number;

  constructor(
    config: PriceGatewayConfig,
    adapters: readonly PriceSourceAdapter[],
    signerSets: readonly PriceSignerSet[],
    nonces: PriceNonceReservationStore,
    now: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    this.config = config;
    this.adapters = adapters;
    this.nonces = nonces;
    this.now = now;
    if (!isBytes32(config.pairId)) throw new PriceGatewayError("INVALID_PAIR", "pairId must be bytes32");
    if (!isAddress(config.verifyingContract)) {
      throw new PriceGatewayError("INVALID_VERIFIER", "verifyingContract must be an EVM address");
    }
    if (!Number.isSafeInteger(config.chainId) || config.chainId <= 0) {
      throw new PriceGatewayError("INVALID_CHAIN", "chainId must be a positive safe integer");
    }
    if (
      !Number.isInteger(config.minSources) || config.minSources < 1 ||
      config.minSources > 16 || !Number.isSafeInteger(config.maxAgeSeconds) || config.maxAgeSeconds <= 0 ||
      !Number.isSafeInteger(config.maxFutureSkewSeconds) || config.maxFutureSkewSeconds < 0 ||
      config.maxFutureSkewSeconds > config.maxAgeSeconds ||
      !Number.isSafeInteger(config.maxDeviationBps) || config.maxDeviationBps < 0 || config.maxDeviationBps > 10_000
    ) {
      throw new PriceGatewayError("INVALID_CONFIG", "invalid price-gateway pair configuration");
    }

    if (adapters.length > 16) {
      throw new PriceGatewayError("TOO_MANY_SOURCES", "at most 16 source adapters are supported");
    }
    const adapterIds = new Set<string>();
    for (const adapter of adapters) {
      if (!isBytes32(adapter.sourceId)) {
        throw new PriceGatewayError("INVALID_SOURCE", "adapter sourceId must be bytes32");
      }
      if (adapterIds.has(adapter.sourceId.toLowerCase())) {
        throw new PriceGatewayError("DUPLICATE_SOURCE", "duplicate source adapter");
      }
      adapterIds.add(adapter.sourceId.toLowerCase());
    }

    const globallyUsedSigners = new Set<string>();
    for (const set of signerSets) {
      if (!isBytes32(set.sourceId) || this.signerSets.has(set.sourceId)) {
        throw new PriceGatewayError("DUPLICATE_SIGNER_SET", "invalid or duplicate source signer set");
      }
      if (!Number.isInteger(set.quorum) || set.quorum < 1 || set.quorum > set.signers.length) {
        throw new PriceGatewayError("INVALID_QUORUM", "source signer quorum is not satisfiable");
      }
      const local = new Set<string>();
      for (const signer of set.signers) {
        const address = signer.address.toLowerCase();
        if (!isAddress(signer.address) || local.has(address)) {
          throw new PriceGatewayError("DUPLICATE_SIGNER", "invalid or duplicate signer in source set");
        }
        if (globallyUsedSigners.has(address)) {
          throw new PriceGatewayError("SIGNER_SOURCE_COLLISION", "a signer cannot represent multiple price sources");
        }
        local.add(address);
        globallyUsedSigners.add(address);
      }
      this.signerSets.set(set.sourceId, set);
    }

    for (const adapter of adapters) {
      if (!this.signerSets.has(adapter.sourceId)) {
        throw new PriceGatewayError("MISSING_SIGNER_SET", "every source adapter requires a signer set");
      }
    }
    if (adapters.length < config.minSources) {
      throw new PriceGatewayError("INSUFFICIENT_CONFIGURED_SOURCES", "configured adapters are below minSources");
    }
  }

  async fetchAndSign(lastAcceptedPriceWad?: bigint): Promise<SignedPriceBatch> {
    const now = this.now();
    const results = await Promise.allSettled(
      this.adapters.map(async (adapter) => ({
        adapter,
        observation: await adapter.fetch(this.config.pairId),
      })),
    );

    const unavailableSources: Hex[] = [];
    const valid: Array<{ adapter: PriceSourceAdapter; observation: PriceSourceObservation }> = [];
    for (let i = 0; i < results.length; i += 1) {
      const result = results[i]!;
      if (result.status === "rejected") {
        unavailableSources.push(this.adapters[i]!.sourceId);
        continue;
      }
      const { adapter, observation } = result.value;
      if (
        observation.priceWad <= 0n || observation.priceWad > (2n ** 256n - 1n) ||
        !Number.isSafeInteger(observation.observedAt) ||
        !Number.isSafeInteger(observation.validUntil) ||
        observation.observedAt <= 0 ||
        observation.validUntil <= now ||
        observation.validUntil <= observation.observedAt ||
        observation.observedAt > now + this.config.maxFutureSkewSeconds ||
        now > observation.observedAt + this.config.maxAgeSeconds ||
        observation.validUntil > observation.observedAt + this.config.maxAgeSeconds
      ) {
        unavailableSources.push(adapter.sourceId);
        continue;
      }
      valid.push({ adapter, observation });
    }

    if (valid.length < this.config.minSources) {
      throw new PriceGatewayError(
        "INSUFFICIENT_FRESH_SOURCES",
        `received ${valid.length} fresh sources; ${this.config.minSources} required`,
      );
    }

    valid.sort((a, b) => a.adapter.sourceId.toLowerCase().localeCompare(b.adapter.sourceId.toLowerCase()));
    const reports: PriceReport[] = [];
    const signers: Address[][] = [];
    const signatures: ViemHex[][] = [];

    for (const { adapter, observation } of valid) {
      const signerSet = this.signerSets.get(adapter.sourceId)!;
      const nonce = await this.nonces.reserveNext(this.config.pairId, adapter.sourceId);
      if (nonce <= 0n || nonce > (2n ** 64n - 1n)) {
        throw new PriceGatewayError("INVALID_NONCE", "reserved nonce must fit uint64 and be positive");
      }

      const report: PriceReport = {
        reportId: keccak256(bytesToHex(randomBytes(32))),
        pairId: this.config.pairId,
        sourceId: adapter.sourceId,
        priceWad: observation.priceWad,
        observedAt: BigInt(observation.observedAt),
        validUntil: BigInt(observation.validUntil),
        nonce,
      };

      const digest = hashTypedData({
        domain: {
          name: "TOMAN Price Oracle",
          version: "1",
          chainId: this.config.chainId,
          verifyingContract: this.config.verifyingContract,
        },
        types: PRICE_REPORT_TYPES,
        primaryType: "PriceReport",
        message: report,
      });

      const signed = await Promise.allSettled(
        signerSet.signers.map(async (signer) => {
          const signature = await signer.signDigest(digest);
          if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) {
            throw new PriceGatewayError("INVALID_SIGNATURE", "price signer returned a malformed 65-byte signature");
          }
          const recovered = await recoverAddress({ hash: digest, signature });
          if (recovered.toLowerCase() !== signer.address.toLowerCase()) {
            throw new PriceGatewayError("SIGNER_IDENTITY_MISMATCH", "price signature does not recover its configured source signer");
          }
          return { address: signer.address as Address, signature };
        }),
      );
      const successful = signed
        .filter((entry): entry is PromiseFulfilledResult<{ address: Address; signature: ViemHex }> => entry.status === "fulfilled")
        .map((entry) => entry.value)
        .sort((a, b) => a.address.toLowerCase().localeCompare(b.address.toLowerCase()));

      if (successful.length < signerSet.quorum) {
        throw new PriceGatewayError(
          "SIGNER_QUORUM_UNAVAILABLE",
          `source ${adapter.sourceId} produced ${successful.length} verified signatures; ${signerSet.quorum} required`,
        );
      }

      reports.push(report);
      signers.push(successful.map((entry) => entry.address));
      signatures.push(successful.map((entry) => entry.signature));
    }

    const medianPriceWad = median(valid.map((entry) => entry.observation.priceWad));
    const oldestObservedAt = BigInt(
      Math.min(...valid.map((entry) => entry.observation.observedAt)),
    );
    const deviation = lastAcceptedPriceWad && lastAcceptedPriceWad > 0n
      ? deviationBps(medianPriceWad, lastAcceptedPriceWad)
      : null;

    return {
      pairId: this.config.pairId,
      medianPriceWad,
      oldestObservedAt,
      sourceCount: reports.length,
      deviationBps: deviation,
      wouldTriggerCircuitBreaker: deviation !== null && deviation > BigInt(this.config.maxDeviationBps),
      reports,
      signers,
      signatures,
      unavailableSources,
    };
  }
}
