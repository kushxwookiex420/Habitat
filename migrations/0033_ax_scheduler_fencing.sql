-- 0033: renewable scheduler lock ownership with fencing.
--
-- NOT APPLIED. This file has been prepared and tested against SQLite harnesses only. It has NOT been
-- executed against staging or any other database, and no code path applies it automatically.
--
-- Why: the previous lock was a finite TTL. A tick that legitimately outlived its TTL lost ownership
-- while still working, and a second process could take over. Nothing stopped the first worker from
-- closing its ledger row afterwards. A monotonic fence, incremented on every successful acquire,
-- makes a takeover visible: renew, release and ledger close all carry the token and are refused
-- when it is no longer current.
--
-- Why tables and not columns: this repository's migration check replays every migration twice, so a
-- migration must be idempotent. SQLite has no `ADD COLUMN IF NOT EXISTS`, and 0016 chose a separate
-- lease table for exactly this reason. Both statements below are replay-safe.
--
-- Semantics
-- ---------
--   habitat_ax_scheduler_locks        one owning worker at a time; `fence` is the ownership token
--                                     (0 = never acquired, incremented on every acquire/takeover).
--   habitat_ax_tick_run_fences        the token that owned a run when it began. A close is accepted
--                                     only while this row matches the caller's token.
--
-- The runner must refuse a database that is not the staging database, as with every other migration
-- here. Rollback drops the two tables; no task, mission or ledger row is touched.

CREATE TABLE IF NOT EXISTS habitat_ax_scheduler_locks (
  id TEXT PRIMARY KEY NOT NULL,
  owner TEXT,
  fence INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS habitat_ax_tick_run_fences (
  run_id TEXT PRIMARY KEY NOT NULL,
  fence INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS habitat_ax_tick_run_fences_created
  ON habitat_ax_tick_run_fences (created_at);

-- Rollback (safe, additive-only; it removes governance tokens, never task or mission state):
--   DROP INDEX IF EXISTS habitat_ax_tick_run_fences_created;
--   DROP TABLE IF EXISTS habitat_ax_tick_run_fences;
--   DROP TABLE IF EXISTS habitat_ax_scheduler_locks;
-- Reverting to the pre-0033 build is also safe: it never reads either table.
