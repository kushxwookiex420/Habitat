import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPORT = path.join(ROOT, ".scratch", "mission-047", "acceptance.json");

test("mission 047: the canonical stack integrates every prior mission through one advancement authority", () => {
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "mission-047-canonical-stack-acceptance.mjs")], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024
  });
  const report = JSON.parse(readFileSync(REPORT, "utf8"));
  assert.equal(report.failed, 0, JSON.stringify(report.checks.filter((check) => !check.ok)));
  assert.ok(report.passed >= 24, "expected the full canonical-stack suite to run: " + report.passed);
  assert.equal(report.liveD1, false);
  assert.equal(report.merged, false);
  assert.equal(report.deployed, false);
  assert.equal(report.migrated, false);
  assert.equal(report.providerActivated, false);
  assert.equal(report.externalCalls, false);
});
