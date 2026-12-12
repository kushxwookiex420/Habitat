-- 0034: one durable acceptance claim per delivery commit.
--
-- The ChatGPT reservation is scoped to (client_id, idempotency_key). Two different clients with
-- different keys can therefore derive different mission ids for the same commit and create two
-- missions for one acceptance. This table makes (kind, commit) the atomic cross-client claim.
--
-- The claim is data, not a lock: the gateway inserts it before the mission exists, says who owns it,
-- and never returns another client's mission id. A claim whose mission does not exist can be taken
-- over only after the bounded recovery window, with a compare-and-set so one caller wins.
--
-- Additive: no existing table is touched.
CREATE TABLE IF NOT EXISTS habitat_ax_acceptance_claims (
  claim_key TEXT NOT NULL PRIMARY KEY,
  mission_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS habitat_ax_acceptance_claims_mission
  ON habitat_ax_acceptance_claims (mission_id);
