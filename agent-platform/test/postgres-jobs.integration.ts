import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { PostgresAgentJobQueue } from "../src/jobs.ts";
import { PostgresAgentStore } from "../src/store.ts";
import { TenantA2ARegistry } from "../src/a2a-registry.ts";
import type { AgentNotification } from "../src/notifications.ts";
import { WorkflowService, type WorkflowRecord } from "../src/workflows.ts";
import type { AgentAuditEvent, Principal } from "../src/types.ts";
import { pendingApprovalDigest } from "../src/approvals.ts";
import { OrganizationAccessService } from "../src/organizations.ts";
import { CarrierWebhookService } from "../src/carrier-webhooks.ts";
import { FleetService } from "../src/fleet.ts";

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


test("PostgreSQL A2A callback inbox is encrypted, atomic, replay-safe and monotonic", {
  skip: !databaseUrl
}, async (t) => {
  if (!databaseUrl) return;
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  const firstStore = new PostgresAgentStore({ connectionString: databaseUrl, encryptionKeyHex: orgEncryptionKey });
  const secondStore = new PostgresAgentStore({ connectionString: databaseUrl, encryptionKeyHex: orgEncryptionKey });
  const tenantId = "pg-a2a-tenant";
  const ownerId = "pg-a2a-owner";
  const delegationId = randomUUID();
  const callbackRouteId = randomUUID();
  const eventTimestamp = new Date().toISOString();
  const eventId = createHash("sha256").update("callback-event-one").digest("hex");
  const staleEventId = createHash("sha256").update("callback-event-stale").digest("hex");
  const artifactAId = createHash("sha256").update("callback-artifact-a").digest("hex");
  const artifactBId = createHash("sha256").update("callback-artifact-b").digest("hex");
  const postRevocationEventId = createHash("sha256").update("callback-after-revocation").digest("hex");
  const inFlightOldCredentialEventId = createHash("sha256").update("callback-in-flight-old-credential").digest("hex");
  const afterRotationOldCredentialEventId = createHash("sha256").update("callback-after-rotation-old-credential").digest("hex");
  const newCredentialEventId = createHash("sha256").update("callback-new-credential").digest("hex");
  const mandateDigest = "ab".repeat(32);
  const callbackId = randomUUID();
  t.after(async () => {
    await Promise.allSettled([firstStore.close(), secondStore.close()]);
    await admin.query("DELETE FROM toman_agent_audit WHERE target_id=$1", [delegationId]);
    await admin.query(
      "DELETE FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='remote-a2a-delegation' AND record_id=$3",
      [tenantId, ownerId, delegationId]
    );
    await admin.query(
      "DELETE FROM toman_agent_records WHERE tenant_id='__system__' AND owner_id='__system__' AND record_kind='remote-a2a-callback-route' AND record_id=$1",
      [callbackId]
    );
    await admin.query(
      "DELETE FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='remote-a2a-callback' AND record_id=ANY($3::text[])",
      [tenantId, ownerId, [eventId, staleEventId, artifactAId, artifactBId, inFlightOldCredentialEventId,
        afterRotationOldCredentialEventId, newCredentialEventId, postRevocationEventId]]
    );
    await admin.query(
      "DELETE FROM toman_agent_records WHERE tenant_id='__system__' AND owner_id='__system__' AND record_kind='remote-a2a-callback-route' AND record_id=$1",
      [callbackRouteId]
    );
    await admin.end();
  });
  await firstStore.initialize();
  await secondStore.initialize();
  await firstStore.put(tenantId, ownerId, "remote-a2a-delegation", delegationId, {
    id: delegationId,
    tenantId,
    ownerId,
    integrationId: "partner-agent",
    remoteTaskId: "remote-task-callback-1",
    resourceType: "task",
    state: "TASK_STATE_SUBMITTED",
    stateCategory: "submitted",
    outputText: [],
    callbackId,
    callbackConfigured: true,
    callbackCredentialVersion: 1,
    callbackCredentialStatus: "active",
    pushNotifications: "configured",
    mandateDigest,
    mandateStatus: "owner_signed",
    remoteEventTimestamp: undefined,
    updatedAt: new Date().toISOString()
  });
  await firstStore.put("__system__", "__system__", "remote-a2a-callback-route", callbackId, {
    id: callbackId,
    tenantId,
    ownerId,
    integrationId: "partner-agent",
    delegationId,
    remoteTaskId: "remote-task-callback-1",
    tokenHash: "cd".repeat(32),
    credentialVersion: 1,
    credentialStatus: "active",
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString()
  });

  const makeInput = (
    id: string, timestamp: string, state: string, bodyText: string, credentialVersion = 1
  ) => ({
    tenantId,
    ownerId,
    delegationId,
    expectedRemoteTaskId: "remote-task-callback-1",
    eventId: id,
    eventDigest: createHash("sha256").update(bodyText).digest("hex"),
    eventType: "statusUpdate",
    eventTimestamp: timestamp,
    credentialVersion,
    receivedAt: new Date().toISOString(),
    patch: {
      state,
      stateCategory: state === "TASK_STATE_WORKING" ? "working" :
        state === "TASK_STATE_COMPLETED" ? "completed" : "submitted"
    },
    audit: {
      id: randomUUID(),
      tenantId,
      actorId: ownerId,
      agentId: "remote-a2a",
      eventType: "a2a.remote_task.callback_received",
      targetId: delegationId,
      inputDigest: createHash("sha256").update(bodyText).digest("hex"),
      outcome: "success" as const,
      createdAt: new Date().toISOString()
    }
  });

  const [first, second] = await Promise.all([
    firstStore.commitRemoteA2ACallback(makeInput(
      eventId, eventTimestamp, "TASK_STATE_WORKING", "CALLBACK PRIVATE TEXT SHOULD NOT BE STORED"
    )),
    secondStore.commitRemoteA2ACallback(makeInput(
      eventId, eventTimestamp, "TASK_STATE_WORKING", "CALLBACK PRIVATE TEXT SHOULD NOT BE STORED"
    ))
  ]);
  assert.deepEqual(new Set([first, second]), new Set(["applied", "duplicate"]));
  const saved = await firstStore.get<Record<string, unknown>>(
    tenantId, ownerId, "remote-a2a-delegation", delegationId
  );
  assert.equal(saved?.stateCategory, "working");
  assert.equal(saved?.remoteEventTimestamp, eventTimestamp);
  const receipts = await firstStore.list<Record<string, unknown>>(
    tenantId, ownerId, "remote-a2a-callback"
  );
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0]?.result, "applied");
  const encryptedReceipt = await admin.query(
    "SELECT payload_ciphertext FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='remote-a2a-callback' AND record_id=$3",
    [tenantId, ownerId, eventId]
  );
  assert.equal(encryptedReceipt.rowCount, 1);
  assert.equal(
    Buffer.from(encryptedReceipt.rows[0]!.payload_ciphertext).includes(Buffer.from("CALLBACK PRIVATE TEXT SHOULD NOT BE STORED")),
    false
  );

  const stale = await firstStore.commitRemoteA2ACallback(makeInput(
    staleEventId, new Date(Date.parse(eventTimestamp) - 30_000).toISOString(),
    "TASK_STATE_SUBMITTED", "older callback event"
  ));
  assert.equal(stale, "stale");
  const stillWorking = await secondStore.get<Record<string, unknown>>(
    tenantId, ownerId, "remote-a2a-delegation", delegationId
  );
  assert.equal(stillWorking?.stateCategory, "working");

  const artifactInput = (
    id: string, timestamp: string, content: string, digestSource: string
  ) => {
    const base = makeInput(id, timestamp, "TASK_STATE_WORKING", digestSource);
    return {
      ...base,
      eventType: "artifactUpdate",
      patch: {
        ...base.patch,
        outputText: [content],
        appendOutputText: true,
        outputLimit: 500
      }
    };
  };
  const artifactA = await firstStore.commitRemoteA2ACallback(artifactInput(
    artifactAId, new Date(Date.parse(eventTimestamp) + 1_000).toISOString(), "A".repeat(300), "artifact chunk A"
  ));
  const artifactB = await firstStore.commitRemoteA2ACallback(artifactInput(
    artifactBId, new Date(Date.parse(eventTimestamp) + 2_000).toISOString(), "B".repeat(300), "artifact chunk B"
  ));
  assert.equal(artifactA, "applied");
  assert.equal(artifactB, "applied");
  const bounded = await secondStore.get<Record<string, unknown>>(
    tenantId, ownerId, "remote-a2a-delegation", delegationId
  );
  assert.equal(Array.isArray(bounded?.outputText), true);
  assert.equal((bounded?.outputText as string[]).join(""), "A".repeat(300) + "B".repeat(200));
  assert.equal((bounded?.outputText as string[]).join("").length, 500);
  const audit = await admin.query(
    "SELECT event_type FROM toman_agent_audit WHERE target_id=$1 AND event_type LIKE 'a2a.remote_task.callback%'",
    [delegationId]
  );
  assert.equal(audit.rowCount, 4);
  assert.ok(audit.rows.some((row) => row.event_type === "a2a.remote_task.callback_stale"));

  const rotateAudit = {
    id: randomUUID(),
    tenantId,
    actorId: ownerId,
    agentId: "remote-a2a",
    eventType: "a2a.callback_credential.rotated",
    targetId: delegationId,
    inputDigest: createHash("sha256").update("rotate callback credential version 1 to 2").digest("hex"),
    outcome: "success" as const,
    createdAt: new Date().toISOString()
  };
  const rotateInput = {
    tenantId,
    ownerId,
    delegationId,
    callbackId,
    expectedRemoteTaskId: "remote-task-callback-1",
    expectedCredentialVersion: 1,
    nextTokenHash: createHash("sha256").update("new callback bearer secret").digest("hex"),
    rotatedAt: new Date().toISOString(),
    audit: rotateAudit
  };
  const inFlight = await Promise.all([
    firstStore.rotateRemoteA2ACallbackCredential(rotateInput),
    secondStore.commitRemoteA2ACallback(makeInput(
      inFlightOldCredentialEventId,
      new Date(Date.parse(eventTimestamp) + 3_000).toISOString(),
      "TASK_STATE_WORKING",
      "callback racing credential rotation",
      1
    ))
  ]);
  assert.deepEqual(inFlight[0], { status: "rotated", credentialVersion: 2 });
  assert.ok(["applied", "credential_rotated"].includes(inFlight[1]),
    "an old callback may finish before rotation, or must be rejected after rotation");
  const rotatedRecord = await secondStore.get<Record<string, unknown>>(
    tenantId, ownerId, "remote-a2a-delegation", delegationId
  );
  const rotatedRoute = await secondStore.get<Record<string, unknown>>(
    "__system__", "__system__", "remote-a2a-callback-route", callbackId
  );
  assert.equal(rotatedRecord?.callbackCredentialVersion, 2);
  assert.equal(rotatedRecord?.callbackCredentialStatus, "active");
  assert.equal(rotatedRoute?.credentialVersion, 2);
  assert.equal(rotatedRoute?.credentialStatus, "active");
  assert.equal(rotatedRoute?.tokenHash, rotateInput.nextTokenHash);
  assert.notEqual(rotatedRoute?.tokenHash, "cd".repeat(32));

  const oldAfterRotation = await secondStore.commitRemoteA2ACallback(makeInput(
    afterRotationOldCredentialEventId,
    new Date(Date.parse(eventTimestamp) + 4_000).toISOString(),
    "TASK_STATE_WORKING",
    "old callback bearer after rotation",
    1
  ));
  assert.equal(oldAfterRotation, "credential_rotated");
  const newVersionAccepted = await firstStore.commitRemoteA2ACallback(makeInput(
    newCredentialEventId,
    new Date(Date.parse(eventTimestamp) + 5_000).toISOString(),
    "TASK_STATE_WORKING",
    "new callback bearer after rotation",
    2
  ));
  assert.equal(newVersionAccepted, "applied");
  const auditAfterRotation = await admin.query(
    "SELECT event_type FROM toman_agent_audit WHERE target_id=$1 AND event_type LIKE 'a2a.remote_task.callback%'",
    [delegationId]
  );
  assert.ok(auditAfterRotation.rowCount === 5 || auditAfterRotation.rowCount === 6,
    "only callbacks committed before or with the active credential version should be audited");

  const revokedAt = new Date().toISOString();
  const revocationDigest = createHash("sha256").update("owner-signed-revocation-proof").digest("hex");
  const revoked = await firstStore.revokeRemoteA2AMandate({
    tenantId,
    ownerId,
    delegationId,
    expectedMandateDigest: mandateDigest,
    revokedAt,
    revocation: {
      keyId: "owner-key-test",
      signature: "test-signature-proof",
      signedPayloadDigest: revocationDigest
    },
    audit: {
      id: randomUUID(),
      tenantId,
      actorId: ownerId,
      agentId: "remote-a2a",
      eventType: "a2a.mandate.revoked",
      targetId: delegationId,
      inputDigest: revocationDigest,
      outcome: "success",
      createdAt: revokedAt
    }
  });
  assert.equal(revoked, "revoked");
  const revokedRecord = await secondStore.get<Record<string, unknown>>(
    tenantId, ownerId, "remote-a2a-delegation", delegationId
  );
  assert.equal(revokedRecord?.mandateStatus, "revoked");
  assert.equal(revokedRecord?.revokedAt, revokedAt);
  assert.equal(revokedRecord?.callbackConfigured, false);
  assert.equal(revokedRecord?.callbackCredentialStatus, "revoked");
  assert.equal(revokedRecord?.callbackCredentialVersion, 2);
  assert.equal(revokedRecord?.pushNotifications, "revoked");
  assert.equal(await secondStore.get(
    "__system__", "__system__", "remote-a2a-callback-route", callbackRouteId
  ), undefined, "revocation must delete its task-scoped callback route");
  const postRevokeSyncAt = new Date().toISOString();
  const syncAfterRevocation = await secondStore.commitRemoteA2ATaskSync({
    tenantId,
    ownerId,
    delegationId,
    expectedRemoteTaskId: "remote-task-callback-1",
    patch: {
      state: "TASK_STATE_COMPLETED",
      stateCategory: "completed",
      outputText: ["POLL OUTPUT MUST NOT BE STORED AFTER REVOCATION"],
      updatedAt: postRevokeSyncAt,
      lastSyncedAt: postRevokeSyncAt
    },
    audit: {
      id: randomUUID(),
      tenantId,
      actorId: ownerId,
      agentId: "remote-a2a",
      eventType: "a2a.remote_task.refreshed",
      targetId: delegationId,
      inputDigest: createHash("sha256").update("poll after revocation").digest("hex"),
      outcome: "success",
      createdAt: postRevokeSyncAt
    }
  });
  assert.equal(syncAfterRevocation, "revoked");
  const postRevocation = await secondStore.commitRemoteA2ACallback({
    ...makeInput(
      postRevocationEventId,
      new Date(Date.parse(revokedAt) + 1_000).toISOString(),
      "TASK_STATE_FAILED",
      "late callback after mandate revocation"
    ),
    audit: {
      id: randomUUID(),
      tenantId,
      actorId: ownerId,
      agentId: "remote-a2a",
      eventType: "a2a.remote_task.callback_received",
      targetId: delegationId,
      inputDigest: createHash("sha256").update("late callback after mandate revocation").digest("hex"),
      outcome: "success",
      createdAt: new Date().toISOString()
    }
  });
  assert.equal(postRevocation, "revoked");
  const afterLateEvent = await firstStore.get<Record<string, unknown>>(
    tenantId, ownerId, "remote-a2a-delegation", delegationId
  );
  assert.equal(afterLateEvent?.stateCategory, "completed", "polling can reconcile remote state after revocation");
  assert.equal((afterLateEvent?.outputText as string[]).join(""), "A".repeat(300) + "B".repeat(200),
    "polling after revocation must not replace the last accepted output");
  assert.equal(afterLateEvent?.mandateStatus, "revoked");
  const receiptsAfterRevoke = await firstStore.list<Record<string, unknown>>(
    tenantId, ownerId, "remote-a2a-callback"
  );
  assert.ok(receiptsAfterRevoke.length === 5 || receiptsAfterRevoke.length === 6,
    "only callbacks committed before or with the active credential version should retain receipts");
  const revocationAudit = await admin.query(
    "SELECT event_type FROM toman_agent_audit WHERE target_id=$1 AND event_type='a2a.mandate.revoked'",
    [delegationId]
  );
  assert.equal(revocationAudit.rowCount, 1);

  const approvalId = randomUUID();
  const approvalCreatedAt = new Date().toISOString();
  const purchaseApproval = {
    id: approvalId,
    tenantId,
    ownerId,
    toolName: "commerce.purchase",
    risk: "external" as const,
    summary: "Purchase 3 units with a maximum total of 125000 TOMAN",
    input: {
      schemaVersion: 1,
      actionClass: "purchase_intent",
      merchantRef: "merchant-pg-test",
      productRef: "SKU-PG-1",
      quantity: 3,
      asset: "TOMAN",
      maxTotal: "125000",
      liveQuoteValidated: false,
      executionRequiresFreshQuote: true
    },
    status: "pending" as const,
    createdAt: approvalCreatedAt,
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  };
  await firstStore.put(tenantId, ownerId, "approval", approvalId, purchaseApproval);
  const approvalDigest = pendingApprovalDigest(purchaseApproval);
  const makeApprovalDecision = (decision: "approved" | "rejected") => {
    const decidedAt = new Date().toISOString();
    return {
      tenantId,
      ownerId,
      approvalId,
      expectedApprovalDigest: approvalDigest,
      decision,
      decidedAt,
      audit: {
        id: randomUUID(),
        tenantId,
        actorId: ownerId,
        agentId: "mcp-approval-gate",
        eventType: decision === "approved" ? "approval.accepted" : "approval.rejected",
        targetId: approvalId,
        inputDigest: approvalDigest,
        outcome: decision === "approved" ? "success" as const : "denied" as const,
        createdAt: decidedAt
      }
    };
  };
  const approvalRace = await Promise.all([
    firstStore.decideApproval(makeApprovalDecision("approved")),
    secondStore.decideApproval(makeApprovalDecision("rejected"))
  ]);
  assert.equal(approvalRace.filter((value) => value === "approved" || value === "rejected").length, 1);
  assert.equal(approvalRace.filter((value) => value === "conflict").length, 1);
  const decidedApproval = await secondStore.get<Record<string, unknown>>(
    tenantId, ownerId, "approval", approvalId
  );
  assert.ok(decidedApproval?.status === "approved" || decidedApproval?.status === "rejected");
  assert.equal(decidedApproval?.decisionBy, ownerId);
  assert.equal(typeof decidedApproval?.decidedAt, "string");
  const approvalAudit = await admin.query(
    "SELECT event_type FROM toman_agent_audit WHERE target_id=$1 AND event_type IN ('approval.accepted','approval.rejected')",
    [approvalId]
  );
  assert.equal(approvalAudit.rowCount, 1, "one atomic decision and one audit event must win");
  const replayDecision = await firstStore.decideApproval(makeApprovalDecision("approved"));
  assert.equal(replayDecision, "conflict", "a decided approval must not be replayed");
  await admin.query(
    "DELETE FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='approval' AND record_id=$3",
    [tenantId, ownerId, approvalId]
  );
  await admin.query("DELETE FROM toman_agent_audit WHERE target_id=$1", [approvalId]);

});

test("PostgreSQL A2A submission journal is encrypted, owner-scoped and single-writer", {
  skip: !databaseUrl
}, async (t) => {
  if (!databaseUrl) return;
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  const firstStore = new PostgresAgentStore({ connectionString: databaseUrl, encryptionKeyHex: orgEncryptionKey });
  const secondStore = new PostgresAgentStore({ connectionString: databaseUrl, encryptionKeyHex: orgEncryptionKey });
  const tenantId = "pg-a2a-submission-tenant";
  const ownerId = "pg-a2a-submission-owner";
  const attemptId = randomUUID();
  const record = {
    id: attemptId,
    tenantId,
    ownerId,
    integrationId: "partner-agent",
    messageId: randomUUID(),
    taskDigest: createHash("sha256").update("submission-task").digest("hex"),
    mandateDigest: createHash("sha256").update("submission-mandate").digest("hex"),
    status: "submission_unknown" as const,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastErrorCode: "REMOTE_A2A_REQUEST_TIMEOUT" as const
  };
  t.after(async () => {
    await Promise.allSettled([firstStore.close(), secondStore.close()]);
    await admin.query(
      "DELETE FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='remote-a2a-submission-attempt' AND record_id=$3",
      [tenantId, ownerId, attemptId]
    );
    await admin.end();
  });
  await firstStore.initialize();
  await secondStore.initialize();

  const [createdA, createdB] = await Promise.all([
    firstStore.putIfAbsent(tenantId, ownerId, "remote-a2a-submission-attempt", attemptId, record),
    secondStore.putIfAbsent(tenantId, ownerId, "remote-a2a-submission-attempt", attemptId, record)
  ]);
  assert.deepEqual(new Set([createdA, createdB]), new Set([true, false]));

  const persisted = await secondStore.get<typeof record>(
    tenantId, ownerId, "remote-a2a-submission-attempt", attemptId
  );
  assert.deepEqual(persisted, record);
  assert.equal(await secondStore.get(
    "different-tenant", ownerId, "remote-a2a-submission-attempt", attemptId
  ), undefined);
  assert.equal(await secondStore.get(
    tenantId, "different-owner", "remote-a2a-submission-attempt", attemptId
  ), undefined);

  const encrypted = await admin.query(
    "SELECT payload_ciphertext FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='remote-a2a-submission-attempt' AND record_id=$3",
    [tenantId, ownerId, attemptId]
  );
  assert.equal(encrypted.rowCount, 1);
  assert.ok(Buffer.isBuffer(encrypted.rows[0]!.payload_ciphertext));
  assert.equal(
    Buffer.from(encrypted.rows[0]!.payload_ciphertext).includes(Buffer.from(record.messageId)),
    false,
    "stable A2A message identifiers must remain encrypted at rest"
  );
});

test("PostgreSQL owner-key rotation is atomic, preserves encrypted history and rejects stale writers", {
  skip: !databaseUrl
}, async (t) => {
  if (!databaseUrl) return;
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  const firstStore = new PostgresAgentStore({ connectionString: databaseUrl, encryptionKeyHex: orgEncryptionKey });
  const secondStore = new PostgresAgentStore({ connectionString: databaseUrl, encryptionKeyHex: orgEncryptionKey });
  const tenantId = "pg-a2a-key-rotation-tenant";
  const ownerId = "pg-a2a-key-rotation-owner";
  const oldKeyId = randomUUID();
  const nextAId = randomUUID();
  const nextBId = randomUUID();
  const oldKey = {
    id: "active", tenantId, ownerId, keyId: oldKeyId, algorithm: "ECDSA-P256-SHA256",
    publicKeyJwk: { kty: "EC", crv: "P-256", x: "A".repeat(43), y: "B".repeat(43) },
    createdAt: new Date().toISOString()
  };
  const nextKey = (keyId: string) => ({
    ...oldKey, keyId, publicKeyJwk: { ...oldKey.publicKeyJwk, x: "C".repeat(43), y: "D".repeat(43) },
    createdAt: new Date().toISOString()
  });
  const audit = (keyId: string): AgentAuditEvent => ({
    id: randomUUID(), tenantId, actorId: ownerId, agentId: "remote-a2a",
    eventType: "a2a.owner_key.rotated", targetId: keyId,
    inputDigest: createHash("sha256").update(keyId).digest("hex"),
    outcome: "success", createdAt: new Date().toISOString()
  });
  t.after(async () => {
    await Promise.allSettled([firstStore.close(), secondStore.close()]);
    await admin.query(
      "DELETE FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind IN ('a2a-owner-signing-key','a2a-owner-signing-key-history')",
      [tenantId, ownerId]
    );
    await admin.query("DELETE FROM toman_agent_audit WHERE tenant_id=$1 AND actor_id=$2", [tenantId, ownerId]);
    await admin.end();
  });
  await firstStore.initialize();
  await secondStore.initialize();
  assert.equal(await firstStore.putIfAbsent(tenantId, ownerId, "a2a-owner-signing-key", "active", oldKey), true);
  const outcomes = await Promise.all([
    firstStore.rotateA2AOwnerSigningKey({
      tenantId, ownerId, expectedKeyId: oldKeyId, nextKey: nextKey(nextAId), audit: audit(nextAId)
    }),
    secondStore.rotateA2AOwnerSigningKey({
      tenantId, ownerId, expectedKeyId: oldKeyId, nextKey: nextKey(nextBId), audit: audit(nextBId)
    })
  ]);
  assert.deepEqual([...outcomes].sort(), ["conflict", "rotated"]);
  const active = await firstStore.get<{ keyId: string }>(tenantId, ownerId, "a2a-owner-signing-key", "active");
  assert.ok(active?.keyId === nextAId || active?.keyId === nextBId);
  const historical = await secondStore.get<typeof oldKey>(
    tenantId, ownerId, "a2a-owner-signing-key-history", oldKeyId
  );
  assert.deepEqual(historical, oldKey);
  const rows = await admin.query(
    "SELECT record_kind,record_id,payload_ciphertext FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind IN ('a2a-owner-signing-key','a2a-owner-signing-key-history')",
    [tenantId, ownerId]
  );
  assert.equal(rows.rowCount, 2);
  for (const row of rows.rows) {
    assert.ok(Buffer.isBuffer(row.payload_ciphertext));
    assert.equal(Buffer.from(row.payload_ciphertext).includes(Buffer.from(oldKeyId)), false);
  }
  const auditRows = await admin.query(
    "SELECT event_type FROM toman_agent_audit WHERE tenant_id=$1 AND actor_id=$2 AND event_type='a2a.owner_key.rotated'",
    [tenantId, ownerId]
  );
  assert.equal(auditRows.rowCount, 1, "only the winning rotation may commit its audit event");
});


test("PostgreSQL tenant A2A registry activation uses encrypted revision CAS and atomic audit across workers", {
  skip: !databaseUrl
}, async (t) => {
  if (!databaseUrl) return;
  const adminPool = new Pool({ connectionString: databaseUrl, max: 2 });
  const key = "ef".repeat(32);
  const firstStore = new PostgresAgentStore({ connectionString: databaseUrl, encryptionKeyHex: key });
  const secondStore = new PostgresAgentStore({ connectionString: databaseUrl, encryptionKeyHex: key });
  const tenantId = "pg-a2a-registry-" + randomUUID();
  const ownerId = "__tenant_a2a_registry__";
  const agentId = "partner-" + randomUUID().slice(0, 8);
  const tokenEnv = "AGENT_REMOTE_A2A_TOKEN_PG_TEST";
  const env = { ...process.env, [tokenEnv]: "integration-test-only-token" };
  const actor: Principal = {
    subject: "pg-tenant-admin",
    tenantId,
    scopes: ["a2a:admin"],
    roles: ["tenant_admin"]
  };
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const exported = pair.publicKey.export({ format: "jwk" });
  const jwk = { kty: "EC" as const, crv: "P-256" as const, x: exported.x!, y: exported.y! };
  const firstRegistry = new TenantA2ARegistry(firstStore, env);
  const secondRegistry = new TenantA2ARegistry(secondStore, env);

  t.after(async () => {
    await Promise.allSettled([firstStore.close(), secondStore.close()]);
    await adminPool.query("DELETE FROM toman_agent_audit WHERE tenant_id=$1", [tenantId]);
    await adminPool.query(
      "DELETE FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='tenant-a2a-registration'",
      [tenantId, ownerId]
    );
    await adminPool.end();
  });
  await firstStore.initialize();
  await secondStore.initialize();

  // Force an audit-ID collision after the record INSERT has started. The
  // method must roll the record back rather than leave a registration without
  // its matching audit event.
  const rollbackId = agentId + "-rollback";
  const collisionAudit: AgentAuditEvent = {
    id: randomUUID(),
    tenantId,
    actorId: actor.subject,
    agentId: "a2a-registry",
    eventType: "test.a2a.audit_collision_seed",
    targetId: rollbackId,
    inputDigest: createHash("sha256").update("a2a-audit-collision").digest("hex"),
    outcome: "success",
    createdAt: new Date().toISOString()
  };
  await firstStore.appendAudit(collisionAudit);
  await assert.rejects(
    () => firstStore.putIfAbsentWithAudit(
      tenantId,
      ownerId,
      "tenant-a2a-registration",
      rollbackId,
      { id: rollbackId, tenantId, ownerId, revision: 1 },
      collisionAudit
    ),
    /duplicate key/i
  );
  assert.equal(
    await firstStore.get(tenantId, ownerId, "tenant-a2a-registration", rollbackId),
    undefined,
    "failed audit insert must roll back the newly inserted registration"
  );

  const registrationInput = {
    id: agentId,
    name: "PostgreSQL A2A Integration Partner",
    baseUrl: "https://partner.example.org/a2a",
    tokenEnv,
    allowedSkills: ["summarize"],
    mandateAcceptancePublicKeyJwk: jwk,
    agentCardVerificationPublicKeyJwk: jwk,
    enabled: false
  };
  const registrationOutcomes = await Promise.allSettled([
    firstRegistry.register(actor, registrationInput),
    secondRegistry.register(actor, registrationInput)
  ]);
  assert.equal(registrationOutcomes.filter((result) => result.status === "fulfilled").length, 1);
  const rejectedRegistration = registrationOutcomes.find((result) => result.status === "rejected");
  assert.ok(rejectedRegistration && rejectedRegistration.status === "rejected");
  assert.match(String(rejectedRegistration.reason), /A2A_REGISTRY_ENTRY_ALREADY_EXISTS/);
  const registered = registrationOutcomes.find((result) => result.status === "fulfilled");
  assert.ok(registered && registered.status === "fulfilled");
  assert.equal(registered.value.registration.enabled, false);
  assert.equal(registered.value.registration.revision, 1);
  const registrationAudit = await adminPool.query(
    "SELECT event_type FROM toman_agent_audit WHERE tenant_id=$1 AND target_id=$2 AND event_type='a2a.registry.registered'",
    [tenantId, agentId]
  );
  assert.equal(registrationAudit.rowCount, 1, "the losing concurrent registration must not leave an orphan audit event");

  const plaintext = await adminPool.query(
    "SELECT payload_ciphertext,record_revision FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='tenant-a2a-registration' AND record_id=$3",
    [tenantId, ownerId, agentId]
  );
  assert.equal(plaintext.rowCount, 1);
  assert.equal(Number(plaintext.rows[0]?.record_revision), 1);
  assert.equal(
    Buffer.from(plaintext.rows[0]!.payload_ciphertext).includes(Buffer.from("integration-test-only-token")),
    false
  );

  // Simulate a row written before record_revision was introduced, then
  // verify lazy migration through two independent PostgreSQL store instances.
  await adminPool.query(
    "UPDATE toman_agent_records SET record_revision=NULL WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='tenant-a2a-registration' AND record_id=$3",
    [tenantId, ownerId, agentId]
  );
  const [legacyReadA, legacyReadB] = await Promise.all([
    firstStore.get<{ revision: number }>(tenantId, ownerId, "tenant-a2a-registration", agentId),
    secondStore.get<{ revision: number }>(tenantId, ownerId, "tenant-a2a-registration", agentId)
  ]);
  assert.equal(legacyReadA?.revision, 1);
  assert.equal(legacyReadB?.revision, 1);
  const legacyRevision = await adminPool.query(
    "SELECT record_revision FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='tenant-a2a-registration' AND record_id=$3",
    [tenantId, ownerId, agentId]
  );
  assert.equal(Number(legacyRevision.rows[0]?.record_revision), 1);

  const proof = await firstRegistry.recordPreflight(actor, agentId, {
    checkedAt: new Date().toISOString(), ready: true, blockers: []
  });
  assert.equal(proof.registrationRevision, 2);
  const [activationA, activationB] = await Promise.allSettled([
    firstRegistry.activate(actor, agentId, {
      expectedRevision: proof.registrationRevision,
      preflightDigest: proof.preflightDigest,
      confirmActivation: true
    }),
    secondRegistry.activate(actor, agentId, {
      expectedRevision: proof.registrationRevision,
      preflightDigest: proof.preflightDigest,
      confirmActivation: true
    })
  ]);
  assert.equal([activationA, activationB].filter((result) => result.status === "fulfilled").length, 1);
  assert.equal([activationA, activationB].filter((result) => result.status === "rejected").length, 1);

  const active = await firstRegistry.get(actor, agentId);
  assert.equal(active.enabled, true);
  assert.equal(active.status, "active");
  assert.equal(active.revision, 3);
  const metadata = await adminPool.query(
    "SELECT record_revision FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='tenant-a2a-registration' AND record_id=$3",
    [tenantId, ownerId, agentId]
  );
  assert.equal(Number(metadata.rows[0]?.record_revision), 3);
  const audit = await adminPool.query(
    "SELECT event_type FROM toman_agent_audit WHERE tenant_id=$1 AND target_id=$2 ORDER BY created_at",
    [tenantId, agentId]
  );
  assert.deepEqual(
    audit.rows.map((row) => row.event_type).sort(),
    ["a2a.registry.activated", "a2a.registry.preflight_recorded", "a2a.registry.registered"].sort()
  );
});

test("PostgreSQL shipment tracking encrypts records and commits event plus audit atomically", {
  skip: !databaseUrl
}, async (t) => {
  if (!databaseUrl) return;
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  const store = new PostgresAgentStore({ connectionString: databaseUrl, encryptionKeyHex: orgEncryptionKey });
  const tenantId = "logistics-pg-tenant";
  const ownerId = "logistics-pg-owner";
  const shipmentId = "logistics-pg-" + randomUUID();
  const createdAt = new Date().toISOString();
  const createAuditId = randomUUID();
  await store.initialize();
  t.after(async () => {
    await store.close();
    await admin.query("DELETE FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='shipment-tracking' AND record_id=$3", [tenantId, ownerId, shipmentId]);
    await admin.query("DELETE FROM toman_agent_audit WHERE tenant_id=$1 AND actor_id=$2 AND target_id=$3", [tenantId, ownerId, shipmentId]);
    await admin.end();
  });

  const created = await store.createShipmentTracking(tenantId, ownerId, {
    shipmentId, status: "quoted", events: []
  }, {
    id: createAuditId, tenantId, actorId: ownerId, agentId: "logistics-domain",
    eventType: "shipment.created", targetId: shipmentId, outcome: "success", createdAt
  });
  assert.equal(created, true);
  assert.equal(await store.createShipmentTracking(tenantId, ownerId, {
    shipmentId, status: "quoted", events: []
  }, {
    id: randomUUID(), tenantId, actorId: ownerId, agentId: "logistics-domain",
    eventType: "shipment.created", targetId: shipmentId, outcome: "success", createdAt
  }), false);

  const raw = await admin.query(
    "SELECT payload_ciphertext FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind='shipment-tracking' AND record_id=$3",
    [tenantId, ownerId, shipmentId]
  );
  assert.equal(raw.rowCount, 1);
  assert.ok(Buffer.isBuffer(raw.rows[0]!.payload_ciphertext));
  assert.notEqual(raw.rows[0]!.payload_ciphertext.toString("utf8"), JSON.stringify({
    shipmentId, status: "quoted", events: []
  }));

  const rejectedEvent = {
    id: randomUUID(), shipmentId, source: "operator" as const, sourceId: ownerId,
    sourceEventId: "rollback-event", eventType: "note", occurredAt: createdAt,
    receivedAt: createdAt, payloadDigest: createHash("sha256").update("rollback").digest("hex"),
    verified: true
  };
  await assert.rejects(() => store.appendShipmentTrackingEvent(tenantId, ownerId, shipmentId, rejectedEvent, {
    id: createAuditId, tenantId, actorId: ownerId, agentId: "logistics-domain",
    eventType: "shipment.tracking_event", targetId: shipmentId, outcome: "success", createdAt
  }));
  assert.equal((await store.get<{status:string;events:unknown[]}>(tenantId, ownerId, "shipment-tracking", shipmentId))?.status, "quoted");

  const makeEvent = (sourceEventId: string) => ({
    id: randomUUID(), shipmentId, source: "operator" as const, sourceId: ownerId,
    sourceEventId, eventType: "note", occurredAt: createdAt, receivedAt: createdAt,
    payloadDigest: createHash("sha256").update(sourceEventId).digest("hex"), verified: true
  });
  const [one, two] = await Promise.all([
    store.appendShipmentTrackingEvent(tenantId, ownerId, shipmentId, makeEvent("parallel-one"), {
      id: randomUUID(), tenantId, actorId: ownerId, agentId: "logistics-domain",
      eventType: "shipment.tracking_event", targetId: shipmentId, outcome: "success", createdAt
    }),
    store.appendShipmentTrackingEvent(tenantId, ownerId, shipmentId, makeEvent("parallel-two"), {
      id: randomUUID(), tenantId, actorId: ownerId, agentId: "logistics-domain",
      eventType: "shipment.tracking_event", targetId: shipmentId, outcome: "success", createdAt
    })
  ]);
  assert.equal(one.outcome, "appended");
  assert.equal(two.outcome, "appended");
  const final = await store.get<{status:string;events:unknown[]}>(tenantId, ownerId, "shipment-tracking", shipmentId);
  assert.equal(final?.status, "quoted");
  assert.equal(final?.events.length, 2);
});

const orgEncryptionKey = "ef".repeat(32);

test("PostgreSQL organization records are encrypted and role revisions are audited with atomic CAS", {
  skip: !databaseUrl
}, async (t) => {
  if (!databaseUrl) return;
  const tenantId = "pg-organization-tenant-" + randomUUID();
  const actor: Principal = {
    tenantId, subject: "pg-organization-admin",
    scopes: ["organizations:create", "organizations:members:write"],
    roles: []
  };
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  const first = new PostgresAgentStore({ connectionString: databaseUrl, encryptionKeyHex: orgEncryptionKey });
  const second = new PostgresAgentStore({ connectionString: databaseUrl, encryptionKeyHex: orgEncryptionKey });
  let organizationId: string | undefined;
  t.after(async () => {
    await Promise.allSettled([first.close(), second.close()]);
    if (organizationId) {
      await admin.query("DELETE FROM toman_agent_audit WHERE target_id=$1", [organizationId]);
      await admin.query(
        "DELETE FROM toman_agent_records WHERE tenant_id=$1 AND owner_id='__toman_org_registry__' AND record_kind='organization' AND record_id=$2",
        [tenantId, organizationId]
      );
    }
    await admin.end();
  });
  await first.initialize();
  await second.initialize();
  const service = new OrganizationAccessService(first);
  const organization = await service.create(actor, "PostgreSQL Encrypted Organization");
  organizationId = organization.id;

  const stored = await admin.query(
    "SELECT payload_ciphertext,payload_iv,payload_tag,record_revision FROM toman_agent_records WHERE tenant_id=$1 AND owner_id='__toman_org_registry__' AND record_kind='organization' AND record_id=$2",
    [tenantId, organization.id]
  );
  assert.equal(stored.rowCount, 1);
  assert.ok(Buffer.isBuffer(stored.rows[0]!.payload_ciphertext));
  assert.notEqual(stored.rows[0]!.payload_ciphertext.toString("utf8"), JSON.stringify(organization));
  assert.equal(Number(stored.rows[0]!.record_revision), 1);

  const snapshotA = await first.get<typeof organization>(tenantId, "__toman_org_registry__", "organization", organization.id);
  const snapshotB = await second.get<typeof organization>(tenantId, "__toman_org_registry__", "organization", organization.id);
  assert.ok(snapshotA && snapshotB);
  const makeNext = (current: typeof organization, name: string) => ({
    ...current, name, revision: current.revision + 1, updatedAt: new Date().toISOString()
  });
  const makeAudit = (label: string): AgentAuditEvent => ({
    id: randomUUID(), tenantId, actorId: actor.subject, agentId: "organization-postgres-test",
    eventType: "organization.concurrent." + label, targetId: organization.id,
    outcome: "success", createdAt: new Date().toISOString()
  });
  const outcomes = await Promise.all([
    first.compareAndSwapWithAudit(
      tenantId, "__toman_org_registry__", "organization", organization.id, 1,
      makeNext(snapshotA, "Concurrent A"), makeAudit("a")
    ),
    second.compareAndSwapWithAudit(
      tenantId, "__toman_org_registry__", "organization", organization.id, 1,
      makeNext(snapshotB, "Concurrent B"), makeAudit("b")
    )
  ]);
  assert.equal(outcomes.filter(Boolean).length, 1);
  const auditRows = await admin.query(
    "SELECT event_type FROM toman_agent_audit WHERE tenant_id=$1 AND target_id=$2",
    [tenantId, organization.id]
  );
  assert.equal(auditRows.rowCount, 2, "create plus exactly one winning revision must be audited");
});


test("PostgreSQL shipment event writes revalidate organization membership and share in the transaction", {
  skip: !databaseUrl
}, async (t) => {
  if (!databaseUrl) return;
  const tenantId = "pg-shipment-access-" + randomUUID();
  const ownerId = "pg-shipment-owner";
  const memberId = "pg-shipment-operator";
  const owner: Principal = {
    tenantId, subject: ownerId,
    scopes: ["organizations:create", "organizations:members:write", "organizations:shipments:share"],
    roles: []
  };
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  const store = new PostgresAgentStore({
    connectionString: databaseUrl, encryptionKeyHex: "23".repeat(32)
  });
  t.after(async () => {
    await store.close();
    await admin.query("DELETE FROM toman_agent_audit WHERE tenant_id=$1", [tenantId]);
    await admin.query("DELETE FROM toman_agent_records WHERE tenant_id=$1", [tenantId]);
    await admin.end();
  });
  await store.initialize();
  const access = new OrganizationAccessService(store);
  const organization = await access.create(owner, "PostgreSQL Shipment ACL");
  await access.addMember(owner, organization.id, memberId, ["logistics_operator"]);
  const shipmentId = "pg-shipment-" + randomUUID();
  const snapshot = {
    shipmentId, status: "quoted" as const, events: [], organizationId: organization.id
  };
  const createdAt = new Date().toISOString();
  assert.equal(await store.createShipmentTracking(tenantId, ownerId, snapshot, {
    id: randomUUID(), tenantId, actorId: ownerId, agentId: "postgres-org-test",
    eventType: "shipment.created", targetId: shipmentId, outcome: "success", createdAt
  }), true);
  await access.shareShipment(owner, organization.id, shipmentId, ownerId, memberId, "write");

  const makeEvent = (sourceEventId: string, status: "booked" | "assigned") => {
    const now = new Date().toISOString();
    return {
      id: randomUUID(), shipmentId, source: "operator" as const, sourceId: memberId,
      sourceEventId, eventType: "shipment." + status, status,
      occurredAt: now, receivedAt: now, payloadDigest: "ef".repeat(32), verified: true as const
    };
  };
  const makeAudit = (target: string): AgentAuditEvent => ({
    id: randomUUID(), tenantId, actorId: memberId, agentId: "postgres-org-test",
    eventType: "shipment.tracking_event", targetId: shipmentId, inputDigest: target,
    outcome: "success", createdAt: new Date().toISOString()
  });
  const firstWrite = await store.appendShipmentTrackingEvent(
    tenantId, ownerId, shipmentId, makeEvent("operator-booked-1", "booked"), makeAudit("booked")
  );
  assert.equal(firstWrite.snapshot.status, "booked");

  await access.updateMember(owner, organization.id, memberId, ["observer"]);
  await assert.rejects(
    () => store.appendShipmentTrackingEvent(
      tenantId, ownerId, shipmentId, makeEvent("operator-assigned-after-role-change", "assigned"),
      makeAudit("assigned")
    ),
    /SHIPMENT_ACCESS_DENIED/
  );
  const final = await store.get<typeof snapshot>(tenantId, ownerId, "shipment-tracking", shipmentId);
  assert.equal(final?.status, "booked", "a denied role-revoked write must leave the shipment unchanged");
});


test("PostgreSQL fleet assignment acceptance atomically updates shipment, driver index and audit", {
  skip: !databaseUrl
}, async (t) => {
  if (!databaseUrl) return;
  const tenantId = "pg-fleet-" + randomUUID();
  const ownerId = "pg-fleet-owner";
  const driverId = "pg-fleet-driver";
  const owner: Principal = {
    tenantId, subject: ownerId,
    scopes: ["organizations:create", "organizations:members:write", "fleet:write", "logistics:write"],
    roles: []
  };
  const driver: Principal = {
    tenantId, subject: driverId,
    scopes: ["fleet:driver:write", "logistics:driver:write", "logistics:write"],
    roles: []
  };
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  const store = new PostgresAgentStore({
    connectionString: databaseUrl, encryptionKeyHex: "47".repeat(32)
  });
  t.after(async () => {
    await store.close();
    await admin.query("DELETE FROM toman_agent_audit WHERE tenant_id=$1", [tenantId]);
    await admin.query("DELETE FROM toman_agent_records WHERE tenant_id=$1", [tenantId]);
    await admin.end();
  });
  await store.initialize();
  const organizations = new OrganizationAccessService(store);
  const fleet = new FleetService(store);
  const organization = await organizations.create(owner, "PostgreSQL Fleet Dispatch");
  await organizations.addMember(owner, organization.id, driverId, ["driver"]);
  const future = (hours: number) => new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
  await fleet.registerDriver(driver, organization.id, {
    subjectId: driverId, licenceExpiresAt: future(24 * 60),
    licenceEvidenceDigest: "91".repeat(32)
  });
  await fleet.reviewDriver(owner, organization.id, driverId, "verified", "92".repeat(32));
  const vehicle = await fleet.registerVehicle(owner, organization.id, {
    registrationReference: "pg-fleet-vehicle-reference",
    vehicleType: "truck", maxPayloadKg: 7000, capabilities: ["refrigerated"],
    registrationExpiresAt: future(24 * 60), insuranceExpiresAt: future(24 * 60),
    registrationEvidenceDigest: "93".repeat(32), insuranceEvidenceDigest: "94".repeat(32)
  });
  await fleet.reviewVehicle(owner, organization.id, vehicle.vehicleId, "verified", "95".repeat(32));

  const shipmentId = "pg-fleet-shipment-" + randomUUID();
  const now = new Date().toISOString();
  const snapshot = { shipmentId, status: "quoted" as const, events: [], organizationId: organization.id };
  assert.equal(await store.createShipmentTracking(tenantId, ownerId, snapshot, {
    id: randomUUID(), tenantId, actorId: ownerId, agentId: "pg-fleet-test",
    eventType: "shipment.created", targetId: shipmentId, outcome: "success", createdAt: now
  }), true);
  await store.appendShipmentTrackingEvent(tenantId, ownerId, shipmentId, {
    id: randomUUID(), shipmentId, source: "operator", sourceId: ownerId,
    sourceEventId: "pg-fleet-booked", eventType: "shipment.booked", status: "booked",
    occurredAt: now, receivedAt: now, payloadDigest: "96".repeat(32), verified: true
  }, {
    id: randomUUID(), tenantId, actorId: ownerId, agentId: "pg-fleet-test",
    eventType: "shipment.booked", targetId: shipmentId, outcome: "success", createdAt: now
  });

  const offer = await fleet.createAssignment(owner, organization.id, {
    shipmentId, driverSubjectId: driverId, vehicleId: vehicle.vehicleId,
    pickupAt: future(2), deliveryDueAt: future(8), cargoWeightKg: 1800,
    requiredCapabilities: ["refrigerated"], freightAmountMinor: 8800000, currencyCode: "IRR"
  });
  assert.equal(offer.status, "offered");
  const accepted = await fleet.respondToAssignment(driver, organization.id, shipmentId, true);
  assert.equal(accepted.status, "active");
  const assigned = await store.get<typeof snapshot>(tenantId, ownerId, "shipment-tracking", shipmentId);
  assert.equal(assigned?.status, "assigned");

  const indexId = createHash("sha256").update([tenantId, driverId, shipmentId].join("\u0000"), "utf8").digest("hex");
  const index = await store.get<{
    organizationId: string; shipmentId: string; driverSubjectId: string; assignmentId: string;
  }>(tenantId, "__toman_fleet_registry__", "fleet-driver-assignment", indexId);
  assert.equal(index?.assignmentId, offer.id);
  assert.equal(index?.driverSubjectId, driverId);

  const pickupAt = new Date().toISOString();
  await store.appendShipmentTrackingEvent(tenantId, ownerId, shipmentId, {
    id: randomUUID(), shipmentId, source: "driver", sourceId: driverId,
    sourceEventId: "pg-fleet-driver-pickup", eventType: "shipment.pickup_confirmed",
    status: "pickup_confirmed", occurredAt: pickupAt, receivedAt: pickupAt,
    payloadDigest: "97".repeat(32), verified: false
  }, {
    id: randomUUID(), tenantId, actorId: driverId, agentId: "pg-fleet-driver",
    eventType: "shipment.driver_tracking_event", targetId: shipmentId,
    outcome: "success", createdAt: pickupAt
  });

  await organizations.updateMember(owner, organization.id, driverId, ["observer"]);
  await assert.rejects(() => store.appendShipmentTrackingEvent(tenantId, ownerId, shipmentId, {
    id: randomUUID(), shipmentId, source: "driver", sourceId: driverId,
    sourceEventId: "pg-fleet-driver-after-revoke", eventType: "shipment.in_transit",
    status: "in_transit", occurredAt: new Date().toISOString(), receivedAt: new Date().toISOString(),
    payloadDigest: "98".repeat(32), verified: false
  }, {
    id: randomUUID(), tenantId, actorId: driverId, agentId: "pg-fleet-driver",
    eventType: "shipment.driver_tracking_event", targetId: shipmentId,
    outcome: "success", createdAt: new Date().toISOString()
  }), /SHIPMENT_ACCESS_DENIED/);
  const unchanged = await store.get<typeof snapshot>(tenantId, ownerId, "shipment-tracking", shipmentId);
  assert.equal(unchanged?.status, "pickup_confirmed");
});


test("PostgreSQL carrier webhook payloads are encrypted, replay-safe and reviewable with atomic Audit", {
  skip: !databaseUrl
}, async (t) => {
  if (!databaseUrl) return;
  const tenantId = "pg-carrier-webhook-" + randomUUID();
  const secretHex = "64".repeat(32);
  const adminUser: Principal = {
    tenantId, subject: "carrier-review-admin",
    scopes: ["organizations:create", "carrier:webhooks:review"], roles: []
  };
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  const store = new PostgresAgentStore({
    connectionString: databaseUrl, encryptionKeyHex: "68".repeat(32)
  });
  t.after(async () => {
    await store.close();
    await admin.query("DELETE FROM toman_agent_audit WHERE tenant_id=$1", [tenantId]);
    await admin.query("DELETE FROM toman_agent_records WHERE tenant_id=$1", [tenantId]);
    await admin.end();
  });
  await store.initialize();
  const organizations = new OrganizationAccessService(store);
  const organization = await organizations.create(adminUser, "PostgreSQL Carrier Webhook");
  const ingress = new CarrierWebhookService(store, {
    TOMAN_CARRIER_WEBHOOK_CONFIG_JSON: JSON.stringify([{
      providerId: "pg-carrier", tenantId, organizationId: organization.id, secretHex,
      maxSkewSeconds: 300
    }])
  } as NodeJS.ProcessEnv);
  const body = Buffer.from(JSON.stringify({
    externalReference: "carrier-ref-001", reportedStatus: "delivered",
    occurredAt: new Date().toISOString()
  }));
  const eventId = "pg-event-" + randomUUID();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = "sha256=" + createHmac("sha256", Buffer.from(secretHex, "hex"))
    .update(timestamp + "." + eventId + ".", "utf8").update(body).digest("hex");
  const headers = { eventId, timestamp, signature };
  const received = await ingress.verifyAndQuarantine("pg-carrier", body, headers);
  assert.equal(received.duplicate, false);
  assert.equal(received.webhook.status, "pending_review");
  assert.equal(received.webhook.authoritativeTimeline, "not_appended");
  const duplicate = await ingress.verifyAndQuarantine("pg-carrier", body, headers);
  assert.equal(duplicate.duplicate, true);

  const stored = await admin.query(
    `SELECT payload_ciphertext,payload_iv,payload_tag,record_revision
     FROM toman_agent_records
     WHERE tenant_id=$1 AND owner_id='__toman_carrier_webhook__'
       AND record_kind='carrier-webhook-quarantine' AND record_id=$2`,
    [tenantId, received.webhook.id]
  );
  assert.equal(stored.rowCount, 1);
  const encrypted = stored.rows[0]!.payload_ciphertext as Buffer;
  assert.ok(encrypted.length > 0);
  assert.equal(encrypted.includes(body), false, "raw provider payload must not be stored in plaintext");
  assert.equal(Number(stored.rows[0]!.record_revision), 1);

  const reviewed = await ingress.review(
    adminUser, organization.id, received.webhook.id, "accepted_for_mapping", "ab".repeat(32)
  );
  assert.equal(reviewed.status, "accepted_for_mapping");
  assert.equal(reviewed.authoritativeTimeline, "not_appended");
  const updated = await admin.query(
    `SELECT record_revision FROM toman_agent_records
     WHERE tenant_id=$1 AND owner_id='__toman_carrier_webhook__'
       AND record_kind='carrier-webhook-quarantine' AND record_id=$2`,
    [tenantId, received.webhook.id]
  );
  assert.equal(Number(updated.rows[0]!.record_revision), 2);
  const audit = await admin.query(
    "SELECT event_type FROM toman_agent_audit WHERE tenant_id=$1 AND target_id=$2 ORDER BY created_at",
    [tenantId, received.webhook.id]
  );
  assert.deepEqual(audit.rows.map((row) => row.event_type), [
    "carrier.webhook.quarantined", "carrier.webhook.review.accepted_for_mapping"
  ]);
});
