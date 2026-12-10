import test from "node:test";
import assert from "node:assert/strict";
import { createBoundedScheduler, SCHEDULER_LOCK_TABLE } from "../ax-bounded-scheduler.mjs";
import { createMemoryTickRuns } from "../ax-tick-run-repository.mjs";

/**
 * Adversarial lock-safety evidence for the bounded scheduler.
 *
 * The question these tests answer is narrow and hostile: after a worker loses ownership of the
 * tick lock, can its work still be recorded as the outcome? Every test below either forces a
 * takeover or removes the fence, and asserts that success is impossible afterwards.
 *
 * The store is a shared in-process fake with the exact production contract (acquire / renew /
 * release / ownerLive / fenceSupported). It lives in one object, so two "processes" are two
 * scheduler instances over the same state, which is what the D1 conditional UPDATE serialises.
 */

function fakeControls({ state = "running", limits = {} } = {}) {
  const calls = { setLimits: [], audit: [], emergencyStop: [] };
  const current = {
    state,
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
      return { ok: true, state: current.state, stoppedAt: null, limits: { ...current.limits } };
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
      return { ok: true, state: "stopped" };
    }
  };
}

/** Shared store with the production contract; ownership is one row, exactly like D1. */
function createSharedStore({ startMs = 1_800_000_000_000 } = {}) {
  const state = {
    id: "global",
    enabled: 1,
    interval_ms: 300_000,
    consecutive_failures: 0,
    lock_owner: null,
    lock_fence: 0,
    lock_expires_at: null,
    updated_at: new Date(startMs).toISOString()
  };
  const counters = { acquire: 0, renew: 0, release: 0, refused: 0 };
  let renewFails = false;
  const store = {
    adapter: "shared-fake",
    durable: true,
    state,
    counters,
    async fenceSupported() {
      return true;
    },
    async initialize() {
      return { ok: true };
    },
    async load() {
      return { ...state };
    },
    async saveSettings({ enabled, intervalMs, consecutiveFailures, nowIso }) {
      if (typeof enabled === "boolean") state.enabled = enabled ? 1 : 0;
      if (Number.isFinite(Number(intervalMs))) state.interval_ms = Number(intervalMs);
      if (Number.isFinite(Number(consecutiveFailures))) state.consecutive_failures = Number(consecutiveFailures);
      state.updated_at = nowIso;
      return { ok: true, row: { ...state } };
    },
    async acquire({ owner, ttlMs, nowMs }) {
      if (state.lock_owner) {
        const expires = Date.parse(state.lock_expires_at || "");
        if (Number.isFinite(expires) && expires > nowMs) {
          counters.refused += 1;
          return { ok: false, code: "lock_held", holder: state.lock_owner, expiresAt: state.lock_expires_at };
        }
      }
      state.lock_fence = Number(state.lock_fence || 0) + 1;
      state.lock_owner = owner;
      state.lock_expires_at = new Date(nowMs + Math.max(1_000, Number(ttlMs) || 0)).toISOString();
      counters.acquire += 1;
      return { ok: true, owner, fence: state.lock_fence };
    },
    async renew({ owner, fence, ttlMs, nowMs }) {
      if (renewFails) return { ok: false, code: "lock_lost" };
      if (state.lock_owner !== owner || Number(state.lock_fence) !== Number(fence)) {
        return { ok: false, code: "lock_lost" };
      }
      const expires = Date.parse(state.lock_expires_at || "");
      if (!Number.isFinite(expires) || expires <= nowMs) return { ok: false, code: "lease_expired" };
      state.lock_expires_at = new Date(nowMs + Math.max(1_000, Number(ttlMs) || 0)).toISOString();
      counters.renew += 1;
      return { ok: true, owner, fence: Number(state.lock_fence) };
    },
    async assertOwned({ owner, fence, nowMs }) {
      if (renewFails) return { ok: false, code: "lock_lost" };
      if (state.lock_owner !== owner || Number(state.lock_fence) !== Number(fence)) {
        return { ok: false, code: "lock_lost" };
      }
      const expires = Date.parse(state.lock_expires_at || "");
      if (!Number.isFinite(expires) || expires <= nowMs) return { ok: false, code: "lease_expired" };
      return { ok: true, owner, fence: Number(state.lock_fence), expiresAt: state.lock_expires_at };
    },
    async release({ owner, fence }) {
      if (state.lock_owner !== owner || Number(state.lock_fence) !== Number(fence)) {
        return { ok: false, code: "lock_lost" };
      }
      state.lock_owner = null;
      state.lock_expires_at = null;
      counters.release += 1;
      return { ok: true };
    },
    async ownerLive({ owner, nowMs }) {
      if (state.lock_owner !== owner) return false;
      const expires = Date.parse(state.lock_expires_at || "");
      return Number.isFinite(expires) && expires > nowMs;
    },
    // --- test controls -------------------------------------------------------
    setRenewFailure(value) {
      renewFails = value === true;
    },
    /** A competing owner takes the lock, as an expired-lease takeover does. */
    takeOver(owner, atMs) {
      state.lock_fence = Number(state.lock_fence || 0) + 1;
      state.lock_owner = owner;
      state.lock_expires_at = new Date(atMs + 600_000).toISOString();
      return state.lock_fence;
    },
    expireLock(atMs) {
      if (state.lock_owner) state.lock_expires_at = new Date(atMs - 1).toISOString();
    }
  };
  return store;
}

function build({ store = createSharedStore(), nowMs = () => Date.now(), tickRuns = createMemoryTickRuns({ now: () => new Date(nowMs()).toISOString() }), controls = fakeControls(), runOnce = async () => ({ ok: true }), missions = null, settleGraceMs } = {}) {
  const scheduler = createBoundedScheduler({
    controls,
    tickRuns,
    store,
    runOnce,
    missions,
    settleGraceMs,
    now: () => new Date(nowMs()).toISOString(),
    nowMs,
    log: { log() {}, warn() {}, error() {} }
  });
  return { scheduler, controls, store, tickRuns };
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test("two simultaneous ticks: exactly one acquires, the other is refused as overlap", async () => {
  const store = createSharedStore();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let started = 0;
  const { scheduler } = build({
    store,
    runOnce: async () => { started += 1; await gate; return { ok: true }; }
  });
  await scheduler.configure({ enabled: true });

  const first = scheduler.tick({ trigger: "first" });
  await pause(20);
  const second = await scheduler.tick({ trigger: "second" });
  assert.equal(second.ok, false);
  assert.equal(second.ran, false);
  assert.equal(second.code, "overlap");
  assert.equal(started, 1);

  release();
  const result = await first;
  assert.equal(result.ok, true);
  assert.equal(store.state.lock_owner, null, "the winner released its own lock");
});

test("competing acquisition of the same lease: the second owner is refused, not queued", async () => {
  const store = createSharedStore();
  const first = await store.acquire({ owner: "scheduler:a", ttlMs: 60_000, nowMs: 1_000 });
  assert.equal(first.ok, true);
  assert.equal(first.fence, 1);
  const second = await store.acquire({ owner: "scheduler:b", ttlMs: 60_000, nowMs: 1_000 });
  assert.equal(second.ok, false);
  assert.equal(second.code, "lock_held");
  assert.equal(second.holder, "scheduler:a");
  assert.equal(store.state.lock_fence, 1, "a refused acquire never advances the fence");
});

test("a long tick renews its lease and keeps one fence for the whole run", async () => {
  const clock = 1_000_000;
  const store = createSharedStore();
  const { scheduler } = build({
    store,
    nowMs: () => clock,
    settleGraceMs: 400,
    controls: fakeControls({ limits: { maxTickDurationMs: 1_200 } }),
    runOnce: async ({ signal }) => {
      await pause(900);
      assert.equal(signal.aborted, false, "the renewal kept the tick's own deadline from being the only bound");
      return { ok: true };
    }
  });
  await scheduler.configure({ enabled: true, maxTickDurationMs: 1_200, failureThreshold: 10 });
  const result = await scheduler.tick();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(store.counters.renew >= 1, "the lease was renewed while work was running");
  assert.equal(result.fence, 1, "one acquire, one fence, for the whole run");
  assert.equal(store.state.lock_owner, null);
});

test("a refused renewal aborts the work and can never be reported as success", async () => {
  const clock = 1_000_000;
  const store = createSharedStore();
  const tickRuns = createMemoryTickRuns();
  let renewed = false;
  const { scheduler } = build({
    tickRuns,
    store,
    nowMs: () => clock,
    settleGraceMs: 300,
    controls: fakeControls({ limits: { maxTickDurationMs: 1_000 } }),
    runOnce: async ({ signal }) => {
      // The second renewal is refused, after the first one succeeded.
      while (!renewed) {
        if (store.counters.renew >= 1) {
          store.setRenewFailure(true);
          renewed = true;
        }
        await pause(20);
      }
      await pause(200);
      assert.equal(signal.aborted, true, "losing ownership aborts the work");
      return { ok: true, counters: { tasksCompleted: 1 } };
    }
  });
  await scheduler.configure({ enabled: true, maxTickDurationMs: 1_000, failureThreshold: 10 });
  const result = await scheduler.tick();
  assert.equal(result.ok, false);
  assert.equal(result.ran, true);
  assert.equal(result.code, "lock_lost");
  assert.equal(result.lockLost, "lock_lost");
  assert.equal(result.outcome, "failed");
  assert.equal(result.locked, false);
  const latest = await tickRuns.latest();
  assert.equal(latest.outcome, "failed");
  assert.equal(latest.code, "lock_lost");
  assert.notEqual(latest.outcome, "ok", "a lost lease never produces an ok row");
  assert.match(String(latest.detail), /timings=pre:\d+ms/, "phase timings are durable on a recorded tick");
});

test("release by a different owner or fence is refused and leaves the lock untouched", async () => {
  const store = createSharedStore();
  const held = await store.acquire({ owner: "scheduler:a", ttlMs: 60_000, nowMs: 1_000 });
  const wrongOwner = await store.release({ owner: "scheduler:b", fence: held.fence });
  assert.equal(wrongOwner.ok, false);
  assert.equal(wrongOwner.code, "lock_lost");
  const wrongFence = await store.release({ owner: "scheduler:a", fence: held.fence + 1 });
  assert.equal(wrongFence.ok, false);
  assert.equal(store.state.lock_owner, "scheduler:a", "a refused release does not clear the row");
  const correct = await store.release({ owner: "scheduler:a", fence: held.fence });
  assert.equal(correct.ok, true);
});

test("an expired lease is taken over and the fence advances", async () => {
  const store = createSharedStore();
  const first = await store.acquire({ owner: "scheduler:old", ttlMs: 1_000, nowMs: 1_000 });
  assert.equal(first.ok, true);
  const early = await store.acquire({ owner: "scheduler:new", ttlMs: 1_000, nowMs: 1_500 });
  assert.equal(early.ok, false, "an unexpired lease is not stolen");
  const takeover = await store.acquire({ owner: "scheduler:new", ttlMs: 1_000, nowMs: 2_100 });
  assert.equal(takeover.ok, true);
  assert.equal(takeover.fence, first.fence + 1, "takeover increments the token");
  const stale = await store.renew({ owner: "scheduler:old", fence: first.fence, ttlMs: 1_000, nowMs: 2_200 });
  assert.equal(stale.ok, false, "the previous owner cannot renew");
  assert.equal(stale.code, "lock_lost");
});

test("after a takeover and reap, the old worker's fenced close is refused and the ledger is unchanged", async () => {
  const store = createSharedStore();
  const tickRuns = createMemoryTickRuns();
  const oldFence = (await store.acquire({ owner: "scheduler:old", ttlMs: 60_000, nowMs: 1_000 })).fence;
  await tickRuns.begin({ runId: "tick_old", owner: "scheduler:old", startedAt: new Date(1_000).toISOString(), fence: oldFence });
  const newFence = store.takeOver("scheduler:new", 2_000);
  assert.equal(newFence, oldFence + 1);

  // The new owner's reaper proves the old owner dead and closes the row as interrupted.
  const reaped = await tickRuns.reapStale({
    maxAgeMs: 100,
    finishedAt: new Date(3_000).toISOString(),
    isOwnerLive: owner => store.ownerLive({ owner, nowMs: 3_000 })
  });
  assert.deepEqual(reaped.runIds, ["tick_old"]);
  const staleClose = await tickRuns.finish({ runId: "tick_old", outcome: "ok", fence: oldFence });
  assert.equal(staleClose.ok, false);
  assert.equal(staleClose.code, "fence_mismatch");
  assert.equal((await tickRuns.latest()).outcome, "interrupted", "the stale worker did not overwrite the reaper's verdict");
});

test("an executor that ignores AbortSignal: the tick is interrupted, the lock is retained, no ok is claimed", async () => {
  let clock = 1_000_000;
  const store = createSharedStore();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let executions = 0;
  const { scheduler } = build({
    store,
    nowMs: () => clock,
    settleGraceMs: 250,
    controls: fakeControls({ limits: { maxTickDurationMs: 400 } }),
    runOnce: async () => { executions += 1; await gate; return { ok: true, counters: { tasksCompleted: 5 } }; }
  });
  await scheduler.configure({ enabled: true, maxTickDurationMs: 400, failureThreshold: 10 });
  const result = await scheduler.tick();
  assert.equal(result.ok, false);
  assert.equal(result.outcome, "interrupted");
  assert.equal(result.code, "duration_exceeded_unsettled");
  assert.equal(result.settled, false, "the work did not stop inside the grace window");
  assert.equal(result.locked, false);
  assert.equal(store.state.lock_owner !== null, true, "the lock was retained, not released");

  // A second tick cannot start on top of the live run, even though the process is still holding it.
  // It is refused either for the retained lock or for the overrun verdict; both are refusals, and
  // neither starts work.
  const blocked = await scheduler.tick();
  assert.equal(blocked.ran, false);
  assert.ok(["overlap", "duration_exceeded"].includes(blocked.code), "refusal code: " + blocked.code);
  assert.equal(executions, 1, "no second execution started");

  release();
  await pause(50);
  // Once the TTL has passed, ownership is provably gone and the next tick may run and reap.
  clock += 31_000;
  const next = await scheduler.tick({ trigger: "after-ttl" });
  assert.equal(next.ran, true);
  assert.equal(next.ok, true, JSON.stringify(next));
});

test("a settlement that outlives the grace window keeps the lock and never closes as ok", async () => {
  const clock = 1_000_000;
  const store = createSharedStore();
  const { scheduler, tickRuns } = build({
    store,
    nowMs: () => clock,
    settleGraceMs: 200,
    controls: fakeControls({ limits: { maxTickDurationMs: 300 } }),
    // Ignores the signal and resolves long after both the deadline and the grace.
    runOnce: async () => { await pause(800); return { ok: true }; }
  });
  await scheduler.configure({ enabled: true, maxTickDurationMs: 300, failureThreshold: 10 });
  const result = await scheduler.tick();
  assert.equal(result.ok, false);
  assert.equal(result.outcome, "interrupted");
  assert.equal(result.settled, false);
  assert.equal(result.locked, false);
  const latest = await tickRuns.latest();
  assert.equal(latest.outcome, "interrupted");
  assert.equal(latest.code, "duration_exceeded_unsettled");
  assert.equal(store.state.lock_owner !== null, true);
});

test("process termination mid-execution: a later tick reaps the dead run and does not repeat missions", async () => {
  const tickRuns = createMemoryTickRuns();
  const store = createSharedStore();
  const deadFence = (await store.acquire({ owner: "scheduler:dead", ttlMs: 30_000, nowMs: 1_000 })).fence;
  await tickRuns.begin({
    runId: "tick_dead",
    owner: "scheduler:dead",
    startedAt: new Date(1_000).toISOString(),
    fence: deadFence
  });
  store.expireLock(2_000);
  let advanced = 0;
  const { scheduler } = build({
    store,
    tickRuns,
    nowMs: () => 100_000,
    missions: { advance: async () => { advanced += 1; return { ok: true, recovered: 1 }; } }
  });
  await scheduler.configure({ enabled: true, failureThreshold: 10 });
  const result = await scheduler.tick();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(advanced, 1, "exactly one mission pass for the new tick");
  const latest = await tickRuns.latest();
  assert.equal(latest.runId, result.runId);
  assert.match(String(latest.detail), /reaped:1\(tick_dead\)/);
});

test("restart with an unsettled live tick: the reaper leaves it alone and the next tick is refused", async () => {
  const tickRuns = createMemoryTickRuns();
  const store = createSharedStore();
  const liveFence = (await store.acquire({ owner: "scheduler:live", ttlMs: 600_000, nowMs: 1_000 })).fence;
  await tickRuns.begin({ runId: "tick_live", owner: "scheduler:live", startedAt: new Date(1_000).toISOString(), fence: liveFence });

  const { scheduler } = build({ store, tickRuns, nowMs: () => 500_000 });
  await scheduler.configure({ enabled: true });
  const refused = await scheduler.tick();
  assert.equal(refused.ran, false);
  assert.equal(refused.code, "overlap");
  const still = await tickRuns.latest();
  assert.equal(still.runId, "tick_live");
  assert.equal(still.outcome, "running", "elapsed age alone never kills a live lease");
});

test("tick refuses with fencing_unavailable when the lock store cannot fence", async () => {
  const store = createSharedStore();
  store.fenceSupported = async () => false;
  let called = 0;
  const { scheduler } = build({ store, runOnce: async () => { called += 1; return { ok: true }; } });
  await scheduler.configure({ enabled: true });
  const result = await scheduler.tick();
  assert.equal(result.ok, false);
  assert.equal(result.ran, false);
  assert.equal(result.code, "fencing_unavailable");
  assert.equal(result.ownershipTable, SCHEDULER_LOCK_TABLE);
  assert.equal(result.storeFenced, false);
  assert.equal(called, 0);
});

test("tick refuses with fencing_unavailable when the ledger cannot fence", async () => {
  const store = createSharedStore();
  const tickRuns = createMemoryTickRuns();
  tickRuns.supportsFencing = async () => false;
  let called = 0;
  const { scheduler } = build({ store, tickRuns, runOnce: async () => { called += 1; return { ok: true }; } });
  await scheduler.configure({ enabled: true });
  const result = await scheduler.tick();
  assert.equal(result.code, "fencing_unavailable");
  assert.equal(result.ledgerFenced, false);
  assert.equal(called, 0);
});

test("repeatable timing: five bounded ticks report monotonic phase timings within bound + grace", async () => {
  const clock = 1_000_000;
  const store = createSharedStore();
  let ticks = 0;
  const { scheduler, tickRuns } = build({
    store,
    nowMs: () => clock + ticks * 10_000,
    settleGraceMs: 1_000,
    controls: fakeControls({ limits: { maxTickDurationMs: 5_000 } }),
    runOnce: async () => { await pause(20); return { ok: true }; }
  });
  await scheduler.configure({ enabled: true, maxTickDurationMs: 5_000, failureThreshold: 10 });
  const totals = [];
  for (let index = 0; index < 5; index += 1) {
    const result = await scheduler.tick({ trigger: "timing-" + index });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(typeof result.timings.run, "number");
    assert.equal(typeof result.timings.preflight, "number");
    assert.equal(typeof result.timings.mission, "number");
    assert.equal(Number.isFinite(result.timings.total), true);
    const row = await tickRuns.latest();
    // A pristine ok tick keeps its historical null detail; the caller still gets the timings.
    assert.equal(row.detail, null);
    assert.ok(result.timings.total <= 5_000 + 1_000, "total " + result.timings.total + "ms exceeded bound + grace");
    totals.push(result.timings.total);
    ticks += 1;
  }
  const sorted = [...totals].sort((a, b) => a - b);
  const pick = fraction => sorted[Math.min(sorted.length - 1, Math.floor(fraction * (sorted.length - 1)))];
  const p50 = pick(0.5);
  const p95 = pick(0.95);
  const max = sorted[sorted.length - 1];
  console.log("SCHEDULER_TIMING p50=" + p50 + "ms p95=" + p95 + "ms max=" + max + "ms n=" + sorted.length);
  assert.ok(p95 >= p50);
  assert.ok(max >= p95);
});

test("the ownership table is provisioned by the reviewed migration, replayed twice", async () => {
  // The scheduler used to create this table during runtime initialization. It no longer does: an
  // un-migrated database must refuse to tick, and the table must come from the additive, replay-safe
  // migration file that the reviewed runner applies after it has checked the target identity.
  const { DatabaseSync } = await import("node:sqlite");
  const { readFileSync } = await import("node:fs");
  const { createQuerySchedulerStore } = await import("../ax-bounded-scheduler.mjs");
  const sql = readFileSync(new URL("../migrations/0033_ax_scheduler_fencing.sql", import.meta.url), "utf8");
  const executable = sql.replace(/^--.*$/gm, "");
  assert.match(executable, /CREATE TABLE IF NOT EXISTS habitat_ax_scheduler_locks/);
  assert.doesNotMatch(sql, /^\s*ALTER\s+TABLE/im, "the migration must not alter an existing table");
  const db = new DatabaseSync(":memory:");
  const query = async (statement, params = []) => db.prepare(statement).all(...params);
  try {
    const store = createQuerySchedulerStore({ query });
    assert.equal(await store.fenceSupported(), false, "runtime code does not create the table");
    await assert.rejects(
      () => store.acquire({ owner: "worker-a", ttlMs: 5_000, nowMs: 1_000 }),
      /no such table|habitat_ax_scheduler_locks/,
      "no lease without the migration"
    );

    db.exec(sql);
    db.exec(sql); // replay: idempotent, and a second run must not fail
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").all("habitat_ax_scheduler_locks");
    assert.equal(tables.length, 1);

    const acquired = await store.acquire({ owner: "worker-a", ttlMs: 5_000, nowMs: 1_000 });
    assert.equal(acquired.ok, true);
    assert.equal(acquired.fence, 1, "the first owner gets token 1");

    const wrongToken = await store.renew({ owner: "worker-a", fence: 99, ttlMs: 5_000, nowMs: 1_100 });
    assert.equal(wrongToken.code, "lock_lost");
    const renewed = await store.renew({ owner: "worker-a", fence: 1, ttlMs: 9_000, nowMs: 1_200 });
    assert.equal(renewed.ok, true);

    const wrongOwner = await store.release({ owner: "worker-b", fence: 1 });
    assert.equal(wrongOwner.code, "lock_lost");
    assert.equal((await store.release({ owner: "worker-a", fence: 1 })).ok, true);
    const second = await store.acquire({ owner: "worker-b", ttlMs: 5_000, nowMs: 2_000 });
    assert.equal(second.fence, 2, "every ownership change increments the token");
  } finally {
    db.close();
  }
});

test("the migration is the only definition of the ownership table", async () => {
  const { readFileSync } = await import("node:fs");
  const rawSource = readFileSync(new URL("../ax-bounded-scheduler.mjs", import.meta.url), "utf8");
  const source = rawSource
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(source, /CREATE TABLE[^"]*scheduler_locks/i, "runtime code never defines the table");
  assert.doesNotMatch(source, /ALTER\s+TABLE/i, "runtime code never alters a table");
  assert.doesNotMatch(source, /SCHEDULER_FENCE_TABLE/, "the removed compatibility alias must not return");
  assert.ok(rawSource.includes("provisioned only by") && rawSource.includes("0033_ax_scheduler_fencing.sql"), "runtime documentation names the migration as the sole provisioning path");
  assert.match(rawSource, /runtime only probes it read-only/, "runtime documentation must not imply schema creation");

  const sql = readFileSync(new URL("../migrations/0033_ax_scheduler_fencing.sql", import.meta.url), "utf8");
  const body = sql.replace(/^--.*$/gm, "");
  const create = body.split(";").map(part => part.trim()).find(part => /^CREATE TABLE/i.test(part));
  assert.ok(create, "the migration creates the table");
  for (const column of ["id", "owner", "fence", "expires_at", "updated_at"]) {
    assert.match(create, new RegExp("\\b" + column + "\\b"), "missing column " + column);
  }
  assert.match(create, /PRIMARY KEY/);
  assert.match(create, /IF NOT EXISTS/);
});

test("the production ledger refuses a superseded worker's close", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { readFileSync } = await import("node:fs");
  const { createQuerySchedulerStore } = await import("../ax-bounded-scheduler.mjs");
  const { createQueryTickRuns } = await import("../ax-tick-run-repository.mjs");
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0028_ax_tick_runs.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0033_ax_scheduler_fencing.sql", import.meta.url), "utf8"));
  const query = async (sql, params = []) => db.prepare(sql).all(...params);
  const store = createQuerySchedulerStore({ query });
  const tickRuns = createQueryTickRuns({ query });
  let tookOver = false;
  const scheduler = createBoundedScheduler({
    controls: fakeControls({ limits: { maxTickDurationMs: 5_000 } }),
    tickRuns,
    store,
    settleGraceMs: 500,
    log: { warn() {}, error() {}, info() {} },
    runOnce: async () => {
      // A second worker takes the expired lease while this one is still working.
      const lock = db.prepare("SELECT fence FROM habitat_ax_scheduler_locks WHERE id = 'global'").get();
      db.prepare("UPDATE habitat_ax_scheduler_locks SET owner = 'worker-b', fence = ?, expires_at = ? WHERE id = 'global'")
        .run(Number(lock.fence) + 1, new Date(Date.now() + 600_000).toISOString());
      tookOver = true;
      return { ok: true };
    }
  });
  await scheduler.configure({ enabled: true, maxTickDurationMs: 5_000 });
  const result = await scheduler.tick({ trigger: "takeover" });
  assert.equal(tookOver, true);
  assert.equal(result.ok, false, "a tick that lost its lock is never ok");
  assert.equal(result.code, "lock_lost");
  const row = db.prepare("SELECT outcome, code FROM habitat_ax_tick_runs ORDER BY started_at DESC LIMIT 1").get();
  assert.equal(row.outcome, "running", "the superseded close was refused, the row was not closed as ok");
  db.close();
});

test("expiry without a takeover: a lapsed lease cannot be renewed and cannot close the tick", async () => {
  // No second worker appears. The only thing that changed is time, and that alone must remove the
  // right to renew and to report the work as done.
  let clock = 1_800_000_000_000;
  const store = createSharedStore({ startMs: clock });
  const tickRuns = createMemoryTickRuns({ now: () => new Date(clock).toISOString() });
  let lateRenewal = null;
  let guardCode = null;
  const { scheduler } = build({
    store,
    tickRuns,
    nowMs: () => clock,
    runOnce: async ({ ownership }) => {
      clock += 300_000; // the lease is 30 s at most; the work ran past it
      guardCode = (await ownership.assertOwned()).code;
      lateRenewal = await store.renew({
        owner: ownership.owner,
        fence: ownership.fence,
        ttlMs: 30_000,
        nowMs: clock
      });
      return { ok: true };
    }
  });
  await scheduler.configure({ enabled: true, maxTickDurationMs: 600_000 });
  const result = await scheduler.tick({ trigger: "expiry" });
  assert.equal(guardCode, "lease_expired", "the ownership guard reports expiry, not a takeover");
  assert.equal(lateRenewal.ok, false);
  assert.equal(lateRenewal.code, "lease_expired");
  assert.equal(result.ok, false);
  assert.equal(result.code, "lease_expired");
  assert.equal(result.locked, false);
  const latest = await tickRuns.latest();
  assert.notEqual(latest.outcome, "ok", "an expired tick is never recorded as ok");
});

test("late renewal: an expired lease cannot be renewed, even by its own owner", async () => {
  const store = createSharedStore();
  const acquired = await store.acquire({ owner: "worker-a", ttlMs: 5_000, nowMs: 1_000 });
  assert.equal(acquired.ok, true);
  // Expiry is exclusive: 6_000 is already outside the 5 s window that started at 1_000.
  const atBoundary = await store.renew({ owner: "worker-a", fence: acquired.fence, ttlMs: 5_000, nowMs: 6_000 });
  assert.equal(atBoundary.ok, false);
  assert.equal(atBoundary.code, "lease_expired");
  assert.equal(store.state.lock_expires_at, new Date(6_000).toISOString(), "a refused renewal changed nothing");

  const fresh = createSharedStore();
  const second = await fresh.acquire({ owner: "worker-a", ttlMs: 5_000, nowMs: 1_000 });
  const lastMoment = await fresh.renew({ owner: "worker-a", fence: second.fence, ttlMs: 5_000, nowMs: 5_999 });
  assert.equal(lastMoment.ok, true, "one millisecond inside the window is accepted");

  const stolen = createSharedStore();
  const third = await stolen.acquire({ owner: "worker-a", ttlMs: 5_000, nowMs: 1_000 });
  stolen.takeOver("worker-b", 6_000);
  const late = await stolen.renew({ owner: "worker-a", fence: third.fence, ttlMs: 5_000, nowMs: 6_001 });
  assert.equal(late.ok, false);
  assert.equal(late.code, "lock_lost", "after a takeover the old token is simply not the owner");
});

test("takeover during task writes: the stale worker's guarded write is refused before it lands", async () => {
  const store = createSharedStore();
  let taskWrites = 0;
  let guardBefore = null;
  let guardAfter = null;
  const { scheduler } = build({
    store,
    runOnce: async ({ ownership }) => {
      guardBefore = await ownership.assertOwned();
      store.takeOver("scheduler:new", Date.now());
      guardAfter = await ownership.assertOwned();
      if (guardAfter.ok) taskWrites += 1; // the guarded side effect
      return { ok: true };
    }
  });
  await scheduler.configure({ enabled: true });
  const result = await scheduler.tick({ trigger: "takeover-during-write" });
  assert.equal(guardBefore.ok, true);
  assert.equal(guardAfter.ok, false);
  assert.equal(guardAfter.code, "lock_lost");
  assert.equal(taskWrites, 0, "the task-level write never happened under the stale token");
  assert.equal(result.ok, false);
  assert.equal(result.code, "lock_lost");
});

test("stale completion: a real ledger refuses a close whose lease expired, even if nobody took over", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { readFileSync } = await import("node:fs");
  const { createQuerySchedulerStore } = await import("../ax-bounded-scheduler.mjs");
  const { createQueryTickRuns } = await import("../ax-tick-run-repository.mjs");
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0028_ax_tick_runs.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0033_ax_scheduler_fencing.sql", import.meta.url), "utf8"));
  const query = async (sql, params = []) => db.prepare(sql).all(...params);
  try {
    const store = createQuerySchedulerStore({ query });
    const tickRuns = createQueryTickRuns({ query });
    const base = 1_800_000_000_000;
    const acquired = await store.acquire({ owner: "worker-a", ttlMs: 30_000, nowMs: base });
    assert.equal(acquired.ok, true);
    await tickRuns.begin({
      runId: "tick_stale",
      owner: "worker-a",
      startedAt: new Date(base).toISOString(),
      fence: acquired.fence
    });
    // The lease lapses; no takeover happens.
    db.prepare("UPDATE habitat_ax_scheduler_locks SET expires_at = ? WHERE id = 'global'")
      .run(new Date(base - 1).toISOString());

    const guard = await store.assertOwned({ owner: "worker-a", fence: acquired.fence, nowMs: base + 1 });
    assert.equal(guard.ok, false);
    assert.equal(guard.code, "lease_expired");

    const closed = await tickRuns.finish({
      runId: "tick_stale",
      outcome: "ok",
      finishedAt: new Date(base + 1).toISOString(),
      owner: "worker-a",
      fence: acquired.fence
    });
    assert.equal(closed.ok, false);
    assert.equal(closed.code, "fence_mismatch");
    const row = db.prepare("SELECT outcome FROM habitat_ax_tick_runs WHERE run_id = 'tick_stale'").get();
    assert.equal(row.outcome, "running", "the stale completion did not close the ledger");
  } finally {
    db.close();
  }
});
