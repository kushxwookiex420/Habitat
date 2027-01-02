import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const SCRIPT = path.join(ROOT, "scripts", "mission-042-lifecycle-acceptance.mjs");

test("one mission survives an OS-process restart, recovery and idempotent replay", { timeout: 180_000 }, () => {
  const output = execFileSync(process.execPath, [SCRIPT], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 2 * 1024 * 1024
  });
  assert.match(output, /27\/27 checks passed/);
  assert.match(output, /mission msn_/);
  const evidence = JSON.parse(readFileSync(path.join(ROOT, ".scratch", "mission-042", "lifecycle.json"), "utf8"));
  assert.equal(evidence.passed, 27);
  assert.equal(evidence.failed, 0);
  assert.equal(evidence.liveD1, false, "the suite must not claim live D1 durability");
  assert.match(evidence.mode, /simulated persistence/);
});
