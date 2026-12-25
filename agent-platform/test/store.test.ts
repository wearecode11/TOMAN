import test from "node:test";
import assert from "node:assert/strict";
import { MemoryAgentStore } from "../src/store.ts";
import { randomUUID } from "node:crypto";
import { pendingApprovalDigest } from "../src/approvals.ts";
import type { PendingApproval } from "../src/types.ts";

test("records are isolated by tenant and owner", async () => {
  const store = new MemoryAgentStore();
  await store.put("tenant-a", "user-a", "conversation", "conv-1", { message: "private A" });
  await store.put("tenant-a", "user-b", "conversation", "conv-1", { message: "private B" });
  await store.put("tenant-b", "user-a", "conversation", "conv-1", { message: "private C" });
  assert.deepEqual(await store.get("tenant-a", "user-a", "conversation", "conv-1"), { message: "private A" });
  assert.deepEqual(await store.get("tenant-a", "user-b", "conversation", "conv-1"), { message: "private B" });
  assert.equal(await store.get("tenant-b", "user-a", "conversation", "missing"), undefined);
});

test("stored values are returned as copies rather than mutable references", async () => {
  const store = new MemoryAgentStore();
  const original = { nested: { value: "kept" } };
  await store.put("tenant", "user", "draft", "id", original);
  original.nested.value = "changed";
  const loaded = await store.get<typeof original>("tenant", "user", "draft", "id");
  assert.equal(loaded?.nested.value, "kept");
  if (loaded) loaded.nested.value = "also changed";
  const reloaded = await store.get<typeof original>("tenant", "user", "draft", "id");
  assert.equal(reloaded?.nested.value, "kept");
});

test("tenant A2A registry compare-and-swap is atomic and binds audit to the winning revision", async () => {
  const store = new MemoryAgentStore();
  const ownerId = "__tenant_a2a_registry__";
  const initial = {
    id: "partner-cas", tenantId: "tenant-cas", ownerId,
    status: "registered_not_activated", enabled: false, revision: 1
  };
  const createdAt = new Date().toISOString();
  assert.equal(await store.putIfAbsentWithAudit(
    initial.tenantId, ownerId, "tenant-a2a-registration", initial.id, initial,
    {
      id: randomUUID(), tenantId: initial.tenantId, actorId: "admin-seed",
      agentId: "a2a-registry", eventType: "a2a.registry.registered",
      targetId: initial.id, outcome: "success", createdAt
    }
  ), true);
  await assert.rejects(
    () => store.putIfAbsent(initial.tenantId, ownerId, "tenant-a2a-registration", "unsafe-insert", {
      ...initial, id: "unsafe-insert"
    }),
    /A2A_REGISTRATION_REQUIRES_ATOMIC_AUDIT_INSERT/
  );
  const commit = (actorId: string) => {
    const next = { ...initial, revision: 2, name: actorId };
    return store.compareAndSwapWithAudit(
      initial.tenantId, ownerId, "tenant-a2a-registration", initial.id, 1, next,
      {
        id: randomUUID(), tenantId: initial.tenantId, actorId, agentId: "a2a-registry",
        eventType: "a2a.registry.activated", targetId: initial.id,
        outcome: "success", createdAt: new Date().toISOString()
      }
    );
  };
  const outcomes = await Promise.all([commit("admin-one"), commit("admin-two")]);
  assert.equal(outcomes.filter(Boolean).length, 1);
  const saved = await store.get<typeof initial & { name?: string }>(
    initial.tenantId, ownerId, "tenant-a2a-registration", initial.id
  );
  assert.equal(saved?.revision, 2);
  assert.ok(saved?.name === "admin-one" || saved?.name === "admin-two");
  const matchingAudit = store.auditEvents().filter((event) =>
    event.tenantId === initial.tenantId && event.targetId === initial.id
  );
  assert.equal(matchingAudit.length, 2, "one creation audit and one winning CAS audit must exist");
});

test("approval decisions are owner-scoped, digest-bound and single-winner under concurrency", async () => {
  const store = new MemoryAgentStore();
  const approval: PendingApproval = {
    id: randomUUID(), tenantId: "tenant-approval", ownerId: "owner-approval",
    toolName: "commerce.purchase", risk: "external",
    summary: "Purchase 2 items, maximum 40 TOMAN",
    input: { productRef: "SKU-1", quantity: 2, asset: "TOMAN", maxTotal: "40" },
    status: "pending", createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  };
  await store.put(approval.tenantId, approval.ownerId, "approval", approval.id, approval);
  const digest = pendingApprovalDigest(approval);
  const makeInput = (decision: "approved" | "rejected") => {
    const decidedAt = new Date().toISOString();
    return {
      tenantId: approval.tenantId, ownerId: approval.ownerId, approvalId: approval.id,
      expectedApprovalDigest: digest, decision, decidedAt,
      audit: {
        id: randomUUID(), tenantId: approval.tenantId, actorId: approval.ownerId,
        agentId: "approval-gate", eventType: decision === "approved" ? "approval.accepted" : "approval.rejected",
        targetId: approval.id, inputDigest: digest,
        outcome: decision === "approved" ? "success" as const : "denied" as const,
        createdAt: decidedAt
      }
    };
  };
  const results = await Promise.all([
    store.decideApproval(makeInput("approved")),
    store.decideApproval(makeInput("rejected"))
  ]);
  assert.equal(results.filter((value) => value === "approved" || value === "rejected").length, 1);
  assert.equal(results.filter((value) => value === "conflict").length, 1);
  const saved = await store.get<PendingApproval>(
    approval.tenantId, approval.ownerId, "approval", approval.id
  );
  assert.ok(saved?.status === "approved" || saved?.status === "rejected");
  assert.equal(saved?.decisionBy, approval.ownerId);
  assert.ok(saved?.decidedAt);
  assert.equal(await store.decideApproval(makeInput("approved")), "conflict");
});

test("approval decisions expire stale requests instead of approving them", async () => {
  const store = new MemoryAgentStore();
  const approval: PendingApproval = {
    id: randomUUID(), tenantId: "tenant-expired", ownerId: "owner-expired",
    toolName: "commerce.purchase", risk: "external", summary: "Expired purchase",
    input: { productRef: "SKU-OLD" }, status: "pending",
    createdAt: new Date(Date.now() - 120_000).toISOString(),
    expiresAt: new Date(Date.now() - 60_000).toISOString()
  };
  await store.put(approval.tenantId, approval.ownerId, "approval", approval.id, approval);
  const decidedAt = new Date().toISOString();
  const digest = pendingApprovalDigest(approval);
  const result = await store.decideApproval({
    tenantId: approval.tenantId, ownerId: approval.ownerId, approvalId: approval.id,
    expectedApprovalDigest: digest, decision: "approved", decidedAt,
    audit: {
      id: randomUUID(), tenantId: approval.tenantId, actorId: approval.ownerId,
      agentId: "approval-gate", eventType: "approval.accepted", targetId: approval.id,
      inputDigest: digest, outcome: "success", createdAt: decidedAt
    }
  });
  assert.equal(result, "expired");
  const saved = await store.get<PendingApproval>(approval.tenantId,approval.ownerId,"approval",approval.id);
  assert.equal(saved?.status, "expired");
});
