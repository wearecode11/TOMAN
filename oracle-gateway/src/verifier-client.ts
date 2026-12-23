import type { Address, Hex, PublicClient, WalletClient } from "viem";
import type { SignedAttestation } from "./types.ts";

const attestationComponents = [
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
] as const;

export const AttestationVerifierAbi = [
  {
    type: "function", name: "digest", stateMutability: "view",
    inputs: [{ name: "a", type: "tuple", components: attestationComponents }],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    type: "function", name: "verifyAndStore", stateMutability: "nonpayable",
    inputs: [
      { name: "a", type: "tuple", components: attestationComponents },
      { name: "requester", type: "address" },
      { name: "signers", type: "address[]" },
      { name: "signatures", type: "bytes[]" },
    ],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    type: "function", name: "isValid", stateMutability: "view",
    inputs: [
      { name: "attestationId", type: "bytes32" },
      { name: "subjectCommitment", type: "bytes32" },
      { name: "claimType", type: "bytes32" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

type SolidityAttestation = {
  attestationId: Hex;
  subjectCommitment: Hex;
  claimType: Hex;
  claimValueHash: Hex;
  purposeHash: Hex;
  scopesHash: Hex;
  consentId: Hex;
  issuedAt: bigint;
  expiresAt: bigint;
  nonce: bigint;
  evidenceHash: Hex;
  schemaVersion: number;
};

const toSolidityAttestation = (payload: SignedAttestation["payload"]): SolidityAttestation => ({
  ...payload,
  issuedAt: BigInt(payload.issuedAt),
  expiresAt: BigInt(payload.expiresAt),
});

export class AttestationVerifierClient {
  private readonly publicClient: PublicClient;
  private readonly walletClient: WalletClient;
  private readonly verifierAddress: Address;

  constructor(publicClient: PublicClient, walletClient: WalletClient, verifierAddress: Address) {
    this.publicClient = publicClient;
    this.walletClient = walletClient;
    this.verifierAddress = verifierAddress;
  }

  /** Submit only if the deployed verifier independently computes the exact signed digest. */
  async submit(signed: SignedAttestation, requester: Address, quorum: number): Promise<Hex> {
    if (!Number.isSafeInteger(quorum) || quorum < 1 || signed.signatures.length < quorum) {
      throw new Error("Oracle signature quorum is not satisfied");
    }
    const walletAccount = this.walletClient.account;
    if (!walletAccount) throw new Error("A connected requester wallet is required");
    const walletAddress = typeof walletAccount === "string" ? walletAccount : walletAccount.address;
    if (walletAddress.toLowerCase() !== requester.toLowerCase()) {
      throw new Error("Connected wallet must be the attestation requester");
    }
    const chainId = await this.publicClient.getChainId();
    if (this.walletClient.chain && this.walletClient.chain.id !== chainId) {
      throw new Error("Requester wallet and verifier RPC are on different chains");
    }

    const attestation = toSolidityAttestation(signed.payload);
    const onchainDigest = await this.publicClient.readContract({
      address: this.verifierAddress,
      abi: AttestationVerifierAbi,
      functionName: "digest",
      args: [attestation],
    });
    if (onchainDigest.toLowerCase() !== signed.digest.toLowerCase()) {
      throw new Error("EIP-712 digest mismatch: refusing to submit signatures");
    }

    const addresses = signed.signatures.map((entry) => entry.signer.toLowerCase());
    if (addresses.some((address, index) => index > 0 && addresses[index - 1]! >= address)) {
      throw new Error("Signer addresses must be strictly ascending and unique");
    }
    const hash = await this.walletClient.writeContract({
      address: this.verifierAddress,
      abi: AttestationVerifierAbi,
      functionName: "verifyAndStore",
      args: [
        attestation,
        requester,
        signed.signatures.map((entry) => entry.signer as Address),
        signed.signatures.map((entry) => entry.signature),
      ],
      account: requester,
      chain: null,
    });
    return hash;
  }

  async isValid(attestationId: Hex, subjectCommitment: Hex, claimType: Hex): Promise<boolean> {
    return this.publicClient.readContract({
      address: this.verifierAddress,
      abi: AttestationVerifierAbi,
      functionName: "isValid",
      args: [attestationId, subjectCommitment, claimType],
    });
  }
}
