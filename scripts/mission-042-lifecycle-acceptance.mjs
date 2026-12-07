#!/usr/bin/env node
/**
 * Mission 042: integrated autonomous-loop acceptance.
 *
 * One mission travels through admission, planning, workforce assignment, durable execution intent,
 * artifact persistence, independent verification, dependency advancement, restart recovery and
 * idempotent replay. The store is SQLite behind the same query shape the D1 repositories use; the
 * artifact directory is a real filesystem directory. This is simulated persistence, not proof of
 * Cloudflare D1 durability, and the report says so.
 *
 * Work is split across OS processes on purpose. A restart that starts from the same Python-style
 * object graph proves nothing; a fresh process can only continue from rows and files that survived.
 *
 * Usage: node scripts/mission-042-lifecycle-acceptance.mjs
 *        node scripts/mission-042-lifecycle-acceptance.mjs --partial <db> <artifacts> <mission> <calls>
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildMissionEnvironment } from "../mission-harness.mjs";
import { missionJobFor } from "../mission-pipeline.mjs";
import { createWorkforceV1Repository } from "../d1-workforce-v1-repository.mjs";
import { createWorkforceV1 } from "../ax-workforce-v1.mjs";

const SCRIPT = new URL(import.meta.url).pathname;
const MODE = String(process.argv[2] || "run").replace(/^--/, "");
const ROOT = process.cwd();
const QUIET = { log() {}, warn() {}, error() {}, info() {} };
const OBJECTIVE = "Produce a durable mission brief and prove the lifecycle after a restart";
const CRITERIA = ["A durable brief artifact is written", "The priority policy suite is independently verified"];
const TASKS = [
  { id: "t1", title: "Write the mission lifecycle brief", requires: ["content"], dependsOn: [], criteria: [0] },
  { id: "t2", title: "Run tests/ax-priority-policy.test.mjs", requires: ["testing"], dependsOn: ["t1"], criteria: [1] }
];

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
    if (registered.ok !== true) throw new Error("worker registration failed for " + agent.id + ": " + JSON.stringify(registered));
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
  return env;
}

/**
 * Wrap only the real executors, so every call is counted while the implementation and verification
 * remain the production path. The verifier is deliberately not wrapped.
 */
function countExecutions(env, callsPath) {
  for (const adapterId of ["content.brief", "qa.tests"]) {
    const real = env.executors[adapterId];
    if (typeof real !== "function") continue;
    env.executors[adapterId] = async (args) => {
      await appendFile(callsPath, JSON.stringify({ adapterId, taskId: args?.task?.id || null, pid: process.pid }) + "\n", "utf8");
      return real(args);
    };
  }
}

async function callsIn(callsPath) {
  try {
    return (await readFile(callsPath, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function tasksOf(mission) {
  return (mission?.tasks || []).map((task) => ({
    id: task.id,
    status: task.status,
    error: task.error || null,
    agentId: task.agentId || null,
    verifierAgentId: task.verifierAgentId || null,
    evidence: task.evidence || [],
    verificationEvidence: task.verificationEvidence || [],
    tests: task.tests || null
  }));
}

async function partialMode(dbPath, artifactsDir, missionId, callsPath) {
  const base = path.dirname(dbPath);
  // open() derives both paths from the base; the explicit names above are the durable locations.
  const env = await buildMissionEnvironment({
    rootDir: ROOT,
    artifactsDir,
    dbPath,
    maxTaskAttempts: 1,
    maxRepairs: 0,
    leases: leaseLayer,
    log: QUIET
  });
  try {
    await registerWorkers(env);
    countExecutions(env, callsPath);
    const executed = await env.missions.execute(missionId, { maxTasks: 1 });
    const loaded = await env.missions.get(missionId);
    console.log(JSON.stringify({
      pid: process.pid,
      base,
      executed: { status: executed.status, processed: executed.processed },
      mission: { id: loaded?.record?.id || missionId, status: loaded?.record?.status || null, tasks: tasksOf(loaded?.record) }
    }));
  } finally {
    env.close();
  }
}

function sha16(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

async function run() {
  const checks = [];
  const push = (name, ok, detail = null) => {
    checks.push({ name, ok: ok === true, detail });
    if (ok !== true) console.log("  detail " + name + ": " + JSON.stringify(detail).slice(0, 1200));
  };
  const bases = [];
  const makeBase = async (name) => {
    const base = await mkdtemp(path.join(tmpdir(), "habitat-mission-042-" + name + "-"));
    await mkdir(path.join(base, "artifacts"), { recursive: true });
    bases.push(base);
    return base;
  };

  // ── A: admission, duplicate submission, and an interrupted first process ──────────────────────
  const base = await makeBase("main");
  const callsPath = path.join(base, "executor-calls.jsonl");
  const artifactsDir = path.join(base, "artifacts");
  let missionId = null;
  {
    const env = await open(base);
    try {
      const first = await env.pipeline.submit({
        objective: OBJECTIVE,
        acceptanceCriteria: CRITERIA,
        tasks: TASKS,
        idempotencyKey: "mission-042-e2e-1"
      });
      push("admission.accepted", first.ok === true && /^msn_/.test(first.missionId || ""), first);
      missionId = first.missionId;
      const duplicate = await env.pipeline.submit({
        objective: OBJECTIVE,
        acceptanceCriteria: CRITERIA,
        tasks: TASKS,
        idempotencyKey: "mission-042-e2e-1"
      });
      push("admission.idempotent", duplicate.ok === true && duplicate.replay === true && duplicate.missionId === missionId, duplicate);
      const listed = await env.missions.list({ limit: 10 });
      push("admission.oneMission", listed.length === 1, { count: listed.length, ids: listed.map((item) => item.id) });
    } finally {
      env.close();
    }
  }

  // The first runtime executes only t1 and exits without completing the mission.
  const partial = JSON.parse(execFileSync(process.execPath, [SCRIPT, "--partial", path.join(base, "db.sqlite"), artifactsDir, missionId, callsPath], { encoding: "utf8" }).trim().split("\n").pop());
  push("restart.firstProcessExecutedOneTask", partial.pid !== process.pid && partial.executed?.processed === 1, partial);
  push("restart.firstProcessPersistedDependency", partial.mission?.status === "running" &&
    partial.mission.tasks.find((task) => task.id === "t1")?.status === "completed" &&
    partial.mission.tasks.find((task) => task.id === "t2")?.status === "pending", partial.mission);

  // ── B: a fresh process resumes from durable rows, verifies the artifact and advances t2 ───────
  {
    const env = await open(base);
    countExecutions(env, callsPath);
    try {
      const before = (await env.missions.get(missionId))?.record;
      push("restart.freshProcessReadsMission", before?.id === missionId && before?.status === "running", { status: before?.status, tasks: tasksOf(before) });
      push("restart.completedTaskNotRerunBeforeRecovery", (await callsIn(callsPath)).filter((entry) => entry.adapterId === "content.brief").length === 1, await callsIn(callsPath));

      const recovered = await env.missions.recover({ limit: 5 });
      const mission = (await env.missions.get(missionId))?.record;
      push("recovery.resumed", recovered.ok === true && recovered.recovered >= 1, { recovered, status: mission?.status, tasks: tasksOf(mission) });
      push("lifecycle.completed", mission?.status === "completed" && mission.tasks.every((task) => task.status === "completed"), tasksOf(mission));
      for (const task of mission?.tasks || []) {
        push("lifecycle.independentVerifier." + task.id, task.status === "completed" && task.verifierAgentId === "worker-verifier" &&
          task.evidence.length > 0 && task.verificationEvidence.length > 0, task);
      }

      const callsAfterRecovery = await callsIn(callsPath);
      push("duplicate.completedTaskNotRepeated", callsAfterRecovery.filter((entry) => entry.adapterId === "content.brief").length === 1, callsAfterRecovery);
      const beforeReplay = await callsIn(callsPath);
      await env.missions.recover({ limit: 5 });
      const afterReplay = await callsIn(callsPath);
      push("duplicate.recoveryReplayDoesNoWork", afterReplay.length === beforeReplay.length, { before: beforeReplay.length, after: afterReplay.length });

      const artifact = path.join(artifactsDir, "t1.md");
      const body = await readFile(artifact, "utf8");
      const digest = sha16(body);
      const t1 = mission.tasks.find((task) => task.id === "t1");
      const claimedDigest = String(t1.evidence.find((line) => line.startsWith("content.sha256=")) || "").split("=")[1] || null;
      push("artifact.persistedAcrossRestart", body.includes("# Write the mission lifecycle brief") && digest === claimedDigest, { bytes: Buffer.byteLength(body), digest, claimedDigest });

      // The verifier must be able to recompute the artifact after the writing process exited. The
      // stored workforce result carries changedFiles because the mission task summary does not.
      const result = env.workforce.results().find((entry) => entry.taskId === missionId + ".t1");
      // The workforce result records "verified"; the executor contract expects the implementer's
      // outcome ("completed") plus the exact evidence and files it claimed.
      const claimed = {
        status: result?.implementerStatus || "completed",
        evidence: result?.evidence || [],
        changedFiles: result?.changedFiles || [],
        tests: result?.tests || { ran: 0, passed: 0, failed: 0 }
      };
      const verification = await env.kit.verifyJob(missionJobFor({ task: t1, mission }), { taskId: "t1", implementation: { result: claimed } });
      push("artifact.independentlyVerifiableAfterRestart", verification.ok === true && verification.evidence.some((line) => line.includes("verifier:evidence_match=true")), verification);

      const events = await env.missions.events(missionId);
      const types = events.map((event) => event.type);
      push("event.lifecycleDurable", types.includes("mission.planned") && types.includes("task.assigned") &&
        types.includes("task.verified") && types.includes("mission.completed"), { types });

      const finalTasks = mission.tasks.map((task) => task.id + ":" + task.status).join(",");
      push("final.state", mission.status === "completed" && finalTasks === "t1:completed,t2:completed", { missionStatus: mission.status, finalTasks });
    } finally {
      env.close();
    }
  }

  // ── C: completed work is not repeated by a second recovery after another restart ──────────────
  {
    const env = await open(base);
    countExecutions(env, callsPath);
    try {
      const callsBefore = await callsIn(callsPath);
      await env.missions.recover({ limit: 5 });
      const callsAfter = await callsIn(callsPath);
      const mission = (await env.missions.get(missionId))?.record;
      push("restart.secondRecoveryNoWork", callsAfter.length === callsBefore.length, { before: callsBefore.length, after: callsAfter.length });
      push("restart.completedStateSurvives", mission?.status === "completed" && mission.tasks.every((task) => task.status === "completed"), tasksOf(mission));
    } finally {
      env.close();
    }
  }

  // ── D: failed verification blocks the dependent task ─────────────────────────────────────────
  {
    const failBase = await makeBase("verification");
    const env = await open(failBase, { verifierOverride: async () => ({ ok: false, evidence: ["verifier:rejected_by_acceptance"], tests: { ran: 1, passed: 0, failed: 1 } }) });
    try {
      const submitted = await env.pipeline.submit({
        objective: "Prove failed verification blocks downstream work",
        acceptanceCriteria: ["The first task is independently verified", "The dependent task only runs after verification"],
        tasks: [
          { id: "t1", title: "Write the blocked brief", requires: ["content"], dependsOn: [], criteria: [0] },
          { id: "t2", title: "Run tests/ax-priority-policy.test.mjs", requires: ["testing"], dependsOn: ["t1"], criteria: [1] }
        ],
        idempotencyKey: "mission-042-failed-verification"
      });
      const run = await env.pipeline.run(submitted.missionId, { maxRounds: 1 });
      const mission = (await env.missions.get(submitted.missionId))?.record;
      push("verification.failureDetected", run.status !== "completed" && mission?.status !== "completed", { runStatus: run.status, missionStatus: mission?.status, tasks: tasksOf(mission) });
      push("verification.failureRecorded", mission?.tasks[0]?.status === "failed" && /verification/i.test(String(mission?.tasks[0]?.error)), mission?.tasks[0]);
      push("verification.dependentBlocked", mission?.tasks[1]?.status === "pending", mission?.tasks[1]);
      const events = await env.missions.events(submitted.missionId);
      push("verification.escalationDurable", run.escalations.length >= 1 && run.escalations[0].durable === true &&
        events.some((event) => event.type === "mission.escalated"), { escalations: run.escalations, types: events.map((event) => event.type) });
    } finally {
      env.close();
    }
  }

  // ── E: retry exhaustion reaches a visible exhausted assignment and durable escalation ─────────
  {
    const retryBase = await makeBase("retry");
    const env = await open(retryBase, {
      executorOverrides: {
        "content.brief": async () => { throw new Error("transient adapter failure for acceptance"); }
      }
    });
    try {
      const submitted = await env.pipeline.submit({
        objective: "Exhaust the bounded retry budget safely",
        acceptanceCriteria: ["The failure is visible"],
        tasks: [{ id: "t1", title: "Attempt the transient brief", requires: ["content"], dependsOn: [], criteria: [0] }],
        idempotencyKey: "mission-042-retry-exhaustion"
      });
      const run = await env.pipeline.run(submitted.missionId, { maxRounds: 2 });
      const mission = (await env.missions.get(submitted.missionId))?.record;
      const assignment = env.workforce.assignments().find((entry) => entry.taskId === submitted.missionId + ".t1");
      const events = await env.missions.events(submitted.missionId);
      push("retry.exhaustedTask", mission?.status === "failed" && mission.tasks[0]?.status === "failed" &&
        mission.tasks[0]?.error === "attempts_exhausted", { missionStatus: mission?.status, task: mission?.tasks?.[0], runStatus: run.status });
      push("retry.exhaustedAssignmentVisible", assignment?.state === "exhausted", assignment);
      push("retry.escalationDurable", run.escalations.length >= 1 && run.escalations[0].durable === true &&
        events.some((event) => event.type === "mission.escalated"), { escalations: run.escalations, types: events.map((event) => event.type) });
    } finally {
      env.close();
    }
  }

  // ── F: independent replay after restart does not create a second mission ─────────────────────
  {
    const env = await open(base);
    try {
      const duplicate = await env.pipeline.submit({
        objective: OBJECTIVE,
        acceptanceCriteria: CRITERIA,
        tasks: TASKS,
        idempotencyKey: "mission-042-e2e-1"
      });
      const listed = await env.missions.list({ limit: 10 });
      push("idempotency.afterRestart", duplicate.ok === true && duplicate.replay === true &&
        duplicate.missionId === missionId && listed.length === 1, { duplicate, count: listed.length });
    } finally {
      env.close();
    }
  }

  const report = {
    at: new Date().toISOString(),
    mode: "simulated persistence: sqlite behind the D1 query shape, real filesystem artifacts",
    liveD1: false,
    missionId,
    checks,
    passed: checks.filter((check) => check.ok).length,
    failed: checks.filter((check) => !check.ok).length
  };
  const evidenceDir = path.join(ROOT, ".scratch", "mission-042");
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(path.join(evidenceDir, "lifecycle.json"), JSON.stringify(report, null, 2) + "\n", "utf8");

  for (const check of checks) console.log((check.ok ? "ok   " : "FAIL ") + check.name + (check.ok ? "" : " — " + JSON.stringify(check.detail).slice(0, 300)));
  console.log("\n" + report.passed + "/" + checks.length + " checks passed; mission " + missionId);
  if (report.failed > 0) {
    console.log("keeping failed-run workspaces: " + bases.join(", "));
    process.exitCode = 1;
  } else {
    for (const directory of bases) await rm(directory, { recursive: true, force: true });
  }
}

if (MODE === "run") {
  await run();
} else if (MODE === "partial") {
  await partialMode(process.argv[3], process.argv[4], process.argv[5], process.argv[6]);
} else {
  console.error("unknown mode: " + MODE);
  process.exitCode = 2;
}
