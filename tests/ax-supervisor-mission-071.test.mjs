import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createWorkforceV1Repository } from "../d1-workforce-v1-repository.mjs";
import { createWorkforceV1 } from "../ax-workforce-v1.mjs";
import { createQuerySupervisorRepository } from "../ax-supervisor-repository.mjs";
import { createSupervisorService } from "../ax-supervisor-service.mjs";
import { createDurableLeaseRecovery, createOperationalSignalReader } from "../ax-supervisor-operational-reader.mjs";
import { createBoundedScheduler } from "../ax-bounded-scheduler.mjs";
import { createMemoryTickRuns } from "../ax-tick-run-repository.mjs";
import { supervisorAutomationEnabled } from "../device-command-bridge.mjs";

/*
 * Mission 071 adversarial tests. These use the real mission, workforce and supervisor repositories
 * over `node:sqlite`; only external providers and notification delivery are faked. Every recovery
 * assertion is checked against the durable row afterwards, not against the in-memory report.
 */

const NOW = Date.parse("2026-12-08T12:00:00.000Z");
const iso = ms => new Date(ms).toISOString();
const quiet = { log() {}, warn() {}, error() {} };

function sqliteQuery(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

function baseSignals(at = NOW) {
  return {
    api: { checked: true, reachable: true, latencyMs: 20 },
    database: { configured: true, ready: true },
    schema: { checked: true, missing: [] },
    gateway: { enabled: true, repository: true },
    nexus: { runtimeEnabled: true, workerMounted: true, liveWorkers: 1, lastHeartbeatAt: iso(at - 1000) },
    queue: { total: 0, queued: 0, stalled: 0 },
    heartbeat: { configured: true, ageMs: 1000, lastBeatAt: iso(at - 1000) },
    integration: { mcpEventsEnabled: true, channels: [] },
    controls: { state: "running" }
  };
}

function missionRecord({ id, status = "running", updatedAt = iso(NOW), tasks = [], approvals = [] }) {
  return { id, project: "habitat", status, updatedAt, version: 1, tasks, approvals, acceptanceCriteria: [] };
}

async function runtime({
  missions = [],
  workers = [],
  leases = [],
  executions = [],
  approvals = [],
  schedulerPolicy = null,
  tickRuns = [],
  paired = [],
  controls = { state: "running" },
  signals = baseSignals(),
  tasks = [],
  readerQuery = null
} = {}) {
  const db = new DatabaseSync(":memory:");
  const query = sqliteQuery(db);
  const missionStore = createMissionRepository({ query, now: () => iso(NOW) });
  const workforce = createWorkforceV1Repository({ query, now: () => iso(NOW) });
  const store = createQuerySupervisorRepository({ query, now: () => iso(NOW) });
  await missionStore.initialize();
  await workforce.initialize();
  await store.initialize();

  db.exec("CREATE TABLE habitat_ax_access_requests (id TEXT PRIMARY KEY, kind TEXT, status TEXT, updated_at TEXT)");
  db.exec("CREATE TABLE habitat_ax_tick_runs (run_id TEXT PRIMARY KEY, lane TEXT, owner TEXT, started_at TEXT, finished_at TEXT, outcome TEXT, stage TEXT, code TEXT, detail TEXT)");
  db.exec("CREATE TABLE habitat_ax_scheduler_state (id TEXT PRIMARY KEY, enabled INTEGER, interval_ms INTEGER, consecutive_failures INTEGER, lock_owner TEXT, lock_expires_at TEXT)");
  db.exec("CREATE TABLE habitat_paired_devices (device_id TEXT PRIMARY KEY, last_seen_at TEXT, revoked_at TEXT)");

  for (const mission of missions) {
    db.prepare("INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', ?, 1, ?, ?, ?)")
      .run(mission.id, mission.status, JSON.stringify(mission), mission.createdAt || mission.updatedAt || iso(NOW), mission.updatedAt || iso(NOW));
  }
  for (const worker of workers) await workforce.saveWorker({ specialty: "engineering", capabilities: [], maxConcurrent: 1, accepting: true, revision: 1, registeredAt: iso(NOW - 60_000), ...worker });
  for (const lease of leases) {
    db.prepare("INSERT INTO habitat_ax_workforce_leases (lease_id, task_id, mission_id, worker_id, state, attempt, acquired_at, expires_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}')")
      .run(lease.leaseId, lease.taskId, lease.missionId, lease.workerId, lease.state || "active", lease.attempt || 1, lease.acquiredAt || iso(NOW - 60_000), lease.expiresAt);
  }
  for (const execution of executions) {
    db.prepare("INSERT INTO habitat_ax_workforce_executions (idempotency_key, mission_id, task_id, worker_id, lease_id, attempt, state, result_json, started_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, '{}', ?, ?)")
      .run(execution.idempotencyKey, execution.missionId, execution.taskId, execution.workerId, execution.leaseId || null, execution.state || "uncertain", iso(NOW - 60_000), iso(NOW - 1000));
  }
  for (const approval of approvals) {
    db.prepare("INSERT INTO habitat_ax_access_requests (id, kind, status, updated_at) VALUES (?, ?, ?, ?)")
      .run(approval.id, approval.kind || "purchase", approval.status || "pending", approval.updatedAt || iso(NOW - 60_000));
  }
  if (schedulerPolicy) {
    db.prepare("INSERT INTO habitat_ax_scheduler_state (id, enabled, interval_ms, consecutive_failures) VALUES ('global', ?, ?, ?)")
      .run(schedulerPolicy.enabled ? 1 : 0, schedulerPolicy.intervalMs || 300_000, schedulerPolicy.consecutiveFailures || 0);
  }
  for (const run of tickRuns) {
    db.prepare("INSERT INTO habitat_ax_tick_runs (run_id, lane, owner, started_at, finished_at, outcome, stage, code, detail) VALUES (?, 'nexus_tick', 'test', ?, ?, ?, ?, ?, ?)")
      .run(run.runId || "tick_1", run.startedAt || iso(NOW - 1000), run.finishedAt || iso(NOW), run.outcome || "ok", run.stage || "complete", run.code || null, run.detail || null);
  }
  for (const device of paired) {
    db.prepare("INSERT INTO habitat_paired_devices (device_id, last_seen_at, revoked_at) VALUES (?, ?, ?)")
      .run(device.deviceId || "phone", device.lastSeenAt || iso(NOW - 1000), device.revokedAt || null);
  }

  const reader = createOperationalSignalReader({
    query: typeof readerQuery === "function" ? readerQuery(query) : query,
    now: () => iso(NOW)
  });
  const recovery = createDurableLeaseRecovery({ query, now: () => iso(NOW) });
  const alerts = [];
  const created = {
    db, query, missionStore, workforce, store, reader, recovery, alerts,
    service: null
  };
  created.service = createSupervisorService({
    repository: store,
    collectSignals: async () => signals,
    collectOperational: () => reader.collect(),
    leaseRecovery: recovery,
    listTasks: async () => ({ ok: true, tasks }),
    controls: { snapshot: async () => controls },
    allowedActions: ["requeue_expired_lease"],
    notify: async alert => { alerts.push(alert); return { ok: true }; },
    now: () => new Date(NOW),
    log: quiet
  });
  return created;
}

test("071.01 a healthy durable mission produces no recovery", async () => {
  const h = await runtime({ missions: [missionRecord({ id: "msn_healthy" })] });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.ok, true);
  assert.equal(report.counters.tasksRecovered, 0);
  assert.equal(report.counters.leasesRecovered, 0);
  assert.equal((await h.store.listDecisions({})).some(item => item.taskId === "msn_healthy"), false);
  assert.equal(report.operational.missions.state, "healthy");
});

test("071.02 a stalled mission is detected from durable progress history", async () => {
  const h = await runtime({
    missions: [missionRecord({ id: "msn_stalled", updatedAt: iso(NOW - 30 * 60_000) })]
  });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.missions.state, "stalled");
  assert.ok(report.counters.operationalBlocked > 0);
  assert.ok((await h.store.listEvents({ kind: "task.stalled" })).some(event => event.missionId === "msn_stalled"));
});

test("071.03 blocked work is distinguished from stalled work", async () => {
  const h = await runtime({
    missions: [missionRecord({ id: "msn_blocked", status: "blocked", updatedAt: iso(NOW - 30 * 60_000) })]
  });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.missions.state, "blocked");
  assert.equal(report.operational.missions.state === "stalled", false);
});

test("071.04 an unrecognized durable status remains unknown", async () => {
  const mission = missionRecord({ id: "msn_unknown", status: "mystery" });
  const h = await runtime({ missions: [mission] });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.missions.state, "unknown");
  assert.equal(report.counters.tasksRecovered, 0);
});

test("071.05 a stale worker heartbeat is detected from durable worker state", async () => {
  const h = await runtime({
    workers: [{ id: "worker-stale", label: "stale", state: "online", heartbeatAt: iso(NOW - 10 * 60_000) }]
  });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.workers.state, "stalled");
});

test("071.06 an omitted-state heartbeat never promotes an unavailable worker", async () => {
  const db = new DatabaseSync(":memory:");
  const query = sqliteQuery(db);
  const repository = createWorkforceV1Repository({ query, now: () => iso(NOW) });
  await repository.initialize();
  const engine = createWorkforceV1({ repository, now: () => NOW, log: quiet });
  await engine.registerWorker({ id: "worker-down", label: "down", capabilities: ["engineering"], state: "unavailable", accepting: false });
  const beat = await engine.heartbeat({ id: "worker-down" });
  assert.equal(beat.ok, true);
  assert.equal(beat.explicitState, false);
  assert.equal(beat.statePreserved, true);
  assert.equal(beat.worker.state, "unavailable");
  assert.equal(beat.worker.accepting, false);
  assert.notEqual(beat.health.status, "healthy");
  const promoted = await engine.heartbeat({ id: "worker-down", state: "online" });
  assert.equal(promoted.ok, true);
  assert.equal(promoted.readinessChanged, true);
  assert.equal(promoted.worker.state, "online");
  assert.equal(promoted.worker.accepting, false, "explicit liveness does not grant acceptance");
});

test("071.06b a failed heartbeat write never becomes liveness", async () => {
  const db = new DatabaseSync(":memory:");
  const query = sqliteQuery(db);
  const repository = createWorkforceV1Repository({ query, now: () => iso(NOW) });
  await repository.initialize();
  await repository.saveWorker({ id: "worker-write", label: "write", specialty: "engineering", capabilities: [], maxConcurrent: 1, state: "unavailable", accepting: false, heartbeatAt: iso(NOW - 60_000), registeredAt: iso(NOW - 60_000), revision: 1 });
  const failing = Object.freeze({ ...repository, async saveWorker() { throw new Error("D1 write failed"); } });
  const engine = createWorkforceV1({ repository: failing, now: () => NOW, log: quiet });
  const beat = await engine.heartbeat({ id: "worker-write" });
  assert.equal(beat.ok, false);
  assert.equal(beat.code, "worker_heartbeat_failed");
  assert.equal((await repository.getWorker("worker-write")).heartbeatAt, iso(NOW - 60_000));
});

test("071.07 expired lease recovery is verified from durable storage", async () => {
  const h = await runtime({
    workers: [{ id: "worker-a", label: "A", state: "online", heartbeatAt: iso(NOW - 1000) }],
    leases: [{ leaseId: "lease-expired", taskId: "task-1", missionId: "msn_1", workerId: "worker-a", expiresAt: iso(NOW - 60_000) }]
  });
  await h.store.setAutonomyLevel({ level: 1, by: "owner" });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.counters.leasesRecovered, 1);
  const row = h.db.prepare("SELECT state, released_at FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-expired'").get();
  assert.equal(row.state, "expired");
  assert.ok(row.released_at);
  const decision = (await h.store.listDecisions({})).find(item => item.taskId === "task-1");
  assert.equal(decision.applied, true);
  assert.match(decision.verification, /verified_from_durable_storage/);
});

test("071.08 a foreign worker lease is never released", async () => {
  const h = await runtime({
    leases: [{ leaseId: "lease-foreign", taskId: "task-f", missionId: "msn_f", workerId: "worker-a", expiresAt: iso(NOW - 60_000) }]
  });
  const refused = await h.recovery.releaseExpired({ leaseId: "lease-foreign", workerId: "worker-b" });
  assert.equal(refused.ok, false);
  assert.equal(refused.verified, false);
  assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-foreign'").get().state, "active");
});

test("071.09 a pending assignment release is escalated, not guessed", async () => {
  const mission = missionRecord({
    id: "msn_assignment",
    tasks: [{ id: "task-a", status: "pending", assignmentReleasePending: { assignmentId: "asg_1", code: "release_failed" } }]
  });
  const h = await runtime({ missions: [mission] });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.missions.state, "blocked");
  assert.ok(h.alerts.some(alert => alert.requiresOwner === true));
  assert.equal(h.db.prepare("SELECT COUNT(*) AS total FROM habitat_ax_workforce_leases").get().total, 0);
});

test("071.10 a pending lease release is escalated with its durable identity", async () => {
  const mission = missionRecord({
    id: "msn_lease_release",
    tasks: [{ id: "task-l", status: "pending", leaseReleasePending: { leaseId: "lease-9", workerId: "worker-a", code: "release_failed" } }]
  });
  const h = await runtime({ missions: [mission] });
  await h.service.cycle({ trigger: "test" });
  const event = (await h.store.listEvents({ kind: "task.recovery_required" })).find(item => item.taskId === "task-l");
  assert.ok(event);
  assert.match(event.reason, /lease_release_pending/);
});

test("071.11 an uncertain execution is never replayed", async () => {
  const h = await runtime({
    executions: [{ idempotencyKey: "idem-uncertain", missionId: "msn_u", taskId: "task-u", workerId: "worker-a", leaseId: "lease-u" }]
  });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.counters.leasesRecovered, 0);
  assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_executions WHERE idempotency_key = 'idem-uncertain'").get().state, "uncertain");
  assert.ok((await h.store.listEvents({ kind: "task.recovery_required" })).some(event => /uncertain_execution/.test(event.reason)));
});

test("071.12 a pending owner approval is escalated, not bypassed", async () => {
  const h = await runtime({ approvals: [{ id: "apr_1", status: "pending", updatedAt: iso(NOW - 3 * 3600_000) }] });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.health.subsystems.find(item => item.id === "approvals").state, "REQUIRES_OWNER_ACTION");
  assert.ok(h.alerts.some(alert => alert.subsystem === "approvals" && alert.requiresOwner === true));
  assert.equal(h.db.prepare("SELECT status FROM habitat_ax_access_requests WHERE id = 'apr_1'").get().status, "pending");
});

test("071.13 duplicate supervisor cycles do not duplicate recovery", async () => {
  const h = await runtime({
    leases: [{ leaseId: "lease-dup", taskId: "task-dup", missionId: "msn_dup", workerId: "worker-a", expiresAt: iso(NOW - 60_000) }]
  });
  await h.store.setAutonomyLevel({ level: 1, by: "owner" });
  let calls = 0;
  const wrapped = {
    ...h.recovery,
    async releaseExpired(input) { calls += 1; return h.recovery.releaseExpired(input); }
  };
  const service = createSupervisorService({
    repository: h.store,
    collectSignals: async () => baseSignals(),
    collectOperational: () => h.reader.collect(),
    leaseRecovery: wrapped,
    controls: { snapshot: async () => ({ state: "running" }) },
    allowedActions: ["requeue_expired_lease"],
    now: () => new Date(NOW),
    log: quiet
  });
  const first = await service.cycle({ trigger: "tick", cycleKey: "tick:same" });
  const second = await service.cycle({ trigger: "tick", cycleKey: "tick:same" });
  assert.equal(first.counters.leasesRecovered, 1);
  assert.equal(second.duplicate, true);
  assert.equal(second.skipped, true);
  assert.equal(calls, 1);
  assert.equal((await h.store.listDecisions({})).filter(item => item.taskId === "task-dup").length, 1);
});

test("071.14 concurrent cycles cannot overlap", async () => {
  const h = await runtime({
    leases: [{ leaseId: "lease-lock", taskId: "task-lock", missionId: "msn_lock", workerId: "worker-a", expiresAt: iso(NOW - 60_000) }]
  });
  await h.store.setAutonomyLevel({ level: 1, by: "owner" });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = createSupervisorService({
    repository: h.store,
    collectSignals: async () => baseSignals(),
    collectOperational: async () => { await gate; return h.reader.collect(); },
    leaseRecovery: h.recovery,
    controls: { snapshot: async () => ({ state: "running" }) },
    allowedActions: ["requeue_expired_lease"],
    now: () => new Date(NOW),
    log: quiet
  });
  const second = createSupervisorService({
    repository: h.store,
    collectSignals: async () => baseSignals(),
    collectOperational: () => h.reader.collect(),
    leaseRecovery: h.recovery,
    controls: { snapshot: async () => ({ state: "running" }) },
    allowedActions: ["requeue_expired_lease"],
    now: () => new Date(NOW),
    log: quiet
  });
  const running = first.cycle({ trigger: "first", cycleKey: "lock:first" });
  await new Promise(resolve => setTimeout(resolve, 20));
  const loser = await second.cycle({ trigger: "second", cycleKey: "lock:second" });
  assert.equal(loser.ok, false);
  assert.equal(loser.code, "cycle_lock_held");
  release();
  const winner = await running;
  assert.equal(winner.ok, true);
});

test("071.15 a failed decision write cannot produce a false recovery", async () => {
  const memory = createQuerySupervisorRepository({ query: sqliteQuery(new DatabaseSync(":memory:")) });
  await memory.initialize();
  await memory.setAutonomyLevel({ level: 1, by: "owner" });
  const broken = {
    ...memory,
    async appendDecision() { throw new Error("decision ledger unavailable"); }
  };
  let applied = 0;
  const service = createSupervisorService({
    repository: broken,
    collectSignals: async () => baseSignals(),
    listTasks: async () => ({
      ok: true,
      tasks: [{
        id: "task-write", status: "working", updatedAt: iso(NOW - 30 * 60_000),
        leaseExpiresAt: iso(NOW - 60_000), attempts: 1, adapter: "repo.inspect",
        checkpoints: [{ id: "ckp", phase: "after_verified_step", verified: true }]
      }]
    }),
    controls: { snapshot: async () => ({ state: "running" }) },
    allowedActions: ["requeue_expired_lease"],
    applyRecovery: async () => { applied += 1; return { ok: true, verified: true }; },
    now: () => new Date(NOW),
    log: quiet
  });
  const report = await service.cycle({ trigger: "test" });
  assert.equal(applied, 0);
  assert.equal(report.counters.tasksRecovered, 0);
  assert.match(report.events.map(event => event.reason).join("|"), /decision_not_persisted/);
});

test("071.15b a failed cycle completion is reported, not returned as success", async () => {
  const h = await runtime();
  const broken = {
    ...h.store,
    async finishCycle() { return { ok: false, code: "cycle_not_running" }; }
  };
  const service = createSupervisorService({
    repository: broken,
    collectSignals: async () => baseSignals(),
    collectOperational: () => h.reader.collect(),
    controls: { snapshot: async () => ({ state: "running" }) },
    now: () => new Date(NOW),
    log: quiet
  });
  const report = await service.cycle({ trigger: "test" });
  assert.equal(report.ok, false);
  assert.equal(report.code, "cycle_completion_not_persisted");
  assert.equal(report.statePersisted, false);
});

test("071.15c recovery is not counted when durable verification fails", async () => {
  const h = await runtime({
    leases: [{ leaseId: "lease-unverified", taskId: "task-unverified", missionId: "msn_unverified", workerId: "worker-a", expiresAt: iso(NOW - 60_000) }]
  });
  await h.store.setAutonomyLevel({ level: 1, by: "owner" });
  const service = createSupervisorService({
    repository: h.store,
    collectSignals: async () => baseSignals(),
    collectOperational: () => h.reader.collect(),
    leaseRecovery: { releaseExpired: async () => ({ ok: true, verified: false, code: "verification_failed" }) },
    controls: { snapshot: async () => ({ state: "running" }) },
    allowedActions: ["requeue_expired_lease"],
    now: () => new Date(NOW),
    log: quiet
  });
  const report = await service.cycle({ trigger: "test" });
  assert.equal(report.counters.leasesRecovered, 0);
  const decision = (await h.store.listDecisions({})).find(item => item.taskId === "task-unverified");
  assert.equal(decision.applied, false);
  assert.match(decision.verification, /verification_failed/);
});

test("071.16 restart preserves cycles, decisions and recovery history", async () => {
  const h = await runtime({
    leases: [{ leaseId: "lease-restart", taskId: "task-restart", missionId: "msn_restart", workerId: "worker-a", expiresAt: iso(NOW - 60_000) }]
  });
  await h.store.setAutonomyLevel({ level: 1, by: "owner" });
  await h.service.cycle({ trigger: "before-restart" });
  const restarted = createSupervisorService({
    repository: h.store,
    collectSignals: async () => baseSignals(),
    collectOperational: () => h.reader.collect(),
    leaseRecovery: h.recovery,
    controls: { snapshot: async () => ({ state: "running" }) },
    allowedActions: ["requeue_expired_lease"],
    now: () => new Date(NOW),
    log: quiet
  });
  const described = await restarted.describe();
  assert.ok(described.cycles.length >= 1);
  assert.ok(described.decisions.length >= 1);
  assert.equal(described.autonomy.level, 1);
});

test("071.16b a missing durable source is unavailable, never healthy", async () => {
  const h = await runtime({ missions: [missionRecord({ id: "msn_missing" })] });
  h.db.exec("DROP TABLE habitat_ax_missions");
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.ok, true);
  assert.equal(report.operational.missions.state, "unavailable");
  assert.equal(report.health.subsystems.find(item => item.id === "missions").state, "UNKNOWN");
});

test("071.16c mission events provide last-progress history without an unbounded scan", async () => {
  const h = await runtime();
  h.db.prepare("INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES ('msn_event', 'habitat', 'running', 1, ?, ?, ?)")
    .run(JSON.stringify(missionRecord({ id: "msn_event", updatedAt: iso(NOW - 30 * 60_000) })), iso(NOW - 30 * 60_000), iso(NOW - 30 * 60_000));
  h.db.prepare("INSERT INTO habitat_ax_mission_events (mission_id, at, type, payload_json) VALUES ('msn_event', ?, 'task.progress', '{}')")
    .run(iso(NOW - 1000));
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.missions.state, "healthy");
  assert.equal(report.counters.operationalBlocked, 0);
});

test("071.17 emergency stop prevents new lease recovery", async () => {
  const h = await runtime({
    leases: [{ leaseId: "lease-stop", taskId: "task-stop", missionId: "msn_stop", workerId: "worker-a", expiresAt: iso(NOW - 60_000) }],
    controls: { state: "stopped" }
  });
  await h.store.setAutonomyLevel({ level: 1, by: "owner" });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.emergencyStop, true);
  assert.equal(report.counters.leasesRecovered, 0);
  assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-stop'").get().state, "active");
});

test("071.17b aborting the cycle prevents new lease recovery", async () => {
  const h = await runtime({
    leases: [{ leaseId: "lease-abort", taskId: "task-abort", missionId: "msn_abort", workerId: "worker-a", expiresAt: iso(NOW - 60_000) }]
  });
  await h.store.setAutonomyLevel({ level: 1, by: "owner" });
  const controller = new AbortController();
  controller.abort("shutdown");
  const report = await h.service.cycle({ trigger: "test", signal: controller.signal });
  assert.equal(report.ok, false);
  assert.equal(report.code, "cycle_aborted");
  assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-abort'").get().state, "active");
});

test("071.18 automatic supervision is disabled unless explicitly enabled", async () => {
  assert.equal(supervisorAutomationEnabled({}), false);
  assert.equal(supervisorAutomationEnabled({ HABITAT_SUPERVISOR_AUTOMATIC_ENABLED: "false" }), false);
  assert.equal(supervisorAutomationEnabled({ HABITAT_SUPERVISOR_AUTOMATIC_ENABLED: "true" }), true);
  let called = 0;
  const controls = {
    async snapshot() { return { ok: true, state: "running", limits: { maxTasksPerTick: 1, maxTickDurationMs: 60_000, failureThreshold: 5 } }; },
    async audit() { return { ok: true }; }
  };
  const scheduler = createBoundedScheduler({
    controls,
    tickRuns: createMemoryTickRuns(),
    runOnce: async () => ({ ok: true }),
    supervisor: null,
    log: quiet
  });
  await scheduler.configure({ enabled: true });
  const result = await scheduler.tick({ trigger: "disabled-supervision" });
  assert.equal(result.ok, true);
  assert.equal(result.supervision, null);
  assert.equal(called, 0);
});

test("071.19 manual supervision still runs through the service contract", async () => {
  const h = await runtime({ missions: [missionRecord({ id: "msn_manual" })] });
  const report = await h.service.cycle({ trigger: "manual-authenticated-route" });
  assert.equal(report.ok, true);
  assert.equal(report.trigger, "manual-authenticated-route");
  assert.ok(report.cycleId);
  assert.equal((await h.store.latestCycles({ limit: 1 }))[0].outcome, "ok");
});

test("071.20 supervisor failure cannot rewrite a completed mission result", async () => {
  const controls = {
    async snapshot() { return { ok: true, state: "running", limits: { maxTasksPerTick: 1, maxTickDurationMs: 60_000, failureThreshold: 5 } }; },
    async audit() { return { ok: true }; }
  };
  let missionsCalled = 0;
  const scheduler = createBoundedScheduler({
    controls,
    tickRuns: createMemoryTickRuns(),
    runOnce: async () => ({ ok: true, counters: { tasksCompleted: 1 } }),
    missions: { async advance() { missionsCalled += 1; return { ok: true, completed: 1 }; } },
    supervisor: async () => { throw new Error("supervision process died"); },
    log: quiet
  });
  await scheduler.configure({ enabled: true });
  const result = await scheduler.tick({ trigger: "test" });
  assert.equal(missionsCalled, 1);
  assert.equal(result.ok, false);
  assert.equal(result.code, "supervision_pass_failed");
  assert.equal(result.missions.ok, true);
  assert.equal((await scheduler.status()).state, "failed");
});
