import test from "node:test";
import assert from "node:assert/strict";
import { readAuthConfig, TokenAuthenticator, AuthenticationError } from "../src/auth.ts";

test("development token returns the configured tenant, user and scoped permissions", async () => {
  const env = {
    NODE_ENV: "development",
    AGENT_DEV_BEARER_TOKEN: "local-only-secret",
    AGENT_DEV_TENANT_ID: "tenant-a",
    AGENT_DEV_SUBJECT: "user-1"
  } as NodeJS.ProcessEnv;
  const config = readAuthConfig(env);
  const auth = new TokenAuthenticator(config);
  const principal = await auth.authenticateHeader("Bearer local-only-secret");
  assert.equal(principal.tenantId, "tenant-a");
  assert.equal(principal.subject, "user-1");
  assert.ok(principal.scopes.includes("contracts:draft"));
  await assert.rejects(() => auth.authenticateHeader("Bearer wrong"), AuthenticationError);
});

test("production rejects development bearer tokens and missing JWKS configuration", () => {
  const config = readAuthConfig({
    NODE_ENV: "production",
    AGENT_DEV_BEARER_TOKEN: "should-not-exist"
  } as NodeJS.ProcessEnv);
  assert.throws(() => new TokenAuthenticator(config), /Production requires/);

  const withJwksButDevToken = readAuthConfig({
    NODE_ENV: "production",
    AGENT_JWKS_URL: "https://identity.example/.well-known/jwks.json",
    AGENT_TOKEN_ISSUER: "https://identity.example/",
    AGENT_TOKEN_AUDIENCE: "toman-agent",
    AGENT_DEV_BEARER_TOKEN: "forbidden"
  } as NodeJS.ProcessEnv);
  assert.throws(() => new TokenAuthenticator(withJwksButDevToken), /forbidden in production/);
});

test("invalid non-HTTPS production JWKS endpoint is rejected", () => {
  const config = readAuthConfig({
    NODE_ENV: "production",
    AGENT_JWKS_URL: "http://identity.example/jwks",
    AGENT_TOKEN_ISSUER: "https://identity.example/",
    AGENT_TOKEN_AUDIENCE: "toman-agent"
  } as NodeJS.ProcessEnv);
  assert.throws(() => new TokenAuthenticator(config), /must use HTTPS/);
});
