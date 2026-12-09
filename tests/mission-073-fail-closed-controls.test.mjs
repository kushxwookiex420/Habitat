import test from "node:test";
import assert from "node:assert/strict";
import { createBoundedScheduler } from "../ax-bounded-scheduler.mjs";
import { createMemoryTickRuns } from "../ax-tick-run-repository.mjs";
import { executionRefusal } from "../ax-execution-controls.mjs";

/**
 * Mission 073 — the fail-closed control contract.
 *
 * These tests exist because an absent or unknown control plane used to read as permission to execute.
 * They are adversarial on purpose: every shape below must refuse, and the run callback must never be
 * reached. Only an explicit `state: "running"` may proceed.
 */

const quiet = { log() {}, warn() {}, error() {} };

function schedulerWith(snapshotResult) {
  let called = 0;
  const audits = [];
  const controls = {
    async snapshot() {
      const value = typeof snapshotResult === "function" ? await snapshotResult() : snapshotResult;
      if (value instanceof Error) throw value;
      return value;
    },
    async setLimits(patch) {
      return { ok: true, limits: { ...patch } };
    },
    async audit(event) {
      audits.push(event);
      return { ok: true };
    }
  };
  const tickRuns = createMemoryTickRuns();
  const scheduler = createBoundedScheduler({
    controls,
    tickRuns,
    runOnce: async () => {
      called += 1;
      return { ok: true };
    },
    log: quiet
  });
  return { scheduler, tickRuns, audits, called: () => called };
}

function runningLimits() {
  return {
    maxConcurrentTasks: 1,
    maxTaskDurationMs: 120_000,
    maxAttempts: 3,
    retryBackoffMs: 30_000,
    maxQueueSize: 100,
    maxTasksPerTick: 1,
    maxTickDurationMs: 60_000,
    failureThreshold: 5,
    staleWorkerMs: 120_000
  };
}

/** Enable the durable policy under a genuinely running plane, then swap in a hostile snapshot. */
async function enabledThen(hostile) {
  let state = "running";
  const harness = schedulerWith(() => (state === "running" ? { ok: true, state, limits: runningLimits() } : hostile));
  await harness.scheduler.configure({ enabled: true });
  state = "hostile";
  return harness;
}

test("executionRefusal refuses a missing control plane", async () => {
  for (const controls of [undefined, null, {}, { snapshot: 1 }]) {
    const refusal = await executionRefusal(controls);
    assert.equal(refusal?.code, "control_unavailable", "absent or malformed controls must refuse");
  }
});

test("executionRefusal refuses a control plane that throws or fails", async () => {
  const thrown = await executionRefusal({ async snapshot() { throw new Error("d1 down"); } });
  assert.equal(thrown.code, "control_unavailable");
  const failed = await executionRefusal({ async snapshot() { return { ok: false, code: "control_unavailable" }; } });
  assert.equal(failed.code, "control_unavailable");
  for (const malformed of [
    { state: "running" },
    { ok: null, state: "running" },
    { ok: false, state: "running" }
  ]) {
    const refusal = await executionRefusal({ async snapshot() { return malformed; } });
    assert.equal(refusal?.code, "control_unavailable", JSON.stringify(malformed));
  }
  const silent = await executionRefusal({ async snapshot() { return { ok: true }; } });
  assert.equal(silent.code, "control_state_unknown", "an ok snapshot with no state is not permission");
  const nulled = await executionRefusal({ async snapshot() { return { ok: true, state: null }; } });
  assert.equal(nulled.code, "control_state_unknown");
  const foreign = await executionRefusal({ async snapshot() { return { ok: true, state: "maintenance" }; } });
  assert.equal(foreign.code, "control_state_unknown");
});

test("executionRefusal names pause and stop, and passes only running", async () => {
  assert.equal((await executionRefusal({ async snapshot() { return { ok: true, state: "paused" }; } })).code, "paused");
  assert.equal((await executionRefusal({ async snapshot() { return { ok: true, state: "stopped" }; } })).code, "stopped");
  assert.equal(await executionRefusal({ async snapshot() { return { ok: true, state: "running" }; } }), null);
});

test("a tick with an unknown control state refuses and records nothing", async () => {
  for (const hostile of [
    { state: "running", limits: runningLimits() },
    { ok: null, state: "running", limits: runningLimits() },
    { ok: true },
    { ok: true, state: null },
    { ok: true, state: "maintenance" },
    { ok: true, state: "" }
  ]) {
    const harness = await enabledThen(hostile);
    const result = await harness.scheduler.tick({ trigger: "test" });
    assert.equal(result.ok, false, JSON.stringify(hostile));
    assert.equal(result.ran, false);
    assert.equal(result.code, "control_state_unknown", JSON.stringify(hostile));
    assert.equal(harness.called(), 0, "the run callback was never invoked");
    assert.equal(await harness.tickRuns.latest(), null, "no tick run was written");
    assert.equal((await harness.scheduler.status()).state, "control_state_unknown", "status does not report healthy");
  }
});

test("a tick with an unreadable control plane refuses and records nothing", async () => {
  const harness = await enabledThen(new Error("d1 down"));
  const result = await harness.scheduler.tick({ trigger: "test" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "scheduler_state_unavailable");
  assert.equal(harness.called(), 0);
  assert.equal(await harness.tickRuns.latest(), null);
});

test("a failed snapshot refuses before any work", async () => {
  const harness = await enabledThen({ ok: false, code: "control_unavailable" });
  const result = await harness.scheduler.tick({ trigger: "test" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "control_unavailable");
  assert.equal(harness.called(), 0);
});
