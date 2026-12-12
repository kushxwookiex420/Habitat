import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

test("mission 045: one authoritative advancement loop survives replay, restart, verification and escalation", () => {
  const root = process.cwd();
  const output = execFileSync(process.execPath, ["scripts/mission-045-unified-advance-acceptance.mjs"], {
    cwd: root,
    encoding: "utf8",
    timeout: 180_000
  });
  assert.match(output, /19\/19 checks passed/);
  const report = JSON.parse(readFileSync(path.join(root, ".scratch", "mission-045", "advance.json"), "utf8"));
  assert.equal(report.failed, 0);
  assert.equal(report.passed, report.checks.length);
  assert.equal(report.liveD1, false, "simulated SQLite persistence is never reported as live D1");
  const names = new Set(report.checks.map((check) => check.name));
  for (const required of [
    "tick.onePath",
    "replay.noDuplicateWork",
    "restart.childAdvanced",
    "verification.dependentBlocked",
    "ambiguous.escalatedNotReassigned",
    "ambiguous.durableBeforeNotificationFailure",
    "blocked.schemaMissing",
    "approval.workStayedGated",
    "emergencyStop.noAdvance"
  ]) {
    assert.equal(names.has(required), true, "missing acceptance check " + required);
  }
});
