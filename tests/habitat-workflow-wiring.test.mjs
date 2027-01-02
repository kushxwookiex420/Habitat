import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = name => readFileSync(new URL("../.github/workflows/" + name, import.meta.url), "utf8");

test("task worker workflow passes the environment names the worker reads", () => {
  const workflow = read("habitat-task-worker.yml");
  // The worker reads HABITAT_BASE_URL and HABITAT_WORKER_TOKEN. The base secret must be the one
  // that exists; HABITAT_STAGING_BASE_URL was never created, so a run would fail preflight.
  assert.match(workflow, /HABITAT_BASE_URL: \$\{\{ secrets\.HABITAT_BASE_URL \}\}/);
  assert.match(workflow, /HABITAT_WORKER_TOKEN: \$\{\{ secrets\.HABITAT_STAGING_TASKS_TOKEN \}\}/);
  assert.doesNotMatch(workflow, /HABITAT_STAGING_BASE_URL/);
  assert.match(workflow, /node scripts\/habitat-worker\.mjs/);
  assert.match(workflow, /timeout-minutes: 5/);
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /issues: write/);
  assert.match(workflow, /cron: "\*\/15 \* \* \* \*"/);
  // A failed run must open one durable alert keyed by run id, with no credential.
  assert.match(workflow, /if: failure\(\)/);
  assert.match(workflow, /node scripts\/worker-alert\.mjs/);
  assert.match(workflow, /RUN_ID: \$\{\{ github\.run_id \}\}/);
});

test("scheduler workflows use the gate variable and the token that exists", () => {
  const recurring = read("staging-scheduler-recurring.yml");
  assert.match(recurring, /vars\.HABITAT_STAGING_SCHEDULER_ENABLED/);
  assert.match(recurring, /issues: write/);
  assert.match(recurring, /HABITAT_AX_COMMAND_TOKEN/);
  assert.doesNotMatch(recurring, /NEXUS_RUNTIME_ENABLED:\s*"?true"?/);

  const health = read("staging-scheduler-health.yml");
  assert.match(health, /vars\.HABITAT_STAGING_SCHEDULER_ENABLED/);
  assert.match(health, /issues: write/);
  assert.match(health, /secrets\.HABITAT_D1_API_TOKEN/);
});
