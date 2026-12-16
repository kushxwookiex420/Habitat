import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createQueryTickRuns } from "../ax-tick-run-repository.mjs";
import { runTick } from "../scripts/nexus-tick.mjs";
import { buildRecoveryStatus } from "../recovery-status.mjs";
import { createD1CommandTaskRepository } from "../d1-command-task-repository.mjs";
import { enableTestExecutionControls } from "./helpers/enable-test-execution-controls.mjs";

/**
 * Mission 081: the one-shot tick must record what it actually reached.
 *
 * The run row is written before handoff reconciliation, the admission sweep and the checkpoint
 * store, so its `owner` field proves only that the entrypoint started. These tests drive the real
 * `runTick()` wiring with SQLite behind the D1 HTTP shape and assert the durable per-capability
 * evidence, not a status word derived from the owner.
 *
 * This is NOT a live Cloudflare D1 test and proves nothing about a deployment.
 */

const CREDS = {
  CLOUDFLARE_ACCOUNT_ID: "acct-capability",
  HABITAT_D1_DATABASE_ID: "db-capability-0001",
  HABITAT_D1_API_TOKEN: "d1_token_capability_" + "x".repeat(20),
  NEXUS_RUNTIME_ENABLED: "true"
};
const quiet = { log() {}, warn() {}, error() {} };

const ALL_MIGRATIONS = [
  "0025_ax_task_deliveries.sql",
  "0026_ax_run_checkpoints.sql",
  "0027_ax_wake_admissions.sql",
  "0028_ax_tick_runs.sql",
  "0035_ax_tick_run_capabilities.sql",
  "0036_ax_lease_clock.sql"
];

const ADAPTERS = {
  "runtime.health": async () => ({ ok: true, summary: "runtime healthy", evidence: ["runtime: ok"] })
};

function sqlite({ checkpoints = true, admissions = true, evidence = true } = {}) {
  const db = new DatabaseSync(":memory:");
  for (const file of ALL_MIGRATIONS) {
    if (!checkpoints && file.includes("0026")) continue;
    if (!admissions && file.includes("0027")) continue;
    if (!evidence && file.includes("0035")) continue;
    db.exec(readFileSync(new URL("../migrations/" + file, import.meta.url), "utf8"));
  }
  const fetchImpl = async (_url, init = {}) => {
    const { sql, params = [] } = JSON.parse(init.body || "{}");
    const rows = db.prepare(sql).all(...params);
    return { ok: true, status: 200, async json() { return { success: true, result: [{ results: rows }] }; } };
  };
  const rowQuery = async (sql, params = []) => db.prepare(sql).all(...params);
  const repository = createD1CommandTaskRepository({
    accountId: CREDS.CLOUDFLARE_ACCOUNT_ID,
    databaseId: CREDS.HABITAT_D1_DATABASE_ID,
    apiToken: CREDS.HABITAT_D1_API_TOKEN,
    fetchImpl
  });
  return { db, fetchImpl, rowQuery, repository };
}

function queuedTask(id) {
  const at = new Date().toISOString();
  return {
    id, objective: "report runtime health", role: "ax", requestedBy: "ax",
    status: "queued", adapter: "runtime.health", attempts: 0, createdAt: at, updatedAt: at, history: []
  };
}

/** Fail one statement shape while every other query keeps working. */
function faultOn(fetchImpl, pattern, message) {
  return async (url, init = {}) => {
    const { sql = "" } = JSON.parse(init.body || "{}");
    if (pattern.test(sql)) throw new Error(message);
    return fetchImpl(url, init);
  };
}

async function durableRun(d1) {
  return createQueryTickRuns({ query: d1.rowQuery }).latest();
}

test("a refused tick writes no run and claims no recovery capability", async () => {
  const d1 = sqlite();
  await d1.repository.initialize();
  await enableTestExecutionControls({ query: d1.rowQuery });

  const { exitCode, report } = await runTick({
    env: { ...CREDS },
    fetchImpl: d1.fetchImpl,
    tickRuns: {
      verify: async () => ({ ok: true }),
      begin: async () => { throw new Error("run row write refused"); },
      reapStale: async () => ({ reaped: 0 }),
      finish: async () => ({ ok: true })
    },
    log: quiet
  });

  assert.equal(exitCode, 1);
  assert.equal(report.state, "tick_ledger_unavailable");
  assert.equal(d1.db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_tick_runs").get().n, 0);

  const status = buildRecoveryStatus({ ok: false, code: report.reason }, { nowMs: Date.now() });
  assert.equal(status.state, "unavailable");
  assert.equal(status.mountedCount, 0, "no run means no mount is claimed");
});

test("a run that crashed before any capability proves nothing mounted", async () => {
  const d1 = sqlite();
  const runs = createQueryTickRuns({ query: d1.rowQuery });
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  await runs.begin({ runId: "tick_crash", startedAt });
  // What the tick writes immediately after begin(), then nothing: the process is gone.
  await runs.recordCapabilities({
    runId: "tick_crash",
    capabilities: {
      handoffReconciliation: { state: "not_attempted" },
      admissionSweep: { state: "not_attempted" },
      checkpointPersistence: { state: "not_attempted" }
    }
  });

  const latest = await durableRun(d1);
  assert.equal(latest.outcome, "running");
  assert.equal(latest.capabilities.handoffReconciliation.state, "not_attempted");

  const status = buildRecoveryStatus({ ok: true, run: latest }, { nowMs: Date.now() });
  assert.equal(status.mountedCount, 0, "the row owner is not mount evidence");
  assert.equal(status.capabilities.handoffReconciliation.code, "capability_not_attempted");
  assert.notEqual(status.state, "observed");

  // The reaper closes the run; the evidence it already wrote stays usable and stays negative.
  const reaped = await runs.reapStale({ maxAgeMs: 1, finishedAt: new Date(Date.now() + 1_000).toISOString() });
  assert.equal(reaped.reaped, 1);
  const interrupted = await durableRun(d1);
  assert.equal(interrupted.outcome, "interrupted");
  assert.equal(interrupted.capabilities.admissionSweep.state, "not_attempted");
  const afterReap = buildRecoveryStatus({ ok: true, run: interrupted }, { nowMs: Date.now() });
  assert.equal(afterReap.state, "degraded");
  assert.equal(afterReap.mountedCount, 0);
});

test("a handoff reconciliation failure is recorded as failed, not mounted", async () => {
  const d1 = sqlite();
  await d1.repository.initialize();
  await enableTestExecutionControls({ query: d1.rowQuery });

  const { exitCode, report } = await runTick({
    env: { ...CREDS },
    fetchImpl: faultOn(d1.fetchImpl, /FROM habitat_ax_task_deliveries WHERE state/, "delivery ledger unreadable"),
    adapters: ADAPTERS,
    log: quiet
  });

  assert.equal(exitCode, 0, JSON.stringify(report));
  assert.equal(report.capabilities.handoffReconciliation.state, "failed");
  assert.equal(report.capabilities.handoffReconciliation.code, "handoff_reconcile_failed");

  const latest = await durableRun(d1);
  assert.equal(latest.capabilities.handoffReconciliation.state, "failed");
  // The next capability was still reached, which is exactly what one row could not say before.
  assert.equal(latest.capabilities.admissionSweep.state, "mounted");

  const status = buildRecoveryStatus({ ok: true, run: latest }, { nowMs: Date.now() });
  assert.equal(status.state, "degraded");
  assert.equal(status.capabilities.handoffReconciliation.lastResult, "failed");
  assert.equal(status.capabilities.handoffReconciliation.mounted, false);
  assert.equal(status.lastResult, "failed");
});

test("a missing admission ledger is unavailable, not a successful sweep", async () => {
  const d1 = sqlite({ admissions: false });
  await d1.repository.initialize();
  await enableTestExecutionControls({ query: d1.rowQuery });

  const { report } = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, adapters: ADAPTERS, log: quiet });

  assert.equal(report.capabilities.admissionSweep.state, "unavailable");
  assert.equal(report.capabilities.admissionSweep.code, "admission_ledger_unavailable");

  const latest = await durableRun(d1);
  const status = buildRecoveryStatus({ ok: true, run: latest }, { nowMs: Date.now() });
  assert.equal(status.state, "degraded");
  assert.equal(status.capabilities.admissionSweep.state, "unavailable");
  assert.equal(status.capabilities.admissionSweep.available, false);
  assert.equal(status.capabilities.admissionSweep.mounted, false);
  // Zero swept admissions is not proof of success.
  assert.equal(latest.counters.admissionsSwept, 0);
});

test("an admission query error is recorded as failed", async () => {
  const d1 = sqlite();
  await d1.repository.initialize();
  await enableTestExecutionControls({ query: d1.rowQuery });

  const { report } = await runTick({
    env: { ...CREDS },
    fetchImpl: faultOn(d1.fetchImpl, /habitat_ax_wake_admissions/, "admission store down"),
    adapters: ADAPTERS,
    log: quiet
  });

  assert.equal(report.capabilities.admissionSweep.state, "failed");
  assert.equal(report.capabilities.admissionSweep.code, "admission_sweep_failed");
  const latest = await durableRun(d1);
  assert.equal(latest.capabilities.admissionSweep.state, "failed");
  const status = buildRecoveryStatus({ ok: true, run: latest }, { nowMs: Date.now() });
  assert.equal(status.capabilities.admissionSweep.mounted, false);
});

test("a missing checkpoint schema is unavailable and no write is claimed", async () => {
  const d1 = sqlite({ checkpoints: false });
  await d1.repository.initialize();
  await enableTestExecutionControls({ query: d1.rowQuery });

  const { report } = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, adapters: ADAPTERS, log: quiet });

  assert.equal(report.capabilities.checkpointPersistence.state, "unavailable");
  assert.equal(report.capabilities.checkpointPersistence.code, "checkpoint_schema_missing");

  const latest = await durableRun(d1);
  assert.equal(latest.capabilities.checkpointPersistence.state, "unavailable");
  const status = buildRecoveryStatus({ ok: true, run: latest }, { nowMs: Date.now() });
  assert.equal(status.state, "degraded");
  assert.equal(status.capabilities.checkpointPersistence.state, "unavailable");
  assert.equal(status.capabilities.checkpointPersistence.available, false);
  assert.equal(status.capabilities.checkpointPersistence.mounted, false);
});

test("a mounted checkpoint store with no work is unverified, not a persistence success", async () => {
  const d1 = sqlite();
  await d1.repository.initialize();
  await enableTestExecutionControls({ query: d1.rowQuery });

  const { exitCode, report } = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, adapters: ADAPTERS, log: quiet });

  assert.equal(exitCode, 0, JSON.stringify(report));
  assert.equal(report.capabilities.handoffReconciliation.state, "mounted");
  assert.equal(report.capabilities.admissionSweep.state, "mounted");
  assert.equal(report.capabilities.checkpointPersistence.state, "mounted");
  assert.equal(report.capabilities.checkpointPersistence.writes, "not_attempted");

  const latest = await durableRun(d1);
  assert.equal(latest.counters.checkpointsSaved, 0);
  assert.equal(latest.capabilities.checkpointPersistence.writes, "not_attempted");
  const status = buildRecoveryStatus({ ok: true, run: latest }, { nowMs: Date.now() });
  assert.equal(status.capabilities.checkpointPersistence.state, "mounted_unverified");
  // The call succeeded but found no handoff: that is an invocation, not completed recovery work.
  assert.equal(status.capabilities.handoffReconciliation.state, "invoked_no_work");
  assert.equal(status.capabilities.handoffReconciliation.work, 0);
  assert.equal(status.observedCount, 0);
});

test("a tick that fails after mounting recovery keeps that partial evidence", async () => {
  const d1 = sqlite();
  await d1.repository.initialize();
  await enableTestExecutionControls({ query: d1.rowQuery });
  await d1.repository.create(queuedTask("cmd_partial"));

  const { exitCode, report } = await runTick({
    env: { ...CREDS },
    fetchImpl: faultOn(d1.fetchImpl, /UPDATE habitat_command_tasks/i, "d1 unavailable during claim"),
    adapters: ADAPTERS,
    log: quiet
  });

  assert.equal(exitCode, 1, JSON.stringify(report));
  const latest = await durableRun(d1);
  assert.equal(latest.outcome, "failed");
  assert.equal(latest.capabilities.handoffReconciliation.state, "mounted");
  assert.equal(latest.capabilities.admissionSweep.state, "mounted");
  assert.equal(latest.capabilities.checkpointPersistence.state, "mounted");

  const status = buildRecoveryStatus({ ok: true, run: latest }, { nowMs: Date.now() });
  assert.equal(status.state, "degraded", "a failed run is never health, whatever it mounted");
  assert.equal(status.lastSuccessfulRunAt, null);
});

test("a successful tick reads back with the same evidence after a restart", async () => {
  const d1 = sqlite();
  await d1.repository.initialize();
  await enableTestExecutionControls({ query: d1.rowQuery });
  await d1.repository.create(queuedTask("cmd_full"));

  const { exitCode, report } = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, adapters: ADAPTERS, log: quiet });
  assert.equal(exitCode, 0, JSON.stringify(report));
  assert.equal(report.capabilities.checkpointPersistence.writes, "ok");

  // A new repository instance is a new process reading the durable record, not a local cache.
  const restarted = createQueryTickRuns({ query: d1.rowQuery });
  const latest = await restarted.latest();
  assert.equal(latest.outcome, "ok");
  assert.deepEqual(latest.capabilities, report.capabilities);
  assert.equal(latest.capabilities.checkpointPersistence.writes, "ok");

  const status = buildRecoveryStatus({ ok: true, run: latest }, { nowMs: Date.now() });
  assert.equal(status.state, "observed");
  assert.equal(status.mountedCount, 3);
  assert.equal(status.capabilities.checkpointPersistence.state, "observed");
  assert.equal(status.lastSuccessfulRunAt, latest.finishedAt);
});

test("a caller cannot upgrade a durable run that recorded no capability evidence", () => {
  const run = {
    runId: "tick_no_evidence",
    owner: "nexus-tick",
    outcome: "ok",
    startedAt: new Date(Date.now() - 2_000).toISOString(),
    finishedAt: new Date(Date.now()).toISOString(),
    checkpointStore: "d1"
  };
  const status = buildRecoveryStatus({
    ok: true,
    run,
    // A stale projector that still derives mounting from the owner field would send this.
    handoffReconciliation: { mounted: true, available: true },
    admissionSweep: { mounted: true, available: true },
    checkpointPersistence: { mounted: true, available: true }
  }, { nowMs: Date.now() });

  assert.equal(status.mountedCount, 0, "the durable record wins over the caller's claim");
  assert.equal(status.state, "degraded");
  assert.equal(status.capabilities.handoffReconciliation.code, "capability_evidence_missing");
});

test("a run row with no capability evidence is never promoted to mounted", async () => {
  const d1 = sqlite();
  const runs = createQueryTickRuns({ query: d1.rowQuery });
  await runs.begin({ runId: "tick_legacy", startedAt: new Date(Date.now() - 2_000).toISOString() });
  await runs.finish({ runId: "tick_legacy", outcome: "ok", checkpointStore: "d1" });

  const latest = await runs.latest();
  assert.equal(latest.capabilities, null, "an older run carries no capability facts");

  const status = buildRecoveryStatus({ ok: true, run: latest }, { nowMs: Date.now() });
  assert.equal(status.mountedCount, 0);
  assert.equal(status.state, "degraded");
  assert.equal(status.lastSuccessfulRunAt, null);
  assert.equal(status.capabilities.handoffReconciliation.code, "capability_evidence_missing");
  assert.equal(status.lastFailure.code, "capability_evidence_missing");
});

test("zero handoffs and zero admissions are recorded as no work, not as recovery work", async () => {
  const d1 = sqlite();
  await d1.repository.initialize();
  await enableTestExecutionControls({ query: d1.rowQuery });

  const { exitCode, report } = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, adapters: ADAPTERS, log: quiet });
  assert.equal(exitCode, 0, JSON.stringify(report));
  assert.equal(report.capabilities.handoffReconciliation.state, "mounted");
  assert.equal(report.capabilities.handoffReconciliation.work, 0);
  assert.equal(report.capabilities.admissionSweep.work, 0);

  const latest = await durableRun(d1);
  assert.equal(latest.capabilities.handoffReconciliation.work, 0);
  assert.equal(latest.capabilities.admissionSweep.work, 0);

  const status = buildRecoveryStatus({ ok: true, run: latest }, { nowMs: Date.now() });
  assert.equal(status.capabilities.handoffReconciliation.state, "invoked_no_work");
  assert.equal(status.capabilities.admissionSweep.state, "invoked_no_work");
  assert.equal(status.observedCount, 0, "zero work is not an observed recovery result");
  assert.equal(status.mountedCount, 3, "the mounts are still proven");
  assert.equal(status.workPerformed.handoffReconciliation, 0);
  assert.equal(status.workPerformed.admissionSweep, 0);
});

test("handoff and admission work that happened is recorded as work", async () => {
  const d1 = sqlite();
  await d1.repository.initialize();
  await enableTestExecutionControls({ query: d1.rowQuery });
  const old = new Date(Date.now() - 60 * 60_000).toISOString();
  const insertDelivery = d1.db.prepare(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, " +
    "kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)"
  );
  insertDelivery.run("dlv_handoff", "github", "gh_handoff", "github:owner", 11, "command",
    "command adapter=runtime.health -- check runtime", "dispatched", 1, "lane:command", "2000-01-01T00:00:00.000Z", old, old);
  insertDelivery.run("dlv_done", "github", "gh_done", "github:owner", 12, "task",
    "done already", "completed", 1, null, null, old, old);
  d1.db.prepare(
    "INSERT INTO habitat_ax_wake_admissions (admission_id, agent_id, admission_key, task_id, state, attempts, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, ?, 0, ?, ?)"
  ).run("adm_1", "ax", "key_1", "dlv_done", "admitted", old, old);

  const { exitCode, report } = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, adapters: ADAPTERS, log: quiet });
  assert.equal(exitCode, 0, JSON.stringify(report));
  assert.equal(report.handoffs.attempted, 1, "the stranded handoff was reached");
  assert.equal(report.capabilities.handoffReconciliation.work, 1);
  assert.equal(report.admissions.completed, 1);
  assert.equal(report.capabilities.admissionSweep.work, 1);

  const latest = await durableRun(d1);
  const status = buildRecoveryStatus({ ok: true, run: latest }, { nowMs: Date.now() });
  assert.equal(status.capabilities.handoffReconciliation.state, "observed");
  assert.equal(status.capabilities.admissionSweep.state, "observed");
  assert.equal(status.workPerformed.handoffReconciliation, 1);
  assert.equal(status.workPerformed.admissionSweep, 1);
});

test("an unapplied evidence migration leaves capability storage unavailable, never mounted", async () => {
  const d1 = sqlite({ evidence: false });
  await d1.repository.initialize();
  await enableTestExecutionControls({ query: d1.rowQuery });

  const { exitCode, report } = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, adapters: ADAPTERS, log: quiet });
  assert.equal(exitCode, 0, JSON.stringify(report));
  assert.equal(report.tickRun.evidenceRecorded, false, "the evidence write is reported, not faked");
  assert.equal(
    d1.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'habitat_ax_tick_run_capabilities'").all().length,
    0,
    "the tick creates no schema"
  );

  const statements = [];
  const runs = createQueryTickRuns({
    query: async (sql, params = []) => {
      statements.push(sql);
      if (/capabilit/i.test(sql)) throw new Error("no such table: habitat_ax_tick_run_capabilities");
      return d1.rowQuery(sql, params);
    }
  });
  const latest = await runs.latest();
  assert.equal(latest.capabilities, null);
  assert.equal(latest.capabilityEvidence, "unavailable");

  const status = buildRecoveryStatus({ ok: true, run: latest }, { nowMs: Date.now() });
  assert.equal(status.mountedCount, 0, "an unreadable store proves nothing mounted");
  assert.equal(status.state, "degraded");
  assert.equal(status.capabilities.handoffReconciliation.code, "capability_evidence_unavailable");
  assert.equal(status.lastFailure.code, "capability_evidence_unavailable");
  assert.equal(statements.some(sql => /CREATE\s+TABLE/i.test(sql)), false, "no DDL runs from the repository");
});

test("pruning a run removes its evidence and keeps the retained run's evidence", async () => {
  const d1 = sqlite();
  const runs = createQueryTickRuns({ query: d1.rowQuery });
  await runs.begin({ runId: "tick_old", startedAt: "2026-01-01T00:00:00.000Z" });
  await runs.finish({ runId: "tick_old", outcome: "ok" });
  await runs.recordCapabilities({ runId: "tick_old", capabilities: { admissionSweep: { state: "mounted", work: 5 } } });
  await runs.begin({ runId: "tick_new", startedAt: new Date().toISOString() });
  await runs.finish({ runId: "tick_new", outcome: "ok" });
  await runs.recordCapabilities({ runId: "tick_new", capabilities: { admissionSweep: { state: "mounted", work: 7 } } });

  const pruned = await runs.prune({ keepDays: 30, nowIso: new Date().toISOString() });
  assert.equal(pruned.pruned, 1);
  assert.equal(pruned.prunedEvidence, 1);
  const rows = d1.db.prepare("SELECT run_id FROM habitat_ax_tick_run_capabilities").all();
  assert.deepEqual(rows.map(row => row.run_id), ["tick_new"], "the retained run keeps its evidence");
});
