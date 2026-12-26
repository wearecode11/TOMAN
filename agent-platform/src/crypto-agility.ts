import { createHash } from "node:crypto";
import { z } from "zod";

/**
 * Central inventory for off-chain cryptographic agility.
 *
 * This module deliberately does not implement or enable PQC algorithms.
 * Existing EVM signatures and existing A2A wire formats remain unchanged.
 */
export const CRYPTO_ALGORITHMS = {
  "ECDSA-P256-SHA256": {
    kind: "signature",
    status: "active",
    scope: "offchain",
    standard: "P-256 / SHA-256"
  },
  "ML-DSA-65": {
    kind: "signature",
    status: "planned",
    scope: "offchain",
    standard: "NIST FIPS 204"
  },
  "HYBRID-ECDSA-P256-ML-DSA-65": {
    kind: "signature",
    status: "planned",
    scope: "offchain",
    standard: "TOMAN profile not yet specified"
  },
  "ML-KEM-768": {
    kind: "key_encapsulation",
    status: "planned",
    scope: "offchain",
    standard: "NIST FIPS 203"
  }
} as const;

export type CryptoAlgorithmId = keyof typeof CRYPTO_ALGORITHMS;
export type ActiveSignatureAlgorithm = "ECDSA-P256-SHA256";

export interface VersionedSignatureEnvelopeV1 {
  version: 1;
  algorithm: ActiveSignatureAlgorithm;
  keyId: string;
  signature: string;
  payloadDigest: string;
  signedAt: string;
}

const envelopeSchema = z.object({
  version: z.literal(1),
  algorithm: z.literal("ECDSA-P256-SHA256"),
  keyId: z.string().regex(/^[0-9a-f]{64}$/),
  signature: z.string().min(1).max(16_384),
  payloadDigest: z.string().regex(/^[0-9a-f]{64}$/),
  signedAt: z.string().datetime({ offset: true })
}).strict();

/** Returns metadata only; planned algorithms are never treated as implemented. */
export function getCryptoAlgorithm(id: string) {
  if (!Object.prototype.hasOwnProperty.call(CRYPTO_ALGORITHMS, id)) return undefined;
  return CRYPTO_ALGORITHMS[id as CryptoAlgorithmId];
}

/** SHA-256 payload binding shared by future signature adapters. */
export function digestSignedPayload(payload: Uint8Array | string): string {
  return createHash("sha256").update(payload).digest("hex");
}

/**
 * Validate the common, versioned metadata envelope.
 * Only the currently deployed off-chain algorithm is accepted in V1.
 */
export function parseSignatureEnvelopeV1(input: unknown): VersionedSignatureEnvelopeV1 {
  return envelopeSchema.parse(input);
}

/** Build envelope metadata after the existing signer has produced its signature. */
export function createSignatureEnvelopeV1(input: {
  keyId: string;
  signature: string;
  payload: Uint8Array | string;
  signedAt?: string;
}): VersionedSignatureEnvelopeV1 {
  const candidate = {
    version: 1 as const,
    algorithm: "ECDSA-P256-SHA256" as const,
    keyId: input.keyId,
    signature: input.signature,
    payloadDigest: digestSignedPayload(input.payload),
    signedAt: input.signedAt ?? new Date().toISOString()
  };
  return parseSignatureEnvelopeV1(candidate);
}
