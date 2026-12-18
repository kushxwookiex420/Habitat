import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = readFileSync(
  new URL("../.github/workflows/habitat-task-worker.yml", import.meta.url),
  "utf8"
);

function jobBlock(name) {
  const jobsStart = workflow.indexOf("\njobs:");
  const lines = workflow.slice(jobsStart + 1).split("\n");
  const start = lines.findIndex((line) => line === "  " + name + ":");
  assert.ok(start >= 0, "job exists: " + name);
  const block = [];
  for (let index = start; index < lines.length; index += 1) {
    if (index > start && /^  [A-Za-z0-9_-]+:\s*$/.test(lines[index])) break;
    block.push(lines[index]);
  }
  return block.join("\n");
}

test("the default-branch workflow pins the gate source and checks out staging only in the gated worker job", () => {
  const gate = jobBlock("gate");
  const worker = jobBlock("worker");
  assert.match(gate, /uses: actions\/checkout@v4/);
  assert.match(gate, /ref:\s*\$\{\{\s*github\.sha\s*\}\}/);
  assert.match(gate, /git rev-parse HEAD/);
  assert.doesNotMatch(gate, /ref: staging\/integration/);
  assert.match(worker, /uses: actions\/checkout@v4/);
  assert.match(worker, /with:\s*\n\s+ref: staging\/integration/);
  assert.match(worker, /needs: gate/);
  assert.match(worker, /needs\.gate\.outputs\.execute == 'true'/);
  assert.doesNotMatch(worker, /ref: main/);
});

test("the checked-out worker path is the staging preflight and transport", () => {
  const worker = jobBlock("worker");
  assert.match(worker, /node scripts\/habitat-worker-preflight\.mjs/);
  assert.match(worker, /node scripts\/habitat-worker\.mjs/);
  // The staging host pin and the exit allowlist live in those checked-out files. This test pins the
  // ref that selects them; the staging suite asserts their contents.
  assert.match(worker, /ref: staging\/integration/);
});

test("a failed gated run opens one alert with the issues permission", () => {
  const worker = jobBlock("worker");
  assert.match(worker, /issues: write/);
  assert.match(worker, /if: failure\(\)/);
  assert.match(worker, /node scripts\/worker-alert\.mjs/);
  assert.match(worker, /RUN_ID: \$\{\{\s*github\.run_id\s*\}\}/);
  assert.match(worker, /FAILURE_CATEGORY: worker_run_failed/);
});

test("the worker still has a schedule and a manual dispatch entry", () => {
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /cron: "7,22,37,52 \* \* \* \*"/);
  assert.match(workflow, /concurrency:/);
  assert.match(workflow, /timeout-minutes: 10/);
  assert.match(workflow, /timeout-minutes: 5/);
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
