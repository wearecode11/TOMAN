import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";

export type AgentJobStatus = "queued" | "running" | "succeeded" | "failed" | "dead";

export interface AgentJob<TPayload = unknown, TResult = unknown> {
  id: string;
  tenantId: string;
  ownerId: string;
  jobType: string;
  payload: TPayload;
  status: AgentJobStatus;
  attempts: number;
  maxAttempts: number;
  idempotencyKey: string;
  runAt: string;
  createdAt: string;
  updatedAt: string;
  workerId?: string;
  leaseExpiresAt?: string;
  result?: TResult;
  errorCode?: string;
}

export interface EnqueueAgentJob<TPayload = unknown> {
  tenantId: string;
  ownerId: string;
  jobType: string;
  payload: TPayload;
  idempotencyKey: string;
  maxAttempts?: number;
  runAt?: string;
}

export interface AgentJobQueue {
  enqueue<TPayload>(input: EnqueueAgentJob<TPayload>): Promise<AgentJob<TPayload>>;
  claim(workerId: string, leaseMs: number): Promise<AgentJob | undefined>;
  heartbeat(jobId: string, workerId: string, leaseMs: number): Promise<boolean>;
  complete<TResult>(jobId: string, workerId: string, result: TResult): Promise<void>;
  retry(jobId: string, workerId: string, errorCode: string, delayMs: number): Promise<void>;
  fail(jobId: string, workerId: string, errorCode: string): Promise<void>;
  get<TPayload = unknown, TResult = unknown>(tenantId: string, ownerId: string, jobId: string): Promise<AgentJob<TPayload, TResult> | undefined>;
  close(): Promise<void>;
}

const copy = <T>(value: T): T => structuredClone(value);

function validateInput(input: EnqueueAgentJob<unknown>): void {
  if (!input.tenantId || !input.ownerId) throw new Error("JOB_OWNER_REQUIRED");
  if (!/^[a-zA-Z0-9._:-]{3,100}$/.test(input.jobType)) throw new Error("INVALID_JOB_TYPE");
  if (!/^[a-zA-Z0-9._:-]{8,180}$/.test(input.idempotencyKey)) throw new Error("INVALID_IDEMPOTENCY_KEY");
  const max = input.maxAttempts ?? 5;
  if (!Number.isInteger(max) || max < 1 || max > 20) throw new Error("INVALID_JOB_MAX_ATTEMPTS");
  if (input.runAt && !Number.isFinite(Date.parse(input.runAt))) throw new Error("INVALID_JOB_RUN_AT");
}

export class MemoryAgentJobQueue implements AgentJobQueue {
  private readonly jobs = new Map<string, AgentJob>();
  private readonly keys = new Map<string, string>();

  async enqueue<TPayload>(input: EnqueueAgentJob<TPayload>): Promise<AgentJob<TPayload>> {
    validateInput(input);
    const key = [input.tenantId, input.ownerId, input.jobType, input.idempotencyKey].join("\u0000");
    const existingId = this.keys.get(key);
    if (existingId) {
      const existing = this.jobs.get(existingId)!;
      const expected = createHash("sha256").update(JSON.stringify(input.payload)).digest("hex");
      const actual = createHash("sha256").update(JSON.stringify(existing.payload)).digest("hex");
      if (expected !== actual) throw new Error("IDEMPOTENCY_KEY_PAYLOAD_CONFLICT");
      return copy(existing as AgentJob<TPayload>);
    }
    const now = new Date().toISOString();
    const job: AgentJob<TPayload> = {
      id: randomUUID(), tenantId: input.tenantId, ownerId: input.ownerId, jobType: input.jobType,
      payload: copy(input.payload), status: "queued", attempts: 0, maxAttempts: input.maxAttempts ?? 5,
      idempotencyKey: input.idempotencyKey, runAt: input.runAt ?? now, createdAt: now, updatedAt: now
    };
    this.jobs.set(job.id, job);
    this.keys.set(key, job.id);
    return copy(job);
  }

  async claim(workerId: string, leaseMs: number): Promise<AgentJob | undefined> {
    if (!workerId || leaseMs < 1_000 || leaseMs > 300_000) throw new Error("INVALID_JOB_LEASE");
    const now = Date.now();
    for (const job of this.jobs.values()) {
      if (job.status === "running" && job.leaseExpiresAt && Date.parse(job.leaseExpiresAt) <= now && job.attempts >= job.maxAttempts) {
        job.status = "dead";
        job.errorCode = "JOB_LEASE_EXPIRED_MAX_ATTEMPTS";
        job.updatedAt = new Date(now).toISOString();
        delete job.workerId;
        delete job.leaseExpiresAt;
      }
    }
    const next = [...this.jobs.values()]
      .filter((job) => job.attempts < job.maxAttempts &&
        ((job.status === "queued" && Date.parse(job.runAt) <= now) ||
         (job.status === "running" && !!job.leaseExpiresAt && Date.parse(job.leaseExpiresAt) <= now)))
      .sort((a, b) => Date.parse(a.runAt) - Date.parse(b.runAt) || Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
    if (!next) return undefined;
    next.status = "running";
    next.attempts += 1;
    next.workerId = workerId;
    next.leaseExpiresAt = new Date(now + leaseMs).toISOString();
    next.updatedAt = new Date(now).toISOString();
    return copy(next);
  }

  async heartbeat(jobId: string, workerId: string, leaseMs: number): Promise<boolean> {
    if (leaseMs < 1_000 || leaseMs > 300_000) throw new Error("INVALID_JOB_LEASE");
    const job = this.jobs.get(jobId);
    if (!job || job.status !== "running" || job.workerId !== workerId || !job.leaseExpiresAt || Date.parse(job.leaseExpiresAt) <= Date.now()) return false;
    const now = Date.now();
    job.leaseExpiresAt = new Date(now + leaseMs).toISOString();
    job.updatedAt = new Date(now).toISOString();
    return true;
  }

  private lease(jobId: string, workerId: string): AgentJob {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== "running" || job.workerId !== workerId || !job.leaseExpiresAt || Date.parse(job.leaseExpiresAt) <= Date.now()) {
      throw new Error("JOB_LEASE_NOT_OWNED");
    }
    return job;
  }

  async complete<TResult>(jobId: string, workerId: string, result: TResult): Promise<void> {
    const job = this.lease(jobId, workerId);
    job.status = "succeeded";
    job.result = copy(result);
    delete job.workerId;
    delete job.leaseExpiresAt;
    delete job.errorCode;
    job.updatedAt = new Date().toISOString();
  }

  async retry(jobId: string, workerId: string, errorCode: string, delayMs: number): Promise<void> {
    const job = this.lease(jobId, workerId);
    job.status = job.attempts >= job.maxAttempts ? "dead" : "queued";
    job.errorCode = errorCode;
    job.runAt = new Date(Date.now() + Math.max(0, delayMs)).toISOString();
    delete job.workerId;
    delete job.leaseExpiresAt;
    job.updatedAt = new Date().toISOString();
  }

  async fail(jobId: string, workerId: string, errorCode: string): Promise<void> {
    const job = this.lease(jobId, workerId);
    job.status = "failed";
    job.errorCode = errorCode;
    delete job.workerId;
    delete job.leaseExpiresAt;
    job.updatedAt = new Date().toISOString();
  }

  async get<TPayload = unknown, TResult = unknown>(tenantId: string, ownerId: string, jobId: string): Promise<AgentJob<TPayload, TResult> | undefined> {
    const job = this.jobs.get(jobId);
    if (!job || job.tenantId !== tenantId || job.ownerId !== ownerId) return undefined;
    return copy(job as AgentJob<TPayload, TResult>);
  }

  async close(): Promise<void> {}
}

interface DbJobRow {
  id: string; tenant_id: string; owner_id: string; job_type: string;
  payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer;
  result_ciphertext: Buffer | null; result_iv: Buffer | null; result_tag: Buffer | null;
  payload_sha256: string; status: AgentJobStatus; attempts: number; max_attempts: number;
  idempotency_key: string; run_at: Date | string; worker_id: string | null;
  lease_expires_at: Date | string | null; error_code: string | null;
  created_at: Date | string; updated_at: Date | string;
}

export class PostgresAgentJobQueue implements AgentJobQueue {
  private readonly pool: Pool;
  private readonly key: Buffer;

  constructor(connectionString: string, encryptionKeyHex: string) {
    if (!/^[0-9a-fA-F]{64}$/.test(encryptionKeyHex)) throw new Error("AGENT_DATA_ENCRYPTION_KEY must be a 32-byte hexadecimal key");
    this.key = Buffer.from(encryptionKeyHex, "hex");
    this.pool = new Pool({ connectionString, max: 10, idleTimeoutMillis: 30_000 });
  }

  async initialize(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS toman_agent_jobs (
        id UUID PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        job_type TEXT NOT NULL,
        payload_ciphertext BYTEA NOT NULL, payload_iv BYTEA NOT NULL, payload_tag BYTEA NOT NULL,
        result_ciphertext BYTEA, result_iv BYTEA, result_tag BYTEA,
        payload_sha256 TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','dead')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        max_attempts INTEGER NOT NULL CHECK (max_attempts BETWEEN 1 AND 20),
        idempotency_key TEXT NOT NULL,
        run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        worker_id TEXT, lease_expires_at TIMESTAMPTZ, error_code TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, owner_id, job_type, idempotency_key)
      )
    `);
    await this.pool.query("CREATE INDEX IF NOT EXISTS toman_agent_jobs_claim_idx ON toman_agent_jobs (status, run_at, created_at)");
    await this.pool.query("CREATE INDEX IF NOT EXISTS toman_agent_jobs_owner_idx ON toman_agent_jobs (tenant_id, owner_id, created_at DESC)");
  }

  private seal(value: unknown): { ciphertext: Buffer; iv: Buffer; tag: Buffer } {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return { ciphertext, iv, tag: cipher.getAuthTag() };
  }

  private open<T>(row: { ciphertext: Buffer; iv: Buffer; tag: Buffer }): T {
    const decipher = createDecipheriv("aes-256-gcm", this.key, row.iv);
    decipher.setAuthTag(row.tag);
    const plain = Buffer.concat([decipher.update(row.ciphertext), decipher.final()]);
    return JSON.parse(plain.toString("utf8")) as T;
  }

  private toJob<TPayload = unknown, TResult = unknown>(row: DbJobRow): AgentJob<TPayload, TResult> {
    const result: AgentJob<TPayload, TResult> = {
      id: row.id, tenantId: row.tenant_id, ownerId: row.owner_id, jobType: row.job_type,
      payload: this.open<TPayload>({ ciphertext: row.payload_ciphertext, iv: row.payload_iv, tag: row.payload_tag }),
      status: row.status, attempts: Number(row.attempts), maxAttempts: Number(row.max_attempts),
      idempotencyKey: row.idempotency_key, runAt: new Date(row.run_at).toISOString(),
      createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString()
    };
    if (row.worker_id) result.workerId = row.worker_id;
    if (row.lease_expires_at) result.leaseExpiresAt = new Date(row.lease_expires_at).toISOString();
    if (row.error_code) result.errorCode = row.error_code;
    if (row.result_ciphertext && row.result_iv && row.result_tag) {
      result.result = this.open<TResult>({ ciphertext: row.result_ciphertext, iv: row.result_iv, tag: row.result_tag });
    }
    return result;
  }

  async enqueue<TPayload>(input: EnqueueAgentJob<TPayload>): Promise<AgentJob<TPayload>> {
    validateInput(input);
    const id = randomUUID();
    const payloadJson = JSON.stringify(input.payload);
    const payloadHash = createHash("sha256").update(payloadJson).digest("hex");
    const sealed = this.seal(input.payload);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const inserted = await client.query(
        `INSERT INTO toman_agent_jobs
          (id,tenant_id,owner_id,job_type,payload_ciphertext,payload_iv,payload_tag,payload_sha256,status,attempts,max_attempts,idempotency_key,run_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'queued',0,$9,$10,COALESCE($11::timestamptz,now()))
         ON CONFLICT (tenant_id,owner_id,job_type,idempotency_key) DO NOTHING RETURNING *`,
        [id,input.tenantId,input.ownerId,input.jobType,sealed.ciphertext,sealed.iv,sealed.tag,payloadHash,input.maxAttempts ?? 5,input.idempotencyKey,input.runAt ?? null]
      );
      let row = inserted.rows[0] as DbJobRow | undefined;
      if (!row) {
        const existing = await client.query(
          "SELECT * FROM toman_agent_jobs WHERE tenant_id=$1 AND owner_id=$2 AND job_type=$3 AND idempotency_key=$4 FOR UPDATE",
          [input.tenantId,input.ownerId,input.jobType,input.idempotencyKey]
        );
        row = existing.rows[0] as DbJobRow | undefined;
        if (!row) throw new Error("JOB_IDEMPOTENCY_LOOKUP_FAILED");
        if (row.payload_sha256 !== payloadHash) throw new Error("IDEMPOTENCY_KEY_PAYLOAD_CONFLICT");
      }
      await client.query("COMMIT");
      return this.toJob<TPayload>(row);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async claim(workerId: string, leaseMs: number): Promise<AgentJob | undefined> {
    if (!workerId || workerId.length > 128 || leaseMs < 1_000 || leaseMs > 300_000) throw new Error("INVALID_JOB_LEASE");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "UPDATE toman_agent_jobs SET status='dead',error_code='JOB_LEASE_EXPIRED_MAX_ATTEMPTS',worker_id=NULL,lease_expires_at=NULL,updated_at=now() WHERE status='running' AND lease_expires_at <= now() AND attempts >= max_attempts"
      );
      const selected = await client.query(
        `SELECT * FROM toman_agent_jobs WHERE attempts < max_attempts AND
          ((status='queued' AND run_at <= now()) OR (status='running' AND lease_expires_at <= now()))
          ORDER BY run_at ASC,created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1`
      );
      const row = selected.rows[0] as DbJobRow | undefined;
      if (!row) { await client.query("COMMIT"); return undefined; }
      const updated = await client.query(
        `UPDATE toman_agent_jobs SET status='running',attempts=attempts+1,worker_id=$2,
          lease_expires_at=now()+($3 * interval '1 millisecond'),updated_at=now() WHERE id=$1 RETURNING *`,
        [row.id,workerId,leaseMs]
      );
      await client.query("COMMIT");
      return this.toJob(updated.rows[0] as DbJobRow);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async heartbeat(jobId: string, workerId: string, leaseMs: number): Promise<boolean> {
    if (leaseMs < 1_000 || leaseMs > 300_000) throw new Error("INVALID_JOB_LEASE");
    const r = await this.pool.query(
      "UPDATE toman_agent_jobs SET lease_expires_at=now()+($3 * interval '1 millisecond'),updated_at=now() WHERE id=$1 AND status='running' AND worker_id=$2 AND lease_expires_at > now()",
      [jobId,workerId,leaseMs]
    );
    return r.rowCount === 1;
  }

  async complete<TResult>(jobId: string, workerId: string, result: TResult): Promise<void> {
    const sealed = this.seal(result);
    const r = await this.pool.query(
      "UPDATE toman_agent_jobs SET status='succeeded',result_ciphertext=$3,result_iv=$4,result_tag=$5,worker_id=NULL,lease_expires_at=NULL,error_code=NULL,updated_at=now() WHERE id=$1 AND worker_id=$2 AND status='running' AND lease_expires_at > now()",
      [jobId,workerId,sealed.ciphertext,sealed.iv,sealed.tag]
    );
    if (r.rowCount !== 1) throw new Error("JOB_LEASE_NOT_OWNED");
  }

  async retry(jobId: string, workerId: string, errorCode: string, delayMs: number): Promise<void> {
    const r = await this.pool.query(
      "UPDATE toman_agent_jobs SET status=CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'queued' END,error_code=$3,run_at=now()+($4 * interval '1 millisecond'),worker_id=NULL,lease_expires_at=NULL,updated_at=now() WHERE id=$1 AND worker_id=$2 AND status='running' AND lease_expires_at > now()",
      [jobId,workerId,errorCode,Math.max(0,delayMs)]
    );
    if (r.rowCount !== 1) throw new Error("JOB_LEASE_NOT_OWNED");
  }

  async fail(jobId: string, workerId: string, errorCode: string): Promise<void> {
    const r = await this.pool.query(
      "UPDATE toman_agent_jobs SET status='failed',error_code=$3,worker_id=NULL,lease_expires_at=NULL,updated_at=now() WHERE id=$1 AND worker_id=$2 AND status='running' AND lease_expires_at > now()",
      [jobId,workerId,errorCode]
    );
    if (r.rowCount !== 1) throw new Error("JOB_LEASE_NOT_OWNED");
  }

  async get<TPayload = unknown, TResult = unknown>(tenantId: string, ownerId: string, jobId: string): Promise<AgentJob<TPayload, TResult> | undefined> {
    const r = await this.pool.query("SELECT * FROM toman_agent_jobs WHERE id=$1 AND tenant_id=$2 AND owner_id=$3",[jobId,tenantId,ownerId]);
    const row = r.rows[0] as DbJobRow | undefined;
    return row ? this.toJob<TPayload,TResult>(row) : undefined;
  }

  async close(): Promise<void> { await this.pool.end(); }
}

export async function createAgentJobQueue(env: NodeJS.ProcessEnv): Promise<AgentJobQueue> {
  const url = env.AGENT_DATABASE_URL ?? "";
  if (url) {
    const queue = new PostgresAgentJobQueue(url,env.AGENT_DATA_ENCRYPTION_KEY ?? "");
    await queue.initialize();
    return queue;
  }
  if (env.NODE_ENV === "production") throw new Error("Production requires PostgreSQL for durable execution jobs");
  return new MemoryAgentJobQueue();
}
