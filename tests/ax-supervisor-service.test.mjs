import test from "node:test";
import assert from "node:assert/strict";

import {
  AUTONOMY_LEVELS,
  autonomyName,
  createSupervisorService,
  defaultAdapterPolicy,
  signalsFromSystemStatus,
  validateAutonomyLevel
} from "../ax-supervisor-service.mjs";
import { createMemorySupervisorRepository } from "../ax-supervisor-repository.mjs";
import { eventFingerprint, buildEvent } from "../ax-operational-events.mjs";

const NOW = Date.parse("2026-12-06T12:00:00.000Z");
const at = ms => new Date(ms).toISOString();

function healthySignals(overrides = {}) {
  return {
    api: { checked: true, reachable: true, latencyMs: 40 },
    database: { configured: true, ready: true },
    schema: { checked: true, missing: [] },
    gateway: { enabled: true, repository: true },
    nexus: { runtimeEnabled: true, workerMounted: true, liveWorkers: 1, lastHeartbeatAt: at(NOW - 1000) },
    queue: { total: 0, queued: 0, stalled: 0 },
    heartbeat: { configured: true, ageMs: 1000 },
    leases: { checked: true, expired: 0 },
    missions: { enabled: true, active: 0, failed: 0 },
    scheduler: { enabled: true, fresh: true, lastRunAt: at(NOW - 1000) },
    android: { paired: 1, recentlySeen: true },
    integration: { mcpEventsEnabled: true, channels: [] },
    approvals: { pending: 0 },
    controls: { state: "running" },
    ...overrides
  };
}

function harness({ signals = healthySignals(), tasks = [], autonomy = 0, allowedActions = [], applyRecovery = null, controls = null, notify = null, repository = null, collectOperational = null } = {}) {
  const store = repository || createMemorySupervisorRepository();
  const clock = { ms: NOW };
  const service = createSupervisorService({
    repository: store,
    collectSignals: async () => (typeof signals === "function" ? signals() : signals),
    collectOperational,
    listTasks: async () => ({ ok: true, tasks: typeof tasks === "function" ? tasks() : tasks }),
    controls: controls || { snapshot: async () => ({ state: "running" }) },
    applyRecovery,
    allowedActions,
    notify,
    now: () => new Date(clock.ms)
  });
  return { store, service, clock };
}

test("an operational readiness verdict is surfaced in the supervisor cycle report", async () => {
  const operational = { ok: false, state: "degraded", reason: "domain_unavailable", controlState: "running", observedAt: at(NOW) };
  const { service } = harness({ collectOperational: async () => operational });
  const report = await service.cycle({ trigger: "test" });
  assert.deepEqual(report.operational, operational);
});

test("a fully healthy signal set reports HEALTHY, never UNKNOWN", async () => {
  const { service } = harness();
  const report = await service.cycle({ trigger: "test" });
  assert.equal(report.ok, true);
  assert.equal(report.overall, "HEALTHY");
  assert.equal(report.health.subsystems.length, 13);
  for (const subsystem of report.health.subsystems) assert.notEqual(subsystem.state, "UNKNOWN", subsystem.id);
});

test("an unchecked subsystem is UNKNOWN and drags the overall state down", async () => {
  const { service } = harness({ signals: healthySignals({ api: { checked: false } }) });
  const report = await service.cycle({ trigger: "test" });
  const api = report.health.subsystems.find(entry => entry.id === "api");
  assert.equal(api.state, "UNKNOWN");
  assert.equal(report.overall, "UNKNOWN");
});

test("a stalled task produces task.stalled and is counted", async () => {
  const tasks = [{ id: "task_stalled", status: "working", updatedAt: at(NOW - 40 * 60 * 1000), attempts: 1 }];
  const { service, store } = harness({ tasks: () => tasks });
  const report = await service.cycle({ trigger: "test" });
  assert.equal(report.counters.tasksStalled, 1);
  const events = await store.listEvents({ taskId: "task_stalled" });
  assert.ok(events.some(event => event.kind === "task.stalled"));
});

test("an expired lease without a checkpoint requires recovery and never guesses", async () => {
  const tasks = [{ id: "task_nockpt", status: "working", updatedAt: at(NOW - 30 * 60 * 1000), leaseExpiresAt: at(NOW - 60 * 1000), attempts: 1, adapter: "repo.inspect" }];
  const alerts = [];
  const { service, store } = harness({ tasks: () => tasks, notify: async alert => { alerts.push(alert); return { ok: true }; } });
  const report = await service.cycle({ trigger: "test" });
  assert.equal(report.counters.tasksRecoveryRequired, 1);
  const decisions = await store.listDecisions({ taskId: "task_nockpt" });
  assert.equal(decisions[0].decision, "recovery_required");
  assert.equal(decisions[0].safe, false);
  assert.equal(decisions[0].applied, false);
  assert.ok(alerts.some(alert => alert.requiresOwner === true));
});

test("level 0 records the intended action and applies nothing", async () => {
  let applied = 0;
  const tasks = [{
    id: "task_resume", status: "working", updatedAt: at(NOW - 30 * 60 * 1000), leaseExpiresAt: at(NOW - 60 * 1000), attempts: 1,
    adapter: "workload.repo_health", idempotencyKey: "k1",
    checkpoints: [{ id: "ckp_1", phase: "after_verified_step", verified: true }]
  }];
  const { service, store } = harness({ tasks: () => tasks, autonomy: 0, allowedActions: ["requeue_expired_lease"], applyRecovery: async () => { applied += 1; return { ok: true }; } });
  const report = await service.cycle({ trigger: "test" });
  assert.equal(report.autonomyLevel, 0);
  assert.equal(applied, 0);
  const decisions = await store.listDecisions({ taskId: "task_resume" });
  assert.equal(decisions[0].decision, "no_action");
  assert.match(decisions[0].reason, /observe_only/);
  assert.equal(decisions[0].applied, false);
});

test("level 1 with an allowlisted action recovers exactly once", async () => {
  let applied = 0;
  const rows = [{
    id: "task_recover", status: "working", updatedAt: at(NOW - 30 * 60 * 1000), leaseExpiresAt: at(NOW - 60 * 1000), attempts: 1,
    adapter: "workload.repo_health", idempotencyKey: "k2",
    checkpoints: [{ id: "ckp_2", phase: "after_verified_step", verified: true, externalEffectCompleted: false }]
  }];
  const store = createMemorySupervisorRepository();
  await store.setAutonomyLevel({ level: 1, by: "owner" });
  const { service } = harness({
    repository: store,
    tasks: () => rows,
    allowedActions: ["requeue_expired_lease"],
    applyRecovery: async ({ task }) => { applied += 1; task.status = "queued"; return { ok: true }; }
  });
  const first = await service.cycle({ trigger: "test" });
  assert.equal(first.counters.tasksRecovered, 1);
  assert.equal(applied, 1);
  const second = await service.cycle({ trigger: "test" });
  assert.equal(second.counters.tasksRecovered, 0);
  assert.equal(applied, 1, "a requeued task must not be recovered again");
});

test("level 1 without the action allowlisted refuses and says why", async () => {
  let applied = 0;
  const store = createMemorySupervisorRepository();
  await store.setAutonomyLevel({ level: 1, by: "owner" });
  const tasks = [{
    id: "task_refused", status: "working", updatedAt: at(NOW - 30 * 60 * 1000), leaseExpiresAt: at(NOW - 60 * 1000), attempts: 1,
    adapter: "workload.repo_health", checkpoints: [{ id: "ckp_3", phase: "after_verified_step", verified: true }]
  }];
  const { service } = harness({ repository: store, tasks: () => tasks, allowedActions: [], applyRecovery: async () => { applied += 1; return { ok: true }; } });
  await service.cycle({ trigger: "test" });
  assert.equal(applied, 0);
  const events = await store.listEvents({ taskId: "task_refused" });
  assert.ok(events.some(event => event.kind === "recovery.refused"));
});

test("a side-effecting adapter is never resumed automatically", async () => {
  const tasks = [{
    id: "task_side", status: "working", updatedAt: at(NOW - 30 * 60 * 1000), leaseExpiresAt: at(NOW - 60 * 1000), attempts: 1,
    adapter: "shopify.publish", checkpoints: [{ id: "ckp_4", phase: "after_execution", verified: true }]
  }];
  const store = createMemorySupervisorRepository();
  await store.setAutonomyLevel({ level: 1, by: "owner" });
  const { service } = harness({ repository: store, tasks: () => tasks, allowedActions: ["requeue_expired_lease"], applyRecovery: async () => ({ ok: true }) });
  await service.cycle({ trigger: "test" });
  const decisions = await store.listDecisions({ taskId: "task_side" });
  assert.equal(decisions[0].decision, "recovery_required");
  assert.match(decisions[0].reason, /side_effect/);
  assert.equal(decisions[0].applied, false);
});

test("retry ceiling escalates instead of retrying forever", async () => {
  const tasks = [{ id: "task_failed", status: "failed", updatedAt: at(NOW - 1000), attempts: 3, maxAttempts: 3, error: "validation: invalid input" }];
  const { service, store } = harness({ tasks: () => tasks });
  await service.cycle({ trigger: "test" });
  const events = await store.listEvents({ taskId: "task_failed" });
  assert.ok(events.some(event => event.kind === "retry.ceiling"));
  assert.ok(!events.some(event => event.kind === "retry.scheduled"));
});

test("a failed verification is an owner-relevant event", async () => {
  const tasks = [{ id: "task_verify", status: "failed", updatedAt: at(NOW - 1000), attempts: 1, result: { verified: false } }];
  const { service, store } = harness({ tasks: () => tasks });
  await service.cycle({ trigger: "test" });
  const events = await store.listEvents({ taskId: "task_verify" });
  const failed = events.find(event => event.kind === "verification.failed");
  assert.ok(failed);
  assert.equal(failed.severity, "critical");
});

test("emergency stop prevents every recovery action", async () => {
  let applied = 0;
  const store = createMemorySupervisorRepository();
  await store.setAutonomyLevel({ level: 1, by: "owner" });
  const tasks = [{
    id: "task_stop", status: "working", updatedAt: at(NOW - 30 * 60 * 1000), leaseExpiresAt: at(NOW - 60 * 1000), attempts: 1,
    adapter: "workload.repo_health", checkpoints: [{ id: "ckp_5", phase: "after_verified_step", verified: true }]
  }];
  const { service } = harness({
    repository: store,
    tasks: () => tasks,
    allowedActions: ["requeue_expired_lease"],
    applyRecovery: async () => { applied += 1; return { ok: true }; },
    controls: { snapshot: async () => ({ state: "stopped" }) }
  });
  const report = await service.cycle({ trigger: "test" });
  assert.equal(applied, 0);
  assert.equal(report.emergencyStop, true);
  const decisions = await store.listDecisions({ taskId: "task_stop" });
  assert.match(decisions[0].reason, /emergency_stop/);
});

test("the same outage alerts once and is then suppressed", async () => {
  const alerts = [];
  const signals = healthySignals({ schema: { checked: true, missing: ["habitat_ax_tick_runs"] } });
  const { service, store } = harness({ signals, notify: async alert => { alerts.push(alert); return { ok: true }; } });
  await service.cycle({ trigger: "test" });
  assert.equal(alerts.length, 1);
  await service.cycle({ trigger: "test" });
  assert.equal(alerts.length, 1, "the second pass must suppress the duplicate");
  const suppressed = await store.listEvents({ kind: "notification.suppressed" });
  assert.equal(suppressed.length, 1);
});

test("an unfinished previous cycle is reaped as interrupted", async () => {
  const store = createMemorySupervisorRepository();
  await store.beginCycle({ cycleId: "cyc_dead", trigger: "test", autonomyLevel: 0, startedAt: at(NOW - 60 * 60 * 1000) });
  const { service } = harness({ repository: store });
  const report = await service.cycle({ trigger: "test" });
  assert.equal(report.ok, true);
  const events = await store.listEvents({ kind: "cycle.interrupted" });
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.includes("cyc_dead"), true);
  const cycles = await store.latestCycles({ limit: 5 });
  assert.equal(cycles.find(cycle => cycle.cycleId === "cyc_dead").outcome, "interrupted");
});

test("a duplicate idempotency key in flight is recorded", async () => {
  const tasks = [
    { id: "task_a", status: "queued", idempotencyKey: "same-key" },
    { id: "task_b", status: "queued", idempotencyKey: "same-key" }
  ];
  const { service, store } = harness({ tasks: () => tasks });
  await service.cycle({ trigger: "test" });
  const events = await store.listEvents({ kind: "task.duplicate" });
  assert.equal(events.length, 1);
  assert.ok(["task_a", "task_b"].includes(events[0].taskId));
});

test("event ids are idempotent: the same event twice is one row", async () => {
  const store = createMemorySupervisorRepository();
  const built = buildEvent({ kind: "worker.heartbeat", subsystem: "nexus_worker", at: at(NOW), eventId: "evt_fixed" });
  await store.appendEvent(built.event);
  const again = await store.appendEvent(built.event);
  assert.equal(again.created, false);
  assert.equal((await store.listEvents({})).length, 1);
});

test("autonomy can be lowered without the owner but raised only by the owner", async () => {
  const { service } = harness();
  const raised = await service.setAutonomyLevel({ level: 1, by: "ax" });
  assert.equal(raised.ok, false);
  assert.equal(raised.code, "owner_required_for_raise");
  const owner = await service.setAutonomyLevel({ level: 1, by: "owner" });
  assert.equal(owner.ok, true);
  const lowered = await service.setAutonomyLevel({ level: 0, by: "ax" });
  assert.equal(lowered.ok, true);
  const tooHigh = await service.setAutonomyLevel({ level: 5, by: "owner" });
  assert.equal(tooHigh.ok, false);
  assert.equal(validateAutonomyLevel(9).ok, false);
  assert.equal(autonomyName(3), "SUPERVISED_AUTONOMY");
  assert.equal(AUTONOMY_LEVELS.length, 5);
});

test("describe() answers the control-plane questions from durable rows", async () => {
  const { service, store } = harness();
  await service.cycle({ trigger: "test" });
  const described = await service.describe();
  assert.equal(described.ok, true);
  assert.equal(described.autonomy.level, 0);
  assert.equal(described.autonomy.name, "OBSERVE");
  assert.ok(described.lastCycle);
  assert.equal(described.lastCycle.fresh, true);
  assert.ok(Array.isArray(described.events));
  assert.ok(described.counters.events >= 1);
  assert.ok(described.events.some(event => event.kind === "cycle.finished"));
  const cycles = await store.latestCycles({ limit: 5 });
  assert.equal(cycles[0].outcome, "ok");
});

test("a decision read failure is not empty evidence and not a success", async () => {
  const base = createMemorySupervisorRepository();
  await base.setAutonomyLevel({ level: 1, by: "owner" });
  const broken = {
    ...base,
    listDecisions: async () => { throw new Error("no such table: habitat_ax_supervisor_decisions"); }
  };
  const { service } = harness({ repository: broken });
  const described = await service.describe();
  assert.equal(described.ok, false, "a failed decision read must not answer ok");
  assert.equal(described.code, "supervisor_history_unavailable");
  assert.deepEqual(described.unavailable, ["decisions"]);
  assert.equal(described.decisions, null, "unread decisions are null, never an empty list");
  assert.equal(described.recoveryRequired, null, "nothing may claim that no owner action was needed");
  assert.equal(described.recovered, null);
  assert.equal(described.autonomy.level, 1, "the readable autonomy state is still reported");
  assert.ok(Array.isArray(described.events), "the readable event list is still reported");
});

test("an unreadable store degrades to observe instead of inventing a state", async () => {
  const broken = {
    initialize: async () => ({ ok: true }),
    getState: async () => { throw new Error("no such table: habitat_ax_supervisor_state"); },
    beginCycle: async () => ({ ok: true }),
    finishCycle: async () => ({ ok: true }),
    latestCycles: async () => [],
    reapStaleCycles: async () => ({ ok: true, reaped: [] }),
    appendEvent: async () => ({ ok: true }),
    listEvents: async () => [],
    appendDecision: async () => ({ ok: true }),
    listDecisions: async () => []
  };
  const { service } = harness({ repository: broken });
  const state = await service.getState();
  assert.equal(state.ok, false);
  assert.equal(state.level ?? state.autonomyLevel, 0);
});

test("signalsFromSystemStatus maps the real status shape without inventing values", () => {
  const signals = signalsFromSystemStatus({
    ok: true,
    components: {
      storage: { state: "ready" },
      gateway: { enabled: true, repository: true },
      api: { routes: { nexusRuntime: false } },
      scheduler: { enabled: true, executorEnabled: false, lastRunAt: at(NOW - 1000), fresh: false, missedTicks: 2501 },
      tasks: { total: 1, queued: 0, completed: 1 },
      heartbeat: { enabled: true },
      missions: { enabled: false, counts: {} },
      device: { paired: 1, recentlySeen: false, lastSeenAt: at(NOW - 15 * 3600 * 1000) }
    }
  });
  assert.equal(signals.database.ready, true);
  assert.equal(signals.nexus.runtimeEnabled, false);
  assert.equal(signals.nexus.workerMounted, false);
  assert.equal(signals.scheduler.fresh, false);
  assert.equal(signals.scheduler.missedTicks, 2501);
  assert.equal(signals.queue.queued, 0);
  assert.equal(signals.android.recentlySeen, false);
  assert.deepEqual(signals.schema, { checked: false, missing: [] });
});

test("unknown adapters are treated as side-effecting by default", () => {
  assert.equal(defaultAdapterPolicy("shopify.publish").sideEffects, true);
  assert.equal(defaultAdapterPolicy("").sideEffects, true);
  assert.equal(defaultAdapterPolicy("workload.repo_health").sideEffects, false);
  assert.equal(defaultAdapterPolicy("repo.inspect").sideEffects, false);
});

test("fingerprints are stable across repeats and distinct across tasks", () => {
  const a = eventFingerprint({ kind: "task.stalled", subsystem: "task_queue", taskId: "t1", reason: "no_progress" });
  const b = eventFingerprint({ kind: "task.stalled", subsystem: "task_queue", taskId: "t1", reason: "no_progress" });
  const c = eventFingerprint({ kind: "task.stalled", subsystem: "task_queue", taskId: "t2", reason: "no_progress" });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(a.length, 24);
});
