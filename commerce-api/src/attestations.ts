import { getAddress, isAddress, verifyTypedData, type Address, type Hex } from "viem";

export const deliveryAttestationTypes = {
  DeliveryAttestation: [
    { name: "tradeId", type: "uint256" },
    { name: "milestoneId", type: "uint256" },
    { name: "evidenceHash", type: "bytes32" },
    { name: "deliveredAt", type: "uint64" },
    { name: "validUntil", type: "uint64" }
  ]
} as const;

export interface DeliveryProof {
  tradeId: bigint;
  milestoneId: bigint;
  evidenceHash: Hex;
  deliveredAt: bigint;
  validUntil: bigint;
  signature: Hex;
}

export function assertAddress(value: string, field: string): Address {
  if (!isAddress(value)) throw new Error("INVALID_" + field.toUpperCase());
  return getAddress(value);
}

export async function verifyDeliveryProof(input: {
  chainId: number;
  escrow: Address;
  expectedAttestor: Address;
  proof: DeliveryProof;
  nowSeconds?: bigint;
}): Promise<{ valid: true; signer: Address }> {
  const proof = input.proof;
  const now = input.nowSeconds ?? BigInt(Math.floor(Date.now() / 1000));
  if (proof.deliveredAt > now) throw new Error("DELIVERY_ATTESTATION_FROM_FUTURE");
  if (now - proof.deliveredAt > 30n * 24n * 60n * 60n) throw new Error("DELIVERY_ATTESTATION_STALE");
  if (proof.validUntil < now || proof.validUntil > now + 7n * 24n * 60n * 60n) {
    throw new Error("DELIVERY_ATTESTATION_EXPIRED");
  }
  const valid = await verifyTypedData({
    address: input.expectedAttestor,
    domain: {
      name: "TOMAN Trade Escrow",
      version: "1",
      chainId: input.chainId,
      verifyingContract: input.escrow
    },
    types: deliveryAttestationTypes,
    primaryType: "DeliveryAttestation",
    message: {
      tradeId: proof.tradeId,
      milestoneId: proof.milestoneId,
      evidenceHash: proof.evidenceHash,
      deliveredAt: proof.deliveredAt,
      validUntil: proof.validUntil
    },
    signature: proof.signature
  });
  if (!valid) throw new Error("INVALID_DELIVERY_ATTESTATION");
  return { valid: true, signer: input.expectedAttestor };
}

export const deliveryReviewTypes = {
  DeliveryReview: [
    { name: "tradeId", type: "uint256" },
    { name: "milestoneId", type: "uint256" },
    { name: "evidenceHash", type: "bytes32" },
    { name: "attestationDigest", type: "bytes32" },
    { name: "reviewer", type: "address" },
    { name: "deliveredAt", type: "uint64" },
    { name: "validUntil", type: "uint64" }
  ]
} as const;

export interface DeliveryReviewerSignature {
  reviewer: Address;
  signature: Hex;
}

export async function verifyDeliveryReviews(input: {
  chainId: number;
  escrow: Address;
  proof: DeliveryProof;
  attestationDigest: Hex;
  allowedReviewers: readonly Address[];
  quorum: number;
  reviews: readonly DeliveryReviewerSignature[];
}): Promise<{ valid: true; reviewers: Address[] }> {
  if (
    !Number.isSafeInteger(input.quorum) || input.quorum < 1 ||
    input.quorum > input.allowedReviewers.length ||
    input.allowedReviewers.length < 1 || input.allowedReviewers.length > 5
  ) throw new Error("INVALID_DELIVERY_REVIEW_CONFIGURATION");

  const allowed = new Set(input.allowedReviewers.map((reviewer) => getAddress(reviewer).toLowerCase()));
  if (allowed.size !== input.allowedReviewers.length) {
    throw new Error("INVALID_DELIVERY_REVIEW_CONFIGURATION");
  }
  if (input.reviews.length < input.quorum || input.reviews.length > input.allowedReviewers.length) {
    throw new Error("DELIVERY_REVIEW_QUORUM_NOT_MET");
  }

  const seen = new Set<string>();
  const verified: Address[] = [];
  for (const review of input.reviews) {
    const reviewer = assertAddress(review.reviewer, "delivery_reviewer");
    const normalized = reviewer.toLowerCase();
    if (!allowed.has(normalized)) throw new Error("DELIVERY_REVIEWER_NOT_CONFIGURED");
    if (seen.has(normalized)) throw new Error("DUPLICATE_DELIVERY_REVIEWER");
    if (!/^0x[a-fA-F0-9]{130}$/.test(review.signature)) {
      throw new Error("INVALID_DELIVERY_REVIEW_SIGNATURE");
    }
    const valid = await verifyTypedData({
      address: reviewer,
      domain: {
        name: "TOMAN Trade Escrow",
        version: "1",
        chainId: input.chainId,
        verifyingContract: input.escrow
      },
      types: deliveryReviewTypes,
      primaryType: "DeliveryReview",
      message: {
        tradeId: input.proof.tradeId,
        milestoneId: input.proof.milestoneId,
        evidenceHash: input.proof.evidenceHash,
        attestationDigest: input.attestationDigest,
        reviewer,
        deliveredAt: input.proof.deliveredAt,
        validUntil: input.proof.validUntil
      },
      signature: review.signature
    });
    if (!valid) throw new Error("INVALID_DELIVERY_REVIEW_SIGNATURE");
    seen.add(normalized);
    verified.push(reviewer);
  }
  if (verified.length < input.quorum) throw new Error("DELIVERY_REVIEW_QUORUM_NOT_MET");
  return { valid: true, reviewers: verified };
}
