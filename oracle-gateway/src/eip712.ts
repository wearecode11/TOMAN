import { randomBytes } from "node:crypto";
import {
  encodeAbiParameters,
  hashTypedData,
  keccak256,
  toBytes,
  toHex,
  type Address,
  type Hex as ViemHex,
} from "viem";
import type { AttestationEncoder, AttestationPayload, Hex } from "./types.ts";

export interface NonceSource {
  /** Must coordinate concurrent requests and check the verifier's usedNonce(subjectClaim, nonce) mapping. */
  next(subjectCommitment: Hex, claimType: Hex): Promise<bigint>;
}

const ATTESTATION_TYPES = {
  Attestation: [
    { name: "attestationId", type: "bytes32" },
    { name: "subjectCommitment", type: "bytes32" },
    { name: "claimType", type: "bytes32" },
    { name: "claimValueHash", type: "bytes32" },
    { name: "purposeHash", type: "bytes32" },
    { name: "scopesHash", type: "bytes32" },
    { name: "consentId", type: "bytes32" },
    { name: "issuedAt", type: "uint64" },
    { name: "expiresAt", type: "uint64" },
    { name: "nonce", type: "uint64" },
    { name: "evidenceHash", type: "bytes32" },
    { name: "schemaVersion", type: "uint32" },
  ],
} as const;

const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new TypeError("Claim value must be JSON serializable");
    return encoded;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
};

export class ViemAttestationEncoder implements AttestationEncoder {
  private readonly verifier: Address;
  private readonly chainId: number;
  private readonly nonces: NonceSource;

  constructor(chainId: number, verifierAddress: string, nonces: NonceSource) {
    if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error("Invalid EVM chain ID");
    if (!/^0x[0-9a-fA-F]{40}$/.test(verifierAddress)) throw new Error("Invalid verifier address");
    this.chainId = chainId;
    this.verifier = verifierAddress as Address;
    this.nonces = nonces;
  }

  async hashScopes(scopes: readonly string[]): Promise<Hex> {
    return keccak256(encodeAbiParameters([{ type: "string[]" }], [Array.from(scopes)])) as Hex;
  }

  async hashClaimValue(value: unknown): Promise<Hex> {
    return keccak256(toBytes(canonicalJson(value))) as Hex;
  }

  async hashEvidenceBytes(ciphertext: Uint8Array): Promise<Hex> {
    return keccak256(toHex(ciphertext)) as Hex;
  }

  async hashEvidenceDigests(digests: readonly Hex[]): Promise<Hex> {
    return keccak256(encodeAbiParameters([{ type: "bytes32[]" }], [Array.from(digests) as ViemHex[]])) as Hex;
  }

  async createAttestationId(): Promise<Hex> {
    return toHex(randomBytes(32)) as Hex;
  }

  async nextNonce(subjectCommitment: Hex, claimType: Hex): Promise<bigint> {
    const nonce = await this.nonces.next(subjectCommitment, claimType);
    if (nonce < 0n || nonce > 18_446_744_073_709_551_615n) throw new Error("Nonce is outside uint64 range");
    return nonce;
  }

  async digest(payload: AttestationPayload): Promise<Hex> {
    const uint64Max = 18_446_744_073_709_551_615n;
    for (const [field, value] of [["issuedAt", payload.issuedAt], ["expiresAt", payload.expiresAt]] as const) {
      if (!Number.isSafeInteger(value) || value < 0 || BigInt(value) > uint64Max) {
        throw new Error(`${field} is outside uint64 range`);
      }
    }
    if (payload.nonce < 0n || payload.nonce > uint64Max) throw new Error("Nonce is outside uint64 range");
    if (!Number.isSafeInteger(payload.schemaVersion) || payload.schemaVersion < 1 || payload.schemaVersion > 4_294_967_295) {
      throw new Error("schemaVersion is outside uint32 range");
    }
    return hashTypedData({
      domain: {
        name: "TOMAN Attestation Verifier",
        version: "1",
        chainId: this.chainId,
        verifyingContract: this.verifier,
      },
      types: ATTESTATION_TYPES,
      primaryType: "Attestation",
      message: {
        ...payload,
        issuedAt: BigInt(payload.issuedAt),
        expiresAt: BigInt(payload.expiresAt),
      },
    }) as Hex;
  }
}
