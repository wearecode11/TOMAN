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
  if (proof.validUntil < now || proof.validUntil > proof.deliveredAt + 7n * 24n * 60n * 60n) {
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
