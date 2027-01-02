import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PRODUCTION_D1_DATABASE_ID as PRODUCTION_DB,
  STAGING_CLOUDFLARE_ACCOUNT_ID as STAGING_ACCOUNT,
  STAGING_D1_DATABASE_ID as STAGING_DB
} from "../staging-identity.mjs";
import {
  CONFIRMATION_PHRASE,
  EXPECTED_MIGRATION,
  EXPECTED_MIGRATION_SHA256,
  EXPECTED_OWNER_DEVICE_ID,
  EXPECTED_OWNER_DEVICE_MASKED,
  STAGING_BASE_URL,
  maskOwnerDeviceId,
  runPreflight,
  validateMigrationScope,
  validatePreflightConfig,
  verifyLiveStagingIdentity,
  verifyReadOnlyDeviceIdentity
} from "../scripts/staging-migrate-0040-preflight.mjs";
import { validateRepository } from "../scripts/staging-d1-workflow-policy.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => readFileSync(path.join(ROOT, relative), "utf8");
const workflow = read(".github/workflows/staging-migrate-0040.yml");
const COMMIT = "c".repeat(40);
const TOKEN = "mission-068-test-only-d1-token-0123456789";

function baseEnv(overrides = {}) {
  return {
    ACTOR: "owner-user",
    OWNER: "owner-user",
    CONFIRM: CONFIRMATION_PHRASE,
    EXPECTED_COMMIT: COMMIT,
    STAGING_MIGRATE_FROM: "0040",
    STAGING_MIGRATE_EXPECT: EXPECTED_MIGRATION,
    CLOUDFLARE_ACCOUNT_ID: STAGING_ACCOUNT,
    STAGING_D1_DATABASE_ID: STAGING_DB,
    PRODUCTION_D1_DATABASE_ID: PRODUCTION_DB,
    HABITAT_D1_API_TOKEN: TOKEN,
    EXPECTED_OWNER_DEVICE_ID,
    ...overrides
  };
}

function baseStatus(overrides = {}) {
  const status = {
    ok: true,
    secretsExposed: false,
    commit: COMMIT,
    environment: { name: "staging", marked: true, databaseGuardActive: true, productionDatabaseRefused: false },
    storage: { state: "ready", adapter: "cloudflare-d1", durable: true },
    requiredConfiguration: {
      keys: [{ key: "HABITAT_OWNER_DEVICE_ID", configured: true, state: "configured" }],
      flags: [
        { key: "NEXUS_RUNTIME_ENABLED", enabled: false },
        { key: "HABITAT_MISSIONS_ENABLED", enabled: false },
        { key: "HABITAT_WORKFORCE_ENABLED", enabled: false }
      ]
    },
    authentication: { ownerDeviceConfigured: true, ownerDeviceCount: 1 },
    missions: { enabled: false },
    workforce: { enabled: false }
  };
  return { ...status, ...overrides };
}

function baseHealth(overrides = {}) {
  return { commit: COMMIT, nexus: { configured: false }, ...overrides };
}

function stagingFetch({ health = baseHealth(), status = baseStatus(), devices = [{ device_id: EXPECTED_OWNER_DEVICE_ID }], calls = [], failHealth = false, failStatus = false } = {}) {
  return async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", body: init.body });
    if (url === STAGING_BASE_URL + "/health") {
      if (failHealth) throw new Error("simulated_health_unreachable");
      return { ok: true, status: 200, async json() { return health; } };
    }
    if (url === STAGING_BASE_URL + "/system/status") {
      if (failStatus) throw new Error("simulated_status_unreachable");
      return { ok: true, status: 200, async json() { return status; } };
    }
    if (url === `https://api.cloudflare.com/client/v4/accounts/${STAGING_ACCOUNT}/d1/database/${STAGING_DB}/query`) {
      return { ok: true, status: 200, async json() { return { success: true, result: [{ results: devices }] }; } };
    }
    throw new Error("unexpected fetch url: " + url);
  };
}

test("M068-W01 workflow is manual-only, owner-only, staging-branch-only and fixed to 0040", () => {
  assert.ok(workflow.includes("name: Staging migration 0040 owner device rotation (owner dispatch)"));
  assert.ok(workflow.includes("workflow_dispatch:"));
  assert.ok(workflow.includes("expected_commit:"));
  assert.ok(workflow.includes("if: github.ref == 'refs/heads/staging/integration'"));
  assert.ok(workflow.includes('if [ "${ACTOR,,}" != "${OWNER,,}" ]; then'));
  assert.ok(workflow.includes("apply-staging-migration-0040"));
  assert.ok(workflow.includes('if ! [[ "${EXPECTED_COMMIT:-}" =~ ^[0-9a-f]{40}$ ]]; then'));
  assert.ok(workflow.includes('actual_head="$(git rev-parse HEAD)"'));
  assert.ok(workflow.includes('if [ "$actual_head" != "$EXPECTED_COMMIT" ]; then'));
  assert.ok(workflow.includes('if [ "${HEAD_COMMIT:-}" != "$EXPECTED_COMMIT" ]; then'));
  assert.ok(workflow.includes("persist-credentials: false"));
  const activeTriggers = workflow.split("\n").map((line) => line.trim()).filter((line) => /^(push|schedule|pull_request|workflow_call):$/.test(line));
  assert.deepEqual(activeTriggers, []);
  assert.equal(workflow.includes("permissions:\n  contents: read"), true);
  assert.equal(workflow.includes("group: habitat-staging-d1-operations"), true);
  assert.equal(workflow.includes("cancel-in-progress: false"), true);
});

test("M068-W02 workflow pins the staging account, staging D1, production guard, owner device and exact scope", () => {
  for (const required of [
    'SCOPE_FROM: "0040"',
    'SCOPE_EXPECT: "0040_ax_owner_device_rotation.sql"',
    'STAGING_MIGRATE_FROM: "0040"',
    'STAGING_MIGRATE_EXPECT: "0040_ax_owner_device_rotation.sql"',
    STAGING_ACCOUNT,
    STAGING_DB,
    PRODUCTION_DB,
    EXPECTED_OWNER_DEVICE_ID,
    'if [ "${TARGET,,}" = "${PRODUCTION,,}" ]; then',
    'if [ -z "${D1_TOKEN:-}" ]; then',
    "nothing was sent"
  ]) assert.ok(workflow.includes(required), "missing workflow guard: " + required);
  assert.equal((workflow.match(/STAGING_MIGRATE_FROM:/g) || []).length, 2, "preflight and migration steps both set the fixed scope");
  assert.equal((workflow.match(/STAGING_MIGRATE_EXPECT:/g) || []).length, 2, "preflight and migration steps both set the exact file");
  for (const line of workflow.split("\n")) {
    if (line.trim().startsWith("STAGING_MIGRATE_FROM:")) assert.equal(line.trim(), 'STAGING_MIGRATE_FROM: "0040"');
    if (line.trim().startsWith("STAGING_MIGRATE_EXPECT:")) assert.equal(line.trim(), 'STAGING_MIGRATE_EXPECT: "0040_ax_owner_device_rotation.sql"');
  }
  assert.equal((workflow.match(/EXPECTED_OWNER_DEVICE_ID: "android-/g) || []).length, 2, "pinned owner device in guard and preflight steps");
});

test("M068-W03 preflight runs before the migration runner and evidence is sanitized", () => {
  const preflightIndex = workflow.indexOf("scripts/staging-migrate-0040-preflight.mjs");
  const migrateIndex = workflow.indexOf("node scripts/staging-migrate.mjs");
  assert.ok(preflightIndex > -1 && migrateIndex > preflightIndex, "live preflight must run before migration-capable path");
  assert.ok(workflow.includes("staging-migration-0040-preflight.json"));
  assert.ok(workflow.includes("staging-migration-0040-evidence.json"));
  assert.ok(workflow.includes("name: staging-migration-0040-evidence"));
  assert.ok(workflow.includes("retention-days: 30"));
  assert.equal(/wrangler d1 execute|curl .*\/query|sqlite3/i.test(workflow), false);
  assert.equal(/gh secret|gh variable|gh workflow run/i.test(workflow), false, "no secret/variable mutation or dispatch command");
});

test("M068-W04 workflow is registered in the staging D1 policy with the shared concurrency gate", () => {
  const result = validateRepository(ROOT);
  assert.deepEqual(result.errors, [], result.errors.join("\n"));
  const item = result.inspected.find((candidate) => candidate.path === ".github/workflows/staging-migrate-0040.yml");
  assert.ok(item, "0040 workflow is inspected");
  assert.equal(item.entry.classification, "staging-d1");
  assert.equal(item.entry.scope, "staging");
  assert.equal(item.concurrency.topLevel.length, 1);
  assert.equal(item.concurrency.jobLevel.length, 0);
  assert.equal(item.concurrency.topLevel[0].group, "habitat-staging-d1-operations");
  assert.equal(item.concurrency.topLevel[0].cancelInProgress, "false");
});

test("M068-P01 exact valid local configuration passes the pure guard", () => {
  const result = validatePreflightConfig({ env: baseEnv(), headCommit: COMMIT });
  assert.equal(result.ok, true);
  assert.equal(result.expectedCommit, COMMIT);
  assert.equal(result.ownerDeviceId, EXPECTED_OWNER_DEVICE_ID);
  assert.equal(JSON.stringify(result).includes(TOKEN), false, "guard result never echoes the token");
});

test("M068-P02 owner, confirmation and exact approved commit mismatches are rejected", () => {
  const cases = [
    [{ ACTOR: "someone-else" }, "owner_required"],
    [{ ACTOR: "", OWNER: "" }, "owner_required"],
    [{ CONFIRM: "" }, "confirmation_missing"],
    [{ CONFIRM: "apply-staging-migration-0039" }, "confirmation_mismatch"],
    [{ CONFIRM: " apply-staging-migration-0040 " }, "confirmation_mismatch"],
    [{ EXPECTED_COMMIT: "ABC" }, "expected_commit_invalid"],
    [{ EXPECTED_COMMIT: "C".repeat(40) }, "expected_commit_invalid"],
    [{ EXPECTED_COMMIT: "d".repeat(40) }, "commit_mismatch"]
  ];
  for (const [overrides, code] of cases) {
    const result = validatePreflightConfig({ env: baseEnv(overrides), headCommit: COMMIT });
    assert.equal(result.ok, false, JSON.stringify(overrides));
    assert.equal(result.code, code, JSON.stringify(overrides));
  }
  assert.equal(validatePreflightConfig({ env: baseEnv(), headCommit: null }).code, "head_commit_unavailable");
});

test("M068-P03 broad scope, unexpected migration expectation, missing credentials and owner pin mismatch are rejected before network", async () => {
  const cases = [
    [{ STAGING_MIGRATE_FROM: "" }, "broad_migration_scope"],
    [{ STAGING_MIGRATE_FROM: "0001" }, "broad_migration_scope"],
    [{ STAGING_MIGRATE_FROM: "0039" }, "broad_migration_scope"],
    [{ STAGING_MIGRATE_EXPECT: "" }, "scope_violation"],
    [{ STAGING_MIGRATE_EXPECT: "0039_ax_scheduler_findings.sql" }, "scope_violation"],
    [{ STAGING_MIGRATE_EXPECT: EXPECTED_MIGRATION + ",0041_other.sql" }, "scope_violation"],
    [{ HABITAT_D1_API_TOKEN: "" }, "missing_credentials"],
    [{ HABITAT_D1_API_TOKEN: "   " }, "missing_credentials"],
    [{ EXPECTED_OWNER_DEVICE_ID: "android-other-device" }, "owner_device_pin_mismatch"],
    [{ EXPECTED_OWNER_DEVICE_ID: "" }, "owner_device_pin_mismatch"]
  ];
  for (const [overrides, code] of cases) {
    const calls = [];
    const report = await runPreflight({ env: baseEnv(overrides), fetchImpl: stagingFetch({ calls }), rootDir: ROOT, headCommit: COMMIT });
    assert.equal(report.ok, false, JSON.stringify(overrides));
    assert.equal(report.code, code, JSON.stringify(overrides));
    assert.equal(calls.length, 0, "rejected local guard performs no network request: " + JSON.stringify(overrides));
  }
});

test("M068-P04 production identity, production guard and account or staging mismatches are rejected before network", () => {
  const cases = [
    [{ STAGING_D1_DATABASE_ID: PRODUCTION_DB }, "production_identity_rejected"],
    [{ STAGING_D1_DATABASE_ID: PRODUCTION_DB, PRODUCTION_D1_DATABASE_ID: PRODUCTION_DB }, "production_identity_rejected"],
    [{ STAGING_D1_DATABASE_ID: "11111111-1111-4111-8111-111111111111" }, "staging_identity_mismatch"],
    [{ PRODUCTION_D1_DATABASE_ID: STAGING_DB }, "production_identity_rejected"],
    [{ PRODUCTION_D1_DATABASE_ID: "22222222-2222-4222-8222-222222222222" }, "production_guard_mismatch"],
    [{ PRODUCTION_D1_DATABASE_ID: "" }, "production_guard_mismatch"],
    [{ CLOUDFLARE_ACCOUNT_ID: "00000000000000000000000000000000" }, "account_identity_mismatch"],
    [{ STAGING_D1_DATABASE_ID: "not-a-uuid" }, "staging_identity_mismatch"]
  ];
  for (const [overrides, code] of cases) {
    const result = validatePreflightConfig({ env: baseEnv(overrides), headCommit: COMMIT });
    assert.equal(result.ok, false, JSON.stringify(overrides));
    assert.equal(result.code, code, JSON.stringify(overrides));
  }
});

test("M068-P05 migration scope rejects missing, duplicate, later, renamed or modified files", () => {
  const fixture = mkdtempSync(path.join(tmpdir(), "m068-scope-"));
  try {
    mkdirSync(path.join(fixture, "migrations"));
    const expectedSource = path.join(ROOT, "migrations", EXPECTED_MIGRATION);
    const target = path.join(fixture, "migrations", EXPECTED_MIGRATION);
    copyFileSync(expectedSource, target);
    assert.equal(validateMigrationScope({ rootDir: fixture }).ok, true);

    writeFileSync(path.join(fixture, "migrations", "0040_ax_extra.sql"), "SELECT 1;\n");
    let result = validateMigrationScope({ rootDir: fixture });
    assert.equal(result.ok, false);
    assert.equal(result.code, "unexpected_migration_file");
    rmSync(path.join(fixture, "migrations", "0040_ax_extra.sql"));

    writeFileSync(path.join(fixture, "migrations", "0041_ax_later.sql"), "SELECT 1;\n");
    result = validateMigrationScope({ rootDir: fixture });
    assert.equal(result.ok, false);
    assert.equal(result.code, "unexpected_later_migration");
    rmSync(path.join(fixture, "migrations", "0041_ax_later.sql"));

    writeFileSync(target, readFileSync(target, "utf8") + "\n-- modified after review\n");
    result = validateMigrationScope({ rootDir: fixture });
    assert.equal(result.ok, false);
    assert.equal(result.code, "migration_checksum_mismatch");
    rmSync(target);

    result = validateMigrationScope({ rootDir: fixture });
    assert.equal(result.ok, false);
    assert.equal(result.code, "migration_missing");
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
  assert.equal(validateMigrationScope({ rootDir: ROOT, from: "0010", expect: EXPECTED_MIGRATION }).code, "broad_migration_scope");
  assert.equal(validateMigrationScope({ rootDir: ROOT, from: "0040", expect: "0039_ax_scheduler_findings.sql" }).code, "scope_violation");
  assert.equal(createHash("sha256").update(readFileSync(path.join(ROOT, "migrations", EXPECTED_MIGRATION), "utf8"), "utf8").digest("hex"), EXPECTED_MIGRATION_SHA256);
});

test("M068-P06 live health identity failures stop before /system/status or D1", async () => {
  const failures = [
    [stagingFetch({ failHealth: true }), "health_unreachable"],
    [stagingFetch({ health: baseHealth({ commit: "e".repeat(40) }) }), "health_commit_mismatch"],
    [stagingFetch({ health: baseHealth({ nexus: { configured: true } }) }), "nexus_not_disabled"]
  ];
  for (const [fetchImpl, code] of failures) {
    const calls = [];
    const wrapped = async (url, init) => {
      calls.push(url);
      return fetchImpl(url, init);
    };
    const result = await verifyLiveStagingIdentity({ fetchImpl: wrapped, expectedCommit: COMMIT });
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
    assert.equal(calls.length, 1, "health failure never reaches /system/status or D1");
  }
});

test("M068-P07 live /system/status identity failures stop before the D1 device query", async () => {
  const cases = [
    [baseStatus({ ok: false }), "system_status_not_ok"],
    [baseStatus({ secretsExposed: true }), "secrets_exposure_assertion_failed"],
    [baseStatus({ commit: "f".repeat(40) }), "system_status_commit_mismatch"],
    [baseStatus({ environment: { name: "production", marked: false, databaseGuardActive: false, productionDatabaseRefused: false } }), "environment_not_marked_staging"],
    [baseStatus({ environment: { name: "staging", marked: true, databaseGuardActive: false, productionDatabaseRefused: false } }), "database_guard_not_active"],
    [baseStatus({ environment: { name: "staging", marked: true, databaseGuardActive: true, productionDatabaseRefused: true } }), "database_guard_not_active"],
    [baseStatus({ storage: { state: "degraded", adapter: "process-local", durable: false } }), "storage_not_ready"],
    [baseStatus({ requiredConfiguration: { keys: [{ key: "HABITAT_OWNER_DEVICE_ID", configured: false }], flags: [] } }), "owner_device_not_configured"],
    [baseStatus({ authentication: { ownerDeviceConfigured: true, ownerDeviceCount: 2 } }), "owner_device_identity_mismatch"],
    [baseStatus({ requiredConfiguration: { keys: [{ key: "HABITAT_OWNER_DEVICE_ID", configured: true }], flags: [{ key: "NEXUS_RUNTIME_ENABLED", enabled: true }] } }), "autonomy_flag_enabled"],
    [baseStatus({ requiredConfiguration: { keys: [{ key: "HABITAT_OWNER_DEVICE_ID", configured: true }], flags: [{ key: "HABITAT_WORKFORCE_ENABLED", enabled: true }] } }), "autonomy_flag_enabled"],
    [baseStatus({ missions: { enabled: true } }), "autonomy_flag_enabled"]
  ];
  for (const [status, code] of cases) {
    const calls = [];
    const fetchImpl = stagingFetch({ status, calls });
    const report = await runPreflight({ env: baseEnv(), fetchImpl, rootDir: ROOT, headCommit: COMMIT });
    assert.equal(report.ok, false, code);
    assert.equal(report.code, code);
    assert.equal(calls.length, 2, "status failure never reaches the D1 device query: " + code);
  }
  const calls = [];
  const report = await runPreflight({ env: baseEnv(), fetchImpl: stagingFetch({ failStatus: true, calls }), rootDir: ROOT, headCommit: COMMIT });
  assert.equal(report.code, "system_status_unreachable");
  assert.equal(calls.length, 2);
});

test("M068-P08 the read-only D1 device check accepts only the pinned owner device and stays on staging", async () => {
  const calls = [];
  const fetchImpl = stagingFetch({ calls });
  const ok = await verifyReadOnlyDeviceIdentity({ fetchImpl, accountId: STAGING_ACCOUNT, stagingId: STAGING_DB, token: TOKEN });
  assert.equal(ok.ok, true);
  assert.equal(ok.maskedDeviceId, EXPECTED_OWNER_DEVICE_MASKED);
  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(url.hostname, "api.cloudflare.com");
  assert.ok(url.pathname.includes(`/accounts/${STAGING_ACCOUNT}/d1/database/${STAGING_DB}/query`));
  const body = JSON.parse(calls[0].body);
  assert.match(body.sql, /^\s*SELECT\s+device_id\s+FROM\s+habitat_paired_devices/i);
  assert.equal(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE)\b/i.test(body.sql), false, "only a read-only SELECT is sent");

  for (const devices of [[], [{ device_id: "android-other-device" }], [{ device_id: EXPECTED_OWNER_DEVICE_ID }, { device_id: "android-second" }]]) {
    const result = await verifyReadOnlyDeviceIdentity({
      fetchImpl: stagingFetch({ devices }),
      accountId: STAGING_ACCOUNT,
      stagingId: STAGING_DB,
      token: TOKEN
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "owner_device_identity_mismatch");
  }
  const wrongTarget = await verifyReadOnlyDeviceIdentity({ fetchImpl, accountId: STAGING_ACCOUNT, stagingId: PRODUCTION_DB, token: TOKEN });
  assert.equal(wrongTarget.code, "staging_identity_mismatch");
  const missingToken = await verifyReadOnlyDeviceIdentity({ fetchImpl, accountId: STAGING_ACCOUNT, stagingId: STAGING_DB, token: "" });
  assert.equal(missingToken.code, "missing_credentials");
  assert.equal(maskOwnerDeviceId("android-12345678-1234-1234-1234-123456789abc"), "android-123456…9abc");
});

test("M068-P09 successful preflight emits sanitized evidence and performs only three read-only reads", async () => {
  const calls = [];
  const report = await runPreflight({ env: baseEnv(), fetchImpl: stagingFetch({ calls }), rootDir: ROOT, headCommit: COMMIT });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.mode, "preflight");
  assert.equal(report.writesAttempted, false);
  assert.deepEqual(report.scope.selected, [EXPECTED_MIGRATION]);
  assert.equal(report.scope.sha256, EXPECTED_MIGRATION_SHA256);
  assert.equal(report.checks.ownerDevice.maskedDeviceId, EXPECTED_OWNER_DEVICE_MASKED);
  assert.equal(report.checks.ownerDevice.activePairedDevices, 1);
  assert.equal(report.checks.systemStatus.secretsExposed, false);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((call) => new URL(call.url).pathname), ["/health", "/system/status", `/client/v4/accounts/${STAGING_ACCOUNT}/d1/database/${STAGING_DB}/query`]);
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes(TOKEN), false, "evidence contains no token");
  assert.equal(serialized.includes(EXPECTED_OWNER_DEVICE_ID), false, "evidence contains only the masked owner device id");
  assert.equal(serialized.includes(EXPECTED_OWNER_DEVICE_MASKED), true);
  assert.equal(existsSync(path.join(ROOT, "deploy", "render.staging.yaml")), false, "stale blueprint duplicate is retired");
});
