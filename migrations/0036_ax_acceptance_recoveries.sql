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
-- the delivery completion proof. `mission_version`, `blocked_reason` and `expires_at` bind the
-- reservation to the assessed mission version, blocked reason and a short expiry window so a resume
-- revalidates durable state instead of trusting the stored assessment.
--
-- Rollback policy: forward-only after the first record exists. Before any record exists the empty
-- table may be dropped. Once a recovery record exists it is audit evidence: rollback must not drop
-- it. Export and retain the recovery record, and use a separately approved forward migration for
-- any schema change. See `inspectAcceptanceRecoveryRollback` in `ax-acceptance-recovery.mjs`.
--   Empty table only: DROP TABLE IF EXISTS habitat_ax_acceptance_recoveries;
CREATE TABLE IF NOT EXISTS habitat_ax_acceptance_recoveries (
  task_id TEXT NOT NULL PRIMARY KEY,
  mission_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL CHECK (length(commit_sha) = 40),
  attempts INTEGER NOT NULL CHECK (attempts = 1),
  approval TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'delivery_closed', 'completed')),
  mission_version INTEGER NOT NULL CHECK (mission_version >= 1),
  blocked_reason TEXT NOT NULL CHECK (length(blocked_reason) > 0),
  expires_at TEXT NOT NULL CHECK (length(expires_at) >= 20),
  proof_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
