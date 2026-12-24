import test from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { PostgresAgentJobQueue } from "../src/jobs.ts";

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
