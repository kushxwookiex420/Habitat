-- 0038: durable confirmation gate for scheduler overrun acknowledgements.
--
-- Proposal only. Not executed by this mission. Applied only by the reviewed migration runner after
-- owner approval, staging backup and target identity verification. Runtime code never creates this
-- table.
-- Additive only: no existing table, column, index or constraint is touched.
--
-- A 0036 nonce row is a durable pending acknowledgement. A row in this table, keyed by the same
-- nonce, ack_key and statement_hash, is required before a tick can claim the acknowledgement. Until
-- this confirmation row exists, the acknowledgement is non-executable. The table stores no MAC,
-- token, owner secret or request body.
-- Rollback (only with owner approval, with acknowledgement claims and confirmations disabled):
--   DROP INDEX IF EXISTS habitat_ax_scheduler_overrun_ack_confirmations_confirmed_at;
--   DROP TABLE IF EXISTS habitat_ax_scheduler_overrun_ack_confirmations;
CREATE TABLE IF NOT EXISTS habitat_ax_scheduler_overrun_ack_confirmations (
  nonce TEXT PRIMARY KEY NOT NULL,
  ack_key TEXT NOT NULL,
  statement_hash TEXT NOT NULL,
  confirmed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS habitat_ax_scheduler_overrun_ack_confirmations_confirmed_at
  ON habitat_ax_scheduler_overrun_ack_confirmations (confirmed_at);
