#!/usr/bin/env node
/**
 * Scheduler unification proof gate.
 *
 * One real bounded tick over a real SQLite ledger. This script exists to answer a single question
 * honestly: does createBoundedScheduler execute and persist a tick with migration 0028 present, or
 * does the integration still fall back to the legacy scheduler? Nothing here substitutes a mock for
 * the behaviour under test - the tick-run ledger, the execution control plane and the scheduler
 * settings/lock store are all the query-backed implementations.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createQueryTickRuns } from "../ax-tick-run-repository.mjs";
import { createQueryControlRepository, CONTROL_SCHEMA } from "../ax-control-repository.mjs";
import { createExecutionControls } from "../ax-execution-controls.mjs";
import { createBoundedScheduler, createQuerySchedulerStore } from "../ax-bounded-scheduler.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const db = new DatabaseSync(":memory:");
db.exec("PRAGMA journal_mode = MEMORY;");

/** Row query shim: returns rows directly (the factories reject `{ results }`). */
async function query(sql, params = []) {
  const statement = db.prepare(sql);
  try {
    return statement.all(...params);
  } catch {
    statement.run(...params);
    return [];
  }
}

db.exec(readFileSync(join(root, "migrations/0028_ax_tick_runs.sql"), "utf8"));
db.exec(readFileSync(join(root, "migrations/0033_ax_tick_run_authorization.sql"), "utf8"));
for (const statement of CONTROL_SCHEMA) db.exec(statement);

const tickRuns = createQueryTickRuns({ query });
const controls = createExecutionControls({
  repository: createQueryControlRepository({ query })
});
const store = createQuerySchedulerStore({ query });

const scheduler = createBoundedScheduler({
  controls,
  tickRuns,
  store,
  runOnce: async () => ({ ok: true, counters: { tasksClaimed: 1, tasksCompleted: 1 } }),
  log: { warn() {}, error() {}, info() {} }
});

const configured = await scheduler.configure({ enabled: true, intervalMs: 300_000 });
const result = await scheduler.tick({ trigger: "proof-gate" });
const [row] = db.prepare("SELECT run_id, outcome, stage FROM habitat_ax_tick_runs WHERE run_id = ?")
  .all(result.runId ?? "");

const gates = [
  ["configured", configured?.ok !== false],
  ["runId present", typeof result.runId === "string" && result.runId.length > 0],
  ["outcome ok", result.outcome === "ok" && result.ok === true],
  ["durable row matches runId", Boolean(row) && row.run_id === result.runId],
  ["durable outcome ok", row?.outcome === "ok"]
];

for (const [name, passed] of gates) console.log(`${passed ? "PASS" : "FAIL"} ${name}`);
console.log(JSON.stringify({ result, row: row ?? null }));
process.exit(gates.every(([, passed]) => passed) ? 0 : 1);
