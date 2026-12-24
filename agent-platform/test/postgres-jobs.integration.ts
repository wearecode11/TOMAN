import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { PostgresAgentJobQueue } from "../src/jobs.ts";
import { PostgresAgentStore } from "../src/store.ts";
import type { AgentNotification } from "../src/notifications.ts";
import { WorkflowService, type WorkflowRecord } from "../src/workflows.ts";
import type { AgentAuditEvent, Principal } from "../src/types.ts";

const databaseUrl = process.env.TEST_DATABASE_URL;
const encryptionKey = "ab".repeat(32);

test("PostgreSQL AgentJobQueue encrypts data, deduplicates keys, claims atomically and recovers leases", {
  skip: !databaseUrl
}, async (t) => {
  if (!databaseUrl) return;

  // CI uses an isolated PostgreSQL 16 service/database for this test.
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query("DROP TABLE IF EXISTS toman_agent_jobs");
  const queue = new PostgresAgentJobQueue(databaseUrl, encryptionKey);
  t.after(async () => {
    await queue.close();
    await admin.query("DROP TABLE IF EXISTS toman_agent_jobs");
    await admin.end();
  });
  await queue.initialize();

  const payload = {
    bankAccountToken: "SENSITIVE-PAYLOAD-MUST-NOT-BE-PLAINTEXT",
    amountMinor: 987654321,
    beneficiary: "test-beneficiary"
  };
  const input = {
    tenantId: "pg-tenant",
    ownerId: "pg-owner",
    jobType: "approved_action",
    payload,
    idempotencyKey: "pg-approval-key-0001"
  };
  const first = await queue.enqueue(input);
  const duplicate = await queue.enqueue(input);
  assert.equal(duplicate.id, first.id);
  await assert.rejects(() => queue.enqueue({
    ...input,
    payload: { ...payload, amountMinor: 111 }
  }), /IDEMPOTENCY_KEY_PAYLOAD_CONFLICT/);

  const storedPayload = await admin.query(
    "SELECT payload_ciphertext,payload_iv,payload_tag FROM toman_agent_jobs WHERE id=$1",
    [first.id]
  );
  assert.equal(storedPayload.rowCount, 1);
  assert.ok(Buffer.isBuffer(storedPayload.rows[0]!.payload_ciphertext));
  assert.notEqual(storedPayload.rows[0]!.payload_ciphertext.toString("utf8"), JSON.stringify(payload));

  const firstClaim = await queue.claim("pg-worker-one", 10_000);
  assert.equal(firstClaim?.id, first.id);
  assert.equal(firstClaim?.attempts, 1);

  const result = {
    providerReference: "PG-RESULT-ONCE-1",
    resultSecret: "SENSITIVE-RESULT-MUST-NOT-BE-PLAINTEXT"
  };
  await queue.complete(first.id, "pg-worker-one", result);
  const completed = await queue.get<typeof payload, typeof result>("pg-tenant", "pg-owner", first.id);
  assert.equal(completed?.status, "succeeded");
  assert.deepEqual(completed?.result, result);
  const storedResult = await admin.query(
    "SELECT result_ciphertext,result_iv,result_tag FROM toman_agent_jobs WHERE id=$1",
    [first.id]
  );
  assert.ok(Buffer.isBuffer(storedResult.rows[0]!.result_ciphertext));
  assert.notEqual(storedResult.rows[0]!.result_ciphertext.toString("utf8"), JSON.stringify(result));

  assert.equal(await queue.get("another-tenant", "pg-owner", first.id), undefined);
  assert.equal(await queue.get("pg-tenant", "another-owner", first.id), undefined);

  const jobA = await queue.enqueue({
    tenantId: "pg-tenant", ownerId: "pg-owner", jobType: "approved_action",
    payload: { id: "concurrent-a" }, idempotencyKey: "pg-concurrent-key-a"
  });
  const jobB = await queue.enqueue({
    tenantId: "pg-tenant", ownerId: "pg-owner", jobType: "approved_action",
    payload: { id: "concurrent-b" }, idempotencyKey: "pg-concurrent-key-b"
  });
  const [claimA, claimB] = await Promise.all([
    queue.claim("pg-worker-a", 10_000),
    queue.claim("pg-worker-b", 10_000)
  ]);
  assert.ok(claimA && claimB);
  assert.notEqual(claimA.id, claimB.id);
  assert.deepEqual(new Set([claimA.id, claimB.id]), new Set([jobA.id, jobB.id]));

  const previousWorker = claimA.workerId!;
  await admin.query(
    "UPDATE toman_agent_jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1",
    [claimA.id]
  );
  const recovered = await queue.claim("pg-worker-recovered", 10_000);
  assert.equal(recovered?.id, claimA.id);
  assert.equal(recovered?.attempts, 2);
  await assert.rejects(
    () => queue.complete(claimA.id, previousWorker, { stale: true }),
    /JOB_LEASE_NOT_OWNED/
  );
  await queue.complete(recovered!.id, "pg-worker-recovered", { recovered: true });

  const other = claimA.id === jobA.id ? claimB : claimA;
  await queue.complete(other.id, other.workerId!, { done: true });
});


test("PostgreSQL WorkflowRecord compare-and-swap is atomic across independent store instances", {
  skip: !databaseUrl
}, async (t) => {
  if (!databaseUrl) return;

  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  const key = "cd".repeat(32);
  const firstStore = new PostgresAgentStore({ connectionString: databaseUrl, encryptionKeyHex: key });
  const secondStore = new PostgresAgentStore({ connectionString: databaseUrl, encryptionKeyHex: key });
  let createdWorkflowId: string | undefined;
  const linkedNotificationIds = [randomUUID(), randomUUID()];
  const tenantId = "pg-workflow-tenant";
  const ownerId = "pg-workflow-owner";
  t.after(async () => {
    await Promise.allSettled([firstStore.close(), secondStore.close()]);
    if (createdWorkflowId) {
      await admin.query("DELETE FROM toman_agent_audit WHERE target_id=$1", [createdWorkflowId]);
      await admin.query(
        "DELETE FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='workflow' AND record_id=$3",
        [tenantId, ownerId, createdWorkflowId]
      );
    }
    await admin.query(
      "DELETE FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='notification' AND record_id=ANY($3::text[])",
      [tenantId, ownerId, linkedNotificationIds]
    );
    await admin.end();
  });
  await firstStore.initialize();
  await secondStore.initialize();
  const actor: Principal = {
    subject: ownerId,
    tenantId,
    scopes: ["workflow:create", "workflow:read", "workflow:write"],
    roles: ["user"]
  };
  const plan = {
    title: "PostgreSQL CAS integration",
    goal: "Verify revision fencing between two independent application workers",
    steps: [{
      id: "first",
      title: "Read a stable record",
      description: "Both workers read the same encrypted workflow revision.",
      actionClass: "read_only",
      dependsOn: [],
      requiredInputs: []
    }]
  };
  const service = new WorkflowService(firstStore);
  const created = await service.create(actor, plan);
  createdWorkflowId = created.id;
  // Simulate a pre-migration workflow row: the encrypted record already has a
  // revision, while the new concurrency metadata is absent.
  await admin.query(
    "UPDATE toman_agent_records SET record_revision=NULL WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='workflow' AND record_id=$3",
    [actor.tenantId, actor.subject, created.id]
  );
  // Read through separate PostgreSQL pools to model two independent workers.
  // The first read lazily backfills record_revision from the encrypted payload.
  const snapshotA = await firstStore.get<WorkflowRecord>(actor.tenantId, actor.subject, "workflow", created.id);
  const snapshotB = await secondStore.get<WorkflowRecord>(actor.tenantId, actor.subject, "workflow", created.id);
  assert.ok(snapshotA && snapshotB);
  assert.equal(snapshotA.revision, 1);
  assert.equal(snapshotB.revision, 1);
  const legacyBackfill = await admin.query(
    "SELECT record_revision FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='workflow' AND record_id=$3",
    [actor.tenantId, actor.subject, created.id]
  );
  assert.equal(Number(legacyBackfill.rows[0]?.record_revision), 1);

  const makeNext = (source: WorkflowRecord, status: WorkflowRecord["status"], suffix: string): WorkflowRecord => {
    const next = structuredClone(source);
    next.status = status;
    next.revision += 1;
    next.updatedAt = new Date().toISOString();
    next.history.push({
      id: randomUUID(),
      type: "workflow.concurrent." + suffix,
      actorId: actor.subject,
      note: "concurrent integration test",
      createdAt: next.updatedAt,
      revision: next.revision
    });
    return next;
  };
  const makeAudit = (eventType: string): AgentAuditEvent => ({
    id: randomUUID(),
    tenantId: actor.tenantId,
    actorId: actor.subject,
    agentId: "postgres-cas-test",
    eventType,
    targetId: created.id,
    outcome: "success",
    createdAt: new Date().toISOString()
  });
  const makeNotice = (id: string, title: string): AgentNotification => ({
    id,
    tenantId: actor.tenantId,
    ownerId: actor.subject,
    kind: "workflow.concurrent.writer",
    title,
    message: "Only the winning revision may publish its notification.",
    resource: { type: "workflow", id: created.id, stepId: "first" },
    createdAt: new Date().toISOString()
  });
  const [writeA, writeB] = await Promise.all([
    firstStore.compareAndSwapWithAudit(
      actor.tenantId, actor.subject, "workflow", created.id, 1,
      makeNext(snapshotA, "active", "worker_a"), makeAudit("workflow.concurrent.worker_a"),
      { linkedRecords: [{
        kind: "notification", id: linkedNotificationIds[0]!,
        value: makeNotice(linkedNotificationIds[0]!, "Concurrent writer A")
      }] }
    ),
    secondStore.compareAndSwapWithAudit(
      actor.tenantId, actor.subject, "workflow", created.id, 1,
      makeNext(snapshotB, "cancelled", "worker_b"), makeAudit("workflow.concurrent.worker_b"),
      { linkedRecords: [{
        kind: "notification", id: linkedNotificationIds[1]!,
        value: makeNotice(linkedNotificationIds[1]!, "Concurrent writer B")
      }] }
    )
  ]);
  assert.equal(Number(writeA) + Number(writeB), 1);

  const persisted = await firstStore.get<WorkflowRecord>(actor.tenantId, actor.subject, "workflow", created.id);
  assert.equal(persisted?.revision, 2);
  assert.ok(persisted?.status === "active" || persisted?.status === "cancelled");
  const metadata = await admin.query(
    "SELECT record_revision FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='workflow' AND record_id=$3",
    [actor.tenantId, actor.subject, created.id]
  );
  assert.equal(Number(metadata.rows[0]?.record_revision), 2);

  const audit = await admin.query(
    "SELECT event_type FROM toman_agent_audit WHERE target_id=$1 AND event_type LIKE 'workflow.concurrent.%'",
    [created.id]
  );
  assert.equal(audit.rowCount, 1);

  const notifications = await firstStore.list<AgentNotification>(
    actor.tenantId, actor.subject, "notification"
  );
  const linkedNotifications = notifications.filter((item) => item.resource.id === created.id);
  assert.equal(linkedNotifications.length, 1);
  assert.ok(linkedNotifications[0]?.title === "Concurrent writer A" ||
    linkedNotifications[0]?.title === "Concurrent writer B");
  const persistedNotification = await admin.query(
    "SELECT payload_ciphertext FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='notification' AND record_id=$3",
    [actor.tenantId, actor.subject, linkedNotifications[0]!.id]
  );
  assert.equal(persistedNotification.rowCount, 1);
  assert.equal(
    Buffer.from(persistedNotification.rows[0]!.payload_ciphertext).includes(Buffer.from(linkedNotifications[0]!.message)),
    false
  );
});
