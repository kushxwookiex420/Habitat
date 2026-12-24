-- 0036: one-time recovery record for the blocked acceptance delivery.
--
-- Mission 083 requires a dedicated record keyed by task id, commit and approval before a pure
-- recovery may be called successful. No existing table can prove it: the workforce recovery journal
-- has no commit column and is scoped to worker leases. This table is additive and touches no
-- existing object.
--
-- The task id is the primary key, so a duplicate recovery cannot create a second row. `attempts`
-- is constrained to 1, so a recovery record can never describe a retried delivery. SQLite reserves
-- the bare word `commit` as a keyword, so the column is named `commit_sha` and the module maps it to
-- the Mission 083 `commit` field.
--
-- Status is the idempotent state machine:
--   reserved         intent and verifier proof recorded; the delivery compare-and-set may follow
--   delivery_closed  the delivery is completed with attempts still 1 and lease cleared; mission
--                    advancement may be pending or may have completed before a crash
--   completed        mission advancement is confirmed and the recovery is terminal
--
-- `proof_json` is the bounded gateway CI verifier proof, stored in the same compact JSON form as
-- the delivery completion proof.
--
-- Rollback (safe, additive-only):
--   DROP TABLE IF EXISTS habitat_ax_acceptance_recoveries;
CREATE TABLE IF NOT EXISTS habitat_ax_acceptance_recoveries (
  task_id TEXT NOT NULL PRIMARY KEY,
  mission_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL CHECK (length(commit_sha) = 40),
  attempts INTEGER NOT NULL CHECK (attempts = 1),
  approval TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'delivery_closed', 'completed')),
  proof_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
