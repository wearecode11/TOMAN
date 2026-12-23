import { encodeAbiParameters, keccak256, type Address, type PublicClient } from "viem";
import type { Hex } from "./types.ts";
import type { NonceSource } from "./eip712.ts";

const NONCE_ABI = [{
  type: "function",
  name: "usedNonce",
  stateMutability: "view",
  inputs: [{ name: "subjectAndClaim", type: "bytes32" }, { name: "nonce", type: "uint64" }],
  outputs: [{ name: "", type: "bool" }],
}] as const;

export interface NonceReservationStore {
  /**
   * Atomically reserve the next candidate for this key across all Gateway instances.
   * It must persist the cursor and retry candidates for which isAlreadyUsed returns true.
   */
  reserveNext(key: string, isAlreadyUsed: (candidate: bigint) => Promise<boolean>): Promise<bigint>;
}

export class VerifierNonceSource implements NonceSource {
  private readonly publicClient: PublicClient;
  private readonly verifierAddress: Address;
  private readonly reservations: NonceReservationStore;

  constructor(publicClient: PublicClient, verifierAddress: Address, reservations: NonceReservationStore) {
    this.publicClient = publicClient;
    this.verifierAddress = verifierAddress;
    this.reservations = reservations;
  }

  async next(subjectCommitment: Hex, claimType: Hex): Promise<bigint> {
    const chainId = await this.publicClient.getChainId();
    const subjectAndClaim = keccak256(encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }],
      [subjectCommitment, claimType],
    ));
    const reservationKey = `${chainId}:${this.verifierAddress.toLowerCase()}:${subjectAndClaim}`;
    return this.reservations.reserveNext(reservationKey, async (candidate) => {
      if (candidate < 0n || candidate > 18_446_744_073_709_551_615n) {
        throw new Error("Nonce candidate is outside uint64 range");
      }
      return this.publicClient.readContract({
        address: this.verifierAddress,
        abi: NONCE_ABI,
        functionName: "usedNonce",
        args: [subjectAndClaim, candidate],
      });
    });
  }
}
