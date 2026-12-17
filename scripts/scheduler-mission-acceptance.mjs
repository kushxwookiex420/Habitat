#!/usr/bin/env node
/**
 * Scheduler -> mission graph -> command engine acceptance (A-L).
 *
 * The real bounded scheduler, the real durable tick-run ledger, the real control plane, the real
 * scheduler lock store, the real mission graph runtime, the real command engine and the real Nexus
 * worker. The only substitution is transport: D1's HTTP endpoint is answered by a sqlite database with
 * the same request/response shape, so every SQL statement is the production one.
 *
 * Ticks that advance progress run in child processes. A fresh process can only make progress from
 * durable state, so restart/resume is proven rather than asserted.
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createD1CommandTaskRepository } from "../d1-command-task-repository.mjs";
import { createUniversalCommandEngine } from "../universal-command-engine.mjs";
import { createNexusWorker, NEXUS_CLAIM_SQL } from "../nexus-runtime.mjs";
import { createContainedArtifactAdapter } from "../ax-artifact-adapter.mjs";
import { createTaskVerifier } from "../ax-task-verifier.mjs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createQueryMissionGraphRepository } from "../ax-mission-graph-repository.mjs";
import { createMissionGraphRuntime } from "../ax-mission-graph-runtime.mjs";
import { createMissionAdvancer } from "../ax-scheduler-missions.mjs";
import { createBoundedScheduler, createQuerySchedulerStore } from "../ax-bounded-scheduler.mjs";
import { createQueryTickRuns } from "../ax-tick-run-repository.mjs";
import { createQueryControlRepository, CONTROL_SCHEMA } from "../ax-control-repository.mjs";
import { createExecutionControls } from "../ax-execution-controls.mjs";
import { missionIdFor } from "../ax-mission-engine.mjs";

const SCRIPT = new URL(import.meta.url).pathname;
const MODE = String(process.argv[2] || "run").replace(/^--/, "");
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const DATABASE = "11111111-2222-4333-8444-555555555555";
const TOKEN = "local-shim-not-a-credential";
const MIGRATIONS = ["0002_habitat_command_tasks.sql", "0011_ax_missions.sql", "0017_ax_approval_nonces.sql", "0028_ax_tick_runs.sql", "0030_ax_mission_graph.sql", "0033_ax_scheduler_fencing.sql", "0042_ax_mission_transition_security.sql", "0043_ax_approval_lifecycle_integrity.sql", "0044_ax_approval_recovery_event_integrity.sql"];
const QUIET = { warn() {}, error() {}, info() {}, log() {} };

function openDb(dbPath) {
  const database = new DatabaseSync(dbPath);
  for (const name of MIGRATIONS) database.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  for (const statement of CONTROL_SCHEMA) database.exec(statement);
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
      async json() { return { success: true, result: [{ results: rows, success: true, meta: { changes } }] }; },
      async text() { return ""; }
    };
  };
}

async function stack({ dbPath, artifactsDir, missions = null, missionLimit = 1, missionRetries = 2 }) {
  const database = openDb(dbPath);
  const fetchImpl = d1Fetch(database);
  const repository = createD1CommandTaskRepository({ accountId: ACCOUNT, databaseId: DATABASE, apiToken: TOKEN, fetchImpl });
  const rawQuery = async (sql, params = []) => {
    const response = await fetchImpl(null, { body: JSON.stringify({ sql, params }) });
    return (await response.json()).result;
  };
  const query = async (sql, params = []) => {
    const response = await fetchImpl(null, { body: JSON.stringify({ sql, params }) });
    return (await response.json()).result[0].results;
  };
  const commands = createUniversalCommandEngine({ repository, registry: { get: () => null, list: () => [] } });
  const adapters = createContainedArtifactAdapter({ artifactsDir, log: { warn() {} } });
  const verifier = createTaskVerifier({ artifactsDir, rootDir: process.cwd() });
  const missionRepository = missions || createMissionRepository({ query });
  const graph = createQueryMissionGraphRepository({ query });
  const runtime = createMissionGraphRuntime({ graph, missions: missionRepository, commands, verifier });
  const advancer = createMissionAdvancer({ runtime, missions: missionRepository, graph, limit: missionLimit, retries: missionRetries, log: QUIET });
  const controls = createExecutionControls({ repository: createQueryControlRepository({ query }) });
  // Test fixture: provision schema, then explicitly owner-resume the safe paused first row.
  await controls.initialize();
  await controls.resume({ by: "owner" });
  const tickRuns = createQueryTickRuns({ query });
  const scheduler = createBoundedScheduler({
    controls,
    tickRuns,
    store: createQuerySchedulerStore({ query }),
    runOnce: async () => ({ ok: true }),
    missions: advancer,
    log: QUIET
  });
  const worker = () => createNexusWorker({
    repository, engine: commands, query: rawQuery, adapters, verifier,
    workerId: "nexus-scheduler-acceptance", leaseMs: 60_000, renewLease: false, heartbeatMs: 30_000, log: QUIET
  });
  return { database, repository, commands, missions: missionRepository, graph, runtime, advancer, controls, tickRuns, scheduler, worker };
}

async function scenario(name) {
  const dir = await mkdtemp(path.join(tmpdir(), "habitat-sched-mission-" + name + "-"));
  const dbPath = path.join(dir, "sched.sqlite");
  const artifactsDir = path.join(dir, "artifacts");
  await mkdir(artifactsDir, { recursive: true });
  return { dir, dbPath, artifactsDir };
}

async function createMission(missions, objective) {
  const id = missionIdFor({ project: "habitat", objective });
  const at = "2026-12-07T08:00:00.000Z";
  await missions.create({ id, project: "habitat", objective, status: "planned", version: 1, createdAt: at, updatedAt: at });
  return id;
}

function child(mode, args) {
  const output = execFileSync(process.execPath, [SCRIPT, "--" + mode, ...args], { encoding: "utf8" });
  return JSON.parse(output.trim().split("\n").pop());
}

function dbRows(dbPath, sql, params = []) {
  const db = openDb(dbPath);
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

async function run() {
  const checks = [];
  const push = (letter, name, ok, detail = null) => {
    checks.push({ letter, name, ok: ok === true });
    if (ok !== true) console.log("  detail " + letter + ": " + JSON.stringify(detail).slice(0, 700));
  };
  const dirs = [];
  const track = async (name) => {
    const made = await scenario(name);
    dirs.push(made.dir);
    return made;
  };
  const objective = "Summarise the scheduler build report safely";
  const plan = [
    { id: "collect", capability: "artifact.read" },
    { id: "summarise", capability: "artifact.write", dependsOn: ["collect"] }
  ];

  // ---- A-E: scheduler-driven progression, restart ticks, and replay ----------------------------
  {
    const s = await track("main");
    const app = await stack(s);
    const missionId = await createMission(app.missions, objective);
    await app.graph.admit({ missionId, objective, tasks: plan });
    const configured = await app.scheduler.configure({ enabled: true, intervalMs: 60_000 });
    const firstTick = await app.scheduler.tick({ trigger: "acceptance-a" });
    const tasksAfter = await app.graph.tasks(missionId);
    const missionRow = dbRows(s.dbPath, "SELECT status, version FROM habitat_ax_missions WHERE id = ?", [missionId])[0];
    const commands = dbRows(s.dbPath, "SELECT id, status FROM habitat_command_tasks");
    push("A", "one scheduler tick advances the mission and submits exactly one command task",
      configured.ok !== false && firstTick.ok === true && firstTick.ran === true &&
      firstTick.missions?.advanced === 1 && firstTick.missions?.submitted === 1 &&
      tasksAfter.find(t => t.taskKey === "collect")?.state === "queued" &&
      tasksAfter.find(t => t.taskKey === "collect")?.commandTaskId === commands[0]?.id &&
      tasksAfter.find(t => t.taskKey === "summarise")?.state === "planned" &&
      missionRow.status === "running" && missionRow.version === 2 && commands.length === 1,
      { firstTick, tasksAfter, missionRow, commands });

    const secondTick = await app.scheduler.tick({ trigger: "acceptance-b" });
    const commandsAfterSecond = dbRows(s.dbPath, "SELECT id FROM habitat_command_tasks");
    const tasksAfterSecond = await app.graph.tasks(missionId);
    push("B", "a second tick with the same durable state adds no second command task",
      secondTick.ok === true && secondTick.missions?.submitted === 0 &&
      commandsAfterSecond.length === 1 && tasksAfterSecond.find(t => t.taskKey === "collect")?.state === "queued",
      { secondTick, commandsAfterSecond, tasksAfterSecond });

    const workerOne = child("worker", [s.dbPath, s.artifactsDir]);
    const resumedTick = child("tick", [s.dbPath, s.artifactsDir, missionId]);
    const tasksAfterResume = await (await stack(s)).graph.tasks(missionId);
    push("C", "a fresh scheduler process resumes the mission, verifies the finished task and submits the dependant",
      workerOne.completed === 1 && resumedTick.ok === true &&
      resumedTick.missions?.verified === 1 && resumedTick.missions?.submitted === 1 &&
      tasksAfterResume.find(t => t.taskKey === "collect")?.state === "verified" &&
      tasksAfterResume.find(t => t.taskKey === "summarise")?.state === "queued",
      { workerOne, resumedTick, tasksAfterResume });

    const workerTwo = child("worker", [s.dbPath, s.artifactsDir]);
    const finalTick = child("tick", [s.dbPath, s.artifactsDir, missionId]);
    const finalRow = dbRows(s.dbPath, "SELECT status, version FROM habitat_ax_missions WHERE id = ?", [missionId])[0];
    const finalTasks = await (await stack(s)).graph.tasks(missionId);
    push("D", "the mission completes through the scheduler only after both tasks verify",
      workerTwo.completed === 1 && finalTick.ok === true && finalTick.missions?.completed === 1 &&
      finalRow.status === "completed" && finalRow.version === 3 &&
      finalTasks.every(task => task.state === "verified"),
      { workerTwo, finalTick, finalRow, finalTasks });

    const replayTick = child("tick", [s.dbPath, s.artifactsDir, missionId]);
    const replayRow = dbRows(s.dbPath, "SELECT status, version FROM habitat_ax_missions WHERE id = ?", [missionId])[0];
    const replayCommands = dbRows(s.dbPath, "SELECT id FROM habitat_command_tasks");
    push("E", "replaying the scheduler tick on a completed mission changes nothing",
      replayTick.ok === true && replayTick.missions?.submitted === 0 &&
      replayRow.version === 3 && replayCommands.length === 2,
      { replayTick, replayRow, replayCommands: replayCommands.length });
  }

  // ---- F: concurrent advancement cannot duplicate a command task --------------------------------
  {
    const s = await track("concurrent");
    const app = await stack(s);
    const missionId = await createMission(app.missions, "Index the concurrent staging notes safely");
    await app.graph.admit({ missionId, objective: "Index the concurrent staging notes safely", tasks: [{ id: "index", capability: "artifact.write" }] });
    const left = (await stack(s)).runtime;
    const right = (await stack(s)).runtime;
    const [one, two] = await Promise.all([left.advance(missionId), right.advance(missionId)]);
    const commands = dbRows(s.dbPath, "SELECT id FROM habitat_command_tasks");
    const tasks = await (await stack(s)).graph.tasks(missionId);
    push("F", "two concurrent advances produce one command task and one linked graph row",
      commands.length === 1 && tasks[0].state === "queued" &&
      tasks[0].commandTaskId === commands[0].id &&
      [one.ok, two.ok].some(Boolean),
      { one, two, commands, tasks });
  }

  // ---- G: bounded retry on a mission version conflict ------------------------------------------
  {
    const s = await track("conflict");
    const base = await stack(s);
    const objectiveG = "Draft the conflict retry report safely";
    const missionId = await createMission(base.missions, objectiveG);
    await base.graph.admit({ missionId, objective: objectiveG, tasks: [{ id: "draft", capability: "artifact.write" }] });
    let injected = false;
    const faulty = {
      ...base.missions,
      transition: async (record, version, options) => {
        if (!injected) {
          injected = true;
          return { ok: false, code: "mission_conflict", current: null };
        }
        return base.missions.transition(record, version, options);
      }
    };
    const app = await stack({ ...s, missions: faulty, missionRetries: 2 });
    const report = await app.advancer.advance({ limit: 1 });
    const row = dbRows(s.dbPath, "SELECT status, version FROM habitat_ax_missions WHERE id = ?", [missionId])[0];
    const commands = dbRows(s.dbPath, "SELECT id FROM habitat_command_tasks");
    push("G", "a mission-version conflict is retried a bounded number of times and succeeds without duplicating work",
      injected === true && report.ok === true && report.results[0]?.attempts === 1 &&
      report.results[0]?.ok === true && row.status === "running" && row.version === 2 && commands.length === 1,
      { injected, report, row, commands: commands.length });
  }

  // ---- H: cancellation stops open work and is idempotent ---------------------------------------
  {
    const s = await track("cancel");
    const app = await stack(s);
    const objectiveH = "Collect the cancellation diagnostics safely";
    const missionId = await createMission(app.missions, objectiveH);
    await app.graph.admit({ missionId, objective: objectiveH, tasks: [{ id: "collect", capability: "artifact.read" }] });
    await app.scheduler.configure({ enabled: true, intervalMs: 60_000 });
    await app.scheduler.tick({ trigger: "acceptance-h" });
    const cancelled = await app.runtime.cancel(missionId, { reason: "owner cancelled the mission", by: "owner" });
    const commandRows = dbRows(s.dbPath, "SELECT status FROM habitat_command_tasks");
    const tasks = await app.graph.tasks(missionId);
    const missionRow = dbRows(s.dbPath, "SELECT status, version FROM habitat_ax_missions WHERE id = ?", [missionId])[0];
    const again = await app.runtime.cancel(missionId, { reason: "owner cancelled the mission", by: "owner" });
    const laterTick = await app.scheduler.tick({ trigger: "acceptance-h2" });
    push("H", "cancellation stops the command task, marks the mission terminal and replays without work",
      cancelled.ok === true && cancelled.cancelled === 1 && cancelled.status === "failed" &&
      commandRows[0]?.status === "cancelled" && tasks[0].state === "cancelled" &&
      missionRow.status === "failed" && missionRow.version === 3 &&
      again.ok === true && again.replay === true &&
      laterTick.ok === true && laterTick.missions?.submitted === 0,
      { cancelled, commandRows, tasks, missionRow, again, laterTick });
  }

  // ---- I: cancellation refuses live, worker-owned work -----------------------------------------
  {
    const s = await track("fenced");
    const app = await stack(s);
    const objectiveI = "Review the fenced claim behaviour safely";
    const missionId = await createMission(app.missions, objectiveI);
    await app.graph.admit({ missionId, objective: objectiveI, tasks: [{ id: "review", capability: "artifact.read" }] });
    await app.scheduler.configure({ enabled: true, intervalMs: 60_000 });
    await app.scheduler.tick({ trigger: "acceptance-i" });
    const task = (await app.graph.tasks(missionId))[0];
    const db = openDb(s.dbPath);
    db.prepare(NEXUS_CLAIM_SQL).all("worker-x", new Date(Date.now() + 60_000).toISOString(), "fence-x", new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
    db.close();
    const refused = await app.runtime.cancel(missionId, { reason: "owner stop", by: "owner" });
    const tasks = await app.graph.tasks(missionId);
    const missionRow = dbRows(s.dbPath, "SELECT status FROM habitat_ax_missions WHERE id = ?", [missionId])[0];
    push("I", "cancellation refuses work owned by a live worker claim and leaves the mission running",
      refused.ok === false && refused.code === "cancel_refused" &&
      refused.refused?.[0]?.code === "command_claim_required" &&
      tasks[0].state === "queued" && missionRow.status === "running",
      { refused, tasks, missionRow });
  }

  // ---- J-K: disabled and stopped schedulers never advance a mission ----------------------------
  {
    const s = await track("gates");
    const app = await stack(s);
    const objectiveJ = "Collect the gated scheduler diagnostics safely";
    const missionId = await createMission(app.missions, objectiveJ);
    await app.graph.admit({ missionId, objective: objectiveJ, tasks: [{ id: "collect", capability: "artifact.read" }] });
    await app.scheduler.configure({ enabled: false });
    const disabledTick = await app.scheduler.tick({ trigger: "acceptance-j" });
    const disabledCommands = dbRows(s.dbPath, "SELECT id FROM habitat_command_tasks");
    const disabledRow = dbRows(s.dbPath, "SELECT status, version FROM habitat_ax_missions WHERE id = ?", [missionId])[0];
    push("J", "a disabled scheduler refuses before advancing and writes nothing",
      disabledTick.code === "disabled" && disabledCommands.length === 0 &&
      disabledRow.status === "planned" && disabledRow.version === 1,
      { disabledTick, disabledCommands: disabledCommands.length, disabledRow });

    await app.scheduler.configure({ enabled: true });
    const stop = await app.controls.emergencyStop({ by: "acceptance", reason: "stop test" });
    const stoppedTick = await app.scheduler.tick({ trigger: "acceptance-k" });
    const stoppedCommands = dbRows(s.dbPath, "SELECT id FROM habitat_command_tasks");
    push("K", "an emergency stop blocks mission advancement",
      stop?.ok !== false && stoppedTick.code === "stopped" && stoppedCommands.length === 0,
      { stop, stoppedTick, stoppedCommands: stoppedCommands.length });
  }

  // ---- L: a stale overlong previous run still blocks the next tick -----------------------------
  {
    const s = await track("stale");
    const app = await stack(s);
    const objectiveL = "Collect the stale run diagnostics safely";
    const missionId = await createMission(app.missions, objectiveL);
    await app.graph.admit({ missionId, objective: objectiveL, tasks: [{ id: "collect", capability: "artifact.read" }] });
    // The control plane's own lower bound for maxTickDurationMs is 5000 ms; the overlong run is
    // therefore 30 s long, which is unambiguously past it.
    const configuredL = await app.scheduler.configure({ enabled: true, maxTickDurationMs: 5_000 });
    await app.tickRuns.begin({
      runId: "stale_overlong",
      lane: "nexus_tick",
      owner: "acceptance",
      startedAt: new Date(Date.now() - 30_000).toISOString()
    });
    await app.tickRuns.finish({ runId: "stale_overlong", outcome: "ok", stage: "complete", code: null, detail: null, counters: {} });
    const blocked = await app.scheduler.tick({ trigger: "acceptance-l" });
    const commands = dbRows(s.dbPath, "SELECT id FROM habitat_command_tasks");
    push("L", "a stale overlong run blocks the next tick before any mission work",
      configuredL.ok !== false && blocked.code === "duration_exceeded" && blocked.ran === false && commands.length === 0,
      { configuredL, blocked, commands: commands.length });
  }

  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  const failed = checks.filter(check => !check.ok);
  for (const check of checks) console.log((check.ok ? "PASS " : "FAIL ") + check.letter + " " + check.name);
  console.log(checks.length - failed.length + "/" + checks.length + " checks passed");
  if (failed.length) process.exitCode = 1;
}

async function childTick(dbPath, artifactsDir) {
  const app = await stack({ dbPath, artifactsDir });
  const result = await app.scheduler.tick({ trigger: "child" });
  console.log(JSON.stringify({
    ok: result.ok, ran: result.ran, code: result.code || null,
    missions: result.missions ? {
      advanced: result.missions.advanced, submitted: result.missions.submitted,
      verified: result.missions.verified, completed: result.missions.completed,
      failed: result.missions.failed
    } : null
  }));
}

async function childWorker(dbPath, artifactsDir) {
  const app = await stack({ dbPath, artifactsDir });
  const result = await app.worker().tick();
  console.log(JSON.stringify({ pid: process.pid, claimed: result.claimed, completed: result.completed, failed: result.failed }));
}

if (MODE === "run") await run();
else if (MODE === "tick") await childTick(process.argv[3], process.argv[4]);
else if (MODE === "worker") await childWorker(process.argv[3], process.argv[4]);
else {
  console.error("unknown mode: " + MODE);
  process.exitCode = 2;
}
