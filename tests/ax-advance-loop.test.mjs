import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createAdvanceLoop, ADVANCE_STATUS } from "../ax-advance-loop.mjs";
import { createBoundedScheduler } from "../ax-bounded-scheduler.mjs";
import { createMemoryTickRuns } from "../ax-tick-run-repository.mjs";
import { createWorkOrderStore, WORK_ORDER_MIGRATION } from "../ax-work-order.mjs";
import { createWorkOrderSupervisor } from "../ax-operations.mjs";

const quiet = { log() {}, warn() {}, error() {} };
const NOW = "2026-12-07T05:00:00.000Z";

function fakeControls({ state = "running" } = {}) {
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
      staleWorkerMs: 120_000
    }
  };
  return {
    current,
    async snapshot() { return { ok: true, state: current.state, limits: { ...current.limits } }; },
    async setLimits(patch) { Object.assign(current.limits, patch); return { ok: true, limits: { ...current.limits } }; },
    async audit() { return { ok: true }; },
    async emergencyStop() { current.state = "stopped"; return { ok: true, state: "stopped" }; }
  };
}

test("one bounded scheduler tick invokes exactly one advance contract", async () => {
  const calls = { runOnce: 0, advance: [] };
  const tickRuns = createMemoryTickRuns();
  const scheduler = createBoundedScheduler({
    controls: fakeControls(),
    tickRuns,
    runOnce: async () => { calls.runOnce += 1; return { ok: true }; },
    missions: {
      async advance(options) {
        calls.advance.push(options);
        return { ok: true, status: ADVANCE_STATUS.HEALTHY, runId: options.runId };
      }
    },
    log: quiet
  });
  await scheduler.configure({ enabled: true });
  const result = await scheduler.tick({ trigger: "test" });
  assert.equal(result.ok, true);
  assert.equal(calls.runOnce, 1);
  assert.equal(calls.advance.length, 1, "runOnce runs once and the single advance contract runs once");
  assert.equal(calls.advance[0].limit, 1);
  assert.equal(calls.advance[0].runId, result.runId);
  assert.equal(Number.isFinite(calls.advance[0].deadlineMs), true);
  assert.equal(calls.advance[0].signal instanceof AbortSignal, true);
});

test("a blocked advancement fails the tick instead of reporting healthy", async () => {
  const tickRuns = createMemoryTickRuns();
  const scheduler = createBoundedScheduler({
    controls: fakeControls(),
    tickRuns,
    runOnce: async () => ({ ok: true }),
    missions: {
      async advance() {
        return { ok: false, status: ADVANCE_STATUS.BLOCKED, code: "missions_schema_missing" };
      }
    },
    log: quiet
  });
  await scheduler.configure({ enabled: true });
  const result = await scheduler.tick();
  assert.equal(result.ok, false);
  assert.equal(result.code, "missions_schema_missing");
  const latest = await tickRuns.latest();
  assert.equal(latest.outcome, "failed");
});

test("emergency stop wins before the advance contract is reached", async () => {
  const calls = { advance: 0 };
  const controls = fakeControls();
  const scheduler = createBoundedScheduler({
    controls,
    tickRuns: createMemoryTickRuns(),
    runOnce: async () => ({ ok: true }),
    missions: { async advance() { calls.advance += 1; return { ok: true }; } },
    log: quiet
  });
  await scheduler.configure({ enabled: true });
  await controls.emergencyStop({ by: "owner", reason: "test" });
  const result = await scheduler.tick();
  assert.equal(result.code, "stopped");
  assert.equal(calls.advance, 0, "no mission work starts after an emergency stop");
});

test("the advance loop is bounded by the caller's limit and reports every configured lane", async () => {
  const calls = { recover: [], scan: 0, recoveries: [], graph: [] };
  const loop = createAdvanceLoop({
    missions: {
      async recover({ limit }) {
        calls.recover.push(limit);
        return { ok: true, recovered: 0, results: [] };
      }
    },
    workOrders: {
      async scan() {
        calls.scan += 1;
        return {
          ok: true,
          findings: [],
          decisions: [
            { workOrderId: "wo-1", action: "reassign" },
            { workOrderId: "wo-2", action: "escalate" },
            { workOrderId: "wo-3", action: "none" }
          ]
        };
      },
      async recover({ workOrderId }) {
        calls.recoveries.push(workOrderId);
        return workOrderId === "wo-2"
          ? { ok: true, action: "escalate", durable: true, decision: { reason: "evidence exists" } }
          : { ok: true, action: "reassign" };
      }
    },
    graph: {
      async advance({ limit }) {
        calls.graph.push(limit);
        return { ok: true, advanced: 0 };
      }
    },
    now: () => NOW,
    log: quiet
  });
  const report = await loop.advance({ limit: 1, runId: "run-1" });
  assert.equal(report.ok, true);
  assert.equal(report.status, "HEALTHY");
  assert.equal(report.runId, "run-1");
  assert.deepEqual(calls.recover, [1]);
  assert.deepEqual(calls.recoveries, ["wo-1"], "limit=1 stops after one work-order action");
  assert.deepEqual(calls.graph, [1]);
  assert.equal(report.workOrders.scan.decisions.length, 3);
  assert.equal(report.escalations.length, 0, "the bounded action never reached the second decision");
});

test("a failed mission recovery is BLOCKED, while work-order escalation remains durable", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/" + WORK_ORDER_MIGRATION + ".sql", import.meta.url), "utf8"));
  const query = async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
  const orders = createWorkOrderStore({ query, now: () => NOW, log: quiet });
  const supervisor = createWorkOrderSupervisor({ orders, now: () => NOW, staleMs: 1, maxRecoveries: 0 });
  const created = await orders.create({
    objective: "Inspect a failed work order and record the owner escalation",
    repo: "kushxwookiex420/Habitat",
    baseBranch: "staging/integration",
    allowedPaths: ["docs/**"],
    workerId: "nexus-engineering",
    idempotencyKey: "mission-045-escalation"
  });
  assert.equal(created.ok, true);
  await orders.fail({ id: created.workOrder.id, code: "verification_failed", detail: "acceptance" });
  const loop = createAdvanceLoop({
    missions: { async recover() { throw new Error("d1 unavailable"); } },
    workOrders: {
      scan: () => supervisor.scan(),
      recover: ({ workOrderId }) => supervisor.recover({ workOrderId })
    },
    now: () => NOW,
    log: quiet
  });
  const report = await loop.advance({ limit: 2 });
  assert.equal(report.ok, false);
  assert.equal(report.status, ADVANCE_STATUS.BLOCKED);
  assert.equal(report.blocked.includes("mission_recovery_failed"), true);
  assert.equal(report.escalations.length, 1);
  assert.equal(report.escalations[0].durable, true);
  const history = await orders.history(created.workOrder.id);
  assert.equal(history.filter((event) => event.type === "escalated").length, 1);
  const second = await supervisor.recover({ workOrderId: created.workOrder.id });
  assert.equal(second.replay, true);
  assert.equal((await orders.history(created.workOrder.id)).filter((event) => event.type === "escalated").length, 1);
  db.close();
});

test("an abort between advancement lanes is reported as blocked and prevents later lane work", async () => {
  const controller = new AbortController();
  const calls = { scan: 0, recover: 0, graph: 0 };
  const loop = createAdvanceLoop({
    missions: {
      async advance() {
        controller.abort();
        return { ok: true, recovered: 0, results: [] };
      }
    },
    workOrders: {
      async scan() { calls.scan += 1; return { ok: true, findings: [], decisions: [{ workOrderId: "wo-1", action: "reassign" }] }; },
      async recover() { calls.recover += 1; return { ok: true, action: "reassign" }; }
    },
    graph: { async advance() { calls.graph += 1; return { ok: true }; } },
    log: quiet
  });
  const report = await loop.advance({ signal: controller.signal, runId: "abort-between-lanes" });
  assert.equal(report.ok, false);
  assert.equal(report.status, ADVANCE_STATUS.BLOCKED);
  assert.equal(report.code, "advance_aborted");
  assert.deepEqual(calls, { scan: 0, recover: 0, graph: 0 });
  assert.equal(report.workOrders.code, "advance_aborted");
  assert.equal(report.graph.code, "advance_aborted");
});

test("an expired deadline is reported as deadline_exceeded before any lane starts", async () => {
  const calls = { missions: 0, scan: 0, graph: 0 };
  const loop = createAdvanceLoop({
    missions: { async advance() { calls.missions += 1; return { ok: true }; } },
    workOrders: { async scan() { calls.scan += 1; return { ok: true, findings: [], decisions: [] }; }, async recover() {} },
    graph: { async advance() { calls.graph += 1; return { ok: true }; } },
    log: quiet
  });
  const report = await loop.advance({ deadlineMs: Date.now() - 1 });
  assert.equal(report.ok, false);
  assert.equal(report.status, ADVANCE_STATUS.BLOCKED);
  assert.equal(report.code, "deadline_exceeded");
  assert.deepEqual(calls, { missions: 0, scan: 0, graph: 0 });
});

test("a non-durable mission interruption event is an explicit blocking condition", async () => {
  const controller = new AbortController();
  const calls = { scan: 0, graph: 0 };
  const loop = createAdvanceLoop({
    missions: {
      async advance() {
        controller.abort();
        return {
          ok: false,
          interrupted: true,
          code: "advance_aborted",
          interruptionEventDurable: false
        };
      }
    },
    workOrders: {
      async scan() { calls.scan += 1; return { ok: true, findings: [], decisions: [] }; },
      async recover() { return { ok: true }; }
    },
    graph: {
      async advance() { calls.graph += 1; return { ok: true }; }
    },
    log: quiet
  });
  const report = await loop.advance({ signal: controller.signal, runId: "missing-interruption-evidence" });
  assert.equal(report.ok, false);
  assert.equal(report.status, ADVANCE_STATUS.BLOCKED);
  assert.equal(report.blocked.includes("mission_interruption_event_not_durable"), true);
  assert.deepEqual(calls, { scan: 0, graph: 0 });
});


test("a mission CAS persistence failure blocks all downstream advancement lanes", async () => {
  const calls = { scan: 0, graph: 0 };
  const loop = createAdvanceLoop({
    missions: {
      async advance() {
        return {
          ok: false,
          blocked: true,
          code: "mission_state_persist_failed",
          statePersisted: false
        };
      }
    },
    workOrders: {
      async scan() { calls.scan += 1; return { ok: true, findings: [], decisions: [] }; },
      async recover() { return { ok: true }; }
    },
    graph: {
      async advance() { calls.graph += 1; return { ok: true }; }
    },
    log: quiet
  });
  const report = await loop.advance({ runId: "mission-cas-conflict" });
  assert.equal(report.ok, false);
  assert.equal(report.status, ADVANCE_STATUS.BLOCKED);
  assert.equal(report.blocked.includes("mission_state_not_durable"), true);
  assert.equal(report.workOrders.code, "mission_state_persist_failed");
  assert.equal(report.graph.code, "mission_state_persist_failed");
  assert.deepEqual(calls, { scan: 0, graph: 0 });
});
