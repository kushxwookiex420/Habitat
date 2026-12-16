import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createWorkforceRuntime, workforceConfiguration, inspectWorkforceSchema } from "../ax-workforce-runtime.mjs";
import { createWorkforceRepository } from "../d1-workforce-repository.mjs";
import { createWorkforceV1Repository } from "../d1-workforce-v1-repository.mjs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createDurableWorkforce } from "../ax-durable-workforce.mjs";
import { createMissionService } from "../mission-runtime.mjs";
import { createSchedulerService } from "../ax-scheduler.mjs";
import { createMemorySchedulerRepository } from "../ax-scheduler-repository.mjs";
import { createImprovementMonitor } from "../ax-improvement.mjs";
import { buildSystemStatus } from "../system-status.mjs";
import { summarizeWorkforce } from "../ax-workforce-status.mjs";
import { runningControls } from "./helpers/running-controls.mjs";
import { applyMissionTransitionMigration } from "./helpers/mission-transition-fixture.mjs";

const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const now = () => new Date(NOW).toISOString();
const quiet = { error() {}, warn() {}, log() {} };
const CREDENTIALS = { CLOUDFLARE_ACCOUNT_ID: "acct", HABITAT_D1_DATABASE_ID: "db", HABITAT_D1_API_TOKEN: "token" };

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
}

function finding() {
  return {
    id: "imp:execution_blocked:runtime01",
    kind: "execution_blocked",
    subject: "nexus-executor",
    title: "No executor is mounted",
    evidence: ["execution.configured=false"]
  };
}

const EXECUTORS = {
  "habitat-planner": async () => ({
    result: { status: "completed", evidence: ["patch.diff"], changedFiles: ["a.mjs"], tests: { ran: 2, passed: 2, failed: 0 }, costCents: null }
  }),
  "habitat-verifier": async () => ({ ok: true, evidence: ["independent rerun 2/2"], tests: { ran: 2, passed: 2, failed: 0 } })
};

async function preparedDatabase() {
  const db = new DatabaseSync(":memory:");
  const query = queryFrom(db);
  await createWorkforceRepository({ query, now }).initialize();
  // Migration 0011 is an operator-applied prerequisite for the workforce mission service.
  await createMissionRepository({ query, now }).initialize();
  applyMissionTransitionMigration(db);
  return { db, query };
}

/** A real lease repository with one deterministic failure injected into registration. */
function leaseRepositoryWith(query, { throwOnGet = null, failOnSave = null } = {}) {
  const base = createWorkforceV1Repository({ query, now });
  let saved = 0;
  return {
    repository: {
      ...base,
      async getWorker(id) {
        if (id === throwOnGet) throw new Error("simulated worker read failure");
        return base.getWorker(id);
      },
      async saveWorker(worker) {
        if (worker.id === failOnSave) throw new Error("simulated worker save failure");
        const result = await base.saveWorker(worker);
        saved += 1;
        return result;
      }
    },
    saved: () => saved
  };
}

function captureLog() {
  const lines = [];
  return {
    lines,
    log: {
      log: (...args) => lines.push(args.join(" ")),
      warn: (...args) => lines.push(args.join(" ")),
      error: (...args) => lines.push(args.join(" "))
    }
  };
}

test("the heartbeat loop can be deferred so the server starts it only after sealing retries", async () => {
  const { query } = await preparedDatabase();
  await createWorkforceV1Repository({ query, now }).initialize();
  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS },
    query,
    log: quiet,
    startHeartbeatOnInitialize: false,
    workerHeartbeatIntervalMs: 60_000
  });
  const status = await runtime.initialize();
  assert.equal(status.state, "initialized");
  // Deferred: no loop ran during initialisation. The server calls this after sealing the retry wrapper.
  assert.equal(runtime.startHeartbeat(), true);
  runtime.shutdown();
});

test("the flag is off by default and touches no database", async () => {
  const configuration = workforceConfiguration({ env: {} });
  assert.equal(configuration.enabled, false);
  assert.equal(configuration.configured, false);
  assert.equal(configuration.nexusRuntimeEnabled, false);

  let calls = 0;
  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: {},
    query: async () => { calls += 1; return []; },
    log: quiet
  });
  const status = await runtime.initialize();
  assert.equal(status.state, "disabled");
  assert.equal(status.enabled, false);
  assert.equal(status.initialized, false);
  assert.equal(calls, 0, "no query ran while disabled");
  assert.equal((await runtime.intake(finding())).code, "workforce_disabled");
  assert.equal((await runtime.run()).code, "workforce_disabled");
});

test("enabling the workforce does not enable the NEXUS runtime", async () => {
  const runtime = createWorkforceRuntime({
    controls: runningControls(), env: { HABITAT_WORKFORCE_ENABLED: "true", NEXUS_RUNTIME_ENABLED: "false", ...CREDENTIALS }, query: async () => ({}), log: quiet });
  const status = await runtime.initialize();
  assert.equal(status.enabled, true);
  assert.equal(status.nexusRuntimeEnabled, false);
});

test("enabled without a D1 binding refuses instead of falling back to memory", async () => {
  let calls = 0;
  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: { HABITAT_WORKFORCE_ENABLED: "true" },
    query: async () => { calls += 1; return []; },
    log: quiet
  });
  const status = await runtime.initialize();
  assert.equal(status.state, "unconfigured");
  assert.equal(status.configured, false);
  assert.equal(status.initialized, false);
  assert.equal(calls, 0);
  assert.equal((await runtime.intake(finding())).code, "workforce_unconfigured");
});

test("a missing migration 0010 is a safe refusal and the runtime creates nothing", async () => {
  const db = new DatabaseSync(":memory:");
  const query = queryFrom(db);
  const runtime = createWorkforceRuntime({
    controls: runningControls(), env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS }, query, log: quiet });
  const status = await runtime.initialize();
  assert.equal(status.state, "schema_missing");
  assert.equal(status.migration.ready, false);
  assert.equal(status.migration.appliedByRuntime, false);
  assert.deepEqual(status.migration.missing, [
    "habitat_ax_worker_adapters", "habitat_ax_workers", "habitat_ax_worker_assignments",
    "habitat_ax_worker_results", "habitat_ax_worker_audit"
  ]);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  assert.equal(tables.length, 0, "the runtime did not create the schema");
  assert.equal((await runtime.run()).code, "workforce_schema_missing");

  const schema = await inspectWorkforceSchema({ query });
  assert.equal(schema.ok, false);
});

test("with the schema present the runtime hydrates, registers its agents and reports five separate states", async () => {
  const { db, query } = await preparedDatabase();
  const runtime = createWorkforceRuntime({
    controls: runningControls(), env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS }, query, executors: EXECUTORS, log: quiet });
  const status = await runtime.initialize();
  assert.equal(status.state, "initialized");
  assert.equal(status.configured, true);
  assert.equal(status.enabled, true);
  assert.equal(status.initialized, true);
  assert.equal(status.running, false);
  assert.equal(status.verified, false);
  // Two default workforce agents plus the seven specialist agents the mounted mission service registers
  // into this same durable workforce; the count is the registry, not a wish.
  assert.equal(status.counts.agents, 9);
  assert.equal(status.migration.ready, true);
  assert.equal(status.startup.timedOut, false);
  assert.equal(status.startup.timeoutMs, 45_000);
  assert.equal(status.startup.completedStage, "mission_service_creation");
  assert.equal(runtime.missionStatus().ready, true);
  assert.ok(runtime.missionService(), "the shared mission service is mounted");
  assert.equal(runtime.missionService().status().agents, 7);
  assert.ok(Number.isFinite(status.startup.elapsedMs));
  db.close();
});

test("boot registers lease workers from the identity row without loading detail views", async () => {
  const { db, query } = await preparedDatabase();
  await createWorkforceV1Repository({ query, now }).initialize();
  let detailReads = 0;
  const wrapped = async (sql, params = []) => {
    if (/habitat_ax_workforce_executions/i.test(sql)) detailReads += 1;
    return query(sql, params);
  };
  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS },
    query: wrapped,
    executors: EXECUTORS,
    log: quiet
  });
  const status = await runtime.initialize();
  assert.equal(status.state, "initialized");
  assert.equal(status.initialized, true);
  assert.equal(status.startup.completedStage, "lease_worker_registration");
  assert.equal(detailReads, 0, "registration did not load execution history for each worker");
  const registered = await runtime.workforceV1().workers();
  assert.equal(registered.length, 9, "all agents have a lease identity");
  assert.ok(runtime.missionService(), "the shared mission service is mounted only after every worker is ready");
  runtime.shutdown();
  db.close();
});

test("a thrown lease registration error stops startup and exposes no mission service", async () => {
  const { db, query } = await preparedDatabase();
  await createWorkforceV1Repository({ query, now }).initialize();
  const { repository } = leaseRepositoryWith(query, { throwOnGet: "worker-qa" });
  const { lines, log } = captureLog();
  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS },
    query,
    leasesRepository: repository,
    executors: EXECUTORS,
    startHeartbeatOnInitialize: true,
    log
  });
  const status = await runtime.initialize();
  assert.equal(status.state, "initialization_failed");
  assert.equal(status.initialized, false);
  assert.equal(status.startup.stage, "lease_worker_registration");
  assert.equal(status.startup.timedOut, false);
  assert.match(status.lastError, /worker_lease_registration_failed:worker-qa:worker_registration_threw/);
  assert.equal(status.leases.liveness.timerRunning, false, "failed startup left no heartbeat loop");
  assert.equal(runtime.missionService(), null, "the partially initialized mission service is not exposed");
  assert.equal(runtime.missions(), null);
  assert.equal((await runtime.intake(finding())).code, "workforce_not_initialized");
  assert.doesNotMatch(lines.join("\n"), /WORKFORCE_INITIALIZED/);
  assert.doesNotMatch(lines.join("\n"), /acct|token|Bearer/);
  runtime.shutdown();
  db.close();
});

test("an unsuccessful lease registration result stops startup before initialized", async () => {
  const { db, query } = await preparedDatabase();
  await createWorkforceV1Repository({ query, now }).initialize();
  const { repository } = leaseRepositoryWith(query, { failOnSave: "worker-qa" });
  const { lines, log } = captureLog();
  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS },
    query,
    leasesRepository: repository,
    executors: EXECUTORS,
    log
  });
  const status = await runtime.initialize();
  assert.equal(status.state, "initialization_failed");
  assert.equal(status.initialized, false);
  assert.match(status.lastError, /worker_lease_registration_failed:worker-qa:workforce_storage_unavailable/);
  assert.equal(runtime.missionService(), null);
  assert.doesNotMatch(lines.join("\n"), /WORKFORCE_INITIALIZED/);
  runtime.shutdown();
  db.close();
});

test("a partial lease registration followed by failure still stops startup", async () => {
  const { db, query } = await preparedDatabase();
  await createWorkforceV1Repository({ query, now }).initialize();
  // worker-verifier is last in the registry, so earlier workers are persisted before this failure.
  const { repository, saved } = leaseRepositoryWith(query, { failOnSave: "worker-verifier" });
  const { lines, log } = captureLog();
  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS },
    query,
    leasesRepository: repository,
    executors: EXECUTORS,
    log
  });
  const status = await runtime.initialize();
  assert.equal(status.state, "initialization_failed");
  assert.equal(status.initialized, false);
  assert.ok(saved() > 0, "at least one identity was persisted before the required failure");
  assert.ok(saved() < 9, "the failed worker was not counted as registered");
  assert.match(status.lastError, /worker_lease_registration_failed:worker-verifier:workforce_storage_unavailable/);
  assert.equal(runtime.missionService(), null);
  assert.equal(status.leases.liveness.timerRunning, false);
  assert.doesNotMatch(lines.join("\n"), /WORKFORCE_INITIALIZED/);
  runtime.shutdown();
  db.close();
});

test("mission startup writes one row per agent and stays inside the startup window under D1 latency", async () => {
  const db = new DatabaseSync(":memory:");
  const base = queryFrom(db);
  await createWorkforceRepository({ query: base, now }).initialize();
  await createMissionRepository({ query: base, now }).initialize();
  applyMissionTransitionMigration(db);
  let agentWrites = 0;
  // Deterministic D1 latency. Before the fix each registration rewrote the whole registry, so seven
  // agents produced 42 writes and the mission service exceeded the startup budget.
  const delayed = async (sql, params = []) => {
    if (/INSERT INTO habitat_ax_workers/i.test(sql)) agentWrites += 1;
    await new Promise(resolve => setTimeout(resolve, 20));
    return base(sql, params);
  };
  const workforce = createDurableWorkforce({
    repository: createWorkforceRepository({ query: delayed, now }),
    adapters: [],
    now,
    log: quiet
  });
  await workforce.hydrate();
  agentWrites = 0;
  const started = Date.now();
  const service = await createMissionService({
    workforce,
    query: delayed,
    env: {},
    probeArtifacts: async () => {},
    now,
    log: quiet
  });
  const elapsed = Date.now() - started;
  assert.equal(service.status().agents, 7);
  assert.equal(agentWrites, 7, "each agent is persisted once, not by rewriting the whole registry");
  assert.ok(elapsed < 900, "mission startup stayed bounded with 20 ms added to every D1 call: " + elapsed + " ms");
  service.shutdown();
  db.close();
});

test("a required mission-stage timeout stops the workforce instead of reporting initialized", async () => {
  const { db, query } = await preparedDatabase();
  await createWorkforceV1Repository({ query, now }).initialize();
  const lines = [];
  const log = {
    log: (...args) => lines.push(args.join(" ")),
    warn: (...args) => lines.push(args.join(" ")),
    error: (...args) => lines.push(args.join(" "))
  };
  const hanging = async (sql, params = []) => {
    if (Array.isArray(params) && params.includes("habitat_ax_missions")) return new Promise(() => {});
    return query(sql, params);
  };
  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS },
    query: hanging,
    startupTimeoutMs: 1_200,
    log
  });
  const started = Date.now();
  const status = await runtime.initialize();
  assert.ok(Date.now() - started < 3_000, "initialization returned at its bound");
  assert.equal(status.state, "initialization_failed");
  assert.equal(status.initialized, false);
  assert.equal(runtime.missionStatus().ready, false);
  assert.equal(status.startup.stage, "mission_service_creation");
  assert.equal(status.startup.timedOut, true);
  assert.match(status.lastError, /startup_stage_timeout:mission_service_creation/);
  assert.match(runtime.missionStatus().error, /startup_stage_timeout:mission_service_creation/);
  assert.equal(runtime.missions(), null);
  assert.equal((await runtime.intake(finding())).code, "workforce_not_initialized");
  assert.doesNotMatch(lines.join("\n"), /WORKFORCE_INITIALIZED/);
  assert.doesNotMatch(lines.join("\n"), /acct|token|Bearer/);
  runtime.shutdown();
  db.close();
});

test("an in-flight assignment is recovered after a restart and completed to approval-required", async () => {
  const { db, query } = await preparedDatabase();
  const first = createWorkforceRuntime({
    controls: runningControls(), env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS }, query, executors: EXECUTORS, log: quiet });
  await first.initialize();
  const intake = await first.intake(finding());
  assert.equal(intake.ok, true);
  assert.equal(intake.agentId, "coder.workforce");

  // New process over the same store: nothing is shared but the database.
  const second = createWorkforceRuntime({
    controls: runningControls(), env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS }, query, executors: EXECUTORS, log: quiet });
  const recovered = await second.initialize();
  assert.equal(recovered.recoveredAssignments, 1, "the active assignment came back");
  assert.equal(recovered.counts.active, 1);

  const run = await second.run();
  assert.equal(run.verified, 1);
  const status = second.status();
  assert.equal(status.state, "running");
  assert.equal(status.running, true);
  assert.equal(status.verified, true);
  assert.deepEqual(status.counts.verified, 1);
  assert.equal(status.counts.approvalRequired, 1, "verification is not approval");
  db.close();
});

test("the scheduler coordinates a finding through the runtime, with no manual step", async () => {
  const { db, query } = await preparedDatabase();
  const runtime = createWorkforceRuntime({
    controls: runningControls(), env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS }, query, executors: EXECUTORS, log: quiet });
  await runtime.initialize();
  const broken = {
    components: {
      workers: { execution: { configured: false, state: "unavailable", detail: "No executor is mounted." }, items: [], counts: {} },
      storage: { taskRepositoryReady: true, dispatchLeaseReady: true },
      device: { paired: 0, recentlySeen: false }
    },
    requiredConfiguration: { missing: [] }
  };
  const monitor = createImprovementMonitor({ readSignals: async () => ({ systemStatus: broken }), now: () => NOW });
  const service = createSchedulerService({
  controls: runningControls(),
    ticks: createMemorySchedulerRepository(),
    now,
    nowMs: () => NOW,
    log: quiet,
    improvement: () => monitor.check(),
    workforceIntake: runtime.intake,
    workforceRunner: runtime.run
  });

  const tick = await service.tick({ trigger: "cron" });
  assert.equal(tick.workforce.tasks.length, 1);
  assert.equal(tick.workforce.run.verified, 1);
  const status = runtime.status();
  assert.equal(status.initialized, true);
  assert.equal(status.running, true);
  assert.equal(status.verified, true);
  assert.equal(status.counts.results, 1);
  assert.equal(status.lastError, null);
  db.close();
});

test("an executor failure is bounded and never becomes a verified result", async () => {
  const { db, query } = await preparedDatabase();
  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS },
    query,
    executors: { "habitat-planner": async () => { throw new Error("provider 503"); } },
    log: quiet
  });
  await runtime.initialize();
  await runtime.intake(finding());
  const first = await runtime.run();
  assert.equal(first.retried, 1);
  await runtime.run();
  const status = runtime.status();
  assert.equal(status.verified, false);
  assert.equal(status.counts.results, 0);
  assert.equal(status.counts.active, 0, "the assignment is exhausted, not left invisible");
  db.close();
});

test("an unavailable worker is skipped rather than executed or silently dropped", async () => {
  const { db, query } = await preparedDatabase();
  const runtime = createWorkforceRuntime({
    controls: runningControls(), env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS }, query, executors: EXECUTORS, log: quiet });
  await runtime.initialize();
  await runtime.intake(finding());
  // Mark the worker unhealthy through a second durable view over the same store.
  const repository = createWorkforceRepository({ query, now });
  const agents = await repository.listAgents();
  const coder = agents.find(agent => agent.id === "coder.workforce");
  await repository.saveAgent({ ...coder, health: { status: "unavailable", checkedAt: now() } });
  const restarted = createWorkforceRuntime({
    controls: runningControls(), env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS }, query, executors: EXECUTORS, log: quiet });
  await restarted.initialize();
  const run = await restarted.run();
  assert.equal(run.verified, 0);
  assert.equal(run.skipped[0].code, "agent_unavailable");
  assert.equal(restarted.status().counts.results, 0);
  db.close();
});

test("a hydration failure leaves the workforce stopped, not half-running", async () => {
  const db = new DatabaseSync(":memory:");
  const query = queryFrom(db);
  await createWorkforceRepository({ query, now }).initialize();
  let calls = 0;
  const failing = async (sql, params = []) => {
    calls += 1;
    if (/FROM habitat_ax_workers/i.test(sql)) throw new Error("D1 read timeout");
    return query(sql, params);
  };
  const runtime = createWorkforceRuntime({
    controls: runningControls(), env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS }, query: failing, log: quiet });
  const status = await runtime.initialize();
  assert.equal(status.state, "initialization_failed");
  assert.equal(status.initialized, false);
  assert.match(status.lastError, /D1 read timeout/);
  assert.ok(calls > 0);
  assert.equal((await runtime.intake(finding())).code, "workforce_not_initialized");
  assert.equal(runtime.status().counts.agents, 0);
  db.close();
});

test("a startup stage that never settles is bounded, diagnosed and left stopped", async () => {
  const db = new DatabaseSync(":memory:");
  const query = queryFrom(db);
  await createWorkforceRepository({ query, now }).initialize();
  const lines = [];
  const log = {
    log: (...args) => lines.push(args.join(" ")),
    warn: (...args) => lines.push(args.join(" ")),
    error: (...args) => lines.push(args.join(" "))
  };
  const hanging = async (sql, params = []) => {
    if (/FROM habitat_ax_workers/i.test(sql)) return new Promise(() => {});
    return query(sql, params);
  };
  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS },
    query: hanging,
    startupTimeoutMs: 50,
    log
  });
  const started = Date.now();
  const status = await runtime.initialize();
  assert.ok(Date.now() - started < 2_000, "initialization returned at its bound");
  assert.equal(status.state, "initialization_failed");
  assert.equal(status.initialized, false);
  assert.equal(status.startup.timedOut, true);
  assert.equal(status.startup.stage, "durable_hydration");
  assert.match(status.lastError, /startup_stage_timeout:durable_hydration/);
  assert.equal((await runtime.intake(finding())).code, "workforce_not_initialized");

  const stages = lines
    .filter(line => line.startsWith("WORKFORCE_STARTUP_STAGE "))
    .map(line => JSON.parse(line.slice("WORKFORCE_STARTUP_STAGE ".length)));
  assert.ok(stages.some(entry => entry.stage === "schema_inspection" && entry.status === "ok" && Number.isFinite(entry.elapsedMs)));
  assert.ok(stages.some(entry => entry.stage === "durable_hydration" && entry.status === "timeout" && entry.classification === "startup_stage_timeout"));
  assert.doesNotMatch(lines.join("\n"), /acct|token|Bearer/);
  runtime.shutdown();
  db.close();
});

test("a stalled mission artifact probe is bounded and does not block the mission service", async () => {
  const db = new DatabaseSync(":memory:");
  const query = queryFrom(db);
  await createWorkforceRepository({ query, now }).initialize();
  await createMissionRepository({ query, now }).initialize();
  applyMissionTransitionMigration(db);
  const workforce = createDurableWorkforce({ repository: createWorkforceRepository({ query, now }), adapters: [], now, log: quiet });
  await workforce.hydrate();
  const service = await createMissionService({
    workforce,
    query,
    env: {},
    artifactsDir: "/tmp/habitat-mission-artifact-probe-test",
    artifactProbeTimeoutMs: 20,
    probeArtifacts: () => new Promise(() => {}),
    now,
    log: quiet
  });
  const status = service.status();
  assert.equal(status.artifactsWritable, false);
  assert.equal(status.artifactsError, "artifacts_probe_timeout");
  assert.equal(status.artifactsProbeTimeoutMs, 20);
  service.shutdown();
  db.close();
});

test("plan-only default execution never claims a verified result", async () => {
  const { db, query } = await preparedDatabase();
  const runtime = createWorkforceRuntime({
    controls: runningControls(), env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS }, query, log: quiet });
  await runtime.initialize();
  await runtime.intake(finding());
  const run = await runtime.run();
  assert.equal(run.verified, 0);
  const results = runtime.status().counts;
  assert.equal(results.verified, 0, "a plan is not a verified change");
  db.close();
});

test("/system/status keeps the five workforce states apart and is additive when disabled", () => {
  const disabled = summarizeWorkforce(createWorkforceRuntime({
    controls: runningControls(), env: {} }).status());
  assert.equal(disabled.state, "disabled");
  assert.deepEqual(
    [disabled.enabled, disabled.configured, disabled.initialized, disabled.running, disabled.verified],
    [false, false, false, false, false]
  );
  const shared = {
    env: {},
    now: NOW,
    registry: new Map(),
    tasks: [],
    deviceBridge: { durable: false, axTokenConfigured: false, perDeviceTokens: true, nexus: { configured: false, reason: "disabled_by_config" } },
    devicePresence: { paired: 0, recentlySeen: false },
    storage: { taskRepositoryReady: false },
    providers: {},
    execution: { configured: false, reason: "disabled_by_config" }
  };
  const baseline = buildSystemStatus(shared);
  const status = buildSystemStatus({ ...shared, workforce: createWorkforceRuntime({
    controls: runningControls(), env: {} }).status() });
  assert.equal(status.components.workforce.state, "disabled");
  assert.equal(status.components.workforce.enabled, false);
  // Existing sections are byte-identical: the workforce section is additive, and no route changes.
  for (const key of ["backend", "api", "authentication", "storage", "workers", "device", "providers"]) {
    assert.deepEqual(status.components[key], baseline.components[key], key + " is unchanged when the workforce is disabled");
  }
  assert.match(status.report, /Workforce: DISABLED/);

  const absent = buildSystemStatus({ env: {}, now: NOW, execution: { configured: false } });
  assert.equal(absent.components.workforce.state, "not_configured");
  assert.equal(absent.components.workforce.enabled, false);
});
