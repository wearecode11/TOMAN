import { createHash } from "node:crypto";
import {
  GatewayError,
  type AttestationEncoder,
  type AttestationPayload,
  type AuditSink,
  type ConsentService,
  type EncryptedEvidenceStore,
  type EvidenceCipher,
  type IdempotencyStore,
  type OracleRequest,
  type OracleSigner,
  type PolicyRegistry,
  type ProviderAdapter,
  type RateLimiter,
  type SignedAttestation,
} from "./types.js";

const sha256 = (value: Uint8Array | string): `0x${string}` =>
  `0x${createHash("sha256").update(value).digest("hex")}`;

const stableJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
};

export interface GatewayDependencies {
  policies: PolicyRegistry;
  consent: ConsentService;
  providers: readonly ProviderAdapter[];
  cipher: EvidenceCipher;
  evidence: EncryptedEvidenceStore;
  encoder: AttestationEncoder;
  signers: readonly OracleSigner[];
  rateLimiter: RateLimiter;
  idempotency: IdempotencyStore;
  audit: AuditSink;
  now?: () => number;
}

export class OracleGateway {
  private readonly now: () => number;
  private readonly providers: Map<string, ProviderAdapter>;

  constructor(private readonly deps: GatewayDependencies) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    this.providers = new Map(deps.providers.map((provider) => [provider.providerId, provider]));
    if (this.providers.size !== deps.providers.length) {
      throw new GatewayError("DUPLICATE_PROVIDER", "Provider IDs must be unique");
    }
    const signerAddresses = deps.signers.map((signer) => signer.address.toLowerCase());
    if (new Set(signerAddresses).size !== signerAddresses.length) {
      throw new GatewayError("DUPLICATE_SIGNER", "Signer addresses must be unique");
    }
  }

  async issue(request: OracleRequest): Promise<SignedAttestation> {
    this.validateRequest(request);
    return this.deps.idempotency.run(request.requestId, async () => {
      const now = this.now();
      const auditBase = {
        requestId: request.requestId,
        subjectCommitment: request.subjectCommitment,
        claimType: request.claimType,
        at: now,
      };

      try {
        if (!(await this.deps.rateLimiter.consume(request.requester))) {
          throw new GatewayError("RATE_LIMITED", "Request rate limit exceeded");
        }

        const policy = await this.deps.policies.get(request.claimType);
        if (!policy?.enabled || policy.maxLifetimeSeconds <= 0 ||
            !Number.isSafeInteger(policy.maxLifetimeSeconds) || policy.quorum < 1 ||
            policy.requiredProviders.length < policy.quorum) {
          throw new GatewayError("CLAIM_POLICY_UNAVAILABLE", "Claim policy is disabled or invalid");
        }

        if (policy.consentRequired) {
          if (!request.consentId) throw new GatewayError("CONSENT_REQUIRED", "Explicit consent is required");
          await this.deps.consent.consume({
            consentId: request.consentId,
            subjectCommitment: request.subjectCommitment,
            requester: request.requester,
            purposeHash: request.purposeHash,
            scopes: request.scopes,
            now,
          });
        }

        const providerIds = [...new Set(policy.requiredProviders)];
        if (providerIds.length !== policy.requiredProviders.length) {
          throw new GatewayError("INVALID_PROVIDER_POLICY", "Provider IDs must be unique");
        }
        const adapters = providerIds.map((id) => {
          const adapter = this.providers.get(id);
          if (!adapter) throw new GatewayError("PROVIDER_UNAVAILABLE", "A required provider is not configured");
          return adapter;
        });

        const results = await Promise.all(adapters.map((adapter) => adapter.fetch(request)));
        for (const result of results) {
          if (result.providerId !== adapters.find((a) => a.providerId === result.providerId)?.providerId ||
              !Number.isSafeInteger(result.schemaVersion) || result.schemaVersion < 1 ||
              !Number.isSafeInteger(result.issuedAt) || !Number.isSafeInteger(result.expiresAt) ||
              result.issuedAt > now || result.expiresAt <= now ||
              result.expiresAt - result.issuedAt > policy.maxLifetimeSeconds ||
              result.evidence.length === 0) {
            throw new GatewayError("INVALID_PROVIDER_RESPONSE", "Provider response failed validation");
          }
        }

        const valueHashes = new Set(results.map((result) => sha256(stableJson(result.claimValue))));
        if (valueHashes.size !== 1) {
          throw new GatewayError("SOURCE_CONFLICT", "Independent providers returned conflicting claim values");
        }
        const issuerIds = [...new Set(results.map((result) => result.issuerId))];
        if (issuerIds.length < policy.quorum || issuerIds.length !== results.length) {
          throw new GatewayError("INSUFFICIENT_INDEPENDENT_SOURCES", "Required independent issuer quorum was not met");
        }

        const issuedAt = Math.max(...results.map((result) => result.issuedAt));
        const expiresAt = Math.min(
          ...results.map((result) => result.expiresAt),
          issuedAt + policy.maxLifetimeSeconds,
        );
        if (expiresAt <= now || expiresAt <= issuedAt) {
          throw new GatewayError("ATTESTATION_EXPIRED", "No valid common freshness window remains");
        }

        const evidenceHashes: string[] = [];
        for (const result of results) {
          const ciphertext = await this.deps.cipher.encrypt(result.evidence, {
            requestId: request.requestId,
            subjectCommitment: request.subjectCommitment,
            providerId: result.providerId,
          });
          const evidenceHash = sha256(ciphertext);
          await this.deps.evidence.put({
            requestId: request.requestId,
            providerId: result.providerId,
            ciphertext,
            sha256: evidenceHash,
            expiresAt,
          });
          evidenceHashes.push(evidenceHash);
        }

        const payload: AttestationPayload = {
          requestId: request.requestId,
          subjectCommitment: request.subjectCommitment,
          requester: request.requester,
          purposeHash: request.purposeHash,
          claimType: request.claimType,
          claimValueHash: [...valueHashes][0] as `0x${string}`,
          issuerSetHash: sha256([...issuerIds].sort().join("|")),
          evidenceHash: sha256([...evidenceHashes].sort().join("|")),
          issuedAt,
          expiresAt,
          schemaVersion: Math.min(...results.map((result) => result.schemaVersion)),
        };

        const digest = await this.deps.encoder.digest(payload);
        const signatures = await Promise.all(this.deps.signers.map(async (signer) => ({
          signer: signer.address,
          signature: await signer.signDigest(digest),
        })));
        if (signatures.length < policy.quorum) {
          throw new GatewayError("SIGNER_QUORUM_UNAVAILABLE", "Oracle signing quorum is unavailable");
        }

        await this.deps.audit.append({
          ...auditBase,
          event: "attestation.issued",
          providerIds,
          outcome: "accepted",
        });
        return { payload, digest, signatures };
      } catch (error) {
        const code = error instanceof GatewayError ? error.code : "UPSTREAM_FAILURE";
        await this.deps.audit.append({
          ...auditBase,
          event: "attestation.rejected",
          outcome: "rejected",
          reasonCode: code,
        });
        if (error instanceof GatewayError) throw error;
        throw new GatewayError("UPSTREAM_FAILURE", "Oracle request could not be completed");
      }
    });
  }

  private validateRequest(request: OracleRequest): void {
    if (!/^[a-zA-Z0-9._:-]{8,128}$/.test(request.requestId) ||
        !/^0x[0-9a-fA-F]{64}$/.test(request.subjectCommitment) ||
        !/^0x[0-9a-fA-F]{64}$/.test(request.purposeHash) ||
        !/^0x[0-9a-fA-F]{64}$/.test(request.claimType) ||
        !request.requester || request.requester.length > 128 ||
        request.scopes.length === 0 || request.scopes.length > 32 ||
        request.scopes.some((scope) => !/^[a-zA-Z0-9:_-]{1,64}$/.test(scope))) {
      throw new GatewayError("INVALID_REQUEST", "Oracle request is malformed");
    }
  }
}
