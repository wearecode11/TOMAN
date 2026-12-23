export type Hex = `0x${string}`;

export interface OracleRequest {
  requestId: string;
  subjectCommitment: Hex;
  requester: string;
  purposeHash: Hex;
  claimType: Hex;
  scopes: readonly string[];
  consentId?: Hex;
}
export interface ConsentGrant {
  consentId: Hex; subjectCommitment: Hex; requester: string; purposeHash: Hex;
  scopes: readonly string[]; scopesHash: Hex; expiresAt: number; remainingUses: number;
}
export interface ConsentService {
  /** Read-only preflight; AttestationVerifier.consumeConsent is the sole authoritative on-chain use consumption. */
  authorize(input: { consentId: Hex; subjectCommitment: Hex; requester: string; purposeHash: Hex; scopes: readonly string[]; now: number }): Promise<ConsentGrant>;
}
export interface ProviderResult {
  providerId: string; issuerId: string; claimValue: unknown; evidence: Uint8Array;
  issuedAt: number; expiresAt: number; schemaVersion: number;
}
export interface ProviderAdapter { readonly providerId: string; fetch(input: OracleRequest): Promise<ProviderResult>; }
export interface ClaimPolicy {
  enabled: boolean; consentRequired: boolean; maxLifetimeSeconds: number; quorum: number;
  /** Signer addresses authorized for this claim; any configured subset may satisfy the quorum in OracleRegistry. */
  authorizedSigners: readonly string[];
  /** Must be independently operated legal/data sources, not multiple keys of one provider. */
  requiredProviders: readonly string[];
}
export interface PolicyRegistry { get(claimType: Hex): Promise<ClaimPolicy | undefined>; }
export interface EvidenceCipher {
  encrypt(plaintext: Uint8Array, context: { requestId: string; subjectCommitment: Hex; providerId: string }): Promise<Uint8Array>;
}
export interface EncryptedEvidenceStore {
  put(input: { requestId: string; providerId: string; ciphertext: Uint8Array; ciphertextHash: Hex; expiresAt: number }): Promise<void>;
}

/** Exact field set and integer widths of AttestationVerifier.sol's EIP-712 Attestation struct. */
export interface AttestationPayload {
  attestationId: Hex;
  subjectCommitment: Hex;
  claimType: Hex;
  claimValueHash: Hex;
  purposeHash: Hex;
  scopesHash: Hex;
  consentId: Hex;
  issuedAt: number;
  expiresAt: number;
  nonce: bigint;
  evidenceHash: Hex;
  schemaVersion: number;
}
export interface AttestationEncoder {
  /** Must use keccak256(abi.encode(scopes)) to match ConsentRegistry scopesHash. */
  hashScopes(scopes: readonly string[]): Promise<Hex>;
  hashClaimValue(value: unknown): Promise<Hex>;
  hashEvidenceBytes(ciphertext: Uint8Array): Promise<Hex>;
  hashEvidenceDigests(digests: readonly Hex[]): Promise<Hex>;
  createAttestationId(): Promise<Hex>;
  /** Durable nonce allocator coordinated with subject+claim nonce consumption on-chain. */
  nextNonce(subjectCommitment: Hex, claimType: Hex): Promise<bigint>;
  /** Exact domain: TOMAN Attestation Verifier / 1 / chainId / verifier address. */
  digest(payload: AttestationPayload): Promise<Hex>;
}
export interface OracleSigner { readonly address: string; signDigest(digest: Hex): Promise<Hex>; }
export interface RateLimiter { consume(key: string): Promise<boolean>; }
export interface IdempotencyStore { run<T>(key: string, operation: () => Promise<T>): Promise<T>; }
export interface AuditSink {
  append(event: { event: string; requestId: string; subjectCommitment: Hex; claimType: Hex; providerIds?: readonly string[]; outcome: "accepted" | "rejected"; reasonCode?: string; at: number }): Promise<void>;
}
export interface SignedAttestation {
  payload: AttestationPayload;
  digest: Hex;
  /** Sorted ascending by address; required by OracleRegistry.verifyQuorum. */
  signatures: readonly { signer: string; signature: Hex }[];
}
export class GatewayError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; this.name = "GatewayError"; }
}
