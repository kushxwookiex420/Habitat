import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = readFileSync(
  new URL("../.github/workflows/habitat-task-worker.yml", import.meta.url),
  "utf8"
);

test("the default-branch workflow checks out the staging branch explicitly", () => {
  // A schedule event runs the file on the default branch. Without an explicit ref, checkout would
  // give the job main's worker code instead of the code the staging service runs.
  assert.match(workflow, /uses: actions\/checkout@v4/);
  assert.match(workflow, /with:\s*\n\s+ref: staging\/integration/);
  assert.doesNotMatch(workflow, /ref: \$\{\{/);
  assert.doesNotMatch(workflow, /ref: main/);
});

test("the checked-out worker path is the staging preflight and transport", () => {
  assert.match(workflow, /node scripts\/habitat-worker-preflight\.mjs/);
  assert.match(workflow, /node scripts\/habitat-worker\.mjs/);
  // The staging host pin and the exit allowlist live in those checked-out files. This test pins the
  // ref that selects them; the staging suite asserts their contents.
  assert.match(workflow, /ref: staging\/integration/);
});

test("a failed run opens one alert with the issues permission", () => {
  assert.match(workflow, /issues: write/);
  assert.match(workflow, /if: failure\(\)/);
  assert.match(workflow, /node scripts\/worker-alert\.mjs/);
  assert.match(workflow, /RUN_ID: \$\{\{ github\.run_id \}\}/);
  assert.match(workflow, /FAILURE_CATEGORY: worker_run_failed/);
});

test("the worker still has a schedule and a manual dispatch entry", () => {
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /cron: "\*\/15 \* \* \* \*"/);
  assert.match(workflow, /concurrency:/);
  assert.match(workflow, /timeout-minutes: 10/);
});
