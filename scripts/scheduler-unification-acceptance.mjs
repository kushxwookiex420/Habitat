#!/usr/bin/env node
/**
 * Scheduler unification acceptance (A-J).
 *
 * Real SQLite ledger, real control plane, real settings/lock store, real bounded scheduler. Nothing
 * here substitutes a mock for the behaviour under test. The one deliberate fault injection is G,
 * where the row shim refuses the specific reaping UPDATE so the failure path can be observed.
 */
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createQueryTickRuns } from "../ax-tick-run-repository.mjs";
import { createQueryControlRepository, CONTROL_SCHEMA } from "../ax-control-repository.mjs";
import { createExecutionControls } from "../ax-execution-controls.mjs";
import { createBoundedScheduler, createQuerySchedulerStore } from "../ax-bounded-scheduler.mjs";
import { createSchedulerCompat } from "../ax-scheduler-compat.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const quiet = { warn() {}, error() {}, info() {}, log() {} };
const results = [];
function check(letter, name, passed, detail = null) {
  results.push({ letter, name, passed: Boolean(passed), detail });
  if (!passed && detail) console.log(`  detail ${letter}: ${JSON.stringify(detail)}`);
}

function open(file = ":memory:") {
  const db = new DatabaseSync(file);
  db.exec(readFileSync(join(root, "migrations/0028_ax_tick_runs.sql"), "utf8"));
  db.exec(readFileSync(join(root, "migrations/0033_ax_tick_run_authorization.sql"), "utf8"));
  for (const statement of CONTROL_SCHEMA) db.exec(statement);
  return db;
}

/** Row shim: rows returned directly. `fault(sql)` may throw to inject a specific failure (G). */
function shim(db, fault = null) {
  return async (sql, params = []) => {
    if (fault) fault(sql);
    const statement = db.prepare(sql);
    // RETURNING statements are readers: node:sqlite rows them through all(), and calling run()
    // would execute the write a second time and lose the returned ids (acceptance F).
    if (/\bRETURNING\b/i.test(sql)) return statement.all(...params);
    try {
      return statement.all(...params);
    } catch {
      statement.run(...params);
      return [];
    }
  };
}

function build({ db, fault = null, runOnce }) {
  const query = shim(db, fault);
  const tickRuns = createQueryTickRuns({ query });
  const controls = createExecutionControls({ repository: createQueryControlRepository({ query }) });
  const scheduler = createBoundedScheduler({
    controls, tickRuns, store: createQuerySchedulerStore({ query }), runOnce, log: quiet
  });
  return { scheduler, controls, tickRuns };
}

let db = open();
let work = 0;
const A = build({ db, runOnce: async () => { work += 1; return { ok: true, counters: { tasksClaimed: 1, tasksCompleted: 1 } }; } });

// A - real construction and configuration over the real stores.
const configured = await A.scheduler.configure({ enabled: true, intervalMs: 60_000 });
const statusA = await A.scheduler.status();
check("A", "constructs and configures over SQLite stores", configured?.ok !== false && statusA?.enabled === true, { configured, state: statusA?.state });

// B - one tick, durable row with the same run id.
const tickB = await A.scheduler.tick({ trigger: "acceptance-b" });
const rowB = db.prepare("SELECT run_id, outcome, stage FROM habitat_ax_tick_runs WHERE run_id = ?").all(tickB.runId ?? "")[0];
check("B", "successful tick is durable with matching run id", typeof tickB.runId === "string" && tickB.outcome === "ok" && rowB?.run_id === tickB.runId && rowB?.outcome === "ok", { tickB, rowB });

// H - repeated ticks keep one public shape and add no maintenance field.
const tickH1 = await A.scheduler.tick({ trigger: "acceptance-h" });
const tickH2 = await A.scheduler.tick({ trigger: "acceptance-h" });
const keys = value => Object.keys(value).sort().join(",");
check("H", "public response shape is stable and carries no maintenance field", keys(tickH1) === keys(tickB) && keys(tickH2) === keys(tickB) && !("maintenance" in tickH2), { before: keys(tickB), after: keys(tickH2) });

// E - a reused run id is refused by the durable ledger.
const duplicateFirst = await A.scheduler.tick({ trigger: "acceptance-e", runId: "tick_acceptance_duplicate" });
const beforeDuplicate = work;
const duplicateSecond = await A.scheduler.tick({ trigger: "acceptance-e", runId: "tick_acceptance_duplicate" });
check("E", "duplicate run id is rejected without executing work", duplicateFirst?.ok === true && duplicateSecond?.ok === false && work === beforeDuplicate, { duplicateSecond, work });

// F - an expired running row is reaped and its id recorded on the new run.
db.prepare("INSERT INTO habitat_ax_tick_runs (run_id, lane, owner, started_at, outcome, created_at) VALUES (?,?,?,?,?,?)")
  .run("tick_stale_seed", "nexus_tick", "dead-process", new Date(Date.now() - 3_600_000).toISOString(), "running", new Date(Date.now() - 3_600_000).toISOString());
const tickF = await A.scheduler.tick({ trigger: "acceptance-f" });
const staleRow = db.prepare("SELECT outcome, stage FROM habitat_ax_tick_runs WHERE run_id = 'tick_stale_seed'").all()[0];
const detailF = db.prepare("SELECT detail FROM habitat_ax_tick_runs WHERE run_id = ?").all(tickF.runId ?? "")[0]?.detail || "";
check("F", "stale running row is reaped and recorded durably", staleRow?.outcome === "interrupted" && staleRow?.stage === "reaped" && detailF.includes("tick_stale_seed"), { staleRow, detailF });

// G - the reaping UPDATE itself fails: the tick must fail, not be swallowed.
let reapFailed = false;
const G = build({
  db,
  fault: sql => {
    if (/SET outcome = 'interrupted'/.test(sql)) { reapFailed = true; throw new Error("injected reaping failure"); }
  },
  runOnce: async () => ({ ok: true, counters: { tasksClaimed: 1 } })
});
const tickG = await G.scheduler.tick({ trigger: "acceptance-g" });
const rowG = db.prepare("SELECT outcome, code, detail FROM habitat_ax_tick_runs WHERE run_id = ?").all(tickG.runId ?? "")[0];
check("G", "reaping failure fails the tick with reap_failed", reapFailed && tickG.ok === false && tickG.code === "reap_failed" && rowG?.outcome === "failed", { tickG, rowG });

// I - missed ticks are clamped to the legacy window; the excess is reported separately.
const interval = 60_000;
const rawMissed = 400; // one less than the computed value, see below
// The status view reads the newest run, so the stale row must be the only row in its own ledger.
const dbI = open();
const I = build({ db: dbI, runOnce: async () => ({ ok: true }) });
await I.scheduler.configure({ enabled: true, intervalMs: interval });
const oldStarted = new Date(Date.now() - (rawMissed + 1) * interval).toISOString();
dbI.prepare("INSERT INTO habitat_ax_tick_runs (run_id, lane, owner, started_at, outcome, created_at) VALUES (?,?,?,?,?,?)")
  .run("tick_old_status", "nexus_tick", "acceptance", oldStarted, "ok", oldStarted);
const compat = createSchedulerCompat({ bounded: I.scheduler, legacy: () => null, log: quiet });
const statusI = await compat.status();
check("I", "missed ticks clamp at 144 and missedBeyondWindow reports the excess",
  statusI.missedTicks === 144 && Number(statusI.missedBeyondWindow) > 0,
  { missedTicks: statusI.missedTicks, missedBeyondWindow: statusI.missedBeyondWindow });

// C - disabled scheduling refuses the tick without executing work.
await A.scheduler.configure({ enabled: false, intervalMs: interval });
const beforeC = work;
const tickC = await A.scheduler.tick({ trigger: "acceptance-c" });
check("C", "disabled scheduler refuses with code disabled", tickC.ok === false && tickC.code === "disabled" && work === beforeC, { tickC });
await A.scheduler.configure({ enabled: true, intervalMs: interval });

// D - the real emergency stop prevents further work.
const stop = await A.controls.emergencyStop({ by: "acceptance", reason: "acceptance-d" });
const beforeD = work;
const tickD = await A.scheduler.tick({ trigger: "acceptance-d" });
check("D", "emergency stop blocks execution", stop?.ok !== false && tickD.ok === false && work === beforeD, { tickD, stop });

// J - the ledger survives a separate OS process reading the same file.
const file = join(mkdtempSync(join(tmpdir(), "habitat-ledger-")), "ledger.db");
const J = build({ db: open(file), runOnce: async () => ({ ok: true, counters: { tasksCompleted: 1 } }) });
await J.scheduler.configure({ enabled: true, intervalMs: interval });
const tickJ = await J.scheduler.tick({ trigger: "acceptance-j" });
const childOut = execFileSync(process.execPath, ["--input-type=module", "-e", `
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.LEDGER_FILE, { readOnly: true });
const rows = db.prepare("SELECT run_id, outcome FROM habitat_ax_tick_runs WHERE run_id = ?").all(process.env.RUN_ID);
console.log(JSON.stringify(rows));
`], { encoding: "utf8", env: { ...process.env, LEDGER_FILE: file, RUN_ID: tickJ.runId } }).trim();
const childRows = JSON.parse(childOut || "[]");
check("J", "a separate process reads the written ledger", childRows[0]?.run_id === tickJ.runId && childRows[0]?.outcome === "ok", { tickJ: tickJ.runId, childRows });

const failed = results.filter(entry => !entry.passed);
for (const entry of results) console.log(`${entry.passed ? "PASS" : "FAIL"} ${entry.letter} ${entry.name}`);
console.log(`${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
