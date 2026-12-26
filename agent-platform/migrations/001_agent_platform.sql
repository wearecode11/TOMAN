-- Apply with a privileged migration role before granting the runtime role access.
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
);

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
);

CREATE INDEX IF NOT EXISTS toman_agent_audit_tenant_created_idx
  ON toman_agent_audit (tenant_id, created_at DESC);
