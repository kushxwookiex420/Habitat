import test from "node:test";
import assert from "node:assert/strict";
import { createSchedulerCompat } from "../ax-scheduler-compat.mjs";
import { createBoundedScheduler } from "../ax-bounded-scheduler.mjs";
import { createMemoryTickRuns } from "../ax-tick-run-repository.mjs";

/**
 * Mission 072 / F-1 regression: the compatibility adapter must never run an unfenced tick.
 *
 * The legacy scheduler has no fence. It used to be reachable whenever the bounded scheduler
 * answered `tick_ledger_unavailable`, which meant an unreadable ledger could silently downgrade
 * execution. These tests pin the opposite behaviour: every failure mode returns a structured
 * refusal, and the legacy tick is never called.
 */

const quiet = { log() {}, warn() {}, error() {}, info() {} };

function spyScheduler(outcome) {
  const calls = { tick: 0, status: 0, configure: [] };
  return {
    calls,
    async tick() { calls.tick += 1; return typeof outcome === "function" ? outcome() : outcome; },
    async status() { calls.status += 1; return { ok: true, state: "idle", enabled: false }; },
    async configure(patch) { calls.configure.push(patch); return { ok: true }; }
  };
}

function legacySpy({ throws = false } = {}) {
  const calls = { resolved: 0, tick: 0, recovery: 0 };
  return {
    calls,
    get() {
      calls.resolved += 1;
      if (throws) throw new Error("legacy must not be resolved");
      return {
        async tick() { calls.tick += 1; calls.recovery += 1; return { ok: true, tickId: "legacy" }; },
        async status() { return { ok: true, enabled: true, missedTicks: 2, state: "idle", legacyOnly: "kept" }; }
      };
    }
  };
}

function compatFor(boundedOutcome, legacy) {
  const bounded = spyScheduler(boundedOutcome);
  const compat = createSchedulerCompat({ bounded, legacy: legacy ? () => legacy.get() : null, log: quiet });
  return { compat, bounded, legacy };
}

test("a fenced success passes through and the legacy path is never touched", async () => {
  const legacy = legacySpy({ throws: true });
  const { compat, bounded } = compatFor({
    ok: true,
    ran: true,
    runId: "tick_fenced",
    outcome: "ok",
    counters: { advanced: 1 },
    consecutiveFailures: 0,
    result: { ok: true, advanced: 1, tickId: "tick_fenced" }
  }, legacy);

  const result = await compat.tick({ trigger: "manual" });
  assert.equal(result.ok, true);
  assert.equal(result.ran, true);
  assert.equal(result.tickId, "tick_fenced");
  assert.equal(result.advanced, 1);
  assert.equal(result.bounded.fallback, undefined);
  assert.deepEqual(result.bounded.counters, { advanced: 1 });
  assert.equal(bounded.calls.tick, 1);
  assert.equal(legacy.calls.tick, 0);
  assert.equal(legacy.calls.resolved, 0, "the legacy scheduler is not even resolved for a tick");
});

test("an unreadable ledger refuses execution and does not call the legacy tick", async () => {
  const legacy = legacySpy({ throws: true });
  const { compat, bounded } = compatFor({ ok: false, ran: false, code: "tick_ledger_unavailable" }, legacy);

  const result = await compat.tick({ trigger: "manual", acknowledgeOverrun: true });
  assert.equal(result.ok, false);
  assert.equal(result.ran, false);
  assert.equal(result.tickId, null);
  assert.equal(result.code, "tick_ledger_unavailable");
  assert.equal(result.reason, "tick_ledger_unavailable");
  assert.match(result.error, /refused/i);
  assert.equal(result.bounded.fallback, null);
  assert.equal(result.bounded.degraded, false);
  assert.equal(bounded.calls.tick, 1);
  assert.equal(legacy.calls.tick, 0);
  assert.equal(legacy.calls.recovery, 0);
  assert.equal(legacy.calls.resolved, 0);
});

test("a missing ownership/ledger table (fencing_unavailable) refuses execution", async () => {
  for (const outcome of [
    { ok: false, ran: false, code: "fencing_unavailable", storeFenced: false, ledgerFenced: false },
    { ok: false, ran: false, code: "tick_ledger_unavailable" }
  ]) {
    const legacy = legacySpy({ throws: true });
    const { compat } = compatFor(outcome, legacy);
    const result = await compat.tick({ trigger: "manual" });
    assert.equal(result.ok, false);
    assert.equal(result.ran, false);
    assert.equal(result.code, outcome.code);
    assert.equal(result.bounded.fallback ?? null, null, "no fallback may run");
    assert.equal(legacy.calls.tick, 0);
    assert.equal(legacy.calls.recovery, 0);
  }
});

test("a malformed or unexpected scheduler answer refuses instead of executing", async () => {
  for (const outcome of [null, undefined, "ok", 42, [], [{ ok: true }]]) {
    const legacy = legacySpy({ throws: true });
    const { compat } = compatFor(outcome, legacy);
    const result = await compat.tick({ trigger: "manual" });
    assert.equal(result.ok, false, `outcome ${JSON.stringify(outcome)} must not be reported as success`);
    assert.equal(result.ran, false);
    assert.equal(result.code, "scheduler_protocol_error");
    assert.equal(result.bounded.fallback ?? null, null);
    assert.equal(legacy.calls.tick, 0);
  }
});

test("a scheduler that throws refuses and never reaches the legacy tick", async () => {
  const bounded = {
    calls: { tick: 0 },
    async tick() { bounded.calls.tick += 1; throw new Error("d1 unavailable"); },
    async status() { return { ok: true }; }
  };
  const legacy = legacySpy({ throws: true });
  const compat = createSchedulerCompat({ bounded, legacy: () => legacy.get(), log: quiet });
  const result = await compat.tick({ trigger: "manual" });
  assert.equal(result.ok, false);
  assert.equal(result.ran, false);
  assert.equal(result.code, "scheduler_unavailable");
  assert.equal(legacy.calls.tick, 0);
  assert.equal(legacy.calls.recovery, 0);
});

test("the legacy compatibility path cannot execute after any fencing failure", async () => {
  const failures = [
    { ok: false, ran: false, code: "tick_ledger_unavailable" },
    { ok: false, ran: false, code: "fencing_unavailable" },
    { ok: false, ran: false, code: "lock_unavailable" },
    { ok: false, ran: false, code: "overlap" }
  ];
  for (const outcome of failures) {
    const legacy = legacySpy();
    const { compat } = compatFor(outcome, legacy);
    const result = await compat.tick({ trigger: "manual" });
    assert.equal(result.ok, false);
    assert.equal(result.ran, false);
    assert.equal(legacy.calls.tick, 0, `${outcome.code}: the unfenced tick must not run`);
    assert.equal(legacy.calls.recovery, 0, `${outcome.code}: no recovery scan may run`);
  }
});

test("read-only status still works and never calls the legacy tick", async () => {
  const legacy = legacySpy();
  const { compat, bounded } = compatFor({ ok: true, ran: true, runId: "x" }, legacy);
  const status = await compat.status();
  assert.equal(status.ok, true);
  assert.equal(status.legacyOnly, "kept", "legacy read-only fields are preserved");
  assert.equal(bounded.calls.status, 1);
  assert.equal(legacy.calls.tick, 0);
});

test("the bounded scheduler refuses malformed ledger data before it acquires the lock", async () => {
  const base = createMemoryTickRuns();
  let runOnceCalls = 0;
  const tickRuns = {
    begin: base.begin,
    finish: base.finish,
    supportsFencing: async () => true,
    latest: async () => ["not-a-run-row"]
  };
  const scheduler = createBoundedScheduler({
    controls: {
      async snapshot() {
        return {
          ok: true,
          state: "running",
          limits: {
            maxConcurrentTasks: 1, maxTaskDurationMs: 120_000, maxAttempts: 3,
            retryBackoffMs: 30_000, maxQueueSize: 100, maxTasksPerTick: 1,
            maxTickDurationMs: 60_000, failureThreshold: 5, staleWorkerMs: 120_000
          }
        };
      },
      async audit() { return { ok: true }; },
      async emergencyStop() { return { ok: true }; }
    },
    tickRuns,
    runOnce: async () => { runOnceCalls += 1; return { ok: true }; },
    log: quiet
  });
  await scheduler.configure({ enabled: true });

  const result = await scheduler.tick({ trigger: "manual" });
  assert.equal(result.ok, false);
  assert.equal(result.ran, false);
  assert.equal(result.code, "tick_ledger_unavailable");
  assert.equal(runOnceCalls, 0, "no maintenance or mission work starts");
});
