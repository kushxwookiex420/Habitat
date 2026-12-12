import test from "node:test";
import assert from "node:assert/strict";
import { createMissionAdvancer } from "../ax-scheduler-missions.mjs";
import { createBoundedScheduler } from "../ax-bounded-scheduler.mjs";
import { createMemoryTickRuns } from "../ax-tick-run-repository.mjs";

function missionRecord(id, createdAt, status = "running") {
  return { id, createdAt, status };
}

function fakeMissions(records, { listThrows = false } = {}) {
  return {
    async list({ status }) {
      if (listThrows) throw new Error("queue unavailable");
      return records.filter(record => record.status === status);
    }
  };
}

function runtimeReturning(outcomes) {
  const calls = [];
  return {
    calls,
    async advance(missionId) {
      calls.push(missionId);
      const next = outcomes.shift();
      if (typeof next === "function") return next(missionId);
      return next || { ok: true, status: "running", submitted: 0, verified: 0 };
    }
  };
}

const quiet = { warn() {}, error() {}, log() {} };

test("a mission-version conflict is retried a bounded number of times", async () => {
  const records = [missionRecord("msn_a", "2026-01-01T00:00:00Z")];
  const runtime = runtimeReturning([
    { ok: false, code: "mission_conflict" },
    { ok: false, code: "mission_version_conflict" },
    { ok: true, status: "running", submitted: 1, verified: 0 }
  ]);
  const advancer = createMissionAdvancer({ runtime, missions: fakeMissions(records), retries: 2, log: quiet });
  const report = await advancer.advance({ limit: 1 });
  assert.equal(report.ok, true);
  assert.equal(report.results[0].attempts, 2);
  assert.equal(report.results[0].submitted, 1);
  assert.equal(runtime.calls.length, 3);
});

test("conflicts beyond the bound are reported, not retried forever", async () => {
  const records = [missionRecord("msn_a", "2026-01-01T00:00:00Z")];
  const runtime = runtimeReturning([
    { ok: false, code: "mission_conflict" },
    { ok: false, code: "mission_conflict" },
    { ok: false, code: "mission_conflict" },
    { ok: false, code: "mission_conflict" }
  ]);
  const advancer = createMissionAdvancer({ runtime, missions: fakeMissions(records), retries: 2, log: quiet });
  const report = await advancer.advance({ limit: 1 });
  assert.equal(report.ok, true);
  assert.equal(report.failed, 1);
  assert.equal(report.results[0].code, "mission_conflict_exhausted");
  assert.equal(report.results[0].attempts, 3);
  assert.equal(runtime.calls.length, 3, "retries are bounded to 1 + retries attempts");
});

test("a non-conflict refusal is reported without a retry", async () => {
  const runtime = runtimeReturning([{ ok: false, code: "objective_mismatch" }]);
  const advancer = createMissionAdvancer({
    runtime,
    missions: fakeMissions([missionRecord("msn_a", "2026-01-01T00:00:00Z")]),
    retries: 2,
    log: quiet
  });
  const report = await advancer.advance({ limit: 1 });
  assert.equal(report.results[0].ok, false);
  assert.equal(report.results[0].code, "objective_mismatch");
  assert.equal(runtime.calls.length, 1);
});

test("one throwing mission does not stop the pass", async () => {
  const records = [
    missionRecord("msn_a", "2026-01-01T00:00:00Z"),
    missionRecord("msn_b", "2026-01-02T00:00:00Z")
  ];
  const runtime = runtimeReturning([
    () => { throw new Error("storage exploded"); },
    { ok: true, status: "running", submitted: 1, verified: 0 }
  ]);
  const advancer = createMissionAdvancer({ runtime, missions: fakeMissions(records), log: quiet });
  const report = await advancer.advance({ limit: 2 });
  assert.equal(report.ok, true);
  assert.equal(report.advanced, 2);
  assert.equal(report.failed, 1);
  assert.equal(report.results[0].code, "advance_threw");
  assert.equal(report.results[1].ok, true);
  assert.equal(report.submitted, 1);
});

test("selection is deduplicated, ordered deterministically and bounded", async () => {
  const records = [
    missionRecord("msn_b", "2026-01-02T00:00:00Z", "running"),
    missionRecord("msn_a", "2026-01-01T00:00:00Z", "running"),
    missionRecord("msn_c", "2026-01-03T00:00:00Z", "planned")
  ];
  const runtime = runtimeReturning([{ ok: true }, { ok: true }]);
  const advancer = createMissionAdvancer({ runtime, missions: fakeMissions(records), log: quiet });
  const report = await advancer.advance({ limit: 2 });
  assert.equal(report.considered, 3);
  assert.equal(report.advanced, 2);
  assert.deepEqual(runtime.calls, ["msn_a", "msn_b"]);
});

test("an aborted signal stops before the next mission", async () => {
  const records = [
    missionRecord("msn_a", "2026-01-01T00:00:00Z"),
    missionRecord("msn_b", "2026-01-02T00:00:00Z")
  ];
  const controller = new AbortController();
  const runtime = runtimeReturning([() => { controller.abort(); return { ok: true }; }, { ok: true }]);
  const advancer = createMissionAdvancer({ runtime, missions: fakeMissions(records), log: quiet });
  const report = await advancer.advance({ limit: 2, signal: controller.signal });
  assert.equal(runtime.calls.length, 1);
  assert.equal(report.results[1].code, "aborted");
});

test("an unreadable mission queue fails the pass explicitly", async () => {
  const advancer = createMissionAdvancer({
    runtime: runtimeReturning([{ ok: true }]),
    missions: fakeMissions([], { listThrows: true }),
    log: quiet
  });
  const report = await advancer.advance({ limit: 1 });
  assert.equal(report.ok, false);
  assert.equal(report.code, "mission_queue_unavailable");
});

function schedulerHarness({ missions, runOnce = async () => ({ ok: true }) } = {}) {
  const calls = { advance: 0 };
  const wrapped = missions ? {
    async advance(context) {
      calls.advance += 1;
      return missions.advance(context);
    }
  } : null;
  const controls = {
    async snapshot() { return { ok: true, state: "running", limits: { maxTasksPerTick: 1, maxTickDurationMs: 60_000, failureThreshold: 5 } }; },
    async setLimits() { return { ok: true }; },
    async audit() { return { ok: true }; },
    async emergencyStop() { return { ok: true, state: "stopped" }; }
  };
  const scheduler = createBoundedScheduler({
    controls,
    tickRuns: createMemoryTickRuns(),
    runOnce,
    missions: wrapped,
    log: quiet
  });
  return { scheduler, calls };
}

test("the scheduler advances missions inside a successful tick and surfaces the report", async () => {
  const { scheduler, calls } = schedulerHarness({
    missions: { async advance() { return { ok: true, advanced: 1, submitted: 2, verified: 1, completed: 0, failed: 0 }; } }
  });
  await scheduler.configure({ enabled: true, intervalMs: 60_000 });
  const tick = await scheduler.tick({ trigger: "test" });
  assert.equal(tick.ok, true);
  assert.equal(calls.advance, 1);
  assert.equal(tick.missions.submitted, 2);
  assert.equal(tick.result.missions.submitted, 2);
});

test("a disabled scheduler never advances missions", async () => {
  const { scheduler, calls } = schedulerHarness({ missions: { async advance() { return { ok: true, advanced: 0 }; } } });
  const tick = await scheduler.tick({ trigger: "test" });
  assert.equal(tick.code, "disabled");
  assert.equal(calls.advance, 0);
});

test("a failed bounded run does not advance missions", async () => {
  const { scheduler, calls } = schedulerHarness({
    missions: { async advance() { return { ok: true, advanced: 1 }; } },
    runOnce: async () => ({ ok: false, code: "adapter_failed" })
  });
  await scheduler.configure({ enabled: true, intervalMs: 60_000 });
  const tick = await scheduler.tick({ trigger: "test" });
  assert.equal(tick.ok, false);
  assert.equal(tick.code, "adapter_failed");
  assert.equal(calls.advance, 0);
});

test("an unreadable mission queue fails the tick instead of reporting a quiet success", async () => {
  const { scheduler } = schedulerHarness({
    missions: { async advance() { return { ok: false, code: "mission_queue_unavailable" }; } }
  });
  await scheduler.configure({ enabled: true, intervalMs: 60_000 });
  const tick = await scheduler.tick({ trigger: "test" });
  assert.equal(tick.ok, false);
  assert.equal(tick.code, "mission_queue_unavailable");
});
