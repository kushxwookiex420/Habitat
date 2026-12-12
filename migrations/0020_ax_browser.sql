-- Ax Browser: sessions, audited actions and bounded captures.
-- Read-only by default; consequential actions are parked with decision = 'pending_approval' and only
-- become 'approved' with a signed owner attestation. No cookie or credential column exists here.

CREATE TABLE IF NOT EXISTS habitat_ax_browser_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL,
  viewport TEXT NOT NULL,
  state TEXT NOT NULL,
  policy_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS habitat_ax_browser_sessions_client ON habitat_ax_browser_sessions(client_id, state);
CREATE INDEX IF NOT EXISTS habitat_ax_browser_sessions_state ON habitat_ax_browser_sessions(state);

CREATE TABLE IF NOT EXISTS habitat_ax_browser_actions (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT,
  detail_json TEXT NOT NULL,
  decision TEXT NOT NULL,
  approval_statement TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS habitat_ax_browser_actions_session ON habitat_ax_browser_actions(session_id, created_at);
CREATE INDEX IF NOT EXISTS habitat_ax_browser_actions_decision ON habitat_ax_browser_actions(decision, created_at);

CREATE TABLE IF NOT EXISTS habitat_ax_browser_captures (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  mime TEXT,
  data_b64 TEXT,
  summary_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS habitat_ax_browser_captures_session ON habitat_ax_browser_captures(session_id, created_at);
