-- 0036: single-use nonces for scheduler overrun acknowledgements.
--
-- Proposal only. Not executed by M440. Applied only by the reviewed migration runner after owner
-- approval, staging backup and target identity verification. Runtime code never creates this table.
-- Additive only: no existing table, column, index or constraint is touched.
--
-- `nonce` is the primary key and the sole replay boundary. Rows are retained after expiry so old
-- proofs stay refused; the table stores no MAC, token, owner secret or request body.
-- Rollback (only with owner approval, with acknowledgements disabled):
--   DROP INDEX IF EXISTS habitat_ax_scheduler_overrun_ack_expires;
--   DROP INDEX IF EXISTS habitat_ax_scheduler_overrun_ack_previous_run;
--   DROP INDEX IF EXISTS habitat_ax_scheduler_overrun_ack_ack_key;
--   DROP TABLE IF EXISTS habitat_ax_scheduler_overrun_ack_nonces;
CREATE TABLE IF NOT EXISTS habitat_ax_scheduler_overrun_ack_nonces (
  nonce TEXT PRIMARY KEY NOT NULL,
  ack_key TEXT NOT NULL,
  key_id TEXT NOT NULL,
  owner_device_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation = 'scheduler.overrun.acknowledge'),
  previous_run_id TEXT NOT NULL,
  previous_started_at TEXT NOT NULL,
  previous_finished_at TEXT NOT NULL,
  max_tick_duration_ms INTEGER NOT NULL CHECK (max_tick_duration_ms > 0),
  statement_hash TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS habitat_ax_scheduler_overrun_ack_ack_key
  ON habitat_ax_scheduler_overrun_ack_nonces (ack_key);
CREATE INDEX IF NOT EXISTS habitat_ax_scheduler_overrun_ack_previous_run
  ON habitat_ax_scheduler_overrun_ack_nonces (previous_run_id);
CREATE INDEX IF NOT EXISTS habitat_ax_scheduler_overrun_ack_expires
  ON habitat_ax_scheduler_overrun_ack_nonces (expires_at);
