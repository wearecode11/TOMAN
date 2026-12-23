import test from "node:test";
import assert from "node:assert/strict";
import { RemoteA2AService } from "../src/a2a-client.ts";
import { MemoryAgentStore } from "../src/store.ts";
import type { Principal } from "../src/types.ts";

const actor: Principal = {
  subject: "user-1",
  tenantId: "tenant-a",
  scopes: ["a2a:delegate"],
  roles: ["user"]
};

const entry = {
  id: "partner-agent",
  tenantId: "tenant-a",
  name: "Partner Agent",
  baseUrl: "https://agent.example.com",
  tokenEnv: "AGENT_REMOTE_A2A_TOKEN_PARTNER",
  enabled: true,
  allowedSkills: ["contract-review"]
};

test("remote A2A agent registry is tenant-scoped and does not expose token references", () => {
  const service = new RemoteA2AService(JSON.stringify([
    entry,
    { ...entry, id: "other-agent", tenantId: "tenant-b", name: "Other Tenant Agent" }
  ]), {}, new MemoryAgentStore());
  const listed = service.list(actor);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.id, "partner-agent");
  assert.equal(JSON.stringify(listed).includes("tokenEnv"), false);
  assert.equal(service.list({ ...actor, tenantId: "tenant-b" })[0]?.id, "other-agent");
});

test("remote A2A registry rejects duplicate IDs within a tenant", () => {
  assert.throws(() => new RemoteA2AService(JSON.stringify([
    entry, { ...entry, name: "Duplicate" }
  ]), {}, new MemoryAgentStore()), /Duplicate remote A2A agent/);
});

test("remote A2A registry requires HTTPS outside localhost", () => {
  assert.throws(() => new RemoteA2AService(JSON.stringify([
    { ...entry, baseUrl: "http://agent.example.com" }
  ]), {}, new MemoryAgentStore()), /must use HTTPS/);
});

test("remote A2A registry rejects embedded credentials and URL fragments", () => {
  assert.throws(() => new RemoteA2AService(JSON.stringify([
    { ...entry, baseUrl: "https://user:pass@agent.example.com" }
  ]), {}, new MemoryAgentStore()), /must not include credentials/);
  assert.throws(() => new RemoteA2AService(JSON.stringify([
    { ...entry, baseUrl: "https://agent.example.com#frag" }
  ]), {}, new MemoryAgentStore()), /must not include credentials/);
});

test("delegation requires explicit sharing consent and a dedicated scope before any network call", async () => {
  const service = new RemoteA2AService(JSON.stringify([entry]), {
    AGENT_REMOTE_A2A_TOKEN_PARTNER: "secret"
  }, new MemoryAgentStore());
  await assert.rejects(() => service.delegate(actor, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    confirmExternalDataSharing: false
  }), /A2A_EXTERNAL_SHARING_CONSENT_REQUIRED/);
  await assert.rejects(() => service.delegate({ ...actor, scopes: [] }, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    confirmExternalDataSharing: true
  }), /INSUFFICIENT_SCOPE:a2a:delegate/);
});

test("remote A2A delegation rejects integrations outside the actor tenant", async () => {
  const service = new RemoteA2AService(JSON.stringify([entry]), {
    AGENT_REMOTE_A2A_TOKEN_PARTNER: "secret"
  }, new MemoryAgentStore());
  await assert.rejects(() => service.delegate({ ...actor, tenantId: "tenant-b" }, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    confirmExternalDataSharing: true
  }), /REMOTE_A2A_AGENT_NOT_FOUND_OR_DISABLED/);
});

test("remote A2A registry accepts localhost endpoints for local testing", () => {
  const service = new RemoteA2AService(JSON.stringify([
    { ...entry, baseUrl: "http://127.0.0.1:41241" }
  ]), {}, new MemoryAgentStore());
  assert.equal(service.list(actor).length, 1);
});
