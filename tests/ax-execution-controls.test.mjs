import test from "node:test";
import assert from "node:assert/strict";

import {
  CONTROL_STATES,
  DEFAULT_LIMITS,
  LIMIT_BOUNDS,
  createExecutionControls,
  defaultControlRow,
  validateLimits
} from "../ax-execution-controls.mjs";
import { createMemoryControlRepository } from "../ax-control-repository.mjs";

const AT = "2026-12-06T00:00:00.000Z";

function harness({ nowMs = () => Date.parse(AT) } = {}) {
  // Most behavior tests intentionally begin from an explicitly provisioned running row.
  const repository = createMemoryControlRepository({ state: { ...defaultControlRow(AT), state: "running" } });
  const controls = createExecutionControls({ repository, now: () => AT, nowMs });
  return { repository, controls };
}

test("new control rows default paused; snapshots never create missing state", async () => {
  assert.equal(defaultControlRow(AT).state, "paused");
  const base = createMemoryControlRepository();
  let writes = 0;
  const repository = {
    ...base,
    async saveSingleton(...args) {
      writes += 1;
      return base.saveSingleton(...args);
    }
  };
  const controls = createExecutionControls({ repository, now: () => AT });
  const snapshot = await controls.snapshot();
  assert.equal(snapshot.ok, false);
  assert.equal(snapshot.code, "control_uninitialized");
  assert.equal(snapshot.state, null);
  assert.equal(writes, 0, "snapshot is strictly read-only");
  assert.equal(await base.loadSingleton(), null);
});

test("only an explicit owner resume establishes the initial running state", async () => {
  const repository = createMemoryControlRepository();
  const controls = createExecutionControls({ repository, now: () => AT });
  const before = await controls.snapshot();
  assert.equal(before.code, "control_uninitialized");
  const resumed = await controls.resume({ by: "owner" });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.state, "running");
  assert.equal((await controls.snapshot()).state, "running");
});

test("unknown persisted control states refuse snapshots, admissions, claims and task execution", async () => {
  const repository = createMemoryControlRepository({ state: { ...defaultControlRow(AT), state: "maintenance" } });
  const controls = createExecutionControls({ repository, now: () => AT });
  assert.equal((await controls.snapshot()).code, "control_state_unknown");
  assert.equal((await controls.gateClaim({ queueSize: 0, runningCount: 0 })).code, "control_state_unknown");
  assert.equal((await controls.gateAdmission({ queueSize: 0 })).code, "control_state_unknown");
  assert.equal((await controls.gateTask({ task: { id: "cmd_unknown", adapter: "runtime.health" } })).code, "control_state_unknown");
});

test("provisioned running controls retain bounded limits and a disabled scheduler", async () => {
  const { controls } = harness();
  const snapshot = await controls.snapshot();
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.state, "running");
  assert.equal(snapshot.version, 1);
  assert.deepEqual(snapshot.limits, DEFAULT_LIMITS);
  assert.equal(snapshot.scheduler.enabled, false, "the scheduler is disabled by default");
  assert.deepEqual(CONTROL_STATES, ["running", "paused", "stopped"]);
  assert.deepEqual(Object.keys(LIMIT_BOUNDS).sort(), Object.keys(DEFAULT_LIMITS).sort());
});

test("pause on an idle queue blocks claims and resume restores them", async () => {
  const { controls } = harness();
  assert.equal((await controls.gateClaim({ queueSize: 0, runningCount: 0 })).ok, true);

  const paused = await controls.pause({ by: "owner", reason: "maintenance" });
  assert.equal(paused.ok, true);
  assert.equal(paused.state, "paused");
  assert.equal(paused.pausedBy, "owner");
  assert.equal(paused.pauseReason, "maintenance");

  const refused = await controls.gateClaim({ queueSize: 1, runningCount: 0 });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "paused");

  const resumed = await controls.resume({ by: "owner" });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.state, "running");
  assert.equal((await controls.gateClaim({ queueSize: 1, runningCount: 0 })).ok, true);
});

test("pause never touches a task already running", async () => {
  const { controls } = harness();
  const running = { id: "cmd_running", status: "working", adapter: "runtime.health" };
  assert.equal((await controls.gateTask({ task: running })).ok, true);

  await controls.pause({ by: "owner", reason: "hold new work" });

  // The claim gate refuses new work...
  assert.equal((await controls.gateClaim({ queueSize: 0, runningCount: 1 })).code, "paused");
  // ...while the in-flight task still executes and is not mutated by the control plane.
  const decision = await controls.gateTask({ task: running });
  assert.equal(decision.ok, true);
  assert.equal(running.status, "working");
});

test("resume is only valid from paused, and stopped needs an explicit reset", async () => {
  const { controls } = harness();
  assert.equal((await controls.resume({ by: "owner" })).code, "not_paused");

  await controls.emergencyStop({ by: "owner", reason: "test" });
  const resume = await controls.resume({ by: "owner" });
  assert.equal(resume.ok, false);
  assert.equal(resume.code, "stopped_requires_reset");
  assert.equal((await controls.gateClaim({ queueSize: 0, runningCount: 0 })).code, "stopped");

  const reset = await controls.reset({ by: "owner", reason: "cleared" });
  assert.equal(reset.ok, true);
  assert.equal(reset.state, "running");
  assert.equal((await controls.gateClaim({ queueSize: 0, runningCount: 0 })).ok, true);
  assert.equal((await controls.reset({ by: "owner" })).code, "not_stopped");
});

test("emergency stop blocks claims and in-flight execution; work stays recoverable after reset", async () => {
  const { controls } = harness();
  const running = { id: "cmd_interrupted", status: "working", adapter: "runtime.health" };

  const stopped = await controls.emergencyStop({ by: "owner", reason: "operator" });
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.stopReason, "operator");
  assert.equal((await controls.gateClaim({ queueSize: 0, runningCount: 0 })).code, "stopped");
  assert.equal((await controls.gateTask({ task: running })).code, "stopped");
  assert.equal(running.status, "working", "the row is untouched and keeps its lease");

  await controls.reset({ by: "owner", reason: "recover" });
  assert.equal((await controls.gateTask({ task: running })).ok, true, "recovery may resume the interrupted work");
});

test("a cancellation request is meaningful only while the task is not terminal", async () => {
  const { controls } = harness();
  const live = await controls.requestCancel({ task: { id: "cmd_live", status: "working" }, by: "owner", reason: "stop" });
  assert.equal(live.ok, true);
  const events = await controls.events({ limit: 10 });
  assert.ok(events.events.some(event => event.event === "task.cancel_requested"));

  const terminal = await controls.requestCancel({ task: { id: "cmd_done", status: "done" }, by: "owner" });
  assert.equal(terminal.ok, false);
  assert.equal(terminal.code, "already_terminal");
});

test("bounded execution time and retry backoff come from the limits", () => {
  let clock = Date.parse(AT);
  const controls = createExecutionControls({ repository: createMemoryControlRepository(), now: () => AT, nowMs: () => clock });

  assert.equal(controls.withinTaskDuration(AT, { limitMs: 1000 }).ok, true);
  clock += 1001;
  const late = controls.withinTaskDuration(AT, { limitMs: 1000 });
  assert.equal(late.ok, false);
  assert.equal(late.code, "duration_exceeded");
  assert.equal(late.elapsedMs, 1001);
  assert.equal(controls.withinTaskDuration("not-a-date").code, "invalid_start");

  assert.deepEqual(controls.retryDecision({ attempts: 0 }), { allowed: true, code: null, attempts: 0, maxAttempts: 3, nextDelayMs: 30000 });
  assert.equal(controls.retryDecision({ attempts: 2 }).allowed, true);
  assert.equal(controls.retryDecision({ attempts: 3 }).code, "retry_exhausted");
});

test("stale worker detection uses the configured window", () => {
  let clock = Date.parse(AT);
  const controls = createExecutionControls({ repository: createMemoryControlRepository(), now: () => AT, nowMs: () => clock });
  assert.equal(controls.staleWorkerDecision({ heartbeatAt: AT }).stale, false);
  clock += 121000;
  const stale = controls.staleWorkerDecision({ heartbeatAt: AT });
  assert.equal(stale.stale, true);
  assert.equal(stale.code, "worker_stale");
  assert.equal(controls.staleWorkerDecision({ heartbeatAt: null }).stale, true);
});

test("audit is append-only and idempotent on a dedupe key", async () => {
  const { controls } = harness();
  const first = await controls.audit({ event: "owner.decision", actor: "owner", subject: "task:1", outcome: "approved", dedupeKey: "decision-1" });
  const second = await controls.audit({ event: "owner.decision", actor: "owner", subject: "task:1", outcome: "approved", dedupeKey: "decision-1" });
  assert.equal(first.ok, true);
  assert.equal(first.inserted, true);
  assert.equal(second.duplicate, true);

  const events = await controls.events({ limit: 10 });
  assert.equal(events.events.length, 1);
  assert.deepEqual(await controls.audit({ event: "" }), { ok: false, code: "event_required" });
});

test("concurrent claims are bounded by maxConcurrentTasks", async () => {
  const { controls } = harness();
  await controls.setLimits({ maxConcurrentTasks: 1 }, { by: "owner" });
  assert.equal((await controls.gateClaim({ queueSize: 0, runningCount: 0 })).ok, true);
  const second = await controls.gateClaim({ queueSize: 0, runningCount: 1 });
  assert.equal(second.ok, false);
  assert.equal(second.code, "concurrency_limit");
  assert.equal(second.limit, 1);
});

test("a saturated queue refuses admission but never the claim that drains it", async () => {
  const { controls } = harness();
  await controls.setLimits({ maxQueueSize: 2 }, { by: "owner" });
  assert.equal((await controls.gateAdmission({ queueSize: 1 })).ok, true);
  const saturated = await controls.gateAdmission({ queueSize: 2 });
  assert.equal(saturated.ok, false);
  assert.equal(saturated.code, "queue_saturated");
  // At the cap the claim must still be allowed, or the queue could never drain.
  assert.equal((await controls.gateClaim({ queueSize: 2, runningCount: 0 })).ok, true);
  // An unreadable queue depth fails closed instead of admitting unbounded work.
  assert.equal((await controls.gateAdmission({ queueSize: null })).code, "queue_state_unavailable");
});

test("consequential work is refused until an approval is granted, and refused when it is not", async () => {
  const { controls } = harness();
  const task = { id: "cmd_publish", adapter: "publish.site", approvals: [] };

  assert.equal((await controls.gateTask({ task })).code, "approval_required");
  assert.equal((await controls.gateTask({ task, approvals: [{ taskId: "cmd_publish", state: "requested" }] })).code, "approval_required");
  assert.equal((await controls.gateTask({ task, approvals: [{ taskId: "cmd_publish", state: "denied" }] })).code, "approval_rejected");
  assert.equal((await controls.gateTask({ task, approvals: [{ taskId: "cmd_publish", state: "expired" }] })).code, "approval_expired");

  const granted = await controls.gateTask({ task, approvals: [{ taskId: "cmd_publish", state: "approved" }] });
  assert.equal(granted.ok, true);
  assert.equal(granted.riskClass, "consequential_external");
  assert.equal(granted.requiresApproval, true);
});

test("limits are validated against bounds and unknown keys are refused", async () => {
  assert.equal(validateLimits({ maxAttempts: 0 }).ok, false);
  assert.equal(validateLimits({ unknownLimit: 1 }).ok, false);
  assert.equal(validateLimits({}).ok, false);

  const { controls } = harness();
  const refused = await controls.setLimits({ maxConcurrentTasks: 11 }, { by: "owner" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "invalid_limits");
  assert.match(refused.problems[0], /integer from 1 to 10/);

  const applied = await controls.setLimits({ maxConcurrentTasks: 2, maxAttempts: 5 }, { by: "owner" });
  assert.equal(applied.ok, true);
  assert.equal(applied.limits.maxConcurrentTasks, 2);
  assert.equal(applied.limits.maxAttempts, 5);
  assert.equal(applied.limits.maxQueueSize, DEFAULT_LIMITS.maxQueueSize);
});

test("a failed safety invariant stops execution automatically and is audited", async () => {
  const { controls } = harness();
  const healthy = await controls.evaluateInvariants({
    databaseIdentityOk: true,
    schemaOk: true,
    checkpointOk: true,
    workerOwnershipOk: true
  });
  assert.equal(healthy.ok, true);

  const failed = await controls.evaluateInvariants({
    databaseIdentityOk: true,
    schemaOk: true,
    checkpointOk: true,
    workerOwnershipOk: false
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "invariant_failed");
  assert.deepEqual(failed.failures, ["workerOwnershipOk"]);
  assert.equal(failed.state, "stopped");

  const snapshot = await controls.snapshot();
  assert.equal(snapshot.state, "stopped");
  assert.match(snapshot.stopReason, /invariant_failed:workerOwnershipOk/);
  assert.equal((await controls.gateClaim({ queueSize: 0, runningCount: 0 })).code, "stopped");

  const events = await controls.events({ limit: 20 });
  assert.ok(events.events.some(event => event.event === "execution.stopped" && /invariant_failed/.test(event.detail)));
});

test("a production database identity mismatch is a stop, not a warning", async () => {
  const { controls } = harness();
  const decision = await controls.evaluateInvariants({ databaseIdentityOk: false });
  assert.equal(decision.ok, false);
  assert.deepEqual(decision.failures, ["databaseIdentityOk"]);
  assert.equal((await controls.snapshot()).state, "stopped");
});

test("an unreadable control row is a hard failure, never an implicit running state", async () => {
  const broken = {
    async loadSingleton() { throw new Error("D1 unreachable"); },
    async saveSingleton() { throw new Error("D1 unreachable"); },
    async appendEvent() { return { ok: true, inserted: true }; },
    async listEvents() { return []; },
    async countEvents() { return 0; }
  };
  const controls = createExecutionControls({ repository: broken, now: () => AT });

  const snapshot = await controls.snapshot();
  assert.equal(snapshot.ok, false);
  assert.equal(snapshot.code, "control_unavailable");

  const gate = await controls.gateClaim({ queueSize: 0, runningCount: 0 });
  assert.equal(gate.ok, false);
  assert.equal(gate.code, "control_unavailable");

  const task = await controls.gateTask({ task: { id: "cmd_1", adapter: "runtime.health" } });
  assert.equal(task.ok, false);
  assert.equal(task.code, "control_unavailable");

  const stop = await controls.emergencyStop({ by: "owner" });
  assert.equal(stop.ok, false);
  assert.equal(stop.code, "control_unavailable");
});

test("initialize creates the additive schema and is safe to repeat", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { createQueryControlRepository } = await import("../ax-control-repository.mjs");
  const db = new DatabaseSync(":memory:");
  const controls = createExecutionControls({
    repository: createQueryControlRepository({ query: async (sql, params = []) => db.prepare(sql).all(...params) }),
    now: () => AT
  });

  const first = await controls.initialize();
  assert.equal(first.ok, true);
  const second = await controls.initialize();
  assert.equal(second.ok, true);

  // Before initialization the same repository reports an unavailable control row.
  const freshDb = new DatabaseSync(":memory:");
  const fresh = createExecutionControls({
    repository: createQueryControlRepository({ query: async (sql, params = []) => freshDb.prepare(sql).all(...params) }),
    now: () => AT
  });
  const before = await fresh.gateClaim({ queueSize: 0, runningCount: 0 });
  assert.equal(before.ok, false);
  assert.equal(before.code, "control_unavailable");
  assert.equal((await fresh.initialize()).ok, true);
  const uninitialized = await fresh.gateClaim({ queueSize: 0, runningCount: 0 });
  assert.equal(uninitialized.ok, false);
  assert.equal(uninitialized.code, "control_uninitialized", "schema initialization does not create permission");
  assert.equal((await fresh.resume({ by: "owner" })).state, "running");
  assert.equal((await fresh.gateClaim({ queueSize: 0, runningCount: 0 })).ok, true);
});

test("scheduler configuration rides the same control row", async () => {
  const { controls } = harness();
  const updated = await controls.setScheduler({ enabled: true, intervalMs: 600000 }, { by: "owner" });
  assert.equal(updated.ok, true);
  assert.equal(updated.scheduler.enabled, true);
  assert.equal(updated.scheduler.intervalMs, 600000);
  assert.equal((await controls.snapshot()).scheduler.enabled, true);
});


test("all execution gates are read-only and refuse an uninitialized control row", async () => {
  const base = createMemoryControlRepository();
  let writes = 0;
  const repository = {
    ...base,
    async saveSingleton(...args) {
      writes += 1;
      return base.saveSingleton(...args);
    }
  };
  const controls = createExecutionControls({ repository, now: () => AT });
  assert.equal((await controls.gateClaim({ queueSize: 0, runningCount: 0 })).code, "control_uninitialized");
  assert.equal((await controls.gateAdmission({ queueSize: 0 })).code, "control_uninitialized");
  assert.equal((await controls.gateTask({ task: { id: "cmd_uninitialized", adapter: "runtime.health" } })).code, "control_uninitialized");
  assert.equal(writes, 0, "authorization checks must not create control state");
  assert.equal(await base.loadSingleton(), null);
});
