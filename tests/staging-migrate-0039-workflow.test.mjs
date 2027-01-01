import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = readFileSync(new URL("../.github/workflows/staging-migrate-0039.yml", import.meta.url), "utf8");

test("0039 dispatch is manual-only, owner-only and staging-branch-only", () => {
  assert.match(workflow, /name: Staging migration 0039 scheduler evidence \\(owner dispatch\\)/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /if: github\\.ref == 'refs\\/heads\\/staging\\/integration'/);
  assert.ok(workflow.includes('if [ "${ACTOR,,}" != "${OWNER,,}" ]; then'));
  assert.match(workflow, /apply-staging-migration-0039/);
  assert.equal(/^[ \\t]*(push|schedule|pull_request):/m.test(workflow), false);
  assert.equal(/^[ \\t]*workflow_call:/m.test(workflow), false);
});

test("0039 dispatch is pinned to one migration and the independent staging identity", () => {
  assert.match(workflow, /SCOPE_FROM: "0039"/);
  assert.match(workflow, /SCOPE_EXPECT: "0039_ax_scheduler_findings\\.sql"/);
  assert.match(workflow, /STAGING_MIGRATE_FROM: "0039"/);
  assert.match(workflow, /STAGING_MIGRATE_EXPECT: "0039_ax_scheduler_findings\\.sql"/);
  assert.match(workflow, /0fdf1ac9-65a3-4e83-8042-f3fa52282068/);
  assert.match(workflow, /3a906029-bc64-4e2a-b648-163e34a2d502/);
  assert.match(workflow, /e43f2644d05e76ecbcf537d67480d607/);
  assert.ok(workflow.includes('if [ "${TARGET,,}" = "${PRODUCTION,,}" ]; then'));
  assert.match(workflow, /nothing was sent/);
  assert.equal((workflow.match(/STAGING_MIGRATE_EXPECT:/g) || []).length, 1);
  assert.equal((workflow.match(/STAGING_MIGRATE_FROM:/g) || []).length, 1);
});

test("0039 dispatch only invokes the guarded migration runner and emits evidence", () => {
  assert.match(workflow, /node scripts\\/staging-migrate\\.mjs/);
  assert.match(workflow, /staging-migration-0039-evidence\\.json/);
  assert.match(workflow, /staging-migration-0039-evidence/);
  assert.match(workflow, /retention-days: 30/);
  assert.equal(/wrangler d1 execute|curl .*\\/query|sqlite3/i.test(workflow), false);
});
