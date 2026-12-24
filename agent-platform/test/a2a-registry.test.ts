import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { MemoryAgentStore } from "../src/store.ts";
import { TenantA2ARegistry } from "../src/a2a-registry.ts";
import type { Principal } from "../src/types.ts";

const publicKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey;
const exported = publicKey.export({ format: "jwk" });
const jwk = {
  kty: "EC" as const, crv: "P-256" as const,
  x: exported.x!, y: exported.y!
};
const admin: Principal = {
  subject: "admin-a", tenantId: "tenant-a", scopes: [], roles: ["tenant_admin"]
};
const nonAdmin: Principal = {
  subject: "user-a", tenantId: "tenant-a", scopes: ["a2a:read"], roles: ["user"]
};
const input = {
  id: "partner-agent", name: "Partner Agent",
  baseUrl: "https://agents.example.org/a2a",
  tokenEnv: "AGENT_REMOTE_A2A_TOKEN_PARTNER",
  allowedSkills: ["summarize"],
  mandateAcceptancePublicKeyJwk: jwk,
  agentCardVerificationPublicKeyJwk: jwk,
  enabled: false
};

test("tenant A2A registry requires tenant admin", async () => {
  const registry = new TenantA2ARegistry(new MemoryAgentStore());
  await assert.rejects(() => registry.list(nonAdmin), /A2A_TENANT_ADMIN_REQUIRED/);
  await assert.rejects(() => registry.register(nonAdmin, input), /A2A_TENANT_ADMIN_REQUIRED/);
});

test("tenant registry stores a pinned, disabled-by-default registration without exposing credential references or keys", async () => {
  const registry = new TenantA2ARegistry(new MemoryAgentStore());
  const result = await registry.register(admin, input);
  assert.equal(result.registration.id, input.id);
  assert.equal(result.registration.enabled, false);
  assert.equal(result.registration.status, "registered_not_activated");
  assert.equal("tokenEnv" in result.registration, false);
  assert.equal("mandateAcceptancePublicKeyJwk" in result.registration, false);
  assert.equal("agentCardVerificationPublicKeyJwk" in result.registration, false);
  assert.equal((await registry.list(admin)).length, 1);
});

test("tenant registry cannot activate outbound connections through registration payloads", async () => {
  const registry = new TenantA2ARegistry(new MemoryAgentStore());
  await assert.rejects(
    () => registry.register(admin, { ...input, enabled: true }),
    /A2A_REGISTRY_ACTIVATION_NOT_AVAILABLE_VIA_REGISTRATION/
  );
});

test("tenant registry rejects HTTP, IP literal and nonstandard ports", async () => {
  const registry = new TenantA2ARegistry(new MemoryAgentStore());
  await assert.rejects(() => registry.register(admin, { ...input, baseUrl: "http://agents.example.org" }));
  await assert.rejects(() => registry.register(admin, { ...input, baseUrl: "https://127.0.0.1/a2a" }));
  await assert.rejects(() => registry.register(admin, { ...input, baseUrl: "https://agents.example.org:8443/a2a" }));
});

test("tenant registry isolates tenants and supports update and removal", async () => {
  const registry = new TenantA2ARegistry(new MemoryAgentStore());
  await registry.register(admin, input);
  const otherTenant = { ...admin, tenantId: "tenant-b" };
  await assert.rejects(() => registry.get(otherTenant, input.id), /A2A_REGISTRY_ENTRY_NOT_FOUND/);
  await assert.rejects(
    () => registry.update(admin, input.id, { enabled: true }),
    /A2A_REGISTRY_ACTIVATION_NOT_AVAILABLE_VIA_REGISTRATION/
  );
  const updated = await registry.update(admin, input.id, { name: "Partner Agent Updated" });
  assert.equal(updated.name, "Partner Agent Updated");
  assert.equal(updated.enabled, false);
  await registry.remove(admin, input.id);
  await assert.rejects(() => registry.get(admin, input.id), /A2A_REGISTRY_ENTRY_NOT_FOUND/);
});
