#!/usr/bin/env node
/**
 * Mission graph lifecycle acceptance (phase 4, A-N).
 *
 * The stack under test is the deployed one: the D1 command repository over a sqlite shim that answers
 * the same HTTP shape, the universal command engine, the Nexus worker (claim, lease, fence, complete),
 * the contained artifact adapter and the independent verifier. Mission identity and status live in the
 * real 0011 aggregate and are written only through its compare-and-swap repository; graph rows live in
 * 0030 and are written only through state compare-and-set.
 *
 * Progression and resume run in child processes on purpose. A single process that keeps runtime state
 * in memory could prove nothing about restarting, adopting an existing command task or replay.
 *
 * Usage: node scripts/mission-graph-lifecycle-acceptance.mjs
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createD1CommandTaskRepository } from "../d1-command-task-repository.mjs";
import { createUniversalCommandEngine, taskIdForKey } from "../universal-command-engine.mjs";
import { createNexusWorker } from "../nexus-runtime.mjs";
import { createContainedArtifactAdapter } from "../ax-artifact-adapter.mjs";
import { createTaskVerifier } from "../ax-task-verifier.mjs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createQueryMissionGraphRepository } from "../ax-mission-graph-repository.mjs";
import { createMissionGraphRuntime, commandKeyFor } from "../ax-mission-graph-runtime.mjs";
import { missionIdFor } from "../ax-mission-engine.mjs";

const SCRIPT = new URL(import.meta.url).pathname;
const MODE = String(process.argv[2] || "run").replace(/^--/, "");
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const DATABASE = "11111111-2222-4333-8444-555555555555";
const TOKEN = "local-shim-not-a-credential";
const MIGRATIONS = ["0002_habitat_command_tasks.sql", "0011_ax_missions.sql", "0017_ax_approval_nonces.sql", "0030_ax_mission_graph.sql", "0042_ax_mission_transition_security.sql", "0043_ax_approval_lifecycle_integrity.sql", "0044_ax_approval_recovery_event_integrity.sql"];

function openDb(dbPath) {
  const database = new DatabaseSync(dbPath);
  for (const name of MIGRATIONS) database.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  // The Nexus worker records its heartbeat here; the same shape the 043 harness proves.
  database.exec("CREATE TABLE IF NOT EXISTS habitat_nexus_workers (worker_id TEXT PRIMARY KEY NOT NULL, started_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, state TEXT NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, detail TEXT)");
  database.exec("PRAGMA foreign_keys = ON");
  return database;
}

function d1Fetch(database) {
  return async (_url, options = {}) => {
    const { sql, params = [] } = JSON.parse(String(options.body || "{}"));
    let rows = [];
    let changes = 0;
    try {
      rows = database.prepare(sql).all(...params);
      changes = rows.length;
    } catch {
      const info = database.prepare(sql).run(...params);
      changes = Number(info.changes || 0);
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return { success: true, result: [{ results: rows, success: true, meta: { changes } }] };
      },
      async text() { return ""; }
    };
  };
}

function stack({ dbPath, artifactsDir }) {
  const database = openDb(dbPath);
  const fetchImpl = d1Fetch(database);
  const repository = createD1CommandTaskRepository({
    accountId: ACCOUNT, databaseId: DATABASE, apiToken: TOKEN, fetchImpl
  });
  const rawQuery = async (sql, params = []) => {
    const response = await fetchImpl(null, { body: JSON.stringify({ sql, params }) });
    return (await response.json()).result;
  };
  // The graph and mission repositories take rows directly; the command repository takes D1's envelope.
  const query = async (sql, params = []) => {
    const response = await fetchImpl(null, { body: JSON.stringify({ sql, params }) });
    const body = await response.json();
    return body.result[0].results;
  };
  const commands = createUniversalCommandEngine({ repository, registry: { get: () => null, list: () => [] } });
  const adapters = createContainedArtifactAdapter({ artifactsDir, log: { warn() {} } });
  const verifier = createTaskVerifier({ artifactsDir, rootDir: process.cwd() });
  const missions = createMissionRepository({ query });
  const graph = createQueryMissionGraphRepository({ query });
  const runtime = createMissionGraphRuntime({ graph, missions, commands, verifier });
  const worker = () => createNexusWorker({
    repository, engine: commands, query: rawQuery, adapters, verifier,
    workerId: "nexus-graph-acceptance", leaseMs: 60_000, renewLease: false, heartbeatMs: 30_000,
    log: { warn() {}, error() {}, info() {} }
  });
  return { database, repository, commands, adapters, verifier, missions, graph, runtime, rawQuery, worker };
}

async function scenario(name) {
  const dir = await mkdtemp(path.join(tmpdir(), "habitat-graph-" + name + "-"));
  const dbPath = path.join(dir, "graph.sqlite");
  const artifactsDir = path.join(dir, "artifacts");
  await mkdir(artifactsDir, { recursive: true });
  return { dir, dbPath, artifactsDir };
}

async function createMission(missions, objective, extra = {}) {
  const id = missionIdFor({ project: "habitat", objective });
  const at = "2026-12-06T10:00:00.000Z";
  await missions.create({ id, project: "habitat", objective, status: "planned", version: 1, createdAt: at, updatedAt: at, ...extra });
  return id;
}

function child(mode, args) {
  const output = execFileSync(process.execPath, [SCRIPT, "--" + mode, ...args], { encoding: "utf8" });
  return JSON.parse(output.trim().split("\n").pop());
}

function rows(database, sql, params = []) {
  return database.prepare(sql).all(...params);
}

async function run() {
  const checks = [];
  const push = (letter, name, ok, detail = null) => {
    checks.push({ letter, name, ok: ok === true });
    if (ok !== true) console.log("  detail " + letter + ": " + JSON.stringify(detail).slice(0, 600));
  };
  const dirs = [];
  const track = async (name) => {
    const made = await scenario(name);
    dirs.push(made.dir);
    return made;
  };

  // ---- A-F: dependency-ordered progression, cross-process, completion and replay ----------------
  {
    const s = await track("main");
    const app = stack(s);
    const objective = "Summarise the nightly build report safely";
    const missionId = await createMission(app.missions, objective);
    const admitted = await app.graph.admit({
      missionId, objective,
      tasks: [
        { id: "collect", capability: "artifact.read" },
        { id: "summarise", capability: "artifact.write", dependsOn: ["collect"] }
      ]
    });
    const first = await app.runtime.advance(missionId);
    const tasksAfterFirst = await app.graph.tasks(missionId);
    const missionRow = rows(app.database, "SELECT status, version FROM habitat_ax_missions WHERE id = ?", [missionId])[0];
    push("A", "first advance submits only the dependency-free task and links it durably",
      admitted.ok && admitted.replay === false && first.ok && first.submitted === 1 &&
      tasksAfterFirst.find(t => t.taskKey === "collect")?.state === "queued" &&
      tasksAfterFirst.find(t => t.taskKey === "collect")?.commandTaskId !== null &&
      tasksAfterFirst.find(t => t.taskKey === "summarise")?.state === "planned" &&
      missionRow.status === "running" && missionRow.version === 2,
      { first, tasksAfterFirst, missionRow });

    const collectCommand = tasksAfterFirst.find(t => t.taskKey === "collect")?.commandTaskId;
    const commandRows = rows(app.database, "SELECT id, status FROM habitat_command_tasks");
    push("B", "the dependent task is not submitted while its dependency is unverified",
      commandRows.length === 1 && commandRows[0].id === collectCommand &&
      tasksAfterFirst.find(t => t.taskKey === "summarise")?.commandTaskId === null,
      { commandRows, collectCommand });

    const workerOne = child("worker", [s.dbPath, s.artifactsDir]);
    const afterCollect = child("advance", [s.dbPath, s.artifactsDir, missionId]);
    const tasksAfterCollect = await stack(s).graph.tasks(missionId);
    const verifiedCollect = tasksAfterCollect.find(t => t.taskKey === "collect");
    const summariseTask = tasksAfterCollect.find(t => t.taskKey === "summarise");
    push("C", "a separate process verifies the finished task independently and only then submits the dependent one",
      workerOne.completed === 1 && afterCollect.ok && afterCollect.verified === 1 &&
      verifiedCollect?.state === "verified" && summariseTask?.state === "queued" &&
      summariseTask?.commandTaskId !== null && afterCollect.status === "running",
      { workerOne, afterCollect, tasksAfterCollect });

    const workerTwo = child("worker", [s.dbPath, s.artifactsDir]);
    const afterSummarise = child("advance", [s.dbPath, s.artifactsDir, missionId]);
    const appAfter = stack(s);
    const finalRow = rows(appAfter.database, "SELECT status, version FROM habitat_ax_missions WHERE id = ?", [missionId])[0];
    const events = rows(appAfter.database, "SELECT type, payload_json FROM habitat_ax_mission_events WHERE mission_id = ? ORDER BY seq", [missionId]);
    const verifiedEvents = events.filter(row => row.type === "mission.task.verified");
    push("D", "the mission completes only after both tasks pass independent verification",
      workerTwo.completed === 1 && afterSummarise.ok && afterSummarise.complete === true &&
      finalRow.status === "completed" && finalRow.version === 3 &&
      verifiedEvents.length === 2 &&
      verifiedEvents.every(row => JSON.parse(row.payload_json).verifierId === "verifier:independent"),
      { workerTwo, afterSummarise, finalRow, verifiedEvents: verifiedEvents.length });

    const replay = await appAfter.runtime.advance(missionId);
    const replayRow = rows(appAfter.database, "SELECT status, version FROM habitat_ax_missions WHERE id = ?", [missionId])[0];
    const commandCount = rows(appAfter.database, "SELECT COUNT(*) AS n FROM habitat_command_tasks")[0].n;
    const graphCount = rows(appAfter.database, "SELECT COUNT(*) AS n FROM habitat_ax_mission_graph_tasks WHERE mission_id = ?", [missionId])[0].n;
    push("E", "replaying a completed mission submits nothing, re-verifies nothing and does not bump the version",
      replay.ok && replay.skipped === true && replayRow.version === 3 && commandCount === 2 && graphCount === 2,
      { replay, replayRow, commandCount, graphCount });

    const duplicate = await appAfter.graph.admit({
      missionId, objective,
      tasks: [
        { id: "collect", capability: "artifact.read" },
        { id: "summarise", capability: "artifact.write", dependsOn: ["collect"] }
      ]
    });
    const duplicateCount = rows(appAfter.database, "SELECT COUNT(*) AS n FROM habitat_ax_mission_graph_tasks WHERE mission_id = ?", [missionId])[0].n;
    push("F", "duplicate graph admission replays without creating a second graph",
      duplicate.ok && duplicate.replay === true && duplicateCount === 2,
      { duplicate, duplicateCount });

    const commandKey = commandKeyFor(missionId, "collect");
    push("M", "the command task identity is deterministic from the mission and task key",
      collectCommand === taskIdForKey(commandKey) && commandKey === "mission-task:" + missionId + ":collect",
      { collectCommand, expected: taskIdForKey(commandKey) });
  }

  // ---- G-H: execution failure propagates and blocks dependants ---------------------------------
  {
    const s = await track("failure");
    const app = stack(s);
    const objective = "Draft the incident postmortem outline safely";
    const missionId = await createMission(app.missions, objective);
    await app.graph.admit({
      missionId, objective,
      tasks: [
        { id: "a", capability: "artifact.read" },
        { id: "b", capability: "artifact.write", dependsOn: ["a"] },
        { id: "c", capability: "artifact.read", dependsOn: ["b"] }
      ]
    });
    await app.runtime.advance(missionId);
    child("worker", [s.dbPath, s.artifactsDir]);
    await app.runtime.advance(missionId);
    const afterB = stack(s);
    const bTask = (await afterB.graph.tasks(missionId)).find(t => t.taskKey === "b");
    const failed = await afterB.commands.fail({ taskId: bTask.commandTaskId, error: "adapter exploded" });
    const progressed = await afterB.runtime.advance(missionId);
    const finalTasks = await afterB.graph.tasks(missionId);
    const cTask = finalTasks.find(t => t.taskKey === "c");
    const missionRow = rows(afterB.database, "SELECT status FROM habitat_ax_missions WHERE id = ?", [missionId])[0];
    push("G", "a failed command task fails its graph task and the mission",
      failed.ok && progressed.ok && progressed.status === "failed" &&
      finalTasks.find(t => t.taskKey === "b")?.state === "failed" && missionRow.status === "failed",
      { progressed, finalTasks, missionRow });

    const commandRows = rows(afterB.database, "SELECT id, record_json FROM habitat_command_tasks");
    push("H", "a dependant of a failed task is blocked and never submitted",
      cTask?.state === "blocked" && cTask?.commandTaskId === null && commandRows.length === 2,
      { cTask, commandRows: commandRows.length });
  }

  // ---- I-J: interruption, replay of a queued pass, and resume in a separate process -----------
  {
    const s = await track("interruption");
    const app = stack(s);
    const objective = "Collect the staging runtime diagnostics safely";
    const missionId = await createMission(app.missions, objective);
    await app.graph.admit({ missionId, objective, tasks: [{ id: "collect", capability: "artifact.read" }] });
    const firstPass = await app.runtime.advance(missionId);
    const secondPass = await app.runtime.advance(missionId);
    const commandsAfter = rows(app.database, "SELECT id, status FROM habitat_command_tasks");
    push("I", "a repeated advance during an untouched queued execution creates no second command task",
      firstPass.submitted === 1 && secondPass.submitted === 0 && commandsAfter.length === 1 &&
      commandsAfter[0].status === "queued",
      { firstPass, secondPass, commandsAfter });

    const resumed = child("resume", [s.dbPath, s.artifactsDir]);
    const commandsAfterResume = rows(openDb(s.dbPath), "SELECT id FROM habitat_command_tasks");
    const worker = child("worker", [s.dbPath, s.artifactsDir]);
    const finished = child("advance", [s.dbPath, s.artifactsDir, missionId]);
    const missionRow = rows(openDb(s.dbPath), "SELECT status, version FROM habitat_ax_missions WHERE id = ?", [missionId])[0];
    push("J", "a fresh process resumes the interrupted mission, adopting the existing command task",
      resumed.ok && resumed.resumed === 1 && resumed.results[0].submitted === 0 &&
      commandsAfterResume.length === 1 && worker.completed === 1 &&
      finished.complete === true && missionRow.status === "completed",
      { resumed, commandsAfterResume: commandsAfterResume.length, worker, finished, missionRow });
  }

  // ---- K: independent verification refuses a tampered artifact ---------------------------------
  {
    const s = await track("tamper");
    const app = stack(s);
    const objective = "Store the verified acceptance result safely";
    const missionId = await createMission(app.missions, objective);
    await app.graph.admit({ missionId, objective, tasks: [{ id: "write", capability: "artifact.write" }] });
    await app.runtime.advance(missionId);
    const worker = child("worker", [s.dbPath, s.artifactsDir]);
    const task = (await app.graph.tasks(missionId))[0];
    const workerTask = rows(app.database, "SELECT record_json FROM habitat_command_tasks WHERE id = ?", [task.commandTaskId])[0];
    const workerRecord = JSON.parse(workerTask.record_json);
    await writeFile(path.join(s.artifactsDir, task.commandTaskId, "result.txt"), "tampered after execution\n", "utf8");
    const progressed = child("advance", [s.dbPath, s.artifactsDir, missionId]);
    const finalTasks = await app.graph.tasks(missionId);
    const missionRow = rows(app.database, "SELECT status FROM habitat_ax_missions WHERE id = ?", [missionId])[0];
    const verificationEvent = rows(app.database, "SELECT payload_json FROM habitat_ax_mission_events WHERE mission_id = ? AND type = 'mission.task.verification_failed'", [missionId]);
    push("K", "a command task the worker marked done is refused by independent verification when its artifact was tampered with",
      worker.completed === 1 && workerRecord.status === "done" &&
      workerRecord.result?.verifiedBy === "verifier:independent" &&
      progressed.ok && progressed.status === "verification_failed" &&
      finalTasks[0]?.state === "failed" && missionRow.status === "verification_failed" &&
      verificationEvent.length === 1 &&
      JSON.parse(verificationEvent[0].payload_json).code === "verification_failed",
      { worker, workerRecord: { status: workerRecord.status, verifiedBy: workerRecord.result?.verifiedBy }, progressed, finalTasks, missionRow, verificationEvent });
  }

  // ---- L: objective mismatch is refused before any write ---------------------------------------
  {
    const s = await track("mismatch");
    const app = stack(s);
    const objective = "Index the staging support notes safely";
    const missionId = await createMission(app.missions, objective);
    await app.graph.admit({ missionId, objective, tasks: [{ id: "index", capability: "artifact.write" }] });
    const loaded = await app.missions.get(missionId);
    const changed = await app.missions.save({ ...loaded.record, objective: "A different objective entirely" }, loaded.version);
    const progressed = await app.runtime.advance(missionId);
    const commandRows = rows(app.database, "SELECT id FROM habitat_command_tasks");
    const graphTasks = await app.graph.tasks(missionId);
    const missionRow = rows(app.database, "SELECT status, version FROM habitat_ax_missions WHERE id = ?", [missionId])[0];
    push("L", "a mission whose objective no longer matches its graph is refused with no write",
      changed.ok && progressed.ok === false && progressed.code === "objective_mismatch" &&
      commandRows.length === 0 && graphTasks[0].state === "planned" &&
      missionRow.version === 2 && missionRow.status === "planned",
      { changed: changed.ok, progressed, commandRows: commandRows.length, graphTasks, missionRow });
  }

  // ---- N: a mission that already owns executed tasks is refused --------------------------------
  {
    const s = await track("owned");
    const app = stack(s);
    const objective = "Review the mission engine task list safely";
    const missionId = await createMission(app.missions, objective, {
      tasks: [{ id: "t1", title: "engine-owned task", status: "pending" }]
    });
    await app.graph.admit({ missionId, objective, tasks: [{ id: "review", capability: "artifact.read" }] });
    const progressed = await app.runtime.advance(missionId);
    const commandRows = rows(app.database, "SELECT id FROM habitat_command_tasks");
    const graphTasks = await app.graph.tasks(missionId);
    push("N", "a mission whose record already carries executed tasks is never double-driven",
      progressed.ok === false && progressed.code === "mission_owned_by_engine" &&
      commandRows.length === 0 && graphTasks[0].state === "planned",
      { progressed, commandRows: commandRows.length, graphTasks });
  }

  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  const failed = checks.filter(check => !check.ok);
  for (const check of checks) console.log((check.ok ? "PASS " : "FAIL ") + check.letter + " " + check.name);
  console.log(checks.length - failed.length + "/" + checks.length + " checks passed");
  if (failed.length) process.exitCode = 1;
}

async function childAdvance(dbPath, artifactsDir, missionId) {
  const app = stack({ dbPath, artifactsDir });
  const result = await app.runtime.advance(missionId);
  console.log(JSON.stringify(result));
}

async function childResume(dbPath, artifactsDir) {
  const app = stack({ dbPath, artifactsDir });
  const result = await app.runtime.resume();
  console.log(JSON.stringify(result));
}

async function childWorker(dbPath, artifactsDir) {
  const app = stack({ dbPath, artifactsDir });
  const result = await app.worker().tick();
  console.log(JSON.stringify({ pid: process.pid, claimed: result.claimed, completed: result.completed, failed: result.failed }));
}

if (MODE === "run") await run();
else if (MODE === "advance") await childAdvance(process.argv[3], process.argv[4], process.argv[5]);
else if (MODE === "resume") await childResume(process.argv[3], process.argv[4]);
else if (MODE === "worker") await childWorker(process.argv[3], process.argv[4]);
else {
  console.error("unknown mode: " + MODE);
  process.exitCode = 2;
}
