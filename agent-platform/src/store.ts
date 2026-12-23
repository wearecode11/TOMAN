import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { Pool } from "pg";
import type { AgentAuditEvent } from "./types.ts";

export interface AgentStore {
  get<T>(tenantId: string, ownerId: string, kind: string, id: string): Promise<T | undefined>;
  put<T>(tenantId: string, ownerId: string, kind: string, id: string, value: T): Promise<void>;
  list<T>(tenantId: string, ownerId: string, kind: string): Promise<T[]>;
  appendAudit(event: AgentAuditEvent): Promise<void>;
  close(): Promise<void>;
}

function recordKey(tenantId: string, ownerId: string, kind: string, id: string): string {
  return [tenantId, ownerId, kind, id].join("\u0000");
}

/** In-memory adapter is for local development and tests only; data is lost at process exit. */
export class MemoryAgentStore implements AgentStore {
  private readonly records = new Map<string, unknown>();
  private readonly audit: AgentAuditEvent[] = [];

  async get<T>(tenantId: string, ownerId: string, kind: string, id: string): Promise<T | undefined> {
    const value = this.records.get(recordKey(tenantId, ownerId, kind, id));
    return value === undefined ? undefined : structuredClone(value as T);
  }

  async put<T>(tenantId: string, ownerId: string, kind: string, id: string, value: T): Promise<void> {
    this.records.set(recordKey(tenantId, ownerId, kind, id), structuredClone(value));
  }

  async list<T>(tenantId: string, ownerId: string, kind: string): Promise<T[]> {
    const prefix = [tenantId, ownerId, kind].join("\u0000") + "\u0000";
    return [...this.records.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, value]) => structuredClone(value as T));
  }

  async appendAudit(event: AgentAuditEvent): Promise<void> {
    this.audit.push(structuredClone(event));
  }

  async close(): Promise<void> {}
  auditEvents(): readonly AgentAuditEvent[] { return this.audit; }
}

export interface PostgresStoreConfig {
  connectionString: string;
  encryptionKeyHex: string;
}

/** PostgreSQL adapter encrypts every record payload with AES-256-GCM before persistence. */
export class PostgresAgentStore implements AgentStore {
  private readonly pool: Pool;
  private readonly key: Buffer;

  constructor(config: PostgresStoreConfig) {
    if (!/^[0-9a-fA-F]{64}$/.test(config.encryptionKeyHex)) {
      throw new Error("AGENT_DATA_ENCRYPTION_KEY must be a 32-byte hexadecimal key");
    }
    this.key = Buffer.from(config.encryptionKeyHex, "hex");
    this.pool = new Pool({ connectionString: config.connectionString, max: 10, idleTimeoutMillis: 30_000 });
  }

  async initialize(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS toman_agent_records (
        tenant_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        record_kind TEXT NOT NULL,
        record_id TEXT NOT NULL,
        payload_ciphertext BYTEA NOT NULL,
        payload_iv BYTEA NOT NULL,
        payload_tag BYTEA NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id, owner_id, record_kind, record_id)
      )
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS toman_agent_audit (
        event_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        target_id TEXT,
        input_digest TEXT,
        outcome TEXT NOT NULL CHECK (outcome IN ('success','denied','pending','failure')),
        created_at TIMESTAMPTZ NOT NULL
      )
    `);
    await this.pool.query("CREATE INDEX IF NOT EXISTS toman_agent_audit_tenant_created_idx ON toman_agent_audit (tenant_id, created_at DESC)");
  }

  private seal(value: unknown): { ciphertext: Buffer; iv: Buffer; tag: Buffer } {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return { ciphertext, iv, tag: cipher.getAuthTag() };
  }

  private open<T>(row: { payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer }): T {
    const decipher = createDecipheriv("aes-256-gcm", this.key, row.payload_iv);
    decipher.setAuthTag(row.payload_tag);
    const plain = Buffer.concat([decipher.update(row.payload_ciphertext), decipher.final()]);
    return JSON.parse(plain.toString("utf8")) as T;
  }

  async get<T>(tenantId: string, ownerId: string, kind: string, id: string): Promise<T | undefined> {
    const result = await this.pool.query(
      "SELECT payload_ciphertext, payload_iv, payload_tag FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind=$3 AND record_id=$4",
      [tenantId, ownerId, kind, id]
    );
    const row = result.rows[0] as { payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer } | undefined;
    return row ? this.open<T>(row) : undefined;
  }

  async put<T>(tenantId: string, ownerId: string, kind: string, id: string, value: T): Promise<void> {
    const sealed = this.seal(value);
    await this.pool.query(
      `INSERT INTO toman_agent_records
        (tenant_id, owner_id, record_kind, record_id, payload_ciphertext, payload_iv, payload_tag)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (tenant_id, owner_id, record_kind, record_id)
       DO UPDATE SET payload_ciphertext=EXCLUDED.payload_ciphertext, payload_iv=EXCLUDED.payload_iv,
                     payload_tag=EXCLUDED.payload_tag, updated_at=now()`,
      [tenantId, ownerId, kind, id, sealed.ciphertext, sealed.iv, sealed.tag]
    );
  }

  async list<T>(tenantId: string, ownerId: string, kind: string): Promise<T[]> {
    const result = await this.pool.query(
      "SELECT payload_ciphertext, payload_iv, payload_tag FROM toman_agent_records WHERE tenant_id=$1 AND owner_id=$2 AND record_kind=$3 ORDER BY updated_at DESC LIMIT 200",
      [tenantId, ownerId, kind]
    );
    return result.rows.map((row) => this.open<T>(row as { payload_ciphertext: Buffer; payload_iv: Buffer; payload_tag: Buffer }));
  }

  async appendAudit(event: AgentAuditEvent): Promise<void> {
    await this.pool.query(
      `INSERT INTO toman_agent_audit
       (event_id, tenant_id, actor_id, agent_id, event_type, target_id, input_digest, outcome, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [event.id, event.tenantId, event.actorId, event.agentId, event.eventType,
        event.targetId ?? null, event.inputDigest ?? null, event.outcome, event.createdAt]
    );
  }

  async close(): Promise<void> { await this.pool.end(); }
}

export async function createAgentStore(env: NodeJS.ProcessEnv): Promise<AgentStore> {
  const connectionString = env.AGENT_DATABASE_URL ?? "";
  if (connectionString) {
    const store = new PostgresAgentStore({
      connectionString,
      encryptionKeyHex: env.AGENT_DATA_ENCRYPTION_KEY ?? ""
    });
    await store.initialize();
    return store;
  }
  if (env.NODE_ENV === "production") {
    throw new Error("Production requires AGENT_DATABASE_URL and AGENT_DATA_ENCRYPTION_KEY");
  }
  return new MemoryAgentStore();
}
