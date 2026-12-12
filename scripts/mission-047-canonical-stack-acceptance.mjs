#!/usr/bin/env node
/**
 * Mission 047: canonical stack integration acceptance.
 *
 * Every Missions 041–046 capability is exercised through the real modules on one coherent stack:
 * the mission engine and pipeline, the mission runtime and bounded advance loop, the work-order
 * store and supervisor, the bounded scheduler, the D1-shaped artifact backend and the autonomy
 * status model. Persistence is SQLite behind the same query shape as D1 and the restart check uses
 * a real OS process.
 *
 * This proves integration behaviour, not live infrastructure. It records `liveD1: false` and it
 * performs no merge, deployment, migration against staging, provider activation or external call.
 *
 * Usage: node scripts/mission-047-canonical-stack-acceptance.mjs
 *        node scripts/mission-047-canonical-stack-acceptance.mjs --resume <base-dir> <mission-id>
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildMissionEnvironment } from "../mission-harness.mjs";
import { createMissionRuntime } from "../ax-mission-runtime.mjs";
import { createMissionService } from "../mission-runtime.mjs";
import { createMissionPipeline } from "../mission-pipeline.mjs";
import { createWorkOrderStore, WORK_ORDER_MIGRATION } from "../ax-work-order.mjs";
import { createOperationsCoordinator, createWorkOrderSupervisor } from "../ax-operations.mjs";
import { createWorkforceV1Repository } from "../d1-workforce-v1-repository.mjs";
import { createWorkforceV1 } from "../ax-workforce-v1.mjs";
import { createBoundedScheduler } from "../ax-bounded-scheduler.mjs";
import { createMemoryTickRuns } from "../ax-tick-run-repository.mjs";
import { createD1ArtifactBackendFromEnv } from "../d1-artifact-store.mjs";
import { evaluateAutonomyStatus, evaluateSubsystem } from "../ax-autonomy-status.mjs";

const SCRIPT = new URL(import.meta.url).pathname;
const MODE = String(process.argv[2] || "run").replace(/^--/, "");
const ROOT = process.cwd();
const QUIET = { log() {}, warn() {}, error() {}, info() {} };
const NOW = () => new Date().toISOString();
const RUNTIME_ENV = {
  HABITAT_MISSIONS_ENABLED: "true",
  HABITAT_WORKFORCE_ENABLED: "true",
  CLOUDFLARE_ACCOUNT_ID: "local-account",
  HABITAT_D1_DATABASE_ID: "local-database",
  HABITAT_D1_API_TOKEN: "local-token"
};
const TASKS = [
  { id: "t1", title: "Write the canonical stack brief", requires: ["content"], dependsOn: [], criteria: [0] },
  { id: "t2", title: "Run tests/ax-priority-policy.test.mjs", requires: ["testing"], dependsOn: ["t1"], criteria: [1] }
];
const OBJECTIVE = "Produce a brief and execute it through the one canonical advancement path";
const CRITERIA = ["A durable brief artifact is written", "The priority policy suite is independently verified"];
const EVIDENCE = {
  summary: "Applied the integration correction and ran the suite.",
  branch: "nexus/ms047-canonical-stack",
  commitSha: "e".repeat(40),
  prUrl: "https://github.com/kushxwookiex420/Habitat/pull/196",
  tests: [{ command: "node --test tests/ax-advance-loop.test.mjs", ran: 5, passed: 5, failed: 0, exitCode: 0 }],
  checkpoint: { at: "2026-12-07T06:00:00.000Z" }
};

async function leaseLayer({ query }) {
  const repository = createWorkforceV1Repository({ query });
  await repository.initialize();
  return createWorkforceV1({ repository, now: () => Date.now(), log: QUIET });
}

async function registerWorkers(env) {
  for (const agent of env.workforce.agents()) {
    const registered = await env.leases.registerWorker({
      id: agent.id,
      label: agent.name,
      specialty: agent.specialty,
      adapterId: agent.adapterId,
      capabilities: agent.capabilities,
      maxConcurrent: agent.availability?.maxConcurrent || 1
    });
    if (registered.ok !== true) throw new Error("worker registration failed: " + agent.id);
  }
}

/**
 * Open the real stack on a durable base directory. `advance` and the compatibility alias `recover`
 * are counted separately so a check can prove one tick reaches the engine exactly once.
 */
async function open(base, options = {}) {
  const env = await buildMissionEnvironment({
    rootDir: ROOT,
    artifactsDir: path.join(base, "artifacts"),
    dbPath: path.join(base, "db.sqlite"),
    maxTaskAttempts: 1,
    maxRepairs: 0,
    leases: leaseLayer,
    log: QUIET,
    ...options
  });
  await registerWorkers(env);
  env.db.exec(readFileSync(new URL("../migrations/" + WORK_ORDER_MIGRATION + ".sql", import.meta.url), "utf8"));
  const orders = createWorkOrderStore({ query: env.query, now: NOW, log: QUIET });
  const operations = createOperationsCoordinator({ missions: env.missions, orders, now: NOW });
  const supervisor = createWorkOrderSupervisor({ orders, now: NOW, staleMs: 15 * 60 * 1000, maxRecoveries: 1 });

  const realAdvance = env.missions.advance;
  const realRecover = env.missions.recover;
  let advanceCalls = 0;
  let legacyRecoverCalls = 0;
  const engine = {
    ...env.missions,
    advance: async (input) => {
      advanceCalls += 1;
      return realAdvance(input);
    },
    recover: async (input) => {
      legacyRecoverCalls += 1;
      return realRecover(input);
    }
  };
  const service = {
    engine,
    store: env.missionStore,
    workforce: env.workforce,
    leases: env.leases,
    operationsStatus: async () => ({ ok: true, ...(await operations.status()) }),
    intakeOperations: (spec, opts) => operations.intake(spec, opts),
    applyWorkOrderVerification: (input) => operations.applyVerification(input),
    scanWorkOrders: () => supervisor.scan(),
    recoverWorkOrder: (input) => supervisor.recover(input)
  };
  const runtime = createMissionRuntime({ env: RUNTIME_ENV, service, query: env.query, log: QUIET });
  await runtime.initialize();
  return {
    env, orders, operations, supervisor, service, runtime, engine,
    advanceCalls: () => advanceCalls,
    recoverCalls: () => legacyRecoverCalls
  };
}

function countExecutions(env) {
  const calls = [];
  for (const adapterId of ["content.brief", "qa.tests"]) {
    const real = env.executors[adapterId];
    if (typeof real !== "function") continue;
    env.executors[adapterId] = async (args) => {
      calls.push({ adapterId, taskId: args?.task?.id || null, pid: process.pid });
      return real(args);
    };
  }
  return calls;
}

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

async function makeScheduler(runtime, controls = fakeControls()) {
  const scheduler = createBoundedScheduler({
    controls,
    tickRuns: createMemoryTickRuns(),
    runOnce: async () => ({ ok: true }),
    missions: { advance: (options) => runtime.advance(options) },
    log: QUIET
  });
  await scheduler.configure({ enabled: true });
  return scheduler;
}

async function missionRecord(runtime, id) {
  const found = await runtime.mission(id);
  return found.ok ? found.mission : null;
}

function taskView(mission) {
  return (mission?.tasks || []).map((task) => ({ id: task.id, status: task.status, error: task.error || null }));
}

function submitMission(runtime, key) {
  return runtime.intake({
    project: "habitat",
    objective: OBJECTIVE,
    acceptanceCriteria: CRITERIA,
    tasks: TASKS
  }, { idempotencyKey: key });
}

async function openWorkOrder(orders, key, objective = "Inspect a stalled external work order") {
  return orders.create({
    objective,
    repo: "kushxwookiex420/Habitat",
    baseBranch: "staging/integration",
    allowedPaths: ["docs/**"],
    workerId: "nexus-engineering",
    idempotencyKey: key
  });
}

async function childResume(base, missionId) {
  const handle = await open(base);
  try {
    const report = await handle.runtime.advance({ limit: 2, runId: "child-resume" });
    const mission = await missionRecord(handle.runtime, missionId);
    console.log(JSON.stringify({
      ok: report.ok,
      status: report.status,
      mission: mission?.status || null,
      advanceCalls: handle.advanceCalls(),
      legacyRecoverCalls: handle.recoverCalls(),
      pid: process.pid
    }));
  } finally {
    handle.env.close();
  }
}

async function run() {
  const checks = [];
  const bases = [];
  const push = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
  const base = async (label) => {
    const directory = await mkdtemp(path.join(tmpdir(), "mission-047-" + label + "-"));
    bases.push(directory);
    return directory;
  };

  // ── 1. One authority: advance is the contract and recover is the same function reference ─────
  {
    const handle = await open(await base("authority"));
    try {
      push("authority.singleImplementation",
        typeof handle.env.missions.advance === "function" &&
        handle.env.missions.recover === handle.env.missions.advance,
        { hasAdvance: typeof handle.env.missions.advance === "function", aliasIdentical: handle.env.missions.recover === handle.env.missions.advance });
    } finally {
      handle.env.close();
    }
  }

  // ── 2. Explicit mission run enters the same advance contract, never a second executor ───────
  {
    const handle = await open(await base("explicit"));
    try {
      const submitted = await submitMission(handle.runtime, "m047-explicit");
      const advanceInputs = [];
      const directExecute = [];
      const proxy = {
        ...handle.env.missions,
        advance: async (input) => { advanceInputs.push(input || {}); return handle.env.missions.advance(input); },
        execute: async (...args) => { directExecute.push(args[0]); return handle.env.missions.execute(...args); }
      };
      const pipeline = createMissionPipeline({
        commandEngine: handle.env.commandEngine,
        missions: proxy,
        store: handle.env.missionStore,
        workforce: handle.env.workforce,
        kit: handle.env.kit,
        maxRepairs: 0,
        escalate: async () => {},
        now: NOW,
        log: QUIET
      });
      await pipeline.run(submitted.missionId, { maxRounds: 3 });
      const mission = await missionRecord(handle.runtime, submitted.missionId);
      push("authority.explicitRunUsesAdvance",
        submitted.ok === true &&
        advanceInputs.length >= 1 &&
        advanceInputs.every((input) => input.missionId === submitted.missionId && input.limit === 1) &&
        directExecute.length === 0 &&
        mission?.status === "completed",
        { advanceInputs, directExecute, status: mission?.status });
    } finally {
      handle.env.close();
    }
  }

  // ── 3/4/5/6. One tick, one path; a replay adds no work; the mission still completes ─────────
  {
    const handle = await open(await base("tick"));
    const calls = countExecutions(handle.env);
    try {
      const submitted = await submitMission(handle.runtime, "m047-single");
      push("mission.intakeAccepted", submitted.ok === true, submitted);
      const scheduler = await makeScheduler(handle.runtime);
      const first = await scheduler.tick({ trigger: "acceptance" });
      const afterFirst = await missionRecord(handle.runtime, submitted.missionId);
      push("scheduler.onePath",
        first.ok === true && handle.advanceCalls() === 1 && handle.recoverCalls() === 0,
        { advanceCalls: handle.advanceCalls(), legacyRecoverCalls: handle.recoverCalls(), code: first.code || null });
      push("mission.verifiedCompletion",
        afterFirst?.status === "completed" &&
        (afterFirst?.tasks || []).every((task) => task.status === "completed"),
        { status: afterFirst?.status, tasks: taskView(afterFirst) });
      const callsAfterFirst = calls.length;
      const second = await scheduler.tick({ trigger: "replay" });
      const afterSecond = await missionRecord(handle.runtime, submitted.missionId);
      push("scheduler.replayNoDuplicateWork",
        second.ok === true && calls.length === callsAfterFirst && afterSecond?.status === "completed",
        { callsBefore: callsAfterFirst, callsAfter: calls.length, status: afterSecond?.status });
      push("scheduler.explicitAndTickShareAuthority",
        handle.advanceCalls() >= 2 && handle.recoverCalls() === 0,
        { advanceCalls: handle.advanceCalls(), legacyRecoverCalls: handle.recoverCalls() });
    } finally {
      handle.env.close();
    }
  }

  // ── 7. A fresh OS process resumes an unfinished mission from durable state ──────────────────
  {
    const directory = await base("restart");
    let missionId = null;
    {
      const handle = await open(directory);
      try {
        const submitted = await submitMission(handle.runtime, "m047-restart");
        missionId = submitted.missionId;
        const before = await missionRecord(handle.runtime, missionId);
        push("restart.unfinishedBeforeClose", before?.status !== "completed" && before?.status !== "failed", { status: before?.status });
      } finally {
        handle.env.close();
      }
    }
    const output = execFileSync(process.execPath, [SCRIPT, "--resume", directory, missionId], { encoding: "utf8" }).trim();
    const child = JSON.parse(output.split("\n").filter(Boolean).at(-1));
    const handle = await open(directory);
    try {
      const after = await missionRecord(handle.runtime, missionId);
      push("restart.childResumedMission",
        child.ok === true && child.pid !== process.pid && child.mission === "completed" && after?.status === "completed",
        { child, status: after?.status, tasks: taskView(after) });
    } finally {
      handle.env.close();
    }
  }

  // ── 8. Failed independent verification blocks completion and its dependent task ────────────
  {
    const handle = await open(await base("verification"), {
      verifierOverride: async () => ({ ok: false, evidence: ["verifier:rejected_by_acceptance"], tests: { ran: 1, passed: 0, failed: 1 } })
    });
    const calls = countExecutions(handle.env);
    try {
      const submitted = await submitMission(handle.runtime, "m047-failed-verification");
      await handle.runtime.advance({ limit: 2, runId: "verification-1" });
      await handle.runtime.advance({ limit: 2, runId: "verification-2" });
      const mission = await missionRecord(handle.runtime, submitted.missionId);
      const t1 = mission?.tasks?.find((task) => task.id === "t1");
      const t2 = mission?.tasks?.find((task) => task.id === "t2");
      push("verification.failureBlocksCompletion",
        t1?.status === "failed" && t2?.status === "pending" &&
        !calls.some((call) => call.taskId === "t2") && mission?.status !== "completed",
        { t1, t2, status: mission?.status, calls });
    } finally {
      handle.env.close();
    }
  }

  // ── 9. Durable escalation is written before any notification and never replays ─────────────
  {
    const handle = await open(await base("escalation"));
    try {
      const created = await openWorkOrder(handle.orders, "m047-escalation");
      const orderId = created.workOrder.id;
      const workerId = "nexus-engineering";
      await handle.orders.assign({ id: orderId, workerId });
      await handle.orders.acknowledge({ id: orderId, workerId });
      await handle.orders.start({ id: orderId, workerId });
      const submittedEvidence = await handle.orders.submit({
        id: orderId,
        workerId,
        evidence: { ...EVIDENCE, workOrderId: orderId, missionId: null, workerId, repo: created.workOrder.repo, baseBranch: created.workOrder.baseBranch }
      });
      if (submittedEvidence.ok !== true) throw new Error("evidence submit failed: " + JSON.stringify(submittedEvidence));
      await handle.env.query("UPDATE habitat_ax_work_orders SET updated_at = ? WHERE id = ?", ["2000-01-01T00:00:00.000Z", orderId]);
      const first = await handle.runtime.advance({ limit: 2, runId: "escalation-1" });
      const after = await handle.orders.get(orderId);
      const history = await handle.orders.history(orderId);
      push("escalation.durableBeforeNotification",
        first.escalations.length === 1 && first.escalations[0]?.durable === true &&
        after.status === "submitted" && Number(after.checkpoint?.recoveries || 0) === 0 &&
        history.filter((event) => event.type === "escalated").length === 1,
        { escalation: first.escalations, status: after.status, events: history.map((event) => event.type) });
      const second = await handle.runtime.advance({ limit: 2, runId: "escalation-2" });
      const replayed = await handle.orders.history(orderId);
      push("escalation.replayNoDuplicate",
        second.escalations[0]?.replay === true && replayed.filter((event) => event.type === "escalated").length === 1,
        { second: second.escalations, events: replayed.map((event) => event.type) });
    } finally {
      handle.env.close();
    }
  }

  // ── 10. Work-order recovery never bypasses an owner approval gate ──────────────────────────
  {
    const handle = await open(await base("approval-order"));
    try {
      const created = await openWorkOrder(handle.orders, "m047-approval", "Deploy the release to production after inspection");
      push("approval.orderAwaitingOwner", created.workOrder.status === "needs_approval", { status: created.workOrder.status });
      await handle.env.query("UPDATE habitat_ax_work_orders SET updated_at = ? WHERE id = ?", ["2000-01-01T00:00:00.000Z", created.workOrder.id]);
      const report = await handle.runtime.advance({ limit: 2, runId: "approval-order" });
      const after = await handle.orders.get(created.workOrder.id);
      const history = await handle.orders.history(created.workOrder.id);
      push("approval.recoveryPreservesGate",
        after.status === "needs_approval" &&
        Number(after.checkpoint?.recoveries || 0) === 0 &&
        !report.workOrders.recoveries.some((item) => item.action === "reassign") &&
        history.filter((event) => event.type === "escalated").length === 0,
        { status: after.status, recoveries: after.checkpoint?.recoveries, actions: (report.workOrders.recoveries || []).map((item) => item.action), events: history.map((event) => event.type) });
    } finally {
      handle.env.close();
    }
  }

  // ── 11. Emergency stop prevents the advance contract from starting work ────────────────────
  {
    let advanced = 0;
    const controls = fakeControls();
    const scheduler = createBoundedScheduler({
      controls,
      tickRuns: createMemoryTickRuns(),
      runOnce: async () => ({ ok: true }),
      missions: { advance: async () => { advanced += 1; return { ok: true, status: "HEALTHY" }; } },
      log: QUIET
    });
    await scheduler.configure({ enabled: true });
    await controls.emergencyStop({ by: "owner", reason: "acceptance" });
    const tick = await scheduler.tick();
    push("emergencyStop.noExecution", tick.code === "stopped" && advanced === 0, { code: tick.code, advanced });
  }

  // ── 12. Missing schema is BLOCKED, never a false healthy pass ─────────────────────────────
  {
    const runtime = createMissionRuntime({
      env: RUNTIME_ENV,
      query: async () => [],
      repository: { get: async () => null, list: async () => [], initialize: async () => ({ ok: true }) },
      workforce: null,
      log: QUIET
    });
    const initialized = await runtime.initialize();
    const report = await runtime.advance({ limit: 1 });
    push("blocked.schemaMissing",
      initialized.state === "schema_missing" && report.ok === false && report.status === "BLOCKED" && report.code === "missions_schema_missing",
      { initialized: initialized.state, status: report.status, code: report.code });
  }

  // ── 13. Disabled is a deliberate SKIP, and it never reads as healthy autonomy ─────────────
  {
    const runtime = createMissionRuntime({ env: {}, log: QUIET });
    const report = await runtime.advance({ limit: 1 });
    const model = evaluateAutonomyStatus({
      observations: { mission_runtime: { configured: true, mounted: false, running: false, healthy: undefined, evidence: { enabled: false } } }
    });
    const missionState = model.subsystems.find((item) => item.id === "mission_runtime");
    push("skipped.disabledNotHealthy",
      report.skipped === true && report.status === "SKIPPED" && report.ok === true &&
      missionState?.state !== "HEALTHY" && missionState?.operational === false && model.operational === false,
      { report: { skipped: report.skipped, status: report.status, ok: report.ok }, missionState, overall: model.overall, operational: model.operational });

    // A disabled mission lane must not turn every scheduled tick into a fault.
    const scheduler = createBoundedScheduler({
      controls: fakeControls(),
      tickRuns: createMemoryTickRuns(),
      runOnce: async () => ({ ok: true }),
      missions: { advance: (options) => runtime.advance(options) },
      log: QUIET
    });
    await scheduler.configure({ enabled: true });
    const tick = await scheduler.tick({ trigger: "acceptance" });
    push("skipped.schedulerTickNotFailed",
      tick.ok === true && tick.missions?.status === "SKIPPED" && tick.missions?.ok === true,
      { ok: tick.ok, code: tick.code || null, missions: tick.missions ? { ok: tick.missions.ok, status: tick.missions.status } : null });
  }

  // ── 14. A failed optional lane reports DEGRADED, not a healthy tick ───────────────────────
  {
    const handle = await open(await base("degraded"));
    try {
      const runtime = createMissionRuntime({
        env: RUNTIME_ENV,
        service: handle.service,
        graphAdvancer: { advance: async () => { throw new Error("mission graph lane unavailable"); } },
        log: QUIET
      });
      await runtime.initialize();
      const report = await runtime.advance({ limit: 1, runId: "degraded" });
      push("degraded.optionalLaneFailure",
        report.status === "DEGRADED" && report.ok === true && report.degraded.includes("mission_graph_failed"),
        { status: report.status, ok: report.ok, degraded: report.degraded, blocked: report.blocked });
    } finally {
      handle.env.close();
    }
  }

  // ── 15. Artifact durability, independent re-read verification and mission-scoped keys ─────
  {
    const directory = await base("artifacts");
    const artifactDir = path.join(directory, "content");
    const env = await buildMissionEnvironment({ rootDir: ROOT, artifactsDir: artifactDir, dbPath: path.join(directory, "db.sqlite"), log: QUIET });
    try {
      env.db.exec(readFileSync(new URL("../migrations/0032_ax_artifacts.sql", import.meta.url), "utf8"));
      let ddl = 0;
      const spyQuery = async (sql, params = []) => {
        if (/\b(create|alter|drop|truncate)\s+(table|index|unique)/i.test(sql)) ddl += 1;
        return env.query(sql, params);
      };
      const service = await createMissionService({
        controls: fakeControls(),
        workforce: env.workforce,
        query: spyQuery,
        rootDir: ROOT,
        artifactsDir: artifactDir,
        env: { HABITAT_MISSION_ARTIFACTS_DIR: artifactDir },
        log: QUIET
      });
      const storage = service.artifactStorage();
      push("artifacts.durableBackendObserved",
        storage.ready === true && storage.durable === true && storage.backend === "cloudflare-d1" && storage.schema.ok === true,
        storage);
      push("startup.noAutomaticDdl", ddl === 0 && storage.appliedByRuntime === false && service.status().artifactStorage.appliedByRuntime === false,
        { ddlStatements: ddl, appliedByRuntime: storage.appliedByRuntime });

      const first = await service.submit({
        objective: "Create a durable mission artifact and verify it independently",
        acceptanceCriteria: ["The content artifact is stored and independently verified in D1"],
        tasks: [{ id: "brief_task", title: "Generate a durable mission brief", requires: ["content"], dependsOn: [], criteria: [0] }]
      });
      const completed = await service.run(first.missionId, { maxRounds: 2 });
      const second = await service.submit({
        objective: "Create a second mission artifact with the same local task id",
        acceptanceCriteria: ["The second mission artifact has its own immutable D1 binding"],
        tasks: [{ id: "brief_task", title: "Generate another durable mission brief", requires: ["content"], dependsOn: [], criteria: [0] }]
      });
      const secondCompleted = await service.run(second.missionId, { maxRounds: 2 });
      const counts = await service.artifactStore.backend.raw.counts();

      // A new service and verifier read only persisted rows: no process-local state is reused.
      const restarted = await createMissionService({
        controls: fakeControls(),
        workforce: env.workforce,
        query: env.query,
        rootDir: ROOT,
        artifactsDir: artifactDir,
        env: { HABITAT_MISSION_ARTIFACTS_DIR: artifactDir },
        log: QUIET
      });
      const artifactTaskId = (missionId) => "m_" + createHash("sha256").update(missionId + "|brief_task").digest("hex").slice(0, 40);
      const [m1, m2] = await Promise.all([
        service.artifactStore.manifest({ taskId: artifactTaskId(first.missionId) }),
        service.artifactStore.manifest({ taskId: artifactTaskId(second.missionId) })
      ]);
      const verdict = await restarted.artifactVerifier.verify({
        task: { id: m1.manifest.taskId, objective: "Create a durable mission artifact and verify it independently" }
      });
      push("artifacts.independentRereadVerification",
        completed.status === "completed" && secondCompleted.status === "completed" &&
        verdict.verified === true && verdict.persisted === true &&
        counts.objects === 2 && counts.manifests === 2 && counts.verified === 2,
        { completed: completed.status, secondCompleted: secondCompleted.status, verdict, counts });
      push("artifacts.missionScopedKeys",
        m1.ok === true && m2.ok === true && m1.manifest.taskId !== m2.manifest.taskId &&
        m1.manifest.artifactId !== m2.manifest.artifactId,
        { first: m1.manifest?.taskId, second: m2.manifest?.taskId, firstArtifact: m1.manifest?.artifactId, secondArtifact: m2.manifest?.artifactId });
    } finally {
      env.close();
    }
  }

  // ── 16. Production database identity is refused by the artifact boundary ──────────────────
  {
    let envRefusal = null;
    try {
      createD1ArtifactBackendFromEnv({
        CLOUDFLARE_ACCOUNT_ID: "account",
        HABITAT_D1_DATABASE_ID: "production-db",
        HABITAT_D1_API_TOKEN: "token",
        HABITAT_PRODUCTION_D1_DATABASE_ID: "production-db"
      });
    } catch (error) {
      envRefusal = String(error?.message || error);
    }
    const directory = await base("production");
    const artifactDir = path.join(directory, "content");
    const env = await buildMissionEnvironment({ rootDir: ROOT, artifactsDir: artifactDir, dbPath: path.join(directory, "db.sqlite"), log: QUIET });
    try {
      env.db.exec(readFileSync(new URL("../migrations/0032_ax_artifacts.sql", import.meta.url), "utf8"));
      const service = await createMissionService({
        workforce: env.workforce,
        query: env.query,
        rootDir: ROOT,
        artifactsDir: artifactDir,
        env: {
          HABITAT_MISSION_ARTIFACTS_DIR: artifactDir,
          HABITAT_D1_DATABASE_ID: "production-db",
          HABITAT_PRODUCTION_D1_DATABASE_ID: "production-db"
        },
        log: QUIET
      });
      const storage = service.artifactStorage();
      push("artifacts.productionIdentityRefused",
        /production database/i.test(envRefusal || "") &&
        storage.ready === false && storage.durable === false &&
        /production_database_target_refused/.test(String(storage.schema.error)) &&
        storage.appliedByRuntime === false,
        { envRefusal, storage });
    } finally {
      env.close();
    }
  }

  // ── 17. Autonomy honesty: one failed required subsystem is never operational ─────────────
  {
    const model = evaluateAutonomyStatus({
      observations: {
        api: { configured: true, mounted: true, running: true, healthy: true, evidence: { generatedAt: NOW() } },
        artifact_verifier: { configured: true, failed: true, reason: "verifier_unavailable", evidence: { source: "mission-runtime" } }
      }
    });
    const verifier = model.subsystems.find((item) => item.id === "artifact_verifier");
    push("status.failedSubsystemNotOperational",
      verifier?.state === "FAILED" && model.operational === false && model.verified === false &&
      model.overall !== "HEALTHY" && model.overall !== "VERIFIED" &&
      model.blockers.some((item) => item.id === "artifact_verifier"),
      { overall: model.overall, operational: model.operational, verifier, blockers: model.blockers });
  }

  // ── 18. VERIFIED needs an independent verifier identity and an evidence digest ────────────
  {
    const bare = evaluateSubsystem("artifact_verifier", { verified: true, evidence: { digest: "abc" } });
    const named = evaluateSubsystem("artifact_verifier", {
      verified: true,
      evidence: { digest: "abc" },
      verification: { verifierId: "verifier:durable-artifacts", evidenceDigest: "abc" }
    });
    const healthyWithoutEvidence = evaluateSubsystem("artifact_store", { healthy: true });
    push("status.verifiedNeedsIdentity",
      bare.state === "BLOCKED" && bare.reason === "verification_evidence_missing" &&
      named.state === "VERIFIED" && named.operational === true &&
      healthyWithoutEvidence.state === "BLOCKED",
      { bare, named, healthyWithoutEvidence });
  }

  const report = {
    at: NOW(),
    mission: "047",
    stack: ["041", "042", "044", "045", "046", "047"],
    mode: "sqlite behind the D1 query shape, real D1-shaped artifact backend, real OS-process mission restart",
    liveD1: false,
    merged: false,
    deployed: false,
    migrated: false,
    providerActivated: false,
    externalCalls: false,
    checks,
    passed: checks.filter((check) => check.ok).length,
    failed: checks.filter((check) => !check.ok).length
  };
  const evidenceDir = path.join(ROOT, ".scratch", "mission-047");
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(path.join(evidenceDir, "acceptance.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  for (const check of checks) console.log((check.ok ? "ok   " : "FAIL ") + check.name + (check.ok ? "" : " — " + JSON.stringify(check.detail).slice(0, 400)));
  console.log("\n" + report.passed + "/" + checks.length + " checks passed");
  if (report.failed > 0) {
    console.log("keeping failed-run workspaces: " + bases.join(", "));
    process.exitCode = 1;
  } else {
    for (const directory of bases) await rm(directory, { recursive: true, force: true });
  }
}

if (MODE === "resume") {
  await childResume(process.argv[3], process.argv[4]);
} else {
  await run();
}
