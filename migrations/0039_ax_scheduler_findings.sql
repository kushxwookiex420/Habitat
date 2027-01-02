-- 0039: durable scheduler finding evidence and evidence-persistence status.
--
-- Proposal only. Not executed by this mission and not applied to staging or production. Applied
-- only by the reviewed migration runner after owner approval, staging backup and target identity
-- verification. Runtime code probes for these tables with a read-only SELECT and never creates them.
-- Additive only: no existing table, column, index or constraint is touched.
--
-- One row per scheduler finding, correlated by the scheduler tick id. The only content columns are
-- the finding kind, severity, sanitized title and timestamp; raw errors, message bodies, evidence
-- payloads, subjects and recommendations are never stored. CHECK constraints bound the row size and
-- the per-tick sequence. The unique (tick_id, seq) constraint plus the deterministic id make a
-- repeated write of the same tick idempotent.
--
-- habitat_ax_scheduler_evidence_status keeps one sanitized status row for the latest evidence
-- persistence attempt, so a failure is visible to the read-only staging audit even after the tick
-- result is gone. It stores a bounded code, tick id and timestamp only; no raw error text.
--
-- Rollback (only with owner approval, after stopping new writes):
--   DROP INDEX IF EXISTS habitat_ax_scheduler_findings_recorded;
--   DROP TABLE IF EXISTS habitat_ax_scheduler_evidence_status;
--   DROP TABLE IF EXISTS habitat_ax_scheduler_findings;
CREATE TABLE IF NOT EXISTS habitat_ax_scheduler_findings (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) <= 40),
  tick_id TEXT NOT NULL CHECK (length(tick_id) BETWEEN 1 AND 80),
  seq INTEGER NOT NULL CHECK (seq >= 0 AND seq < 40),
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 64),
  severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'warning')),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  recorded_at TEXT NOT NULL CHECK (length(recorded_at) <= 40),
  UNIQUE (tick_id, seq)
);

CREATE INDEX IF NOT EXISTS habitat_ax_scheduler_findings_recorded
  ON habitat_ax_scheduler_findings (recorded_at);

CREATE TABLE IF NOT EXISTS habitat_ax_scheduler_evidence_status (
  id TEXT PRIMARY KEY NOT NULL CHECK (id = 'primary'),
  state TEXT NOT NULL CHECK (state IN ('ok', 'failed')),
  code TEXT CHECK (code IS NULL OR length(code) BETWEEN 1 AND 64),
  tick_id TEXT CHECK (tick_id IS NULL OR length(tick_id) BETWEEN 1 AND 80),
  recorded_at TEXT NOT NULL CHECK (length(recorded_at) <= 40),
  updated_at TEXT NOT NULL CHECK (length(updated_at) <= 40),
  consecutive_failures INTEGER NOT NULL CHECK (consecutive_failures >= 0 AND consecutive_failures <= 100000)
);
