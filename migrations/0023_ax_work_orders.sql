-- Engineering work orders: durable, authenticated assignments to an external worker, with the evidence a
-- verifier must be able to check independently. Additive only; no credential or token is stored here.

CREATE TABLE IF NOT EXISTS habitat_ax_work_orders (
  id TEXT PRIMARY KEY NOT NULL,
  mission_id TEXT,
  project TEXT NOT NULL,
  objective TEXT NOT NULL,
  repo TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  allowed_paths_json TEXT NOT NULL,
  permissions_json TEXT NOT NULL,
  dependencies_json TEXT NOT NULL,
  status TEXT NOT NULL,
  worker_id TEXT,
  lease_id TEXT,
  evidence_json TEXT,
  verification_json TEXT,
  checkpoint_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS habitat_ax_work_orders_status ON habitat_ax_work_orders(status, updated_at);
CREATE INDEX IF NOT EXISTS habitat_ax_work_orders_worker ON habitat_ax_work_orders(worker_id, status);

-- Append-only audit: every transition and every rejection leaves a row, so an outcome can be reconstructed
-- without trusting a transcript.
CREATE TABLE IF NOT EXISTS habitat_ax_work_order_events (
  id TEXT PRIMARY KEY NOT NULL,
  work_order_id TEXT NOT NULL,
  type TEXT NOT NULL,
  actor TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS habitat_ax_work_order_events_order ON habitat_ax_work_order_events(work_order_id, at);
