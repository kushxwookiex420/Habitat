import test from "node:test";
import assert from "node:assert/strict";

import { createBoundedScheduler } from "../ax-bounded-scheduler.mjs";
import { createMemoryTickRuns } from "../ax-tick-run-repository.mjs";
import { createSchedulerService } from "../ax-scheduler.mjs";
import { createMemorySchedulerRepository } from "../ax-scheduler-repository.mjs";
import { buildProofForRun } from "./helpers/m441-ack-fixture.mjs";

/**
 * Mission 072 — the Gate 2 overrun, reproduced and held shut.
 *
 * Live evidence: tick `tick_517e1480…` closed as `interrupted/duration_exceeded` at 00:22:52 while
 * mission `msn_9e15a2e5…` completed at 00:23:03. Two causes:
 *
 *   1. the mission advance was given `now + maxTickDurationMs` after maintenance had already used
 *      37 s of the bound, so it believed it had a full fresh window;
 *   2. the deadline rejected the race, not the work: the ledger was written and the lock released
 *      while the mission advance was still running.
 *
 * These tests use the real in-memory tick ledger and fake controls. No network, no D1, no staging.
 */

const quiet = { log() {}, warn() {}, error() {} };

function fakeControls({ maxTickDurationMs = 300 } = {}) {
  const limits = {
    maxConcurrentTasks: 1,
    maxTaskDurationMs: 120_000,
    maxAttempts: 3,
    retryBackoffMs: 30_000,
    maxQueueSize: 100,
    maxTasksPerTick: 1,
    maxTickDurationMs,
    failureThreshold: 5,
    staleWorkerMs: 120_000
  };
  return {
    limits,
    async snapshot() {
      return { ok: true, state: "running", limits: { ...limits } };
    },
    async setLimits(patch) {
      Object.assign(limits, patch);
      return { ok: true, limits: { ...limits } };
    },
    async audit() {
      return { ok: true };
    },
    async emergencyStop() {
      return { ok: true };
    }
  };
}

async function enabled({ runOnce, missions = null, tickRuns = createMemoryTickRuns(), maxTickDurationMs = 300, settleGraceMs = 500 } = {}) {
  const controls = fakeControls({ maxTickDurationMs });
  const scheduler = createBoundedScheduler({ controls, tickRuns, runOnce, missions, settleGraceMs, log: quiet });
  // Enable the policy row directly. configure() enforces the production minimum of 1000 ms, and these
  // tests need sub-second bounds to stay fast. The bound itself comes from the control plane.
  await scheduler.store.saveSettings({ enabled: true, intervalMs: 300_000, nowIso: new Date().toISOString() });
  return { scheduler, tickRuns, controls };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test("the mission advance receives the tick's absolute deadline, not a fresh window", async () => {
  let runStart = null;
  let runDeadline = null;
  let advanceDeadline = null;
  const { scheduler } = await enabled({
    maxTickDurationMs: 400,
    runOnce: async context => {
      runStart = Date.now();
      runDeadline = context.deadlineMs;
      await sleep(120);
      return { ok: true };
    },
    missions: {
      advance: async context => {
        advanceDeadline = context.deadlineMs;
        return { ok: true, recovered: 1 };
      }
    }
  });

  const result = await scheduler.tick();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(advanceDeadline, runDeadline, "both phases share one absolute deadline");
  assert.ok(runDeadline - runStart <= 400, "the deadline is the tick's own bound");
  assert.ok(runDeadline - runStart >= 350, "the deadline was not recomputed after maintenance");
  assert.equal(result.deadlineAt, runDeadline);
});

test("work that finishes after the deadline is awaited before the ledger is written", async () => {
  const order = [];
  const tickRuns = createMemoryTickRuns();
  const realFinish = tickRuns.finish.bind(tickRuns);
  tickRuns.finish = async input => {
    order.push("finish");
    return realFinish(input);
  };

  const { scheduler } = await enabled({
    tickRuns,
    maxTickDurationMs: 80,
    settleGraceMs: 500,
    runOnce: async () => ({ ok: true }),
    missions: {
      advance: async ({ signal }) => {
        // Deterministic: the work notices the abort, rather than racing a sleep under CI load.
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        order.push("advance");
        return { ok: true, recovered: 1 };
      }
    }
  });

  const result = await scheduler.tick();
  assert.equal(result.outcome, "interrupted", "the tick still overran its bound");
  assert.equal(result.code, "duration_exceeded_settled", "the work finished after the bound, so recovery is not implied");
  assert.equal(result.settled, true, "the work stopped inside the grace window");
  assert.deepEqual(order, ["advance", "finish"], "the ledger is written after the work stopped");

  const latest = await tickRuns.latest();
  assert.equal(latest.outcome, "interrupted");
  assert.match(latest.detail, /settled_after_deadline/);
  assert.match(latest.detail, /missions_advanced:1/, "the ledger records what the mission pass did");
});

test("work that never stops is not awaited forever, and the lock is kept", async () => {
  const { scheduler } = await enabled({
    maxTickDurationMs: 60,
    settleGraceMs: 40,
    runOnce: () => new Promise(() => {})
  });

  const result = await scheduler.tick();
  assert.equal(result.outcome, "interrupted");
  assert.equal(result.code, "duration_exceeded_unsettled", "still-live work needs recovery");
  assert.equal(result.settled, false, "the work did not stop inside the grace window");

  const latest = await scheduler.status();
  assert.equal(latest.lastRun.outcome, "interrupted");
  assert.match(latest.lastRun.detail, /unsettled/);

  // The lock was retained, so even an owner-acknowledged tick with a valid bound proof cannot start
  // on top of live work. The proof is built from the scheduler's own latest overrun row.
  const proof = buildProofForRun({
    runId: latest.lastRun.runId,
    startedAt: latest.lastRun.startedAt,
    finishedAt: latest.lastRun.finishedAt,
    maxTickDurationMs: latest.maxTickDurationMs,
    ownerDeviceId: "test-owner"
  });
  const second = await scheduler.tick({
    acknowledgeOverrun: true,
    acknowledgedBy: "owner:test-owner",
    overrunAcknowledgement: proof
  });
  assert.equal(second.ran, false);
  assert.equal(second.code, "overlap");
});

test("work that honors cancellation is interrupted and needs recovery", async () => {
  const { scheduler, tickRuns } = await enabled({
    maxTickDurationMs: 80,
    settleGraceMs: 500,
    runOnce: async () => ({ ok: true }),
    missions: {
      advance: async ({ signal }) => {
        // A cooperative task notices the abort and stops with its own incomplete verdict.
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        return { ok: false, code: "advance_aborted" };
      }
    }
  });

  const result = await scheduler.tick();
  assert.equal(result.outcome, "interrupted");
  assert.equal(result.settled, true, "the task did stop inside the grace window");
  assert.equal(result.code, "duration_exceeded_unsettled", "stopping is not finishing; recovery is still required");
  assert.equal(result.ok, false);
  const latest = await tickRuns.latest();
  assert.equal(latest.code, "duration_exceeded_unsettled");
  assert.match(latest.detail, /settled_after_deadline/);
});

test("a later tick after a settled overrun is refused until the owner acknowledges it", async () => {
  let runs = 0;
  const { scheduler } = await enabled({
    maxTickDurationMs: 60,
    settleGraceMs: 1_000,
    runOnce: async ({ signal }) => {
      runs += 1;
      if (runs === 1) {
        // Deterministic overrun: the first run ends shortly after the deadline aborts it, so the
        // recorded duration is strictly above the bound instead of rounding to equal.
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      return { ok: true };
    }
  });

  const first = await scheduler.tick();
  assert.equal(first.code, "duration_exceeded_settled");
  assert.equal(runs, 1);

  const second = await scheduler.tick();
  assert.equal(second.ran, false, "an overrun is not self-acknowledged");
  assert.equal(second.code, "duration_exceeded");
  assert.equal(runs, 1, "the later tick is refused before any work starts");

  const latest = await scheduler.status();
  const proof = buildProofForRun({
    runId: latest.lastRun.runId,
    startedAt: latest.lastRun.startedAt,
    finishedAt: latest.lastRun.finishedAt,
    maxTickDurationMs: latest.maxTickDurationMs,
    ownerDeviceId: "test-owner"
  });
  const ack = await scheduler.tick({
    acknowledgeOverrun: true,
    trigger: "owner-ack",
    acknowledgedBy: "owner:test-owner",
    overrunAcknowledgement: proof
  });
  assert.equal(ack.ran, true, "only the explicit owner acknowledgement lets it run");
  assert.equal(runs, 2);
});

test("a tick that finishes inside its bound records ok and releases the lock", async () => {
  const { scheduler, tickRuns } = await enabled({
    maxTickDurationMs: 500,
    runOnce: async () => ({ ok: true }),
    missions: { advance: async () => ({ ok: true, recovered: 0 }) }
  });

  const result = await scheduler.tick();
  assert.equal(result.ok, true);
  assert.equal(result.outcome, "ok");
  assert.equal(result.settled, null, "no deadline fired");

  const latest = await tickRuns.latest();
  assert.equal(latest.outcome, "ok");
  assert.equal(latest.detail, null);

  const again = await scheduler.tick();
  assert.equal(again.ok, true, "the lock was released");
});

test("maintenance stops before its phases when the deadline has already passed", async () => {
  let recoveryCalls = 0;
  const ticks = createMemorySchedulerRepository();
  const service = createSchedulerService({
    ticks,
    controls: fakeControls(),
    recovery: {
      async scanAndRecord() {
        recoveryCalls += 1;
        return { ok: true, recorded: [] };
      }
    },
    now: () => new Date().toISOString(),
    nowMs: () => Date.now(),
    log: quiet
  });

  const result = await service.tick({ trigger: "deadline", deadlineMs: Date.now() - 1 });
  assert.equal(result.ok, false);
  assert.equal(result.code, "deadline_exceeded");
  assert.equal(result.stopped, true);
  assert.equal(recoveryCalls, 0, "no maintenance phase started");

  const state = await ticks.status();
  assert.equal(state.lastStatus, "degraded", "a cut-off pass is not recorded as ok");
});

test("an aborted signal stops maintenance before its first phase", async () => {
  let recoveryCalls = 0;
  const ticks = createMemorySchedulerRepository();
  const service = createSchedulerService({
    ticks,
    controls: fakeControls(),
    recovery: {
      async scanAndRecord() {
        recoveryCalls += 1;
        return { ok: true, recorded: [] };
      }
    },
    now: () => new Date().toISOString(),
    nowMs: () => Date.now(),
    log: quiet
  });

  const controller = new AbortController();
  controller.abort();
  const result = await service.tick({ trigger: "aborted", signal: controller.signal });
  assert.equal(result.ok, false);
  assert.equal(result.code, "advance_aborted");
  assert.equal(result.stopped, true);
  assert.equal(recoveryCalls, 0);
});

test("the lock and the stale-run window outlive the tick by its settlement grace", async () => {
  // A bound above the 30 s lock floor, so the computed window is visible. The tick itself is instant:
  // this test is about the numbers the scheduler asks for, not about waiting.
  const { scheduler, tickRuns } = await enabled({
    maxTickDurationMs: 45_000,
    settleGraceMs: 10_000,
    runOnce: async () => ({ ok: true })
  });
  const store = scheduler.store;
  let ttlMs = null;
  const acquire = store.acquire.bind(store);
  store.acquire = async options => {
    ttlMs = options.ttlMs;
    return acquire(options);
  };
  let reapedMaxAgeMs = null;
  const reapStale = tickRuns.reapStale.bind(tickRuns);
  tickRuns.reapStale = async options => {
    reapedMaxAgeMs = options.maxAgeMs;
    return reapStale(options);
  };

  const tick = await scheduler.tick({ trigger: "lock-window" });

  assert.equal(tick.ok, true);
  assert.equal(ttlMs, 55_000, "the lock must cover the bound plus the settlement grace");
  assert.equal(reapedMaxAgeMs, 55_000, "the stale-run window must not reap a tick that is still settling");
});

test("a second owner cannot take the lock while the first tick is settling", async () => {
  const bound = 400;
  const grace = 600; // clamped to the bound, so settlement runs from 400 ms to 800 ms
  const { scheduler } = await enabled({
    maxTickDurationMs: bound,
    settleGraceMs: grace,
    runOnce: async () => {
      await sleep(520);
      return { ok: true };
    }
  });

  const running = scheduler.tick({ trigger: "settling" });
  await sleep(480); // after the deadline, before the work stops
  const stolen = await scheduler.store.acquire({ owner: "second", ttlMs: 30_000, nowMs: Date.now() });
  assert.equal(stolen.ok, false, "the lock must still be held during the settlement window");
  assert.equal(stolen.code, "lock_held");

  const tick = await running;
  assert.equal(tick.settled, true, "the work stopped inside the grace");
  const after = await scheduler.store.acquire({ owner: "after", ttlMs: 30_000, nowMs: Date.now() });
  assert.equal(after.ok, true, "the lock is released once the work has stopped");
  await scheduler.store.release({ owner: "after" });
});

test("work that never settles keeps a lock that is still valid", async () => {
  const { scheduler } = await enabled({
    maxTickDurationMs: 300,
    settleGraceMs: 200,
    runOnce: () => new Promise(() => {})
  });

  const tick = await scheduler.tick({ trigger: "unsettled-lock" });
  assert.equal(tick.settled, false);
  assert.equal(tick.outcome, "interrupted");
  const row = await scheduler.store.load();
  assert.ok(row.lock_owner, "the lock is still held");
  assert.ok(Date.parse(row.lock_expires_at) > Date.now(), "the held lock has not already expired");
  const stolen = await scheduler.store.acquire({ owner: "second", ttlMs: 30_000, nowMs: Date.now() });
  assert.equal(stolen.ok, false, "an unsettled tick leaves no lock a second tick can take");
  assert.equal(stolen.code, "lock_held");
});
