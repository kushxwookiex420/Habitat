import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createTaskSweeper, resolveSweepInterval, sweeperEnabled, MIN_SWEEP_INTERVAL_MS } from "../ax-task-sweeper.mjs";
import { claimTask, intakeGithubEvent, readTask } from "../ax-task-deliveries.mjs";

const openTaskFence = async () => ({ readable: true, enabled: true });
const quiet = { warn: () => {}, log: () => {} };

function ledger() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  const query = async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
  return query;
}

function payload(n) {
  return {
    action: "created",
    repository: { full_name: "kushxwookiex420/Habitat" },
    sender: { id: 332042516, login: "owner" },
    issue: { number: 149 },
    comment: { body: "/habitat-task " + n }
  };
}
const ALLOW = { allowActorIds: [332042516], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149] };

test("the sweeper is disabled by default and never touches storage", async () => {
  let calls = 0;
  const sweeper = createTaskSweeper({ query: async () => { calls += 1; return []; }, log: quiet });
  assert.equal(sweeperEnabled({}), false);
  assert.equal(sweeper.enabled, false);
  const result = await sweeper.sweepOnce();
  assert.equal(result.skipped, "disabled");
  assert.equal(calls, 0, "a disabled sweeper performs no writes");
  sweeper.start();
  assert.equal(sweeper.running(), false, "a disabled sweeper never schedules a timer");
});

test("interval validation rejects invalid and unsafe values", () => {
  assert.equal(resolveSweepInterval("abc").code, "sweep_interval_invalid");
  assert.equal(resolveSweepInterval("0").code, "sweep_interval_too_small");
  assert.equal(resolveSweepInterval(String(MIN_SWEEP_INTERVAL_MS - 1)).code, "sweep_interval_too_small");
  assert.equal(resolveSweepInterval(String(MIN_SWEEP_INTERVAL_MS)).intervalMs, MIN_SWEEP_INTERVAL_MS);
  assert.equal(resolveSweepInterval("").intervalMs, 30_000);
});

test("overlapping sweeps are skipped rather than doubled", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let runs = 0;
  const sweeper = createTaskSweeper({
    enabled: true,
    query: async () => [],
    sweep: async () => { runs += 1; await gate; return { ok: true }; },
    log: quiet
  });
  const first = sweeper.sweepOnce();
  const second = await sweeper.sweepOnce();
  assert.equal(second.skipped, "overlap");
  release();
  await first;
  assert.equal(runs, 1);
});

test("a failing sweep is logged as a bounded code and never throws", async () => {
  const logged = [];
  const sweeper = createTaskSweeper({
    enabled: true,
    query: async () => [],
    sweep: async () => { throw new Error("no such table: habitat_ax_task_deliveries"); },
    log: { warn: (...args) => logged.push(args) }
  });
  const result = await sweeper.sweepOnce();
  assert.equal(result.ok, false);
  assert.equal(result.code, "sweep_failed");
  assert.equal(logged[0][0], "AX_TASK_SWEEPER_FAILED");
  assert.ok(logged[0][1].length <= 80);
});

test("start and stop clean the interval so shutdown leaves no timer behind", () => {
  const sweeper = createTaskSweeper({ enabled: true, query: async () => [], log: quiet });
  sweeper.start();
  assert.equal(sweeper.running(), true);
  sweeper.stop();
  assert.equal(sweeper.running(), false);
  sweeper.stop();
});

test("an expired lease is requeued by the sweeper and times out at the retry limit", async () => {
  const query = ledger();
  const task = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: "sweep-1", payload: payload("sweep"), ...ALLOW });
  let clock = Date.parse("2026-12-06T00:00:00Z");
  const sweeper = createTaskSweeper({ enabled: true, query, now: () => clock, log: quiet });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await claimTask({ fenceCheck: openTaskFence, query, taskId: task.taskId, owner: "worker-" + attempt, leaseMs: 1000, now: () => clock });
    clock += 5000;
    await sweeper.sweepOnce();
  }
  const read = await readTask({ query, taskId: task.taskId });
  assert.equal(read.task.state, "timed_out");
  const after = await sweeper.sweepOnce();
  assert.deepEqual(after.timedOut, [], "a terminal task is never swept again");
});
