import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  CRITICAL_TABLES,
  READ_ONLY_SQL,
  assertReadOnlySql,
  collectAudit,
  createD1Query,
  renderMarkdown,
  validateAuditGate,
  validateIdentity
} from "../scripts/staging-readonly-audit.mjs";

const STAGING_ID = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
const PRODUCTION_ID = "3a906029-bc64-4e2a-b648-163e34a2d502";
const ACCOUNT = "e43f2644d05e76ecbcf537d67480d607";
const TOKEN = "test-token-value-do-not-leak";

const validGate = {
  confirm: "read-only-staging-audit",
  actor: "kushxwookiex420",
  ref: "refs/heads/staging/integration",
  stagingId: STAGING_ID,
  productionId: PRODUCTION_ID,
  accountId: ACCOUNT,
  token: TOKEN
};

const PRESENT = [
  ...CRITICAL_TABLES,
  "habitat_ax_tick_runs",
  "habitat_ax_tick_run_authorization",
  "habitat_ax_supervisor_cycles",
  "habitat_ax_worker_assignments",
  "habitat_ax_artifact_objects",
  "habitat_ax_artifact_chunks",
  "habitat_ax_artifact_manifests",
  "habitat_ax_artifact_verifications",
  "habitat_ax_provider_executions",
  "habitat_ax_operational_events",
  "habitat_ax_recovery_decisions",
  "habitat_ax_objectives"
];

const SENSITIVE = "CUSTOMER-SECRET-MESSAGE";
const LEAK_CANARY = "LEAK-CANARY";

const FIXTURES = {
  schema: PRESENT.map(name => ({ name, type: "table" })).concat([{ name: "habitat_tasks", type: "table" }, { name: "idx_one", type: "index" }]),
  control: [{ key: "execution", value_json: JSON.stringify({
    state: "paused", pausedAt: "2026-12-08T21:00:00.000Z", stopReason: SENSITIVE,
    scheduler: { enabled: false, intervalMs: 300000 }, limits: { maxConcurrentTasks: 1, maxTaskDurationMs: 120000, maxAttempts: 3 },
    note: LEAK_CANARY
  }), updated_at: "2026-12-08T21:00:00.000Z", updated_by: "owner" }],
  scheduler: [{ id: "primary", record_json: JSON.stringify({ enabled: false, intervalMs: 300000, consecutiveFailures: 0, lastRunAt: "2026-12-08T20:00:00.000Z", privateNote: LEAK_CANARY }), revision: 4, lease_expires_at: null, updated_at: "2026-12-08T20:00:00.000Z" }],
  tickRuns: [{ run_id: "tick_1", lane: "nexus_tick", started_at: "2026-12-08T20:00:00.000Z", finished_at: "2026-12-08T20:00:02.000Z", outcome: "ok", stage: "complete", code: null, tasks_claimed: 0, tasks_completed: 0, tasks_failed: 0 }],
  tickAuthorization: [],
  supervisorState: [{ id: "global", autonomy_level: 0, updated_at: "2026-12-08T19:00:00.000Z", updated_by: "owner" }],
  supervisorCycles: [],
  leaseCounts: [{ state: "active", n: 1 }, { state: "completed", n: 3 }],
  leaseOpen: [{ lease_id: "lease_1", task_id: "task_1", worker_id: "worker_1", state: "active", attempt: 1, acquired_at: "2026-12-08T20:00:00.000Z", expires_at: "2099-01-01T00:00:00.000Z", released_at: null }],
  executionCounts: [{ state: "inflight", n: 1 }, { state: "uncertain", n: 1 }, { state: "succeeded", n: 2 }],
  executionUncertain: [{ idempotency_key: "idem_1", mission_id: "mission_1", task_id: "task_1", worker_id: "worker_1", lease_id: "lease_1", attempt: 2, state: "uncertain", started_at: "2026-12-08T20:00:00.000Z", updated_at: "2026-12-08T20:05:00.000Z", result_json: SENSITIVE }],
  workers: [{ worker_id: "worker_1", state: "online", accepting: 1, heartbeat_at: "2026-12-08T20:00:00.000Z", registered_at: "2026-12-01T00:00:00.000Z" }],
  deliveryCounts: [{ state: "queued", n: 2 }],
  deliveryOpen: [{ delivery_id: "delivery_1", kind: "queue.inspect", state: "queued", attempts: 0, lease_expires_at: null, mission_id: null, updated_at: "2026-12-08T20:00:00.000Z", directive: SENSITIVE, last_error: LEAK_CANARY }],
  assignmentCounts: [{ state: "active", n: 1 }],
  missionCounts: [{ status: "executing", n: 1 }, { status: "completed", n: 2 }],
  missionNonterminal: [{ id: "mission_1", project: "habitat", status: "executing", updated_at: "2026-12-08T20:00:00.000Z" }],
  objectiveCounts: [{ status: "executing", n: 1 }],
  objectiveNonterminal: [{ id: "obj_1", project: "habitat", status: "executing", updated_at: "2026-12-08T20:00:00.000Z" }],
  artifactCounts: [{ kind: "objects", n: 0 }, { kind: "manifests", n: 0 }, { kind: "verifications", n: 0 }],
  artifactPending: [],
  providerCounts: [],
  recoveryCounts: [],
  uncertainEvents: [{ n: 0 }]
};

function fakeQuery({ schema = FIXTURES.schema, overrides = {} } = {}) {
  const seen = [];
  const query = async sql => {
    seen.push(sql);
    for (const [key, value] of Object.entries(overrides)) {
      if (READ_ONLY_SQL[key] === sql) return value;
    }
    if (sql === READ_ONLY_SQL.schema) return schema;
    if (sql.startsWith("SELECT name, type FROM pragma_table_info(")) {
      const table = sql.match(/'([a-z0-9_]+)'/)[1];
      return schema.some(row => row.name === table && row.type === "table") ? [{ name: "id", type: "TEXT" }] : [];
    }
    for (const [key, value] of Object.entries(FIXTURES)) {
      if (READ_ONLY_SQL[key] === sql) return value;
    }
    throw new Error("unexpected_sql_in_test");
  };
  return { query, seen };
}

// ------------------------------------------------------------------ dispatch gate (tests 1-6)

test("1. a missing or wrong confirmation refuses execution", () => {
  assert.equal(validateAuditGate({ ...validGate, confirm: "" }).code, "confirmation_required");
  assert.equal(validateAuditGate({ ...validGate, confirm: "read-only" }).code, "confirmation_required");
  assert.equal(validateAuditGate(validGate).ok, true);
});

test("2. a wrong actor refuses execution", () => {
  assert.equal(validateAuditGate({ ...validGate, actor: "someone-else" }).code, "actor_not_owner");
  assert.equal(validateAuditGate({ ...validGate, actor: "" }).code, "actor_not_owner");
});

test("3. a wrong ref refuses execution", () => {
  assert.equal(validateAuditGate({ ...validGate, ref: "refs/heads/main" }).code, "ref_not_staging");
  assert.equal(validateAuditGate({ ...validGate, ref: "" }).code, "ref_not_staging");
});

test("4. a missing or malformed staging database id refuses execution", () => {
  assert.equal(validateAuditGate({ ...validGate, stagingId: "" }).code, "staging_id_missing");
  assert.equal(validateAuditGate({ ...validGate, stagingId: "not-a-uuid" }).code, "staging_id_malformed");
  assert.equal(validateAuditGate({ ...validGate, productionId: "" }).code, "production_id_missing");
});

test("5. a staging id equal to production refuses execution", () => {
  assert.equal(validateAuditGate({ ...validGate, stagingId: PRODUCTION_ID, productionId: PRODUCTION_ID }).code, "staging_equals_production");
  assert.equal(validateAuditGate({ ...validGate, stagingId: PRODUCTION_ID.toUpperCase(), productionId: PRODUCTION_ID }).code, "staging_equals_production");
});

test("6. a missing credential refuses execution without printing anything sensitive", () => {
  const result = validateAuditGate({ ...validGate, token: "" });
  assert.equal(result.code, "token_missing");
  const printed = JSON.stringify(result);
  assert.equal(printed.includes(TOKEN), false);
  assert.equal(printed.includes(STAGING_ID), false, "refusals carry a code, not the database id");
  assert.equal(validateIdentity({ accountId: ACCOUNT, stagingId: STAGING_ID, productionId: PRODUCTION_ID, token: "" }).code, "token_missing");
});

// ------------------------------------------------------------------ SQL guard (tests 7-9)

test("7. mutation and administrative SQL is rejected", () => {
  for (const sql of [
    "INSERT INTO habitat_ax_missions (id) VALUES ('x')",
    "UPDATE habitat_ax_scheduler SET record_json = '{}'",
    "DELETE FROM habitat_ax_workforce_leases",
    "REPLACE INTO habitat_ax_scheduler (id) VALUES ('x')",
    "CREATE TABLE x (id TEXT)",
    "ALTER TABLE habitat_ax_missions ADD COLUMN x TEXT",
    "DROP TABLE habitat_ax_missions",
    "ATTACH DATABASE 'other.db' AS other",
    "DETACH DATABASE other",
    "PRAGMA writable_schema = ON",
    "VACUUM",
    "BEGIN"
  ]) {
    assert.equal(assertReadOnlySql(sql).ok, false, "must refuse: " + sql);
  }
  for (const sql of Object.values(READ_ONLY_SQL)) {
    assert.equal(assertReadOnlySql(sql).ok, true, "repository statement must pass: " + sql.slice(0, 40));
  }
});

test("8. multiple statements and comments are rejected", () => {
  assert.equal(assertReadOnlySql("SELECT 1; DROP TABLE habitat_ax_missions").code, "multiple_statements");
  assert.equal(assertReadOnlySql("SELECT 1; SELECT 2").code, "multiple_statements");
  assert.equal(assertReadOnlySql("SELECT 1 -- trailing comment").code, "sql_comment");
  assert.equal(assertReadOnlySql("SELECT /* hidden */ 1").code, "sql_comment");
});

test("9. arbitrary SQL input is impossible: only fixed statements are ever sent", async () => {
  const { query, seen } = fakeQuery();
  await collectAudit({ query, identity: { accountSuffix: "abcdef", databaseSuffix: "123456", stagingDiffersFromProduction: true } });
  assert.ok(seen.length > 0);
  const allowed = new Set(Object.values(READ_ONLY_SQL));
  for (const sql of seen) {
    const pragma = /^SELECT name, type FROM pragma_table_info\('[a-z0-9_]+'\)$/.test(sql);
    assert.ok(pragma || allowed.has(sql), "unexpected statement: " + sql);
    assert.equal(sql.includes(";"), false);
  }
  const source = await readFile(new URL("../scripts/staging-readonly-audit.mjs", import.meta.url), "utf8");
  assert.equal(/--sql\b/.test(source), false, "the CLI has no SQL argument");
  assert.equal(source.includes("process.argv[2]"), false);
});

// ------------------------------------------------------------------ evidence (tests 10-12)

test("10. missing tables are reported as missing, never as healthy", async () => {
  const partial = PRESENT.filter(name => name !== "habitat_ax_control_flags" && !name.startsWith("habitat_ax_artifact_"));
  const { query } = fakeQuery({ schema: partial.map(name => ({ name, type: "table" })) });
  const report = await collectAudit({ query, identity: { stagingDiffersFromProduction: true } });
  assert.equal(report.ok, false);
  assert.equal(report.schema.criticalTables.habitat_ax_control_flags, false);
  assert.equal(report.artifacts.available, false);
  assert.ok(report.findings.some(item => item.code === "critical_table_missing" && item.detail === "habitat_ax_control_flags"));
  assert.ok(report.findings.some(item => item.code === "artifact_schema_missing" && item.blocking === true));
  assert.equal(report.control.state, null);
});

test("11. uncertain executions are identified, not classified as completed", async () => {
  const { query } = fakeQuery();
  const report = await collectAudit({ query, identity: { stagingDiffersFromProduction: true } });
  assert.equal(report.executions.uncertain.length, 1);
  assert.equal(report.executions.uncertain[0].taskId, "task_1");
  assert.equal(report.executions.counts.find(item => item.state === "uncertain").n, 1);
  assert.equal(report.executions.counts.some(item => item.state === "completed"), false);
  assert.ok(report.findings.some(item => item.code === "uncertain_execution_present" && item.blocking === true));
  assert.equal(report.ok, false);
  assert.equal(report.leases.activeCount, 1);
  assert.equal(report.scheduler.enabled, false);
  assert.equal(report.supervisor.level, 0);
  assert.equal(report.supervisor.canMutateLeases, false);
});

test("12. the report never includes message contents, rows or secret values", async () => {
  const { query } = fakeQuery();
  const report = await collectAudit({
    query,
    identity: { accountSuffix: ACCOUNT.slice(-6), databaseSuffix: STAGING_ID.slice(-6), stagingDiffersFromProduction: true }
  });
  const json = JSON.stringify(report);
  const markdown = renderMarkdown(report);
  for (const canary of [TOKEN, SENSITIVE, LEAK_CANARY, "directive", "last_error", "result_json", "value_json", "record_json"]) {
    assert.equal(json.includes(canary), false, "JSON leaked " + canary);
    assert.equal(markdown.includes(canary), false, "Markdown leaked " + canary);
  }
  assert.equal(json.includes(TOKEN), false);
  assert.ok(markdown.includes("Read-only audit"));
  assert.ok(markdown.includes("Uncertain executions"));
});

test("a transport failure is a bounded code, never an endpoint, database id or token", async () => {
  let calls = 0;
  const query = createD1Query({
    accountId: ACCOUNT,
    databaseId: STAGING_ID,
    token: TOKEN,
    fetchImpl: async () => {
      calls += 1;
      throw new Error("connect failed for https://api.cloudflare.com/client/v4/accounts/" + ACCOUNT + "/d1/database/" + STAGING_ID + "/query");
    }
  });
  await assert.rejects(() => query(READ_ONLY_SQL.schema), error => {
    assert.equal(error.message, "d1_unreachable");
    assert.equal(error.message.includes(STAGING_ID), false);
    assert.equal(error.message.includes(ACCOUNT), false);
    assert.equal(error.message.includes(TOKEN), false);
    return true;
  });
  assert.equal(calls, 1);

  // A refused statement is stopped before any request is made.
  const guarded = createD1Query({ accountId: ACCOUNT, databaseId: STAGING_ID, token: TOKEN, fetchImpl: async () => { calls += 1; return { ok: true }; } });
  await assert.rejects(() => guarded("DELETE FROM habitat_ax_missions"), /read_only_guard_refused/);
  assert.equal(calls, 1, "no request was sent for a refused statement");
});

test("an unreadable control plane blocks instead of reporting healthy", async () => {
  const { query } = fakeQuery({ overrides: { control: "throw" } });
  const throwing = async sql => {
    if (sql === READ_ONLY_SQL.control) throw new Error("d1_query_failed:http_500");
    return query(sql);
  };
  const report = await collectAudit({ query: throwing, identity: { stagingDiffersFromProduction: true } });
  assert.equal(report.control.available, false);
  assert.ok(report.findings.some(item => item.code === "control_unreadable" && item.blocking === true));
  assert.equal(report.ok, false);
});

// ------------------------------------------------------------------ workflow static safety

test("the workflow has one manual trigger, owner-only gates and no write capability", async () => {
  const workflow = await readFile(new URL("../.github/workflows/staging-readonly-audit.yml", import.meta.url), "utf8");
  assert.match(workflow, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^  (schedule|push|pull_request|repository_dispatch|workflow_run):/m);
  assert.match(workflow, /read-only-staging-audit/);
  assert.match(workflow, /kushxwookiex420/);
  assert.match(workflow, /refs\/heads\/staging\/integration/);
  assert.match(workflow, /permissions:\n  contents: read/);
  assert.match(workflow, /retention-days: 3/);
  assert.match(workflow, /vars\.HABITAT_STAGING_D1_DATABASE_ID/);
  assert.match(workflow, /vars\.HABITAT_D1_DATABASE_ID/);
  assert.match(workflow, /secrets\.HABITAT_D1_API_TOKEN/);
  assert.doesNotMatch(workflow, /wrangler/i);
  assert.doesNotMatch(workflow, /d1\s+execute/i);
  assert.doesNotMatch(workflow, /echo\s+\$\{?HABITAT_D1_API_TOKEN/);
  assert.doesNotMatch(workflow, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, "no database id is hardcoded");
  assert.match(workflow, /node scripts\/staging-readonly-audit\.mjs/);
});
