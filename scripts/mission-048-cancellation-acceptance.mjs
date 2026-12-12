#!/usr/bin/env node
/**
 * Mission 048: bounded cancellation and deadline acceptance.
 *
 * Proves that one execution context travels through every layer of the canonical stack:
 *
 *   bounded scheduler -> advance coordinator -> mission engine -> task executor -> durable event store
 *
 * The same AbortSignal, absolute deadline and run ID are observed at each layer, cancellation is
 * honoured at every safe boundary, an already-started task is allowed to finish its verification
 * boundary, and the interruption is written durably with its reason and run ID.
 *
 * Persistence is SQLite behind the same query shape as D1. This proves integration behaviour, not
 * live infrastructure: it records `liveD1: false`, and performs no merge, deployment, migration,
 * provider activation, external call or recurring execution.
 *
 * Usage: node scripts/mission-048-cancellation-acceptance.mjs
 */

import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildMissionEnvironment } from "../mission-harness.mjs";
import { createMissionRuntime } from "../ax-mission-runtime.mjs";
import { createAdvanceLoop, ADVANCE_STATUS } from "../ax-advance-loop.mjs";
import { createBoundedScheduler } from "../ax-bounded-scheduler.mjs";
import { createMemoryTickRuns } from "../ax-tick-run-repository.mjs";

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
const CRITERIA = ["The first task is verified.", "The second task runs tests/ax-priority-policy.test.mjs and is verified."];
const TASKS = [
  { id: "t1", title: "Write the brief", requires: ["content"], dependsOn: [], criteria: [0] },
  { id: "t2", title: "Run tests/ax-priority-policy.test.mjs", requires: ["testing"], dependsOn: ["t1"], criteria: [1] }
];

const checks = [];
const bases = [];
function push(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail: ok ? undefined : detail });
}

function spec(objective, tasks = TASKS, criteria = CRITERIA) {
  return { project: "habitat", objective, acceptanceCriteria: criteria, tasks };
}

function fakeControls({ state = "running", maxTickDurationMs = 2_000 } = {}) {
  const current = {
    state,
    limits: {
      maxConcurrentTasks: 1,
      maxTaskDurationMs: 120_000,
      maxAttempts: 3,
      retryBackoffMs: 30_000,
      maxQueueSize: 100,
      maxTasksPerTick: 3,
      maxTickDurationMs,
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

async function leaseLayer({ query }) {
  const { createWorkforceV1Repository } = await import("../d1-workforce-v1-repository.mjs");
  const { createWorkforceV1 } = await import("../ax-workforce-v1.mjs");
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
 * Wrap the real executors so a check can observe exactly which tasks started, in which order, and
 * abort or burn the deadline from inside a started task.
 */
function instrumentExecutors(env, onTask) {
  const seen = [];
  for (const adapterId of Object.keys(env.executors)) {
    const real = env.executors[adapterId];
    if (typeof real !== "function") continue;
    env.executors[adapterId] = async (args) => {
      const taskId = args?.task?.id || null;
      seen.push({ adapterId, taskId });
      return onTask({ adapterId, taskId, real, args });
    };
  }
  return seen;
}

async function open(base, { env: runtimeEnv = RUNTIME_ENV, onTask = null } = {}) {
  const env = await buildMissionEnvironment({
    rootDir: ROOT,
    artifactsDir: path.join(base, "artifacts"),
    dbPath: path.join(base, "db.sqlite"),
    maxTaskAttempts: 1,
    maxRepairs: 0,
    leases: leaseLayer,
    log: QUIET
  });
  await registerWorkers(env);

  const seen = onTask ? instrumentExecutors(env, onTask) : [];
  const engineCalls = [];
  const realAdvance = env.missions.advance;
  const engine = {
    ...env.missions,
    advance: async (input = {}) => {
      engineCalls.push({
        signal: input.signal || null,
        aborted: Boolean(input.signal?.aborted),
        deadlineMs: input.deadlineMs ?? null,
        runId: input.runId ?? null,
        limit: input.limit ?? null
      });
      return realAdvance(input);
    }
  };
  const service = {
    engine,
    store: env.missionStore,
    workforce: env.workforce,
    leases: env.leases
  };
  const runtime = createMissionRuntime({ env: runtimeEnv, service, query: env.query, log: QUIET });
  await runtime.initialize();
  return { env, engine, runtime, engineCalls, seen };
}

function applicationCalls(seen) {
  // The verifier is a separate executor invocation owned by the engine's verification boundary; it is
  // counted only when a check is about verification, never as a second task start.
  return seen.filter((entry) => entry.adapterId !== "verifier.recompute");
}

async function events(env, missionId) {
  return env.missionStore.events(missionId);
}

function missionEvents(list, type) {
  return list.filter((event) => event.type === type);
}

async function run() {
  // ── 1. One context travels the whole stack ────────────────────────────────────────────────
  {
    const base = await mkdtemp(path.join(tmpdir(), "m048-propagate-"));
    bases.push(base);
    const stack = await open(base, {
      onTask: async ({ real, args }) => real(args)
    });
    let runOnceSignal = null;
    let runOnceDeadline = null;
    const scheduler = createBoundedScheduler({
      controls: fakeControls({ maxTickDurationMs: 30_000 }),
      tickRuns: createMemoryTickRuns(),
      runOnce: async (context) => {
        runOnceSignal = context.signal;
        runOnceDeadline = context.deadlineMs;
        return { ok: true };
      },
      missions: { advance: (options) => stack.runtime.advance(options) },
      log: QUIET
    });
    await scheduler.configure({ enabled: true, maxTickDurationMs: 30_000, failureThreshold: 10 });

    const intake = await stack.runtime.intake(spec("Propagate one execution context through every layer"), {});
    const tick = await scheduler.tick({ trigger: "contract-propagation" });
    const call = stack.engineCalls.at(-1) || null;
    const mission = (await stack.runtime.mission(intake.missionId)).mission;
    const durable = await events(stack.env, intake.missionId);
    const runEvents = missionEvents(durable, "mission.run");

    push("layer.schedulerToEngine",
      tick.ok === true && engineCallsPresent(stack) && call !== null,
      { tick, calls: stack.engineCalls });
    push("layer.runIdPropagation",
      call?.runId === tick.runId && runEvents.length >= 1 && runEvents.every((event) => event.runId === tick.runId),
      { engineRunId: call?.runId, tickRunId: tick.runId, runEvents });
    push("layer.signalPropagation",
      call?.signal instanceof AbortSignal && call.signal === runOnceSignal && call.aborted === false,
      { sameSignalInstance: call?.signal === runOnceSignal });
    push("layer.deadlinePropagation",
      Number.isFinite(call?.deadlineMs) && Number.isFinite(runOnceDeadline) && call.deadlineMs >= runOnceDeadline - 5,
      { engineDeadline: call?.deadlineMs, runOnceDeadline });
    push("layer.executorReachedAndVerified",
      mission?.status === "completed" && applicationCalls(stack.seen).length === 2 &&
      mission.tasks.every((task) => task.status === "completed"),
      { missionStatus: mission?.status, seen: stack.seen, tasks: mission?.tasks?.map((task) => task.status) });
    stack.env.close();
  }

  // ── 2. Cancellation before any mission work ───────────────────────────────────────────────
  {
    const base = await mkdtemp(path.join(tmpdir(), "m048-before-"));
    bases.push(base);
    const stack = await open(base);
    const intake = await stack.runtime.intake(spec("Cancel before the mission starts"), {});
    const controller = new AbortController();
    controller.abort();
    const result = await stack.runtime.advance({ signal: controller.signal, runId: "cancel-before-work" });
    const mission = (await stack.runtime.mission(intake.missionId)).mission;
    const durable = await events(stack.env, intake.missionId);

    push("cancel.beforeMissionWork",
      result.ok === false && result.code === "advance_aborted" && result.blocked.includes("advance_aborted") &&
      stack.engineCalls.length === 0 &&
      mission.status === "planned" && stack.seen.length === 0 &&
      missionEvents(durable, "mission.run").length === 0,
      { result, engineCalls: stack.engineCalls, status: mission.status, seen: stack.seen, events: durable.map((event) => event.type) });
    stack.env.close();
  }

  // ── 3. Cancellation between tasks: a started task finishes, no later task starts ──────────
  {
    const base = await mkdtemp(path.join(tmpdir(), "m048-between-tasks-"));
    bases.push(base);
    const controller = new AbortController();
    const stack = await open(base, {
      onTask: async ({ taskId, real, args }) => {
        const outcome = await real(args);
        if (taskId === "t1") controller.abort();
        return outcome;
      }
    });
    const intake = await stack.runtime.intake(spec("Cancel between tasks"), {});
    const result = await stack.runtime.advance({ limit: 1, signal: controller.signal, runId: "cancel-between-tasks" });
    const mission = (await stack.runtime.mission(intake.missionId)).mission;
    const durable = await events(stack.env, intake.missionId);
    const interrupted = missionEvents(durable, "mission.interrupted");
    const t1 = mission.tasks.find((task) => task.id === "t1");
    const t2 = mission.tasks.find((task) => task.id === "t2");

    push("cancel.betweenTasks",
      result.ok === false && result.missions.code === "advance_aborted" && t2.status === "pending",
      { result, tasks: mission.tasks.map((task) => ({ id: task.id, status: task.status })) });
    push("cancel.noSubsequentTaskStarts",
      applicationCalls(stack.seen).map((entry) => entry.taskId).join(",") === "t1",
      { seen: stack.seen });
    push("cancel.startedTaskFinishesVerification",
      t1.status === "completed" && missionEvents(durable, "task.verified").length >= 1 &&
      Array.isArray(t1.verificationEvidence) && t1.verificationEvidence.length >= 1,
      { t1, verified: missionEvents(durable, "task.verified").length });
    push("cancel.interruptionIsDurable",
      interrupted.length === 1 &&
      interrupted[0].code === "advance_aborted" &&
      interrupted[0].runId === "cancel-between-tasks" &&
      Number(interrupted[0].processed) === 1,
      { interrupted });
    stack.env.close();
  }

  // ── 4. Cancellation between missions: the next mission is never started ──────────────────
  {
    const base = await mkdtemp(path.join(tmpdir(), "m048-between-missions-"));
    bases.push(base);
    const controller = new AbortController();
    let firstMissionId = null;
    const stack = await open(base, {
      onTask: async ({ real, args }) => {
        const outcome = await real(args);
        firstMissionId = args?.mission?.id || firstMissionId;
        controller.abort();
        return outcome;
      }
    });
    const oneTask = [{ id: "t1", title: "Write the brief", requires: ["content"], dependsOn: [], criteria: [0] }];
    const first = await stack.runtime.intake(spec("First mission that is cancelled", oneTask, [CRITERIA[0]]), {});
    const second = await stack.runtime.intake(spec("Second mission that must not start", oneTask, [CRITERIA[0]]), {});
    const result = await stack.runtime.advance({ limit: 2, signal: controller.signal, runId: "cancel-between-missions" });
    const otherId = firstMissionId === first.missionId ? second.missionId : first.missionId;
    const other = (await stack.runtime.mission(otherId)).mission;
    const otherEvents = await events(stack.env, otherId);

    push("cancel.betweenMissions",
      result.missions.code === "advance_aborted" && other.status === "planned" &&
      applicationCalls(stack.seen).length === 1 &&
      missionEvents(otherEvents, "mission.run").length === 0 &&
      missionEvents(otherEvents, "task.verified").length === 0,
      { firstMissionId, executed: firstMissionId, otherId, otherStatus: other.status, seen: stack.seen, otherEvents });
    stack.env.close();
  }

  // ── 5. An absolute deadline stops the loop at the same boundaries ────────────────────────
  {
    const base = await mkdtemp(path.join(tmpdir(), "m048-deadline-"));
    bases.push(base);
    // A wall-clock deadline makes this check depend on how fast the host is: under parallel load the
    // deadline can expire before the first task starts, so the check fails for a test-harness reason.
    // Freeze Date.now at the start and move it past the deadline only after the first task finishes.
    // The engine then stops at the between-task boundary on every host and under any parallel load.
    const clock = { now: Date.now() };
    const realDateNow = Date.now;
    Date.now = () => clock.now;
    let stack = null;
    let deadlineMs = null;
    try {
      stack = await open(base, {
        onTask: async ({ real, args }) => {
          const outcome = await real(args);
          if (Number.isFinite(deadlineMs)) clock.now = deadlineMs + 1;
          return outcome;
        }
      });
      const intake = await stack.runtime.intake(spec("A deadline stops the loop between tasks"), {});
      deadlineMs = clock.now + 500;
      const result = await stack.runtime.advance({ limit: 1, signal: new AbortController().signal, deadlineMs, runId: "deadline-between-tasks" });
    const mission = (await stack.runtime.mission(intake.missionId)).mission;
    const durable = await events(stack.env, intake.missionId);
    const interrupted = missionEvents(durable, "mission.interrupted");

    push("deadline.betweenTasks",
      result.ok === false && result.missions?.code === "deadline_exceeded" &&
      mission.tasks.find((task) => task.id === "t1").status === "completed" &&
      mission.tasks.find((task) => task.id === "t2").status === "pending" && applicationCalls(stack.seen).length === 1,
      { result, tasks: mission.tasks.map((task) => ({ id: task.id, status: task.status })), seen: stack.seen });
    push("deadline.interruptionIsDurable",
      interrupted.length === 1 && interrupted[0].code === "deadline_exceeded" &&
      interrupted[0].runId === "deadline-between-tasks",
      { interrupted });
    } finally {
      Date.now = realDateNow;
      stack?.env.close();
    }
  }

  // ── 6. An expired deadline is refused before any lane or mission starts ──────────────────
  {
    const base = await mkdtemp(path.join(tmpdir(), "m048-deadline-before-"));
    bases.push(base);
    const stack = await open(base);
    const intake = await stack.runtime.intake(spec("An expired deadline starts nothing"), {});
    const result = await stack.runtime.advance({ deadlineMs: Date.now() - 1, runId: "expired-before-work" });
    const mission = (await stack.runtime.mission(intake.missionId)).mission;

    push("deadline.beforeMissionWork",
      result.ok === false && result.code === "deadline_exceeded" && result.blocked.includes("deadline_exceeded") &&
      stack.engineCalls.length === 0 &&
      mission.status === "planned" && stack.seen.length === 0,
      { result, engineCalls: stack.engineCalls, status: mission.status, seen: stack.seen });
    stack.env.close();
  }

  // ── 7. recover() is the same function, not a second progression path ────────────────────
  {
    const base = await mkdtemp(path.join(tmpdir(), "m048-alias-"));
    bases.push(base);
    const stack = await open(base);
    const engine = stack.env.missions;
    const source = readFileSync(new URL("../ax-mission-engine.mjs", import.meta.url), "utf8");
    const recoverAssignments = source.match(/recover:\s*([A-Za-z_$][\w$]*)/g) || [];

    push("advancement.recoverIsAlias",
      typeof engine.advance === "function" && engine.recover === engine.advance &&
      recoverAssignments.every((line) => /recover:\s*advance\b/.test(line)),
      { identity: engine.recover === engine.advance, recoverAssignments });
    stack.env.close();
  }

  // ── 8. Work-order and mission-graph lanes cannot continue after an abort ────────────────
  {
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
      log: QUIET
    });
    const report = await loop.advance({ signal: controller.signal, runId: "lanes-stop" });

    push("lanes.workOrderAndGraphStopAfterAbort",
      report.ok === false && report.status === ADVANCE_STATUS.BLOCKED && report.code === "advance_aborted" &&
      calls.scan === 0 && calls.recover === 0 && calls.graph === 0 &&
      report.workOrders.code === "advance_aborted" && report.graph.code === "advance_aborted",
      { report, calls });
  }

  // ── 9. A bounded scheduler timeout aborts the pass and records it durably ──────────────
  {
    let observed = null;
    const controls = fakeControls({ maxTickDurationMs: 1_200 });
    const tickRuns = createMemoryTickRuns();
    const missions = {
      advance: async ({ signal, deadlineMs, runId }) => {
        observed = { signal, deadlineMs, runId };
        await new Promise(() => {});
      }
    };
    const scheduler = createBoundedScheduler({
      controls,
      tickRuns,
      runOnce: async () => ({ ok: true }),
      missions,
      log: QUIET
    });
    await scheduler.configure({ enabled: true, maxTickDurationMs: 1_200, failureThreshold: 10 });
    const tick = await scheduler.tick({ trigger: "scheduler-timeout" });
    const latest = await tickRuns.latest();

    push("scheduler.timeoutAbortsAndRecords",
      tick.ok === false && tick.outcome === "interrupted" && tick.code === "duration_exceeded_unsettled" &&
      observed?.signal.aborted === true && Number.isFinite(observed.deadlineMs) &&
      observed.runId === tick.runId && latest?.outcome === "interrupted" && latest?.runId === tick.runId,
      { tick, observed, latest });
  }

  // ── 10. Disabled missions are SKIPPED, never a failed scheduler tick ────────────────────
  {
    const base = await mkdtemp(path.join(tmpdir(), "m048-disabled-"));
    bases.push(base);
    const stack = await open(base, { env: { ...RUNTIME_ENV, HABITAT_MISSIONS_ENABLED: "false" } });
    const disabled = await stack.runtime.advance({ runId: "disabled-skip" });
    const scheduler = createBoundedScheduler({
      controls: fakeControls({ maxTickDurationMs: 2_000 }),
      tickRuns: createMemoryTickRuns(),
      runOnce: async () => ({ ok: true }),
      missions: { advance: (options) => stack.runtime.advance(options) },
      log: QUIET
    });
    await scheduler.configure({ enabled: true, maxTickDurationMs: 2_000, failureThreshold: 10 });
    const tick = await scheduler.tick({ trigger: "missions-disabled" });

    push("disabled.missionsSkippedNotFailed",
      disabled.ok === true && disabled.skipped === true && disabled.status === ADVANCE_STATUS.SKIPPED &&
      disabled.code === "missions_disabled" &&
      tick.ok === true && tick.outcome === "ok" && tick.result?.missions?.skipped === true,
      { disabled, tick });
    stack.env.close();
  }

  const report = {
    at: NOW(),
    mission: "048",
    layers: ["bounded scheduler", "advance coordinator", "mission engine", "task executor", "durable event store"],
    mode: "SQLite behind the D1 query shape; real engine, coordinator, scheduler and executors",
    liveD1: false,
    merged: false,
    deployed: false,
    migrated: false,
    recurringEnabled: false,
    externalCalls: false,
    checks,
    passed: checks.filter((check) => check.ok).length,
    failed: checks.filter((check) => !check.ok).length
  };
  const evidenceDir = path.join(ROOT, ".scratch", "mission-048");
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(path.join(evidenceDir, "acceptance.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  for (const check of checks) {
    console.log((check.ok ? "ok   " : "FAIL ") + check.name + (check.ok ? "" : " — " + JSON.stringify(check.detail).slice(0, 500)));
  }
  console.log("\n" + report.passed + "/" + checks.length + " checks passed");
  if (report.failed > 0) {
    console.log("keeping failed-run workspaces: " + bases.join(", "));
    process.exitCode = 1;
  } else {
    for (const directory of bases) await rm(directory, { recursive: true, force: true });
  }
}

function engineCallsPresent(stack) {
  return Array.isArray(stack.engineCalls) && stack.engineCalls.length >= 1;
}

await run();
