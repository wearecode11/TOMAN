import test from "node:test";
import assert from "node:assert/strict";
import { MemoryAgentJobQueue } from "../src/jobs.ts";

test("job enqueue is idempotent and rejects a conflicting payload", async () => {
  const queue = new MemoryAgentJobQueue();
  const input = {
    tenantId: "tenant-jobs",
    ownerId: "owner-1",
    jobType: "approved_action",
    payload: { approvalId: "approval-123", digest: "abc" },
    idempotencyKey: "approval-123"
  };
  const first = await queue.enqueue(input);
  const second = await queue.enqueue(input);
  assert.equal(first.id, second.id);
  assert.equal(second.status, "queued");
  await assert.rejects(() => queue.enqueue({
    ...input,
    payload: { approvalId: "approval-123", digest: "changed" }
  }), /IDEMPOTENCY_KEY_PAYLOAD_CONFLICT/);
});

test("atomic in-memory claim gives one job to only one concurrent worker", async () => {
  const queue = new MemoryAgentJobQueue();
  const job = await queue.enqueue({
    tenantId: "tenant-jobs",
    ownerId: "owner-1",
    jobType: "approved_action",
    payload: { command: "safe-test" },
    idempotencyKey: "job-idempotency-001"
  });
  const [first, second] = await Promise.all([
    queue.claim("worker-one", 10_000),
    queue.claim("worker-two", 10_000)
  ]);
  assert.equal(Number(Boolean(first)) + Number(Boolean(second)), 1);
  assert.equal((first ?? second)?.id, job.id);
});

test("job lease ownership is required for heartbeat and completion", async () => {
  const queue = new MemoryAgentJobQueue();
  const job = await queue.enqueue({
    tenantId: "tenant-jobs",
    ownerId: "owner-1",
    jobType: "approved_action",
    payload: { command: "safe-test" },
    idempotencyKey: "job-idempotency-002"
  });
  const claimed = await queue.claim("worker-one", 10_000);
  assert.equal(claimed?.id, job.id);
  assert.equal(await queue.heartbeat(job.id, "worker-two", 10_000), false);
  await assert.rejects(() => queue.complete(job.id, "worker-two", { ok: true }), /JOB_LEASE_NOT_OWNED/);
  await queue.complete(job.id, "worker-one", { ok: true });
  const saved = await queue.get("tenant-jobs", "owner-1", job.id);
  assert.equal(saved?.status, "succeeded");
  assert.deepEqual(saved?.result, { ok: true });
});

test("retry uses bounded attempts and moves exhausted jobs to dead-letter state", async () => {
  const queue = new MemoryAgentJobQueue();
  const job = await queue.enqueue({
    tenantId: "tenant-jobs",
    ownerId: "owner-1",
    jobType: "approved_action",
    payload: { command: "retry-test" },
    idempotencyKey: "job-idempotency-003",
    maxAttempts: 2
  });
  const first = await queue.claim("worker-one", 10_000);
  assert.equal(first?.id, job.id);
  await queue.retry(job.id, "worker-one", "TRANSIENT_FAILURE", 0);
  const second = await queue.claim("worker-two", 10_000);
  assert.equal(second?.attempts, 2);
  await queue.retry(job.id, "worker-two", "TRANSIENT_FAILURE", 0);
  const saved = await queue.get("tenant-jobs", "owner-1", job.id);
  assert.equal(saved?.status, "dead");
  assert.equal(saved?.attempts, 2);
  assert.equal(await queue.claim("worker-three", 10_000), undefined);
});

test("job status is isolated by both tenant and owner", async () => {
  const queue = new MemoryAgentJobQueue();
  const job = await queue.enqueue({
    tenantId: "tenant-jobs",
    ownerId: "owner-1",
    jobType: "approved_action",
    payload: {},
    idempotencyKey: "job-idempotency-004"
  });
  assert.equal(await queue.get("other-tenant", "owner-1", job.id), undefined);
  assert.equal(await queue.get("tenant-jobs", "other-owner", job.id), undefined);
});
