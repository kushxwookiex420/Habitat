import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const child = new URL("./fixtures/ax-restart-child.mjs", import.meta.url).pathname;
const run = (phase, dbPath, workerId) =>
  JSON.parse(execFileSync(process.execPath, [child, phase, dbPath, workerId], { encoding: "utf8" }));

test("a different worker identity reclaims expired work and the stale owner is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "ax-reclaim-"));
  const dbPath = join(dir, "ledger.sqlite");
  try {
    // Process A: claim, one completed action, abrupt exit without completing.
    const a = run("a", dbPath, "worker-a");
    assert.equal(a.claimed, true);
    assert.equal(a.steps, 2);

    // Process B: fresh memory, different identity. Sweep the expired lease, reclaim, transfer ownership.
    const r = run("r", dbPath, "worker-b");
    assert.equal(r.taskId, a.taskId);
    assert.equal(r.reclaimed, true, "worker-b reclaims the expired task through the ledger");
    assert.equal(r.transfer, true, "checkpoint ownership follows the reclaimed lease");
    assert.equal(r.ownerBefore, "worker-a");
    assert.equal(r.transferOwner, "worker-b");
    assert.deepEqual(r.completedSteps, ["repo.read"]);
    assert.deepEqual(r.pending, ["ci.read"], "the finished action is skipped, the unfinished one runs");
    assert.equal(r.progress, true);
    assert.equal(r.renewed, true);
    assert.equal(r.completed, true);
    assert.equal(r.stateAfter, "completed");
    assert.equal(r.evidenceStored, true);
    assert.deepEqual(r.history, ["load", "observation", "transfer", "observation"]);

    // Process A returns as a stale owner: every write must be refused.
    const s = run("s", dbPath, "worker-a");
    assert.equal(s.checkpointWrite, "checkpoint_conflict");
    assert.equal(s.progress, false, "a stale owner cannot record progress");
    assert.equal(s.renewed, false, "a stale owner cannot renew the lease");
    assert.equal(s.completed, false, "a stale owner cannot complete the task");
    assert.equal(s.stateAfter, "completed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
