-- 0038: provider-neutral durable execution bridge lifecycle.
--
-- Additive only. The existing task ledger keeps its task row; this migration adds the durable
-- delivery receipt, lifecycle timestamps, append-only event history and owner-visible escalations
-- needed to prove the distinct queued -> delivered -> acknowledged -> running -> completed path.
--
-- Rollback (safe, additive-only):
--   DROP TRIGGER IF EXISTS habitat_ax_task_lifecycle_events_no_update;
--   DROP TRIGGER IF EXISTS habitat_ax_task_lifecycle_events_no_delete;
--   DROP TRIGGER IF EXISTS habitat_ax_task_deliveries_lifecycle_insert;
--   DROP TRIGGER IF EXISTS habitat_ax_task_deliveries_lifecycle_state;
--   DROP INDEX IF EXISTS habitat_ax_task_escalations_status;
--   DROP INDEX IF EXISTS habitat_ax_task_escalations_delivery;
--   DROP INDEX IF EXISTS habitat_ax_task_lifecycle_events_delivery;
--   DROP INDEX IF EXISTS habitat_ax_task_lifecycle_due;
--   DROP TABLE IF EXISTS habitat_ax_task_escalations;
--   DROP TABLE IF EXISTS habitat_ax_task_lifecycle_events;
--   DROP TABLE IF EXISTS habitat_ax_task_lifecycle;
-- Dropping loses bridge receipts, history and escalation records; task rows are unaffected.
CREATE TABLE IF NOT EXISTS habitat_ax_task_lifecycle (
  delivery_id TEXT PRIMARY KEY,
  delivery_receipt TEXT,
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  manual_recoveries INTEGER NOT NULL DEFAULT 0,
  delivered_at TEXT,
  acknowledged_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  timeout_reason TEXT,
  next_attempt_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS habitat_ax_task_lifecycle_due
  ON habitat_ax_task_lifecycle (next_attempt_at);

CREATE TABLE IF NOT EXISTS habitat_ax_task_lifecycle_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT,
  actor TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS habitat_ax_task_lifecycle_events_delivery
  ON habitat_ax_task_lifecycle_events (delivery_id, id);

CREATE TABLE IF NOT EXISTS habitat_ax_task_escalations (
  escalation_id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL,
  mission_id TEXT,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  attempts INTEGER NOT NULL DEFAULT 0,
  detail TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT,
  resolution TEXT,
  UNIQUE (delivery_id, reason, attempts)
);

CREATE INDEX IF NOT EXISTS habitat_ax_task_escalations_delivery
  ON habitat_ax_task_escalations (delivery_id, created_at);

CREATE INDEX IF NOT EXISTS habitat_ax_task_escalations_status
  ON habitat_ax_task_escalations (status, created_at);

-- Append-only history: SQLite rejects every update and delete on the event table.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_lifecycle_events_no_update
BEFORE UPDATE ON habitat_ax_task_lifecycle_events
BEGIN
  SELECT RAISE(ABORT, 'task_lifecycle_events_append_only');
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_task_lifecycle_events_no_delete
BEFORE DELETE ON habitat_ax_task_lifecycle_events
BEGIN
  SELECT RAISE(ABORT, 'task_lifecycle_events_append_only');
END;

-- Every task row gets a creation event, and every persisted state transition appends one history
-- row atomically with the task write. Callers add detailed events for receipts, progress,
-- blockers, evidence, timeouts and manual recovery without being able to rewrite these rows.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_deliveries_lifecycle_insert
AFTER INSERT ON habitat_ax_task_deliveries
BEGIN
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
  VALUES
    (NEW.delivery_id, 'task.created', NULL, NEW.state, COALESCE(NEW.actor_id, 'system'), NULL, NEW.created_at);
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_task_deliveries_lifecycle_state
AFTER UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state <> NEW.state
BEGIN
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
  VALUES
    (NEW.delivery_id, 'state.changed', OLD.state, NEW.state, COALESCE(NEW.lease_owner, 'system'), NULL, NEW.updated_at);
END;
