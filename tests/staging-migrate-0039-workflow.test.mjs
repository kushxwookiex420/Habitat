import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = readFileSync(new URL("../.github/workflows/staging-migrate-0039.yml", import.meta.url), "utf8");

test("0039 dispatch is manual-only, owner-only and staging-branch-only", () => {
  assert.ok(workflow.includes("name: Staging migration 0039 scheduler evidence (owner dispatch)"));
  assert.ok(workflow.includes("workflow_dispatch:"));
  assert.ok(workflow.includes("if: github.ref == 'refs/heads/staging/integration'"));
  assert.ok(workflow.includes('if [ "${ACTOR,,}" != "${OWNER,,}" ]; then'));
  assert.ok(workflow.includes("apply-staging-migration-0039"));
  const activeTriggers = workflow.split("\n").map(line => line.trim()).filter(line => /^(push|schedule|pull_request|workflow_call):$/.test(line));
  assert.deepEqual(activeTriggers, []);
});

test("0039 dispatch is pinned to one migration and the independent staging identity", () => {
  for (const required of [
    'SCOPE_FROM: "0039"',
    'SCOPE_EXPECT: "0039_ax_scheduler_findings.sql"',
    'STAGING_MIGRATE_FROM: "0039"',
    'STAGING_MIGRATE_EXPECT: "0039_ax_scheduler_findings.sql"',
    "0fdf1ac9-65a3-4e83-8042-f3fa52282068",
    "3a906029-bc64-4e2a-b648-163e34a2d502",
    "e43f2644d05e76ecbcf537d67480d607",
    'if [ "${TARGET,,}" = "${PRODUCTION,,}" ]; then',
    "nothing was sent"
  ]) assert.ok(workflow.includes(required), "missing workflow guard: " + required);
  assert.equal((workflow.match(/STAGING_MIGRATE_EXPECT:/g) || []).length, 1);
  assert.equal((workflow.match(/STAGING_MIGRATE_FROM:/g) || []).length, 1);
});

test("0039 dispatch only invokes the guarded migration runner and emits evidence", () => {
  assert.ok(workflow.includes("node scripts/staging-migrate.mjs"));
  assert.ok(workflow.includes("staging-migration-0039-evidence.json"));
  assert.ok(workflow.includes("name: staging-migration-0039-evidence"));
  assert.ok(workflow.includes("retention-days: 30"));
  assert.equal(/wrangler d1 execute|curl .*\/query|sqlite3/i.test(workflow), false);
});
