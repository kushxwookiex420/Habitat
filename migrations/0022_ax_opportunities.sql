-- Ax opportunity pipeline: durable, evidence-backed revenue opportunities.
-- Additive only. Nothing here contacts a customer, spends money or publishes anything: an opportunity
-- is a record of research with its evidence, economics and the approval it still needs.

CREATE TABLE IF NOT EXISTS habitat_ax_opportunities (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL,
  source_url TEXT,
  evidence_json TEXT NOT NULL,
  economics_json TEXT NOT NULL,
  confidence INTEGER NOT NULL,
  next_action TEXT,
  status TEXT NOT NULL,
  approval_required INTEGER NOT NULL,
  approved_by TEXT,
  approved_at TEXT,
  dedupe_key TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS habitat_ax_opportunities_status ON habitat_ax_opportunities(status, updated_at);
CREATE INDEX IF NOT EXISTS habitat_ax_opportunities_kind ON habitat_ax_opportunities(kind, status);

-- Status history is append-only, so "why is this qualified?" is always answerable.
CREATE TABLE IF NOT EXISTS habitat_ax_opportunity_events (
  id TEXT PRIMARY KEY NOT NULL,
  opportunity_id TEXT NOT NULL,
  status TEXT NOT NULL,
  actor TEXT NOT NULL,
  note TEXT,
  detail_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS habitat_ax_opportunity_events_opportunity ON habitat_ax_opportunity_events(opportunity_id, created_at);
