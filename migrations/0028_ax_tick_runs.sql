-- 0028: durable AX tick runs.
--
-- Proposal only. This file has NOT been executed against any database, staging included. It adds a
-- single new table and two indexes; no existing table, column, index or constraint is touched.
--
-- Why: a tick was visible only as process output. Nothing durable said when it ran, whether it
-- finished, what it did, or whether two ticks overlapped. Recovery status therefore had to answer
-- "not_mounted" in the web process, and a crashed tick left no evidence at all.
--
-- Semantics
-- ---------
--   outcome 'running'      written by begin(); an unfinished row is the only trace of an interrupted
--                          tick. A later tick reaps rows older than the lease window as 'interrupted'.
--   outcome 'ok'           the tick finished and its report was written.
--   outcome 'failed'       the tick finished but reported ok:false.
--   outcome 'interrupted'  reaped: the process disappeared before it could close its own run.
--   outcome 'incomplete'   closed by the tick when it could not determine its own result.
--
-- run_id is the idempotency key: begin() inserts with ON CONFLICT DO NOTHING, and finish() only
-- updates a row that is still 'running', so neither a duplicate begin nor a double close can invent
-- or overwrite a result.
--
-- This table holds outcomes and counters only. It never stores objectives, payloads, adapter output,
-- credentials or database identifiers.
--
-- Guard: non-production only. Every object carries the habitat_ax_ prefix, and the runner must
-- refuse a database whose identity does not match HABITAT_STAGING_D1_DATABASE_ID.
CREATE TABLE IF NOT EXISTS habitat_ax_tick_runs (
  run_id TEXT PRIMARY KEY,
  lane TEXT NOT NULL,
  owner TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  outcome TEXT NOT NULL,
  stage TEXT,
  code TEXT,
  detail TEXT,
  tasks_claimed INTEGER NOT NULL DEFAULT 0,
  tasks_completed INTEGER NOT NULL DEFAULT 0,
  tasks_failed INTEGER NOT NULL DEFAULT 0,
  checkpoints_saved INTEGER NOT NULL DEFAULT 0,
  checkpoints_failed INTEGER NOT NULL DEFAULT 0,
  handoffs_reconciled INTEGER NOT NULL DEFAULT 0,
  admissions_swept INTEGER NOT NULL DEFAULT 0,
  checkpoint_store TEXT,
  created_at TEXT NOT NULL
);

-- Newest-first read for the status surface: one lane, ordered by start.
CREATE INDEX IF NOT EXISTS habitat_ax_tick_runs_lane_started
  ON habitat_ax_tick_runs (lane, started_at DESC);

-- Reaping and audit both filter by outcome within a lane.
CREATE INDEX IF NOT EXISTS habitat_ax_tick_runs_lane_outcome_started
  ON habitat_ax_tick_runs (lane, outcome, started_at DESC);

-- Rollback (safe, additive-only):
--   DROP INDEX IF EXISTS habitat_ax_tick_runs_lane_outcome_started;
--   DROP INDEX IF EXISTS habitat_ax_tick_runs_lane_started;
--   DROP TABLE IF EXISTS habitat_ax_tick_runs;
-- Dropping the table loses only tick diagnostics. Tasks, deliveries, checkpoints, admissions and
-- terminal states live in their own tables and are unaffected.
