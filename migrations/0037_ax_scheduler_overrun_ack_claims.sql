-- 0037: single-claim tracking for scheduler overrun acknowledgements.
--
-- Proposal only. Not executed by this mission. Applied only by the reviewed migration runner after
-- owner approval, staging backup and target identity verification. Runtime code never creates this
-- table.
-- Additive only: no existing table, column, index or constraint is touched.
--
-- `nonce` is the primary key: one durable acknowledgement (0036) can be claimed by exactly one
-- scheduler tick. A later tick can never claim the same acknowledgement again. The table stores no
-- MAC, token, owner secret or request body.
-- Rollback (only with owner approval, with acknowledgement claims disabled):
--   DROP INDEX IF EXISTS habitat_ax_scheduler_overrun_ack_claims_claimed_at;
--   DROP INDEX IF EXISTS habitat_ax_scheduler_overrun_ack_claims_token;
--   DROP INDEX IF EXISTS habitat_ax_scheduler_overrun_ack_claims_previous_run;
--   DROP TABLE IF EXISTS habitat_ax_scheduler_overrun_ack_claims;
CREATE TABLE IF NOT EXISTS habitat_ax_scheduler_overrun_ack_claims (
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
  acknowledged_at TEXT NOT NULL,
  claim_token TEXT NOT NULL,
  claim_run_id TEXT NOT NULL,
  claimed_by TEXT NOT NULL,
  claimed_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS habitat_ax_scheduler_overrun_ack_claims_token
  ON habitat_ax_scheduler_overrun_ack_claims (claim_token);
CREATE INDEX IF NOT EXISTS habitat_ax_scheduler_overrun_ack_claims_previous_run
  ON habitat_ax_scheduler_overrun_ack_claims (previous_run_id);
CREATE INDEX IF NOT EXISTS habitat_ax_scheduler_overrun_ack_claims_claimed_at
  ON habitat_ax_scheduler_overrun_ack_claims (claimed_at);
