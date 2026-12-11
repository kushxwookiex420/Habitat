import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createExecutionControls } from "../ax-execution-controls.mjs";
import { createQueryControlRepository } from "../ax-control-repository.mjs";
import { executionRefusal } from "../ax-execution-controls.mjs";

/**
 * Mission 075-R — hard process restart, proved across real processes.
 *
 * Phase A builds the real mission environment on a file database, starts a task and dies inside the
 * executor with process.exit(). No finally block runs, no lease is released, no assignment is finalized.
 * Phase B is a new process with new memory that reads only what phase A persisted.
 *
 * The point of these tests is the at-most-once rule: after a hard restart the interrupted attempt may
 * already have acted, so it must never run again. A task that is refused forever is also wrong — it must
 * settle into a durable `outcome_uncertain` that the owner can see.
 *
 * These tests do not restart the live service and make no provider call.
 */

const child = new URL("./fixtures/ax-hard-restart-child.mjs", import.meta.url).pathname;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function run(phase, dbPath, key, env = null) {
  const stdout = execFileSync(process.execPath, [child, phase, dbPath, key], {
    encoding: "utf8",
    cwd: new URL("..", import.meta.url).pathname,
    // The lease length is explicit per probe, so "inside the lease" and "after expiry" are decided by
    // the test, not by how fast this machine starts a process.
    env: { ...process.env, ...(env || {}) },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const lines = stdout.trim().split("\n").map((line) => JSON.parse(line));
  return lines[lines.length - 1];
}

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "habitat-m075r-"));
  return { dir, dbPath: join(dir, "ledger.sqlite") };
}

test("a hard restart never repeats an interrupted execution and settles it as uncertain", async () => {
  const { dir, dbPath } = workspace();
  const key = "hard-restart-" + process.pid;
  // A 20 s lease makes phase B deterministic: the next process starts well inside it on any machine.
  const lease = { M075R_LEASE_TTL_MS: "20000" };
  try {
    // Phase A: the process dies inside the executor, after the durable attempt began.
    const died = run("die", dbPath, key, lease);
    assert.equal(died.diedInExecutor, true, JSON.stringify(died));
    assert.equal(died.providerCalls, 1, "the executor ran exactly once before the process died");

    // Phase B, immediately: the lease it left is still live, so the refusal is correct and costs no call.
    const early = run("recover", dbPath, key, lease);
    assert.equal(early.mission.status, "blocked");
    assert.equal(early.mission.tasks[0].error, "execution_in_flight");
    assert.equal(early.providerCallsAfter, early.providerCallsBefore, "a live lease is never re-executed");
    assert.equal(early.executions[0].state, "inflight");

    // Phase C, after the dead process's lease expires: the attempt is settled, never replayed. The wait
    // is longer than that lease, so a loaded machine cannot reach phase C early.
    await sleep(21_000);
    const late = run("recover", dbPath, key, lease);
    assert.equal(late.mission.tasks[0].status, "failed");
    assert.equal(late.mission.tasks[0].error, "outcome_uncertain");
    assert.equal(late.mission.status, "failed");
    assert.equal(late.executions[0].state, "uncertain", "the ledger records an unknown external outcome");
    assert.equal(late.providerCallsAfter, 1, "the provider was never called a second time");
    assert.equal(late.events.some((event) => event.type === "task.outcome_uncertain"), true);
    assert.equal(
      late.events.some((event) => event.type === "task.lease_acquired" && late.events.indexOf(event) > 2),
      true,
      "recovery is visible as its own attempt"
    );

    // The dependent task never runs on a failed dependency.
    assert.equal(late.mission.tasks[1].status, "pending");

    // Durable evidence survives a further process boundary.
    const again = run("recover", dbPath, key);
    assert.deepEqual(again.mission, late.mission, "a repeated recovery changes nothing");
    assert.equal(again.providerCallsAfter, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recovery refuses when the control plane is not affirmatively running", async () => {
  const { dir, dbPath } = workspace();
  const key = "hard-restart-control-" + process.pid;
  try {
    const died = run("die", dbPath, key);
    assert.equal(died.diedInExecutor, true);

    const db = new DatabaseSync(dbPath);
    try {
      const query = async (sql, params = []) => {
        const statement = db.prepare(sql);
        if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
        const info = statement.run(...params);
        return [{ changes: Number(info.changes || 0) }];
      };
      const controls = createExecutionControls({ repository: createQueryControlRepository({ query }) });

      // An uninitialized plane refuses, and the snapshot does not create a control row.
      const before = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'habitat_ax_execution_control'").get();
      const uninitialized = await executionRefusal(controls);
      assert.equal(uninitialized?.ok, false);
      assert.ok(["control_uninitialized", "control_unavailable"].includes(uninitialized.code), uninitialized.code);
      const after = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'habitat_ax_execution_control'").get();
      assert.equal(Boolean(before), Boolean(after), "a refusal never creates control state");

      // Creating the schema is not owner authorization: the row still does not exist.
      await controls.initialize();
      const afterInitialize = await executionRefusal(controls);
      assert.equal(afterInitialize?.ok, false);
      assert.equal(afterInitialize.code, "control_uninitialized");

      const resumed = await controls.resume({ by: "test-owner" });
      assert.equal(resumed.ok, true);
      const running = await executionRefusal(controls);
      assert.equal(running, null, "an owner-resumed plane permits the recovery path");
    } finally {
      db.close();
    }

    // Nothing above executed work: the attempt count is still one.
    await sleep(5_800);
    const recovered = run("recover", dbPath, key);
    assert.equal(recovered.providerCallsAfter, 1);
    assert.equal(recovered.mission.tasks[0].status, "failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
