import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createD1CommandTaskRepository } from "../d1-command-task-repository.mjs";
import { createQueryCheckpoints } from "../ax-checkpoint-d1.mjs";
import { runTick } from "../scripts/nexus-tick.mjs";
import { buildRecoveryStatus } from "../recovery-status.mjs";
import { createQueryTickRuns } from "../ax-tick-run-repository.mjs";
import { databaseAllowed, PRODUCTION_D1_DATABASE_ID } from "../staging-guard.mjs";
import { enableTestExecutionControls } from "./helpers/enable-test-execution-controls.mjs";

/**
 * The autonomy lifecycle end to end: admission -> claim -> checkpoint -> durable tick record ->
 * completion, then every interruption path that can occur around it.
 *
 * Real Habitat code over in-memory SQLite behind the D1 HTTP shape. NOT a live Cloudflare D1 test and
 * NOT a staging deployment test: every case here is simulated locally.
 */

const MIGRATIONS = [
  "0025_ax_task_deliveries.sql",
  "0026_ax_run_checkpoints.sql",
  "0027_ax_wake_admissions.sql",
  "0028_ax_tick_runs.sql"
];
const CREDS = {
  CLOUDFLARE_ACCOUNT_ID: "acct-lifecycle",
  HABITAT_D1_DATABASE_ID: "db-lifecycle-0001",
  HABITAT_D1_API_TOKEN: "d1_token_lifecycle_" + "x".repeat(20),
  NEXUS_RUNTIME_ENABLED: "true"
};
const quiet = { log() {}, warn() {}, error() {} };

function sqlite() {
  const db = new DatabaseSync(":memory:");
  for (const file of MIGRATIONS) db.exec(readFileSync(new URL("../migrations/" + file, import.meta.url), "utf8"));
  const rowQuery = async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
  const fetchImpl = async (_url, init = {}) => {
    const { sql, params = [] } = JSON.parse(init.body || "{}");
    const rows = db.prepare(sql).all(...params);
    return { ok: true, status: 200, async json() { return { success: true, result: [{ results: rows }] }; } };
  };
  return { db, rowQuery, fetchImpl };
}

function queuedTask(id, { adapter = "runtime.health" } = {}) {
  const at = new Date().toISOString();
  return {
    id, objective: "report runtime health", role: "ax", requestedBy: "ax",
    status: "queued", adapter, attempts: 0, createdAt: at, updatedAt: at, history: []
  };
}

async function repositoryFor(d1) {
  const repository = createD1CommandTaskRepository({
    accountId: CREDS.CLOUDFLARE_ACCOUNT_ID,
    databaseId: CREDS.HABITAT_D1_DATABASE_ID,
    apiToken: CREDS.HABITAT_D1_API_TOKEN,
    fetchImpl: d1.fetchImpl
  });
  await repository.initialize();
  await enableTestExecutionControls({ query: d1.rowQuery });
  return repository;
}

/** A prior process claimed the task and vanished. */
function abandon(db, id, { leaseUntil, attempts = 0, fence = "fence-dead", updatedAt = new Date().toISOString() }) {
  db.prepare(
    "UPDATE habitat_command_tasks SET status = 'working', updated_at = ?, record_json = " +
    "json_set(record_json, '$.status', 'working', '$.claimedBy', 'worker-dead', '$.leaseUntil', ?, " +
    "'$.fence', ?, '$.attempts', ?) WHERE id = ?"
  ).run(updatedAt, leaseUntil, fence, attempts, id);
}

function adapterSpy() {
  const calls = [];
  return {
    calls,
    adapters: {
      "runtime.health": async (input) => {
        calls.push(input?.taskId || input?.id || calls.length);
        return { ok: true, summary: "runtime healthy", evidence: ["runtime: ok"] };
      }
    }
  };
}

/* ------------------------------------------------ the full lifecycle ------------------------------------------------ */

test("a task is admitted, claimed, checkpointed, recorded and completed exactly once", async () => {
  const d1 = sqlite();
  const repository = await repositoryFor(d1);
  await repository.create(queuedTask("cmd_full"));
  const spy = adapterSpy();

  const first = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet, adapters: spy.adapters });
  assert.equal(first.exitCode, 0, JSON.stringify(first.report));
  assert.equal(first.report.tick.claimed, 1);
  assert.equal(first.report.tick.completed, 1);
  assert.equal(first.report.checkpoints.saved, 1);
  assert.equal(spy.calls.length, 1);

  const stored = await repository.get("cmd_full");
  assert.equal(stored.status, "done");
  const checkpoint = await createQueryCheckpoints({ query: d1.rowQuery }).load("cmd_full");
  assert.equal(checkpoint.step, "verified");
  assert.equal(checkpoint.payload.result.summary, "runtime healthy");

  const run = await createQueryTickRuns({ query: d1.rowQuery }).latest();
  assert.equal(run.outcome, "ok");
  assert.equal(run.counters.tasksCompleted, 1);
  assert.equal(run.counters.checkpointsSaved, 1);

  // Duplicate execution: a second tick (and its new worker id) finds nothing to claim.
  const second = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet, adapters: spy.adapters });
  assert.equal(second.exitCode, 0);
  assert.equal(second.report.tick.claimed, 0);
  assert.equal(spy.calls.length, 1, "the adapter ran once for one task");
  assert.equal((await repository.get("cmd_full")).status, "done");
});

test("a process that dies after claiming is recovered on the next tick and resumed, not duplicated", async () => {
  const d1 = sqlite();
  const repository = await repositoryFor(d1);
  await repository.create(queuedTask("cmd_interrupted"));
  abandon(d1.db, "cmd_interrupted", {
    leaseUntil: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    updatedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString()
  });
  const spy = adapterSpy();

  const { exitCode, report } = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet, adapters: spy.adapters });

  assert.equal(exitCode, 0, JSON.stringify(report));
  assert.equal(spy.calls.length, 1, "the recovered task was executed once");
  const stored = await repository.get("cmd_interrupted");
  assert.equal(stored.status, "done");
  assert.equal(stored.attempts, 1, "the interruption is counted as one attempt");
  assert.notEqual(stored.fence, "fence-dead", "the new claim owns a new fence");
  assert.equal(report.tick.recovered, 1);
});

test("a working row with no lease at all is recovered, not stranded", async () => {
  const d1 = sqlite();
  const repository = await repositoryFor(d1);
  await repository.create(queuedTask("cmd_no_lease"));
  d1.db.prepare(
    "UPDATE habitat_command_tasks SET status = 'working', updated_at = ?, record_json = " +
    "json_set(record_json, '$.status', 'working', '$.claimedBy', 'worker-dead', '$.leaseUntil', NULL, " +
    "'$.fence', 'fence-no-lease') WHERE id = ?"
  ).run(new Date(Date.now() - 60 * 60 * 1000).toISOString(), "cmd_no_lease");
  const spy = adapterSpy();

  const { report } = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet, adapters: spy.adapters });

  assert.equal(report.tick.recovered, 1);
  assert.equal((await repository.get("cmd_no_lease")).status, "done");
  assert.equal(spy.calls.length, 1);
});

test("a resumed task is completed from its durable checkpoint without re-running the adapter", async () => {
  const d1 = sqlite();
  const repository = await repositoryFor(d1);
  await repository.create(queuedTask("cmd_resume_ckpt"));
  await createQueryCheckpoints({ query: d1.rowQuery }).save({
    threadId: "cmd_resume_ckpt",
    checkpointId: "cmd_resume_ckpt:verified",
    owner: "nexus:command-lane",
    step: "verified",
    state: { adapter: "runtime.health" },
    payload: {
      adapter: "runtime.health",
      result: { summary: "from checkpoint", decisions: [], blockers: [], evidence: ["runtime: resumed"] }
    }
  });
  const spy = adapterSpy();

  const { report } = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet, adapters: spy.adapters });

  assert.equal(report.checkpoints.resumed, 1);
  assert.equal(report.tick.completed, 1);
  assert.equal(spy.calls.length, 0, "verified evidence is reused, not recomputed");
  assert.ok((await repository.get("cmd_resume_ckpt")).result.evidence.includes("runtime: resumed"));
});

/* ---------------------------------------------------- terminal failure ----------------------------------------------- */

test("retry exhaustion is terminal and never executes the task again", async () => {
  const d1 = sqlite();
  const repository = await repositoryFor(d1);
  await repository.create(queuedTask("cmd_exhausted"));
  // maxAttempts defaults to 3; the next expiry would be attempt 3.
  abandon(d1.db, "cmd_exhausted", {
    leaseUntil: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    attempts: 2,
    updatedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString()
  });
  const spy = adapterSpy();

  const { exitCode, report } = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet, adapters: spy.adapters });

  assert.equal(exitCode, 0, JSON.stringify(report));
  const stored = await repository.get("cmd_exhausted");
  assert.equal(stored.status, "failed");
  assert.match(stored.error || "", /retry limit/i);
  assert.equal(spy.calls.length, 0, "exhausted work is not executed again");
  assert.equal(report.counters.exhausted, 1);

  const run = await createQueryTickRuns({ query: d1.rowQuery }).latest();
  assert.equal(run.counters.tasksFailed, 1);

  const again = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet, adapters: spy.adapters });
  assert.equal(again.report.tick.claimed, 0, "a terminal task is not reclaimable");
});

/* ---------------------------------------------------- concurrency ---------------------------------------------------- */

test("concurrent ticks claim disjoint work and never double-complete", async () => {
  for (let round = 0; round < 2; round += 1) {
    const d1 = sqlite();
    const repository = await repositoryFor(d1);
    for (let index = 0; index < 3; index += 1) await repository.create(queuedTask("cmd_par_" + round + "_" + index));
    const spy = adapterSpy();

    const results = await Promise.all(
      Array.from({ length: 8 }, () => runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet, adapters: spy.adapters }))
    );

    const claimed = results.reduce((sum, item) => sum + Number(item.report.tick.claimed || 0), 0);
    const completed = results.reduce((sum, item) => sum + Number(item.report.tick.completed || 0), 0);
    assert.equal(claimed, 3, "round " + round + ": exactly the three seeded tasks were claimed");
    assert.equal(completed, 3, "round " + round + ": each task completed once");
    assert.equal(spy.calls.length, 3, "round " + round + ": one adapter call per task");
    const done = d1.db.prepare("SELECT COUNT(*) AS n FROM habitat_command_tasks WHERE status = 'done'").get();
    assert.equal(Number(done.n), 3);
    const runs = d1.db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_tick_runs").get();
    assert.equal(Number(runs.n), 8, "every tick recorded its own run");
    const open = d1.db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_tick_runs WHERE outcome = 'running'").get();
    assert.equal(Number(open.n), 0, "every tick closed its own run");
  }
});

/* ----------------------------------------------------- safety gates --------------------------------------------------- */

test("the runtime switch off means nothing runs and no tick run is recorded", async () => {
  const d1 = sqlite();
  const repository = await repositoryFor(d1);
  await repository.create(queuedTask("cmd_gated"));
  const spy = adapterSpy();

  const { exitCode, report } = await runTick({
    env: { ...CREDS, NEXUS_RUNTIME_ENABLED: "false" },
    fetchImpl: d1.fetchImpl, log: quiet, adapters: spy.adapters
  });

  assert.equal(exitCode, 3);
  assert.equal(report.state, "disabled");
  assert.equal(spy.calls.length, 0);
  assert.equal((await repository.get("cmd_gated")).status, "queued");
  assert.equal(d1.db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_tick_runs").get().n, 0);
});

test("staging refuses the production database before any tick can touch it", () => {
  const refused = databaseAllowed({ env: { HABITAT_ENVIRONMENT: "staging" }, databaseId: PRODUCTION_D1_DATABASE_ID });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "staging_points_at_production_database");

  const staging = databaseAllowed({ env: { HABITAT_ENVIRONMENT: "staging" }, databaseId: CREDS.HABITAT_D1_DATABASE_ID });
  assert.equal(staging.ok, true);
});

/* ------------------------------------------------------ stale status -------------------------------------------------- */

test("a durable run from hours ago is stale recovery status, never health", async () => {
  const d1 = sqlite();
  const runs = createQueryTickRuns({ query: d1.rowQuery });
  await runs.begin({ runId: "tick_stale", startedAt: "2026-12-06T06:00:00.000Z" });
  await runs.finish({ runId: "tick_stale", outcome: "ok", finishedAt: "2026-12-06T06:00:20.000Z", counters: { tasksCompleted: 1 } });
  const latest = await runs.latest();

  const status = buildRecoveryStatus({ ok: true, run: latest }, { nowMs: Date.parse("2026-12-06T12:00:00.000Z") });
  assert.equal(status.state, "stale");
  assert.equal(status.lastRun.fresh, false);
  assert.match(status.detail, /older than the freshness window/i);
});
