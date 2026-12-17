import test from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runStagingMigration, FROM_MIGRATION, EXPECTED_TABLES, EXPECTED_INDEXES } from "../scripts/staging-migrate.mjs";
import { migrationFiles } from "../scripts/d1-staging-verify.mjs";
import { P1_TABLES } from "../scripts/migration-rollback-check.mjs";

const ACCOUNT = "e43f2644d05e76ecbcf537d67480d607";
const STAGING = "baaa7965-c723-4d42-831c-a9530762f726";
const PRODUCTION = "3a906029-bc64-4e2a-b648-163e34a2d502";
const TOKEN = "staging-secret-token-never-print";
const BOOKMARK = "0000001a-00000000-0000-0000-0000-000000000000";
const SCOPE_0034 = {
  STAGING_MIGRATE_FROM: "0034",
  // 0035 is part of the same pending tail. The runner has no hardcoded file list: the operator
  // names every file the approval covers, and the scope check compares that list with the directory.
  STAGING_MIGRATE_EXPECT: "0034_ax_acceptance_claims.sql,0035_ax_tick_run_capabilities.sql,0036_ax_lease_clock.sql,0037_ax_ack_reconciliations.sql,0038_ax_execution_bridge.sql,0039_ax_execution_bridge_hardening.sql,0040_ax_execution_bridge_escalation.sql,0041_ax_task_recoveries.sql,0042_ax_mission_transition_security.sql,0043_ax_approval_lifecycle_integrity.sql,0044_ax_approval_recovery_event_integrity.sql"
};
const SCOPE_0035 = {
  STAGING_MIGRATE_FROM: "0035",
  STAGING_MIGRATE_EXPECT: "0035_ax_tick_run_capabilities.sql,0036_ax_lease_clock.sql,0037_ax_ack_reconciliations.sql,0038_ax_execution_bridge.sql,0039_ax_execution_bridge_hardening.sql,0040_ax_execution_bridge_escalation.sql,0041_ax_task_recoveries.sql,0042_ax_mission_transition_security.sql,0043_ax_approval_lifecycle_integrity.sql,0044_ax_approval_recovery_event_integrity.sql"
};

/** Count writes and restore-point reads so a refusal can be shown to send neither. */
function auditWrites(sim) {
  const inner = sim.fetchImpl;
  const audit = { writes: 0, bookmarkGets: 0 };
  audit.fetchImpl = async (url, options = {}) => {
    if ((options.method || "GET") === "GET") {
      if (String(url).includes("time_travel/bookmark")) audit.bookmarkGets += 1;
      return inner(url, options);
    }
    const sql = String(JSON.parse(options.body).sql || "");
    if (!/^\s*SELECT\s/i.test(sql)) audit.writes += 1;
    return inner(url, options);
  };
  return audit;
}

const env = () => ({
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  HABITAT_D1_API_TOKEN: TOKEN,
  STAGING_D1_DATABASE_ID: STAGING,
  PRODUCTION_D1_DATABASE_ID: PRODUCTION
});

// Objects created by migrations 0022 and 0023, mirrored from those files so the simulator
// matches the applied staging schema that a scoped 0024 run depends on.
const CHAIN_TABLES = [
  "habitat_ax_opportunities", "habitat_ax_opportunity_events",
  "habitat_ax_work_orders", "habitat_ax_work_order_events",
  "habitat_ax_chatgpt_submissions", "habitat_ax_task_deliveries",
  "habitat_ax_run_checkpoints", "habitat_ax_wake_admissions"
];
const CHAIN_INDEXES = [
  "habitat_ax_opportunities_status", "habitat_ax_opportunities_kind",
  "habitat_ax_opportunity_events_opportunity",
  "habitat_ax_work_orders_status", "habitat_ax_work_orders_worker",
  "habitat_ax_work_order_events_order",
  "habitat_ax_chatgpt_submissions_mission", "habitat_ax_task_deliveries_due", "habitat_ax_task_deliveries_mission",
  "habitat_ax_run_checkpoints_thread", "habitat_ax_wake_admissions_agent",
  "habitat_ax_wake_admissions_task", "habitat_ax_wake_admissions_one_claim"
];

function d1Sim({
  bookmarkStatus = 200,
  omit = [],
  tables = [...P1_TABLES, ...CHAIN_TABLES, ...EXPECTED_TABLES.filter((name) => name !== "habitat_ax_chatgpt_submissions")],
  indexes = [...CHAIN_INDEXES, ...EXPECTED_INDEXES.filter((name) => name !== "habitat_ax_chatgpt_submissions_mission")]
} = {}) {
  const objects = new Set([
    ...CHAIN_TABLES.filter((name) => !omit.includes(name)).map((name) => "table:" + name),
    ...CHAIN_INDEXES.filter((name) => !omit.includes(name)).map((name) => "index:" + name),
    ...tables.filter((name) => !omit.includes(name)).map((name) => "table:" + name),
    ...indexes.filter((name) => !omit.includes(name)).map((name) => "index:" + name),
    ...["habitat_ax_approval_nonces"].filter((name) => !omit.includes(name)).map((name) => "table:" + name),
    "table:habitat_ax_capabilities"
  ]);
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    if ((options.method || "GET") === "GET") {
      calls.push({ url, method: "GET" });
      if (bookmarkStatus !== 200) {
        return { ok: false, status: bookmarkStatus, json: async () => ({ success: false, errors: [{ message: "bookmark denied" }] }) };
      }
      return { ok: true, status: 200, json: async () => ({ success: true, result: { bookmark: BOOKMARK } }) };
    }
    const sql = JSON.parse(options.body).sql;
    calls.push({ url, method: "POST", sql });
    for (const statement of sql.split(";")) {
      const table = statement.match(/CREATE TABLE IF NOT EXISTS\s+(\w+)/i);
      if (table) objects.add("table:" + table[1]);
      const index = statement.match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS\s+(\w+)/i);
      if (index) objects.add("index:" + index[1]);
    }
    const rows = [...objects].map((entry) => {
      const [type, name] = entry.split(":");
      return { type, name };
    });
    return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: rows }] }) };
  };
  return { fetchImpl, calls, objects };
}

test("migration refuses before any request when a production id is unavailable", async () => {
  const sim = d1Sim();
  const report = await runStagingMigration({ env: { ...env(), PRODUCTION_D1_DATABASE_ID: "" }, fetchImpl: sim.fetchImpl });
  assert.equal(report.code, "production_id_unavailable");
  assert.equal(sim.calls.length, 0);
});

test("migration refuses before any request when the target is production", async () => {
  const sim = d1Sim();
  const report = await runStagingMigration({ env: { ...env(), STAGING_D1_DATABASE_ID: PRODUCTION }, fetchImpl: sim.fetchImpl });
  assert.equal(report.code, "staging_is_production");
  assert.equal(sim.calls.length, 0);
});

test("migration refuses a production id even when UUID casing differs", async () => {
  const sim = d1Sim();
  const report = await runStagingMigration({
    env: { ...env(), STAGING_D1_DATABASE_ID: PRODUCTION.toUpperCase() },
    fetchImpl: sim.fetchImpl
  });
  assert.equal(report.code, "staging_is_production");
  assert.equal(sim.calls.length, 0);
});

test("missing 0024 prerequisites abort after read-only inspection and before bookmark or DDL", async () => {
  const sim = d1Sim({
    tables: [...P1_TABLES, ...CHAIN_TABLES, ...EXPECTED_TABLES.filter((name) => name !== "habitat_ax_chatgpt_submissions" && name !== "habitat_ax_missions")],
    indexes: EXPECTED_INDEXES.filter((name) => name !== "habitat_ax_chatgpt_submissions_mission" && name !== "habitat_ax_gateway_clients_token")
  });
  const before = [...sim.objects].sort();
  const report = await runStagingMigration({ env: env(), fetchImpl: sim.fetchImpl });
  assert.equal(report.ok, false);
  assert.equal(report.code, "preflight_schema_incomplete");
  assert.deepEqual(report.missing.tables, ["habitat_ax_missions"]);
  assert.deepEqual(report.missing.indexes, ["habitat_ax_gateway_clients_token"]);
  assert.equal(report.writesAttempted, false);
  assert.equal(sim.calls.length, 1, "only the read-only schema inspection runs");
  assert.match(sim.calls[0].sql, /^SELECT/);
  assert.deepEqual([...sim.objects].sort(), before, "the database object set remains unchanged");
  assert.equal(sim.calls.some((call) => call.method === "GET"), false, "no bookmark request follows a failed preflight");
  assert.equal(sim.calls.some((call) => /CREATE (TABLE|INDEX)/i.test(call.sql || "")), false, "no migration DDL is sent");
});

test("unavailable timestamp restore point means no migration and no write", async () => {
  const sim = d1Sim({ bookmarkStatus: 500 });
  const report = await runStagingMigration({ env: env(), fetchImpl: sim.fetchImpl });
  assert.equal(report.ok, false);
  assert.equal(report.code, "backup_unavailable");
  assert.equal(sim.calls.length, 2, "one read-only schema query and the failed bookmark read");
  assert.match(sim.calls[0].sql, /^SELECT/);
  assert.equal(sim.calls.some((call) => call.method === "POST" && /CREATE (TABLE|INDEX)/i.test(call.sql || "")), false);
});

test("a timestamp restore point is verified and all numbered migrations are applied", async () => {
  const sim = d1Sim();
  const report = await runStagingMigration({ env: env(), fetchImpl: sim.fetchImpl, rootDir: process.cwd() });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.match(report.recovery.timestamp, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(report.recovery.restore.includes(encodeURIComponent(report.recovery.timestamp)));
  const restorePointRead = sim.calls.find((call) => call.method === "GET");
  assert.ok(restorePointRead.url.includes("timestamp=" + encodeURIComponent(report.recovery.timestamp)));
  assert.equal(JSON.stringify(report).includes(BOOKMARK), false, "bookmark values are never persisted in workflow evidence");
  assert.deepEqual(report.applied, migrationFiles(process.cwd()).filter((name) => Number(name.slice(0, 4)) >= Number(FROM_MIGRATION)));
  assert.ok(report.applied.every((name) => Number(name.slice(0, 4)) >= 10));
  assert.deepEqual(report.missingTables, []);
  assert.deepEqual(report.missingIndexes, []);
  for (const table of EXPECTED_TABLES) assert.ok(sim.objects.has("table:" + table), "missing " + table);
  const serialised = JSON.stringify(report);
  assert.equal(serialised.includes(TOKEN), false);
  assert.equal(serialised.includes(ACCOUNT), false);
  assert.equal(sim.calls.some((call) => call.url.includes(PRODUCTION)), false);
});

test("an explicit scope applies only the authorised files", async () => {
  // A real staging database already carries 0010-0019, so the readiness list can still be enforced.
  const sim = d1Sim({ tables: [...P1_TABLES, ...CHAIN_TABLES, ...EXPECTED_TABLES], indexes: EXPECTED_INDEXES });
  const report = await runStagingMigration({
    env: {
      ...env(),
      STAGING_MIGRATE_FROM: "0020",
      STAGING_MIGRATE_EXPECT: "0020_ax_browser.sql,0021_ax_cockpit.sql,0022_ax_opportunities.sql,0023_ax_work_orders.sql,0024_chatgpt_submissions.sql,0025_ax_task_deliveries.sql,0026_ax_run_checkpoints.sql,0027_ax_wake_admissions.sql,0028_ax_tick_runs.sql,0029_ax_supervisor.sql,0030_ax_mission_graph.sql,0031_ax_provider_executions.sql,0032_ax_artifacts.sql,0033_ax_scheduler_fencing.sql,0034_ax_acceptance_claims.sql,0035_ax_tick_run_capabilities.sql,0036_ax_lease_clock.sql,0037_ax_ack_reconciliations.sql,0038_ax_execution_bridge.sql,0039_ax_execution_bridge_hardening.sql,0040_ax_execution_bridge_escalation.sql,0041_ax_task_recoveries.sql,0042_ax_mission_transition_security.sql,0043_ax_approval_lifecycle_integrity.sql,0044_ax_approval_recovery_event_integrity.sql"
    },
    fetchImpl: sim.fetchImpl,
    rootDir: process.cwd()
  });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.fromMigration, "0020");
  assert.deepEqual(report.applied, ["0020_ax_browser.sql", "0021_ax_cockpit.sql", "0022_ax_opportunities.sql", "0023_ax_work_orders.sql", "0024_chatgpt_submissions.sql", "0025_ax_task_deliveries.sql", "0026_ax_run_checkpoints.sql", "0027_ax_wake_admissions.sql", "0028_ax_tick_runs.sql", "0029_ax_supervisor.sql", "0030_ax_mission_graph.sql", "0031_ax_provider_executions.sql", "0032_ax_artifacts.sql", "0033_ax_scheduler_fencing.sql", "0034_ax_acceptance_claims.sql", "0035_ax_tick_run_capabilities.sql", "0036_ax_lease_clock.sql", "0037_ax_ack_reconciliations.sql", "0038_ax_execution_bridge.sql","0039_ax_execution_bridge_hardening.sql", "0040_ax_execution_bridge_escalation.sql", "0041_ax_task_recoveries.sql", "0042_ax_mission_transition_security.sql", "0043_ax_approval_lifecycle_integrity.sql", "0044_ax_approval_recovery_event_integrity.sql"]);
  const ddl = sim.calls.filter((call) => call.method === "POST" && /CREATE (TABLE|INDEX)/i.test(call.sql || ""));
  assert.equal(ddl.length, 24, "one statement batch per scoped migration file, nothing else");
  assert.deepEqual(report.missingTables, []);
  assert.deepEqual(report.missingIndexes, []);
});

test("an exact 0024-only scope never includes earlier migrations", async () => {
  const sim = d1Sim({ tables: [...P1_TABLES, ...CHAIN_TABLES, ...EXPECTED_TABLES], indexes: EXPECTED_INDEXES });
  const report = await runStagingMigration({
    env: {
      ...env(),
      STAGING_MIGRATE_FROM: "0024",
      STAGING_MIGRATE_EXPECT: "0024_chatgpt_submissions.sql,0025_ax_task_deliveries.sql,0026_ax_run_checkpoints.sql,0027_ax_wake_admissions.sql,0028_ax_tick_runs.sql,0029_ax_supervisor.sql,0030_ax_mission_graph.sql,0031_ax_provider_executions.sql,0032_ax_artifacts.sql,0033_ax_scheduler_fencing.sql,0034_ax_acceptance_claims.sql,0035_ax_tick_run_capabilities.sql,0036_ax_lease_clock.sql,0037_ax_ack_reconciliations.sql,0038_ax_execution_bridge.sql,0039_ax_execution_bridge_hardening.sql,0040_ax_execution_bridge_escalation.sql,0041_ax_task_recoveries.sql,0042_ax_mission_transition_security.sql,0043_ax_approval_lifecycle_integrity.sql,0044_ax_approval_recovery_event_integrity.sql"
    },
    fetchImpl: sim.fetchImpl,
    rootDir: process.cwd()
  });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.deepEqual(report.applied, ["0024_chatgpt_submissions.sql", "0025_ax_task_deliveries.sql", "0026_ax_run_checkpoints.sql", "0027_ax_wake_admissions.sql", "0028_ax_tick_runs.sql", "0029_ax_supervisor.sql", "0030_ax_mission_graph.sql", "0031_ax_provider_executions.sql", "0032_ax_artifacts.sql", "0033_ax_scheduler_fencing.sql", "0034_ax_acceptance_claims.sql", "0035_ax_tick_run_capabilities.sql", "0036_ax_lease_clock.sql", "0037_ax_ack_reconciliations.sql", "0038_ax_execution_bridge.sql","0039_ax_execution_bridge_hardening.sql", "0040_ax_execution_bridge_escalation.sql", "0041_ax_task_recoveries.sql", "0042_ax_mission_transition_security.sql", "0043_ax_approval_lifecycle_integrity.sql", "0044_ax_approval_recovery_event_integrity.sql"]);
  assert.deepEqual(report.missingTables, []);
  assert.deepEqual(report.missingIndexes, []);
});

test("a scope that does not match the authorised list refuses before the bookmark", async () => {
  const sim = d1Sim();
  const report = await runStagingMigration({
    env: { ...env(), STAGING_MIGRATE_FROM: "0033", STAGING_MIGRATE_EXPECT: "0034_ax_acceptance_claims.sql" },
    fetchImpl: sim.fetchImpl
  });
  assert.equal(report.ok, false);
  assert.equal(report.code, "scope_violation");
  assert.match(report.error, /nothing was written/);
  assert.equal(sim.calls.length, 0, "no bookmark request and no SQL");
});

test("a 0034 scope applies exactly the authorised migrations through 0041 and records redacted evidence", async () => {
  const sim = d1Sim();
  const report = await runStagingMigration({
    env: { ...env(), ...SCOPE_0034 },
    fetchImpl: sim.fetchImpl,
    rootDir: process.cwd()
  });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.deepEqual(report.applied, ["0034_ax_acceptance_claims.sql", "0035_ax_tick_run_capabilities.sql", "0036_ax_lease_clock.sql", "0037_ax_ack_reconciliations.sql", "0038_ax_execution_bridge.sql","0039_ax_execution_bridge_hardening.sql", "0040_ax_execution_bridge_escalation.sql", "0041_ax_task_recoveries.sql", "0042_ax_mission_transition_security.sql", "0043_ax_approval_lifecycle_integrity.sql", "0044_ax_approval_recovery_event_integrity.sql"]);
  assert.deepEqual(report.scope, {
    from: "0034",
    expected: ["0034_ax_acceptance_claims.sql", "0035_ax_tick_run_capabilities.sql", "0036_ax_lease_clock.sql", "0037_ax_ack_reconciliations.sql", "0038_ax_execution_bridge.sql","0039_ax_execution_bridge_hardening.sql", "0040_ax_execution_bridge_escalation.sql", "0041_ax_task_recoveries.sql", "0042_ax_mission_transition_security.sql", "0043_ax_approval_lifecycle_integrity.sql", "0044_ax_approval_recovery_event_integrity.sql"],
    selected: ["0034_ax_acceptance_claims.sql", "0035_ax_tick_run_capabilities.sql", "0036_ax_lease_clock.sql", "0037_ax_ack_reconciliations.sql", "0038_ax_execution_bridge.sql","0039_ax_execution_bridge_hardening.sql", "0040_ax_execution_bridge_escalation.sql", "0041_ax_task_recoveries.sql", "0042_ax_mission_transition_security.sql", "0043_ax_approval_lifecycle_integrity.sql", "0044_ax_approval_recovery_event_integrity.sql"]
  });
  assert.equal(report.target.environment, "staging");
  assert.match(report.target.databaseFingerprint, /^[a-f0-9]{16}$/);
  assert.equal(report.restorePoint.verified, true);
  assert.match(report.restorePoint.timestamp, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(report.result, { ok: true, code: null, applied: ["0034_ax_acceptance_claims.sql", "0035_ax_tick_run_capabilities.sql", "0036_ax_lease_clock.sql", "0037_ax_ack_reconciliations.sql", "0038_ax_execution_bridge.sql","0039_ax_execution_bridge_hardening.sql", "0040_ax_execution_bridge_escalation.sql", "0041_ax_task_recoveries.sql", "0042_ax_mission_transition_security.sql", "0043_ax_approval_lifecycle_integrity.sql", "0044_ax_approval_recovery_event_integrity.sql"] });
  const serialised = JSON.stringify(report);
  assert.equal(serialised.includes(STAGING), false, "the raw target database id is not in evidence");
  assert.equal(serialised.includes(ACCOUNT), false, "the account id is not in evidence");
  assert.equal(serialised.includes(TOKEN), false, "the token is not in evidence");
  const ddl = sim.calls.filter((call) => call.method === "POST" && /CREATE (TABLE|INDEX)/i.test(call.sql || ""));
  assert.equal(ddl.length, 10, "only the 0034 through 0044 statement batches are applied");
});

test("a 0034-only run refuses a broader start scope before any network request", async () => {
  const sim = d1Sim();
  const report = await runStagingMigration({
    env: { ...env(), STAGING_MIGRATE_FROM: "0033", STAGING_MIGRATE_EXPECT: "0034_ax_acceptance_claims.sql" },
    fetchImpl: sim.fetchImpl,
    rootDir: process.cwd()
  });
  assert.equal(report.ok, false);
  assert.equal(report.code, "scope_violation");
  assert.deepEqual(report.result, { ok: false, code: "scope_violation", applied: [] });
  assert.equal(sim.calls.length, 0, "nothing was sent to Cloudflare");
});

test("a 0034-only run refuses a wrong expected file before any network request", async () => {
  const sim = d1Sim();
  const report = await runStagingMigration({
    env: { ...env(), STAGING_MIGRATE_FROM: "0034", STAGING_MIGRATE_EXPECT: "0033_ax_scheduler_fencing.sql" },
    fetchImpl: sim.fetchImpl,
    rootDir: process.cwd()
  });
  assert.equal(report.ok, false);
  assert.equal(report.code, "scope_violation");
  assert.equal(sim.calls.length, 0);
});

test("a 0034-only run refuses a missing expected file before any network request", async () => {
  const sim = d1Sim();
  const report = await runStagingMigration({
    env: { ...env(), STAGING_MIGRATE_FROM: "0034", STAGING_MIGRATE_EXPECT: "0034_missing.sql" },
    fetchImpl: sim.fetchImpl,
    rootDir: process.cwd()
  });
  assert.equal(report.ok, false);
  assert.equal(report.code, "scope_violation");
  assert.equal(sim.calls.length, 0);
});

test("a 0034-only run refuses an unstated scope before any network request", async () => {
  const sim = d1Sim();
  const report = await runStagingMigration({
    env: { ...env(), STAGING_MIGRATE_FROM: "0034", STAGING_MIGRATE_EXPECT: "" },
    fetchImpl: sim.fetchImpl,
    rootDir: process.cwd()
  });
  assert.equal(report.ok, false);
  assert.equal(report.code, "scope_violation");
  assert.equal(sim.calls.length, 0);
});

test("a 0034-only run refuses multiple pending migrations before the bookmark", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "m034-multiple-"));
  try {
    await mkdir(path.join(dir, "migrations"));
    await copyFile(path.join(process.cwd(), "migrations", "0034_ax_acceptance_claims.sql"), path.join(dir, "migrations", "0034_ax_acceptance_claims.sql"));
    await writeFile(path.join(dir, "migrations", "0035_future.sql"), "CREATE TABLE IF NOT EXISTS future_only (id TEXT);\n", "utf8");
    const sim = d1Sim();
    const report = await runStagingMigration({ env: { ...env(), ...SCOPE_0034 }, fetchImpl: sim.fetchImpl, rootDir: dir });
    assert.equal(report.ok, false);
    assert.equal(report.code, "scope_violation");
    assert.deepEqual(report.scope.selected, ["0034_ax_acceptance_claims.sql", "0035_future.sql"]);
    assert.equal(sim.calls.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a 0034-only run refuses a missing migration file before any network request", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "m034-missing-"));
  try {
    await mkdir(path.join(dir, "migrations"));
    await writeFile(path.join(dir, "migrations", "0035_future.sql"), "CREATE TABLE IF NOT EXISTS future_only (id TEXT);\n", "utf8");
    const sim = d1Sim();
    const report = await runStagingMigration({ env: { ...env(), ...SCOPE_0034 }, fetchImpl: sim.fetchImpl, rootDir: dir });
    assert.equal(report.ok, false);
    assert.equal(report.code, "scope_violation");
    assert.deepEqual(report.scope.selected, ["0035_future.sql"]);
    assert.equal(sim.calls.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a 0034-only run still refuses the production target before any request", async () => {
  const sim = d1Sim();
  const report = await runStagingMigration({
    env: { ...env(), ...SCOPE_0034, STAGING_D1_DATABASE_ID: PRODUCTION },
    fetchImpl: sim.fetchImpl
  });
  assert.equal(report.ok, false);
  assert.equal(report.code, "staging_is_production");
  assert.equal(sim.calls.length, 0);
});

test("a 0034-only run refuses a missing restore point before any DDL", async () => {
  const sim = d1Sim({ bookmarkStatus: 500 });
  const report = await runStagingMigration({ env: { ...env(), ...SCOPE_0034 }, fetchImpl: sim.fetchImpl, rootDir: process.cwd() });
  assert.equal(report.ok, false);
  assert.equal(report.code, "backup_unavailable");
  assert.equal(report.restorePoint.verified, false);
  assert.equal(report.restorePoint.timestamp, null);
  assert.equal(sim.calls.some((call) => call.method === "POST" && /CREATE (TABLE|INDEX)/i.test(call.sql || "")), false);
});

test("a malformed scope prefix is refused", async () => {
  const sim = d1Sim();
  const report = await runStagingMigration({ env: { ...env(), STAGING_MIGRATE_FROM: "20" }, fetchImpl: sim.fetchImpl });
  assert.equal(report.ok, false);
  assert.equal(report.code, "invalid_migration_scope");
  assert.equal(sim.calls.length, 0);
});

test("an incomplete post-migration schema fails verification", async () => {
  const sim = d1Sim({ omit: ["habitat_ax_task_deliveries", "habitat_ax_task_deliveries_due", "habitat_ax_task_deliveries_mission"] });
  const original = sim.fetchImpl;
  let posts = 0;
  const fetchImpl = async (url, options = {}) => {
    if ((options.method || "GET") !== "GET") {
      const sql = JSON.parse(options.body).sql;
      if (/^SELECT\s/i.test(sql)) return original(url, options);
      posts += 1;
      // Apply nothing, but keep the response shape valid.
      return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: [] }] }) };
    }
    return original(url, options);
  };
  const report = await runStagingMigration({ env: env(), fetchImpl, rootDir: process.cwd() });
  assert.ok(posts > 0, "the scoped 0025 objects are allowed to be created by the run");
  assert.equal(report.ok, false);
  assert.equal(report.code, "readiness_schema_incomplete", "the post-migration readiness check catches the missing schema");
});

test("a 0035-only run refuses when the tick-run table it references is missing", async () => {
  const sim = d1Sim({ omit: ["habitat_ax_tick_runs"] });
  const audit = auditWrites(sim);
  const report = await runStagingMigration({
    env: { ...env(), ...SCOPE_0035 },
    fetchImpl: audit.fetchImpl,
    rootDir: process.cwd()
  });
  assert.equal(report.ok, false);
  assert.equal(report.code, "preflight_schema_incomplete");
  assert.ok((report.missing?.tables || []).includes("habitat_ax_tick_runs"), "the 0028 parent table is named");
  assert.equal(report.writesAttempted, false);
  assert.equal(audit.writes, 0, "no DDL or write was sent");
  assert.equal(audit.bookmarkGets, 0, "no restore point was requested");
});

test("an existing tick-run table lets a 0035 scope apply the authorised tail", async () => {
  const sim = d1Sim();
  const report = await runStagingMigration({
    env: { ...env(), ...SCOPE_0035 },
    fetchImpl: sim.fetchImpl,
    rootDir: process.cwd()
  });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.deepEqual(report.applied, ["0035_ax_tick_run_capabilities.sql", "0036_ax_lease_clock.sql", "0037_ax_ack_reconciliations.sql", "0038_ax_execution_bridge.sql","0039_ax_execution_bridge_hardening.sql", "0040_ax_execution_bridge_escalation.sql", "0041_ax_task_recoveries.sql", "0042_ax_mission_transition_security.sql", "0043_ax_approval_lifecycle_integrity.sql", "0044_ax_approval_recovery_event_integrity.sql"]);
  assert.equal(report.scope.from, "0035");
  assert.deepEqual(report.scope.selected, ["0035_ax_tick_run_capabilities.sql", "0036_ax_lease_clock.sql", "0037_ax_ack_reconciliations.sql", "0038_ax_execution_bridge.sql","0039_ax_execution_bridge_hardening.sql", "0040_ax_execution_bridge_escalation.sql", "0041_ax_task_recoveries.sql", "0042_ax_mission_transition_security.sql", "0043_ax_approval_lifecycle_integrity.sql", "0044_ax_approval_recovery_event_integrity.sql"]);
  assert.equal(report.restorePoint.verified, true);
  const ddl = sim.calls.filter((call) => call.method === "POST" && /CREATE (TABLE|INDEX)/i.test(call.sql || ""));
  assert.equal(ddl.length, 9, "only the 0035 through 0044 statement batches are applied");
  assert.equal(sim.calls.filter((call) => call.method === "GET").length, 1, "the restore point is read once, after preflight");
  assert.ok(sim.objects.has("table:habitat_ax_tick_run_capabilities"));
  assert.ok(sim.objects.has("index:habitat_ax_tick_run_capabilities_updated"));
});

test("the 0035 evidence table and index are not required before migration", async () => {
  const missingEvidence = ["habitat_ax_tick_run_capabilities", "habitat_ax_tick_run_capabilities_updated"];
  const sim = d1Sim({ omit: missingEvidence });
  const before = [...sim.objects];
  assert.equal(before.includes("table:habitat_ax_tick_run_capabilities"), false);
  assert.equal(before.includes("index:habitat_ax_tick_run_capabilities_updated"), false);
  const report = await runStagingMigration({
    env: { ...env(), ...SCOPE_0034 },
    fetchImpl: sim.fetchImpl,
    rootDir: process.cwd()
  });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.deepEqual(report.applied, ["0034_ax_acceptance_claims.sql", "0035_ax_tick_run_capabilities.sql", "0036_ax_lease_clock.sql", "0037_ax_ack_reconciliations.sql", "0038_ax_execution_bridge.sql","0039_ax_execution_bridge_hardening.sql", "0040_ax_execution_bridge_escalation.sql", "0041_ax_task_recoveries.sql", "0042_ax_mission_transition_security.sql", "0043_ax_approval_lifecycle_integrity.sql", "0044_ax_approval_recovery_event_integrity.sql"]);
  assert.deepEqual(report.missingTables, []);
  assert.deepEqual(report.missingIndexes, []);
  assert.ok(sim.objects.has("table:habitat_ax_tick_run_capabilities"), "0035 creates the evidence table");
  assert.ok(sim.objects.has("index:habitat_ax_tick_run_capabilities_updated"), "0035 creates the evidence index");
});

test("0034 and 0035 accept only the exact authorised scope", async () => {
  const refused = [
    { from: "0034", expect: "0034_ax_acceptance_claims.sql" },
    { from: "0034", expect: "0035_ax_tick_run_capabilities.sql,0034_ax_acceptance_claims.sql" },
    { from: "0034", expect: "" },
    { from: "0035", expect: "0034_ax_acceptance_claims.sql,0035_ax_tick_run_capabilities.sql" },
    { from: "0035", expect: "" },
    { from: "0036", expect: "" },
    { from: "0036", expect: "0036_ax_lease_clock.sql" },
    { from: "0037", expect: "" },
    { from: "0038", expect: "" },
    { from: "0038", expect: "0037_ax_ack_reconciliations.sql" },
    { from: "0038", expect: "0038_ax_execution_bridge.sql" },
    { from: "0039", expect: "" },
    { from: "0039", expect: "0038_ax_execution_bridge.sql" },
    { from: "0039", expect: "0039_ax_execution_bridge_hardening.sql" },
    { from: "0040", expect: "" },
    { from: "0040", expect: "0039_ax_execution_bridge_hardening.sql" },
    { from: "0041", expect: "" },
    { from: "0041", expect: "0040_ax_execution_bridge_escalation.sql" }
  ];
  for (const item of refused) {
    const sim = d1Sim();
    const report = await runStagingMigration({
      env: { ...env(), STAGING_MIGRATE_FROM: item.from, STAGING_MIGRATE_EXPECT: item.expect },
      fetchImpl: sim.fetchImpl,
      rootDir: process.cwd()
    });
    assert.equal(report.ok, false, item.from + " scope " + JSON.stringify(item.expect));
    assert.equal(report.code, "scope_violation", item.from + " scope " + JSON.stringify(item.expect));
    assert.match(report.error, /nothing was written/);
    assert.equal(sim.calls.length, 0, "no bookmark request and no SQL");
  }
});

test("a 0035 scope still refuses the production target before any request", async () => {
  const sim = d1Sim();
  const report = await runStagingMigration({
    env: { ...env(), ...SCOPE_0035, STAGING_D1_DATABASE_ID: PRODUCTION },
    fetchImpl: sim.fetchImpl,
    rootDir: process.cwd()
  });
  assert.equal(report.ok, false);
  assert.equal(report.code, "staging_is_production");
  assert.equal(sim.calls.length, 0);
});

test("a missing 0022/0023 prerequisite aborts before the bookmark and before any DDL", async () => {
  const sim = d1Sim({ omit: ["habitat_ax_work_orders"] });
  const inner = sim.fetchImpl;
  let writes = 0;
  let bookmarkGets = 0;
  const fetchImpl = async (url, options = {}) => {
    if ((options.method || "GET") === "GET") {
      if (String(url).includes("time_travel/bookmark")) bookmarkGets += 1;
      return inner(url, options);
    }
    const sql = String(JSON.parse(options.body).sql || "");
    if (!/^\s*SELECT\s/i.test(sql)) writes += 1;
    return inner(url, options);
  };
  const report = await runStagingMigration({
    env: { ...env(), STAGING_MIGRATE_FROM: "0024", STAGING_MIGRATE_EXPECT: "0024_chatgpt_submissions.sql,0025_ax_task_deliveries.sql,0026_ax_run_checkpoints.sql,0027_ax_wake_admissions.sql,0028_ax_tick_runs.sql,0029_ax_supervisor.sql,0030_ax_mission_graph.sql,0031_ax_provider_executions.sql,0032_ax_artifacts.sql,0033_ax_scheduler_fencing.sql,0034_ax_acceptance_claims.sql,0035_ax_tick_run_capabilities.sql,0036_ax_lease_clock.sql,0037_ax_ack_reconciliations.sql,0038_ax_execution_bridge.sql,0039_ax_execution_bridge_hardening.sql,0040_ax_execution_bridge_escalation.sql,0041_ax_task_recoveries.sql,0042_ax_mission_transition_security.sql,0043_ax_approval_lifecycle_integrity.sql,0044_ax_approval_recovery_event_integrity.sql" },
    fetchImpl,
    rootDir: process.cwd()
  });
  assert.equal(report.ok, false);
  assert.equal(report.code, "preflight_schema_incomplete");
  assert.ok((report.missing?.tables || []).includes("habitat_ax_work_orders"), "the missing chain object is named");
  assert.equal(writes, 0, "no DDL or write was sent");
  assert.equal(bookmarkGets, 0, "no restore point was requested");
});

async function runScopedWithOmit(omit) {
  const sim = d1Sim({ omit });
  const inner = sim.fetchImpl;
  let writes = 0;
  let bookmarkGets = 0;
  const fetchImpl = async (url, options = {}) => {
    if ((options.method || "GET") === "GET") {
      if (String(url).includes("time_travel/bookmark")) bookmarkGets += 1;
      return inner(url, options);
    }
    const sql = String(JSON.parse(options.body).sql || "");
    if (!/^\s*SELECT\s/i.test(sql)) writes += 1;
    return inner(url, options);
  };
  const report = await runStagingMigration({
    env: { ...env(), STAGING_MIGRATE_FROM: "0024", STAGING_MIGRATE_EXPECT: "0024_chatgpt_submissions.sql,0025_ax_task_deliveries.sql,0026_ax_run_checkpoints.sql,0027_ax_wake_admissions.sql,0028_ax_tick_runs.sql,0029_ax_supervisor.sql,0030_ax_mission_graph.sql,0031_ax_provider_executions.sql,0032_ax_artifacts.sql,0033_ax_scheduler_fencing.sql,0034_ax_acceptance_claims.sql,0035_ax_tick_run_capabilities.sql,0036_ax_lease_clock.sql,0037_ax_ack_reconciliations.sql,0038_ax_execution_bridge.sql,0039_ax_execution_bridge_hardening.sql,0040_ax_execution_bridge_escalation.sql,0041_ax_task_recoveries.sql,0042_ax_mission_transition_security.sql,0043_ax_approval_lifecycle_integrity.sql,0044_ax_approval_recovery_event_integrity.sql" },
    fetchImpl,
    rootDir: process.cwd()
  });
  return { report, writes, bookmarkGets };
}

test("a 0024-only scope is refused when a transitive 0023 opportunity table is missing", async () => {
  const { report, writes, bookmarkGets } = await runScopedWithOmit(["habitat_ax_opportunities"]);
  assert.equal(report.ok, false);
  assert.equal(report.code, "preflight_schema_incomplete");
  assert.ok((report.missing?.tables || []).includes("habitat_ax_opportunities"), "the transitive 0023 object is named");
  assert.equal(writes, 0, "no DDL or write was sent");
  assert.equal(bookmarkGets, 0, "no restore point was requested");
});

test("a 0024-only scope is refused when a transitive 0022 prerequisite object is missing", async () => {
  const { report, writes, bookmarkGets } = await runScopedWithOmit(["habitat_ax_control_flags"]);
  assert.equal(report.ok, false);
  assert.equal(report.code, "preflight_schema_incomplete");
  assert.ok((report.missing?.tables || []).includes("habitat_ax_control_flags"), "the 0022 object is named");
  assert.equal(writes, 0, "no DDL or write was sent");
  assert.equal(bookmarkGets, 0, "no restore point was requested");
});
