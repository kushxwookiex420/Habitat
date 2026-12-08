import test from "node:test";
import assert from "node:assert/strict";
import { runStagingMigration, FROM_MIGRATION, EXPECTED_TABLES, EXPECTED_INDEXES, TICK_AUTHORIZATION_TABLE } from "../scripts/staging-migrate.mjs";
import { migrationFiles } from "../scripts/d1-staging-verify.mjs";
import { P1_TABLES } from "../scripts/migration-rollback-check.mjs";

const ACCOUNT = "e43f2644d05e76ecbcf537d67480d607";
const STAGING = "baaa7965-c723-4d42-831c-a9530762f726";
const PRODUCTION = "3a906029-bc64-4e2a-b648-163e34a2d502";
const TOKEN = "staging-secret-token-never-print";
const BOOKMARK = "0000001a-00000000-0000-0000-0000-000000000000";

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

// The DDL 0033 actually deploys. The runner reads it back because a ledger table without the
// two-class CHECK is a silent downgrade of the whole authorization contract.
const AUTH_TABLE_SQL = "CREATE TABLE habitat_ax_tick_run_authorization (\n  run_id TEXT PRIMARY KEY,\n  execution_class TEXT NOT NULL CHECK (execution_class IN ('manual', 'recurring')),\n  trigger TEXT,\n  started_at TEXT NOT NULL,\n  created_at TEXT NOT NULL\n)";

function d1Sim({
  bookmarkStatus = 200,
  omit = [],
  authTableSql = AUTH_TABLE_SQL,
  tickRuns = 0,
  authorizedRuns = 0,
  orphanedAuthorizations = 0,
  ignoreCreate = [],
  tables = [...P1_TABLES, ...CHAIN_TABLES, ...EXPECTED_TABLES.filter((name) => name !== "habitat_ax_chatgpt_submissions")],
  indexes = [...CHAIN_INDEXES, ...EXPECTED_INDEXES.filter((name) => name !== "habitat_ax_chatgpt_submissions_mission")]
} = {}) {
  const objects = new Set([
    ...CHAIN_TABLES.filter((name) => !omit.includes(name)).map((name) => "table:" + name),
    ...CHAIN_INDEXES.filter((name) => !omit.includes(name)).map((name) => "index:" + name),
    ...tables.filter((name) => !omit.includes(name)).map((name) => "table:" + name),
    ...indexes.filter((name) => !omit.includes(name)).map((name) => "index:" + name),
    "table:habitat_ax_capabilities"
  ]);
  const calls = [];
  const respond = (rows) => ({ ok: true, status: 200, json: async () => ({ success: true, result: [{ results: rows }] }) });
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
    // Migration 0033's probes are read-only: deployed DDL, the class CHECK, run linkage, unclassified count.
    if (/^\s*SELECT\s+sql\s+FROM\s+sqlite_master/i.test(sql)) {
      const present = objects.has("table:" + TICK_AUTHORIZATION_TABLE);
      return respond(present && authTableSql !== null ? [{ sql: authTableSql }] : []);
    }
    if (/COUNT\(\*\) AS runs/i.test(sql)) return respond([{ runs: tickRuns }]);
    if (/COUNT\(\*\) AS authorized/i.test(sql)) return respond([{ authorized: authorizedRuns }]);
    if (/COUNT\(\*\) AS orphans/i.test(sql)) return respond([{ orphans: orphanedAuthorizations }]);
    for (const statement of sql.split(";")) {
      const table = statement.match(/CREATE TABLE IF NOT EXISTS\s+(\w+)/i);
      if (table && !ignoreCreate.includes(table[1])) objects.add("table:" + table[1]);
      const index = statement.match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS\s+(\w+)/i);
      if (index) objects.add("index:" + index[1]);
    }
    const rows = [...objects].map((entry) => {
      const [type, name] = entry.split(":");
      return { type, name };
    });
    return respond(rows);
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
  assert.ok(sim.calls.length >= 1);
  assert.equal(sim.calls.every((call) => call.method === "POST" && /^\s*SELECT\s/i.test(String(call.sql || ""))), true, "only read-only inspection runs");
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
  assert.equal(sim.calls.filter((call) => call.method === "GET").length, 1, "only the failed bookmark read is a GET");
  assert.equal(sim.calls.every((call) => call.method === "GET" || /^\s*SELECT\s/i.test(String(call.sql || ""))), true, "every POST is a read-only probe");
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
      STAGING_MIGRATE_EXPECT: "0020_ax_browser.sql,0021_ax_cockpit.sql,0022_ax_opportunities.sql,0023_ax_work_orders.sql,0024_chatgpt_submissions.sql,0025_ax_task_deliveries.sql,0026_ax_run_checkpoints.sql,0027_ax_wake_admissions.sql,0028_ax_tick_runs.sql,0029_ax_supervisor.sql,0030_ax_mission_graph.sql,0031_ax_provider_executions.sql,0032_ax_artifacts.sql,0033_ax_tick_run_authorization.sql"
    },
    fetchImpl: sim.fetchImpl,
    rootDir: process.cwd()
  });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.fromMigration, "0020");
  assert.deepEqual(report.applied, ["0020_ax_browser.sql", "0021_ax_cockpit.sql", "0022_ax_opportunities.sql", "0023_ax_work_orders.sql", "0024_chatgpt_submissions.sql", "0025_ax_task_deliveries.sql", "0026_ax_run_checkpoints.sql", "0027_ax_wake_admissions.sql", "0028_ax_tick_runs.sql", "0029_ax_supervisor.sql", "0030_ax_mission_graph.sql", "0031_ax_provider_executions.sql", "0032_ax_artifacts.sql", "0033_ax_tick_run_authorization.sql"]);
  const ddl = sim.calls.filter((call) => call.method === "POST" && /CREATE (TABLE|INDEX)/i.test(call.sql || ""));
  assert.equal(ddl.length, 14, "one statement batch per scoped migration file, nothing else");
  assert.deepEqual(report.missingTables, []);
  assert.deepEqual(report.missingIndexes, []);
});

test("an exact 0024-only scope never includes earlier migrations", async () => {
  const sim = d1Sim({ tables: [...P1_TABLES, ...CHAIN_TABLES, ...EXPECTED_TABLES], indexes: EXPECTED_INDEXES });
  const report = await runStagingMigration({
    env: {
      ...env(),
      STAGING_MIGRATE_FROM: "0024",
      STAGING_MIGRATE_EXPECT: "0024_chatgpt_submissions.sql,0025_ax_task_deliveries.sql,0026_ax_run_checkpoints.sql,0027_ax_wake_admissions.sql,0028_ax_tick_runs.sql,0029_ax_supervisor.sql,0030_ax_mission_graph.sql,0031_ax_provider_executions.sql,0032_ax_artifacts.sql,0033_ax_tick_run_authorization.sql"
    },
    fetchImpl: sim.fetchImpl,
    rootDir: process.cwd()
  });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.deepEqual(report.applied, ["0024_chatgpt_submissions.sql", "0025_ax_task_deliveries.sql", "0026_ax_run_checkpoints.sql", "0027_ax_wake_admissions.sql", "0028_ax_tick_runs.sql", "0029_ax_supervisor.sql", "0030_ax_mission_graph.sql", "0031_ax_provider_executions.sql", "0032_ax_artifacts.sql", "0033_ax_tick_run_authorization.sql"]);
  assert.deepEqual(report.missingTables, []);
  assert.deepEqual(report.missingIndexes, []);
});

test("a scope that does not match the authorised list refuses before the bookmark", async () => {
  const sim = d1Sim();
  const report = await runStagingMigration({
    env: { ...env(), STAGING_MIGRATE_FROM: "0020", STAGING_MIGRATE_EXPECT: "0020_ax_browser.sql" },
    fetchImpl: sim.fetchImpl,
    rootDir: process.cwd()
  });
  assert.equal(report.ok, false);
  assert.equal(report.code, "scope_violation");
  assert.match(report.error, /nothing was written/);
  assert.equal(sim.calls.length, 0, "no bookmark request and no SQL");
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
    env: { ...env(), STAGING_MIGRATE_FROM: "0024", STAGING_MIGRATE_EXPECT: "0024_chatgpt_submissions.sql,0025_ax_task_deliveries.sql,0026_ax_run_checkpoints.sql,0027_ax_wake_admissions.sql,0028_ax_tick_runs.sql,0029_ax_supervisor.sql,0030_ax_mission_graph.sql,0031_ax_provider_executions.sql,0032_ax_artifacts.sql,0033_ax_tick_run_authorization.sql" },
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
    env: { ...env(), STAGING_MIGRATE_FROM: "0024", STAGING_MIGRATE_EXPECT: "0024_chatgpt_submissions.sql,0025_ax_task_deliveries.sql,0026_ax_run_checkpoints.sql,0027_ax_wake_admissions.sql,0028_ax_tick_runs.sql,0029_ax_supervisor.sql,0030_ax_mission_graph.sql,0031_ax_provider_executions.sql,0032_ax_artifacts.sql,0033_ax_tick_run_authorization.sql" },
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

// ---------------------------------------------------------------- migration 0033 verification
// These four cases are the regression barrier for the gap Mission 074 found: the runner applied 0033
// but its postcondition never asserted the authorization ledger, so a run could report success over a
// database where a tick would later be refused (or, worse, where the class constraint was absent).

test("the runner cannot report success when migration 0033's ledger was not created", async () => {
  const sim = d1Sim({ omit: [TICK_AUTHORIZATION_TABLE], ignoreCreate: [TICK_AUTHORIZATION_TABLE] });
  const report = await runStagingMigration({ env: env(), fetchImpl: sim.fetchImpl, rootDir: process.cwd() });
  assert.ok(report.applied.includes("0033_ax_tick_run_authorization.sql"), "0033 was attempted");
  assert.equal(report.ok, false, "a database without the ledger is not accepted");
  assert.equal(report.code, "tick_authorization_schema_missing");
  assert.ok(report.missingTables.includes(TICK_AUTHORIZATION_TABLE));
  assert.equal(report.tickAuthorization.present, false);
});

test("the runner refuses a ledger whose execution-class CHECK was lost", async () => {
  const sim = d1Sim({
    authTableSql: "CREATE TABLE habitat_ax_tick_run_authorization (run_id TEXT PRIMARY KEY, execution_class TEXT NOT NULL, trigger TEXT)"
  });
  const report = await runStagingMigration({ env: env(), fetchImpl: sim.fetchImpl, rootDir: process.cwd() });
  assert.equal(report.ok, false);
  assert.equal(report.code, "tick_authorization_check_missing");
  assert.equal(report.tickAuthorization.present, true);
  assert.equal(report.tickAuthorization.checkOk, false);
});

test("the runner refuses authorization rows that do not belong to a tick run", async () => {
  const sim = d1Sim({ tickRuns: 3, authorizedRuns: 2, orphanedAuthorizations: 1 });
  const report = await runStagingMigration({ env: env(), fetchImpl: sim.fetchImpl, rootDir: process.cwd() });
  assert.equal(report.ok, false);
  assert.equal(report.code, "tick_authorization_orphaned");
  assert.equal(report.tickAuthorization.orphans, 1);
});

test("pre-0033 tick runs stay readable and are reported as unclassified", async () => {
  const sim = d1Sim({ tickRuns: 3, authorizedRuns: 1 });
  const report = await runStagingMigration({ env: env(), fetchImpl: sim.fetchImpl, rootDir: process.cwd() });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.deepEqual(report.tickAuthorization, {
    present: true,
    checkOk: true,
    runs: 3,
    authorized: 1,
    unclassified: 2,
    orphans: 0,
    error: null
  });
});

test("the runner cannot report success when migration 0032's artifact storage was not created", async () => {
  const artifactTables = [
    "habitat_ax_artifact_objects", "habitat_ax_artifact_chunks",
    "habitat_ax_artifact_manifests", "habitat_ax_artifact_verifications"
  ];
  const sim = d1Sim({ omit: artifactTables, ignoreCreate: artifactTables });
  const report = await runStagingMigration({ env: env(), fetchImpl: sim.fetchImpl, rootDir: process.cwd() });
  assert.ok(report.applied.includes("0032_ax_artifacts.sql"), "0032 was attempted");
  assert.equal(report.ok, false, "a database without durable artifact storage is not accepted");
  assert.equal(report.code, "readiness_schema_incomplete");
  for (const table of artifactTables) assert.ok(report.missingTables.includes(table), "missing " + table);
});

test("the 0033 verification is read-only and never reaches production", async () => {
  const sim = d1Sim({ tickRuns: 8, authorizedRuns: 8 });
  const report = await runStagingMigration({ env: env(), fetchImpl: sim.fetchImpl, rootDir: process.cwd() });
  assert.equal(report.ok, true, JSON.stringify(report));
  const probes = sim.calls.filter((call) => /^\s*SELECT\s/i.test(String(call.sql || "")));
  assert.ok(probes.length >= 5, "the 0033 probes ran");
  assert.equal(probes.some((call) => /(INSERT|UPDATE|DELETE|DROP|ALTER)\s/i.test(String(call.sql))), false, "no probe writes");
  assert.equal(sim.calls.some((call) => String(call.url || "").includes(PRODUCTION)), false, "production is never queried");
  assert.equal(report.tickAuthorization.runs, 8);
});
