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
  assert.match(workflow, /cron: "7,22,37,52 \* \* \* \*"/);
  assert.match(workflow, /concurrency:/);
  assert.match(workflow, /timeout-minutes: 10/);
});

test("the schedule avoids round boundaries and keeps a fifteen-minute cadence", () => {
  const match = workflow.match(/cron: "([^"]+)"/);
  assert.ok(match, "a cron entry is required");
  const [minute, hour, day, month, weekday] = match[1].split(" ");
  assert.equal(hour + " " + day + " " + month + " " + weekday, "* * * *");
  const minutes = minute.split(",").map(Number);
  assert.equal(minutes.length, 4);
  for (const value of minutes) {
    assert.ok(Number.isInteger(value) && value >= 0 && value <= 59);
    // GitHub documents high load only at the start of each hour. This test keeps the run off the
    // round boundaries as a mitigation, not because the other three are documented peaks.
    assert.ok(![0, 15, 30, 45].includes(value), "a round boundary must not be used");
  }
  for (let index = 1; index < minutes.length; index += 1) {
    assert.equal(minutes[index] - minutes[index - 1], 15);
  }
});
