import test from "node:test";
import assert from "node:assert/strict";
import { RemoteMcpService } from "../src/mcp-client.ts";
import { MemoryAgentStore } from "../src/store.ts";
import type { Principal } from "../src/types.ts";

const userA: Principal = {
  subject: "user-a",
  tenantId: "tenant-a",
  scopes: ["mcp:read", "mcp:call"],
  roles: ["user"]
};

const baseEntry = {
  id: "company-knowledge",
  tenantId: "tenant-a",
  name: "Company Knowledge",
  url: "https://mcp.example.com/mcp",
  tokenEnv: "AGENT_REMOTE_MCP_TOKEN_COMPANY",
  allowedTools: ["search_policies"],
  enabled: true
};

test("remote MCP registry returns only tenant-owned integration metadata and never exposes token references", () => {
  const registry = [
    baseEntry,
    { ...baseEntry, id: "another-tenant", tenantId: "tenant-b", name: "Other Tenant" }
  ];
  const service = new RemoteMcpService(JSON.stringify(registry), {
    AGENT_REMOTE_MCP_TOKEN_COMPANY: "secret-that-must-not-leak"
  }, new MemoryAgentStore());

  const visible = service.list(userA);
  assert.equal(visible.length, 1);
  assert.equal(visible[0]?.id, "company-knowledge");
  assert.equal(JSON.stringify(visible).includes("tokenEnv"), false);
  assert.equal(JSON.stringify(visible).includes("secret-that-must-not-leak"), false);
  assert.equal(service.list({ ...userA, tenantId: "tenant-b" })[0]?.id, "another-tenant");
});

test("remote MCP registry rejects duplicate integration identifiers within a tenant", () => {
  assert.throws(() => new RemoteMcpService(JSON.stringify([
    baseEntry,
    { ...baseEntry, name: "Duplicate" }
  ]), {}, new MemoryAgentStore()), /Duplicate remote MCP integration/);
});

test("remote MCP registry rejects non-HTTPS endpoints outside localhost", () => {
  assert.throws(() => new RemoteMcpService(JSON.stringify([
    { ...baseEntry, url: "http://mcp.example.com/mcp" }
  ]), {}, new MemoryAgentStore()), /must use HTTPS/);
});

test("remote MCP registry rejects embedded credentials and URL fragments", () => {
  assert.throws(() => new RemoteMcpService(JSON.stringify([
    { ...baseEntry, url: "https://user:pass@mcp.example.com/mcp" }
  ]), {}, new MemoryAgentStore()), /must not include credentials/);
  assert.throws(() => new RemoteMcpService(JSON.stringify([
    { ...baseEntry, url: "https://mcp.example.com/mcp#fragment" }
  ]), {}, new MemoryAgentStore()), /must not include credentials/);
});

test("remote MCP token references must resolve to approved environment variable names", () => {
  assert.throws(() => new RemoteMcpService(JSON.stringify([
    { ...baseEntry, tokenEnv: "MCP_TOKEN" }
  ]), {}, new MemoryAgentStore()));
});

test("remote MCP registry accepts localhost endpoints only for local testing", () => {
  const service = new RemoteMcpService(JSON.stringify([
    { ...baseEntry, url: "http://127.0.0.1:9000/mcp" }
  ]), {}, new MemoryAgentStore());
  assert.equal(service.list(userA).length, 1);
});
