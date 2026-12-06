import test from "node:test";
import assert from "node:assert/strict";
import { ACCEPTANCE_KEY_PREFIX, ACCEPTANCE_SCENARIOS, createAcceptanceMode, isSandboxTask } from "../ax-acceptance-mode.mjs";

const NOW = "2026-12-06T20:00:00.000Z";
const now = () => NOW;

function stack({ rows = [], state = "running" } = {}) {
  const calls = [];
  let counter = 0;
  const store = rows.map(row => ({ ...row }));

  const controls = {
    calls,
    state,
    async snapshot() { return { ok: true, state: controls.state }; },
    async pause() { calls.push("pause"); controls.state = "paused"; return { ok: true }; },
    async resume() { calls.push("resume"); controls.state = "running"; return { ok: true }; },
    async emergencyStop() { calls.push("stop"); controls.state = "stopped"; return { ok: true }; },
    async reset() { calls.push("reset"); controls.state = "running"; return { ok: true }; },
    async gateTask({ task }) {
      if (task?.riskClass !== "consequential_external") return { ok: true, code: null };
      const granted = (task?.approvals || []).some(item => item.state === "approved");
      return granted ? { ok: true, code: null } : { ok: false, code: "approval_required" };
    },
    async audit({ event }) { calls.push(["audit", event]); return { ok: true }; }
  };

  const engine = {
    calls,
    async submit(options) {
      calls.push(["submit", options]);
      counter += 1;
      const task = {
        id: "cmd_" + counter,
        objective: options.objective,
        requestedBy: options.requestedBy,
        role: options.role || "ax",
        status: "queued",
        adapter: options.adapter || null,
        idempotencyKey: options.idempotencyKey || null,
        attempts: 0,
        approvals: []
      };
      store.push(task);
      return { ok: true, task: { ...task } };
    },
    async list({ limit = 50 } = {}) {
      return { ok: true, count: Math.min(limit, store.length), tasks: store.slice(0, limit).map(row => ({ ...row })) };
    },
    async get(id) {
      const row = store.find(item => item.id === String(id));
      return row ? { ok: true, task: { ...row } } : { ok: false, code: "not_found" };
    },
    async cancel({ taskId }) {
      calls.push(["cancel", taskId]);
      const row = store.find(item => item.id === String(taskId));
      if (!row) return { ok: false, code: "not_found" };
      if (["done", "failed", "cancelled"].includes(row.status)) return { ok: false, code: "invalid_transition" };
      if (row.fence) return { ok: false, code: "claim_required" };
      row.status = "cancelled";
      return { ok: true, task: { ...row } };
    },
    async requestApproval({ taskId, reason }) {
      calls.push(["requestApproval", taskId, reason]);
      const row = store.find(item => item.id === String(taskId));
      if (!row) return { ok: false, code: "not_found" };
      row.approvals = [...(row.approvals || []), { state: "requested", reason, requestedAt: NOW }];
      row.status = "needs_approval";
      return { ok: true, task: { ...row } };
    }
  };

  const taskRepository = {
    calls,
    async create(task) { calls.push(["create", task.id]); store.push({ ...task }); return { ...task }; }
  };

  return { controls, engine, taskRepository, store, calls };
}

function mode(overrides = {}) {
  const built = stack(overrides);
  const acceptance = createAcceptanceMode({
    controls: built.controls,
    engine: built.engine,
    taskRepository: built.taskRepository,
    checkpoints: overrides.checkpoints || null,
    now,
    idFactory: () => "fixed-1"
  });
  return { ...built, acceptance };
}

test("the scenario catalogue is fixed and safe to display", () => {
  const { acceptance } = mode();
  const scenarios = acceptance.scenarios();
  assert.deepEqual(scenarios.map(item => item.id), ACCEPTANCE_SCENARIOS.map(item => item.id));
  assert.equal(scenarios.length, 5);
  assert.ok(scenarios.every(item => item.title && item.description && item.risk));
});

test("read_only_task submits through the engine and proves one durable row", async () => {
  const { acceptance, engine, store } = mode();
  const result = await acceptance.run({ scenario: "read_only_task", actor: "owner" });
  assert.equal(result.ok, true);
  assert.equal(result.passed, true);
  assert.equal(engine.calls[0][1].adapter, "runtime.health");
  assert.ok(engine.calls[0][1].idempotencyKey.startsWith(ACCEPTANCE_KEY_PREFIX));
  assert.equal(store.length, 1);
  assert.equal(isSandboxTask(store[0]), true);
  assert.ok(result.checks.every(item => item.ok));
});

test("read_only_task reports a duplicate row instead of claiming exactly-once", async () => {
  const { acceptance, store } = mode();
  const first = await acceptance.run({ scenario: "read_only_task" });
  assert.equal(first.passed, true);
  // A broken engine that writes twice must be reported, not hidden by the scenario.
  store.push({ ...store[0], id: "cmd_duplicate" });
  const second = await acceptance.run({ scenario: "read_only_task" });
  assert.equal(second.ok, true);
  assert.equal(second.passed, false);
  assert.equal(second.checks.find(item => item.id === "exactly_once").ok, false);
});

test("approval_required parks a sandbox task and proves the gate refuses it", async () => {
  const { acceptance, store } = mode();
  const result = await acceptance.run({ scenario: "approval_required" });
  assert.equal(result.ok, true);
  assert.equal(result.passed, true, JSON.stringify(result.checks));
  assert.equal(store[0].status, "needs_approval");
  assert.equal(store[0].riskClass, "consequential_external");
  assert.equal(result.observed.gate, "approval_required");
});

test("approval_required fails loudly if the gate would allow the task", async () => {
  const built = stack();
  built.controls.gateTask = async () => ({ ok: true, code: null });
  const acceptance = createAcceptanceMode({ ...built, now, idFactory: () => "fixed-1" });
  const result = await acceptance.run({ scenario: "approval_required" });
  assert.equal(result.ok, true);
  assert.equal(result.passed, false);
  assert.equal(result.checks.find(item => item.id === "gate_refuses").ok, false);
});

test("pause_resume reads the durable state after each action", async () => {
  const { acceptance, calls } = mode();
  const result = await acceptance.run({ scenario: "pause_resume" });
  assert.equal(result.passed, true);
  assert.deepEqual(calls.filter(call => call === "pause" || call === "resume"), ["pause", "resume"]);
  assert.deepEqual(result.observed, { before: "running", afterPause: "paused", afterResume: "running" });
});

test("pause_resume refuses when the control plane is not running", async () => {
  const { acceptance, calls } = mode({ state: "stopped" });
  const result = await acceptance.run({ scenario: "pause_resume" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "invalid_state");
  assert.equal(calls.includes("pause"), false);
});

test("inspect_task is honest when nothing has run yet", async () => {
  const { acceptance } = mode();
  const result = await acceptance.run({ scenario: "inspect_task" });
  assert.equal(result.ok, true);
  assert.equal(result.passed, false);
  assert.equal(result.checks[0].id, "sandbox_task");
});

test("inspect_task reads a checkpoint when one exists and tolerates one that does not", async () => {
  const task = { id: "cmd_1", status: "done", requestedBy: "acceptance", idempotencyKey: "acceptance:x" };
  const withCheckpoint = mode({ rows: [task], checkpoints: { async load() { return { step: "verified" }; } } });
  const found = await withCheckpoint.acceptance.run({ scenario: "inspect_task" });
  assert.equal(found.passed, true);
  assert.equal(found.observed.checkpointStep, "verified");

  const withoutCheckpoint = mode({ rows: [task] });
  const missing = await withoutCheckpoint.acceptance.run({ scenario: "inspect_task" });
  assert.equal(missing.passed, false);
  assert.equal(missing.checks.find(item => item.id === "checkpoint").ok, false);
});

test("emergency_stop_reset refuses while real work is running", async () => {
  const { acceptance, calls } = mode({
    rows: [{ id: "cmd_real", status: "working", requestedBy: "ax", adapter: "repo.inspect" }]
  });
  const result = await acceptance.run({ scenario: "emergency_stop_reset" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "live_work_present");
  assert.equal(calls.includes("stop"), false, "nothing was stopped");
});

test("emergency_stop_reset ignores sandbox work and verifies both transitions", async () => {
  const { acceptance, calls } = mode({
    rows: [{ id: "cmd_sandbox", status: "working", requestedBy: "acceptance", idempotencyKey: "acceptance:x" }]
  });
  const result = await acceptance.run({ scenario: "emergency_stop_reset" });
  assert.equal(result.passed, true);
  assert.deepEqual(calls.filter(call => call === "stop" || call === "reset"), ["stop", "reset"]);
  assert.deepEqual(result.observed, { afterStop: "stopped", afterReset: "running" });
});

test("reset cancels only non-terminal, unfenced sandbox tasks", async () => {
  const { acceptance, store } = mode({
    rows: [
      { id: "cmd_sandbox_queued", status: "queued", requestedBy: "acceptance", idempotencyKey: "acceptance:1" },
      { id: "cmd_sandbox_working", status: "working", requestedBy: "acceptance", idempotencyKey: "acceptance:2", fence: "f" },
      { id: "cmd_sandbox_done", status: "done", requestedBy: "acceptance", idempotencyKey: "acceptance:3" },
      { id: "cmd_real", status: "queued", requestedBy: "ax", adapter: "runtime.health" }
    ]
  });
  const result = await acceptance.reset({ actor: "owner" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.removed, { cancelled: 1, keptWorking: 1, keptTerminal: 1 });
  assert.equal(result.audit, "untouched");
  assert.equal(store.find(row => row.id === "cmd_sandbox_queued").status, "cancelled");
  assert.equal(store.find(row => row.id === "cmd_sandbox_working").status, "working");
  assert.equal(store.find(row => row.id === "cmd_real").status, "queued", "real work is never touched");
});

test("an unknown scenario is refused and nothing is submitted", async () => {
  const { acceptance, calls } = mode();
  const result = await acceptance.run({ scenario: "delete_everything" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "invalid_scenario");
  assert.equal(calls.length, 0);
});

test("runs are recorded and bounded", async () => {
  const { acceptance } = mode();
  for (let index = 0; index < 12; index += 1) await acceptance.run({ scenario: "pause_resume" });
  const runs = acceptance.lastRuns({ limit: 5 });
  assert.equal(runs.length, 5);
  assert.equal(acceptance.lastRuns({ limit: 100 }).length, 12);
  assert.equal(runs[0].scenario, "pause_resume");
});

test("acceptance mode performs no network I/O", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("network is not allowed"); };
  try {
    const { acceptance } = mode();
    const result = await acceptance.run({ scenario: "read_only_task" });
    assert.equal(result.passed, true);
  } finally {
    globalThis.fetch = original;
  }
});
