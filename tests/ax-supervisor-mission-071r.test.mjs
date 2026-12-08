import test from "node:test";
import assert from "node:assert/strict";

/*
 * Mission 071-R regressions. The shared harness in ax-supervisor-mission-071.test.mjs is not
 * exported, so these tests intentionally exercise the same real reader/supervisor/repository stack
 * through a small local fixture. Every assertion is against a durable row or a captured notify()
 * call, never against a mocked health classification.
 */

import { DatabaseSync } from "node:sqlite";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createWorkforceV1Repository } from "../d1-workforce-v1-repository.mjs";
import { createWorkforceV1 } from "../ax-workforce-v1.mjs";
import { createQuerySupervisorRepository } from "../ax-supervisor-repository.mjs";
import { createSupervisorService } from "../ax-supervisor-service.mjs";
import { createDurableLeaseRecovery, createOperationalSignalReader } from "../ax-supervisor-operational-reader.mjs";
import { evaluateSubsystemHealth } from "../ax-subsystem-health.mjs";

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

function baseSignals() {
  return {
    api: { checked: true, reachable: true, latencyMs: 20 },
    database: { configured: true, ready: true },
    schema: { checked: true, missing: [] },
    gateway: { enabled: true, repository: true },
    nexus: { runtimeEnabled: true, workerMounted: true, liveWorkers: 1, lastHeartbeatAt: iso(NOW - 1000) },
    queue: { total: 0, queued: 0, stalled: 0 },
    heartbeat: { configured: true, ageMs: 1000, lastBeatAt: iso(NOW - 1000) },
    integration: { mcpEventsEnabled: true, channels: [] },
    controls: { state: "running" }
  };
}

async function runtime({ workers = [], leases = [], executions = [], readerQuery = null } = {}) {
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

  for (const worker of workers) {
    await workforce.saveWorker({
      specialty: "engineering", capabilities: [], maxConcurrent: 1,
      accepting: true, revision: 1, registeredAt: iso(NOW - 60_000), ...worker
    });
  }
  for (const lease of leases) {
    db.prepare("INSERT INTO habitat_ax_workforce_leases (lease_id, task_id, mission_id, worker_id, state, attempt, acquired_at, expires_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}')")
      .run(lease.leaseId, lease.taskId, lease.missionId, lease.workerId, lease.state || "active", lease.attempt || 1, lease.acquiredAt || iso(NOW - 60_000), lease.expiresAt);
  }
  for (const execution of executions) {
    db.prepare("INSERT INTO habitat_ax_workforce_executions (idempotency_key, mission_id, task_id, worker_id, lease_id, attempt, state, result_json, started_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, '{}', ?, ?)")
      .run(execution.idempotencyKey, execution.missionId, execution.taskId, execution.workerId, execution.leaseId || null, execution.state || "uncertain", iso(NOW - 60_000), iso(NOW - 1000));
  }

  const reader = createOperationalSignalReader({
    query: typeof readerQuery === "function" ? readerQuery(query) : query,
    now: () => iso(NOW)
  });
  const recovery = createDurableLeaseRecovery({ query, now: () => iso(NOW) });
  const alerts = [];
  const service = createSupervisorService({
    repository: store,
    collectSignals: async () => baseSignals(),
    collectOperational: () => reader.collect(),
    leaseRecovery: recovery,
    listTasks: async () => ({ ok: true, tasks: [] }),
    controls: { snapshot: async () => ({ state: "running" }) },
    allowedActions: ["requeue_expired_lease"],
    notify: async alert => { alerts.push(alert); return { ok: true }; },
    now: () => new Date(NOW),
    log: quiet
  });
  return { db, query, workforce, store, reader, recovery, alerts, service };
}

function eventDetail(event) {
  return JSON.parse(event.detail || "{}");
}

test("071R.01 a stale worker creates durable evidence and an owner alert", async () => {
  const h = await runtime({
    workers: [
      { id: "worker-stale", label: "stale", state: "online", accepting: true, heartbeatAt: iso(NOW - 10 * 60_000) },
      { id: "worker-healthy", label: "healthy", state: "online", accepting: true, heartbeatAt: iso(NOW - 1000) }
    ]
  });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.workers.state, "stalled");
  assert.equal(h.alerts.some(item => item.workerId === "worker-healthy"), false, "a healthy worker must not alert");

  const event = (await h.store.listEvents({ kind: "worker.unhealthy" })).find(item => eventDetail(item).workerId === "worker-stale");
  assert.ok(event, "worker observation must be durable");
  const detail = eventDetail(event);
  assert.equal(detail.state, "online");
  assert.equal(detail.accepting, true);
  assert.equal(detail.heartbeatAt, iso(NOW - 10 * 60_000));
  assert.ok(detail.heartbeatAgeMs >= 9 * 60_000);
  assert.match(detail.source, /habitat_ax_workforce_workers/);
  assert.equal(detail.observedAt, iso(NOW));
  assert.equal(detail.classification, "stalled");

  const alert = h.alerts.find(item => item.workerId === "worker-stale");
  assert.ok(alert, "the worker must reach the owner inbox");
  assert.equal(alert.requiresOwner, true);
  assert.equal(alert.reason, "heartbeat_stale");
  assert.equal(alert.detail.source, "habitat_ax_workforce_workers");
  assert.equal((await h.workforce.getWorker("worker-stale")).state, "online", "observation never mutates the worker");
});

test("071R.02 an ordinary heartbeat does not revive an unavailable worker and it is escalated", async () => {
  const h = await runtime({
    workers: [{ id: "worker-down", label: "down", state: "unavailable", accepting: false, heartbeatAt: iso(NOW - 60_000) }]
  });
  const engine = createWorkforceV1({ repository: h.workforce, now: () => NOW, log: quiet });
  const beat = await engine.heartbeat({ id: "worker-down" });
  assert.equal(beat.ok, true);
  assert.equal(beat.explicitState, false);
  assert.equal(beat.worker.state, "unavailable");
  assert.equal(beat.worker.accepting, false);

  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.workers.state, "unavailable");
  assert.ok(h.alerts.some(item => item.workerId === "worker-down" && item.reason === "worker_unavailable"));
  const stored = await h.workforce.getWorker("worker-down");
  assert.equal(stored.state, "unavailable");
  assert.equal(stored.accepting, false);
});

test("071R.03 draining and non-accepting workers are blocked, not healthy or promoted", async () => {
  const h = await runtime({
    workers: [
      { id: "worker-draining", label: "draining", state: "draining", accepting: true, heartbeatAt: iso(NOW - 1000) },
      { id: "worker-noaccept", label: "noaccept", state: "online", accepting: false, heartbeatAt: iso(NOW - 1000) }
    ]
  });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.workers.state, "blocked");
  const rows = report.operational.workers;
  assert.equal(rows.state === "healthy", false);

  const draining = h.alerts.find(item => item.workerId === "worker-draining");
  const noaccept = h.alerts.find(item => item.workerId === "worker-noaccept");
  assert.equal(draining.reason, "worker_draining");
  assert.equal(noaccept.reason, "worker_not_accepting");
  assert.equal((await h.workforce.getWorker("worker-draining")).state, "draining");
  const stored = await h.workforce.getWorker("worker-noaccept");
  assert.equal(stored.state, "online");
  assert.equal(stored.accepting, false);
});

test("071R.04 an uncertain lease is blocked, owner-action health and escalated without release", async () => {
  const h = await runtime({
    leases: [{ leaseId: "lease-uncertain", taskId: "task-uncertain", missionId: "msn_uncertain", workerId: "worker-a", state: "uncertain", expiresAt: iso(NOW - 60_000) }]
  });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.leases.state, "blocked");
  assert.equal(report.health.subsystems.find(item => item.id === "leases").state, "REQUIRES_OWNER_ACTION");
  assert.ok(h.alerts.some(item => item.leaseId === "lease-uncertain" && /uncertain_lease/.test(item.reason)));
  assert.ok((await h.store.listDecisions({})).some(item => /uncertain_lease_requires_owner/.test(item.reason)));
  assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-uncertain'").get().state, "uncertain");
  assert.equal(report.counters.leasesRecovered, 0);
});

test("071R.05 an uncertain execution is blocked, owner-action health and escalated", async () => {
  const h = await runtime({
    executions: [{ idempotencyKey: "idem-uncertain", missionId: "msn_u", taskId: "task-u", workerId: "worker-a", leaseId: "lease-u" }]
  });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.leases.state, "blocked");
  assert.equal(report.health.subsystems.find(item => item.id === "leases").state, "REQUIRES_OWNER_ACTION");
  const alert = h.alerts.find(item => item.taskId === "task-u");
  assert.ok(alert);
  assert.match(alert.reason, /uncertain_execution_never_replayed/);
  assert.equal(alert.requiresOwner, true);
  assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_executions WHERE idempotency_key = 'idem-uncertain'").get().state, "uncertain");
});

test("071R.06 an execution-query failure cannot produce healthy lease state", async () => {
  const h = await runtime({
    readerQuery: base => async (sql, params = []) => {
      if (/habitat_ax_workforce_executions/i.test(sql)) throw new Error("execution ledger unavailable");
      return base(sql, params);
    }
  });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.leases.state, "unavailable");
  assert.equal(report.health.subsystems.find(item => item.id === "leases").state, "UNAVAILABLE");
  assert.notEqual(report.operational.leases.state, "healthy");
  assert.ok(h.alerts.some(item => item.subsystem === "leases"));
});

test("071R.07 missing lease or execution tables cannot produce healthy lease state", async () => {
  const noLeases = await runtime();
  noLeases.db.exec("DROP TABLE habitat_ax_workforce_leases");
  const leaseReport = await noLeases.service.cycle({ trigger: "test" });
  assert.equal(leaseReport.operational.leases.state, "unavailable");
  assert.equal(leaseReport.health.subsystems.find(item => item.id === "leases").state, "UNAVAILABLE");

  const noExecutions = await runtime();
  noExecutions.db.exec("DROP TABLE habitat_ax_workforce_executions");
  const executionReport = await noExecutions.service.cycle({ trigger: "test" });
  assert.equal(executionReport.operational.leases.state, "unavailable");
  assert.equal(executionReport.health.subsystems.find(item => item.id === "leases").state, "UNAVAILABLE");
});

test("071R.08 live and foreign leases are never released during supervision", async () => {
  const h = await runtime({
    leases: [{ leaseId: "lease-live", taskId: "task-live", missionId: "msn_live", workerId: "worker-a", expiresAt: iso(NOW + 10 * 60_000) }]
  });
  await h.store.setAutonomyLevel({ level: 1, by: "owner" });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.counters.leasesRecovered, 0);
  assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-live'").get().state, "active");

  const foreign = await h.recovery.releaseExpired({ leaseId: "lease-live", workerId: "worker-b" });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.verified, false);
  assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-live'").get().state, "active");
});

test("071R.09 repeated cycles deduplicate worker and lease alerts", async () => {
  const h = await runtime({
    workers: [{ id: "worker-stale", label: "stale", state: "online", heartbeatAt: iso(NOW - 10 * 60_000) }],
    leases: [{ leaseId: "lease-uncertain", taskId: "task-u", missionId: "msn_u", workerId: "worker-a", state: "uncertain", expiresAt: iso(NOW - 60_000) }]
  });
  await h.service.cycle({ trigger: "first" });
  const firstCount = h.alerts.length;
  const expectedFingerprints = h.alerts.map(item => item.fingerprint);
  assert.ok(firstCount >= 2, "worker and lease each need an alert");
  await h.service.cycle({ trigger: "second" });
  assert.equal(h.alerts.length, firstCount, "a repeated observation must not raise another alert: " + JSON.stringify(h.alerts.map(item => ({ fingerprint: item.fingerprint, workerId: item.workerId, leaseId: item.leaseId, reason: item.reason, title: item.title }))));
  const suppressed = await h.store.listEvents({ kind: "notification.suppressed" });
  assert.ok(suppressed.length >= 2);
  const suppressedFingerprints = suppressed.map(item => JSON.parse(item.detail || "{}").fingerprint);
  assert.ok(expectedFingerprints.every(fingerprint => suppressedFingerprints.includes(fingerprint)));
});

test("071R.10 expired-lease recovery still proves ownership and reports durable read-back", async () => {
  const h = await runtime({
    leases: [{ leaseId: "lease-expired", taskId: "task-expired", missionId: "msn_expired", workerId: "worker-a", expiresAt: iso(NOW - 60_000) }]
  });
  await h.store.setAutonomyLevel({ level: 1, by: "owner" });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.counters.leasesRecovered, 1);
  assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-expired'").get().state, "expired");
  const decision = (await h.store.listDecisions({})).find(item => item.taskId === "task-expired");
  assert.equal(decision.applied, true);
  assert.match(decision.verification, /verified_from_durable_storage/);

  h.db.prepare("INSERT INTO habitat_ax_workforce_leases (lease_id, task_id, mission_id, worker_id, state, attempt, acquired_at, expires_at, record_json) VALUES ('lease-foreign', 'task-f', 'msn-f', 'worker-c', 'active', 1, ?, ?, '{}')")
    .run(iso(NOW - 60_000), iso(NOW - 60_000));
  const foreign = await h.recovery.releaseExpired({ leaseId: "lease-foreign", workerId: "worker-b" });
  assert.equal(foreign.ok, false);
  assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-foreign'").get().state, "active");
});

test("071S.01 a missing worker table creates durable owner attention", async () => {
  const h = await runtime();
  h.db.exec("DROP TABLE habitat_ax_workforce_workers");
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.workers.state, "unavailable");

  const event = (await h.store.listEvents({ kind: "worker.inventory_incomplete" }))[0];
  assert.ok(event, "inventory failure must be durable");
  const detail = eventDetail(event);
  assert.equal(detail.scope, "inventory");
  assert.equal(detail.reason, "worker_query_unavailable");
  assert.match(detail.source, /habitat_ax_workforce_workers/);
  assert.equal(detail.observedAt, iso(NOW));
  assert.equal(detail.available, false);
  assert.ok((await h.store.listDecisions({})).some(item => /worker_inventory_worker_query_unavailable/.test(item.reason)));
  assert.ok(h.alerts.some(item => item.title === "Worker inventory requires owner attention"));
});

test("071S.02 an empty worker inventory is explicitly unknown and escalated", async () => {
  const h = await runtime();
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.workers.state, "unknown");
  const event = (await h.store.listEvents({ kind: "worker.inventory_incomplete" }))[0];
  assert.ok(event);
  const detail = eventDetail(event);
  assert.equal(detail.reason, "no_worker_rows");
  assert.equal(detail.total, 0);
  assert.equal(detail.checked, true);
  assert.ok((await h.store.listDecisions({})).some(item => /worker_inventory_no_worker_rows/.test(item.reason)));
  assert.ok(h.alerts.some(item => item.title === "Worker inventory requires owner attention"));
  assert.equal(h.db.prepare("SELECT COUNT(*) AS total FROM habitat_ax_workforce_workers").get().total, 0);
});

test("071S.03 worker inventory overflow is detected and escalated", async () => {
  const workers = Array.from({ length: 101 }, (_, index) => ({
    id: "worker-" + index, label: "worker", state: "online", accepting: true, heartbeatAt: iso(NOW - 1000)
  }));
  const h = await runtime({ workers });
  const collected = await h.reader.collect();
  assert.equal(collected.workers.state.state, "unavailable");
  assert.equal(collected.workers.state.reason, "worker_inventory_truncated");
  assert.equal(collected.workers.signals.truncated, true);
  assert.equal(collected.workers.signals.limit, 100);
  assert.equal(collected.workers.rows.length, 100);

  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.workers.state, "unavailable");
  const event = (await h.store.listEvents({ kind: "worker.inventory_incomplete" }))[0];
  assert.ok(event);
  assert.equal(eventDetail(event).truncated, true);
  assert.equal(eventDetail(event).total, 100);
  assert.ok(h.alerts.some(item => item.title === "Worker inventory requires owner attention"));
  assert.equal(h.db.prepare("SELECT COUNT(*) AS total FROM habitat_ax_workforce_workers").get().total, 101);
});

test("071S.04 lease inventory overflow is detected and cannot be healthy", async () => {
  const leases = Array.from({ length: 101 }, (_, index) => ({
    leaseId: "lease-overflow-" + index,
    taskId: "task-" + index,
    missionId: "msn-" + index,
    workerId: "worker-a",
    expiresAt: iso(NOW + 60_000)
  }));
  const h = await runtime({ leases });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.leases.state, "unavailable");
  assert.equal(report.health.subsystems.find(item => item.id === "leases").state, "UNAVAILABLE");
  const event = (await h.store.listEvents({ kind: "lease.inventory_incomplete" }))[0];
  assert.ok(event);
  assert.equal(eventDetail(event).truncated, true);
  assert.ok((await h.store.listDecisions({})).some(item => item.reason === "lease_inventory_truncated"));
  assert.ok(h.alerts.some(item => item.title === "lease.inventory_incomplete"));
  assert.equal(h.db.prepare("SELECT COUNT(*) AS total FROM habitat_ax_workforce_leases").get().total, 101);
});

test("071S.05 repeated worker-inventory observations deduplicate their alert", async () => {
  const h = await runtime();
  await h.service.cycle({ trigger: "first" });
  const first = h.alerts.filter(item => item.title === "Worker inventory requires owner attention");
  assert.equal(first.length, 1);
  await h.service.cycle({ trigger: "second" });
  const second = h.alerts.filter(item => item.title === "Worker inventory requires owner attention");
  assert.equal(second.length, 1);
  const suppressed = await h.store.listEvents({ kind: "notification.suppressed" });
  assert.ok(suppressed.some(item => JSON.parse(item.detail || "{}").fingerprint === first[0].fingerprint));
});

test("071S.06 a healthy worker inventory still produces no worker alert", async () => {
  const h = await runtime({
    workers: [{ id: "worker-healthy", label: "healthy", state: "online", accepting: true, heartbeatAt: iso(NOW - 1000) }]
  });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.workers.state, "healthy");
  assert.equal(h.alerts.some(item => item.workerId === "worker-healthy"), false);
  assert.equal((await h.store.listEvents({ kind: "worker.unhealthy" })).length, 0);
  assert.equal((await h.store.listEvents({ kind: "worker.inventory_incomplete" })).length, 0);
  assert.equal((await h.workforce.getWorker("worker-healthy")).state, "online");
});

test("071S.07 uncertain lease and execution remain owner-action and are never released or replayed", async () => {
  const h = await runtime({
    leases: [{ leaseId: "lease-uncertain", taskId: "task-lease", missionId: "msn-u", workerId: "worker-a", state: "uncertain", expiresAt: iso(NOW - 60_000) }],
    executions: [{ idempotencyKey: "idem-uncertain", missionId: "msn-u", taskId: "task-exec", workerId: "worker-a", leaseId: "lease-u" }]
  });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.leases.state, "blocked");
  assert.equal(report.health.subsystems.find(item => item.id === "leases").state, "REQUIRES_OWNER_ACTION");
  assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-uncertain'").get().state, "uncertain");
  assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_executions WHERE idempotency_key = 'idem-uncertain'").get().state, "uncertain");
  assert.ok(h.alerts.some(item => item.leaseId === "lease-uncertain"));
  assert.ok(h.alerts.some(item => /uncertain_execution_never_replayed/.test(item.reason)));
});

test("071S.08 expired-lease recovery still requires ownership and durable read-back", async () => {
  const h = await runtime({
    leases: [{ leaseId: "lease-owned", taskId: "task-owned", missionId: "msn-owned", workerId: "worker-a", expiresAt: iso(NOW - 60_000) }]
  });
  await h.store.setAutonomyLevel({ level: 1, by: "owner" });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.counters.leasesRecovered, 1);
  const decision = (await h.store.listDecisions({})).find(item => item.taskId === "task-owned");
  assert.equal(decision.applied, true);
  assert.match(decision.verification, /verified_from_durable_storage/);

  h.db.prepare("INSERT INTO habitat_ax_workforce_leases (lease_id, task_id, mission_id, worker_id, state, attempt, acquired_at, expires_at, record_json) VALUES ('lease-protected', 'task-p', 'msn-p', 'worker-c', 'active', 1, ?, ?, '{}')")
    .run(iso(NOW - 60_000), iso(NOW - 60_000));
  const foreign = await h.recovery.releaseExpired({ leaseId: "lease-protected", workerId: "worker-b" });
  assert.equal(foreign.ok, false);
  assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-protected'").get().state, "active");
});

function uncertainExecutionFixtures(count) {
  return Array.from({ length: count }, (_, index) => ({
    idempotencyKey: "idem-" + index,
    missionId: "msn-overflow",
    taskId: "task-" + index,
    workerId: "worker-a",
    leaseId: "lease-" + index
  }));
}

test("071T.01 exactly 50 uncertain executions are observed completely", async () => {
  const h = await runtime({ executions: uncertainExecutionFixtures(50) });
  const collected = await h.reader.collect();
  assert.equal(collected.leases.executions.length, 50);
  assert.equal(collected.leases.signals.executionLimit, 50);
  assert.equal(collected.leases.signals.executionTruncated, false);
  assert.equal(collected.leases.signals.executionInventoryComplete, true);
  assert.equal(collected.leases.signals.uncertainExecutions, 50);
  assert.equal(collected.leases.signals.uncertain, 50);
});

test("071T.02 fifty-one uncertain executions trigger inventory truncation", async () => {
  const h = await runtime({ executions: uncertainExecutionFixtures(51) });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.leases.state, "unavailable");
  const collected = await h.reader.collect();
  assert.equal(collected.leases.executions.length, 50);
  assert.equal(collected.leases.signals.executionLimit, 50);
  assert.equal(collected.leases.signals.executionTruncated, true);
  assert.equal(collected.leases.signals.executionInventoryComplete, false);
  assert.equal(collected.leases.signals.uncertainExecutions, 50);
});

test("071T.03 the fifty-first probe execution is never returned or acted on", async () => {
  const h = await runtime({ executions: uncertainExecutionFixtures(51) });
  // Make the probe row deterministic: it is the oldest row, beyond the 50-row observation bound.
  h.db.prepare("UPDATE habitat_ax_workforce_executions SET updated_at = ? WHERE idempotency_key = 'idem-50'")
    .run(iso(NOW - 5000));
  const collected = await h.reader.collect();
  const observed = collected.leases.executions.map(item => item.idempotency_key);
  assert.equal(observed.length, 50);
  assert.equal(observed.includes("idem-50"), false);

  await h.service.cycle({ trigger: "test" });
  const executionEvents = await h.store.listEvents({ kind: "task.recovery_required", limit: 200 });
  const acted = executionEvents.filter(item => /uncertain_execution_never_replayed/.test(item.reason));
  assert.equal(acted.length, 50);
  assert.equal(acted.some(item => eventDetail(item).idempotencyKey === "idem-50"), false);
});

test("071T.04 truncated execution inventory cannot produce healthy lease status", async () => {
  const h = await runtime({ executions: uncertainExecutionFixtures(51) });
  const report = await h.service.cycle({ trigger: "test" });
  const leases = report.health.subsystems.find(item => item.id === "leases");
  assert.notEqual(leases.state, "HEALTHY");
  assert.equal(leases.state, "REQUIRES_OWNER_ACTION");
  assert.equal(report.operational.leases.state, "unavailable");
});

test("071T.05 execution inventory truncation persists a durable event", async () => {
  const h = await runtime({ executions: uncertainExecutionFixtures(51) });
  await h.service.cycle({ trigger: "test" });
  const event = (await h.store.listEvents({ kind: "execution.inventory_incomplete" }))[0];
  assert.ok(event, "execution inventory truncation must be durable");
  const detail = eventDetail(event);
  assert.equal(detail.scope, "execution_inventory");
  assert.equal(detail.failureReason, "execution_inventory_truncated");
  assert.match(detail.source, /habitat_ax_workforce_executions/);
  assert.equal(detail.observedAt, iso(NOW));
  assert.equal(detail.limit, 50);
  assert.equal(detail.truncated, true);
  assert.equal(detail.executionInventoryComplete, false);
  assert.equal(detail.uncertainExecutions, 50);
});

test("071T.06 execution inventory truncation persists an owner-required decision", async () => {
  const h = await runtime({ executions: uncertainExecutionFixtures(51) });
  await h.service.cycle({ trigger: "test" });
  const decision = (await h.store.listDecisions({ limit: 200 })).find(item => item.taskId === "execution-inventory");
  assert.ok(decision);
  assert.equal(decision.decision, "recovery_required");
  assert.equal(decision.requiresOwner, true);
  assert.equal(decision.applied, false);
  assert.equal(decision.reason, "execution_inventory_truncated");
});

test("071T.07 execution inventory truncation persists one owner inbox alert", async () => {
  const h = await runtime({ executions: uncertainExecutionFixtures(51) });
  await h.service.cycle({ trigger: "test" });
  const alerts = h.alerts.filter(item => item.title === "Execution inventory requires owner attention");
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].requiresOwner, true);
  assert.equal(alerts[0].subsystem, "leases");
  assert.match(alerts[0].fingerprint, /^execution_inventory_/);
  const raised = await h.store.listEvents({ kind: "notification.raised", limit: 200 });
  assert.ok(raised.some(item => JSON.parse(item.detail || "{}").fingerprint === alerts[0].fingerprint));
});

test("071T.08 repeated cycles deduplicate the execution inventory alert", async () => {
  const h = await runtime({ executions: uncertainExecutionFixtures(51) });
  await h.service.cycle({ trigger: "first" });
  const first = h.alerts.filter(item => item.title === "Execution inventory requires owner attention");
  assert.equal(first.length, 1);
  await h.service.cycle({ trigger: "second" });
  const second = h.alerts.filter(item => item.title === "Execution inventory requires owner attention");
  assert.equal(second.length, 1);
  const suppressed = await h.store.listEvents({ kind: "notification.suppressed", limit: 200 });
  assert.ok(suppressed.some(item => JSON.parse(item.detail || "{}").fingerprint === first[0].fingerprint));
});

test("071T.09 failed execution queries stay unavailable and owner-visible", async () => {
  const h = await runtime({
    readerQuery: base => async (sql, params = []) => {
      if (/habitat_ax_workforce_executions/i.test(sql)) throw new Error("execution ledger unavailable");
      return base(sql, params);
    }
  });
  const report = await h.service.cycle({ trigger: "test" });
  assert.equal(report.operational.leases.state, "unavailable");
  assert.equal(report.health.subsystems.find(item => item.id === "leases").state, "UNAVAILABLE");
  const event = (await h.store.listEvents({ kind: "execution.inventory_incomplete" }))[0];
  assert.ok(event);
  assert.equal(eventDetail(event).failureReason, "execution_query_unavailable");
  assert.ok((await h.store.listDecisions({ limit: 200 })).some(item => item.taskId === "execution-inventory" && item.reason === "execution_query_unavailable"));
  assert.ok(h.alerts.some(item => item.title === "Execution inventory requires owner attention"));
});

test("071T.10 no uncertain execution is replayed, released or modified", async () => {
  const h = await runtime({ executions: uncertainExecutionFixtures(51) });
  const before = JSON.parse(JSON.stringify(h.db.prepare("SELECT idempotency_key, state, result_json, lease_id FROM habitat_ax_workforce_executions ORDER BY idempotency_key").all()));
  const report = await h.service.cycle({ trigger: "test" });
  const after = JSON.parse(JSON.stringify(h.db.prepare("SELECT idempotency_key, state, result_json, lease_id FROM habitat_ax_workforce_executions ORDER BY idempotency_key").all()));
  assert.deepEqual(after, before);
  assert.equal(after.length, 51);
  assert.equal(after.every(row => row.state === "uncertain"), true);
  assert.equal(report.counters.leasesRecovered, 0);
});

test("071U.01 reader completeness signals are required before lease health is HEALTHY", async () => {
  const h = await runtime();
  const collected = await h.reader.collect();
  assert.equal(collected.leases.signals.checked, true);
  assert.equal(collected.leases.signals.inventoryComplete, true);
  assert.equal(collected.leases.signals.executionInventoryComplete, true);
  const leasesState = signals => evaluateSubsystemHealth({ ...baseSignals(), leases: signals }, { now: NOW })
    .subsystems.find(item => item.id === "leases");

  assert.equal(leasesState(collected.leases.signals).state, "HEALTHY");

  const missingLease = leasesState({ ...collected.leases.signals, inventoryComplete: undefined });
  assert.equal(missingLease.state, "UNKNOWN");
  assert.equal(missingLease.reason, "lease_inventory_completeness_missing");

  const incompleteLease = leasesState({ ...collected.leases.signals, inventoryComplete: false });
  assert.equal(incompleteLease.state, "UNAVAILABLE");
  assert.equal(incompleteLease.reason, "lease_inventory_truncated");

  const missingExecution = leasesState({ ...collected.leases.signals, executionInventoryComplete: undefined });
  assert.equal(missingExecution.state, "UNKNOWN");
  assert.equal(missingExecution.reason, "execution_inventory_completeness_missing");

  const incompleteExecution = leasesState({ ...collected.leases.signals, executionInventoryComplete: false });
  assert.equal(incompleteExecution.state, "UNAVAILABLE");
  assert.equal(incompleteExecution.reason, "execution_inventory_truncated");
});
