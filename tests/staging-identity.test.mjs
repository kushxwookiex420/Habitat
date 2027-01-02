import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  PRODUCTION_D1_DATABASE_ID,
  STAGING_CLOUDFLARE_ACCOUNT_ID,
  STAGING_D1_DATABASE_ID,
  STAGING_D1_DATABASE_NAME,
  validatePinnedStagingIdentity
} from "../staging-identity.mjs";
import {
  READ_ONLY_SQL,
  auditIdentityEvidence,
  collectAudit,
  renderMarkdown,
  validateAuditGate,
  validateIdentity
} from "../scripts/staging-readonly-audit.mjs";
import { runStagingPreflight } from "../scripts/staging-preflight.mjs";
import { runStaging0036Preflight } from "../scripts/staging-preflight-0036.mjs";
import { runStagingMigration } from "../scripts/staging-migrate.mjs";
import { runD1StagingVerification } from "../scripts/d1-staging-verify.mjs";

const OTHER = "baaa7965-c723-4d42-831c-a9530762f726";
const OTHER_ACCOUNT = "1".repeat(32);
const TOKEN = "identity-test-token-do-not-print";

test("pinned staging identity is independent of environment values", () => {
  assert.equal(STAGING_D1_DATABASE_NAME, "ax-nexus-habitat-nonprod");
  assert.equal(STAGING_D1_DATABASE_ID, "0fdf1ac9-65a3-4e83-8042-f3fa52282068");
  assert.equal(PRODUCTION_D1_DATABASE_ID, "3a906029-bc64-4e2a-b648-163e34a2d502");
  assert.equal(STAGING_CLOUDFLARE_ACCOUNT_ID, "e43f2644d05e76ecbcf537d67480d607");
  const ok = validatePinnedStagingIdentity({
    accountId: STAGING_CLOUDFLARE_ACCOUNT_ID,
    stagingId: STAGING_D1_DATABASE_ID,
    productionId: PRODUCTION_D1_DATABASE_ID,
    token: TOKEN
  });
  assert.deepEqual(ok, { ok: true, code: null });
  assert.equal(validatePinnedStagingIdentity({
    accountId: STAGING_CLOUDFLARE_ACCOUNT_ID,
    stagingId: OTHER,
    productionId: PRODUCTION_D1_DATABASE_ID,
    token: TOKEN
  }).code, "staging_id_not_pinned");
  assert.equal(validatePinnedStagingIdentity({
    accountId: STAGING_CLOUDFLARE_ACCOUNT_ID,
    stagingId: STAGING_D1_DATABASE_ID,
    productionId: OTHER,
    token: TOKEN
  }).code, "production_id_not_pinned");
  assert.equal(validatePinnedStagingIdentity({
    accountId: OTHER_ACCOUNT,
    stagingId: STAGING_D1_DATABASE_ID,
    productionId: PRODUCTION_D1_DATABASE_ID,
    token: TOKEN
  }).code, "account_id_not_pinned");
  assert.equal(validatePinnedStagingIdentity({
    accountId: STAGING_CLOUDFLARE_ACCOUNT_ID,
    stagingId: OTHER,
    productionId: OTHER,
    token: TOKEN
  }).code, "staging_is_production");
});

test("audit identity validation refuses values that only match each other but not the pin", () => {
  const base = { accountId: STAGING_CLOUDFLARE_ACCOUNT_ID, stagingId: STAGING_D1_DATABASE_ID, productionId: PRODUCTION_D1_DATABASE_ID, token: TOKEN };
  assert.equal(validateIdentity(base).ok, true);
  assert.equal(validateIdentity({ ...base, stagingId: OTHER }).code, "staging_id_not_pinned");
  assert.equal(validateIdentity({ ...base, productionId: OTHER }).code, "production_id_not_pinned");
  assert.equal(validateIdentity({ ...base, accountId: OTHER_ACCOUNT }).code, "account_id_not_pinned");
  const gate = { confirm: "read-only-staging-audit", actor: "kushxwookiex420", ref: "refs/heads/staging/integration", ...base };
  assert.equal(validateAuditGate(gate).ok, true);
  assert.equal(validateAuditGate({ ...gate, stagingId: OTHER }).code, "staging_id_not_pinned");
  assert.equal(validateAuditGate({ ...gate, productionId: OTHER }).code, "production_id_not_pinned");
  assert.equal(validateAuditGate({ ...gate, accountId: OTHER_ACCOUNT }).code, "account_id_not_pinned");
  for (const result of [validateIdentity({ ...base, stagingId: OTHER }), validateAuditGate({ ...gate, stagingId: OTHER })]) {
    const printed = JSON.stringify(result);
    assert.equal(printed.includes(OTHER), false, "refusal carries a code, not the id");
    assert.equal(printed.includes(TOKEN), false, "refusal carries no token");
  }
});

test("migration and D1 verification refuse a non-pinned staging id before any request", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; throw new Error("must not be called"); };
  const base = {
    CLOUDFLARE_ACCOUNT_ID: STAGING_CLOUDFLARE_ACCOUNT_ID,
    HABITAT_D1_API_TOKEN: TOKEN,
    PRODUCTION_D1_DATABASE_ID: PRODUCTION_D1_DATABASE_ID
  };
  for (const [stagingId, productionId, accountId, expected] of [
    [OTHER, PRODUCTION_D1_DATABASE_ID, STAGING_CLOUDFLARE_ACCOUNT_ID, "staging_id_not_pinned"],
    [STAGING_D1_DATABASE_ID, OTHER, STAGING_CLOUDFLARE_ACCOUNT_ID, "production_id_not_pinned"],
    [STAGING_D1_DATABASE_ID, PRODUCTION_D1_DATABASE_ID, OTHER_ACCOUNT, "account_id_not_pinned"],
    [PRODUCTION_D1_DATABASE_ID, PRODUCTION_D1_DATABASE_ID, STAGING_CLOUDFLARE_ACCOUNT_ID, "staging_is_production"]
  ]) {
    const env = {
      ...base,
      STAGING_D1_DATABASE_ID: stagingId,
      PRODUCTION_D1_DATABASE_ID: productionId,
      CLOUDFLARE_ACCOUNT_ID: accountId
    };
    const migration = await runStagingMigration({ env, fetchImpl });
    assert.equal(migration.ok, false, expected);
    assert.equal(migration.code, expected, "staging-migrate " + expected);
    assert.notEqual(migration.writesAttempted, true);
    const verify = await runD1StagingVerification({ env, fetchImpl, mode: "verify" });
    assert.equal(verify.ok, false, expected);
    assert.equal(verify.code, expected, "d1-staging-verify " + expected);
  }
  assert.equal(calls, 0, "no network request was attempted for any refused identity");
});

test("audit diagnostics include durable evidence status and never leak raw values", async () => {
  const fixtureStatus = [{
    state: "failed",
    code: "finding_write_failed",
    tick_id: "tick_abc123",
    recorded_at: "2026-12-31T12:00:00.000Z",
    updated_at: "2026-12-31T12:00:00.000Z",
    consecutive_failures: 3
  }];
  const tables = [
    "habitat_ax_control_flags", "habitat_ax_scheduler", "habitat_ax_supervisor_state",
    "habitat_ax_workforce_leases", "habitat_ax_workforce_executions", "habitat_ax_workforce_workers",
    "habitat_ax_task_deliveries", "habitat_ax_missions", "habitat_ax_scheduler_findings",
    "habitat_ax_scheduler_evidence_status", "habitat_ax_artifact_objects", "habitat_ax_artifact_manifests",
    "habitat_ax_artifact_verifications"
  ];
  const query = async sql => {
    if (sql === READ_ONLY_SQL.schema) return tables.map(name => ({ name, type: "table" }));
    if (sql.startsWith("SELECT name, type FROM pragma_table_info(")) return [{ name: "id", type: "TEXT" }];
    if (sql === READ_ONLY_SQL.control) return [{ key: "execution", value_json: JSON.stringify({ state: "paused", scheduler: { enabled: false, intervalMs: 300000 } }), updated_at: "2026-12-31T00:00:00.000Z" }];
    if (sql === READ_ONLY_SQL.scheduler) return [{ id: "primary", record_json: JSON.stringify({ enabled: false, lastOutcome: "interrupted" }), revision: 32, updated_at: "2026-12-31T00:00:00.000Z" }];
    if (sql === READ_ONLY_SQL.schedulerFindingsSummary) return [];
    if (sql === READ_ONLY_SQL.schedulerFindingsRecent) return [];
    if (sql === READ_ONLY_SQL.schedulerEvidenceStatus) return fixtureStatus;
    return [];
  };
  const identity = {
    accountSuffix: "d607",
    databaseSuffix: "2068",
    stagingDiffersFromProduction: true,
    databaseIdMatchesPinnedStaging: true,
    accountIdMatchesPinnedStaging: true,
    stagingIdentityPinned: true
  };
  const report = await collectAudit({ query, identity });
  assert.equal(report.schedulerFindings.status.available, true);
  assert.equal(report.schedulerFindings.status.state, "failed");
  assert.equal(report.schedulerFindings.status.code, "finding_write_failed");
  assert.equal(report.schedulerFindings.status.tickId, "tick_abc123");
  assert.equal(report.schedulerFindings.status.consecutiveFailures, 3);
  assert.equal(report.identity.databaseIdMatchesPinnedStaging, true);
  assert.equal(report.identity.accountIdMatchesPinnedStaging, true);
  assert.equal(report.identity.stagingIdentityPinned, true);
  const markdown = renderMarkdown(report);
  assert.match(markdown, /Last evidence persistence state:\*\* failed/);
  assert.match(markdown, /Last evidence persistence code:\*\* finding_write_failed/);
  assert.match(markdown, /Consecutive evidence failures:\*\* 3/);
  assert.equal(JSON.stringify(report).includes(TOKEN), false);
});

test("audit refuses to run against an unpinned staging identity from the CLI", async () => {
  const source = await readFile(new URL("../scripts/staging-readonly-audit.mjs", import.meta.url), "utf8");
  assert.equal(source.includes("configuredStagingId"), false, "no env-vs-env tautology remains");
  assert.match(source, /auditIdentityEvidence\(/);
  const pinnedEvidence = auditIdentityEvidence({
    accountId: STAGING_CLOUDFLARE_ACCOUNT_ID,
    stagingId: STAGING_D1_DATABASE_ID,
    productionId: PRODUCTION_D1_DATABASE_ID
  });
  assert.equal(pinnedEvidence.databaseIdMatchesPinnedStaging, true);
  assert.equal(pinnedEvidence.accountIdMatchesPinnedStaging, true);
  assert.equal(pinnedEvidence.productionGuardMatchesPinned, true);
  assert.equal(pinnedEvidence.stagingIdentityPinned, true);
  for (const mismatch of [
    { accountId: STAGING_CLOUDFLARE_ACCOUNT_ID, stagingId: OTHER, productionId: PRODUCTION_D1_DATABASE_ID },
    { accountId: OTHER_ACCOUNT, stagingId: STAGING_D1_DATABASE_ID, productionId: PRODUCTION_D1_DATABASE_ID },
    { accountId: STAGING_CLOUDFLARE_ACCOUNT_ID, stagingId: STAGING_D1_DATABASE_ID, productionId: OTHER }
  ]) {
    const evidence = auditIdentityEvidence(mismatch);
    assert.equal(evidence.stagingIdentityPinned, false, "stagingIdentityPinned requires the pinned staging id, account and production guard");
  }
  const workflow = await readFile(new URL("../.github/workflows/staging-readonly-audit.yml", import.meta.url), "utf8");
  assert.match(workflow, /pinned_staging="0fdf1ac9-65a3-4e83-8042-f3fa52282068"/);
  assert.match(workflow, /pinned_production="3a906029-bc64-4e2a-b648-163e34a2d502"/);
  assert.match(workflow, /pinned_account="e43f2644d05e76ecbcf537d67480d607"/);
  assert.match(workflow, /\[\[ "\$\{staging,,\}" == "\$pinned_staging" \]\]/);
  const migrateWorkflow = await readFile(new URL("../.github/workflows/staging-migrate.yml", import.meta.url), "utf8");
  assert.match(migrateWorkflow, /pinned_staging="0fdf1ac9-65a3-4e83-8042-f3fa52282068"/);
  assert.match(migrateWorkflow, /\[\[|if \[ "\$\{TARGET,,\}" != "\$pinned_staging" \]/);
});

test("staging preflight and 0036 preflight refuse a non-pinned staging identity before any request", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; throw new Error("must not be called"); };
  const env = {
    CLOUDFLARE_ACCOUNT_ID: STAGING_CLOUDFLARE_ACCOUNT_ID,
    HABITAT_D1_API_TOKEN: TOKEN,
    STAGING_D1_DATABASE_ID: OTHER,
    PRODUCTION_D1_DATABASE_ID: PRODUCTION_D1_DATABASE_ID
  };
  const report = await runStagingPreflight({ env: { ...env, STAGING_D1_CONFIRM: "provision" }, fetchImpl });
  assert.equal(report.ok, false);
  assert.ok(report.blockingCodes.includes("staging_id_not_pinned"));
  const check = report.checks.find(item => item.name === "database_identity_pinned");
  assert.equal(check.ok, false);
  const preflight = await runStaging0036Preflight({ env, fetchImpl, mode: "pre" });
  assert.equal(preflight.ok, false);
  assert.equal(preflight.code, "staging_id_not_pinned");
  assert.equal(calls, 0, "no network request was attempted for a refused identity");
});
