import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPORT = path.join(ROOT, ".scratch", "mission-049", "activation-guards.json");

test("mission 049: staging activation stays owner-dispatched, confirmed and non-production", () => {
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "mission-049-staging-activation-acceptance.mjs")], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000
  });
  const report = JSON.parse(readFileSync(REPORT, "utf8"));
  assert.equal(report.failed, 0, JSON.stringify(report.checks.filter((check) => !check.ok)));
  assert.equal(report.passed, report.checks.length);
  assert.equal(report.dispatched, false);
  assert.equal(report.migrated, false);
  assert.equal(report.deployed, false);
  assert.equal(report.recurringEnabled, false);
  assert.equal(report.networkCalls, false);
  assert.equal(report.liveD1, false);
  const names = new Set(report.checks.map((check) => check.name));
  for (const required of [
    "migration0032.manualDispatchOnly",
    "migration0032.exactConfirmation",
    "migration0032.stagingBranchOnly",
    "migration0032.nonProductionIdentity",
    "migrationGeneral.manualDispatchOnly",
    "gate.nonOwnerRefused",
    "gate.phraseMustBeExact",
    "gate.productionRefused",
    "gate.neverPrintsCredential",
    "workflows.noScheduledSql",
    "startup.noDdl",
    "startup.noAutomaticMigration",
    "scheduler.recurringOwnerGated",
    "scheduler.stagingOnlyTarget",
    "scheduler.healthIsGatedAndMonitored"
  ]) {
    assert.equal(names.has(required), true, "missing activation guard " + required);
  }
});
