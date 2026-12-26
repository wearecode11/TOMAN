import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { Principal } from "./types.ts";

export class AuthenticationError extends Error {
  constructor(message = "UNAUTHORIZED") { super(message); this.name = "AuthenticationError"; }
}

export interface AuthConfig {
  nodeEnv: string;
  devToken: string;
  devTenantId: string;
  devSubject: string;
  devScopes: string[];
  devRoles: string[];
  jwksUrl: string;
  issuer: string;
  audience: string;
  maxTokenAgeSeconds: number;
}

export function readAuthConfig(env: NodeJS.ProcessEnv): AuthConfig {
  const maxTokenAgeSeconds = Number(env.AGENT_TOKEN_MAX_AGE_SECONDS ?? "3600");
  if (!Number.isSafeInteger(maxTokenAgeSeconds) || maxTokenAgeSeconds < 60 || maxTokenAgeSeconds > 86_400) {
    throw new Error("AGENT_TOKEN_MAX_AGE_SECONDS must be an integer between 60 and 86400");
  }
  return {
    nodeEnv: env.NODE_ENV ?? "development",
    devToken: env.AGENT_DEV_BEARER_TOKEN ?? "",
    devTenantId: env.AGENT_DEV_TENANT_ID ?? "local-development",
    devSubject: env.AGENT_DEV_SUBJECT ?? "local-user",
    devScopes: (env.AGENT_DEV_SCOPES ?? "agent:chat agent:read logistics:read logistics:write commerce:request legal:read legal:sources:write legal:sources:verify contracts:draft actions:request approval:read approval:decide tax:read commerce:read logistics:read disputes:read admin:read mcp:read mcp:call a2a:read a2a:delegate a2a:cancel documents:draft artifacts:read attachments:read attachments:write organizations:create organizations:read organizations:members:write organizations:shipments:share fleet:read fleet:write fleet:driver:write logistics:driver:write carrier:webhooks:review").split(/\s+/).filter(Boolean),
    devRoles: (env.AGENT_DEV_ROLES ?? "user legal_editor").split(/\s+/).filter(Boolean),
    jwksUrl: env.AGENT_JWKS_URL ?? "",
    issuer: env.AGENT_TOKEN_ISSUER ?? "",
    audience: env.AGENT_TOKEN_AUDIENCE ?? "",
    maxTokenAgeSeconds
  };
}

function claimList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string") return value.split(/\s+/).filter(Boolean);
  return [];
}

export class TokenAuthenticator {
  private readonly config: AuthConfig;
  private readonly jwks?: ReturnType<typeof createRemoteJWKSet>;

  constructor(config: AuthConfig) {
    this.config = config;
    if (config.jwksUrl) {
      const url = new URL(config.jwksUrl);
      if (url.protocol !== "https:" && config.nodeEnv === "production") {
        throw new Error("AGENT_JWKS_URL must use HTTPS in production");
      }
      this.jwks = createRemoteJWKSet(url);
    }
    if (config.nodeEnv === "production" && (!this.jwks || !config.issuer || !config.audience)) {
      throw new Error("Production requires AGENT_JWKS_URL, AGENT_TOKEN_ISSUER and AGENT_TOKEN_AUDIENCE");
    }
    if (config.nodeEnv === "production" && config.devToken) {
      throw new Error("AGENT_DEV_BEARER_TOKEN is forbidden in production");
    }
  }

  async authenticateHeader(header: string | undefined): Promise<Principal> {
    if (!header?.startsWith("Bearer ")) throw new AuthenticationError();
    const token = header.slice(7).trim();
    if (!token) throw new AuthenticationError();

    if (this.config.nodeEnv !== "production" && this.config.devToken && token === this.config.devToken) {
      return {
        subject: this.config.devSubject,
        tenantId: this.config.devTenantId,
        scopes: this.config.devScopes,
        roles: this.config.devRoles
      };
    }

    if (!this.jwks) throw new AuthenticationError("TOKEN_VERIFIER_NOT_CONFIGURED");
    try {
      const verified = await jwtVerify(token, this.jwks, {
        issuer: this.config.issuer,
        audience: this.config.audience,
        algorithms: ["RS256", "ES256", "EdDSA"],
        requiredClaims: ["exp", "iat"],
        maxTokenAge: this.config.maxTokenAgeSeconds
      });
      return this.principalFromClaims(verified.payload);
    } catch {
      throw new AuthenticationError();
    }
  }

  private principalFromClaims(payload: JWTPayload): Principal {
    const subject = typeof payload.sub === "string" ? payload.sub : "";
    const tenantId = typeof payload.tenant_id === "string"
      ? payload.tenant_id
      : typeof payload.tenant === "string" ? payload.tenant : "";
    if (!subject || !tenantId || !/^[a-zA-Z0-9._:-]{1,128}$/.test(tenantId)) {
      throw new AuthenticationError("TOKEN_MISSING_REQUIRED_CLAIMS");
    }
    const roles = claimList(payload.roles);
    const scopes = claimList(payload.scope ?? payload.scp);
    return { subject, tenantId, scopes, roles };
  }

}
