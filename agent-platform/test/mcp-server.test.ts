import test from "node:test";
import assert from "node:assert/strict";
import { MemoryAgentStore } from "../src/store.ts";
import type { Principal } from "../src/types.ts";
import { resolveStableMcpProfile, validateMcpOAuthConfiguration } from "../src/mcp-server.ts";

const actor: Principal = {
  subject: "user-connector-7", tenantId: "tenant-connector",
  scopes: ["agent:chat", "legal:read"], roles: ["user"]
};

test("MCP profile IDs persist across reconnects and differ for separate tenant accounts", async () => {
  const store = new MemoryAgentStore();
  const first = await resolveStableMcpProfile(store, actor);
  const second = await resolveStableMcpProfile(store, actor);
  const otherTenant = await resolveStableMcpProfile(store, { ...actor, tenantId: "tenant-work" });
  const otherUser = await resolveStableMcpProfile(store, { ...actor, subject: "user-connector-8" });

  assert.equal(first.id, second.id);
  assert.match(first.id, /^toman_profile_[0-9a-f]{32}$/);
  assert.notEqual(first.id, otherTenant.id);
  assert.notEqual(first.id, otherUser.id);
  assert.equal((await store.list(actor.tenantId, actor.subject, "mcp-profile")).length, 1);
});

test("MCP OAuth metadata requires exact resource audience and PKCE S256", () => {
  const resourceUrl = "https://agent.example.com/mcp";
  const metadata = {
    issuer: "https://auth.example.com",
    authorization_endpoint: "https://auth.example.com/authorize",
    token_endpoint: "https://auth.example.com/token",
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
    client_id_metadata_document_supported: true
  };
  const valid = validateMcpOAuthConfiguration({
    resourceUrl,
    oauthMetadataJson: JSON.stringify(metadata),
    expectedIssuer: metadata.issuer,
    expectedAudience: resourceUrl,
    nodeEnv: "production"
  });
  assert.equal(valid.resourceUrl.href, resourceUrl);
  assert.equal(valid.oauthMetadata.issuer, metadata.issuer);

  assert.throws(() => validateMcpOAuthConfiguration({
    resourceUrl,
    oauthMetadataJson: JSON.stringify({ ...metadata, code_challenge_methods_supported: ["plain"] }),
    expectedIssuer: metadata.issuer,
    expectedAudience: resourceUrl,
    nodeEnv: "production"
  }), /MCP_OAUTH_REQUIRES_PKCE_S256/);

  assert.throws(() => validateMcpOAuthConfiguration({
    resourceUrl,
    oauthMetadataJson: JSON.stringify(metadata),
    expectedIssuer: metadata.issuer,
    expectedAudience: "https://agent.example.com",
    nodeEnv: "production"
  }), /MCP_OAUTH_AUDIENCE_MUST_MATCH_RESOURCE_URL/);
});
