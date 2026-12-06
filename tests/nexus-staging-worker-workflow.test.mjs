import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = readFileSync(
  new URL("../.github/workflows/habitat-staging-nexus-worker.yml", import.meta.url),
  "utf8"
);

test("staging NEXUS scheduler is disabled unless the owner explicitly enables it", () => {
  assert.match(workflow, /HABITAT_STAGING_AUTONOMY_ENABLED == 'true'/);
  assert.match(workflow, /inputs\.confirm_staging == 'staging'/);
  assert.match(workflow, /inputs\.run_once == true/);
  assert.match(workflow, /cron: ["']\*\/15 \* \* \* \*["']/);
});

test("scheduled worker is pinned to staging code and the exact staging service", () => {
  assert.match(workflow, /ref: staging\/integration/);
  assert.match(workflow, /https:\/\/habitat-staging-e3ie\.onrender\.com/);
  assert.match(workflow, /\.environment\.name == "staging"/);
  assert.match(workflow, /\.environment\.databaseGuardActive == true/);
  assert.match(workflow, /actual_commit.*expected_commit|expected_commit.*actual_commit/s);
});

test("D1 preflight proves staging differs from production and existing worker schema is present", () => {
  assert.match(workflow, /HABITAT_STAGING_D1_DATABASE_ID/);
  assert.match(workflow, /HABITAT_D1_DATABASE_ID/);
  assert.match(workflow, /staging,,\}.*production,,\}/s);
  assert.match(workflow, /habitat_command_tasks/);
  assert.match(workflow, /habitat_nexus_workers/);
  assert.match(workflow, /habitat_command_tasks_status_updated_at/);
  assert.match(workflow, /habitat_command_tasks_updated_at/);
});

test("worker tick is free-only and invokes the allowlisted one-shot runner", () => {
  assert.match(workflow, /NEXUS_RUNTIME_ENABLED: "true"/);
  assert.match(workflow, /NEXUS_FREE_ONLY: "true"/);
  assert.match(workflow, /node scripts\/nexus-tick\.mjs/);
  assert.match(workflow, /contents: read/);
  assert.doesNotMatch(workflow, /contents: write|actions: write|deploy-to-production|habitat-1-szzd/);
});
