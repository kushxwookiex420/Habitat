import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ACK_COLUMNS,
  ACK_INDEXES,
  ACK_TABLE,
  BASELINE_POST,
  BASELINE_PRE,
  PREFLIGHT_SQL,
  PRIOR_REQUIRED_INDEXES,
  PRIOR_REQUIRED_TABLES,
  assertReadOnlySql,
  evaluate0036Preflight,
  runStaging0036Preflight
} from "../scripts/staging-preflight-0036.mjs";
import { CONFIRMATION, evaluateStagingGate } from "../scripts/staging-d1-0036-gate.mjs";
import { runStagingMigration } from "../scripts/staging-migrate.mjs";
import { schedulerAckRollbackStatements } from "../scripts/migration-rollback-check.mjs";
import { ROOT, createSqliteAckDatabase } from "./helpers/m441-ack-fixture.mjs";

const ACCOUNT = "e43f2644d05e76ecbcf537d67480d607";
const STAGING = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
const PRODUCTION = "3a906029-bc64-4e2a-b648-163e34a2d502";
const TOKEN = "m441-fake-d1-token-not-a-credential";
const MIGRATION_FILE = "0036_ax_scheduler_overrun_ack_nonces.sql";

function baseEnv(extra = {}) {
  return {
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    HABITAT_D1_API_TOKEN: TOKEN,
    STAGING_D1_DATABASE_ID: STAGING,
    PRODUCTION_D1_DATABASE_ID: PRODUCTION,
    ...extra
  };
}

function fillerObjects(mode) {
  const objects = [
    ...PRIOR_REQUIRED_TABLES.map(name => ({ type: "table", name })),
    ...PRIOR_REQUIRED_INDEXES.map(name => ({ type: "index", name }))
  ];
  const target = mode === "pre" ? BASELINE_PRE : BASELINE_POST;
  for (let i = objects.filter(item => item.type === "table").length; i < target.tables; i += 1) {
    objects.push({ type: "table", name: "habitat_m441_filler_table_" + i });
  }
  for (let i = objects.filter(item => item.type === "index").length; i < target.indexes; i += 1) {
    objects.push({ type: "index", name: "habitat_m441_filler_index_" + i });
  }
  return objects;
}

function preObjects() {
  return fillerObjects("pre");
}

function postObjects() {
  return [
    ...preObjects(),
    { type: "table", name: ACK_TABLE },
    ...ACK_INDEXES.map(name => ({ type: "index", name }))
  ];
}

function postColumns() {
  return ACK_COLUMNS.map((name, index) => ({ name, type: index === 8 ? "INTEGER" : "TEXT" }));
}

function fakeD1Fetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, method: options.method || "GET", headers: options.headers || {}, body });
    const rows = handler({ url, body, callIndex: calls.length });
    return new Response(JSON.stringify({ success: true, result: [{ results: rows, success: true }] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };
  return { calls, fetchImpl };
}

test("M441-MIG-01 migration 0036 is additive, idempotent and enforced by SQLite", () => {
  const sql = readFileSync(path.join(ROOT, "migrations", MIGRATION_FILE), "utf8");
  const statements = sql
    .split("\n")
    .filter(line => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map(statement => statement.trim())
    .filter(Boolean);
  assert.equal(statements.length, 4, "one table and three indexes");
  for (const statement of statements) {
    assert.match(statement, /^CREATE (?:TABLE|INDEX) IF NOT EXISTS /);
    assert.doesNotMatch(statement, /\b(?:ALTER|DROP|INSERT|UPDATE|DELETE|REPLACE|ATTACH|VACUUM)\b/i);
  }
  assert.equal(sql.includes("CREATE TABLE IF NOT EXISTS " + ACK_TABLE), true);

  const db = createSqliteAckDatabase();
  const columns = db.prepare("PRAGMA table_info(" + ACK_TABLE + ")").all();
  assert.deepEqual(columns.map(column => column.name), [...ACK_COLUMNS]);
  assert.equal(columns.length, 13);
  assert.equal(columns.find(column => column.name === "nonce").pk, 1);
  const objects = db.prepare("SELECT type, name FROM sqlite_master WHERE name LIKE 'habitat_ax_scheduler_overrun_ack%' ORDER BY type, name").all();
  assert.deepEqual(objects.filter(item => item.type === "table").map(item => item.name), [ACK_TABLE]);
  assert.deepEqual(objects.filter(item => item.type === "index").map(item => item.name).sort(), [...ACK_INDEXES].sort());

  db.exec(sql);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + ACK_TABLE).get().n, 0, "re-applying CREATE IF NOT EXISTS is harmless");

  const insert = db.prepare(
    "INSERT INTO " + ACK_TABLE + " (nonce, ack_key, key_id, owner_device_id, operation, previous_run_id, previous_started_at, previous_finished_at, max_tick_duration_ms, statement_hash, issued_at, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  const valid = [
    "abcdef0123456789", "a".repeat(64), "owner-1", "owner-phone", "scheduler.overrun.acknowledge",
    "run-1", "2026-12-27T11:58:00.000Z", "2026-12-27T11:59:30.000Z", 60000,
    "b".repeat(64), "2026-12-27T12:00:00.000Z", "2026-12-27T12:05:00.000Z", "2026-12-27T12:00:01.000Z"
  ];
  assert.doesNotThrow(() => insert.run(...valid));
  assert.throws(() => insert.run(...valid), /UNIQUE|PRIMARY KEY/i);
  assert.throws(() => insert.run("abcdef012345678a", ...valid.slice(1, 4), "other.operation", ...valid.slice(5)), /CHECK constraint/i);
  assert.throws(() => insert.run("abcdef012345678b", ...valid.slice(1, 8), 0, ...valid.slice(9)), /CHECK constraint/i);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + ACK_TABLE).get().n, 1);
});

test("M441-MIG-02 rollback statements drop only 0036 objects and are repeatable", () => {
  const statements = schedulerAckRollbackStatements();
  assert.deepEqual(statements, [
    "DROP INDEX IF EXISTS habitat_ax_scheduler_overrun_ack_ack_key",
    "DROP INDEX IF EXISTS habitat_ax_scheduler_overrun_ack_previous_run",
    "DROP INDEX IF EXISTS habitat_ax_scheduler_overrun_ack_expires",
    "DROP TABLE IF EXISTS habitat_ax_scheduler_overrun_ack_nonces"
  ]);
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE unrelated_keep_me (id INTEGER PRIMARY KEY)");
  db.exec(readFileSync(path.join(ROOT, "migrations", MIGRATION_FILE), "utf8"));
  for (const statement of statements) db.exec(statement);
  const remaining = db.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map(row => ({ type: row.type, name: row.name }));
  assert.deepEqual(remaining, [{ type: "table", name: "unrelated_keep_me" }]);
  for (const statement of statements) assert.doesNotThrow(() => db.exec(statement), "rollback is repeatable");
  db.close();
});

test("M441-MIG-03 pure preflight accepts exact pre and post schemas and rejects drift", () => {
  const pre = evaluate0036Preflight({ mode: "pre", objects: preObjects() });
  assert.equal(pre.ok, true, JSON.stringify(pre));
  assert.equal(pre.code, null);
  assert.deepEqual(pre.counts, { tables: 91, indexes: 109, objects: 200 });
  assert.equal(pre.checks.every(check => check.ok), true);
  assert.equal(pre.ack.tablePresent, false);

  const post = evaluate0036Preflight({ mode: "post", objects: postObjects(), columns: postColumns() });
  assert.equal(post.ok, true, JSON.stringify(post));
  assert.deepEqual(post.counts, { tables: 92, indexes: 112, objects: 204 });
  assert.equal(post.checks.every(check => check.ok), true);
  assert.equal(post.ack.tablePresent, true);
  assert.equal(post.ack.indexesPresent, true);
  assert.equal(post.ack.columnsPresent, true);

  const preWithAck = [...preObjects(), { type: "table", name: ACK_TABLE }, ...ACK_INDEXES.map(name => ({ type: "index", name }))];
  assert.equal(evaluate0036Preflight({ mode: "pre", objects: preWithAck }).code, "ack_schema_already_present");
  const preWithAckAndFillerRemoved = [...preObjects().slice(0, -3), { type: "table", name: ACK_TABLE }, ...ACK_INDEXES.map(name => ({ type: "index", name }))];
  assert.equal(evaluate0036Preflight({ mode: "pre", objects: preWithAckAndFillerRemoved }).code, "ack_schema_already_present");

  const missingPrior = preObjects().filter(item => !(item.type === "table" && item.name === PRIOR_REQUIRED_TABLES[0]));
  const missingVerdict = evaluate0036Preflight({ mode: "pre", objects: missingPrior });
  assert.equal(missingVerdict.code, "required_schema_missing");
  assert.deepEqual(missingVerdict.missingRequired, ["table:" + PRIOR_REQUIRED_TABLES[0]]);

  assert.equal(evaluate0036Preflight({ mode: "pre", objects: preObjects().slice(0, -1) }).code, "schema_count_mismatch");

  const missingAck = preObjects();
  assert.equal(evaluate0036Preflight({ mode: "post", objects: missingAck, columns: postColumns() }).code, "schema_count_mismatch");
  const postMissingIndex = postObjects().filter(item => !(item.type === "index" && item.name === ACK_INDEXES[0]));
  postMissingIndex.push({ type: "index", name: "habitat_m441_replacement_index" });
  assert.equal(evaluate0036Preflight({ mode: "post", objects: postMissingIndex, columns: postColumns() }).code, "ack_indexes_missing");
  const postMissingColumn = evaluate0036Preflight({ mode: "post", objects: postObjects(), columns: postColumns().slice(1) });
  assert.equal(postMissingColumn.code, "ack_columns_mismatch");
  assert.deepEqual(postMissingColumn.ack.missingColumns, [ACK_COLUMNS[0]]);
  const postExtraColumn = evaluate0036Preflight({ mode: "post", objects: postObjects(), columns: [...postColumns(), { name: "extra", type: "TEXT" }] });
  assert.equal(postExtraColumn.code, "ack_columns_mismatch");
  assert.deepEqual(postExtraColumn.ack.extraColumns, ["extra"]);
  const noColumns = evaluate0036Preflight({ mode: "post", objects: postObjects(), columns: [] });
  assert.equal(noColumns.code, "ack_columns_mismatch");

  assert.equal(evaluate0036Preflight({ mode: "other", objects: preObjects() }).code, "mode_not_allowed");
  assert.equal(evaluate0036Preflight({ mode: "pre", objects: "not-an-array" }).code, "schema_malformed");
  assert.equal(evaluate0036Preflight({ mode: "pre", objects: [...preObjects(), { type: "view", name: "x" }] }).code, "schema_malformed");
  assert.equal(evaluate0036Preflight({ mode: "post", objects: postObjects(), columns: [{ nope: 1 }] }).code, "schema_malformed");
});

test("M441-MIG-04 read-only SQL guard accepts only single SELECT statements", () => {
  assert.equal(assertReadOnlySql(PREFLIGHT_SQL.schema).ok, true);
  assert.equal(assertReadOnlySql(PREFLIGHT_SQL.columns).ok, true);
  assert.equal(assertReadOnlySql("SELECT 1").ok, true);
  for (const sql of [
    "INSERT INTO x VALUES (1)",
    "UPDATE x SET a = 1",
    "DELETE FROM x",
    "DROP TABLE x",
    "CREATE TABLE x (a TEXT)",
    "ALTER TABLE x ADD COLUMN b TEXT",
    "SELECT 1; SELECT 2",
    "SELECT 1;",
    "SELECT 1 -- comment",
    "SELECT /* comment */ 1",
    "WITH x AS (SELECT 1) SELECT * FROM x",
    "PRAGMA table_info(x)",
    "SELECT load_extension('x')",
    "",
    null,
    42,
    "SELECT '" + "a".repeat(4001) + "'"
  ]) {
    assert.equal(assertReadOnlySql(sql).ok, false, "refuses: " + String(sql).slice(0, 60));
  }
});

test("M441-MIG-05 staging preflight reads only staging schema and redacts identifiers", async () => {
  const pre = fakeD1Fetch(() => preObjects());
  const preReport = await runStaging0036Preflight({ env: baseEnv(), fetchImpl: pre.fetchImpl, mode: "pre" });
  assert.equal(preReport.ok, true, JSON.stringify(preReport));
  assert.equal(preReport.mode, "pre");
  assert.equal(preReport.readOnly, true);
  assert.equal(preReport.productionIdDiffers, true);
  assert.deepEqual(preReport.sqlStatements, ["schema"]);
  assert.equal(preReport.target.environment, "staging");
  assert.match(preReport.target.databaseFingerprint, /^[0-9a-f]{16}$/);
  assert.equal(pre.calls.length, 1);
  assert.equal(pre.calls[0].method, "POST");
  assert.match(pre.calls[0].url, new RegExp("/accounts/" + ACCOUNT + "/d1/database/" + STAGING + "/query$"));
  assert.equal(pre.calls[0].body.sql, PREFLIGHT_SQL.schema);
  assert.match(pre.calls[0].body.sql, /^SELECT /);
  const preText = JSON.stringify(preReport);
  assert.equal(preText.includes(STAGING), false, "report omits the raw staging id");
  assert.equal(preText.includes(PRODUCTION), false, "report omits the raw production id");
  assert.equal(preText.includes(ACCOUNT), false, "report omits the account id");
  assert.equal(preText.includes(TOKEN), false, "report omits the token");

  const post = fakeD1Fetch(({ body }) => body.sql.includes("pragma_table_info") ? postColumns() : postObjects());
  const postReport = await runStaging0036Preflight({ env: baseEnv(), fetchImpl: post.fetchImpl, mode: "post" });
  assert.equal(postReport.ok, true, JSON.stringify(postReport));
  assert.equal(postReport.mode, "post");
  assert.deepEqual(postReport.counts, { tables: 92, indexes: 112, objects: 204 });
  assert.deepEqual(postReport.sqlStatements, ["schema", "columns"]);
  assert.equal(post.calls.length, 2);
  assert.equal(post.calls[1].body.sql, PREFLIGHT_SQL.columns);
  const postText = JSON.stringify(postReport);
  for (const value of [STAGING, PRODUCTION, ACCOUNT, TOKEN]) assert.equal(postText.includes(value), false);
});

test("M441-MIG-06 staging preflight fails closed on bad identity, mode or D1 response", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; throw new Error("must not be called"); };
  const cases = [
    { env: baseEnv({ STAGING_D1_DATABASE_ID: PRODUCTION }), mode: "pre", code: "staging_is_production" },
    { env: baseEnv({ STAGING_D1_DATABASE_ID: PRODUCTION.toUpperCase() }), mode: "pre", code: "staging_is_production" },
    { env: baseEnv({ PRODUCTION_D1_DATABASE_ID: "bad" }), mode: "pre", code: "production_id_unavailable" },
    { env: baseEnv({ STAGING_D1_DATABASE_ID: "bad" }), mode: "pre", code: "malformed_database_id" },
    { env: baseEnv({ CLOUDFLARE_ACCOUNT_ID: "bad" }), mode: "pre", code: "malformed_account_id" },
    { env: baseEnv({ HABITAT_D1_API_TOKEN: "" }), mode: "pre", code: "missing_configuration" },
    { env: baseEnv(), mode: "weird", code: "mode_not_allowed" }
  ];
  for (const item of cases) {
    const report = await runStaging0036Preflight({ env: item.env, fetchImpl, mode: item.mode });
    assert.equal(report.ok, false, item.code);
    assert.equal(report.code, item.code);
  }
  assert.equal(calls, 0, "configuration refusals never contact D1");

  const failing = async () => { throw new Error("network down synthetic"); };
  const unavailable = await runStaging0036Preflight({ env: baseEnv(), fetchImpl: failing, mode: "pre" });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.code, "d1_query_unavailable");
  assert.equal(JSON.stringify(unavailable).includes(TOKEN), false);

  const malformed = async () => new Response(JSON.stringify({ success: true, result: [{ results: { not: "rows" } }] }), { status: 200, headers: { "content-type": "application/json" } });
  const malformedReport = await runStaging0036Preflight({ env: baseEnv(), fetchImpl: malformed, mode: "pre" });
  assert.equal(malformedReport.ok, false);
  assert.ok(["d1_query_unavailable", "schema_malformed"].includes(malformedReport.code), malformedReport.code);
});

test("M441-MIG-07 staging migrate refuses out-of-scope or unstated 0036 requests before any fetch", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; throw new Error("must not be called for scope refusal"); };
  const cases = [
    { env: baseEnv({ STAGING_MIGRATE_FROM: "0036" }), pattern: /STAGING_MIGRATE_EXPECT=0036_ax_scheduler_overrun_ack_nonces\.sql/ },
    { env: baseEnv({ STAGING_MIGRATE_FROM: "0036", STAGING_MIGRATE_EXPECT: "0035_ax_tick_run_capabilities.sql" }), pattern: /not the authorised/ },
    { env: baseEnv({ STAGING_MIGRATE_FROM: "0034" }), pattern: /0034_ax_acceptance_claims\.sql,0035_ax_tick_run_capabilities\.sql/ },
    { env: baseEnv({ STAGING_MIGRATE_FROM: "0035" }), pattern: /STAGING_MIGRATE_EXPECT=0035_ax_tick_run_capabilities\.sql/ },
    { env: baseEnv({ STAGING_MIGRATE_FROM: "0036", STAGING_MIGRATE_EXPECT: MIGRATION_FILE + ",0037_extra.sql" }), pattern: /not the authorised/ },
    { env: baseEnv({ STAGING_MIGRATE_FROM: "bad" }), pattern: /four-digit/ }
  ];
  for (const item of cases) {
    const report = await runStagingMigration({ env: item.env, fetchImpl, rootDir: ROOT });
    assert.equal(report.ok, false, JSON.stringify(report));
    assert.equal(report.code, item.env.STAGING_MIGRATE_FROM === "bad" ? "invalid_migration_scope" : "scope_violation");
    assert.match(report.error, item.pattern);
    const text = JSON.stringify(report);
    for (const value of [STAGING, PRODUCTION, ACCOUNT, TOKEN]) assert.equal(text.includes(value), false);
    assert.equal(text.includes('"applied":[]') || !("applied" in report), true);
  }
  assert.equal(calls, 0, "scope refusals make no network request");

  const equalTarget = await runStagingMigration({
    env: baseEnv({ STAGING_D1_DATABASE_ID: PRODUCTION, STAGING_MIGRATE_FROM: "0036", STAGING_MIGRATE_EXPECT: MIGRATION_FILE }),
    fetchImpl,
    rootDir: ROOT
  });
  assert.equal(equalTarget.ok, false);
  assert.equal(equalTarget.code, "staging_is_production");
  assert.equal(calls, 0);
});

test("M441-MIG-08 exact 0036 scope reaches only a read-only preflight when D1 is down", async () => {
  const sent = [];
  const fetchImpl = async (url, options = {}) => {
    sent.push({ url, method: options.method || "GET", body: options.body ? JSON.parse(options.body) : null });
    throw new Error("synthetic offline D1");
  };
  const report = await runStagingMigration({
    env: baseEnv({ STAGING_MIGRATE_FROM: "0036", STAGING_MIGRATE_EXPECT: MIGRATION_FILE }),
    fetchImpl,
    rootDir: ROOT
  });
  assert.equal(report.ok, false);
  assert.equal(report.mode, "migrate");
  assert.equal(report.code, "preflight_unavailable");
  assert.equal(report.writesAttempted, false);
  assert.deepEqual(report.result, { ok: false, code: "preflight_unavailable", applied: [] });
  assert.equal(sent.length > 0, true, "only read-only preflight was attempted");
  for (const call of sent) {
    assert.match(call.url, /\/d1\/database\//);
    assert.doesNotMatch(call.url, /\/query\?.*(?:INSERT|CREATE|DROP|ALTER)/i);
    if (call.body?.sql) {
      assert.match(call.body.sql, /^(SELECT|PRAGMA)\b/i);
      assert.doesNotMatch(call.body.sql, /\b(?:INSERT|UPDATE|DELETE|CREATE|DROP|ALTER)\b/i);
    }
  }
  const text = JSON.stringify(report);
  for (const value of [STAGING, PRODUCTION, ACCOUNT, TOKEN]) assert.equal(text.includes(value), false);
  assert.equal(MIGRATION_FILE, "0036_ax_scheduler_overrun_ack_nonces.sql");
});

test("M441-MIG-09 staging gate requires owner dispatch, exact phrase and distinct staging identity", () => {
  const valid = {
    ACTOR: "OwnerName",
    OWNER: "ownername",
    CONFIRM: CONFIRMATION,
    TARGET: STAGING,
    PRODUCTION,
    ACCOUNT,
    TOKEN
  };
  assert.deepEqual(evaluateStagingGate(valid), { ok: true, execute: true, code: "authorized", reasons: [] });
  assert.deepEqual(evaluateStagingGate({ ...valid, ACTOR: "someone-else" }), { ok: false, execute: false, code: "owner_dispatch_required", reasons: ["owner_dispatch_required"] });
  assert.deepEqual(evaluateStagingGate({ ...valid, CONFIRM: "apply-0036-staging " }), { ok: true, execute: false, code: "confirmation_required", reasons: [] });
  assert.deepEqual(evaluateStagingGate({ ...valid, CONFIRM: "APPLY-0036-STAGING" }), { ok: true, execute: false, code: "confirmation_required", reasons: [] });
  assert.deepEqual(evaluateStagingGate({ ...valid, TARGET: PRODUCTION }), {
    ok: false,
    execute: false,
    code: "staging_target_equals_production",
    reasons: ["staging_target_equals_production"]
  });
  assert.equal(evaluateStagingGate({ ...valid, TARGET: "bad" }).code, "staging_database_id_missing_or_malformed");
  assert.equal(evaluateStagingGate({ ...valid, PRODUCTION: "" }).code, "production_database_id_missing_or_malformed");
  assert.equal(evaluateStagingGate({ ...valid, ACCOUNT: "short" }).code, "cloudflare_account_id_missing_or_malformed");
  assert.equal(evaluateStagingGate({ ...valid, TOKEN: "" }).code, "d1_api_token_missing");
  const failed = evaluateStagingGate({ ...valid, TARGET: PRODUCTION, ACCOUNT: "bad", TOKEN: "" });
  assert.deepEqual(failed.reasons, [
    "staging_target_equals_production",
    "cloudflare_account_id_missing_or_malformed",
    "d1_api_token_missing"
  ]);
  assert.equal(JSON.stringify(failed).includes(TOKEN), false);
  assert.equal(JSON.stringify(evaluateStagingGate(valid)).includes(TOKEN), false);
});

test("M441-MIG-10 workflow is manual-only, fixed to 0036 and limited to the staging branch", () => {
  const workflow = readFileSync(path.join(ROOT, ".github", "workflows", "staging-d1-0036-overrun-ack.yml"), "utf8");
  assert.match(workflow, /^name: Staging D1 migration 0036 only/m);
  assert.match(workflow, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^\s+push:/m);
  assert.doesNotMatch(workflow, /^\s+schedule:/m);
  assert.doesNotMatch(workflow, /^\s+pull_request:/m);
  assert.match(workflow, /^permissions:\n  contents: read$/m);
  assert.match(workflow, /^concurrency:\n  group: habitat-staging-d1-operations\n  cancel-in-progress: false$/m);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/staging\/integration'/);
  assert.match(workflow, /uses: actions\/checkout@v4/);
  assert.match(workflow, /timeout-minutes: 15/);
  assert.match(workflow, /node scripts\/staging-d1-0036-gate\.mjs/);
  assert.match(workflow, /SCOPE_FROM: "0036"/);
  assert.match(workflow, /SCOPE_EXPECT: "0036_ax_scheduler_overrun_ack_nonces\.sql"/);
  assert.match(workflow, /node scripts\/staging-preflight-0036\.mjs --mode pre/);
  assert.match(workflow, /node scripts\/staging-migrate\.mjs/);
  assert.match(workflow, /STAGING_MIGRATE_FROM: "0036"/);
  assert.match(workflow, /STAGING_MIGRATE_EXPECT: "0036_ax_scheduler_overrun_ack_nonces\.sql"/);
  assert.match(workflow, /\.applied == \["0036_ax_scheduler_overrun_ack_nonces\.sql"\]/);
  assert.match(workflow, /node scripts\/staging-preflight-0036\.mjs --mode post/);
  assert.match(workflow, /actions\/upload-artifact@v4/);
  assert.doesNotMatch(workflow, /0034_|0035_|0037_/);
  assert.doesNotMatch(workflow, /wrangler|render deploy|npx convex/i);
  assert.equal(workflow.includes("HABITAT_STAGING_D1_DATABASE_ID"), true);
  assert.equal(workflow.includes("secrets.HABITAT_D1_API_TOKEN"), true);
  assert.equal((workflow.match(/staging-preflight-0036\.mjs --mode post/g) || []).length, 1);
});
