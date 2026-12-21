-- AX-M286 — dedicated diagnostic-only schema.
-- Apply ONLY to the new dedicated diagnostic D1 database. Never apply to the
-- production D1 database (3a906029-bc64-4e2a-b648-163e34a2d502) or the staging
-- D1 database (0fdf1ac9-65a3-4e83-8042-f3fa52282068).
-- This database must contain only these diagnostic_* tables.

CREATE TABLE IF NOT EXISTS diagnostic_devices (
  device_id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT,
  device_json TEXT,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS diagnostic_pairings (
  code_hash TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  consumed_by TEXT,
  reset_revoked INTEGER NOT NULL DEFAULT 0 CHECK (reset_revoked IN (0, 1))
);

CREATE INDEX IF NOT EXISTS idx_diagnostic_pairings_device
  ON diagnostic_pairings(device_id);

CREATE TABLE IF NOT EXISTS diagnostic_commands (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('queued', 'claimed', 'completed', 'recorded_rejection', 'cancelled', 'expired')
  ),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  claimed_at TEXT,
  completed_at TEXT,
  result_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_diagnostic_commands_device_status
  ON diagnostic_commands(device_id, status);

CREATE UNIQUE INDEX IF NOT EXISTS idx_diagnostic_commands_one_pending
  ON diagnostic_commands(device_id)
  WHERE status IN ('queued', 'claimed');

CREATE TABLE IF NOT EXISTS diagnostic_audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  category TEXT NOT NULL,
  device_id TEXT,
  outcome TEXT NOT NULL,
  detail_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_diagnostic_audit_device
  ON diagnostic_audit(device_id);
