-- 0025: durable GitHub task deliveries.
--
-- An MCP event is a notification; it cannot prove that work was received, claimed or finished.
-- This table is the task ledger: one row per GitHub delivery, with an explicit state machine so a
-- receipt is distinguishable from an execution acknowledgment, and a lease so a crashed worker's
-- task is recovered without ever running twice.
--
-- Staging/non-production only for now. Additive: no existing table is touched.
CREATE TABLE IF NOT EXISTS habitat_ax_task_deliveries (
  delivery_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  github_delivery_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  issue_number INTEGER,
  kind TEXT NOT NULL,
  directive TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at TEXT,
  mission_id TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (source, github_delivery_id)
);

CREATE INDEX IF NOT EXISTS habitat_ax_task_deliveries_due
  ON habitat_ax_task_deliveries (state, lease_expires_at);

CREATE INDEX IF NOT EXISTS habitat_ax_task_deliveries_mission
  ON habitat_ax_task_deliveries (mission_id);
