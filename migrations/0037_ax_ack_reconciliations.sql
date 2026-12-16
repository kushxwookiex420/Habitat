-- 0037: durable evidence for expired-acknowledgement reconciliation.
--
-- Additive only. The trigger writes one audit row in the same statement that moves an expired
-- acknowledged delivery back to queued or closes it as timed_out. The write is therefore atomic
-- with the task transition; a crash rolls both back, and a retry records exactly one row.
--
-- Rollback (safe, additive-only):
--   DROP TRIGGER IF EXISTS habitat_ax_task_deliveries_ack_reconciled;
--   DROP TABLE IF EXISTS habitat_ax_ack_reconciliations;
-- Dropping loses only reconciliation evidence; task deliveries are unaffected.
CREATE TABLE IF NOT EXISTS habitat_ax_ack_reconciliations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_id TEXT NOT NULL,
  mission_id TEXT,
  prior_owner TEXT,
  prior_lease_expires_at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('queued', 'timed_out')),
  reason TEXT NOT NULL,
  reconciled_at TEXT NOT NULL,
  UNIQUE (delivery_id, prior_lease_expires_at, prior_owner, reason)
);

CREATE INDEX IF NOT EXISTS habitat_ax_ack_reconciliations_delivery
  ON habitat_ax_ack_reconciliations (delivery_id, reconciled_at);

CREATE TRIGGER IF NOT EXISTS habitat_ax_task_deliveries_ack_reconciled
AFTER UPDATE OF state, lease_owner, lease_expires_at ON habitat_ax_task_deliveries
WHEN OLD.state = 'acknowledged'
  AND NEW.state IN ('queued', 'timed_out')
  AND NEW.last_error IN ('acknowledgement_expired', 'mission_not_active')
BEGIN
  INSERT OR IGNORE INTO habitat_ax_ack_reconciliations
    (delivery_id, mission_id, prior_owner, prior_lease_expires_at, outcome, reason, reconciled_at)
  VALUES
    (OLD.delivery_id, OLD.mission_id, OLD.lease_owner, OLD.lease_expires_at, NEW.state, NEW.last_error, NEW.updated_at);
END;
