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
  consentId: Hex;
  subjectCommitment: Hex;
  requester: string;
  purposeHash: Hex;
  scopes: readonly string[];
  expiresAt: number;
  remainingUses: number;
}

export interface ConsentService {
  /** Must atomically validate and consume one use; reject replay and revoked/expired grants. */
  consume(input: {
    consentId: Hex;
    subjectCommitment: Hex;
    requester: string;
    purposeHash: Hex;
    scopes: readonly string[];
    now: number;
  }): Promise<ConsentGrant>;
}

export interface ProviderResult {
  providerId: string;
  issuerId: string;
  claimValue: unknown;
  evidence: Uint8Array;
  issuedAt: number;
  expiresAt: number;
  schemaVersion: number;
}

export interface ProviderAdapter {
  readonly providerId: string;
  fetch(input: OracleRequest): Promise<ProviderResult>;
}

export interface ClaimPolicy {
  enabled: boolean;
  consentRequired: boolean;
  maxLifetimeSeconds: number;
  quorum: number;
  /** Provider IDs must represent independent legal/data sources, not merely multiple keys. */
  requiredProviders: readonly string[];
}

export interface PolicyRegistry {
  get(claimType: Hex): Promise<ClaimPolicy | undefined>;
}

export interface EvidenceCipher {
  encrypt(plaintext: Uint8Array, context: {
    requestId: string;
    subjectCommitment: Hex;
    providerId: string;
  }): Promise<Uint8Array>;
}

export interface EncryptedEvidenceStore {
  put(input: {
    requestId: string;
    providerId: string;
    ciphertext: Uint8Array;
    sha256: Hex;
    expiresAt: number;
  }): Promise<void>;
}

export interface AttestationPayload {
  requestId: string;
  subjectCommitment: Hex;
  requester: string;
  purposeHash: Hex;
  claimType: Hex;
  claimValueHash: Hex;
  issuerSetHash: Hex;
  evidenceHash: Hex;
  issuedAt: number;
  expiresAt: number;
  schemaVersion: number;
}

export interface AttestationEncoder {
  /** Must implement the exact EIP-712 domain and struct schema used by AttestationVerifier.sol. */
  digest(payload: AttestationPayload): Promise<Hex>;
}

export interface OracleSigner {
  readonly address: string;
  signDigest(digest: Hex): Promise<Hex>;
}

export interface RateLimiter {
  consume(key: string): Promise<boolean>;
}

export interface IdempotencyStore {
  /** Atomically returns a prior result or runs and stores the operation exactly once. */
  run<T>(key: string, operation: () => Promise<T>): Promise<T>;
}

export interface AuditSink {
  append(event: {
    event: string;
    requestId: string;
    subjectCommitment: Hex;
    claimType: Hex;
    providerIds?: readonly string[];
    outcome: "accepted" | "rejected";
    reasonCode?: string;
    at: number;
  }): Promise<void>;
}

export interface SignedAttestation {
  payload: AttestationPayload;
  digest: Hex;
  signatures: readonly { signer: string; signature: Hex }[];
}

export class GatewayError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "GatewayError";
  }
}
