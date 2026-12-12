-- 0031: durable provider execution records.
--
-- Additive only. This file has NOT been executed against any database, staging included. It adds one
-- table and two indexes; no existing table, column, index or constraint is touched.
--
-- Purpose: make the provider gateway's execution identity durable, so a process restart after an
-- external dispatch adopts the recorded execution instead of sending the same attempt to the provider
-- a second time. The row is written with state 'dispatching' *before* the provider call, then bound to
-- the provider's own execution id on acceptance. Every later transition (queued/running/succeeded/
-- failed/cancelled/timeout), the result and the verification verdict are persisted on the same row.
--
-- At-most-once, not exactly-once: a row left 'dispatching' by a crash is ambiguous. The gateway asks
-- the provider about the deterministic execution id; if the provider cannot confirm a state the
-- dispatch is reported as indeterminate and is never resent. Work may be lost in that window, but it
-- is not repeated.
--
-- Guard: non-production only. The runner must refuse a database whose identity does not match
-- HABITAT_STAGING_D1_DATABASE_ID.
CREATE TABLE IF NOT EXISTS habitat_ax_provider_executions (
  execution_id TEXT PRIMARY KEY NOT NULL,
  provider_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  intent_digest TEXT NOT NULL,
  state TEXT NOT NULL,
  provider_execution_id TEXT,
  failure_code TEXT,
  result_json TEXT,
  verified INTEGER NOT NULL DEFAULT 0,
  verifier_id TEXT,
  submitted_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (provider_id, idempotency_key, attempt)
);

CREATE INDEX IF NOT EXISTS habitat_ax_provider_executions_provider_state
  ON habitat_ax_provider_executions (provider_id, state);

CREATE INDEX IF NOT EXISTS habitat_ax_provider_executions_task
  ON habitat_ax_provider_executions (task_id);

-- Rollback (safe, additive-only):
--   DROP INDEX IF EXISTS habitat_ax_provider_executions_task;
--   DROP INDEX IF EXISTS habitat_ax_provider_executions_provider_state;
--   DROP TABLE IF EXISTS habitat_ax_provider_executions;
-- Dropping the table loses only provider execution records. Command tasks, leases, evidence and
-- artifacts live in their own tables and are unaffected; without the records a restart falls back to
-- the in-memory behavior documented in docs/PROVIDER-EXECUTION-DURABILITY.md.
