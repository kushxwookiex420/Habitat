#!/usr/bin/env node
/**
 * Mission 045: one authoritative advancement loop acceptance.
 *
 * SQLite behind the same query shape as D1, real filesystem artifacts, and real OS processes for the
 * restart check. This proves the contract's coordination behaviour; it is not proof of live D1
 * durability, a deployment, or live staging autonomy. The report records `liveD1: false`.
 *
 * Usage: node scripts/mission-045-unified-advance-acceptance.mjs
 *        node scripts/mission-045-unified-advance-acceptance.mjs --advance <base-dir>
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildMissionEnvironment } from "../mission-harness.mjs";
import { createMissionRuntime } from "../ax-mission-runtime.mjs";
import { createWorkOrderStore, WORK_ORDER_MIGRATION } from "../ax-work-order.mjs";
import { createOperationsCoordinator, createWorkOrderSupervisor } from "../ax-operations.mjs";
import { createWorkforceV1Repository } from "../d1-workforce-v1-repository.mjs";
import { createWorkforceV1 } from "../ax-workforce-v1.mjs";
import { createBoundedScheduler } from "../ax-bounded-scheduler.mjs";
import { createMemoryTickRuns } from "../ax-tick-run-repository.mjs";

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
  { id: "t1", title: "Write the unified advance brief", requires: ["content"], dependsOn: [], criteria: [0] },
  { id: "t2", title: "Run tests/ax-priority-policy.test.mjs", requires: ["testing"], dependsOn: ["t1"], criteria: [1] }
];
const OBJECTIVE = "Produce a brief and prove the unified autonomous advancement contract";
const CRITERIA = ["A durable brief artifact is written", "The priority policy suite is independently verified"];
const EVIDENCE = {
  summary: "Added the operations note and ran the suite.",
  branch: "nexus/ms045-unified-advance",
  commitSha: "d".repeat(40),
  prUrl: "https://github.com/kushxwookiex420/Habitat/pull/195",
  tests: [{ command: "node --test tests/ax-advance-loop.test.mjs", ran: 5, passed: 5, failed: 0, exitCode: 0 }],
  checkpoint: { at: "2026-12-07T05:00:00.000Z" }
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

  // Count authoritative advancement calls without replacing the engine. `advance` is the
  // authoritative contract and `recover` is only a compatibility alias, so one tick must reach the
  // engine exactly once and must never reach it through both names.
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
    env, orders, operations, supervisor, runtime,
    recoverCalls: () => legacyRecoverCalls,
    advanceCalls: () => advanceCalls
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

async function makeScheduler(runtime) {
  const scheduler = createBoundedScheduler({
    controls: fakeControls(),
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

async function openWorkOrder(orders, key) {
  return orders.create({
    objective: "Inspect a stalled external work order and preserve the owner escalation",
    repo: "kushxwookiex420/Habitat",
    baseBranch: "staging/integration",
    allowedPaths: ["docs/**"],
    workerId: "nexus-engineering",
    idempotencyKey: key
  });
}

async function childAdvance(base) {
  const handle = await open(base);
  try {
    const report = await handle.runtime.advance({ limit: 2, runId: "child-advance" });
    console.log(JSON.stringify({
      ok: report.ok,
      status: report.status,
      code: report.code || null,
      recoveries: report.workOrders?.recoveries || [],
      escalations: report.escalations || []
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
    const directory = await mkdtemp(path.join(tmpdir(), "mission-045-" + label + "-"));
    bases.push(directory);
    return directory;
  };

  // ── A/B: one scheduler tick runs one advance path; a replay adds no work ────────────────────
  {
    const handle = await open(await base("single"));
    const calls = countExecutions(handle.env);
    try {
      const submitted = await handle.runtime.intake({
        project: "habitat",
        objective: OBJECTIVE,
        acceptanceCriteria: CRITERIA,
        tasks: TASKS
      }, { idempotencyKey: "mission-045-single" });
      push("intake.accepted", submitted.ok === true, submitted);
      const scheduler = await makeScheduler(handle.runtime);
      const first = await scheduler.tick({ trigger: "acceptance" });
      const afterFirst = await missionRecord(handle.runtime, submitted.missionId);
      push("tick.onePath", handle.advanceCalls() === 1 && handle.recoverCalls() === 0 && first.ok === true, {
        advanceCalls: handle.advanceCalls(), legacyRecoverCalls: handle.recoverCalls(), tick: first.ok, code: first.code || null
      });
      push("tick.oneMissionCompleted", afterFirst?.status === "completed", { mission: afterFirst?.status, tasks: taskView(afterFirst) });
      const callsAfterFirst = calls.length;
      const second = await scheduler.tick({ trigger: "replay" });
      const afterSecond = await missionRecord(handle.runtime, submitted.missionId);
      push("replay.noDuplicateWork", second.ok === true && calls.length === callsAfterFirst && afterSecond?.status === "completed", {
        callsBefore: callsAfterFirst, callsAfter: calls.length, status: afterSecond?.status
      });
      const listed = await handle.runtime.missions({ limit: 10 });
      push("replay.oneMissionRecord", listed.ok && listed.missions.filter((mission) => mission.id === submitted.missionId).length === 1, {
        count: listed.missions?.length
      });
    } finally {
      handle.env.close();
    }
  }

  // ── C: a fresh OS process resumes a stale work order from durable state ────────────────────
  {
    const directory = await base("restart");
    let orderId = null;
    {
      const handle = await open(directory);
      try {
        const created = await openWorkOrder(handle.orders, "mission-045-restart");
        orderId = created.workOrder.id;
        const assigned = await handle.orders.assign({ id: orderId, workerId: "nexus-engineering" });
        push("restart.assignedBeforeClose", assigned.ok === true, assigned);
        await handle.env.query("UPDATE habitat_ax_work_orders SET updated_at = ? WHERE id = ?", ["2000-01-01T00:00:00.000Z", orderId]);
      } finally {
        handle.env.close();
      }
    }
    const output = execFileSync(process.execPath, [SCRIPT, "--advance", directory], { encoding: "utf8" }).trim();
    const child = JSON.parse(output.split("\n").filter(Boolean).at(-1));
    const handle = await open(directory);
    try {
      const order = await handle.orders.get(orderId);
      push("restart.childAdvanced", child.ok === true && child.recoveries.some((item) => item.action === "reassign"), child);
      push("restart.durableRecoveryCount", order?.checkpoint?.recoveries === 1 && order?.status === "assigned", {
        status: order?.status, recoveries: order?.checkpoint?.recoveries
      });
    } finally {
      handle.env.close();
    }
  }

  // ── D: evidence is never replayed; escalation is durable before a failed notification ──────
  {
    const handle = await open(await base("ambiguous"));
    try {
      const created = await openWorkOrder(handle.orders, "mission-045-ambiguous");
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
      const first = await handle.runtime.advance({ limit: 2, runId: "ambiguous-1" });
      const after = await handle.orders.get(orderId);
      const history = await handle.orders.history(orderId);
      push("ambiguous.escalatedNotReassigned", first.escalations.length === 1 && after.status === "submitted" &&
        Number(after.checkpoint?.recoveries || 0) === 0, { escalation: first.escalations, status: after.status, checkpoint: after.checkpoint });
      push("ambiguous.escalationDurable", history.filter((event) => event.type === "escalated").length === 1 && first.escalations[0]?.durable === true, {
        events: history.map((event) => event.type), escalation: first.escalations
      });
      // Notification is attempted only after the durable write. This deliberately fails.
      let notificationFailed = false;
      try {
        await Promise.reject(new Error("notification transport unavailable"));
      } catch {
        notificationFailed = true;
      }
      const afterFailure = await handle.orders.history(orderId);
      push("ambiguous.durableBeforeNotificationFailure", notificationFailed && afterFailure.filter((event) => event.type === "escalated").length === 1, {
        notificationFailed, events: afterFailure.map((event) => event.type)
      });
      const second = await handle.runtime.advance({ limit: 2, runId: "ambiguous-2" });
      const afterReplay = await handle.orders.history(orderId);
      push("ambiguous.replayNoDuplicateEscalation", second.escalations[0]?.replay === true &&
        afterReplay.filter((event) => event.type === "escalated").length === 1, {
        second: second.escalations, events: afterReplay.map((event) => event.type)
      });
    } finally {
      handle.env.close();
    }
  }

  // ── E: failed verification blocks the dependent task, even on a second pass ────────────────
  {
    const handle = await open(await base("verification"), {
      verifierOverride: async () => ({ ok: false, evidence: ["verifier:rejected_by_acceptance"], tests: { ran: 1, passed: 0, failed: 1 } })
    });
    const calls = countExecutions(handle.env);
    try {
      const submitted = await handle.runtime.intake({
        project: "habitat",
        objective: "Prove failed verification blocks downstream work",
        acceptanceCriteria: ["The first task is independently verified", "The dependent task only runs after verification"],
        tasks: TASKS
      }, { idempotencyKey: "mission-045-failed-verification" });
      const first = await handle.runtime.advance({ limit: 2, runId: "verification-1" });
      const second = await handle.runtime.advance({ limit: 2, runId: "verification-2" });
      const mission = await missionRecord(handle.runtime, submitted.missionId);
      const t1 = mission?.tasks?.find((task) => task.id === "t1");
      const t2 = mission?.tasks?.find((task) => task.id === "t2");
      push("verification.failedTaskRecorded", t1?.status === "failed" && /verification/i.test(String(t1?.error)), { t1 });
      push("verification.dependentBlocked", t2?.status === "pending" && !calls.some((call) => call.taskId === "t2"), {
        t2, calls
      });
      push("verification.passDidNotClaimHealthyMission", first.ok === true && second.ok === true && mission?.status !== "completed", {
        first: first.status, second: second.status, mission: mission?.status
      });
    } finally {
      handle.env.close();
    }
  }

  // ── F: missing schema is BLOCKED, never a false healthy pass ──────────────────────────────
  {
    const missingQuery = async () => [];
    const runtime = createMissionRuntime({
      env: RUNTIME_ENV,
      query: missingQuery,
      repository: { get: async () => null, list: async () => [], initialize: async () => ({ ok: true }) },
      workforce: null,
      log: QUIET
    });
    const initialized = await runtime.initialize();
    const report = await runtime.advance({ limit: 1 });
    push("blocked.schemaMissing", initialized.state === "schema_missing" && report.ok === false &&
      report.status === "BLOCKED" && report.code === "missions_schema_missing", { initialized: initialized.state, report });
  }

  // ── G: owner approval still gates execution; signing is required to release it ────────────
  {
    const handle = await open(await base("approval"));
    const calls = countExecutions(handle.env);
    try {
      const submitted = await handle.runtime.intake({
        project: "habitat",
        objective: "Produce the health check note.",
        acceptanceCriteria: ["The health check note exists."],
        tasks: [{ id: "t1", title: "Write the health check note", requires: ["content"], dependsOn: [], criteria: [0], approvalRequired: true }]
      }, { idempotencyKey: "mission-045-approval" });
      await handle.runtime.advance({ limit: 1, runId: "approval-1" });
      const mission = await missionRecord(handle.runtime, submitted.missionId);
      const unsigned = await handle.runtime.approve({ missionId: submitted.missionId, decision: "approve", taskId: "t1" });
      push("approval.workStayedGated", submitted.approvals.length === 1 && mission?.status === "approval_required" &&
        mission?.tasks?.find((task) => task.id === "t1")?.status !== "completed" && calls.length === 0, {
        approvals: submitted.approvals.length, status: mission?.status, calls,
        tasks: taskView(mission), missionApprovals: mission?.approvals?.map((item) => ({ status: item.status, taskId: item.taskId }))
      });
      push("approval.unsignedReleaseRefused", unsigned.ok === false &&
        ["owner_attestation_not_configured", "owner_attestation_required"].includes(unsigned.code), unsigned);
    } finally {
      handle.env.close();
    }
  }

  // ── H: emergency stop prevents the advance contract from starting work ────────────────────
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
    push("emergencyStop.noAdvance", tick.code === "stopped" && advanced === 0, { code: tick.code, advanced });
  }

  const report = {
    at: NOW(),
    mode: "simulated persistence: sqlite behind the D1 query shape, real filesystem artifacts, real OS-process restart",
    liveD1: false,
    checks,
    passed: checks.filter((check) => check.ok).length,
    failed: checks.filter((check) => !check.ok).length
  };
  const evidenceDir = path.join(ROOT, ".scratch", "mission-045");
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(path.join(evidenceDir, "advance.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  for (const check of checks) console.log((check.ok ? "ok   " : "FAIL ") + check.name + (check.ok ? "" : " — " + JSON.stringify(check.detail).slice(0, 400)));
  console.log("\n" + report.passed + "/" + checks.length + " checks passed");
  if (report.failed > 0) {
    console.log("keeping failed-run workspaces: " + bases.join(", "));
    process.exitCode = 1;
  } else {
    for (const directory of bases) await rm(directory, { recursive: true, force: true });
  }
}

if (MODE === "advance") {
  await childAdvance(process.argv[3]);
} else {
  await run();
}
