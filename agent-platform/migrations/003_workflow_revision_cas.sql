-- Workflow revision metadata enables encrypted-record compare-and-swap.
-- Older workflow rows are lazily backfilled from their decrypted payload revision
-- by PostgresAgentStore.get(); new rows persist the revision on every write.
ALTER TABLE toman_agent_records
  ADD COLUMN IF NOT EXISTS record_revision BIGINT;
