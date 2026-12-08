-- 0033: durable tick execution class and trigger.
--
-- Proposal only. This file has NOT been executed against any database, staging included. It adds one
-- new table and one new index; no existing table, column, index or constraint is touched.
--
-- Why: after Mission 073-S a tick can be authorized two different ways - one explicitly authorized
-- manual tick while recurrence is disarmed, or a recurring scheduler tick that must pass the durable
-- enabled gate. The tick-run ledger (0028) records what ran but not who authorized it, so an auditor
-- could not tell a single owner-approved manual tick from a recurring one without application logs.
-- This table makes that distinction durable.
--
-- Why a sibling table instead of ALTER TABLE: Habitat migrations are applied as idempotent SQL and
-- re-applied by `npm run migrations:check`. SQLite has no `ADD COLUMN IF NOT EXISTS`, so an ALTER
-- would fail the second application. A new `CREATE TABLE IF NOT EXISTS` keeps this migration
-- additive and idempotent (the same reason 0016 added a lease table instead of altering one).
--
-- Semantics
-- ---------
--   execution_class 'manual'     an Ax command credential ran exactly one bounded tick. The durable
--                                scheduler `enabled` flag is NOT set by it.
--   execution_class 'recurring'  the external scheduler credential (X-Scheduler-Token). It may only
--                                run while the durable scheduler row is enabled.
--   trigger                      the bounded caller-supplied label, never an authorization source.
--
-- One row per tick run, keyed by the same run_id as habitat_ax_tick_runs. No payloads, objectives,
-- adapter output, credentials or database identifiers are stored here.
--
-- Rollback (safe, additive-only):
--   DROP INDEX IF EXISTS habitat_ax_tick_run_authorization_class;
--   DROP TABLE IF EXISTS habitat_ax_tick_run_authorization;
-- Dropping it loses only the recorded authorization class of past ticks. The tick runs themselves,
-- tasks, missions and recovery state live in their own tables and are unaffected.
CREATE TABLE IF NOT EXISTS habitat_ax_tick_run_authorization (
  run_id TEXT PRIMARY KEY,
  execution_class TEXT NOT NULL CHECK (execution_class IN ('manual', 'recurring')),
  trigger TEXT,
  started_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Audit reads: which class authorized ticks, newest first.
CREATE INDEX IF NOT EXISTS habitat_ax_tick_run_authorization_class
  ON habitat_ax_tick_run_authorization (execution_class, started_at DESC);
