import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runRecovery, RECOVERY_MODE } from "../scripts/nexus-recovery.mjs";
import { createQuerySupervisorRepository } from "../ax-supervisor-repository.mjs";

const NOW = "2026-12-09T20:00:00.000Z";
const STAGING_DB = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
const PRODUCTION_DB = "11111111-2222-4333-8444-555555555555";
const ENV = {
  CLOUDFLARE_ACCOUNT_ID: "e43f2644d05e76ecbcf537d67480d607",
  HABITAT_D1_DATABASE_ID: STAGING_DB,
  HABITAT_D1_API_TOKEN: "test-token",
  HABITAT_EXPECTED_STAGING_D1_DATABASE_ID: STAGING_DB,
  HABITAT_PRODUCTION_D1_DATABASE_ID: PRODUCTION_DB
};
const MIGRATIONS = [
  "0011_ax_missions.sql",
  "0025_ax_task_deliveries.sql",
  "0027_ax_wake_admissions.sql",
  "0028_ax_tick_runs.sql",
  "0029_ax_supervisor.sql"
];

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*(select|with)/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
}

function openDb() {
  const db = new DatabaseSync(":memory:");
  for (const name of MIGRATIONS) {
    db.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  }
  return db;
}

function insertDelivery(db, overrides = {}) {
  const row = {
    delivery_id: "del_1",
    source: "github",
    github_delivery_id: "gh_1",
    actor_id: "owner",
    issue_number: 149,
    kind: "mission",
    directive: "read-only check",
    state: "queued",
    attempts: 0,
    lease_owner: null,
    lease_expires_at: null,
    created_at: "2026-12-09T18:00:00.000Z",
    updated_at: "2026-12-09T18:00:00.000Z",
    ...overrides
  };
  db.prepare(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(row.delivery_id, row.source, row.github_delivery_id, row.actor_id, row.issue_number, row.kind, row.directive, row.state, row.attempts, row.lease_owner, row.lease_expires_at, row.created_at, row.updated_at);
  return row;
}

function insertMission(db, id, status) {
  db.prepare(
    "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run(id, "habitat", status, 1, "{}", "2026-12-09T18:00:00.000Z", "2026-12-09T18:00:00.000Z");
}

function insertStaleTickRun(db) {
  db.prepare(
    "INSERT INTO habitat_ax_tick_runs (run_id, lane, owner, started_at, outcome, created_at) VALUES (?, ?, ?, ?, ?, ?)"
  ).run("tick_stale", "nexus_tick", "nexus-tick", "2026-12-09T19:00:00.000Z", "running", "2026-12-09T19:00:00.000Z");
}

function run(db, overrides = {}) {
  return runRecovery({
    env: ENV,
    query: queryFrom(db),
    now: () => new Date(NOW),
    log: { log() {}, warn() {}, error() {} },
    ...overrides
  });
}

test("recovery mounts without NEXUS_RUNTIME_ENABLED and reaps a stale tick run", async () => {
  const db = openDb();
  insertStaleTickRun(db);
  const report = await run(db);
  assert.equal(report.ok, true);
  assert.equal(report.mode, RECOVERY_MODE);
  assert.equal(report.executionEnabled, false);
  assert.equal(report.tickRuns.reaped, 1);
  const row = db.prepare("SELECT outcome FROM habitat_ax_tick_runs WHERE run_id = 'tick_stale'").get();
  assert.equal(row.outcome, "interrupted");
});

test("a malformed ledger read is reported, never treated as empty, and applies nothing", async () => {
  const db = openDb();
  insertStaleTickRun(db);
  insertDelivery(db);
  const base = queryFrom(db);
  const malformed = async (sql, params = []) => {
    if (/habitat_ax_tick_runs/i.test(sql) && /^\s*select/i.test(sql)) return { notRows: true };
    return base(sql, params);
  };

  const report = await runRecovery({
    env: ENV, query: malformed, now: () => new Date(NOW), log: { log() {}, warn() {}, error() {} }
  });

  assert.equal(report.tickRuns.available, false);
  assert.equal(report.tickRuns.reaped, 0);
  assert.equal(report.tickRuns.code, "tick_run_store_unavailable");
  assert.equal(report.repaired, 0, "nothing is applied from an unreadable ledger");
  assert.equal(report.tasksClaimed, 0);
  assert.equal(db.prepare("SELECT outcome FROM habitat_ax_tick_runs WHERE run_id = 'tick_stale'").get().outcome, "running");
  assert.equal(db.prepare("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = 'del_1'").get().state, "queued");
});

async function ledgerFailurePass(db, mode) {
  insertStaleTickRun(db);
  insertDelivery(db);
  const base = queryFrom(db);
  const writes = { supervisor: 0 };
  const query = async (sql, params = []) => {
    if (/INSERT[\s\S]*habitat_ax_supervisor_(cycles|decisions)/i.test(sql)) writes.supervisor += 1;
    if (/habitat_ax_tick_runs/i.test(sql)) {
      if (mode === "missing") throw new Error("no such table: habitat_ax_tick_runs");
      if (mode === "malformed") return { notRows: true };
      if (mode === "query-failure") throw new Error("d1 unavailable");
      if (mode === "reap-failure" && /^\s*update/i.test(sql)) throw new Error("reap unavailable");
    }
    return base(sql, params);
  };
  const report = await runRecovery({
    env: ENV, query, now: () => new Date(NOW), log: { log() {}, warn() {}, error() {} }
  });
  return { report, writes };
}

for (const [mode, reason] of [
  ["malformed", "tick_run_store_unavailable"],
  ["missing", "tick_run_schema_missing"],
  ["query-failure", "tick_run_store_unavailable"],
  ["reap-failure", "tick_run_reap_failed"]
]) {
  test("an unreadable required tick ledger fails the pass before the supervisor: " + mode, async () => {
    const db = openDb();
    const { report, writes } = await ledgerFailurePass(db, mode);

    assert.equal(report.ok, false, JSON.stringify(report));
    assert.equal(report.exitCode, 1);
    assert.equal(report.tickRuns.available, false);
    assert.equal(report.tickRuns.code, reason);
    assert.equal(report.cycleId ?? null, null, "no cycle was started");
    assert.equal(writes.supervisor, 0, "no cycle or decision row was written");
    assert.deepEqual(report.decisions, []);
    assert.equal(report.tasksClaimed, 0);
    assert.equal(report.providerInvocations, 0);
    assert.equal(db.prepare("SELECT outcome FROM habitat_ax_tick_runs WHERE run_id = 'tick_stale'").get().outcome, "running");
    assert.equal(db.prepare("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = 'del_1'").get().state, "queued");
  });
}

test("no task is claimed or started", async () => {
  const db = openDb();
  insertDelivery(db, { state: "queued" });
  const report = await run(db);
  assert.equal(report.tasksClaimed, 0);
  assert.equal(report.tasksStarted, 0);
  const row = db.prepare("SELECT state, attempts FROM habitat_ax_task_deliveries WHERE delivery_id = 'del_1'").get();
  assert.equal(row.state, "queued");
  assert.equal(row.attempts, 0);
});

test("no provider adapter is invoked", async () => {
  const db = openDb();
  insertDelivery(db, { state: "running", lease_owner: "worker-a", lease_expires_at: "2026-12-09T19:00:00.000Z" });
  const report = await run(db);
  assert.equal(report.providerInvocations, 0);
  assert.equal(report.executionEnabled, false);
});

test("an expired lease respects fencing and ownership", async () => {
  const db = openDb();
  insertDelivery(db, { state: "running", attempts: 1, lease_owner: "worker-a", lease_expires_at: "2026-12-09T19:00:00.000Z" });
  const report = await run(db);
  const row = db.prepare("SELECT state, lease_owner, attempts FROM habitat_ax_task_deliveries WHERE delivery_id = 'del_1'").get();
  assert.equal(row.state, "running");
  assert.equal(row.lease_owner, "worker-a");
  assert.equal(row.attempts, 1);
  assert.equal(report.decisions[0].decision, "recovery_required");
});

test("uncertain execution is never replayed", async () => {
  const db = openDb();
  insertDelivery(db, { state: "running", attempts: 2, lease_owner: "worker-a", lease_expires_at: "2026-12-09T19:00:00.000Z" });
  const report = await run(db);
  const row = db.prepare("SELECT state, attempts FROM habitat_ax_task_deliveries WHERE delivery_id = 'del_1'").get();
  assert.equal(row.state, "running");
  assert.equal(row.attempts, 2);
  assert.equal(report.repaired, 0);
  assert.match(report.decisions[0].reason, /no_checkpoint/);
});

test("a missing checkpoint stays visible and fails closed", async () => {
  const db = openDb();
  insertDelivery(db, { state: "running", lease_owner: "worker-a", lease_expires_at: "2026-12-09T19:00:00.000Z" });
  await run(db);
  const event = db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_operational_events WHERE kind = 'checkpoint.missing'").get();
  assert.equal(Number(event.n), 1);
  const decision = db.prepare("SELECT decision, checkpoint_id, requires_owner FROM habitat_ax_recovery_decisions WHERE task_id = 'del_1'").get();
  assert.equal(decision.decision, "recovery_required");
  assert.equal(decision.checkpoint_id, null);
  assert.equal(Number(decision.requires_owner), 0);
});

test("repeated recovery runs are idempotent for task state", async () => {
  const db = openDb();
  insertDelivery(db, { state: "running", attempts: 1, lease_owner: "worker-a", lease_expires_at: "2026-12-09T19:00:00.000Z" });
  const first = await run(db);
  const before = db.prepare("SELECT state, attempts, lease_owner FROM habitat_ax_task_deliveries WHERE delivery_id = 'del_1'").get();
  const second = await run(db);
  const after = db.prepare("SELECT state, attempts, lease_owner FROM habitat_ax_task_deliveries WHERE delivery_id = 'del_1'").get();
  assert.deepEqual(after, before);
  assert.equal(first.repaired, 0);
  assert.equal(second.repaired, 0);
  assert.equal(second.decisions[0].decision, first.decisions[0].decision);
});

test("an approval-required mission stays blocked and is reported", async () => {
  const db = openDb();
  insertMission(db, "msn_approval", "approval_required");
  const report = await run(db);
  assert.equal(report.ownerRequiredMissions.length, 1);
  assert.equal(report.ownerRequiredMissions[0].id, "msn_approval");
  const row = db.prepare("SELECT status FROM habitat_ax_missions WHERE id = 'msn_approval'").get();
  assert.equal(row.status, "approval_required");
});

test("a restart keeps the recovery evidence", async () => {
  const db = openDb();
  insertDelivery(db, { state: "running", lease_owner: "worker-a", lease_expires_at: "2026-12-09T19:00:00.000Z" });
  await run(db);
  const repository = createQuerySupervisorRepository({ query: queryFrom(db) });
  const decisions = await repository.listDecisions({ limit: 50 });
  assert.ok(decisions.length >= 1);
  await run(db);
  const again = await repository.listDecisions({ limit: 50 });
  assert.ok(again.length >= decisions.length);
});

test("a failed recovery pass is reported as failure, not success", async () => {
  const db = openDb();
  const base = queryFrom(db);
  const failing = async (sql, params = []) => {
    if (/INSERT( OR IGNORE)? INTO habitat_ax_supervisor_cycles/i.test(sql)) throw new Error("cycle ledger unavailable");
    return base(sql, params);
  };
  const report = await runRecovery({
    env: ENV,
    query: failing,
    now: () => new Date(NOW),
    log: { log() {}, warn() {}, error() {} }
  });
  assert.equal(report.ok, false);
  assert.equal(report.code, "recovery_cycle_failed");
  assert.equal(report.exitCode, 1);
});

test("refuses a missing expected staging identity", async () => {
  const db = openDb();
  const env = { ...ENV };
  delete env.HABITAT_EXPECTED_STAGING_D1_DATABASE_ID;
  const report = await runRecovery({ env, query: queryFrom(db), now: () => new Date(NOW), log: { log() {}, warn() {}, error() {} } });
  assert.equal(report.ok, false);
  assert.equal(report.code, "recovery_configuration_incomplete");
  assert.ok(report.missing.includes("HABITAT_EXPECTED_STAGING_D1_DATABASE_ID"));
  assert.equal(report.exitCode, 3);
});

test("refuses a missing production identity", async () => {
  const db = openDb();
  const env = { ...ENV };
  delete env.HABITAT_PRODUCTION_D1_DATABASE_ID;
  const report = await runRecovery({ env, query: queryFrom(db), now: () => new Date(NOW), log: { log() {}, warn() {}, error() {} } });
  assert.equal(report.ok, false);
  assert.ok(report.missing.includes("HABITAT_PRODUCTION_D1_DATABASE_ID"));
  assert.equal(report.exitCode, 3);
});

test("refuses a malformed database identity", async () => {
  const db = openDb();
  const report = await runRecovery({
    env: { ...ENV, HABITAT_D1_DATABASE_ID: "not-a-uuid" },
    query: queryFrom(db),
    now: () => new Date(NOW),
    log: { log() {}, warn() {}, error() {} }
  });
  assert.equal(report.ok, false);
  assert.equal(report.code, "recovery_database_id_malformed");
  assert.equal(report.exitCode, 3);
});

test("refuses a staging identity that equals production", async () => {
  const db = openDb();
  const report = await runRecovery({
    env: { ...ENV, HABITAT_EXPECTED_STAGING_D1_DATABASE_ID: PRODUCTION_DB },
    query: queryFrom(db),
    now: () => new Date(NOW),
    log: { log() {}, warn() {}, error() {} }
  });
  assert.equal(report.ok, false);
  assert.equal(report.code, "recovery_staging_equals_production");
  assert.equal(report.exitCode, 3);
});

test("refuses a target that is not the declared staging database", async () => {
  const db = openDb();
  const report = await runRecovery({
    env: { ...ENV, HABITAT_D1_DATABASE_ID: "22222222-3333-4444-8555-666666666666" },
    query: queryFrom(db),
    now: () => new Date(NOW),
    log: { log() {}, warn() {}, error() {} }
  });
  assert.equal(report.ok, false);
  assert.equal(report.code, "recovery_staging_database_mismatch");
  assert.equal(report.exitCode, 3);
});

test("a missing task table fails the pass and writes no cycle", async () => {
  const db = openDb();
  db.exec("DROP TABLE habitat_ax_task_deliveries");
  const before = Number(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_supervisor_cycles").get().n);
  const report = await run(db);
  const after = Number(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_supervisor_cycles").get().n);
  assert.equal(report.ok, false);
  assert.equal(report.code, "recovery_task_read_failed");
  assert.equal(report.reads.tasks.code, "schema_missing");
  assert.equal(report.exitCode, 1);
  assert.equal(after, before);
});

test("a missing mission table fails the pass", async () => {
  const db = openDb();
  db.exec("DROP TABLE habitat_ax_missions");
  const report = await run(db);
  assert.equal(report.ok, false);
  assert.equal(report.code, "recovery_mission_read_failed");
  assert.equal(report.reads.missions.code, "schema_missing");
  assert.equal(report.exitCode, 1);
});

test("an unreachable D1 fails the pass instead of reporting an empty ledger", async () => {
  const db = openDb();
  const base = queryFrom(db);
  const offline = async (sql, params = []) => {
    if (/FROM habitat_ax_task_deliveries/i.test(sql)) throw new Error("fetch failed");
    return base(sql, params);
  };
  const report = await runRecovery({ env: ENV, query: offline, now: () => new Date(NOW), log: { log() {}, warn() {}, error() {} } });
  assert.equal(report.ok, false);
  assert.equal(report.code, "recovery_task_read_failed");
  assert.equal(report.reads.tasks.code, "store_unavailable");
  assert.equal(report.exitCode, 1);
});

test("empty tables are reported as empty, not as failure", async () => {
  const db = openDb();
  const report = await run(db);
  assert.equal(report.ok, true);
  assert.equal(report.tasksScanned, 0);
  assert.equal(report.decisions.length, 0);
  assert.equal(report.reads.tasks.ok, true);
  assert.equal(report.reads.missions.ok, true);
  assert.equal(report.exitCode, 0);
});

test("the report contains no token or full database identifier", async () => {
  const db = openDb();
  const base = queryFrom(db);
  const leaking = async (sql, params = []) => {
    if (/FROM habitat_ax_task_deliveries/i.test(sql)) {
      throw new Error("Bearer abcdefgh12345678 https://api.cloudflare.com/client/v4/accounts/x/d1/database/" + STAGING_DB);
    }
    return base(sql, params);
  };
  const report = await runRecovery({ env: ENV, query: leaking, now: () => new Date(NOW), log: { log() {}, warn() {}, error() {} } });
  const text = JSON.stringify(report);
  assert.equal(report.ok, false);
  assert.equal(text.includes("test-token"), false);
  assert.equal(text.includes(STAGING_DB), false);
  assert.equal(text.includes(PRODUCTION_DB), false);
  assert.equal(text.includes("abcdefgh12345678"), false);
  assert.equal(text.includes("api.cloudflare.com"), false);
});
