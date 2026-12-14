-- 0036: dedicated, owner-authorized recovery ledger for one task delivery.
--
-- Proposal only. This file has NOT been executed against any database, staging included.
-- It adds one table and one index; no existing table, column, index or constraint is touched.
--
-- Why: the legacy blocked-task claim is unconstrained. It ignores mission state and approvals,
-- creates a lease, and increments attempts. This table makes a recovery its own explicit act:
-- a durable owner approval for one exact task, mission and commit, followed by a single
-- compare-and-set that moves `blocked -> completed` without a lease, a claim, or an attempt change.
--
-- States:
--   approved  an owner approved exactly this task/mission/commit and the approval is unexpired.
--   pending   one caller has claimed execution. A second caller must not execute.
--   applied   the task compare-and-set succeeded and CI evidence is stored.
--   failed    a terminal refusal was recorded. The task is unchanged.
--
-- `approval_id` is unique. `delivery_id` is the primary key, so one delivery has at most one
-- recovery record across all callers. That uniqueness is the concurrency fence: only the caller
-- that inserts or claims the row may touch the task. The task update is still a compare-and-set.
--
-- Evidence columns store only identifiers and conclusions: run ids, workflow paths, conclusions,
-- head SHA and timestamps. No token, secret, token hash or caller-supplied proof is stored.
--
-- Rollback (safe, additive-only):
--   DROP INDEX IF EXISTS habitat_ax_task_recoveries_status;
--   DROP TABLE IF EXISTS habitat_ax_task_recoveries;
-- Dropping loses only recovery approvals and evidence. Task deliveries, missions, approvals,
-- leases, admissions and the gateway audit live in their own tables and are unaffected. Because
-- the table is additive, a rollback cannot leave a task in a state the old code cannot read: the
-- recovery transition writes the same `completed` state the normal completion path writes.
CREATE TABLE IF NOT EXISTS habitat_ax_task_recoveries (
  delivery_id TEXT PRIMARY KEY NOT NULL,
  approval_id TEXT NOT NULL UNIQUE,
  mission_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  task_kind TEXT NOT NULL,
  directive TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('approved', 'pending', 'applied', 'failed')),
  approval_statement TEXT NOT NULL,
  approved_key_id TEXT NOT NULL,
  approved_nonce TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  approval_expires_at TEXT NOT NULL,
  requested_by_client_id TEXT,
  applied_key_id TEXT,
  applied_nonce TEXT,
  ci_evidence_json TEXT,
  ci_verified_at TEXT,
  failure_code TEXT,
  created_at TEXT NOT NULL,
  applied_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS habitat_ax_task_recoveries_status
  ON habitat_ax_task_recoveries (status, updated_at);
