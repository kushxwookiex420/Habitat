import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { runStagingMigration, FROM_MIGRATION, EXPECTED_TABLES, EXPECTED_INDEXES } from "../scripts/staging-migrate.mjs";
import { P1_TABLES } from "../scripts/migration-rollback-check.mjs";
import { PRODUCTION_D1_DATABASE_ID } from "../staging-guard.mjs";

const ACCOUNT = "e43f2644d05e76ecbcf537d67480d607";
const STAGING = "baaa7965-c723-4d42-831c-a9530762f726";
const PRODUCTION = PRODUCTION_D1_DATABASE_ID;
const TOKEN = "admission-runner-secret-never-print";
const GUIDE = "0000001a-00000000-0000-0000-0000-000000000000";
const NEW_TABLES = ["habitat_ax_run_checkpoints", "habitat_ax_wake_admissions"];
const NEW_INDEXES = [
  "habitat_ax_run_checkpoints_thread",
  "habitat_ax_wake_admissions_agent",
  "habitat_ax_wake_admissions_task",
  "habitat_ax_wake_admissions_one_claim"
];
const env = (over = {}) => ({
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  HABITAT_D1_API_TOKEN: TOKEN,
  STAGING_D1_DATABASE_ID: STAGING,
  PRODUCTION_D1_DATABASE_ID: PRODUCTION,
  ...over
});

/** Minimal D1 double: creates objects the SQL names, applies at most `applyBatch` batches. */
function sim({ tables, indexes, applyBatches = Infinity } = {}) {
  const objects = new Set([
    ...(tables || [...P1_TABLES, ...EXPECTED_TABLES]).map((name) => "table:" + name),
    ...(indexes || [...EXPECTED_INDEXES]).map((name) => "index:" + name),
    "table:habitat_ax_approval_nonces",
    "table:habitat_ax_capabilities"
  ]);
  const calls = [];
  let batches = 0;
  const fetchImpl = async (url, options = {}) => {
    if ((options.method || "GET") === "GET") {
      calls.push({ url, method: "GET" });
      return { ok: true, status: 200, json: async () => ({ success: true, result: { bookmark: GUIDE } }) };
    }
    const sql = JSON.parse(options.body).sql;
    calls.push({ url, method: "POST", sql });
    if (/^SELECT\s/i.test(sql)) {
      const rows = [...objects].map((entry) => { const [type, name] = entry.split(":"); return { type, name }; });
      return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: rows }] }) };
    }
    if (batches >= (target.unpaused ? Infinity : applyBatches)) {
      return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: [] }] }) };
    }
    batches += 1;
    for (const statement of sql.split(";")) {
      const table = statement.match(/CREATE TABLE IF NOT EXISTS\s+(\w+)/i);
      if (table) objects.add("table:" + table[1]);
      const index = statement.match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS\s+(\w+)/i);
      if (index) objects.add("index:" + index[1]);
    }
    return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: [] }] }) };
  };
  const target = { fetchImpl, calls, objects, unpause() { this.unpaused = true; } };
  return target;
}

test("A: a production database id is refused with no schema or history change", async () => {
  const target = sim();
  const before = [...target.objects].sort();
  const report = await runStagingMigration({ env: env({ STAGING_D1_DATABASE_ID: PRODUCTION }), fetchImpl: target.fetchImpl });
  assert.equal(report.ok, false);
  assert.equal(report.code, "staging_is_production");
  assert.equal(target.calls.length, 0, "no request reaches Cloudflare");
  assert.deepEqual([...target.objects].sort(), before, "the simulated schema is untouched");
});

test("B: missing credentials fail before any database mutation and never echo a secret", async () => {
  const target = sim();
  const report = await runStagingMigration({
    env: env({ HABITAT_D1_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "" }),
    fetchImpl: target.fetchImpl
  });
  assert.equal(report.ok, false);
  assert.match(String(report.code), /credential|token|account|unavailable|missing_configuration/i);
  assert.equal(target.calls.length, 0, "nothing is sent to the database");
  const serialised = JSON.stringify(report);
  assert.equal(serialised.includes(TOKEN), false, "the token never appears in the report");
  assert.equal(serialised.includes(ACCOUNT), false, "the account id never appears in the report");
});

test("C: a partially applied run is reported as incomplete, and only a rerun completes it", async () => {
  const target = sim({
    applyBatches: 0,
    tables: [...P1_TABLES, ...EXPECTED_TABLES.filter((name) => !NEW_TABLES.includes(name))],
    indexes: EXPECTED_INDEXES.filter((name) => !NEW_INDEXES.includes(name))
  });
  const first = await runStagingMigration({ env: env(), fetchImpl: target.fetchImpl, rootDir: process.cwd() });
  assert.equal(first.ok, false, "a half-applied schema is never reported as success");
  assert.equal(first.code, "readiness_schema_incomplete");
  assert.ok(first.missingTables.includes("habitat_ax_run_checkpoints"));
  assert.ok(first.missingTables.includes("habitat_ax_wake_admissions"));

  target.unpause();
  const second = await runStagingMigration({ env: env(), fetchImpl: target.fetchImpl, rootDir: process.cwd() });
  assert.equal(second.ok, true, JSON.stringify(second.missingTables || {}));
  for (const table of NEW_TABLES) assert.ok(target.objects.has("table:" + table), "missing " + table);
  for (const index of NEW_INDEXES) assert.ok(target.objects.has("index:" + index), "missing " + index);
});

test("D: running the authorized sequence twice is idempotent", async () => {
  const target = sim();
  const first = await runStagingMigration({ env: env(), fetchImpl: target.fetchImpl, rootDir: process.cwd() });
  assert.equal(first.ok, true, JSON.stringify(first.missing || {}));
  const afterFirst = [...target.objects].sort();
  const second = await runStagingMigration({ env: env(), fetchImpl: target.fetchImpl, rootDir: process.cwd() });
  assert.equal(second.ok, true, JSON.stringify(second.missing || {}));
  assert.deepEqual([...target.objects].sort(), afterFirst, "no duplicate or corrupt objects are created");
  assert.deepEqual(second.applied, first.applied, "the same authorized scope is applied");
  for (const table of EXPECTED_TABLES) assert.ok(target.objects.has("table:" + table));
});

test("the staging migration workflow is fixed to the exact 0034 through 0041 scope", () => {
  const workflow = readFileSync(new URL("../.github/workflows/staging-migrate.yml", import.meta.url), "utf8");
  const EXACT = "0034_ax_acceptance_claims.sql,0035_ax_tick_run_capabilities.sql,0036_ax_lease_clock.sql,0037_ax_ack_reconciliations.sql,0038_ax_execution_bridge.sql,0039_ax_execution_bridge_hardening.sql,0040_ax_execution_bridge_escalation.sql,0041_ax_task_recoveries.sql";
  assert.match(workflow, /name: Staging migration 0034 through 0041 \(owner dispatch\)/);
  assert.match(workflow, /SCOPE_FROM: "0034"/);
  assert.match(workflow, /SCOPE_EXPECT: "0034_ax_acceptance_claims.sql,0035_ax_tick_run_capabilities.sql,0036_ax_lease_clock.sql,0037_ax_ack_reconciliations.sql,0038_ax_execution_bridge.sql,0039_ax_execution_bridge_hardening.sql,0040_ax_execution_bridge_escalation.sql,0041_ax_task_recoveries.sql"/);
  assert.match(workflow, /STAGING_MIGRATE_FROM: "0034"/);
  assert.match(workflow, /STAGING_MIGRATE_EXPECT: "0034_ax_acceptance_claims.sql,0035_ax_tick_run_capabilities.sql,0036_ax_lease_clock.sql,0037_ax_ack_reconciliations.sql,0038_ax_execution_bridge.sql,0039_ax_execution_bridge_hardening.sql,0040_ax_execution_bridge_escalation.sql,0041_ax_task_recoveries.sql"/);
  // Exactly one scope assignment each, both the exact ordered list. A broader, narrower,
  // reordered or separate partial dispatch path would show up as a second or different value.
  assert.equal((workflow.match(/SCOPE_EXPECT:/g) || []).length, 1, "one scope assignment");
  assert.equal((workflow.match(/STAGING_MIGRATE_EXPECT:/g) || []).length, 1, "one script scope assignment");
  assert.equal((workflow.match(/SCOPE_FROM:/g) || []).length, 1, "one start scope assignment");
  assert.equal((workflow.match(/STAGING_MIGRATE_FROM:/g) || []).length, 1, "one script start scope assignment");
  assert.equal(workflow.includes(EXACT), true);
  assert.equal(workflow.includes("0035-only"), false, "no separate 0035-only dispatch path");
  assert.equal(/STAGING_MIGRATE_FROM: "0035"/.test(workflow), false);
  assert.equal(/SCOPE_FROM: "0035"/.test(workflow), false);
  assert.equal(/STAGING_MIGRATE_FROM: "0034"[\s\S]*STAGING_MIGRATE_EXPECT: "0034_ax_acceptance_claims.sql"/.test(workflow), false, "0034 alone is not an accepted scope");
  assert.equal(workflow.includes("0038_ax_execution_bridge.sql"), true, "the fixed scope reaches the 0038 bridge");
  assert.equal(workflow.includes("0039_ax_execution_bridge_hardening.sql"), true, "the fixed scope includes the 0039 hardening migration");
  assert.equal(workflow.includes("0040_ax_execution_bridge_escalation.sql"), true, "the fixed scope includes the 0040 escalation migration");
  assert.equal(workflow.includes("0041_ax_task_recoveries.sql"), true, "the fixed scope includes the 0041 task recovery migration");
  assert.equal(workflow.includes("0010-latest"), false, "the old unbounded scope is gone");
  assert.equal(workflow.includes("push:"), false, "a commit cannot trigger a migration");
  assert.equal(workflow.includes("schedule:"), false);
  assert.equal(workflow.includes("pull_request:"), false);
  assert.match(workflow, /only the repository owner may apply staging migrations/);
  assert.match(workflow, /staging target is missing or equals production/);
  assert.match(workflow, /must be a D1 UUID/);
});

test("0027's partial unique index allows one claimed admission per agent but a queued backlog", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0027_ax_wake_admissions.sql", import.meta.url), "utf8"));
  const insert = db.prepare(
    "INSERT INTO habitat_ax_wake_admissions (admission_id, agent_id, admission_key, task_id, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?)"
  );
  insert.run("a1", "agent-x", "k1", "tsk_1", "queued", "2026-12-06T00:00:00Z", "2026-12-06T00:00:00Z");
  insert.run("a2", "agent-x", "k2", "tsk_2", "queued", "2026-12-06T00:00:00Z", "2026-12-06T00:00:00Z");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_wake_admissions WHERE state='queued'").get().n, 2);
  db.exec("UPDATE habitat_ax_wake_admissions SET state='claimed' WHERE admission_id='a1'");
  assert.throws(() => db.exec("UPDATE habitat_ax_wake_admissions SET state='claimed' WHERE admission_id='a2'"), /UNIQUE/i);
  db.exec("UPDATE habitat_ax_wake_admissions SET state='completed' WHERE admission_id='a1'");
  db.exec("UPDATE habitat_ax_wake_admissions SET state='claimed' WHERE admission_id='a2'");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_wake_admissions WHERE state='claimed'").get().n, 1);
});
