-- Ax cockpit: provider-neutral AI consultations, durable work sessions and supervision incidents.
-- Additive only. No credential, cookie or provider secret is stored here: a consult keeps the prompt,
-- the submitted context and the response text, never an Authorization header.

CREATE TABLE IF NOT EXISTS habitat_ax_consults (
  id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  origin TEXT NOT NULL,
  depth INTEGER NOT NULL,
  provider TEXT,
  model TEXT,
  status TEXT NOT NULL,
  request_json TEXT NOT NULL,
  response_json TEXT,
  error TEXT,
  attempts INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS habitat_ax_consults_client ON habitat_ax_consults(client_id, created_at);
CREATE INDEX IF NOT EXISTS habitat_ax_consults_status ON habitat_ax_consults(status, created_at);

CREATE TABLE IF NOT EXISTS habitat_ax_work_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  project TEXT NOT NULL,
  status TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Checkpoints are append-only: a correction is a new checkpoint, never an update of an old one.
CREATE TABLE IF NOT EXISTS habitat_ax_session_checkpoints (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS habitat_ax_session_checkpoints_session ON habitat_ax_session_checkpoints(session_id, sequence);

CREATE TABLE IF NOT EXISTS habitat_ax_session_decisions (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  rationale TEXT,
  actor TEXT NOT NULL,
  supersedes TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS habitat_ax_session_decisions_session ON habitat_ax_session_decisions(session_id, created_at);

CREATE TABLE IF NOT EXISTS habitat_ax_session_facts (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  statement TEXT NOT NULL,
  verified INTEGER NOT NULL,
  source TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS habitat_ax_session_facts_session ON habitat_ax_session_facts(session_id, created_at);

-- One row per distinct problem, not per observation: the unique fingerprint is what deduplicates alerts.
CREATE TABLE IF NOT EXISTS habitat_ax_supervisor_incidents (
  id TEXT PRIMARY KEY NOT NULL,
  fingerprint TEXT NOT NULL UNIQUE,
  severity TEXT NOT NULL,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  status TEXT NOT NULL,
  occurrences INTEGER NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  acknowledged_at TEXT,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS habitat_ax_supervisor_incidents_status ON habitat_ax_supervisor_incidents(status, last_seen_at);
CREATE INDEX IF NOT EXISTS habitat_ax_supervisor_incidents_severity ON habitat_ax_supervisor_incidents(severity, status);

CREATE TABLE IF NOT EXISTS habitat_ax_control_flags (
  key TEXT PRIMARY KEY NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
