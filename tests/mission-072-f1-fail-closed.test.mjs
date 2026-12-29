import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createD1RowQuery } from "../nexus-runtime.mjs";
import { createStrictD1RowQuery } from "../d1-strict-row-query.mjs";
import { createSchedulerCompat } from "../ax-scheduler-compat.mjs";
import { createBoundedScheduler, createMemorySchedulerStore } from "../ax-bounded-scheduler.mjs";
import { createMemoryTickRuns, createQueryTickRuns } from "../ax-tick-run-repository.mjs";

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

  const result = await compat.tick({ trigger: "manual", claimedAcknowledgement: { claimToken: "t", nonce: "n" } });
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

/* ─────────────── F-1B: the ledger contract itself must be proven, not assumed ─────────────── */

function controlPlane() {
  return {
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
  };
}

function countingStore() {
  const base = createMemorySchedulerStore();
  const calls = { acquire: 0, release: 0 };
  return {
    calls,
    store: {
      ...base,
      async acquire(input) { calls.acquire += 1; return base.acquire(input); },
      async release(input) { calls.release += 1; return base.release(input); }
    }
  };
}

function buildLedgerScheduler({ tickRuns, runOnce, store }) {
  return createBoundedScheduler({
    controls: controlPlane(),
    tickRuns,
    store,
    runOnce,
    log: quiet
  });
}

test("a missing latest() is a ledger refusal, not an empty ledger", async () => {
  const { calls, store } = countingStore();
  let runOnceCalls = 0;
  const scheduler = buildLedgerScheduler({
    tickRuns: {
      begin: async () => ({ ok: true }),
      finish: async () => ({ ok: true }),
      supportsFencing: async () => true
    },
    store,
    runOnce: async () => { runOnceCalls += 1; return { ok: true }; }
  });
  await scheduler.configure({ enabled: true });

  const result = await scheduler.tick({ trigger: "manual" });
  assert.equal(result.ok, false);
  assert.equal(result.ran, false);
  assert.equal(result.code, "tick_ledger_unavailable");
  assert.equal(calls.acquire, 0, "the lock is not acquired");
  assert.equal(runOnceCalls, 0, "no maintenance or mission work starts");
  assert.equal(calls.release, 0);
});

test("a non-array query response is rejected instead of becoming an empty result", async () => {
  const runs = createQueryTickRuns({ query: async () => ({ result: [], results: [] }) });
  await assert.rejects(() => runs.latest({ lane: "nexus_tick" }), /malformed/);
  await assert.rejects(() => runs.verify(), /malformed/);
  assert.equal(await runs.supportsFencing(), false, "the probe cannot prove the table readable");
});

test("a malformed ownership-probe response refuses before any lock is acquired", async () => {
  const { calls, store } = countingStore();
  let runOnceCalls = 0;
  const tickRuns = createQueryTickRuns({ query: async () => "not-an-array" });
  const scheduler = buildLedgerScheduler({
    tickRuns,
    store,
    runOnce: async () => { runOnceCalls += 1; return { ok: true }; }
  });
  await scheduler.configure({ enabled: true });

  const result = await scheduler.tick({ trigger: "manual" });
  assert.equal(result.ok, false);
  assert.equal(result.ran, false);
  assert.equal(result.code, "fencing_unavailable");
  assert.equal(calls.acquire, 0);
  assert.equal(runOnceCalls, 0);
});

test("a malformed latest-run summary refuses before any lock is acquired", async () => {
  const summaries = [
    { lane: "nexus_tick", outcome: "ok", startedAt: "2026-12-10T00:00:00.000Z" },
    { runId: "tick_1", outcome: "ok", startedAt: "2026-12-10T00:00:00.000Z" },
    { runId: "tick_1", lane: "nexus_tick", outcome: "ok" },
    { runId: "tick_1", lane: "nexus_tick", outcome: "ok", startedAt: "not-a-date" },
    { runId: "tick_1", lane: "nexus_tick", outcome: "ok", startedAt: "2026-12-10T00:00:00.000Z", finishedAt: "not-a-date" },
    { runId: " ", lane: "nexus_tick", outcome: "ok", startedAt: "2026-12-10T00:00:00.000Z" },
    // F-1C: a closed run without finishedAt cannot skip the overrun acknowledgement gate.
    { runId: "tick_1", lane: "nexus_tick", outcome: "ok", startedAt: "2026-12-10T00:00:00.000Z" },
    { runId: "tick_1", lane: "nexus_tick", outcome: "failed", startedAt: "2026-12-10T00:00:00.000Z" },
    // Impossible ordering: the close precedes the start.
    { runId: "tick_1", lane: "nexus_tick", outcome: "ok", startedAt: "2026-12-10T00:00:00.000Z", finishedAt: "2026-12-09T23:59:00.000Z" },
    { runId: "tick_1", lane: "nexus_tick", outcome: "unknown-outcome", startedAt: "2026-12-10T00:00:00.000Z", finishedAt: "2026-12-10T00:01:00.000Z" }
  ];
  for (const summary of summaries) {
    const { calls, store } = countingStore();
    let runOnceCalls = 0;
    const scheduler = buildLedgerScheduler({
      tickRuns: {
        begin: async () => ({ ok: true }),
        finish: async () => ({ ok: true }),
        supportsFencing: async () => true,
        latest: async () => summary
      },
      store,
      runOnce: async () => { runOnceCalls += 1; return { ok: true }; }
    });
    await scheduler.configure({ enabled: true });
    const result = await scheduler.tick({ trigger: "manual" });
    assert.equal(result.ok, false, JSON.stringify(summary));
    assert.equal(result.code, "tick_ledger_unavailable", JSON.stringify(summary));
    assert.equal(calls.acquire, 0, "no lock for " + JSON.stringify(summary));
    assert.equal(runOnceCalls, 0, "no work for " + JSON.stringify(summary));
  }
});

test("a genuinely empty, valid ledger still permits the fenced path", async () => {
  const tickRuns = createMemoryTickRuns();
  let runOnceCalls = 0;
  const scheduler = buildLedgerScheduler({
    tickRuns,
    store: countingStore().store,
    runOnce: async () => { runOnceCalls += 1; return { ok: true, advanced: 1 }; }
  });
  await scheduler.configure({ enabled: true });

  assert.equal(await tickRuns.latest({ lane: "nexus_tick" }), null, "the ledger is empty");
  const result = await scheduler.tick({ trigger: "manual" });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.ran, true);
  assert.equal(runOnceCalls, 1);
  assert.notEqual(await tickRuns.latest({ lane: "nexus_tick" }), null, "the fenced tick wrote its row");
});

/* ───────── F-1C: the D1 envelope must be proven, and closed runs must be closed ───────── */

const D1_CONFIG = { accountId: "acct-test", databaseId: "db-test", apiToken: "test-token" };

function d1Fetch({ status = 200, ok = true, payload } = {}) {
  return async () => ({
    ok,
    status,
    async json() { return payload; }
  });
}

function strictQuery(options) {
  return createStrictD1RowQuery({ ...D1_CONFIG, fetchImpl: d1Fetch(options) });
}

test("a running summary without finishedAt is valid and permits the tick", async () => {
  const { calls, store } = countingStore();
  let runOnceCalls = 0;
  const scheduler = buildLedgerScheduler({
    tickRuns: {
      begin: async () => ({ ok: true }),
      finish: async () => ({ ok: true }),
      supportsFencing: async () => true,
      latest: async () => ({
        runId: "tick_live", lane: "nexus_tick", outcome: "running",
        startedAt: new Date(Date.now() - 1_000).toISOString(), finishedAt: null
      })
    },
    store,
    runOnce: async () => { runOnceCalls += 1; return { ok: true }; }
  });
  await scheduler.configure({ enabled: true });

  const result = await scheduler.tick({ trigger: "manual" });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.ran, true);
  assert.equal(calls.acquire, 1);
  assert.equal(runOnceCalls, 1);
});

test("a malformed strict D1 envelope cannot become an empty ownership table", async () => {
  for (const payload of [
    { success: true },
    { success: true, result: {} },
    { success: true, result: [{ notRows: [] }] },
    { success: true, result: [null] }
  ]) {
    const tickRuns = createQueryTickRuns({ query: strictQuery({ payload }) });
    assert.equal(await tickRuns.supportsFencing(), false, JSON.stringify(payload));
  }
});

test("a malformed strict D1 envelope cannot become an empty tick ledger or evade the refusal", async () => {
  const { calls, store } = countingStore();
  let runOnceCalls = 0;
  const tickRuns = createQueryTickRuns({ query: strictQuery({ payload: { success: true, result: {} } }) });
  await assert.rejects(() => tickRuns.latest({ lane: "nexus_tick" }));
  const scheduler = buildLedgerScheduler({
    tickRuns,
    store,
    runOnce: async () => { runOnceCalls += 1; return { ok: true }; }
  });
  await scheduler.configure({ enabled: true });
  const result = await scheduler.tick({ trigger: "manual" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "fencing_unavailable");
  assert.equal(calls.acquire, 0);
  assert.equal(runOnceCalls, 0);
});

test("a valid empty SELECT stays valid under the strict adapter", async () => {
  const tickRuns = createQueryTickRuns({ query: strictQuery({ payload: { success: true, result: [{ results: [] }] } }) });
  assert.equal(await tickRuns.supportsFencing(), true);
  assert.equal(await tickRuns.latest({ lane: "nexus_tick" }), null);
});

test("D1 HTTP and query errors stay fail-closed", async () => {
  const httpError = createQueryTickRuns({ query: strictQuery({ status: 500, ok: false, payload: {} }) });
  assert.equal(await httpError.supportsFencing(), false);
  await assert.rejects(() => httpError.latest({ lane: "nexus_tick" }), /D1 runtime query failed/);

  const rejected = createQueryTickRuns({
    query: createStrictD1RowQuery({ ...D1_CONFIG, fetchImpl: async () => { throw new Error("network down"); } })
  });
  assert.equal(await rejected.supportsFencing(), false);
  await assert.rejects(() => rejected.latest({ lane: "nexus_tick" }), /network down/);
});

test("non-strict repositories keep their existing empty-array behaviour", async () => {
  const query = createD1RowQuery({ ...D1_CONFIG, fetchImpl: d1Fetch({ payload: { success: true, result: {} } }) });
  assert.deepEqual(await query("SELECT 1"), []);
  const partial = createD1RowQuery({ ...D1_CONFIG, fetchImpl: d1Fetch({ payload: { success: true, result: [{ results: [{ n: 1 }] }, {}] } }) });
  assert.deepEqual(await partial("SELECT 1"), [{ n: 1 }]);
});

test("every production scheduler ledger query is constructed in strict mode", () => {
  const bridge = readFileSync(new URL("../device-command-bridge.mjs", import.meta.url), "utf8");
  assert.match(bridge, /const strictTickQuery = hasD1 \? createStrictD1RowQuery\(/, "bridge builds one strict query");
  assert.match(bridge, /createQueryTickRuns\(\{ query: strictTickQuery \}\)/, "bridge tick ledger is strict");
  assert.match(bridge, /createSchedulerOverrunAckRepository\(\{ query: strictTickQuery \}\)/, "bridge acknowledgement registry is strict");
  for (const file of ["../scripts/nexus-tick.mjs", "../scripts/nexus-recovery.mjs"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.match(source, /const tickRowQuery = (?:query \|\| )?createStrictD1RowQuery\(/, file + " builds a strict ledger query");
    assert.match(source, /createQueryTickRuns\(\{ query: tickRowQuery/, file + " uses the strict ledger query");
  }
});
