-- 0040: durable single-use nonces and audit evidence for staging-only owner device credential rotation.
--
-- Proposal only. Not executed by Mission 062/063/064 and not applied to staging or production.
-- Mission 065 replaces the unproven D1 REST batch path with a dedicated staging Cloudflare
-- Worker that uses the documented Workers D1 binding env.DB.batch() one-SQLite-transaction
-- guarantee for the coupled device/nonce updates. D1 rolls the batch back on a statement or
-- commit failure, but an UPDATE matching 0 rows is not a failure; the Worker requires one
-- expected row from each UPDATE and rejects a mixed result with 503 (application validation,
-- not a rollback). This migration remains unapplied; migration and Worker deployment require
-- separate owner approval, staging backup and target identity verification. Runtime code never
-- creates this table.
-- Additive only: no existing table, column, index or constraint is touched.
--
-- (key_id, nonce) is the replay boundary. A row is retained after consumption so a replayed owner
-- attestation stays refused. The table stores only public identifiers, the operation, statement
-- hash, timing, rotation id and an explicit final outcome. It never stores a raw device credential,
-- token hash, MAC, private attestation key or request body.
--
-- Outcome state machine (no credential delivery unless outcome = 'audited'):
--   consumed           Nonce spent; no token replacement committed. A batch statement or commit
--                      failure rolls back the coupled update; a 0-row conditional UPDATE does not
--                      error and is rejected by the Worker's result-set validation. Requires a
--                      fresh proof.
--   rotated_unaudited  Token replacement committed in the same Worker D1 batch transaction as this
--                      outcome. Durable security audit/completion is not confirmed. No credential
--                      delivered; fresh proof needed.
--   audited            Token replacement committed, security event durably recorded and completion
--                      marked. This is the only state in which the one-time credential is returned.
--   audit_failed       Token replacement committed but the durable security event failed. No
--                      credential delivered; replay remains refused and a fresh proof is needed.
--
-- Rollback (only with owner approval, after disabling the rotation route):
--   DROP INDEX IF EXISTS habitat_ax_owner_device_rotation_device;
--   DROP TABLE IF EXISTS habitat_ax_owner_device_rotation_nonces;
CREATE TABLE IF NOT EXISTS habitat_ax_owner_device_rotation_nonces (
  key_id TEXT NOT NULL CHECK (length(key_id) BETWEEN 1 AND 80),
  nonce TEXT NOT NULL CHECK (length(nonce) BETWEEN 16 AND 64),
  owner_device_id TEXT NOT NULL CHECK (length(owner_device_id) BETWEEN 1 AND 128),
  operation TEXT NOT NULL CHECK (operation = 'owner.device.rotate'),
  statement_hash TEXT NOT NULL CHECK (length(statement_hash) = 64),
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT NOT NULL,
  rotation_id TEXT NOT NULL UNIQUE CHECK (length(rotation_id) BETWEEN 1 AND 80),
  outcome TEXT NOT NULL CHECK (outcome IN ('consumed', 'rotated_unaudited', 'audited', 'audit_failed')),
  rotated_at TEXT,
  PRIMARY KEY (key_id, nonce)
);

CREATE INDEX IF NOT EXISTS habitat_ax_owner_device_rotation_device
  ON habitat_ax_owner_device_rotation_nonces (owner_device_id, consumed_at);
