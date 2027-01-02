import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPORT = path.join(ROOT, ".scratch", "mission-048", "acceptance.json");

test("mission 048: one bounded execution context is cancelled at every safe boundary", () => {
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "mission-048-cancellation-acceptance.mjs")], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    // The acceptance script builds several file-backed SQLite mission environments (about 80-95 s
    // on a fast host). The full suite runs this concurrently with other SQLite-heavy tests, so the
    // child needs headroom without changing any assertion or the bounded script itself.
    timeout: 360_000
  });
  const report = JSON.parse(readFileSync(REPORT, "utf8"));
  assert.equal(report.failed, 0, JSON.stringify(report.checks.filter((check) => !check.ok)));
  assert.equal(report.passed, 18);
  assert.equal(report.liveD1, false, "simulated SQLite persistence is never reported as live D1");
  assert.equal(report.merged, false);
  assert.equal(report.deployed, false);
  assert.equal(report.migrated, false);
  assert.equal(report.recurringEnabled, false);
  assert.equal(report.externalCalls, false);
  const names = new Set(report.checks.map((check) => check.name));
  for (const required of [
    "layer.schedulerToEngine",
    "layer.runIdPropagation",
    "layer.signalPropagation",
    "layer.deadlinePropagation",
    "layer.executorReachedAndVerified",
    "cancel.beforeMissionWork",
    "cancel.betweenMissions",
    "cancel.betweenTasks",
    "cancel.noSubsequentTaskStarts",
    "cancel.startedTaskFinishesVerification",
    "cancel.interruptionIsDurable",
    "deadline.betweenTasks",
    "deadline.interruptionIsDurable",
    "deadline.beforeMissionWork",
    "advancement.recoverIsAlias",
    "lanes.workOrderAndGraphStopAfterAbort",
    "scheduler.timeoutAbortsAndRecords",
    "disabled.missionsSkippedNotFailed"
  ]) {
    assert.equal(names.has(required), true, "missing acceptance check " + required);
  }
});
