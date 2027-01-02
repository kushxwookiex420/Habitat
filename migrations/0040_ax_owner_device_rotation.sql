-- 0040: durable single-use nonces and audit evidence for staging-only owner device credential rotation.
--
-- Proposal only. Not executed by Mission 062 and not applied to staging or production. Applied only
-- by the reviewed migration runner after owner approval, staging backup and target identity
-- verification. Runtime code never creates this table.
-- Additive only: no existing table, column, index or constraint is touched.
--
-- (key_id, nonce) is the replay boundary. A row is retained after consumption so a replayed owner
-- attestation stays refused. The table stores only public identifiers, the operation, statement
-- hash, timing and the rotation id/outcome marker. It never stores a raw device credential, token
-- hash, MAC, private attestation key or request body. rotated_at NULL with consumed_at set means the
-- nonce was consumed but the credential replacement did not complete; a fresh signed statement is
-- required to try again.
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
  rotated_at TEXT,
  PRIMARY KEY (key_id, nonce)
);

CREATE INDEX IF NOT EXISTS habitat_ax_owner_device_rotation_device
  ON habitat_ax_owner_device_rotation_nonces (owner_device_id, consumed_at);
