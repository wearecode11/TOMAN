import { randomBytes } from "node:crypto";
import {
  hashTypedData,
  keccak256,
  parseAbi,
  recoverAddress,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";

const RESERVE_ABI = parseAbi([
  "function reserveSigners(address signer) view returns (bool)",
  "function signatureThreshold() view returns (uint8)",
  "function signerCount() view returns (uint8)",
  "function lastNonce(bytes32 assetId) view returns (uint64)",
  "function digest(bytes32 reportId,bytes32 assetId,uint256 verifiedQuantity,bytes32 evidenceHash,uint64 observedAt,uint64 validUntil,uint64 nonce) view returns (bytes32)",
  "function attestBalance(bytes32 reportId,bytes32 assetId,uint256 verifiedQuantity,bytes32 evidenceHash,uint64 observedAt,uint64 validUntil,uint64 nonce,bytes[] signatures)",
]);

const RESERVE_TYPES = {
  ReserveBalanceAttestation: [
    { name: "reportId", type: "bytes32" },
    { name: "assetId", type: "bytes32" },
    { name: "verifiedQuantity", type: "uint256" },
    { name: "evidenceHash", type: "bytes32" },
    { name: "observedAt", type: "uint64" },
    { name: "validUntil", type: "uint64" },
    { name: "nonce", type: "uint64" },
  ],
} as const;

const UINT64_MAX = (1n << 64n) - 1n;
export const MAX_ATTESTATION_LIFETIME_SECONDS = 60n * 60n;

export interface ReserveBalanceSnapshot {
  readonly reportId: Hex;
  readonly assetId: Hex;
  readonly verifiedQuantity: bigint;
  readonly evidenceHash: Hex;
  readonly observedAt: bigint;
  readonly validUntil: bigint;
  readonly nonce: bigint;
}

export interface ReserveExternalSigner {
  readonly address: Address;
  /** Adapter may call an HSM, KMS, remote signing service or isolated EOA wallet. */
  signDigest(digest: Hex): Promise<Hex>;
}

export interface ReserveSignature {
  readonly signer: Address;
  readonly signature: Hex;
}

export interface SignedReserveBalanceSnapshot {
  readonly payload: ReserveBalanceSnapshot;
  readonly digest: Hex;
  /** Sorted by numeric EVM address, as required by the Solidity verifier. */
  readonly signatures: readonly ReserveSignature[];
}

export interface ReserveAttestationWriteRequest {
  readonly address: Address;
  readonly abi: typeof RESERVE_ABI;
  readonly functionName: "attestBalance";
  readonly args: readonly [
    Hex,
    Hex,
    bigint,
    Hex,
    bigint,
    bigint,
    bigint,
    readonly Hex[],
  ];
}

export class ReserveAttestationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ReserveAttestationError";
    this.code = code;
  }
}

function isBytes32(value: string): value is Hex {
  return /^0x[0-9a-fA-F]{64}$/.test(value);
}

function isAddress(value: string): value is Address {
  return /^0x[0-9a-fA-F]{40}$/.test(value);
}

function compareAddress(left: string, right: string): number {
  const a = BigInt(left);
  const b = BigInt(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

function validatePayload(payload: ReserveBalanceSnapshot, now: bigint): void {
  const zero = "0x" + "0".repeat(64);
  if (
    !isBytes32(payload.reportId) ||
    !isBytes32(payload.assetId) ||
    !isBytes32(payload.evidenceHash) ||
    payload.reportId === zero ||
    payload.assetId === zero ||
    payload.evidenceHash === zero
  ) {
    throw new ReserveAttestationError("INVALID_REPORT", "reportId, assetId and evidenceHash must be non-zero bytes32 values");
  }
  if (payload.verifiedQuantity < 0n || payload.verifiedQuantity >= (1n << 256n)) {
    throw new ReserveAttestationError("INVALID_QUANTITY", "verifiedQuantity must fit uint256");
  }
  if (payload.observedAt <= 0n || payload.observedAt > now || payload.observedAt > UINT64_MAX) {
    throw new ReserveAttestationError("INVALID_OBSERVATION_TIME", "observedAt must be a positive uint64 timestamp no later than now");
  }
  if (
    payload.validUntil <= now ||
    payload.validUntil <= payload.observedAt ||
    payload.validUntil > UINT64_MAX ||
    payload.validUntil > now + MAX_ATTESTATION_LIFETIME_SECONDS
  ) {
    throw new ReserveAttestationError("INVALID_EXPIRY", "validUntil must be in the future and no more than one hour from now");
  }
  if (payload.nonce <= 0n || payload.nonce > UINT64_MAX) {
    throw new ReserveAttestationError("INVALID_NONCE", "nonce must be a positive uint64");
  }
}

/**
 * EIP-712 helper for timestamp-bound reserve balance snapshots.
 * Private keys are never stored or derived by this package; signer adapters are injected.
 */
export class ReserveAttestationClient {
  private readonly client: PublicClient;
  private readonly chainId: number;
  private readonly controller: Address;
  private readonly now: () => number;

  constructor(options: {
    publicClient: PublicClient;
    chainId: number;
    controllerAddress: Address;
    now?: () => number;
  }) {
    if (!Number.isSafeInteger(options.chainId) || options.chainId <= 0) {
      throw new ReserveAttestationError("INVALID_CHAIN", "chainId must be a positive safe integer");
    }
    if (!isAddress(options.controllerAddress)) {
      throw new ReserveAttestationError("INVALID_CONTROLLER", "controllerAddress must be an EVM address");
    }
    this.client = options.publicClient;
    this.chainId = options.chainId;
    this.controller = options.controllerAddress;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  get controllerAddress(): Address {
    return this.controller;
  }

  createReportId(): Hex {
    return toHex(randomBytes(32));
  }

  hashEvidence(ciphertext: Uint8Array): Hex {
    if (ciphertext.length === 0) {
      throw new ReserveAttestationError("EMPTY_EVIDENCE", "Evidence ciphertext must not be empty");
    }
    return keccak256(toHex(ciphertext));
  }

  async nextNonce(assetId: Hex): Promise<bigint> {
    if (!isBytes32(assetId) || assetId === ("0x" + "0".repeat(64))) {
      throw new ReserveAttestationError("INVALID_ASSET", "assetId must be a non-zero bytes32 value");
    }
    await this.assertChain();
    const last = await this.client.readContract({
      address: this.controller,
      abi: RESERVE_ABI,
      functionName: "lastNonce",
      args: [assetId],
    });
    if (last === UINT64_MAX) {
      throw new ReserveAttestationError("NONCE_EXHAUSTED", "Reserve asset nonce is exhausted");
    }
    return last + 1n;
  }

  async digest(payload: ReserveBalanceSnapshot): Promise<Hex> {
    validatePayload(payload, BigInt(this.now()));
    await this.assertChain();
    const local = hashTypedData({
      domain: {
        name: "TOMAN Reserve Attestation",
        version: "1",
        chainId: this.chainId,
        verifyingContract: this.controller,
      },
      types: RESERVE_TYPES,
      primaryType: "ReserveBalanceAttestation",
      message: payload,
    });
    const onchain = await this.client.readContract({
      address: this.controller,
      abi: RESERVE_ABI,
      functionName: "digest",
      args: [
        payload.reportId,
        payload.assetId,
        payload.verifiedQuantity,
        payload.evidenceHash,
        payload.observedAt,
        payload.validUntil,
        payload.nonce,
      ],
    });
    if (local.toLowerCase() !== onchain.toLowerCase()) {
      throw new ReserveAttestationError("DIGEST_MISMATCH", "Local EIP-712 digest does not match ReserveAttestationController.digest");
    }
    return local;
  }

  async sign(
    payload: ReserveBalanceSnapshot,
    signers: readonly ReserveExternalSigner[],
  ): Promise<SignedReserveBalanceSnapshot> {
    const digest = await this.digest(payload);
    const threshold = BigInt(await this.client.readContract({
      address: this.controller,
      abi: RESERVE_ABI,
      functionName: "signatureThreshold",
    }));
    const signerCount = BigInt(await this.client.readContract({
      address: this.controller,
      abi: RESERVE_ABI,
      functionName: "signerCount",
    }));
    if (threshold < 3n || threshold > signerCount || signerCount > 16n) {
      throw new ReserveAttestationError("INVALID_ONCHAIN_QUORUM", "Controller signer threshold/count is outside the supported range");
    }

    const unique = new Set<string>();
    for (const signer of signers) {
      if (!isAddress(signer.address)) {
        throw new ReserveAttestationError("INVALID_SIGNER", "External signer address is not a valid EVM address");
      }
      const key = signer.address.toLowerCase();
      if (unique.has(key)) {
        throw new ReserveAttestationError("DUPLICATE_SIGNER", "External signer addresses must be unique");
      }
      unique.add(key);
    }

    const membership = await Promise.all(signers.map(async (signer) => ({
      signer,
      enabled: await this.client.readContract({
        address: this.controller,
        abi: RESERVE_ABI,
        functionName: "reserveSigners",
        args: [signer.address],
      }),
    })));
    const authorized = membership.filter((entry) => entry.enabled).map((entry) => entry.signer);
    if (authorized.length < Number(threshold)) {
      throw new ReserveAttestationError("SIGNER_QUORUM_UNAVAILABLE", "Supplied signer adapters cannot satisfy the configured on-chain reserve quorum");
    }

    const attempts = await Promise.allSettled(authorized.map(async (signer) => {
      const signature = await signer.signDigest(digest);
      if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) {
        throw new ReserveAttestationError("INVALID_SIGNATURE", "Signer returned a malformed 65-byte ECDSA signature");
      }
      const recovered = await recoverAddress({ hash: digest, signature });
      if (recovered.toLowerCase() !== signer.address.toLowerCase()) {
        throw new ReserveAttestationError("SIGNER_IDENTITY_MISMATCH", "Signature does not recover the configured reserve signer address");
      }
      return { signer: signer.address, signature };
    }));
    const signatures = attempts
      .filter((entry): entry is PromiseFulfilledResult<ReserveSignature> => entry.status === "fulfilled")
      .map((entry) => entry.value)
      .sort((a, b) => compareAddress(a.signer, b.signer));

    if (signatures.length < Number(threshold)) {
      throw new ReserveAttestationError(
        "SIGNER_QUORUM_UNAVAILABLE",
        "Only " + signatures.length + " authorized reserve signers returned valid signatures; " + threshold + " required",
      );
    }
    return { payload, digest, signatures: signatures.slice(0, Number(threshold)) };
  }

  async buildWriteRequest(prepared: SignedReserveBalanceSnapshot): Promise<ReserveAttestationWriteRequest> {
    const verifiedDigest = await this.digest(prepared.payload);
    if (verifiedDigest.toLowerCase() !== prepared.digest.toLowerCase()) {
      throw new ReserveAttestationError("DIGEST_MISMATCH", "Prepared snapshot digest no longer matches the configured controller");
    }
    const last = await this.client.readContract({
      address: this.controller,
      abi: RESERVE_ABI,
      functionName: "lastNonce",
      args: [prepared.payload.assetId],
    });
    if (last + 1n !== prepared.payload.nonce) {
      throw new ReserveAttestationError("NONCE_RACE", "Another reserve snapshot has consumed this asset nonce; rebuild and re-sign the report");
    }
    const threshold = BigInt(await this.client.readContract({
      address: this.controller,
      abi: RESERVE_ABI,
      functionName: "signatureThreshold",
    }));
    const signerCount = BigInt(await this.client.readContract({
      address: this.controller,
      abi: RESERVE_ABI,
      functionName: "signerCount",
    }));
    if (
      threshold < 3n ||
      threshold > signerCount ||
      signerCount > 16n ||
      prepared.signatures.length < Number(threshold) ||
      prepared.signatures.length > Number(signerCount)
    ) {
      throw new ReserveAttestationError("INSUFFICIENT_SIGNATURES", "Prepared snapshot no longer meets the on-chain signature threshold");
    }

    const seen = new Set<string>();
    const signatures: Hex[] = [];
    let previous = 0n;
    for (const entry of prepared.signatures) {
      if (!isAddress(entry.signer)) {
        throw new ReserveAttestationError("INVALID_SIGNER", "Prepared signer address is invalid");
      }
      const signerValue = BigInt(entry.signer);
      const key = entry.signer.toLowerCase();
      if (seen.has(key) || signerValue <= previous) {
        throw new ReserveAttestationError("SIGNATURE_ORDER", "Prepared signers must be unique and strictly ascending");
      }
      seen.add(key);
      previous = signerValue;
      const enabled = await this.client.readContract({
        address: this.controller,
        abi: RESERVE_ABI,
        functionName: "reserveSigners",
        args: [entry.signer],
      });
      if (!enabled) throw new ReserveAttestationError("SIGNER_REVOKED", "A prepared reserve signer has been revoked");
      if (!/^0x[0-9a-fA-F]{130}$/.test(entry.signature)) {
        throw new ReserveAttestationError("INVALID_SIGNATURE", "Prepared signature is malformed");
      }
      const recovered = await recoverAddress({ hash: verifiedDigest, signature: entry.signature });
      if (recovered.toLowerCase() !== key) {
        throw new ReserveAttestationError("SIGNER_IDENTITY_MISMATCH", "Prepared signature does not recover its declared reserve signer");
      }
      signatures.push(entry.signature);
    }
    return {
      address: this.controller,
      abi: RESERVE_ABI,
      functionName: "attestBalance",
      args: [
        prepared.payload.reportId,
        prepared.payload.assetId,
        prepared.payload.verifiedQuantity,
        prepared.payload.evidenceHash,
        prepared.payload.observedAt,
        prepared.payload.validUntil,
        prepared.payload.nonce,
        signatures,
      ],
    };
  }

  private async assertChain(): Promise<void> {
    const actual = await this.client.getChainId();
    if (actual !== this.chainId) {
      throw new ReserveAttestationError("CHAIN_MISMATCH", "Expected chain " + this.chainId + ", RPC returned " + actual);
    }
  }
}

export { RESERVE_ABI, RESERVE_TYPES };
