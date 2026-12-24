import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { MemoryAgentStore } from "../src/store.ts";
import { LegalKnowledgeService } from "../src/legal.ts";
import { ToolRegistry } from "../src/tools.ts";
import { readAuthConfig, TokenAuthenticator } from "../src/auth.ts";
import { mountMcp } from "../src/mcp-server.ts";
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

test("MCP HTTP endpoint publishes OAuth resource metadata, ChatGPT tool scopes and a safe purchase intent", async () => {
  const store = new MemoryAgentStore();
  const app = express();
  const httpServer = createServer(app);
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  const address = httpServer.address() as AddressInfo;
  const resourceUrl = `http://127.0.0.1:${address.port}/mcp`;
  const issuer = "https://identity.example.com/";
  const scopes = ["agent:chat", "legal:read", "contracts:draft", "commerce:request", "approval:read"];
  const authenticator = new TokenAuthenticator(readAuthConfig({
    NODE_ENV: "development",
    AGENT_DEV_BEARER_TOKEN: "mcp-integration-test-token",
    AGENT_DEV_TENANT_ID: "tenant-mcp-test",
    AGENT_DEV_SUBJECT: "user-mcp-test",
    AGENT_DEV_SCOPES: scopes.join(" ")
  } as NodeJS.ProcessEnv));
  const tools = new ToolRegistry(store, new LegalKnowledgeService(store));
  const orchestrator = { chat: async () => ({
    conversationId: "conversation-mcp-test",
    message: "TOMAN test response",
    specialistAgents: [],
    specialistReports: [],
    pendingApprovals: [],
    requiresHumanReview: false,
    citations: [],
    artifacts: [],
    attachments: []
  }) };
  const execution = { configuredExecutors: () => [] };
  const oauthMetadata = {
    issuer,
    authorization_endpoint: "https://identity.example.com/authorize",
    token_endpoint: "https://identity.example.com/token",
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
    client_id_metadata_document_supported: true
  };
  try {
    mountMcp(app, authenticator, tools, {
      resourceUrl,
      oauthMetadataJson: JSON.stringify(oauthMetadata),
      expectedIssuer: issuer,
      expectedAudience: resourceUrl,
      nodeEnv: "development"
    }, store, orchestrator as never, execution as never, false);

    const metadataResponse = await fetch(
      `http://127.0.0.1:${address.port}/.well-known/oauth-protected-resource/mcp`
    );
    assert.equal(metadataResponse.status, 200);
    const metadata = await metadataResponse.json() as {
      resource: string; authorization_servers: string[]; scopes_supported: string[];
    };
    assert.equal(metadata.resource, resourceUrl);
    assert.deepEqual(metadata.authorization_servers, [issuer]);
    assert.ok(metadata.scopes_supported.includes("commerce:request"));
    assert.ok(metadata.scopes_supported.includes("approval:decide"));

    const unauthorized = await fetch(resourceUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "toman-mcp-test", version: "1.0.0" }
        }
      })
    });
    assert.equal(unauthorized.status, 401);
    assert.match(unauthorized.headers.get("www-authenticate") ?? "", /resource_metadata=/);

    const send = async (payload: Record<string, unknown>, initialized = false) => {
      const response = await fetch(resourceUrl, {
        method: "POST",
        headers: {
          authorization: "Bearer mcp-integration-test-token",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(initialized ? { "mcp-protocol-version": "2025-03-26" } : {})
        },
        body: JSON.stringify(payload)
      });
      const body = await response.text();
      let json: Record<string, unknown>;
      if (response.headers.get("content-type")?.includes("text/event-stream")) {
        const line = body.split("\n").find((value) => value.startsWith("data: "));
        assert.ok(line, "MCP SSE response must contain a data event");
        json = JSON.parse(line.slice(6)) as Record<string, unknown>;
      } else {
        json = body ? JSON.parse(body) as Record<string, unknown> : {};
      }
      return { response, json };
    };

    const initialized = await send({
      jsonrpc: "2.0", id: 2, method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "toman-mcp-test", version: "1.0.0" }
      }
    });
    assert.equal(initialized.response.status, 200);
    const toolsList = await send({
      jsonrpc: "2.0", id: 3, method: "tools/list", params: {}
    }, true);
    assert.equal(toolsList.response.status, 200);
    const toolListResult = toolsList.json.result as { tools: Array<Record<string, unknown>> };
    const getProfile = toolListResult.tools.find((tool) => tool.name === "get_profile");
    const purchaseTool = toolListResult.tools.find((tool) => tool.name === "commerce_purchase_request");
    assert.ok(getProfile);
    assert.ok(purchaseTool);
    assert.equal((getProfile._meta as Record<string, unknown>)["openai/profile"], true);
    assert.deepEqual(
      ((purchaseTool._meta as Record<string, unknown>).securitySchemes as Array<Record<string, unknown>>)[0],
      { type: "oauth2", scopes: ["commerce:request"] }
    );

    const purchase = await send({
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: {
        name: "commerce_purchase_request",
        arguments: {
          merchantRef: "merchant-mcp-test",
          productRef: "SKU-MCP-1",
          quantity: 2,
          asset: "TOMAN",
          maxTotal: "125"
        }
      }
    }, true);
    assert.equal(purchase.response.status, 200);
    const callResult = purchase.json.result as {
      isError?: boolean;
      structuredContent?: { result: { status: string; execution: string }; approval: { status: string } };
    };
    assert.notEqual(callResult.isError, true);
    assert.equal(callResult.structuredContent?.result.status, "approval_required");
    assert.equal(callResult.structuredContent?.result.execution, "not_started");
    assert.equal(callResult.structuredContent?.approval.status, "pending");
  } finally {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error) => error ? reject(error) : resolve());
    });
  }
});
