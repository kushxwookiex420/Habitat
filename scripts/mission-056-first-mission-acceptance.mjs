#!/usr/bin/env node
/**
 * Mission 056 acceptance — the bounded worker path, end to end.
 *
 * Runs the real mission engine, the real durable workforce, and the real in-process worker kit on
 * SQLite behind the D1 query shape. Nothing here is staging: this proves the worker path itself, so a
 * live staging run can be judged against a known-good baseline.
 *
 * Checks:
 *   claim.eligibleOnlyAdapter      an agent whose adapter has no executor is never selected
 *   claim.duplicateNoSecondWork    a replay after completion creates no second assignment
 *   result.completedAndVerified    implementer and verifier are different agents with own evidence
 *   result.durableReadback         the mission is read back from a fresh connection
 *   verifier.rejectsInvalid        a failing verifier cannot produce a completed mission
 *   timeout.notMarkedComplete      an expired deadline leaves the task incomplete, then recovers
 *   capacity.released              a completed assignment leaves no active capacity behind
 *   capacity.refusedAtLimit        a second task beyond maxConcurrent is refused, then admitted
 *   production.refused             the staging driver refuses every production host
 *   boundary.noPushExecution       no workflow can be started by a push to a request file
 *
 * Run: node scripts/mission-056-first-mission-acceptance.mjs
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildMissionEnvironment } from "../mission-harness.mjs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { PRODUCTION_HOSTS, independentlyRecomputed, resolveOrigin } from "./staging-first-mission.mjs";

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, ".scratch", "mission-056");
const DB_PATH = path.join(OUT_DIR, "acceptance.sqlite");
const NOW = () => new Date().toISOString();

const checks = [];
function check(name, ok, detail = null) {
  checks.push({ name, ok: ok === true, detail });
  console.log((ok === true ? "ok   " : "FAIL ") + name + (detail ? " — " + detail : ""));
}

const MISSION = {
  objective: "Analyse the repository tests tree and report deterministic evidence",
  acceptanceCriteria: ["The repository tests tree is analysed and its evidence is independently recomputed"],
  tasks: [{ id: "t1", title: "Analyse the repository tests tree", requires: ["engineering"], dependsOn: [], criteria: [0] }]
};

async function environment({ dbPath = ":memory:", verifierOverride = null, ready = null } = {}) {
  const env = await buildMissionEnvironment({ rootDir: ROOT, artifactsDir: ".scratch/mission-056/artifacts", dbPath, verifierOverride, log: { log() {}, warn() {}, error() {} } });
  if (ready) await ready(env);
  return env;
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  await rm(DB_PATH, { force: true });

  // ---------------------------------------------------------------- claim + result + durability
  let decoyRegistered = false;
  const env = await environment({
    dbPath: DB_PATH,
    ready: async (e) => {
      const adapter = await e.workforce.registerAdapter({ id: "habitat-planner", kind: "coding", description: "plan-only decoy", execute: async () => ({ ok: true }), health: async () => ({ status: "healthy" }) });
      const agent = await e.workforce.registerAgent({
        id: "decoy.planner",
        name: "Decoy planner",
        specialty: "engineering",
        adapterId: "habitat-planner",
        capabilities: ["engineering"],
        permissions: { allowed: ["engineering"], denied: [] },
        availability: { maxConcurrent: 2 }
      });
      decoyRegistered = adapter.ok === true && agent.ok === true;
    }
  });

  const submitted = await env.pipeline.submit({ ...MISSION, idempotencyKey: "mission-056-acceptance" });
  check("submit.accepted", submitted.ok === true, submitted.code || submitted.missionId);
  const missionId = submitted.missionId;

  // The repository returns the stored record wrapped; the view is the record itself.
  const view = (stored) => stored?.record || stored || null;
  const advance = await env.missions.advance({ missionId, limit: 5 });
  const mission = view(await env.missions.get(missionId));
  const task = mission?.tasks?.[0] || {};

  check("claim.eligibleOnlyAdapter", decoyRegistered && task.agentId === "worker-engineering", "agentId=" + task.agentId);
  check(
    "result.completedAndVerified",
    mission?.status === "completed" &&
      task.status === "completed" &&
      Boolean(task.verifierAgentId) &&
      task.verifierAgentId !== task.agentId &&
      Array.isArray(task.evidence) && task.evidence.length > 0 &&
      // A read-only analysis task runs no suite; the proof is the verifier's own recomputation.
      independentlyRecomputed(task.verificationEvidence) &&
      Number(task.tests?.failed || 0) === 0,
    "status=" + mission?.status + " agent=" + task.agentId + " verifier=" + task.verifierAgentId + " tests=" + JSON.stringify(task.tests)
  );

  // Fresh connection, same file: the mission must be readable without the process that wrote it.
  let readback = null;
  try {
    const db2 = new DatabaseSync(DB_PATH);
    const query2 = async (sql, params = []) => {
      const statement = db2.prepare(sql);
      return /^\s*select/i.test(sql) ? statement.all(...params) : (statement.run(...params), [{ changes: 0 }]);
    };
    const store2 = createMissionRepository({ query: query2, now: NOW });
    readback = view(await store2.get(missionId));
    db2.close();
  } catch (error) {
    readback = null;
  }
  check(
    "result.durableReadback",
    readback?.status === mission?.status && readback?.tasks?.[0]?.verifierAgentId === task.verifierAgentId,
    "readback=" + (readback?.status || "none")
  );

  const key = mission?.tasks?.[0]?.id ? String(missionId) + "." + mission.tasks[0].id : null;
  const activeForTask = () => env.workforce.assignments().filter((item) => item.taskId === key && item.state === "active").length;
  const assignmentsBefore = env.workforce.assignments().filter((item) => item.taskId === key).length;
  await env.missions.advance({ missionId, limit: 5 });
  const assignmentsAfter = env.workforce.assignments().filter((item) => item.taskId === key).length;
  const missionAfter = view(await env.missions.get(missionId));
  check("claim.duplicateNoSecondWork", assignmentsAfter === assignmentsBefore && missionAfter?.status === "completed", "assignments " + assignmentsBefore + "->" + assignmentsAfter);
  check("capacity.released", activeForTask() === 0, "active=" + activeForTask());

  // ---------------------------------------------------------------- capacity refusal and release
  const cap = await environment({
    ready: async (e) => {
      await e.workforce.registerAdapter({ id: "cap.adapter", kind: "coding", description: "capacity probe", execute: async () => ({ ok: true }), health: async () => ({ status: "healthy" }) });
      await e.workforce.registerAgent({
        id: "capacity.worker",
        name: "Capacity worker",
        specialty: "engineering",
        adapterId: "cap.adapter",
        capabilities: ["engineering"],
        permissions: { allowed: ["engineering"], denied: [] },
        availability: { maxConcurrent: 1 }
      });
    }
  });
  const firstAssign = await cap.workforce.assign({ taskId: "cap-task-1", agentId: "capacity.worker" });
  const secondAssign = await cap.workforce.assign({ taskId: "cap-task-2", agentId: "capacity.worker" });
  await cap.workforce.release({ assignmentId: firstAssign.assignmentId, state: "released", reason: "capacity probe" });
  const thirdAssign = await cap.workforce.assign({ taskId: "cap-task-2", agentId: "capacity.worker" });
  check(
    "capacity.refusedAtLimit",
    firstAssign.ok === true && secondAssign.code === "agent_at_capacity" && thirdAssign.ok === true,
    "second=" + secondAssign.code + " third=" + (thirdAssign.ok === true)
  );

  // ---------------------------------------------------------------- verifier rejects invalid work
  const rejecting = await environment({
    verifierOverride: async () => ({ ok: false, evidence: ["verifier:recomputed=false", "verifier:evidence_match=false"], tests: { ran: 1, passed: 0, failed: 1 } })
  });
  const badSubmit = await rejecting.pipeline.submit({ ...MISSION, objective: MISSION.objective + " (rejecting verifier)", idempotencyKey: "mission-056-reject" });
  await rejecting.missions.advance({ missionId: badSubmit.missionId, limit: 5 });
  const badMission = (await rejecting.missions.get(badSubmit.missionId))?.record || null;
  check(
    "verifier.rejectsInvalid",
    badMission?.status !== "completed" && badMission?.tasks?.[0]?.status === "failed" && Boolean(badMission?.tasks?.[0]?.error),
    "status=" + badMission?.status + " error=" + badMission?.tasks?.[0]?.error
  );

  // ---------------------------------------------------------------- deadline then recovery
  const timing = await environment();
  const timedSubmit = await timing.pipeline.submit({ ...MISSION, objective: MISSION.objective + " (deadline)", idempotencyKey: "mission-056-deadline" });
  await timing.missions.advance({ missionId: timedSubmit.missionId, deadlineMs: 1 });
  const afterDeadline = (await timing.missions.get(timedSubmit.missionId))?.record || null;
  const deadlineTask = afterDeadline?.tasks?.[0] || {};
  const notAdvanced = afterDeadline?.status !== "completed" && deadlineTask.status !== "completed";
  await timing.missions.advance({ missionId: timedSubmit.missionId, limit: 5 });
  const recovered = (await timing.missions.get(timedSubmit.missionId))?.record || null;
  check(
    "timeout.notMarkedComplete",
    notAdvanced && recovered?.status === "completed" && Boolean(recovered?.tasks?.[0]?.verifierAgentId),
    "afterDeadline=" + afterDeadline?.status + " recovered=" + recovered?.status
  );

  // ---------------------------------------------------------------- boundaries
  const refused = PRODUCTION_HOSTS.map((host) => resolveOrigin("https://" + host));
  check("production.refused", refused.every((result) => result.ok === false && result.code === "refuses_production"), "hosts=" + PRODUCTION_HOSTS.length);

  let pushExecution = [];
  try {
    const { readdirSync } = await import("node:fs");
    const dir = path.join(ROOT, ".github", "workflows");
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".yml"))) {
      const source = await readFile(path.join(dir, file), "utf8");
      const on = source.slice(source.search(/^on:/m));
      const block = on.slice(0, on.search(/^(permissions|concurrency|jobs|env|defaults):/m));
      if (/^\s{2}push:/m.test(block) && /-\s*\.github\/[^\s]*request/i.test(block.replace(/["']/g, ""))) pushExecution.push(file);
    }
  } catch {
    pushExecution = ["scan_failed"];
  }
  check("boundary.noPushExecution", pushExecution.length === 0, pushExecution.join(",") || "none");

  const passed = checks.filter((item) => item.ok).length;
  const report = {
    at: NOW(),
    command: "node scripts/mission-056-first-mission-acceptance.mjs",
    execution: "in-process real worker kit on SQLite behind the D1 query shape",
    infrastructure: { liveD1: false, liveStagingService: false, productionTouched: false, externalCalls: false },
    missionId,
    advance: { ok: advance?.ok === true, code: advance?.code || null },
    checks,
    passed,
    failed: checks.length - passed
  };
  await writeFile(path.join(OUT_DIR, "acceptance.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log("\n" + passed + "/" + checks.length + " checks passed · report: .scratch/mission-056/acceptance.json");
  await rm(path.join(ROOT, ".scratch", "mission-056", "artifacts"), { recursive: true, force: true });
  if (passed !== checks.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error("MISSION_056_ACCEPTANCE_FAILED", String(error?.stack || error));
  process.exitCode = 1;
});
