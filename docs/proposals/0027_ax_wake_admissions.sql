-- 0027: durable wake admissions.
--
-- Proposal only. NOT EXECUTED against any database. Additive: one table, two indexes, no change to
-- habitat_ax_task_deliveries or habitat_ax_run_checkpoints.
--
-- Uniqueness and transaction design
-- --------------------------------
-- UNIQUE (agent_id, admission_key) is the whole concurrency control. Admission is a single
-- INSERT ... ON CONFLICT (agent_id, admission_key) DO NOTHING RETURNING admission_id, which SQLite
-- and D1 execute atomically: concurrent writers serialise, exactly one insert wins, every other
-- caller observes zero returned rows and reuses the existing row with a SELECT on the same key.
-- No read-then-insert and no multi-statement transaction is assumed, because D1's prepare() cannot
-- start one through the binding interface.
--
-- Idempotency policy: after a task reaches completed, failed or blocked, the same admission key may
-- be admitted again only when the caller supplies a new task id; the row's state is then reset to
-- 'admitted' and attempts increments, so history is preserved and duplicate execution is still
-- impossible for a key whose task is still active.
CREATE TABLE IF NOT EXISTS habitat_ax_wake_admissions (
  admission_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  admission_key TEXT NOT NULL,
  task_id TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (agent_id, admission_key)
);

CREATE INDEX IF NOT EXISTS habitat_ax_wake_admissions_agent
  ON habitat_ax_wake_admissions (agent_id, state);

CREATE INDEX IF NOT EXISTS habitat_ax_wake_admissions_task
  ON habitat_ax_wake_admissions (task_id);


-- Execution limit: at most one claimed admission per agent. This is the database-enforced form of
-- the one-worker-per-agent policy; queued admissions for the same agent stay legal so a backlog is
-- not silently discarded. Enforcement happens inside the intake transaction, so a rejected claim
-- rolls back its task as well.
CREATE UNIQUE INDEX IF NOT EXISTS habitat_ax_wake_admissions_one_claim
  ON habitat_ax_wake_admissions (agent_id)
  WHERE state = 'claimed';

-- Rollback (safe, additive-only):
--   DROP INDEX IF EXISTS habitat_ax_wake_admissions_one_claim;
--   DROP INDEX IF EXISTS habitat_ax_wake_admissions_task;
--   DROP INDEX IF EXISTS habitat_ax_wake_admissions_agent;
--   DROP TABLE IF EXISTS habitat_ax_wake_admissions;
-- Dropping loses only admission records. Tasks, deliveries, leases, checkpoints and terminal
-- evidence live in their own tables and are unaffected.
