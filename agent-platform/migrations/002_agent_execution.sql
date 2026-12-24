-- Durable, tenant-scoped execution queue. Payload/result values are encrypted by the application before persistence.
CREATE TABLE IF NOT EXISTS toman_agent_jobs (
  id UUID PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  job_type TEXT NOT NULL,
  payload_ciphertext BYTEA NOT NULL,
  payload_iv BYTEA NOT NULL,
  payload_tag BYTEA NOT NULL,
  result_ciphertext BYTEA,
  result_iv BYTEA,
  result_tag BYTEA,
  payload_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','dead')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL CHECK (max_attempts BETWEEN 1 AND 20),
  idempotency_key TEXT NOT NULL,
  run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  worker_id TEXT,
  lease_expires_at TIMESTAMPTZ,
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, owner_id, job_type, idempotency_key)
);

CREATE INDEX IF NOT EXISTS toman_agent_jobs_claim_idx
  ON toman_agent_jobs (status, run_at, created_at);

CREATE INDEX IF NOT EXISTS toman_agent_jobs_owner_idx
  ON toman_agent_jobs (tenant_id, owner_id, created_at DESC);
