import test from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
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


test("JWT authentication requires exp and iat and enforces the configured maximum token age", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  const keyId = "toman-auth-test-key";
  const issuer = "https://identity.example.test/";
  const audience = "https://agent.example.test";
  const server = createServer((_request, response) => {
    response.writeHead(200, {
      "content-type": "application/json",
      "cache-control": "no-store"
    });
    response.end(JSON.stringify({ keys: [{ ...jwk, kid: keyId, alg: "RS256", use: "sig" }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  try {
    const auth = new TokenAuthenticator(readAuthConfig({
      NODE_ENV: "test",
      AGENT_JWKS_URL: `http://127.0.0.1:${address.port}/jwks`,
      AGENT_TOKEN_ISSUER: issuer,
      AGENT_TOKEN_AUDIENCE: audience,
      AGENT_TOKEN_MAX_AGE_SECONDS: "300"
    } as NodeJS.ProcessEnv));
    const now = Math.floor(Date.now() / 1000);
    const sign = async (claims: { iat?: number; exp?: number }) => {
      let builder = new SignJWT({ tenant_id: "tenant-a", scope: "agent:read" })
        .setProtectedHeader({ alg: "RS256", kid: keyId })
        .setIssuer(issuer)
        .setAudience(audience)
        .setSubject("user-a");
      if (claims.iat !== undefined) builder = builder.setIssuedAt(claims.iat);
      if (claims.exp !== undefined) builder = builder.setExpirationTime(claims.exp);
      return builder.sign(privateKey);
    };

    const valid = await sign({ iat: now, exp: now + 600 });
    const principal = await auth.authenticateHeader(`Bearer ${valid}`);
    assert.equal(principal.subject, "user-a");
    assert.equal(principal.tenantId, "tenant-a");

    const missingExpiry = await sign({ iat: now });
    await assert.rejects(() => auth.authenticateHeader(`Bearer ${missingExpiry}`), AuthenticationError);

    const missingIssuedAt = await sign({ exp: now + 600 });
    await assert.rejects(() => auth.authenticateHeader(`Bearer ${missingIssuedAt}`), AuthenticationError);

    const expired = await sign({ iat: now - 600, exp: now - 1 });
    await assert.rejects(() => auth.authenticateHeader(`Bearer ${expired}`), AuthenticationError);

    const tooOld = await sign({ iat: now - 301, exp: now + 600 });
    await assert.rejects(() => auth.authenticateHeader(`Bearer ${tooOld}`), AuthenticationError);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("JWT maximum token age configuration is bounded", () => {
  for (const value of ["0", "59", "86401", "not-a-number"]) {
    assert.throws(() => readAuthConfig({
      NODE_ENV: "test",
      AGENT_TOKEN_MAX_AGE_SECONDS: value
    } as NodeJS.ProcessEnv), /AGENT_TOKEN_MAX_AGE_SECONDS/);
  }
  assert.equal(readAuthConfig({
    NODE_ENV: "test",
    AGENT_TOKEN_MAX_AGE_SECONDS: "7200"
  } as NodeJS.ProcessEnv).maxTokenAgeSeconds, 7200);
});
