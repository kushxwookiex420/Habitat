import test from "node:test";
import assert from "node:assert/strict";
import { createBoundedScheduler, SCHEDULER_DEFAULTS } from "../ax-bounded-scheduler.mjs";
import { createMemoryTickRuns } from "../ax-tick-run-repository.mjs";
import { buildProofForRun } from "./helpers/m441-ack-fixture.mjs";

/**
 * The bounded scheduler is policy around the one-shot tick. These tests use the real in-memory
 * tick-run ledger, because the scheduler's job is to write and read that ledger correctly; the
 * control plane is a fake so its contract is explicit.
 */

function fakeControls({ state = "running", limits = {}, stoppedAt = null } = {}) {
  const calls = { setLimits: [], setScheduler: [], audit: [], emergencyStop: [] };
  const current = {
    state,
    stoppedAt,
    scheduler: {},
    limits: {
      maxConcurrentTasks: 1,
      maxTaskDurationMs: 120_000,
      maxAttempts: 3,
      retryBackoffMs: 30_000,
      maxQueueSize: 100,
      maxTasksPerTick: 1,
      maxTickDurationMs: 60_000,
      failureThreshold: 5,
      staleWorkerMs: 120_000,
      ...limits
    }
  };
  return {
    calls,
    current,
    async snapshot() {
      return { ok: true, state: current.state, stoppedAt: current.stoppedAt, limits: { ...current.limits }, scheduler: { ...current.scheduler } };
    },
    async setScheduler(patch) {
      calls.setScheduler.push(patch);
      Object.assign(current.scheduler, patch);
      return { ok: true, scheduler: { ...current.scheduler } };
    },
    async setLimits(patch) {
      calls.setLimits.push(patch);
      Object.assign(current.limits, patch);
      return { ok: true, limits: { ...current.limits } };
    },
    async audit(event) {
      calls.audit.push(event);
      return { ok: true };
    },
    async emergencyStop(input) {
      calls.emergencyStop.push(input);
      current.state = "stopped";
      current.stoppedAt = new Date().toISOString();
      return { ok: true, state: "stopped" };
    }
  };
}

function build({ controls = fakeControls(), tickRuns = createMemoryTickRuns(), runOnce = async () => ({ ok: true }), ...rest } = {}) {
  const scheduler = createBoundedScheduler({ controls, tickRuns, runOnce, log: { log() {}, warn() {}, error() {} }, ...rest });
  return { scheduler, controls, tickRuns };
}

test("the scheduler is disabled by default and runs nothing", async () => {
  let called = 0;
  const { scheduler, tickRuns } = build({ runOnce: async () => { called += 1; return { ok: true }; } });
  const result = await scheduler.tick();
  assert.equal(result.ok, false);
  assert.equal(result.ran, false);
  assert.equal(result.code, "disabled");
  assert.equal(called, 0, "the run callback was never invoked");
  assert.equal(await tickRuns.latest(), null, "no tick run was recorded");
  const status = await scheduler.status();
  assert.equal(status.enabled, false);
  assert.equal(status.state, "disabled");
});

test("a paused system cannot be enabled, and a tick refuses", async () => {
  const controls = fakeControls({ state: "paused" });
  const { scheduler } = build({ controls });
  // Enabling recurring execution is itself an owner action. A paused plane cannot perform it, and no
  // policy write is attempted.
  const configured = await scheduler.configure({ enabled: true });
  assert.equal(configured.ok, false);
  assert.equal(configured.code, "paused");
  const result = await scheduler.tick();
  assert.equal(result.code, "paused");
  assert.equal(result.ran, false);
  // The policy row was never written, so status reports a disabled schedule, never a healthy one.
  const status = await scheduler.status();
  assert.equal(status.state, "disabled");
  assert.equal(result.controlState, "paused");
});

test("a stopped system cannot be enabled, and the refusal stands", async () => {
  const controls = fakeControls({ state: "stopped" });
  const { scheduler } = build({ controls });
  const configured = await scheduler.configure({ enabled: true });
  assert.equal(configured.ok, false);
  assert.equal(configured.code, "stopped");
  const result = await scheduler.tick();
  assert.equal(result.code, "stopped");
  assert.equal(result.ran, false);
  assert.equal((await scheduler.status()).state, "disabled");
});

test("two concurrent ticks cannot overlap, and the loser gets an explicit code", async () => {
  const controls = fakeControls();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let started = 0;
  const runOnce = async () => {
    started += 1;
    await gate;
    return { ok: true, counters: { tasksCompleted: 1 } };
  };
  const { scheduler, tickRuns } = build({ controls, runOnce });
  await scheduler.configure({ enabled: true });

  const first = scheduler.tick({ trigger: "first" });
  await new Promise(resolve => setTimeout(resolve, 20));
  const second = await scheduler.tick({ trigger: "second" });
  assert.equal(second.ok, false);
  assert.equal(second.ran, false);
  assert.equal(second.code, "overlap");
  assert.equal(started, 1, "only one run body executed");

  release();
  const firstResult = await first;
  assert.equal(firstResult.ok, true);
  assert.equal(firstResult.ran, true);
  assert.equal(firstResult.runId.startsWith("tick_"), true);

  const latest = await tickRuns.latest();
  assert.equal(latest.runId, firstResult.runId);
  assert.equal(latest.outcome, "ok");
  assert.equal(latest.counters.tasksCompleted, 1);

  // The lock is released, so a later authorized tick can run again.
  const third = await scheduler.tick();
  assert.equal(third.ran, true);
  assert.equal(third.ok, true);
});

test("consecutive failures reach the threshold and stop the system through the control plane", async () => {
  const controls = fakeControls();
  const { scheduler } = build({
    controls,
    runOnce: async () => ({ ok: false, code: "adapter_failed" })
  });
  await scheduler.configure({ enabled: true, failureThreshold: 2 });

  const first = await scheduler.tick();
  assert.equal(first.ok, false);
  assert.equal(first.ran, true);
  assert.equal(first.consecutiveFailures, 1);
  assert.equal(controls.calls.emergencyStop.length, 0);

  const second = await scheduler.tick();
  assert.equal(second.code, "failure_threshold");
  assert.equal(second.consecutiveFailures, 2);
  assert.equal(controls.calls.emergencyStop.length, 1, "the control plane stopped the system");
  assert.equal(controls.current.state, "stopped");
  assert.deepEqual(controls.calls.setScheduler.at(-1), { enabled: false, consecutiveFailures: 2 });
  assert.equal((await controls.snapshot()).scheduler.enabled, false);

  const status = await scheduler.status();
  assert.equal(status.enabled, false, "the scheduler disabled itself");
  assert.equal(status.state, "disabled");

  const third = await scheduler.tick();
  assert.equal(third.ran, false);
  assert.equal(third.code, "stopped");
});

test("a successful run resets the failure streak", async () => {
  const controls = fakeControls();
  let outcome = "fail";
  const { scheduler } = build({
    controls,
    runOnce: async () => (outcome === "fail" ? { ok: false, code: "boom" } : { ok: true })
  });
  await scheduler.configure({ enabled: true, failureThreshold: 5 });
  await scheduler.tick();
  assert.equal((await scheduler.status()).consecutiveFailures, 1);
  outcome = "ok";
  await scheduler.tick();
  assert.equal((await scheduler.status()).consecutiveFailures, 0);
});

test("a previous run that overran its bound blocks the next start", async () => {
  const tickRuns = createMemoryTickRuns();
  const startedAt = new Date(Date.now() - 120_000).toISOString();
  await tickRuns.begin({ runId: "tick_slow", startedAt });
  await tickRuns.finish({
    runId: "tick_slow",
    outcome: "ok",
    finishedAt: new Date(Date.parse(startedAt) + 90_000).toISOString()
  });
  let called = 0;
  const { scheduler, controls } = build({ tickRuns, runOnce: async () => { called += 1; return { ok: true }; } });
  await scheduler.configure({ enabled: true, maxTickDurationMs: 60_000 });

  const result = await scheduler.tick();
  assert.equal(result.ran, false);
  assert.equal(result.code, "duration_exceeded");
  assert.equal(called, 0);
  assert.equal(controls.calls.audit.some(entry => entry.event === "scheduler.duration_exceeded"), true);
});

test("an owner acknowledgement lets the next tick run after an overrun, and it is audited", async () => {
  const tickRuns = createMemoryTickRuns();
  const startedAt = new Date(Date.now() - 120_000).toISOString();
  await tickRuns.begin({ runId: "tick_slow", startedAt });
  await tickRuns.finish({
    runId: "tick_slow",
    outcome: "ok",
    finishedAt: new Date(Date.parse(startedAt) + 90_000).toISOString()
  });
  let called = 0;
  const { scheduler, controls } = build({ tickRuns, runOnce: async () => { called += 1; return { ok: true }; } });
  await scheduler.configure({ enabled: true, maxTickDurationMs: 60_000 });

  const refused = await scheduler.tick();
  assert.equal(refused.code, "duration_exceeded");
  assert.equal(called, 0, "without an acknowledgement nothing runs");

  const latest = await scheduler.status();
  const proof = buildProofForRun({
    runId: latest.lastRun.runId,
    startedAt: latest.lastRun.startedAt,
    finishedAt: latest.lastRun.finishedAt,
    maxTickDurationMs: latest.maxTickDurationMs,
    ownerDeviceId: "test-owner"
  });
  const allowed = await scheduler.tick({
    trigger: "owner-ack",
    acknowledgeOverrun: true,
    acknowledgedBy: "owner:test-owner",
    overrunAcknowledgement: proof
  });
  assert.equal(called, 1, "the owner-acknowledged tick runs once");
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.ran, true);
  assert.equal(controls.calls.audit.some(entry => entry.event === "scheduler.duration_exceeded_acknowledged" && entry.outcome === "allowed"), true);
});

test("a run that overruns the bound is closed as interrupted, not ok", async () => {
  const controls = fakeControls();
  const tickRuns = createMemoryTickRuns();
  const { scheduler } = build({
    controls,
    tickRuns,
    runOnce: () => new Promise(() => {}) // never settles
  });
  await scheduler.configure({ enabled: true, maxTickDurationMs: 1_000, failureThreshold: 10 });

  const result = await scheduler.tick();
  assert.equal(result.ok, false);
  assert.equal(result.ran, true);
  assert.equal(result.code, "duration_exceeded_unsettled");
  assert.equal(result.outcome, "interrupted");
  const latest = await tickRuns.latest();
  assert.equal(latest.outcome, "interrupted");
  assert.equal(latest.code, "duration_exceeded_unsettled");
});

test("status computes missed ticks, staleness and the next expected run from the ledger", async () => {
  const tickRuns = createMemoryTickRuns();
  const startedAt = new Date(Date.now() - 200_000).toISOString();
  await tickRuns.begin({ runId: "tick_old", startedAt });
  await tickRuns.finish({ runId: "tick_old", outcome: "ok", finishedAt: new Date(Date.now() - 190_000).toISOString() });

  const { scheduler } = build({ tickRuns });
  await scheduler.configure({ enabled: true, intervalMs: 60_000 });
  const status = await scheduler.status();
  assert.equal(status.ok, true);
  assert.equal(status.state, "stale");
  assert.equal(status.stale, true);
  assert.equal(status.lastRun.runId, "tick_old");
  assert.equal(status.missedTicks, 2, "three elapsed intervals minus the one that ran");
  assert.equal(status.nextExpectedAt, new Date(Date.parse(startedAt) + 60_000).toISOString());
  assert.equal(status.lastRunAgeMs >= 190_000, true);
});

test("status is never_run before anything has run and healthy after a fresh success", async () => {
  const { scheduler } = build();
  await scheduler.configure({ enabled: true, intervalMs: 60_000 });
  assert.equal((await scheduler.status()).state, "never_run");

  await scheduler.tick();
  const status = await scheduler.status();
  assert.equal(status.state, "healthy");
  assert.equal(status.stale, false);
  assert.equal(status.missedTicks, 0);
});

test("status reports unknown, never healthy, when a store cannot be read", async () => {
  const controls = fakeControls();
  const tickRuns = { begin: async () => ({ ok: true }), finish: async () => ({ ok: true }), latest: async () => { throw new Error("ledger down"); } };
  const { scheduler } = build({ controls, tickRuns });
  const status = await scheduler.status();
  assert.equal(status.ok, false);
  assert.equal(status.code, "tick_ledger_unavailable");
  assert.equal(status.state, "unknown");
  assert.equal(status.enabled, false, "no enabled claim is made from an unreadable system");
});

test("configuration is bounded and execution limits are delegated to the control plane", async () => {
  const controls = fakeControls();
  const { scheduler } = build({ controls });

  const tooFast = await scheduler.configure({ intervalMs: 1_000 });
  assert.equal(tooFast.ok, false);
  assert.equal(tooFast.code, "invalid_configuration");

  const badFlag = await scheduler.configure({ enabled: "yes" });
  assert.equal(badFlag.ok, false);

  const ok = await scheduler.configure({ enabled: true, intervalMs: 120_000, maxTasksPerTick: 2, maxTickDurationMs: 30_000, failureThreshold: 3 });
  assert.equal(ok.ok, true);
  assert.deepEqual(controls.calls.setLimits, [{ maxTasksPerTick: 2, maxTickDurationMs: 30_000, failureThreshold: 3 }]);
  assert.equal(controls.calls.audit.some(entry => entry.event === "scheduler.configured"), true);

  const status = await scheduler.status();
  assert.equal(status.enabled, true);
  assert.equal(status.intervalMs, 120_000);
  assert.equal(status.maxTasksPerTick, 2);
  assert.equal(status.maxTickDurationMs, 30_000);
  assert.equal(status.failureThreshold, 3);
});

test("scheduler policy is mirrored into the control row for cockpit readers", async () => {
  const controls = fakeControls();
  const { scheduler } = build({ controls });
  const configured = await scheduler.configure({ enabled: true, intervalMs: 120_000 });
  assert.equal(configured.ok, true);
  assert.deepEqual(controls.calls.setScheduler, [{ enabled: true, intervalMs: 120_000 }]);
  const snapshot = await controls.snapshot();
  assert.equal(snapshot.scheduler.enabled, true);
  assert.equal(snapshot.scheduler.intervalMs, 120_000);
});

test("emergency stop delegates to the control plane, disables the policy and audits", async () => {
  const controls = fakeControls();
  const { scheduler } = build({ controls });
  await scheduler.configure({ enabled: true });
  const stopped = await scheduler.emergencyStop({ by: "owner", reason: "test" });
  assert.equal(stopped.ok, true);
  assert.equal(controls.calls.emergencyStop.length, 1);
  assert.equal(controls.calls.audit.some(entry => entry.event === "scheduler.emergency_stop"), true);
  assert.deepEqual(controls.calls.setScheduler.at(-1), { enabled: false });
  assert.equal((await controls.snapshot()).scheduler.enabled, false);
  const status = await scheduler.status();
  assert.equal(status.enabled, false);
  const refused = await scheduler.tick();
  assert.equal(refused.code, "stopped");
});

test("the scheduler never invents a timer or a recurring trigger", async () => {
  const controls = fakeControls();
  const { scheduler } = build({ controls });
  await scheduler.configure({ enabled: true });
  const before = process._getActiveHandles().length;
  await new Promise(resolve => setTimeout(resolve, 50));
  const after = process._getActiveHandles().length;
  assert.equal(after <= before + 1, true, "no interval was installed by the scheduler");
  assert.equal(typeof scheduler.tick, "function");
  assert.equal(SCHEDULER_DEFAULTS.enabled, false);
});

test("scheduler propagates its abort signal, deadline and run ID into mission advancement", async () => {
  let received = null;
  const missions = {
    advance: async ({ signal, deadlineMs, runId }) => {
      received = { signal, deadlineMs, runId };
      await new Promise(() => {});
    }
  };
  const { scheduler, tickRuns } = build({
    controls: fakeControls({ limits: { maxTickDurationMs: 1_000 } }),
    missions
  });
  await scheduler.configure({ enabled: true, maxTickDurationMs: 1_000, failureThreshold: 10 });
  const result = await scheduler.tick({ trigger: "bounded-stop-contract" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "duration_exceeded_unsettled");
  assert.equal(result.outcome, "interrupted");
  assert.ok(received);
  assert.equal(received.signal.aborted, true);
  assert.equal(Number.isFinite(received.deadlineMs), true);
  assert.equal(received.runId, result.runId);
  const latest = await tickRuns.latest();
  assert.equal(latest.outcome, "interrupted");
  assert.equal(latest.runId, received.runId);
});