import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const child = new URL("./fixtures/ax-integrated-child.mjs", import.meta.url).pathname;
const run = (phase, dbPath, workerId) =>
  JSON.parse(execFileSync(process.execPath, [child, phase, dbPath, workerId], { encoding: "utf8" }));

test("the integrated worker recovers across identities and rejects the stale owner while the lease is live", () => {
  const dir = mkdtempSync(join(tmpdir(), "ax-integrated-"));
  const dbPath = join(dir, "ledger.sqlite");
  try {
    // Process A: real runWorker through executeOnce, executes the handler, stops before completing.
    const a = run("a", dbPath, "worker-a");
    assert.equal(a.status, "running");
    assert.match(a.evidence, /ci\.status/);
    assert.deepEqual(a.history, ["load", "observation"]);

    // Process B: sweeps the expired lease, reclaims, transfers checkpoints, skips the finished action.
    const b = run("b", dbPath, "worker-b");
    assert.equal(b.swept, true);
    assert.equal(b.reclaimed, true);
    assert.equal(b.transfer, true);
    assert.match(b.skipped, /skipped previously completed ci\.status/);
    assert.equal(b.owner, "worker-b");
    assert.equal(b.leaseOwner, "worker-b");
    assert.equal(b.taskState, "running", "B leaves the task running for the stale-owner test");

    // Process C: the original identity tries all four writes while B holds a live lease.
    const c = run("c", dbPath, "worker-a");
    assert.equal(c.checkpointWrite, "checkpoint_conflict");
    assert.equal(c.progress, false);
    assert.equal(c.renewed, false);
    assert.equal(c.completed, false);
    assert.equal(c.taskState, "running", "the task was still running when A was rejected");
    assert.equal(c.leaseOwner, "worker-b");

    // Process B finishes what it owns and reads the ledger back.
    const d = run("d", dbPath, "worker-b");
    assert.equal(d.ownerBeforeFinish, "worker-b");
    assert.equal(d.completed, true);
    assert.equal(d.confirmed, true);
    assert.equal(d.taskState, "completed");
    assert.match(d.evidence, /resumed/);
    assert.ok(d.history.includes("transfer"));
    assert.equal(d.history.filter((step) => step === "observation").length, 1, "the completed action was not repeated");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
