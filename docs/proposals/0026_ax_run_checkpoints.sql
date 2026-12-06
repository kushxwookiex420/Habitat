-- 0026: durable AX run checkpoints.
--
-- Proposal only. This file has NOT been executed against any database, staging included. It adds a
-- single new table and one index; no existing table, column, index or constraint is touched.
--
-- Guard: non-production only. Every object carries the habitat_ax_ prefix, and the runner must
-- refuse a database whose identity does not match HABITAT_STAGING_D1_DATABASE_ID.
CREATE TABLE IF NOT EXISTS habitat_ax_run_checkpoints (
  checkpoint_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  parent_id TEXT,
  owner TEXT NOT NULL,
  thread_state TEXT NOT NULL,
  step TEXT NOT NULL,
  payload TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS habitat_ax_run_checkpoints_thread
  ON habitat_ax_run_checkpoints (thread_id, created_at);

-- Rollback (safe, additive-only):
--   DROP INDEX IF EXISTS habitat_ax_run_checkpoints_thread;
--   DROP TABLE IF EXISTS habitat_ax_run_checkpoints;
-- Dropping the table loses only execution checkpoints. Tasks, deliveries, leases, terminal states
-- and evidence live in habitat_ax_task_deliveries and are unaffected.
