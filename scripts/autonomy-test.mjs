#!/usr/bin/env node
/**
 * Local autonomy test.
 *
 * This is a deliberately small, owner-runnable proof that the supervisor autonomy gates work against
 * the real SQLite-backed repositories. It covers the behaviours an owner needs to see before trusting
 * a level:
 *
 *   - OBSERVE (level 0) records a decision but does not release an expired lease;
 *   - only the owner can raise autonomy; the supervisor cannot raise itself;
 *   - SAFE_RECOVERY (level 1) releases exactly one expired lease and never repeats it;
 *   - uncertain executions remain owner-action and are never modified;
 *   - a bounded execution inventory cannot hide a 51st uncertain row;
 *   - an emergency stop prevents recovery.
 *
 * It uses in-memory `node:sqlite`, the real supervisor/workforce/mission repositories, and a local
 * notification collector. It does not deploy, restart, migrate, write D1, submit or tick a mission,
 * enable the scheduler, call a provider, send an external notification, or touch production.
 *
 *   node scripts/autonomy-test.mjs
 *   node scripts/autonomy-test.mjs --json
 */

import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createWorkforceRepository } from "../d1-workforce-repository.mjs";
import { createWorkforceV1Repository } from "../d1-workforce-v1-repository.mjs";
import { createQuerySupervisorRepository } from "../ax-supervisor-repository.mjs";
import { createSupervisorService } from "../ax-supervisor-service.mjs";
import { createDurableLeaseRecovery, createOperationalSignalReader } from "../ax-supervisor-operational-reader.mjs";

const ROOT = process.cwd();
const REPORT_DIR = path.join(ROOT, ".scratch", "autonomy-test");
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

function healthySignals() {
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

async function harness({ leases = [], executions = [], assignments = [], controls = { state: "running" }, readerQuery = null } = {}) {
  const db = new DatabaseSync(":memory:");
  const query = sqliteQuery(db);
  const missionStore = createMissionRepository({ query, now: () => iso(NOW) });
  const workforce = createWorkforceV1Repository({ query, now: () => iso(NOW) });
  const assignmentsRepository = createWorkforceRepository({ query, now: () => iso(NOW) });
  const store = createQuerySupervisorRepository({ query, now: () => iso(NOW) });
  await missionStore.initialize();
  await workforce.initialize();
  await assignmentsRepository.initialize();
  await store.initialize();

  db.exec("CREATE TABLE habitat_ax_access_requests (id TEXT PRIMARY KEY, kind TEXT, status TEXT, updated_at TEXT)");
  db.exec("CREATE TABLE habitat_ax_tick_runs (run_id TEXT PRIMARY KEY, lane TEXT, owner TEXT, started_at TEXT, finished_at TEXT, outcome TEXT, stage TEXT, code TEXT, detail TEXT)");
  db.exec("CREATE TABLE habitat_ax_scheduler_state (id TEXT PRIMARY KEY, enabled INTEGER, interval_ms INTEGER, consecutive_failures INTEGER, lock_owner TEXT, lock_expires_at TEXT)");
  db.exec("CREATE TABLE habitat_paired_devices (device_id TEXT PRIMARY KEY, last_seen_at TEXT, revoked_at TEXT)");

  await workforce.saveWorker({
    id: "worker-a", label: "autonomy-test", specialty: "engineering",
    capabilities: [], maxConcurrent: 1, accepting: true, state: "online",
    revision: 1, registeredAt: iso(NOW - 60_000), heartbeatAt: iso(NOW - 1000)
  });

  for (const lease of leases) {
    db.prepare("INSERT INTO habitat_ax_workforce_leases (lease_id, task_id, mission_id, worker_id, state, attempt, acquired_at, expires_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}')")
      .run(lease.leaseId, lease.taskId, lease.missionId, lease.workerId, lease.state || "active", lease.attempt || 1, lease.acquiredAt || iso(NOW - 60_000), lease.expiresAt);
  }
  for (const execution of executions) {
    db.prepare("INSERT INTO habitat_ax_workforce_executions (idempotency_key, mission_id, task_id, worker_id, lease_id, attempt, state, result_json, started_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, '{}', ?, ?)")
      .run(execution.idempotencyKey, execution.missionId, execution.taskId, execution.workerId, execution.leaseId || null, execution.state || "uncertain", iso(NOW - 60_000), iso(NOW - 1000));
  }
  for (const assignment of assignments) {
    await assignmentsRepository.saveAssignment({ assignedAt: iso(NOW - 60_000), ...assignment });
  }

  const reader = createOperationalSignalReader({
    query: typeof readerQuery === "function" ? readerQuery(query) : query,
    now: () => iso(NOW)
  });
  const leaseRecovery = createDurableLeaseRecovery({ query, now: () => iso(NOW) });
  const alerts = [];
  const makeService = ({ failDecisionWrites = false } = {}) => {
    const repository = failDecisionWrites
      ? { ...store, appendDecision: async () => { throw new Error("supervisor decision store unavailable"); } }
      : store;
    return createSupervisorService({
      repository,
      collectSignals: async () => healthySignals(),
      collectOperational: () => reader.collect(),
      leaseRecovery,
      listTasks: async () => ({ ok: true, tasks: [] }),
      controls: { snapshot: async () => controls },
      allowedActions: ["requeue_expired_lease"],
      notify: async alert => { alerts.push(alert); return { ok: true }; },
      now: () => new Date(NOW),
      log: quiet
    });
  };
  const service = makeService();
  return { db, query, store, assignmentsRepository, reader, leaseRecovery, service, makeService, alerts };
}

function expiredLease() {
  return {
    leaseId: "lease-autonomy", taskId: "task-autonomy", missionId: "msn_autonomy",
    workerId: "worker-a", expiresAt: iso(NOW - 60_000)
  };
}

function uncertainExecutions(count) {
  return Array.from({ length: count }, (_, index) => ({
    idempotencyKey: "idem-" + index,
    missionId: "msn_overflow",
    taskId: "task-" + index,
    workerId: "worker-a",
    leaseId: "lease-" + index
  }));
}

async function main() {
  const results = [];
  const check = async (name, fn) => {
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail: detail ?? null });
      console.log("PASS " + name);
    } catch (error) {
      results.push({ name, ok: false, error: String(error?.message || error).slice(0, 300) });
      console.log("FAIL " + name + " — " + String(error?.message || error).slice(0, 300));
    }
  };

  await check("level 0 OBSERVE records but does not recover an expired lease", async () => {
    const h = await harness({ leases: [expiredLease()] });
    const report = await h.service.cycle({ trigger: "autonomy-test-observe" });
    assert.equal(report.counters.leasesRecovered, 0);
    assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-autonomy'").get().state, "active");
    const decision = (await h.store.listDecisions({ limit: 200 })).find(item => item.taskId === "task-autonomy");
    assert.ok(decision, "observe pass must record a decision");
    assert.equal(decision.applied, false);
    assert.match(String(decision.reason), /observe_only/);
    const finished = await h.store.listEvents({ kind: "cycle.finished", limit: 20 });
    assert.ok(finished.some(item => item.cycleId === report.cycleId), "the cycle outcome must be durable");
    h.db.close();
    return { recovered: report.counters.leasesRecovered, decision: decision.reason, cycleEvent: finished.length };
  });

  await check("the owner-alone raise gate refuses the supervisor and accepts the owner", async () => {
    const h = await harness();
    const denied = await h.service.setAutonomyLevel({ level: 3, by: "ax" });
    assert.equal(denied.ok, false);
    assert.match(String(denied.code), /owner_required/);
    const allowed = await h.service.setAutonomyLevel({ level: 1, by: "owner" });
    assert.equal(allowed.ok, true);
    assert.equal((await h.service.getState()).autonomyLevel, 1);
    const changed = await h.store.listEvents({ kind: "autonomy.changed", limit: 20 });
    assert.ok(changed.some(item => item.newState === "SAFE_RECOVERY"), "the owner decision must be durable");
    h.db.close();
    return { denied: denied.code, level: 1, durableChanges: changed.length };
  });

  await check("level 1 SAFE_RECOVERY releases only the eligible expired lease and preserves unrelated work", async () => {
    const h = await harness({
      leases: [
        expiredLease(),
        { leaseId: "lease-protected", taskId: "task-protected", missionId: "msn_protected", workerId: "worker-c", expiresAt: iso(NOW + 60_000) }
      ],
      assignments: [{ id: "asg_autonomy_unrelated", taskId: "task-unrelated", agentId: "worker-c", state: "active" }]
    });
    await h.service.setAutonomyLevel({ level: 1, by: "owner" });
    const assignmentBefore = JSON.stringify(h.db.prepare("SELECT id, task_id, agent_id, state, attempts, updated_at FROM habitat_ax_worker_assignments WHERE id = 'asg_autonomy_unrelated'").get());
    const foreign = await h.leaseRecovery.releaseExpired({ leaseId: "lease-protected", workerId: "worker-b" });
    assert.equal(foreign.ok, false, "a lease must only be released by its observed owner");
    assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-protected'").get().state, "active");

    const first = await h.service.cycle({ trigger: "autonomy-test-recover" });
    assert.equal(first.counters.leasesRecovered, 1);
    assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-autonomy'").get().state, "expired");
    assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-protected'").get().state, "active");
    const assignmentAfter = JSON.stringify(h.db.prepare("SELECT id, task_id, agent_id, state, attempts, updated_at FROM habitat_ax_worker_assignments WHERE id = 'asg_autonomy_unrelated'").get());
    assert.equal(assignmentAfter, assignmentBefore, "an unrelated durable assignment must not change");

    const second = await h.service.cycle({ trigger: "autonomy-test-recover-again" });
    assert.equal(second.counters.leasesRecovered, 0, "a released lease must never be recovered twice");
    const decision = (await h.store.listDecisions({ limit: 200 })).find(item => item.taskId === "task-autonomy");
    assert.ok(decision);
    assert.equal(decision.applied, true);
    assert.match(String(decision.verification), /verified_from_durable_storage/);
    const verified = await h.store.listEvents({ kind: "recovery.verified", limit: 20 });
    assert.ok(verified.some(item => JSON.parse(item.detail || "{}").leaseId === "lease-autonomy"));
    h.db.close();
    return { first: first.counters.leasesRecovered, second: second.counters.leasesRecovered, verification: decision.verification };
  });

  await check("uncertain executions stay owner-action and are never modified", async () => {
    const h = await harness({ executions: uncertainExecutions(1) });
    const before = JSON.stringify(h.db.prepare("SELECT idempotency_key, state, result_json, lease_id FROM habitat_ax_workforce_executions ORDER BY idempotency_key").all());
    const report = await h.service.cycle({ trigger: "autonomy-test-uncertain" });
    const leases = report.health.subsystems.find(item => item.id === "leases");
    assert.equal(leases.state, "REQUIRES_OWNER_ACTION");
    assert.equal(report.counters.leasesRecovered, 0);
    assert.ok(h.alerts.some(item => /uncertain_execution_never_replayed/.test(item.reason)));
    const events = await h.store.listEvents({ kind: "task.recovery_required", limit: 200 });
    assert.ok(events.some(item => JSON.parse(item.detail || "{}").idempotencyKey === "idem-0"), "the uncertain execution must be durable owner-action evidence");
    const after = JSON.stringify(h.db.prepare("SELECT idempotency_key, state, result_json, lease_id FROM habitat_ax_workforce_executions ORDER BY idempotency_key").all());
    assert.equal(after, before);
    h.db.close();
    return { health: leases.state, alerts: h.alerts.length, durableEvents: events.length };
  });

  await check("a 51st uncertain execution escalates once, deduplicates owner alerts and is never acted on", async () => {
    const h = await harness({ executions: uncertainExecutions(51) });
    h.db.prepare("UPDATE habitat_ax_workforce_executions SET updated_at = ? WHERE idempotency_key = 'idem-50'").run(iso(NOW - 5000));
    const before = JSON.stringify(h.db.prepare("SELECT idempotency_key, state, result_json, lease_id FROM habitat_ax_workforce_executions ORDER BY idempotency_key").all());
    const probe = await h.reader.collect();
    assert.equal(probe.leases.executions.length, 50);
    assert.equal(probe.leases.executions.some(item => item.idempotency_key === "idem-50"), false, "the overflow probe row must never be returned");

    const report = await h.service.cycle({ trigger: "autonomy-test-overflow" });
    assert.equal(report.operational.leases.state, "unavailable");
    assert.notEqual(report.health.subsystems.find(item => item.id === "leases").state, "HEALTHY");
    const event = (await h.store.listEvents({ kind: "execution.inventory_incomplete" }))[0];
    assert.ok(event, "overflow must persist a durable event");
    const detail = JSON.parse(event.detail || "{}");
    assert.equal(detail.truncated, true);
    assert.equal(detail.limit, 50);
    assert.ok((await h.store.listDecisions({ limit: 200 })).some(item => item.taskId === "execution-inventory" && item.requiresOwner === true));
    const firstAlerts = h.alerts.filter(item => item.title === "Execution inventory requires owner attention");
    assert.equal(firstAlerts.length, 1);
    const fingerprint = firstAlerts[0].fingerprint;
    const acted = (await h.store.listEvents({ kind: "task.recovery_required", limit: 200 }))
      .filter(item => /uncertain_execution_never_replayed/.test(item.reason));
    assert.equal(acted.length, 50);
    assert.equal(acted.some(item => JSON.parse(item.detail || "{}").idempotencyKey === "idem-50"), false);

    await h.service.cycle({ trigger: "autonomy-test-overflow-again" });
    const secondAlerts = h.alerts.filter(item => item.title === "Execution inventory requires owner attention");
    assert.equal(secondAlerts.length, 1, "the same owner alert must not be delivered twice");
    const raised = (await h.store.listEvents({ kind: "notification.raised", limit: 200 }))
      .filter(item => JSON.parse(item.detail || "{}").fingerprint === fingerprint);
    assert.equal(raised.length, 1);
    const suppressed = (await h.store.listEvents({ kind: "notification.suppressed", limit: 200 }))
      .filter(item => JSON.parse(item.detail || "{}").fingerprint === fingerprint);
    assert.ok(suppressed.length >= 1);

    const after = JSON.stringify(h.db.prepare("SELECT idempotency_key, state, result_json, lease_id FROM habitat_ax_workforce_executions ORDER BY idempotency_key").all());
    assert.equal(after, before);
    assert.equal(h.db.prepare("SELECT COUNT(*) AS total FROM habitat_ax_workforce_executions").get().total, 51);
    h.db.close();
    return { state: report.operational.leases.state, limit: detail.limit, rows: 51, alerts: secondAlerts.length, suppressed: suppressed.length };
  });

  await check("an emergency stop prevents recovery", async () => {
    const h = await harness({ leases: [expiredLease()], controls: { state: "stopped" } });
    await h.service.setAutonomyLevel({ level: 1, by: "owner" });
    const report = await h.service.cycle({ trigger: "autonomy-test-stop" });
    assert.equal(report.emergencyStop, true);
    assert.equal(report.counters.leasesRecovered, 0);
    assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-autonomy'").get().state, "active");
    const decisions = await h.store.listDecisions({ limit: 200 });
    assert.ok(decisions.some(item => item.taskId === "task-autonomy" && /emergency_stop/.test(String(item.reason))));
    const refused = await h.store.listEvents({ kind: "recovery.refused", limit: 200 });
    assert.ok(refused.some(item => item.reason === "emergency_stop"));
    h.db.close();
    return { emergencyStop: true, recovered: report.counters.leasesRecovered };
  });

  await check("failed decision persistence refuses recovery and says so", async () => {
    const h = await harness({ leases: [expiredLease()] });
    await h.service.setAutonomyLevel({ level: 1, by: "owner" });
    const failing = h.makeService({ failDecisionWrites: true });
    const report = await failing.cycle({ trigger: "autonomy-test-persist-failure" });
    assert.equal(report.counters.leasesRecovered, 0);
    assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-autonomy'").get().state, "active");
    const refused = await h.store.listEvents({ kind: "recovery.refused", limit: 200 });
    assert.ok(refused.some(item => item.reason === "decision_not_persisted"));
    h.db.close();
    return { recovered: report.counters.leasesRecovered, event: "decision_not_persisted" };
  });

  await check("unavailable lease observations stay non-healthy and recover nothing", async () => {
    const h = await harness({
      leases: [expiredLease()],
      readerQuery: base => async (sql, params = []) => {
        if (/habitat_ax_workforce_leases/i.test(sql)) throw new Error("lease ledger unavailable");
        return base(sql, params);
      }
    });
    await h.service.setAutonomyLevel({ level: 1, by: "owner" });
    const report = await h.service.cycle({ trigger: "autonomy-test-unavailable" });
    assert.equal(report.operational.leases.state, "unavailable");
    assert.equal(report.health.subsystems.find(item => item.id === "leases").state, "UNAVAILABLE");
    assert.equal(report.counters.leasesRecovered, 0);
    assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-autonomy'").get().state, "active");
    h.db.close();
    return { operational: report.operational.leases.state, recovered: report.counters.leasesRecovered };
  });

  await check("a restarted service cannot repeat a durable recovery", async () => {
    const h = await harness({ leases: [expiredLease()] });
    await h.service.setAutonomyLevel({ level: 1, by: "owner" });
    const first = await h.service.cycle({ trigger: "autonomy-test-restart-first" });
    assert.equal(first.counters.leasesRecovered, 1);
    const restarted = h.makeService();
    const second = await restarted.cycle({ trigger: "autonomy-test-restart-second" });
    assert.equal(second.counters.leasesRecovered, 0);
    const verified = (await h.store.listEvents({ kind: "recovery.verified", limit: 200 }))
      .filter(item => JSON.parse(item.detail || "{}").leaseId === "lease-autonomy");
    assert.equal(verified.length, 1);
    assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-autonomy'").get().state, "expired");
    h.db.close();
    return { first: first.counters.leasesRecovered, second: second.counters.leasesRecovered, durableVerified: verified.length };
  });

  await check("an aborted shutdown request performs no recovery", async () => {
    const h = await harness({ leases: [expiredLease()] });
    await h.service.setAutonomyLevel({ level: 1, by: "owner" });
    const controller = new AbortController();
    controller.abort();
    const report = await h.service.cycle({ trigger: "autonomy-test-abort", signal: controller.signal });
    assert.equal(report.ok, false);
    assert.equal(report.code, "cycle_aborted");
    assert.equal(h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE lease_id = 'lease-autonomy'").get().state, "active");
    h.db.close();
    return { code: report.code, recovered: 0 };
  });

  const passed = results.filter(item => item.ok).length;
  const failed = results.length - passed;
  const report = {
    generatedAt: new Date().toISOString(),
    environment: "local-sqlite-in-memory",
    autonomyLevelsTested: [0, 1],
    checks: results,
    totals: { checks: results.length, passed, failed },
    boundaries: [
      "no deployment or restart",
      "no D1 migration or live D1 write",
      "no mission submission or scheduler tick",
      "no scheduler activation or autonomy persistence outside the test database",
      "no provider or external notification",
      "no purchase, publish or customer contact"
    ]
  };

  console.log("\n" + passed + "/" + results.length + " autonomy checks passed, " + failed + " failed");
  if (process.argv.includes("--json")) console.log(JSON.stringify(report, null, 2));

  await mkdir(REPORT_DIR, { recursive: true });
  const reportPath = path.join(REPORT_DIR, "report.json");
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log("report: " + path.relative(ROOT, reportPath));
  process.exitCode = failed ? 1 : 0;
}

main().catch(error => {
  console.error("AUTONOMY_TEST_FAILED", String(error?.message || error));
  process.exitCode = 1;
});
