
import { recoverAddress } from "viem";
import { GatewayError, type AttestationEncoder, type AttestationPayload, type AuditSink, type ConsentService, type EncryptedEvidenceStore, type EvidenceCipher, type IdempotencyStore, type OracleRequest, type OracleSigner, type PolicyRegistry, type ProviderAdapter, type RateLimiter, type SignedAttestation } from "./types.ts";

const stableJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
};
export interface GatewayDependencies {
  policies: PolicyRegistry; consent: ConsentService; providers: readonly ProviderAdapter[];
  cipher: EvidenceCipher; evidence: EncryptedEvidenceStore; encoder: AttestationEncoder;
  signers: readonly OracleSigner[]; rateLimiter: RateLimiter; idempotency: IdempotencyStore;
  audit: AuditSink; now?: () => number;
}
export class OracleGateway {
  private readonly now: () => number;
  private readonly providers: Map<string, ProviderAdapter>;
  private readonly deps: GatewayDependencies;
  constructor(deps: GatewayDependencies) {
    this.deps = deps;
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    this.providers = new Map(deps.providers.map((p) => [p.providerId, p]));
    if (this.providers.size !== deps.providers.length) throw new GatewayError("DUPLICATE_PROVIDER", "Provider IDs must be unique");
    const addresses = deps.signers.map((s) => s.address.toLowerCase());
    if (deps.signers.some((s) => !/^0x[0-9a-fA-F]{40}$/.test(s.address))) {
      throw new GatewayError("INVALID_SIGNER", "Signer addresses must be valid EVM addresses");
    }
    if (new Set(addresses).size !== addresses.length) throw new GatewayError("DUPLICATE_SIGNER", "Signer addresses must be unique");
  }
  async issue(request: OracleRequest): Promise<SignedAttestation> {
    this.validateRequest(request);
    return this.deps.idempotency.run(request.requestId, async () => {
      const now = this.now();
      const auditBase = { requestId: request.requestId, subjectCommitment: request.subjectCommitment, claimType: request.claimType, at: now };
      try {
        if (!(await this.deps.rateLimiter.consume(request.requester))) throw new GatewayError("RATE_LIMITED", "Request rate limit exceeded");
        const policy = await this.deps.policies.get(request.claimType);
        if (!policy?.enabled || !Number.isSafeInteger(policy.maxLifetimeSeconds) || policy.maxLifetimeSeconds <= 0 ||
            !Number.isSafeInteger(policy.quorum) || policy.quorum < 1 || policy.quorum > 16 ||
            policy.requiredProviders.length < policy.quorum || policy.authorizedSigners.length < policy.quorum ||
            policy.authorizedSigners.length > 16 || new Set(policy.authorizedSigners.map((address) => address.toLowerCase())).size !== policy.authorizedSigners.length ||
            policy.authorizedSigners.some((address) => !/^0x[0-9a-fA-F]{40}$/.test(address))) {
          throw new GatewayError("CLAIM_POLICY_UNAVAILABLE", "Claim policy or signer quorum is disabled or invalid");
        }
        if (policy.consentRequired) {
          if (!request.consentId) throw new GatewayError("CONSENT_REQUIRED", "Explicit consent is required");
          const grant = await this.deps.consent.authorize({ consentId: request.consentId, subjectCommitment: request.subjectCommitment,
            requester: request.requester, purposeHash: request.purposeHash, scopes: request.scopes, now });
          if (grant.consentId !== request.consentId || grant.subjectCommitment !== request.subjectCommitment ||
              grant.requester.toLowerCase() !== request.requester.toLowerCase() || grant.purposeHash !== request.purposeHash ||
              grant.expiresAt <= now || grant.remainingUses < 1 || grant.scopesHash !== await this.deps.encoder.hashScopes(request.scopes) || grant.scopes.length !== request.scopes.length ||
              grant.scopes.some((scope, index) => scope !== request.scopes[index])) {
            throw new GatewayError("CONSENT_BINDING_MISMATCH", "Consent preflight does not match the requested subject, requester, purpose, scopes, or available uses");
          }
        } else if (request.consentId) {
          throw new GatewayError("UNEXPECTED_CONSENT", "Consent ID supplied for a claim that does not use consent");
        }
        const providerIds = [...new Set(policy.requiredProviders)];
        if (providerIds.length !== policy.requiredProviders.length) throw new GatewayError("INVALID_PROVIDER_POLICY", "Provider IDs must be unique");
        const adapters = providerIds.map((id) => {
          const adapter = this.providers.get(id);
          if (!adapter) throw new GatewayError("PROVIDER_UNAVAILABLE", "A required provider is not configured");
          return adapter;
        });
        const results = await Promise.all(adapters.map((adapter) => adapter.fetch(request)));
        for (let i = 0; i < results.length; i++) {
          const result = results[i]!;
          if (result.providerId !== adapters[i]!.providerId || !result.issuerId ||
              !Number.isSafeInteger(result.schemaVersion) || result.schemaVersion < 1 ||
              !Number.isSafeInteger(result.issuedAt) || !Number.isSafeInteger(result.expiresAt) ||
              result.issuedAt > now || result.expiresAt <= now || result.expiresAt <= result.issuedAt ||
              result.expiresAt - result.issuedAt > policy.maxLifetimeSeconds || result.evidence.length === 0) {
            throw new GatewayError("INVALID_PROVIDER_RESPONSE", "Provider response failed validation");
          }
        }
        const valueHashes = await Promise.all(results.map((r) => this.deps.encoder.hashClaimValue(r.claimValue)));
        if (new Set(valueHashes).size !== 1) throw new GatewayError("SOURCE_CONFLICT", "Independent providers returned conflicting claim values");
        const issuerIds = [...new Set(results.map((r) => r.issuerId))];
        if (issuerIds.length < policy.quorum || issuerIds.length !== results.length) {
          throw new GatewayError("INSUFFICIENT_INDEPENDENT_SOURCES", "Required independent issuer quorum was not met");
        }
        const issuedAt = Math.max(...results.map((r) => r.issuedAt));
        const expiresAt = Math.min(...results.map((r) => r.expiresAt), issuedAt + policy.maxLifetimeSeconds);
        if (expiresAt <= now || expiresAt <= issuedAt) throw new GatewayError("ATTESTATION_EXPIRED", "No valid common freshness window remains");
        const evidenceDigests: `0x${string}`[] = [];
        for (const result of results) {
          const ciphertext = await this.deps.cipher.encrypt(result.evidence, {
            requestId: request.requestId, subjectCommitment: request.subjectCommitment, providerId: result.providerId,
          });
          const evidenceHash = await this.deps.encoder.hashEvidenceBytes(ciphertext);
          await this.deps.evidence.put({ requestId: request.requestId, providerId: result.providerId, ciphertext, ciphertextHash: evidenceHash, expiresAt });
          evidenceDigests.push(evidenceHash);
        }
        const payload: AttestationPayload = {
          attestationId: await this.deps.encoder.createAttestationId(),
          subjectCommitment: request.subjectCommitment,
          claimType: request.claimType,
          claimValueHash: valueHashes[0]!,
          purposeHash: request.purposeHash,
          scopesHash: await this.deps.encoder.hashScopes(request.scopes),
          consentId: request.consentId ?? `0x${"0".repeat(64)}`,
          issuedAt, expiresAt,
          nonce: await this.deps.encoder.nextNonce(request.subjectCommitment, request.claimType),
          evidenceHash: await this.deps.encoder.hashEvidenceDigests(evidenceDigests),
          schemaVersion: Math.min(...results.map((r) => r.schemaVersion)),
        };
        if (!/^0x[0-9a-fA-F]{64}$/.test(payload.attestationId) || !/^0x[0-9a-fA-F]{64}$/.test(payload.scopesHash) ||
            typeof payload.nonce !== "bigint" || payload.nonce < 0n || payload.nonce > 18_446_744_073_709_551_615n ||
            !Number.isSafeInteger(payload.schemaVersion) || payload.schemaVersion > 4_294_967_295) {
          throw new GatewayError("INVALID_ATTESTATION_ENCODING", "Encoder returned invalid EVM field values");
        }
        const digest = await this.deps.encoder.digest(payload);
        const configuredSigners = new Map(this.deps.signers.map((signer) => [signer.address.toLowerCase(), signer]));
        const availableSigners = policy.authorizedSigners
          .map((address) => configuredSigners.get(address.toLowerCase()))
          .filter((signer): signer is OracleSigner => signer !== undefined)
          .sort((a, b) => a.address.toLowerCase().localeCompare(b.address.toLowerCase()));
        if (availableSigners.length < policy.quorum) {
          throw new GatewayError("SIGNER_QUORUM_UNAVAILABLE", "Configured claim signers cannot satisfy the required quorum");
        }
        if (new Set(availableSigners.map((signer) => signer.address.toLowerCase())).size !== availableSigners.length) {
          throw new GatewayError("INVALID_SIGNER_POLICY", "Required signer addresses must be unique");
        }

        // Try every authorized signer. One unavailable HSM/KMS endpoint must not defeat
        // an otherwise satisfiable quorum. Never return an unchecked signer response.
        const signerAttempts = await Promise.allSettled(availableSigners.map(async (signer) => {
          const signature = await signer.signDigest(digest);
          if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) {
            throw new GatewayError("INVALID_SIGNATURE", "Signer returned a malformed recoverable ECDSA signature");
          }
          const recovered = await recoverAddress({ hash: digest, signature });
          if (recovered.toLowerCase() !== signer.address.toLowerCase()) {
            throw new GatewayError("SIGNER_IDENTITY_MISMATCH", "Signer response does not recover the configured EVM address");
          }
          return { signer: signer.address, signature };
        }));
        const successfulSignatures = signerAttempts
          .filter((entry): entry is PromiseFulfilledResult<{ signer: string; signature: `0x${string}` }> => entry.status === "fulfilled")
          .map((entry) => entry.value)
          .sort((a, b) => a.signer.toLowerCase().localeCompare(b.signer.toLowerCase()));
        if (successfulSignatures.length < policy.quorum) {
          throw new GatewayError(
            "SIGNER_QUORUM_UNAVAILABLE",
            `only ${successfulSignatures.length} authorized signers returned valid signatures; ${policy.quorum} required`,
          );
        }
        const signatures = successfulSignatures.slice(0, policy.quorum);
        await this.deps.audit.append({ ...auditBase, event: "attestation.issued", providerIds, outcome: "accepted" });
        return { payload, digest, signatures };
      } catch (error) {
        const code = error instanceof GatewayError ? error.code : "UPSTREAM_FAILURE";
        await this.deps.audit.append({ ...auditBase, event: "attestation.rejected", outcome: "rejected", reasonCode: code });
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
        !/^0x[0-9a-fA-F]{40}$/.test(request.requester) ||
        request.scopes.length === 0 || request.scopes.length > 32 ||
        new Set(request.scopes).size !== request.scopes.length ||
        request.scopes.some((scope) => !/^[a-zA-Z0-9:_-]{1,64}$/.test(scope)) ||
        (request.consentId !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(request.consentId))) {
      throw new GatewayError("INVALID_REQUEST", "Oracle request is malformed");
    }
  }
}
