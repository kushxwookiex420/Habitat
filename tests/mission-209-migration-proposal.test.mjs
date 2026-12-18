import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildStagingMigration0044Proposal,
  MIGRATION_0044_FILE,
  MIGRATION_0044_PATH,
  MIGRATION_0044_SHA256,
  MIGRATION_0044_CONFIRMATION,
  PRODUCTION_D1_DATABASE_ID
} from "../scripts/staging-migrate-0044.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW_PATH = path.join(ROOT, ".github", "workflows", "staging-migrate-0044.yml");
const SCRIPT_PATH = path.join(ROOT, "scripts", "staging-migrate-0044.mjs");
const MIGRATION_PATH = path.join(ROOT, MIGRATION_0044_PATH);
const STAGING_ID = "11111111-1111-4111-8111-111111111111";
const ACTOR = "kushxwookiex420";

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

function validEnv(overrides = {}) {
  return {
    HABITAT_STAGING_MIGRATION_0044_ENABLED: "true",
    HABITAT_STAGING_OWNER_APPROVED: "true",
    HABITAT_ENVIRONMENT: "staging",
    GITHUB_ACTOR: ACTOR,
    GITHUB_REPOSITORY_OWNER: ACTOR,
    STAGING_MIGRATE_0044_CONFIRM: MIGRATION_0044_CONFIRMATION,
    STAGING_MIGRATE_FROM: "0044",
    STAGING_MIGRATE_EXPECT: MIGRATION_0044_FILE,
    HABITAT_STAGING_D1_DATABASE_ID: STAGING_ID,
    HABITAT_STAGING_D1_EXPECTED_ID: STAGING_ID,
    HABITAT_D1_DATABASE_ID: PRODUCTION_D1_DATABASE_ID,
    ...overrides
  };
}

function assertReadOnlyResult(result) {
  assert.equal(result.networkUsed, false);
  assert.equal(result.mutationsPerformed, false);
  assert.equal(result.applySupported, false);
  assert.equal(result.secretsLogged, false);
}

test("M209 0044 proposal workflow is manual-only, read-only and owner/ref constrained", () => {
  const text = readFileSync(WORKFLOW_PATH, "utf8");
  const executable = text
    .replace(/^\s*#.*$/gm, "")
    .replace(/^\s*\/\/.*$/gm, "");

  assert.match(text, /read-only proposal\/preflight/i);
  assert.match(text, /default branch/i);
  assert.match(text, /`main`/);
  assert.match(text, /workflow_dispatch/);
  assert.match(text, /publication .* required before it becomes available|required before it becomes available/i);

  assert.match(executable, /^on:\s*\n\s+workflow_dispatch:/m);
  assert.doesNotMatch(executable, /^\s+(push|pull_request|schedule|workflow_call|workflow_run|issue_comment):/m);
  assert.match(executable, /github\.actor == github\.repository_owner/);
  assert.match(executable, /github\.ref == 'refs\/heads\/staging\/integration'/);
  assert.match(executable, /permissions:\s*\n\s+contents: read/);
  assert.match(executable, /node scripts\/staging-migrate-0044\.mjs --proposal --strict --summary/);
  assert.equal((executable.match(/^\s+run:/gm) || []).length, 1, "only the read-only proposal script runs");

  assert.doesNotMatch(executable, /secrets\./);
  assert.doesNotMatch(executable, /CLOUDFLARE_API_TOKEN|HABITAT_D1_API_TOKEN|Authorization:|Bearer /i);
  assert.doesNotMatch(executable, /\bcurl\b|\bwget\b|\bwrangler\b|api\.cloudflare\.com/i);
  assert.doesNotMatch(executable, /\bfetch\s*\(/);
  assert.doesNotMatch(executable, /--apply|--migrate\b|migrate-all/i);
  assert.doesNotMatch(executable, /applyScopedD1MigrationsForGuardedRunner|d1-staging-verify/);
});

test("M209 0044 proposal dependencies are present and exact", () => {
  const script = readFileSync(SCRIPT_PATH, "utf8");
  const code = stripComments(script);
  const migration = readFileSync(MIGRATION_PATH);
  const actualSha = createHash("sha256").update(migration).digest("hex");
  assert.equal(actualSha, MIGRATION_0044_SHA256);
  assert.equal(MIGRATION_0044_PATH, "migrations/" + MIGRATION_0044_FILE);
  assert.equal(path.basename(MIGRATION_PATH), MIGRATION_0044_FILE);

  const imports = [...code.matchAll(/^import\s+.*?\s+from\s+"([^"]+)";/gm)].map((match) => match[1]);
  assert.ok(imports.length > 0);
  for (const specifier of imports) {
    assert.match(specifier, /^node:/, "proposal script only imports Node built-ins");
    assert.doesNotMatch(specifier, /^node:(http|https|net|tls|dgram|child_process|sqlite)/);
  }
  assert.doesNotMatch(code, /\bfetch\s*\(/);
  assert.doesNotMatch(code, /api\.cloudflare\.com|wrangler|applyScopedD1|d1-staging-verify/i);
  assert.match(code, /applySupported:\s*false/);
  assert.match(code, /networkUsed:\s*false/);
  assert.match(code, /mutationsPerformed:\s*false/);

  const workflow = readFileSync(WORKFLOW_PATH, "utf8");
  for (const key of [
    "HABITAT_STAGING_MIGRATION_0044_ENABLED",
    "HABITAT_STAGING_OWNER_APPROVED",
    "HABITAT_ENVIRONMENT",
    "GITHUB_ACTOR",
    "GITHUB_REPOSITORY_OWNER",
    "STAGING_MIGRATE_0044_CONFIRM",
    "STAGING_MIGRATE_FROM",
    "STAGING_MIGRATE_EXPECT",
    "HABITAT_STAGING_D1_DATABASE_ID",
    "HABITAT_STAGING_D1_EXPECTED_ID",
    "HABITAT_D1_DATABASE_ID"
  ]) {
    assert.match(workflow, new RegExp(key + ":"), key);
  }
});

test("M209 0044 proposal validates the exact single-file scope and never mutates", () => {
  const result = buildStagingMigration0044Proposal({ env: validEnv() });
  assert.equal(result.ok, true, JSON.stringify(result.reasons));
  assert.equal(result.status, "ready_for_owner_review");
  assert.equal(result.reason, null);
  assert.equal(result.proposal.migration.path, MIGRATION_0044_PATH);
  assert.equal(result.proposal.migration.filename, MIGRATION_0044_FILE);
  assert.equal(result.proposal.migration.expectedSha256, MIGRATION_0044_SHA256);
  assert.equal(result.proposal.migration.actualSha256, MIGRATION_0044_SHA256);
  assert.equal(result.proposal.migration.hashMatches, true);
  assert.deepEqual(result.proposal.scope.expectedFiles, [MIGRATION_0044_FILE]);
  assert.equal(result.proposal.scope.exactSingleFile, true);
  assert.equal(result.proposal.target.databaseIdentityBound, true);
  assert.equal(result.proposal.target.productionDatabaseExcluded, true);
  assertReadOnlyResult(result);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(STAGING_ID), false);
  assert.equal(serialized.includes(PRODUCTION_D1_DATABASE_ID), false);
});

test("M209 0044 proposal rejects missing, malformed, mismatched and production-target inputs", () => {
  const cases = [
    [{ HABITAT_STAGING_MIGRATION_0044_ENABLED: undefined }, "missing enabled"],
    [{ HABITAT_STAGING_OWNER_APPROVED: undefined }, "missing owner approval"],
    [{ HABITAT_STAGING_MIGRATION_0044_ENABLED: "TRUE" }, "wrong enabled value"],
    [{ HABITAT_STAGING_OWNER_APPROVED: "1" }, "wrong owner approval value"],
    [{ HABITAT_ENVIRONMENT: "production" }, "wrong environment"],
    [{ GITHUB_ACTOR: "someone-else" }, "wrong actor"],
    [{ STAGING_MIGRATE_0044_CONFIRM: "wrong" }, "wrong confirmation"],
    [{ STAGING_MIGRATE_FROM: "0001" }, "wrong scope start"],
    [{ STAGING_MIGRATE_EXPECT: "0043_ax_approval_lifecycle_integrity.sql" }, "wrong scope file"],
    [{ HABITAT_STAGING_D1_DATABASE_ID: PRODUCTION_D1_DATABASE_ID, HABITAT_STAGING_D1_EXPECTED_ID: PRODUCTION_D1_DATABASE_ID }, "staging equals production"],
    [{ HABITAT_D1_DATABASE_ID: STAGING_ID }, "target equals production variable"],
    [{ HABITAT_STAGING_D1_EXPECTED_ID: "22222222-2222-4222-8222-222222222222" }, "expected database mismatch"],
    [{ HABITAT_STAGING_D1_DATABASE_ID: "not-a-uuid" }, "malformed staging id"],
    [{ HABITAT_D1_DATABASE_ID: "" }, "missing production id"]
  ];
  for (const [overrides, label] of cases) {
    const env = validEnv(overrides);
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete env[key];
    }
    const result = buildStagingMigration0044Proposal({ env });
    assert.equal(result.ok, false, label);
    assert.equal(result.status, "rejected", label);
    assert.ok(result.reasons.length > 0, label);
    assertReadOnlyResult(result);
  }

  const wrongHash = buildStagingMigration0044Proposal({
    env: validEnv(),
    migrationBytes: Buffer.from("CREATE TABLE rogue (id TEXT);")
  });
  assert.equal(wrongHash.ok, false);
  assert.ok(wrongHash.reasons.includes("migration_sha256_mismatch"));
  assertReadOnlyResult(wrongHash);

  const wrongPath = buildStagingMigration0044Proposal({
    env: validEnv(),
    migrationPath: "migrations/0043_ax_approval_lifecycle_integrity.sql"
  });
  assert.equal(wrongPath.ok, false);
  assert.ok(wrongPath.reasons.includes("migration_path_not_allowed"));
  assertReadOnlyResult(wrongPath);
});

test("M209 0044 proposal CLI runs safely with the included migration file", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "m209-proposal-"));
  const summary = path.join(dir, "summary.md");
  writeFileSync(summary, "");
  const env = {
    ...validEnv(),
    GITHUB_STEP_SUMMARY: summary
  };
  const output = execFileSync(
    process.execPath,
    [SCRIPT_PATH, "--proposal", "--strict", "--summary"],
    { env, encoding: "utf8" }
  );
  const parsed = JSON.parse(output);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.applySupported, false);
  assert.equal(parsed.networkUsed, false);
  assert.equal(parsed.mutationsPerformed, false);
  const summaryText = readFileSync(summary, "utf8");
  assert.match(summaryText, /READY FOR OWNER REVIEW/);
  assert.match(summaryText, /No network request, no D1 access and no migration apply occurred/);
});
