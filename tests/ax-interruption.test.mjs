import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const child = new URL("./fixtures/ax-intake-barrier-child.mjs", import.meta.url).pathname;
const run = (phase, dbPath) => execFileSync(process.execPath, [child, phase, dbPath], { encoding: "utf8" });

test("a process killed between task insert and admission insert is repaired exactly once", () => {
  const dir = mkdtempSync(join(tmpdir(), "ax-barrier-"));
  const dbPath = join(dir, "ledger.sqlite");
  try {
    // The child dies at the barrier: exit code 9 proves it was killed inside intake.
    let exitCode = 0;
    try { run("barrier", dbPath); } catch (error) { exitCode = error.status; }
    assert.equal(exitCode, 9, "the child was terminated after the task insert");

    const first = JSON.parse(run("reconcile", dbPath));
    assert.equal(first.tasks, 1, "the task survived the interruption");
    assert.equal(first.scanned, 1);
    assert.equal(first.repaired, 1);
    assert.equal(first.admissions, 1, "reconciliation admitted the orphan exactly once");

    const second = JSON.parse(run("reconcile", dbPath));
    assert.equal(second.scanned, 0, "a second run finds nothing to repair");
    assert.equal(second.admissions, 1, "no duplicate admission was created");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
