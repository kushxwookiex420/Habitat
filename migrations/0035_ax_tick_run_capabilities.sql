-- 0035: durable per-capability evidence for one-shot tick runs.
--
-- Proposal only. This file has NOT been executed against any database, staging included. It adds one
-- table and one index; no existing table, column, index or constraint is touched.
--
-- Why: the tick writes its run row (0028) before it reaches handoff reconciliation, the admission
-- sweep or the checkpoint store. Those steps fail independently, so the run row proves only that the
-- entrypoint started. The tick now records one bounded fact per capability at the point it is
-- reached; this table is where that fact lives. The tick never creates it.
--
-- States: not_attempted | mounted | unavailable | failed, plus work performed and, for checkpoint
-- persistence, the store and the write result. Text is bounded by the writer (`work` and `scanned`
-- are integers); no objective, payload, credential or adapter output is stored.
--
-- Retention: the row belongs to one run. ON DELETE CASCADE is declared, and `prune()` also deletes
-- evidence by the same predicate, so correctness does not depend on foreign-key enforcement being on.
--
-- Rollback (safe, additive-only):
--   DROP INDEX IF EXISTS habitat_ax_tick_run_capabilities_updated;
--   DROP TABLE IF EXISTS habitat_ax_tick_run_capabilities;
-- Dropping loses only diagnostic evidence. Tick runs, tasks, deliveries, checkpoints and admissions
-- live in their own tables and are unaffected.
CREATE TABLE IF NOT EXISTS habitat_ax_tick_run_capabilities (
  run_id TEXT PRIMARY KEY REFERENCES habitat_ax_tick_runs (run_id) ON DELETE CASCADE,
  capabilities_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS habitat_ax_tick_run_capabilities_updated
  ON habitat_ax_tick_run_capabilities (updated_at);
