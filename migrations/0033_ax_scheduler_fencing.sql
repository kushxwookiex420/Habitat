-- 0033_ax_scheduler_fencing.sql
-- Additive, replay-safe ownership table for the bounded scheduler.
--
-- It is provisioned here, by the reviewed migration runner, and never by runtime code. The runner
-- validates the target D1 database identity before it applies anything, and replays only files that
-- are not already recorded. Every statement is idempotent, so a second replay is a no-op.
--
-- No ALTER TABLE and no existing table is touched: the two columns that matter (fence, expires_at)
-- live only here. The runner seeds nothing; the scheduler's conditional UPSERT creates the single
-- 'global' row on first acquisition.

CREATE TABLE IF NOT EXISTS habitat_ax_scheduler_locks (
  id TEXT PRIMARY KEY NOT NULL,
  owner TEXT,
  fence INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  updated_at TEXT NOT NULL
);
