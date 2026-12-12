import { readFileSync } from "node:fs";

// Execution now requires a durable tick ledger. Test databases that exercise runTick() must create
// it the same way the staging runner does; a missing table is itself a tested refusal.
const SQL = readFileSync(new URL("../../migrations/0028_ax_tick_runs.sql", import.meta.url), "utf8");

export function applyTickLedger(db) {
  db.exec(SQL);
  return db;
}
