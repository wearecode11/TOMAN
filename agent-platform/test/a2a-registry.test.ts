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

test("concurrent tenant registration creates exactly one record and one audit event", async () => {
  const store = new MemoryAgentStore();
  const registry = new TenantA2ARegistry(store);
  const outcomes = await Promise.allSettled([
    registry.register(admin, input),
    registry.register(admin, input)
  ]);
  assert.equal(outcomes.filter((item) => item.status === "fulfilled").length, 1);
  const rejected = outcomes.find((item) => item.status === "rejected");
  assert.ok(rejected && rejected.status === "rejected");
  assert.match(String(rejected.reason), /A2A_REGISTRY_ENTRY_ALREADY_EXISTS/);
  assert.equal((await registry.list(admin)).length, 1);
  assert.equal(
    store.auditEvents().filter((event) => event.eventType === "a2a.registry.registered").length,
    1
  );
});

test("tenant registry cannot activate outbound connections through registration payloads", async () => {
  const registry = new TenantA2ARegistry(new MemoryAgentStore());
  await assert.rejects(
    () => registry.register(admin, { ...input, enabled: true }),
    /A2A_REGISTRY_ACTIVATION_NOT_AVAILABLE_VIA_REGISTRATION/
  );
});

test("A2A activation requires fresh preflight proof, exact revision and one-time atomic approval", async () => {
  const store = new MemoryAgentStore();
  const registry = new TenantA2ARegistry(store);
  await registry.register(admin, input);
  await assert.rejects(
    () => registry.activate(admin, input.id, {
      expectedRevision: 1, preflightDigest: "a".repeat(64), confirmActivation: true
    }),
    /A2A_PREFLIGHT_PROOF_MISSING_OR_STALE/
  );

  const failed = await registry.recordPreflight(admin, input.id, {
    checkedAt: new Date().toISOString(), ready: false, blockers: ["REMOTE_AGENT_CARD_UNREACHABLE"]
  });
  await assert.rejects(
    () => registry.activate(admin, input.id, {
      expectedRevision: failed.registrationRevision,
      preflightDigest: failed.preflightDigest,
      confirmActivation: true
    }),
    /A2A_PREFLIGHT_BLOCKERS_PRESENT/
  );

  const ready = await registry.recordPreflight(admin, input.id, {
    checkedAt: new Date().toISOString(), ready: true, blockers: []
  });
  const [first, second] = await Promise.allSettled([
    registry.activate(admin, input.id, {
      expectedRevision: ready.registrationRevision,
      preflightDigest: ready.preflightDigest,
      confirmActivation: true
    }),
    registry.activate(admin, input.id, {
      expectedRevision: ready.registrationRevision,
      preflightDigest: ready.preflightDigest,
      confirmActivation: true
    })
  ]);
  assert.equal([first, second].filter((item) => item.status === "fulfilled").length, 1);
  assert.equal([first, second].filter((item) => item.status === "rejected").length, 1);
  const active = await registry.get(admin, input.id);
  assert.equal(active.enabled, true);
  assert.equal(active.status, "active");

  const updated = await registry.update(admin, input.id, { name: "Rotated Partner Config" });
  assert.equal(updated.enabled, false);
  assert.equal(updated.status, "registered_not_activated");
  assert.equal(updated.revision, active.revision + 1);
});

test("A2A activation rejects expired preflight and stale configuration revisions", async () => {
  const registry = new TenantA2ARegistry(new MemoryAgentStore());
  await registry.register(admin, input);
  const expired = await registry.recordPreflight(admin, input.id, {
    checkedAt: new Date(Date.now() - 121_000).toISOString(), ready: true, blockers: []
  });
  await assert.rejects(
    () => registry.activate(admin, input.id, {
      expectedRevision: expired.registrationRevision,
      preflightDigest: expired.preflightDigest,
      confirmActivation: true
    }),
    /A2A_PREFLIGHT_PROOF_EXPIRED/
  );

  const current = await registry.recordPreflight(admin, input.id, {
    checkedAt: new Date().toISOString(), ready: true, blockers: []
  });
  await registry.update(admin, input.id, { allowedSkills: ["review"] });
  await assert.rejects(
    () => registry.activate(admin, input.id, {
      expectedRevision: current.registrationRevision,
      preflightDigest: current.preflightDigest,
      confirmActivation: true
    }),
    /A2A_REGISTRY_REVISION_CONFLICT/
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
