-- 0038: durable confirmation state machine for scheduler overrun acknowledgements.
--
-- Proposal only. Not executed by this mission. Applied only by the reviewed migration runner after
-- owner approval, staging backup and target identity verification. Runtime code never creates this
-- table.
-- Additive only: no existing table, column, index or constraint is touched.
--
-- A 0036 nonce row is a durable pending acknowledgement. A row in this table, keyed by the same
-- nonce, ack_key and statement_hash, starts in state 'prepared' and is NOT claimable. Only the
-- atomic transition to state 'confirmed' can make the acknowledgement executable, and that
-- transition requires the exact prepared-confirmation audit row in habitat_ax_control_events.
-- That audit row records the confirmation as prepared, not as a completed acknowledgement, so a
-- failed or expired finalization cannot leave a misleading success audit record. The table stores
-- no MAC, token, owner secret or request body.
-- Rollback (only with owner approval, with acknowledgement claims and confirmations disabled):
--   DROP INDEX IF EXISTS habitat_ax_scheduler_overrun_ack_confirmations_confirmed_at;
--   DROP TABLE IF EXISTS habitat_ax_scheduler_overrun_ack_confirmations;
CREATE TABLE IF NOT EXISTS habitat_ax_scheduler_overrun_ack_confirmations (
  nonce TEXT PRIMARY KEY NOT NULL,
  ack_key TEXT NOT NULL,
  statement_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('prepared', 'confirmed')),
  audit_event_id TEXT NOT NULL,
  audit_dedupe_key TEXT NOT NULL UNIQUE,
  audit_event TEXT NOT NULL,
  audit_actor TEXT NOT NULL,
  audit_subject TEXT NOT NULL,
  audit_detail TEXT NOT NULL,
  audit_outcome TEXT NOT NULL,
  prepared_at TEXT NOT NULL,
  audited_at TEXT,
  confirmed_at TEXT
);

CREATE INDEX IF NOT EXISTS habitat_ax_scheduler_overrun_ack_confirmations_confirmed_at
  ON habitat_ax_scheduler_overrun_ack_confirmations (confirmed_at);
