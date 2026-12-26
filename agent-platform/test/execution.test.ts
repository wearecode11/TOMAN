import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MemoryAgentStore } from "../src/store.ts";
import { MemoryAgentJobQueue } from "../src/jobs.ts";
import {
  AgentJobWorker,
  ExecutionGateway,
  RetryableExecutionError,
  type ActionExecutor
} from "../src/execution.ts";
import type { PendingApproval, Principal } from "../src/types.ts";

const actor: Principal = {
  subject: "execution-owner",
  tenantId: "tenant-execution",
  scopes: ["actions:execute", "execution:read"],
  roles: ["user"]
};

async function addApprovedAction(store: MemoryAgentStore, toolName = "carrier_booking"): Promise<PendingApproval> {
  const now = new Date();
  const approval: PendingApproval = {
    id: randomUUID(),
    tenantId: actor.tenantId,
    ownerId: actor.subject,
    toolName,
    risk: "external",
    summary: "Book the approved shipment with the selected carrier.",
    input: { providerId: "provider-test", shipmentId: "shipment-42", priceMinor: 12500 },
    status: "approved",
    createdAt: new Date(now.getTime() - 10_000).toISOString(),
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    decidedAt: now.toISOString(),
    decisionBy: actor.subject
  };
  await store.put(actor.tenantId, actor.subject, "approval", approval.id, approval);
  return approval;
}

const TEST_IDEMPOTENCY_RETENTION_MS = 48 * 60 * 60 * 1000;

function testExecutor(
  toolName: string,
  execute: ActionExecutor["execute"]
): ActionExecutor {
  return {
    toolName,
    idempotency: {
      strategy: "destination-enforced",
      namespace: `test.${toolName}`,
      retentionMs: TEST_IDEMPOTENCY_RETENTION_MS
    },
    async lookup() { return { state: "not_found" }; },
    execute
  };
}

test("execution dispatch binds a durable job to an approved record and is idempotent", async () => {
  const store = new MemoryAgentStore();
  const queue = new MemoryAgentJobQueue();
  const calls: string[] = [];
  const destination = new Map<string, unknown>();
  const executor: ActionExecutor = {
    toolName: "carrier_booking",
    idempotency: {
      strategy: "destination-enforced",
      namespace: "test.carrier-booking",
      retentionMs: TEST_IDEMPOTENCY_RETENTION_MS
    },
    async lookup(context) {
      const result = destination.get(context.idempotencyKey);
      return result === undefined ? { state: "not_found" } : { state: "completed", result };
    },
    async execute(input, context) {
      calls.push(context.idempotencyKey);
      assert.equal(input.shipmentId, "shipment-42");
      const result = { accepted: true, bookingReference: "TEST-REF-1" };
      destination.set(context.idempotencyKey, result);
      return result;
    }
  };
  const gateway = new ExecutionGateway(store, queue, [executor]);
  const approval = await addApprovedAction(store);
  const first = await gateway.dispatch(actor, approval.id);
  const second = await gateway.dispatch(actor, approval.id);
  assert.equal(first.id, second.id);
  assert.equal(first.status, "queued");
  assert.deepEqual(gateway.configuredExecutors(), ["carrier_booking"]);

  const worker = new AgentJobWorker(queue, gateway, {
    workerId: "execution-test-worker",
    leaseMs: 10_000,
    pollIntervalMs: 100
  });
  assert.equal(await worker.processOnce(), true);
  const saved = await gateway.getJob(actor, first.id);
  assert.equal(saved.status, "succeeded");
  assert.deepEqual(saved.result, { accepted: true, bookingReference: "TEST-REF-1" });
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /^[0-9a-f]{64}$/);
  assert.notEqual(calls[0], approval.id);
  assert.ok(store.auditEvents().some((event) => event.eventType === "execution.job_dispatched"));
  assert.ok(store.auditEvents().some((event) => event.eventType === "execution.job_succeeded"));
  await worker.close();
});

test("execution gateway rejects dispatch without a server-registered adapter", async () => {
  const store = new MemoryAgentStore();
  const queue = new MemoryAgentJobQueue();
  const gateway = new ExecutionGateway(store, queue);
  const approval = await addApprovedAction(store);
  await assert.rejects(() => gateway.dispatch(actor, approval.id), /EXECUTOR_NOT_CONFIGURED/);
  assert.equal(await queue.claim("worker", 10_000), undefined);
});

test("execution gateway requires an approved, non-expired approval owned by the caller", async () => {
  const store = new MemoryAgentStore();
  const queue = new MemoryAgentJobQueue();
  const executor = testExecutor("carrier_booking", async () => ({ ok: true }));
  const gateway = new ExecutionGateway(store, queue, [executor]);
  const approval = await addApprovedAction(store);
  const pending = { ...approval, status: "pending" as const, decidedAt: undefined, decisionBy: undefined };
  await store.put(actor.tenantId, actor.subject, "approval", approval.id, pending);
  await assert.rejects(() => gateway.dispatch(actor, approval.id), /APPROVAL_NOT_APPROVED/);
  const expired = { ...approval, expiresAt: new Date(Date.now() - 1_000).toISOString() };
  await store.put(actor.tenantId, actor.subject, "approval", approval.id, expired);
  await assert.rejects(() => gateway.dispatch(actor, approval.id), /APPROVAL_EXPIRED_BEFORE_DISPATCH/);
  await assert.rejects(() => gateway.dispatch({ ...actor, subject: "other-owner" }, approval.id), /APPROVAL_NOT_FOUND/);
});

test("worker fails closed when immutable approval parameters change after dispatch", async () => {
  const store = new MemoryAgentStore();
  const queue = new MemoryAgentJobQueue();
  const executor = testExecutor("carrier_booking", async () => { throw new Error("must not execute"); });
  const gateway = new ExecutionGateway(store, queue, [executor]);
  const approval = await addApprovedAction(store);
  const job = await gateway.dispatch(actor, approval.id);
  await store.put(actor.tenantId, actor.subject, "approval", approval.id, {
    ...approval,
    input: { ...approval.input, priceMinor: 999_999 }
  });
  const worker = new AgentJobWorker(queue, gateway, {
    workerId: "tamper-test-worker",
    leaseMs: 10_000,
    pollIntervalMs: 100
  });
  await worker.processOnce();
  const saved = await gateway.getJob(actor, job.id);
  assert.equal(saved.status, "failed");
  assert.equal(saved.errorCode, "APPROVAL_PARAMETERS_CHANGED");
  await worker.close();
});

test("worker retries only typed transient failures and respects max attempts", async () => {
  const store = new MemoryAgentStore();
  const queue = new MemoryAgentJobQueue();
  let calls = 0;
  const executor = testExecutor("carrier_booking", async () => {
    calls += 1;
    throw new RetryableExecutionError("CARRIER_TEMPORARILY_UNAVAILABLE");
  });
  const gateway = new ExecutionGateway(store, queue, [executor]);
  const approval = await addApprovedAction(store);
  const job = await gateway.dispatch(actor, approval.id);
  const worker = new AgentJobWorker(queue, gateway, {
    workerId: "retry-test-worker",
    leaseMs: 10_000,
    pollIntervalMs: 100
  });
  await worker.processOnce();
  const saved = await gateway.getJob(actor, job.id);
  assert.equal(saved.status, "queued");
  assert.equal(saved.attempts, 1);
  assert.equal(saved.errorCode, "CARRIER_TEMPORARILY_UNAVAILABLE");
  assert.equal(calls, 1);
  await worker.close();
});

test("execution dispatch requires the explicit actions:execute scope", async () => {
  const store = new MemoryAgentStore();
  const queue = new MemoryAgentJobQueue();
  const executor = testExecutor("carrier_booking", async () => ({ ok: true }));
  const gateway = new ExecutionGateway(store, queue, [executor]);
  const approval = await addApprovedAction(store);
  await assert.rejects(
    () => gateway.dispatch({ ...actor, scopes: ["approval:decide"] }, approval.id),
    /INSUFFICIENT_SCOPE:actions:execute/
  );
});

test("worker refuses an approval that expires after it was queued", async () => {
  const store = new MemoryAgentStore();
  const queue = new MemoryAgentJobQueue();
  let called = false;
  const executor = testExecutor("carrier_booking", async () => {
    called = true;
    return { accepted: true };
  });
  const gateway = new ExecutionGateway(store, queue, [executor]);
  const approval = await addApprovedAction(store);
  const job = await gateway.dispatch(actor, approval.id);
  await store.put(actor.tenantId, actor.subject, "approval", approval.id, {
    ...approval,
    expiresAt: new Date(Date.now() - 1_000).toISOString()
  });
  const worker = new AgentJobWorker(queue, gateway, {
    workerId: "expiry-test-worker",
    leaseMs: 10_000,
    pollIntervalMs: 100
  });
  await worker.processOnce();
  const saved = await gateway.getJob(actor, job.id);
  assert.equal(saved.status, "failed");
  assert.equal(saved.errorCode, "APPROVAL_EXPIRED_BEFORE_EXECUTION");
  assert.equal(called, false);
  await worker.close();
});


test("worker reconciles a provider success before replaying after a local crash", async () => {
  const store = new MemoryAgentStore();
  const queue = new MemoryAgentJobQueue();
  const destination = new Map<string, unknown>();
  let providerSubmissions = 0;
  const executor: ActionExecutor = {
    toolName: "carrier_booking",
    idempotency: {
      strategy: "destination-enforced",
      namespace: "test.carrier-booking",
      retentionMs: TEST_IDEMPOTENCY_RETENTION_MS
    },
    async lookup(context) {
      const result = destination.get(context.idempotencyKey);
      return result === undefined ? { state: "not_found" } : { state: "completed", result };
    },
    async execute(_input, context) {
      providerSubmissions += 1;
      const result = { accepted: true, bookingReference: "DESTINATION-ONCE-1" };
      destination.set(context.idempotencyKey, result);
      return result;
    }
  };
  const gateway = new ExecutionGateway(store, queue, [executor]);
  const approval = await addApprovedAction(store);
  const dispatched = await gateway.dispatch(actor, approval.id);

  // Simulate the provider committing, followed by a worker crash before queue.complete().
  const firstAttempt = await queue.claim("crashed-worker", 10_000);
  assert.equal(firstAttempt?.id, dispatched.id);
  const firstResult = await gateway.execute(firstAttempt!, new AbortController().signal);
  assert.deepEqual(firstResult, { accepted: true, bookingReference: "DESTINATION-ONCE-1" });
  await queue.retry(dispatched.id, "crashed-worker", "LOCAL_RESULT_COMMIT_INTERRUPTED", 0);

  const retryAttempt = await queue.claim("recovery-worker", 10_000);
  assert.equal(retryAttempt?.id, dispatched.id);
  const recoveredResult = await gateway.execute(retryAttempt!, new AbortController().signal);
  await queue.complete(dispatched.id, "recovery-worker", recoveredResult);
  const saved = await gateway.getJob(actor, dispatched.id);
  assert.equal(providerSubmissions, 1);
  assert.deepEqual(saved.result, { accepted: true, bookingReference: "DESTINATION-ONCE-1" });
});

test("unknown destination state fails closed without submitting an operation", async () => {
  const store = new MemoryAgentStore();
  const queue = new MemoryAgentJobQueue();
  let submissions = 0;
  const executor: ActionExecutor = {
    ...testExecutor("carrier_booking", async () => {
      submissions += 1;
      return { accepted: true };
    }),
    async lookup() { return { state: "unknown" }; }
  };
  const gateway = new ExecutionGateway(store, queue, [executor]);
  const approval = await addApprovedAction(store);
  const job = await gateway.dispatch(actor, approval.id);
  const worker = new AgentJobWorker(queue, gateway, {
    workerId: "unknown-destination-test",
    leaseMs: 10_000,
    pollIntervalMs: 100
  });
  await worker.processOnce();
  const saved = await gateway.getJob(actor, job.id);
  assert.equal(saved.status, "failed");
  assert.equal(saved.errorCode, "DESTINATION_OUTCOME_UNKNOWN");
  assert.equal(submissions, 0);
  await worker.close();
});


test("workflow retry policy controls attempts and bounded exponential scheduling", async () => {
  const store = new MemoryAgentStore();
  const queue = new MemoryAgentJobQueue();
  const executor = testExecutor("carrier_booking", async () => {
    throw new RetryableExecutionError("PROVIDER_TRANSIENT");
  });
  const gateway = new ExecutionGateway(store, queue, [executor]);
  const approval = await addApprovedAction(store);
  const retryPolicy = { maxAttempts: 2, initialDelayMs: 500, maxDelayMs: 1_500 };
  const job = await gateway.dispatch(actor, approval.id, undefined, retryPolicy);
  assert.equal(job.maxAttempts, 2);
  assert.deepEqual(job.payload.retryPolicy, retryPolicy);

  const worker = new AgentJobWorker(queue, gateway, {
    workerId: "workflow-policy-worker",
    leaseMs: 10_000,
    pollIntervalMs: 100
  });
  const before = Date.now();
  await worker.processOnce();
  const saved = await gateway.getJob(actor, job.id);
  assert.equal(saved.status, "queued");
  assert.equal(saved.attempts, 1);
  assert.equal(saved.maxAttempts, 2);
  assert.ok(Date.parse(saved.runAt) - before >= 450);
  assert.ok(Date.parse(saved.runAt) - before <= 2_000);
  await worker.close();
});
