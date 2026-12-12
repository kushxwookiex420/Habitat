-- 0029: autonomous supervisor state, cycles, operational event ledger and recovery decisions.
--
-- Proposal only. This file has NOT been executed against any database, staging included. Four new
-- tables and their indexes; no existing table, column, index or constraint is touched.
--
-- Why: the supervisor needs durable answers to four questions that console output cannot answer
-- after a restart: which autonomy level the owner last set, when supervision last completed, what
-- happened and in what order, and why a task was or was not recovered. Logs are not a source of
-- truth for any of them.
--
-- Semantics
-- ---------
--   habitat_ax_supervisor_state    one row. autonomy_level is owner-controlled; a raise requires the
--                                  device-capable credential, never the plain command token.
--   habitat_ax_supervisor_cycles   one row per supervision pass. outcome 'running' is the only trace
--                                  of a pass that died; a later pass reaps it as 'interrupted', which
--                                  is how a crash is detected rather than assumed.
--   habitat_ax_operational_events  append-only ledger. event_id is caller-supplied and idempotent on
--                                  insert, so a retried cycle cannot double-write an event.
--   habitat_ax_recovery_decisions  one row per recovery judgement, including the refuseals. A
--                                  decision that was not applied is still recorded with applied=0.
--
-- No payloads, objectives, adapter output, credentials or database identifiers are stored here.
-- Detail is a bounded JSON string of state names and counts only.
--
-- Guard: non-production only. Every object carries the habitat_ax_ prefix, and the runner must
-- refuse a database whose identity does not match the staging guard.
CREATE TABLE IF NOT EXISTS habitat_ax_supervisor_state (
  id TEXT PRIMARY KEY,
  autonomy_level INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  CHECK (autonomy_level >= 0 AND autonomy_level <= 4)
);

CREATE TABLE IF NOT EXISTS habitat_ax_supervisor_cycles (
  cycle_id TEXT PRIMARY KEY,
  trigger TEXT NOT NULL,
  autonomy_level INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  outcome TEXT NOT NULL,
  stage TEXT,
  code TEXT,
  overall TEXT,
  tasks_scanned INTEGER NOT NULL DEFAULT 0,
  tasks_stalled INTEGER NOT NULL DEFAULT 0,
  tasks_recovered INTEGER NOT NULL DEFAULT 0,
  tasks_recovery_required INTEGER NOT NULL DEFAULT 0,
  alerts_raised INTEGER NOT NULL DEFAULT 0,
  alerts_suppressed INTEGER NOT NULL DEFAULT 0,
  events_written INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS habitat_ax_operational_events (
  event_id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  cycle_id TEXT,
  kind TEXT NOT NULL,
  subsystem TEXT NOT NULL,
  severity TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  task_id TEXT,
  mission_id TEXT,
  previous_state TEXT,
  new_state TEXT,
  reason TEXT,
  actor TEXT,
  recovery_action TEXT,
  verification TEXT,
  detail TEXT
);

CREATE TABLE IF NOT EXISTS habitat_ax_recovery_decisions (
  decision_id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  cycle_id TEXT,
  task_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  safe INTEGER NOT NULL,
  actionable INTEGER NOT NULL,
  applied INTEGER NOT NULL DEFAULT 0,
  requires_owner INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  checkpoint_id TEXT,
  attempts INTEGER,
  autonomy_level INTEGER,
  verification TEXT,
  evidence TEXT
);

-- Newest-first reads for the control plane.
CREATE INDEX IF NOT EXISTS habitat_ax_supervisor_cycles_started
  ON habitat_ax_supervisor_cycles (started_at DESC);
CREATE INDEX IF NOT EXISTS habitat_ax_operational_events_at
  ON habitat_ax_operational_events (at DESC);
CREATE INDEX IF NOT EXISTS habitat_ax_operational_events_task
  ON habitat_ax_operational_events (task_id, at DESC);
CREATE INDEX IF NOT EXISTS habitat_ax_operational_events_kind
  ON habitat_ax_operational_events (kind, at DESC);
CREATE INDEX IF NOT EXISTS habitat_ax_recovery_decisions_task
  ON habitat_ax_recovery_decisions (task_id, at DESC);
