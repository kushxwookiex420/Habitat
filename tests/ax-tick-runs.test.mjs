import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  createMemoryTickRuns,
  createQueryTickRuns,
  TickRunConflict
} from "../ax-tick-run-repository.mjs";
import { buildRecoveryStatus } from "../recovery-status.mjs";
import { createD1CommandTaskRepository } from "../d1-command-task-repository.mjs";
import { createQueryCheckpoints } from "../ax-checkpoint-d1.mjs";
import { runTick } from "../scripts/nexus-tick.mjs";

/**
 * Durable tick-run ledger and its recovery status projection, exercised over in-memory SQLite behind
 * the D1 HTTP shape. NOT a live Cloudflare D1 test.
 */

const MIGRATIONS = [
  "0025_ax_task_deliveries.sql",
  "0026_ax_run_checkpoints.sql",
  "0027_ax_wake_admissions.sql",
  "0028_ax_tick_runs.sql",
  "0033_ax_tick_run_authorization.sql"
];
const CREDS = {
  CLOUDFLARE_ACCOUNT_ID: "acct-tick-runs",
  HABITAT_D1_DATABASE_ID: "db-tick-runs-0001",
  HABITAT_D1_API_TOKEN: "d1_token_tick_runs_" + "x".repeat(20),
  NEXUS_RUNTIME_ENABLED: "true"
};
const quiet = { log() {}, warn() {}, error() {} };
const NOW = Date.parse("2026-12-06T12:00:00.000Z");

function sqlite({ withTickRuns = true, withAuthorization = true } = {}) {
  const db = new DatabaseSync(":memory:");
  for (const file of MIGRATIONS) {
    if (!withTickRuns && file.includes("0028")) continue;
    if (!withAuthorization && file.includes("0033")) continue;
    db.exec(readFileSync(new URL("../migrations/" + file, import.meta.url), "utf8"));
  }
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

const ADAPTERS = {
  "runtime.health": async () => ({ ok: true, summary: "runtime healthy", evidence: ["runtime: ok"] })
};

/* ------------------------------------------------------- ledger ------------------------------------------------------- */

test("a run is opened, closed once, and read back with counters", async () => {
  const { rowQuery } = sqlite();
  const runs = createQueryTickRuns({ query: rowQuery, now: () => "2026-12-06T12:00:00.000Z" });

  assert.deepEqual(await runs.verify(), { ok: true });
  const begun = await runs.begin({ runId: "tick_1", lane: "nexus_tick", owner: "nexus-tick" });
  assert.equal(begun.duplicate, false);

  const open = await runs.latest({ lane: "nexus_tick" });
  assert.equal(open.outcome, "running");
  assert.equal(open.finishedAt, null);

  const closed = await runs.finish({
    runId: "tick_1",
    outcome: "ok",
    stage: "complete",
    counters: { tasksClaimed: 1, tasksCompleted: 1, checkpointsSaved: 1, handoffsReconciled: 2 },
    checkpointStore: "d1"
  });
  assert.equal(closed.ok, true);

  const latest = await runs.latest({ lane: "nexus_tick" });
  assert.equal(latest.runId, "tick_1");
  assert.equal(latest.outcome, "ok");
  assert.equal(latest.counters.tasksClaimed, 1);
  assert.equal(latest.counters.tasksCompleted, 1);
  assert.equal(latest.counters.checkpointsSaved, 1);
  assert.equal(latest.checkpointStore, "d1");
  // Diagnostics only: nothing payload-shaped is stored or exposed. The authorization fields (0033)
  // say who authorized the run; they carry the class and the bounded label, never a credential.
  assert.deepEqual(
    Object.keys(latest).sort(),
    ["authorizationRecorded", "checkpointStore", "code", "counters", "detail", "executionClass", "finishedAt", "lane", "outcome", "owner", "runId", "stage", "startedAt", "trigger"]
  );
  assert.equal(latest.executionClass, "recurring", "the fail-closed default for a direct embedder");
  assert.equal(latest.authorizationRecorded, true);
});

test("a duplicate begin writes nothing and a second finish cannot rewrite the result", async () => {
  const { rowQuery } = sqlite();
  const runs = createQueryTickRuns({ query: rowQuery });

  assert.equal((await runs.begin({ runId: "tick_dup", startedAt: "2026-12-06T12:00:00.000Z" })).duplicate, false);
  assert.equal((await runs.begin({ runId: "tick_dup", startedAt: "2026-12-06T12:00:01.000Z" })).duplicate, true);

  assert.equal((await runs.finish({ runId: "tick_dup", outcome: "ok" })).ok, true);
  const second = await runs.finish({ runId: "tick_dup", outcome: "failed" });
  assert.equal(second.ok, false);
  assert.equal(second.code, "tick_run_not_open");
  assert.equal((await runs.latest()).outcome, "ok", "the first recorded result is the one that stands");

  await assert.rejects(() => runs.finish({ runId: "tick_dup", outcome: "running" }), TickRunConflict);
  await assert.rejects(() => runs.begin({ runId: "tick_x", lane: "other_lane" }), TickRunConflict);
});

test("an interrupted run is reaped as interrupted, never as success", async () => {
  const { rowQuery } = sqlite();
  const runs = createQueryTickRuns({ query: rowQuery });

  await runs.begin({ runId: "tick_old", startedAt: "2026-12-06T10:00:00.000Z" });
  await runs.begin({ runId: "tick_live", startedAt: "2026-12-06T12:00:00.000Z" });
  await runs.begin({ runId: "tick_closed", startedAt: "2026-12-06T09:00:00.000Z" });
  await runs.finish({ runId: "tick_closed", outcome: "ok", finishedAt: "2026-12-06T09:01:00.000Z" });

  const reaped = await runs.reapStale({ lane: "nexus_tick", maxAgeMs: 30 * 60 * 1000, finishedAt: "2026-12-06T12:00:00.000Z" });
  assert.equal(reaped.reaped, 1);
  assert.deepEqual(reaped.runIds, ["tick_old"]);

  const reapedRow = (await rowQuery("SELECT outcome, code, finished_at FROM habitat_ax_tick_runs WHERE run_id = 'tick_old'"))[0];
  assert.equal(reapedRow.outcome, "interrupted");
  assert.equal(reapedRow.code, "tick_interrupted");
  assert.equal(reapedRow.finished_at, "2026-12-06T12:00:00.000Z");

  assert.equal((await runs.latest({ lane: "nexus_tick" })).runId, "tick_live", "the most recent start is still running and left alone");
  const rows = (await rowQuery("SELECT run_id, outcome FROM habitat_ax_tick_runs ORDER BY run_id"))
    .map(row => ({ run_id: row.run_id, outcome: row.outcome }))
    .sort((a, b) => a.run_id.localeCompare(b.run_id));
  assert.deepEqual(rows, [
    { run_id: "tick_closed", outcome: "ok" },
    { run_id: "tick_live", outcome: "running" },
    { run_id: "tick_old", outcome: "interrupted" }
  ]);
});

test("retention removes only runs older than the keep window", async () => {
  const { rowQuery } = sqlite();
  const runs = createQueryTickRuns({ query: rowQuery });
  await runs.begin({ runId: "tick_ancient", startedAt: "2026-10-01T00:00:00.000Z" });
  await runs.finish({ runId: "tick_ancient", outcome: "ok" });
  await runs.begin({ runId: "tick_today", startedAt: "2026-12-06T00:00:00.000Z" });
  await runs.finish({ runId: "tick_today", outcome: "ok" });

  const pruned = await runs.prune({ keepDays: 30, nowIso: "2026-12-06T12:00:00.000Z" });
  assert.equal(pruned.pruned, 1);
  assert.equal((await rowQuery("SELECT run_id FROM habitat_ax_tick_runs")).length, 1);
  assert.equal((await runs.latest()).runId, "tick_today");
});

test("a missing 0028 table is reported by verify", async () => {
  const { rowQuery } = sqlite({ withTickRuns: false });
  const runs = createQueryTickRuns({ query: rowQuery });
  await assert.rejects(() => runs.verify(), /no such table/i);
});

test("the in-memory ledger has the same contract", async () => {
  const runs = createMemoryTickRuns();
  await runs.begin({ runId: "tick_mem", startedAt: "2026-12-06T11:00:00.000Z" });
  assert.equal((await runs.begin({ runId: "tick_mem" })).duplicate, true);
  await runs.finish({ runId: "tick_mem", outcome: "failed", code: "tick_failed", detail: "  boom\n  happened  " });
  const latest = await runs.latest();
  assert.equal(latest.outcome, "failed");
  assert.equal(latest.detail, "boom happened");
  assert.equal((await runs.reapStale({ maxAgeMs: 60_000 })).reaped, 0);
  await runs.begin({ runId: "tick_mem_old", startedAt: "2026-12-06T09:00:00.000Z" });
  assert.equal((await runs.reapStale({ maxAgeMs: 60_000, finishedAt: "2026-12-06T12:00:00.000Z" })).reaped, 1);
});

/* ------------------------------------------------------- status ------------------------------------------------------- */

test("a fresh durable run is observed; an old one is stale, not healthy", () => {
  const base = {
    runId: "tick_1", outcome: "ok", startedAt: "2026-12-06T11:55:00.000Z",
    finishedAt: "2026-12-06T11:55:30.000Z"
  };
  const fresh = buildRecoveryStatus({ ok: true, run: base }, { nowMs: NOW });
  assert.equal(fresh.state, "observed");
  assert.equal(fresh.lastResult, "ok");
  assert.equal(fresh.lastRun.fresh, true);
  assert.equal(fresh.lastSuccessfulRunAt, "2026-12-06T11:55:30.000Z");
  assert.equal(fresh.lastRun.ageMs, 4.5 * 60 * 1000);

  const stale = buildRecoveryStatus({
    ok: true,
    run: { ...base, startedAt: "2026-12-06T09:00:00.000Z", finishedAt: "2026-12-06T09:00:30.000Z" }
  }, { nowMs: NOW });
  assert.equal(stale.state, "stale");
  assert.equal(stale.lastResult, "ok", "the result is reported, but the state is not health");
  assert.equal(stale.lastRun.fresh, false);
});

test("a failed, interrupted or incomplete run degrades recovery", () => {
  for (const outcome of ["failed", "interrupted", "incomplete"]) {
    const status = buildRecoveryStatus({
      ok: true,
      run: { runId: "tick_bad", outcome, code: "tick_failed", startedAt: "2026-12-06T11:59:00.000Z", finishedAt: "2026-12-06T11:59:30.000Z" }
    }, { nowMs: NOW });
    assert.equal(status.state, "degraded", outcome);
    assert.equal(status.lastResult, "failed", outcome);
    assert.equal(status.lastFailure.code, "tick_failed", outcome);
  }
});

test("a running durable run reports running while fresh and stale once abandoned", () => {
  const running = buildRecoveryStatus({
    ok: true,
    run: { runId: "tick_run", outcome: "running", startedAt: "2026-12-06T11:59:30.000Z" }
  }, { nowMs: NOW });
  assert.equal(running.state, "running");
  assert.equal(running.lastResult, null, "an unfinished run has no result");

  const abandoned = buildRecoveryStatus({
    ok: true,
    run: { runId: "tick_run", outcome: "running", startedAt: "2026-12-06T10:00:00.000Z" }
  }, { nowMs: NOW });
  assert.equal(abandoned.state, "stale");
});

test("an unreadable ledger is unavailable and no ledger is not_mounted", () => {
  const unavailable = buildRecoveryStatus({ ok: false, code: "tick_run_schema_missing" }, { nowMs: NOW });
  assert.equal(unavailable.state, "unavailable");
  assert.equal(unavailable.lastRun, null);
  assert.match(unavailable.detail, /no recovery result is claimed/i);

  const absent = buildRecoveryStatus(null, { nowMs: NOW });
  assert.equal(absent.state, "not_mounted");
  assert.equal(absent.lastRun, null);
});

/* ---------------------------------------------------- mounted on the tick ---------------------------------------------- */

test("a tick records an ok run with its counters and closes it", async () => {
  const d1 = sqlite();
  const repository = createD1CommandTaskRepository({
    accountId: CREDS.CLOUDFLARE_ACCOUNT_ID, databaseId: CREDS.HABITAT_D1_DATABASE_ID,
    apiToken: CREDS.HABITAT_D1_API_TOKEN, fetchImpl: d1.fetchImpl
  });
  await repository.initialize();
  await repository.create(queuedTask("cmd_run_ok"));

  const { exitCode, report } = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet, adapters: ADAPTERS });

  assert.equal(exitCode, 0, JSON.stringify(report));
  assert.equal(report.tickRun.available, true);
  assert.equal(report.tickRun.recorded, true);
  assert.equal(report.tickRun.outcome, "ok");
  assert.equal(report.tickRun.duplicate, false);
  assert.match(report.tickRun.runId, /^tick_/);

  const runs = createQueryTickRuns({ query: d1.rowQuery });
  const latest = await runs.latest();
  assert.equal(latest.runId, report.tickRun.runId);
  assert.equal(latest.outcome, "ok");
  assert.equal(latest.counters.tasksClaimed, 1);
  assert.equal(latest.counters.tasksCompleted, 1);
  assert.equal(latest.counters.checkpointsSaved, 1);
  assert.equal(latest.checkpointStore, "d1");

  const status = buildRecoveryStatus({ ok: true, run: latest }, { nowMs: Date.now() });
  assert.equal(status.state, "observed", "a just-finished run is current");
});

test("a failed tick is recorded as failed", async () => {
  const d1 = sqlite();
  // Fail the claim write specifically: the ledger's own reads and writes still work.
  const failingFetch = async (url, init = {}) => {
    const { sql } = JSON.parse(init.body || "{}");
    if (/UPDATE habitat_command_tasks/i.test(sql)) throw new Error("d1 unavailable during claim");
    return d1.fetchImpl(url, init);
  };

  const { exitCode, report } = await runTick({ env: { ...CREDS }, fetchImpl: failingFetch, log: quiet, adapters: ADAPTERS });

  assert.equal(exitCode, 1);
  assert.equal(report.tickRun.recorded, true);
  assert.equal(report.tickRun.outcome, "failed");
  const latest = await createQueryTickRuns({ query: d1.rowQuery }).latest();
  assert.equal(latest.outcome, "failed");
  assert.equal(latest.code, "tick_failed");
  assert.ok(latest.detail.length > 0);
});

test("an unmigrated database reports the ledger missing and still executes work", async () => {
  const d1 = sqlite({ withTickRuns: false });
  const repository = createD1CommandTaskRepository({
    accountId: CREDS.CLOUDFLARE_ACCOUNT_ID, databaseId: CREDS.HABITAT_D1_DATABASE_ID,
    apiToken: CREDS.HABITAT_D1_API_TOKEN, fetchImpl: d1.fetchImpl
  });
  await repository.initialize();
  await repository.create(queuedTask("cmd_no_ledger"));

  const { exitCode, report } = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet, adapters: ADAPTERS });

  assert.equal(exitCode, 0, JSON.stringify(report));
  assert.equal(report.tickRun.available, false);
  assert.equal(report.tickRun.code, "tick_run_schema_missing");
  assert.equal(report.tickRun.recorded, false);
  assert.equal(report.tick.completed, 1, "an older schema never blocks execution");
});

test("a ledger write failure is reported without changing the tick's outcome", async () => {
  const d1 = sqlite();
  const repository = createD1CommandTaskRepository({
    accountId: CREDS.CLOUDFLARE_ACCOUNT_ID, databaseId: CREDS.HABITAT_D1_DATABASE_ID,
    apiToken: CREDS.HABITAT_D1_API_TOKEN, fetchImpl: d1.fetchImpl
  });
  await repository.initialize();
  await repository.create(queuedTask("cmd_ledger_down"));

  const tickRuns = {
    async verify() { return { ok: true }; },
    async begin({ runId }) { return { ok: true, runId, duplicate: false }; },
    async reapStale() { return { ok: true, reaped: 0 }; },
    async finish() { throw new Error("ledger write unavailable"); }
  };

  const { exitCode, report } = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet, adapters: ADAPTERS, tickRuns });

  assert.equal(exitCode, 0);
  assert.equal(report.tick.completed, 1, "diagnostics never decide whether the task completed");
  assert.equal(report.tickRun.recorded, false);
  assert.equal(report.tickRun.reason, "tick_run_finish_failed");
});

test("checkpoint failure blocks completion while the tick itself is still recorded", async () => {
  const d1 = sqlite();
  const repository = createD1CommandTaskRepository({
    accountId: CREDS.CLOUDFLARE_ACCOUNT_ID, databaseId: CREDS.HABITAT_D1_DATABASE_ID,
    apiToken: CREDS.HABITAT_D1_API_TOKEN, fetchImpl: d1.fetchImpl
  });
  await repository.initialize();
  await repository.create(queuedTask("cmd_ckpt_blocks"));

  const checkpoints = {
    async load() { return null; },
    async save() { throw new Error("checkpoint write unavailable"); }
  };

  const { report } = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet, adapters: ADAPTERS, checkpoints });

  const stored = await repository.get("cmd_ckpt_blocks");
  assert.notEqual(stored.status, "done");
  assert.equal(report.tick.completed, 0);
  assert.equal(report.tickRun.outcome, "ok", "the tick ran; the task is what failed");
  const latest = await createQueryTickRuns({ query: d1.rowQuery }).latest();
  assert.equal(latest.counters.tasksFailed, 1);
  assert.equal(latest.counters.checkpointsFailed, 1);
});

/* ------------------------------------------------- tick authorization (0033) ------------------------------------------- */

test("the ledger records the authorization class and trigger of a run", async () => {
  const { rowQuery } = sqlite();
  const runs = createQueryTickRuns({ query: rowQuery });
  await runs.begin({ runId: "tick_manual", startedAt: "2026-12-06T12:00:00.000Z", executionClass: "manual", trigger: "owner-073-manual" });
  await runs.begin({ runId: "tick_recurring", startedAt: "2026-12-06T12:00:01.000Z", executionClass: "recurring", trigger: "github-actions-scheduled" });

  const recurringRun = await runs.latest();
  assert.equal(recurringRun.runId, "tick_recurring");
  assert.equal(recurringRun.executionClass, "recurring");
  assert.equal(recurringRun.trigger, "github-actions-scheduled");
  assert.equal(recurringRun.authorizationRecorded, true);
});

test("an unauthorized execution class is refused before a run is opened", async () => {
  const { rowQuery, db } = sqlite();
  const runs = createQueryTickRuns({ query: rowQuery });
  await assert.rejects(
    () => runs.begin({ runId: "tick_bad", executionClass: "owner" }),
    error => error.code === "tick_execution_class_invalid"
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_tick_runs").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_tick_run_authorization").get().n, 0);
});

test("a pre-0033 database still reads runs but refuses to start an unclassifiable one", async () => {
  const { rowQuery, db } = sqlite({ withAuthorization: false });
  const runs = createQueryTickRuns({ query: rowQuery });

  // A row written before the authorization ledger existed.
  db.prepare("INSERT INTO habitat_ax_tick_runs (run_id, lane, owner, started_at, outcome, created_at) VALUES ('tick_legacy', 'nexus_tick', 'old', ?, 'ok', ?)")
    .run("2026-12-06T11:00:00.000Z", "2026-12-06T11:00:00.000Z");
  const latest = await runs.latest();
  assert.equal(latest.runId, "tick_legacy");
  assert.equal(latest.executionClass, "unknown", "an unrecorded run is never guessed as manual or recurring");
  assert.equal(latest.authorizationRecorded, false);

  assert.deepEqual(await runs.verify(), { ok: false, code: "tick_run_authorization_schema_missing" });
  await assert.rejects(
    () => runs.begin({ runId: "tick_new", executionClass: "manual" }),
    error => error.code === "tick_run_authorization_schema_missing"
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_tick_runs").get().n, 1, "no unclassified run is opened");
});

test("authorization rows follow retention pruning", async () => {
  const { rowQuery, db } = sqlite();
  const runs = createQueryTickRuns({ query: rowQuery });
  await runs.begin({ runId: "tick_old", startedAt: "2026-10-01T00:00:00.000Z", executionClass: "manual", trigger: "old" });
  await runs.finish({ runId: "tick_old", outcome: "ok" });
  const pruned = await runs.prune({ keepDays: 30, nowIso: "2026-12-06T12:00:00.000Z" });
  assert.equal(pruned.pruned, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_tick_run_authorization").get().n, 0);
});
