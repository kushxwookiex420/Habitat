#!/usr/bin/env node
/**
 * Mission 067 — one bounded live staging autonomy proof.
 *
 * Read-only preflight against the deployed staging service and the staging D1 database, then one
 * two-task read-only mission, exactly one scheduler tick, and a fresh D1 hydration. `verify` mode is
 * the post-restart read-only pass. It never deploys, migrates, changes credentials, enables providers,
 * sends notifications, or submits a second mission.
 */

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createD1WorkforceRepository } from "../d1-workforce-repository.mjs";
import { createDurableWorkforce } from "../ax-durable-workforce.mjs";
import { missionIdFor } from "../ax-mission-engine.mjs";

const BASE = String(process.env.STAGING_BASE_URL || "https://habitat-staging-e3ie.onrender.com").replace(/\/$/, "");
const TOKEN = String(process.env.HABITAT_AX_COMMAND_TOKEN || "").trim();
const EXPECTED = String(process.env.HABITAT_EXPECTED_STAGING_COMMIT || "").trim();
const CF_ACCOUNT = String(process.env.CF_ACCOUNT || "").trim();
const CF_TOKEN = String(process.env.CF_TOKEN || "").trim();
const STAGING_DB = String(process.env.STAGING_DB || "").trim();
const PROD_DB = String(process.env.PROD_DB || "").trim();
const RUN_KEY = String(process.env.HABITAT_MISSION_IDEMPOTENCY_KEY || "").trim();
const NOW = () => new Date().toISOString();
const TERMINAL = new Set(["completed", "failed", "blocked", "cancelled"]);
const PROJECT = "staging-live-autonomy-067";
const OBJECTIVE = "Mission 067: two independent read-only repository analyses on staging";
const CRITERIA = [
  "The repository tests tree is analysed and independently recomputed for task one",
  "The repository tests tree is analysed and independently recomputed for task two"
];
const TASKS = [
  { id: "t1", title: "Analyse the repository tests tree for mission 067 task one", requires: ["engineering"], dependsOn: [], criteria: [0] },
  { id: "t2", title: "Analyse the repository tests tree for mission 067 task two", requires: ["engineering"], dependsOn: [], criteria: [1] }
];

function arg(name, fallback = null) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? String(process.argv[index + 1] || "") : fallback;
}

const MODE = arg("--mode", "submit");
const MISSION_INPUT = arg("--mission", "");
const OUT = arg("--out", ".scratch/mission-067/evidence.json");
const IDEMPOTENCY_KEY = RUN_KEY || `mission-067-live-${Date.now()}`;
const EXPECTED_MISSION_ID = missionIdFor({ project: PROJECT, objective: OBJECTIVE, idempotencyKey: IDEMPOTENCY_KEY });

const report = {
  schemaVersion: 1,
  mission: "067",
  mode: MODE,
  at: NOW(),
  expected: { commit: EXPECTED, idempotencyKey: IDEMPOTENCY_KEY, missionId: EXPECTED_MISSION_ID },
  production: { touched: false, requestsToProductionHosts: 0 },
  preflight: null,
  submit: null,
  tick: null,
  polls: [],
  proof: null,
  outcome: null
};

function clean(value, max = 300) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function safeError(error) {
  const text = String(error?.message || error || "unknown");
  return text.replace(/https?:\/\/\S+/g, "[url]").slice(0, 240);
}

async function request(pathname, { method = "GET", body = null } = {}) {
  const headers = { Accept: "application/json" };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  if (body !== null) headers["Content-Type"] = "application/json";
  const response = await fetch(BASE + pathname, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000)
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* preserve the HTTP result */ }
  return { status: response.status, ok: response.ok, json, text: text.slice(0, 800) };
}

function pickTask(task) {
  return {
    id: task?.id || null,
    status: task?.status || null,
    agentId: task?.agentId || null,
    verifierAgentId: task?.verifierAgentId || null,
    assignmentId: task?.assignmentId || null,
    evidence: Array.isArray(task?.evidence) ? task.evidence.slice(0, 12) : [],
    verificationEvidence: Array.isArray(task?.verificationEvidence) ? task.verificationEvidence.slice(0, 12) : [],
    tests: task?.tests || null,
    error: task?.error || null
  };
}

function pickAssignment(assignment) {
  return assignment && {
    id: assignment.id,
    taskId: assignment.taskId,
    agentId: assignment.agentId,
    state: assignment.state,
    attempts: assignment.attempts,
    assignedAt: assignment.assignedAt || null,
    updatedAt: assignment.updatedAt || null
  };
}

async function readWorkforce() {
  if (!CF_ACCOUNT || !CF_TOKEN || !STAGING_DB) throw new Error("staging D1 read credentials are absent");
  if (STAGING_DB === PROD_DB) throw new Error("staging database identity equals production");
  const base = createD1WorkforceRepository({ accountId: CF_ACCOUNT, databaseId: STAGING_DB, apiToken: CF_TOKEN });
  // Hydration is read-only. The production constructor's initialize() would re-apply DDL; this wrapper
  // intentionally makes it a no-op so the proof cannot create or alter a table.
  const repository = Object.freeze({ ...base, initialize: async () => ({ ok: true, readOnly: true }) });
  const workforce = createDurableWorkforce({ repository, adapters: [], log: { error() {}, warn() {}, log() {} } });
  await workforce.hydrate();
  const assignments = workforce.assignments();
  return {
    repository,
    workforce,
    assignments,
    active: assignments.filter(item => item.state === "active"),
    asg0005: assignments.find(item => item.id === "asg_0005") || null,
    workers: workforce.agents().map(worker => ({ id: worker.id, specialty: worker.specialty, adapterId: worker.adapterId, health: worker.health, activeAssignments: worker.activeAssignments })),
    counts: workforce.summarize(),
    d1: { stagingHint: STAGING_DB.slice(0, 8) + "…", productionDiffers: STAGING_DB !== PROD_DB }
  };
}

function samePreserved(before, after) {
  if (!before || !after) return { same: false, missing: !before ? "before" : "after" };
  const fields = ["id", "taskId", "agentId", "state", "attempts", "assignedAt", "updatedAt"];
  const changed = fields.filter(field => String(before[field] ?? "") !== String(after[field] ?? ""));
  return { same: changed.length === 0, changed, before: pickAssignment(before), after: pickAssignment(after) };
}

async function preflight() {
  const health = await request("/health");
  if (health.status !== 200) throw new Error(`health HTTP ${health.status}`);
  if (health.json?.health?.status !== undefined && health.json.health.status !== "ok") {
    throw new Error("health reported not ok");
  }
  if (String(health.json?.commit || "") !== EXPECTED) throw new Error("health commit mismatch");
  if (EXPECTED !== "31c0e6f429cc9cd406b740674933002e7482a6a3") throw new Error("unexpected approved commit");

  const status = await request("/system/status");
  if (status.status !== 200) throw new Error(`system status HTTP ${status.status}`);
  const env = status.json?.components?.environment || {};
  if (env.name !== "staging") throw new Error("environment is not staging");
  if (env.databaseGuardActive !== true) throw new Error("staging database guard is not active");
  if (env.productionDatabaseRefused !== false) throw new Error("production database refusal is not active");

  const d1 = await readWorkforce();
  if (!d1.asg0005) throw new Error("asg_0005 is missing");
  // The 4/3 baseline is a submission gate. Verify mode must still be able to read a mission after
  // its own assignment row exists; it records the new counts rather than assuming they cannot change.
  if (MODE === "submit") {
    if (d1.assignments.length !== 4) throw new Error(`assignment total changed: ${d1.assignments.length}`);
    if (d1.active.length !== 3) throw new Error(`active assignment count changed: ${d1.active.length}`);
  }

  // An authenticated read of a deliberately absent mission proves the route requires and accepts
  // the owner credential without creating anything.
  const authProbe = await request("/ax/missions/msn_067_probe");
  if (![200, 404].includes(authProbe.status)) throw new Error(`mission auth probe HTTP ${authProbe.status}`);

  const snapshot = {
    health: { http: health.status, at: NOW(), commit: health.json?.commit || null, habitat: health.json?.habitat || null, backend: health.json?.backend || null, brain: health.json?.brain || null },
    identity: env,
    storage: status.json?.components?.storage || null,
    workforce: status.json?.components?.workforce?.counts || null,
    missions: status.json?.components?.missions?.counts || null,
    authProbe: { http: authProbe.status, code: authProbe.json?.code || null },
    d1: { ...d1.d1, assignmentTotal: d1.assignments.length, activeCount: d1.active.length, asg0005: pickAssignment(d1.asg0005), active: d1.active.map(pickAssignment), assignments: d1.assignments.map(pickAssignment), workers: d1.workers }
  };
  return { snapshot, d1 };
}

async function submitAndRun() {
  const body = {
    objective: OBJECTIVE,
    acceptanceCriteria: CRITERIA,
    tasks: TASKS,
    constraints: ["read-only", "no external action", "no deploy", "no spend"],
    project: PROJECT,
    idempotencyKey: IDEMPOTENCY_KEY
  };
  let submitted = null;
  try {
    submitted = await request("/ax/missions", { method: "POST", body });
  } catch (error) {
    submitted = { status: 0, ok: false, json: null, error: safeError(error) };
  }
  report.submit = {
    http: submitted.status,
    ok: submitted.ok === true,
    code: submitted.json?.code || null,
    replay: submitted.json?.replay === true,
    missionId: submitted.json?.mission?.missionId || null,
    error: submitted.error || submitted.json?.error || null
  };

  let missionId = submitted.json?.mission?.missionId || null;
  if (!missionId) {
    // Ambiguous response: read the deterministic id back once. Never submit a second time.
    const read = await request("/ax/missions/" + encodeURIComponent(EXPECTED_MISSION_ID));
    if (read.status === 200 && read.json?.mission?.missionId) {
      missionId = read.json.mission.missionId;
      report.submit.readback = { http: read.status, missionId };
    }
  }
  if (!missionId) throw new Error("mission submission returned no id and deterministic readback found none");
  if (missionId !== EXPECTED_MISSION_ID) throw new Error("mission id does not match the fresh idempotency key");

  const tick = await request("/ax/command/scheduler/tick", { method: "POST", body: { trigger: "mission-067-one-shot" } });
  report.tick = { http: tick.status, ok: tick.json?.ok === true, code: tick.json?.code || null, trigger: "mission-067-one-shot" };
  if (!tick.ok || tick.json?.ok !== true) throw new Error(`scheduler tick failed HTTP ${tick.status}`);

  const deadline = Date.now() + 120_000;
  let mission = submitted.json?.mission || null;
  while (Date.now() < deadline) {
    const read = await request("/ax/missions/" + encodeURIComponent(missionId));
    if (read.status === 200 && read.json?.mission) {
      mission = read.json.mission;
      report.polls.push({ at: NOW(), status: mission.status, tasks: (mission.tasks || []).map(task => ({ id: task.id, status: task.status })) });
      if (TERMINAL.has(mission.status)) break;
    } else {
      report.polls.push({ at: NOW(), error: read.json?.code || `http_${read.status}` });
    }
    await new Promise(resolve => setTimeout(resolve, 2_000));
  }
  if (!mission || !TERMINAL.has(mission.status)) throw new Error(`mission did not reach a terminal state: ${mission?.status || "unknown"}`);
  return { missionId, mission };
}

async function verifyCompletion(missionId, mission, before) {
  const tasks = (mission?.tasks || []).map(pickTask);
  if (mission.status !== "completed") throw new Error(`mission status ${mission.status}, not completed`);
  if (tasks.length !== 2) throw new Error(`expected 2 tasks, found ${tasks.length}`);
  for (const task of tasks) {
    if (task.status !== "completed") throw new Error(`task ${task.id} status ${task.status}`);
    if (!task.verifierAgentId || task.verifierAgentId === task.agentId) throw new Error(`task ${task.id} lacks an independent verifier`);
    if (!task.verificationEvidence.includes("verifier:recomputed=true") || !task.verificationEvidence.includes("verifier:evidence_match=true")) {
      throw new Error(`task ${task.id} lacks recomputed evidence`);
    }
    if (!task.evidence.some(line => /^eng\.tree_sha256=/.test(line))) throw new Error(`task ${task.id} lacks a tree digest`);
  }

  const after = await readWorkforce();
  const rows = [];
  for (const task of tasks) {
    const key = missionId + "." + task.id;
    const assignment = after.assignments.find(item => item.taskId === key) || (task.assignmentId ? after.repository.getAssignment(task.assignmentId) : null);
    const resolved = assignment && typeof assignment.then === "function" ? await assignment : assignment;
    if (!resolved) throw new Error(`assignment for ${task.id} is missing`);
    if (resolved.taskId !== key) throw new Error(`assignment ownership mismatch for ${task.id}`);
    if (resolved.state === "active") throw new Error(`assignment for ${task.id} is still active`);
    rows.push({ taskId: task.id, assignment: pickAssignment(resolved), nonActive: true, exactReleased: resolved.state === "released" });
  }
  const preserved = samePreserved(before.asg0005, after.asg0005);
  if (!preserved.same) throw new Error("asg_0005 changed");
  const missionActive = after.active.filter(item => String(item.taskId).startsWith(missionId + "."));
  if (missionActive.length !== 0) throw new Error("mission still has active assignments");

  return {
    missionId,
    status: mission.status,
    tasks,
    completed: tasks.every(task => task.status === "completed"),
    verified: tasks.every(task => task.verifierAgentId && task.verifierAgentId !== task.agentId),
    assignments: rows,
    allNonActive: rows.every(row => row.nonActive),
    exactReleasedStates: rows.every(row => row.exactReleased),
    preserved,
    after: {
      assignmentTotal: after.assignments.length,
      activeCount: after.active.length,
      active: after.active.map(pickAssignment),
      counts: after.counts,
      asg0005: pickAssignment(after.asg0005)
    }
  };
}

async function verifyOnly(missionId) {
  const read = await request("/ax/missions/" + encodeURIComponent(missionId));
  if (read.status !== 200 || !read.json?.mission) throw new Error(`mission read HTTP ${read.status}`);
  report.observed = { missionId, mission: read.json.mission, events: read.json.events || [] };
  return { missionId, mission: read.json.mission, events: read.json.events || [] };
}

async function main() {
  if (!TOKEN) throw new Error("HABITAT_AX_COMMAND_TOKEN is absent; no mission request was sent");
  if (!EXPECTED) throw new Error("expected staging commit is absent");
  if (MODE !== "submit" && MODE !== "verify") throw new Error("mode must be submit or verify");
  if (MODE === "verify" && !MISSION_INPUT) throw new Error("verify mode requires --mission");

  const checked = await preflight();
  report.preflight = checked.snapshot;

  if (MODE === "verify") {
    const read = await verifyOnly(MISSION_INPUT);
    report.proof = await verifyCompletion(read.missionId, read.mission, checked.d1);
    report.proof.events = read.events.map(event => ({ at: event.at, type: event.type, taskId: event.taskId || null, code: event.code || null }));
    report.outcome = { state: report.proof.completed && report.proof.verified && report.proof.allNonActive ? "VERIFIED" : "FAILED" };
    return;
  }

  const submitted = await submitAndRun();
  report.observed = { missionId: submitted.missionId, mission: submitted.mission, events: [] };
  report.proof = await verifyCompletion(submitted.missionId, submitted.mission, checked.d1);
  report.proof.events = (await request("/ax/missions/" + encodeURIComponent(submitted.missionId))).json?.events?.map(event => ({ at: event.at, type: event.type, taskId: event.taskId || null, code: event.code || null })) || [];
  report.outcome = { state: "VERIFIED", code: null };
}

try {
  await main();
} catch (error) {
  report.outcome = { state: "FAILED", code: safeError(error) };
  console.error("MISSION_067_FAILED: " + safeError(error));
  process.exitCode = 1;
} finally {
  const file = path.join(process.cwd(), OUT);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(JSON.stringify({
    mode: report.mode,
    outcome: report.outcome,
    missionId: report.proof?.missionId || report.submit?.missionId || null,
    preflight: report.preflight && {
      commit: report.preflight.health?.commit,
      assignmentTotal: report.preflight.d1?.assignmentTotal,
      activeCount: report.preflight.d1?.activeCount,
      asg0005: report.preflight.d1?.asg0005?.state || null,
      d1: report.preflight.d1?.d1 || null,
      authProbe: report.preflight.authProbe?.http
    },
    tasks: report.proof?.tasks?.map(task => ({ id: task.id, status: task.status, verifier: task.verifierAgentId, evidence: task.evidence })),
    assignments: report.proof?.assignments,
    preserved: report.proof?.preserved,
    after: report.proof?.after && { assignmentTotal: report.proof.after.assignmentTotal, activeCount: report.proof.after.activeCount, asg0005: report.proof.after.asg0005?.state }
  }, null, 2));
}
