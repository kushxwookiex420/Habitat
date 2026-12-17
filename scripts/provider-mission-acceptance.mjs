#!/usr/bin/env node
/**
 * Provider -> command engine -> mission graph acceptance (A-G).
 *
 * The real command engine, real Nexus worker, real scheduler, real mission graph runtime and real
 * independent verifier. The only substitutions are transport (sqlite answering D1's shape) and the
 * agent itself: an in-process fixture provider exercises the `agent.provider` adapter without a host,
 * account, key or paid model.
 *
 * The advancing steps run in child processes, so a provider execution becoming a verified graph task
 * is proven from durable state rather than asserted in one process.
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createD1CommandTaskRepository } from "../d1-command-task-repository.mjs";
import { createUniversalCommandEngine } from "../universal-command-engine.mjs";
import { createNexusWorker } from "../nexus-runtime.mjs";
import { createTaskVerifier } from "../ax-task-verifier.mjs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createQueryMissionGraphRepository } from "../ax-mission-graph-repository.mjs";
import { createMissionGraphRuntime } from "../ax-mission-graph-runtime.mjs";
import { createMissionAdvancer } from "../ax-scheduler-missions.mjs";
import { createBoundedScheduler, createQuerySchedulerStore } from "../ax-bounded-scheduler.mjs";
import { createQueryTickRuns } from "../ax-tick-run-repository.mjs";
import { createQueryControlRepository, CONTROL_SCHEMA } from "../ax-control-repository.mjs";
import { createExecutionControls } from "../ax-execution-controls.mjs";
import { createAgentProviderGateway } from "../ax-agent-provider.mjs";
import { AGENT_PROVIDER_ADAPTER, createProviderCommandAdapter } from "../ax-provider-command-adapter.mjs";
import { missionIdFor } from "../ax-mission-engine.mjs";

const SCRIPT = new URL(import.meta.url).pathname;
const MODE = String(process.argv[2] || "run").replace(/^--/, "");
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const DATABASE = "11111111-2222-4333-8444-555555555555";
const TOKEN = "local-shim-not-a-credential";
const MIGRATIONS = ["0002_habitat_command_tasks.sql", "0011_ax_missions.sql", "0017_ax_approval_nonces.sql", "0028_ax_tick_runs.sql", "0030_ax_mission_graph.sql", "0033_ax_scheduler_fencing.sql", "0042_ax_mission_transition_security.sql", "0043_ax_approval_lifecycle_integrity.sql", "0044_ax_approval_recovery_event_integrity.sql"];
const QUIET = { warn() {}, error() {}, info() {}, log() {} };
const DEFAULT_SCOPE = ["research", "workspace.edit", "tests.run"];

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

/**
 * The fixture agent. It reports success immediately, returns one artifact reference, and exposes only
 * the four coding capabilities. It is deliberately not a real agent: it proves the seam, not a model.
 */
function localProvider() {
  const executions = new Map();
  let submits = 0;
  return {
    id: "local.fixture",
    configured: true,
    missing: [],
    description: "in-process fixture provider (acceptance only)",
    capabilities: () => ["research", "branch.create", "workspace.edit", "tests.run"],
    states: ["queued", "running", "succeeded", "failed", "cancelled"],
    limits: { maxTasks: 4 },
    async submit({ task }) {
      submits += 1;
      const executionId = "fx_" + submits;
      executions.set(executionId, { state: "succeeded", task });
      return { ok: true, providerExecutionId: executionId, state: "succeeded" };
    },
    async status(executionId) {
      const execution = executions.get(executionId);
      return execution ? { ok: true, state: execution.state } : { ok: false, code: "execution_not_found" };
    },
    async result(executionId) {
      const execution = executions.get(executionId);
      return execution
        ? { ok: true, summary: "fixture agent finished " + execution.task.id, artifacts: ["notes/fixture-report.txt"] }
        : { ok: false, code: "execution_not_found" };
    },
    async cancel(executionId) {
      const execution = executions.get(executionId);
      if (execution) execution.state = "cancelled";
      return { ok: true };
    },
    async health() { return { ok: true, configured: true, missing: [] }; }
  };
}

async function stack({ dbPath, artifactsDir, scope = DEFAULT_SCOPE }) {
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
  const verifier = createTaskVerifier({ artifactsDir, rootDir: process.cwd() });
  const gateway = createAgentProviderGateway({
    providers: [localProvider()],
    verifier,
    timeoutMs: 10_000,
    maxConcurrent: 2,
    maxRetries: 0,
    audit: []
  });
  const adapters = createProviderCommandAdapter({ gateway, artifactsDir, log: QUIET });
  const missionRepository = createMissionRepository({ query });
  const graph = createQueryMissionGraphRepository({ query });
  const runtime = createMissionGraphRuntime({
    graph,
    missions: missionRepository,
    commands,
    verifier,
    adapter: AGENT_PROVIDER_ADAPTER,
    inputFor: ({ graphTask, missionId, objective }) => ({
      provider: "local.fixture",
      prompt: objective + " :: " + graphTask.taskKey,
      scope,
      artifactName: "provider-result.json"
    })
  });
  const advancer = createMissionAdvancer({ runtime, missions: missionRepository, graph, limit: 1, retries: 2, log: QUIET });
  const controls = createExecutionControls({ repository: createQueryControlRepository({ query }) });
  // Test fixture: provision schema, then explicitly owner-resume the safe paused first row.
  await controls.initialize();
  await controls.resume({ by: "owner" });
  const scheduler = createBoundedScheduler({
    controls,
    tickRuns: createQueryTickRuns({ query }),
    store: createQuerySchedulerStore({ query }),
    runOnce: async () => ({ ok: true }),
    missions: advancer,
    log: QUIET
  });
  const worker = () => createNexusWorker({
    repository, engine: commands, query: rawQuery, adapters, verifier,
    workerId: "nexus-provider-acceptance", leaseMs: 60_000, renewLease: false, heartbeatMs: 30_000, log: QUIET
  });
  return { database, commands, missions: missionRepository, graph, runtime, scheduler, worker, gateway };
}

async function scenario(name) {
  const dir = await mkdtemp(path.join(tmpdir(), "habitat-provider-mission-" + name + "-"));
  const dbPath = path.join(dir, "provider.sqlite");
  const artifactsDir = path.join(dir, "artifacts");
  await mkdir(artifactsDir, { recursive: true });
  return { dir, dbPath, artifactsDir };
}

async function createMission(missions, objective) {
  const id = missionIdFor({ project: "habitat", objective });
  const at = "2026-12-07T09:00:00.000Z";
  await missions.create({ id, project: "habitat", objective, status: "planned", version: 1, createdAt: at, updatedAt: at });
  return id;
}

function child(mode, args) {
  const output = execFileSync(process.execPath, [SCRIPT, "--" + mode, ...args], { encoding: "utf8", env: process.env });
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

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function run() {
  const checks = [];
  const push = (letter, name, ok, detail = null) => {
    checks.push({ letter, name, ok: ok === true });
    if (ok !== true) console.log("  detail " + letter + ": " + JSON.stringify(detail).slice(0, 900));
  };
  const dirs = [];
  const track = async (name) => {
    const made = await scenario(name);
    dirs.push(made.dir);
    return made;
  };
  const plan = [
    { id: "collect", capability: "artifact.read" },
    { id: "summarise", capability: "artifact.write", dependsOn: ["collect"] }
  ];

  // ---- A-E: an approved provider drives every task to a verified mission -----------------------
  {
    const s = await track("main");
    const app = await stack(s);
    const objective = "Have the approved agent summarise the provider report safely";
    const missionId = await createMission(app.missions, objective);
    await app.graph.admit({ missionId, objective, tasks: plan });
    await app.scheduler.configure({ enabled: true, intervalMs: 60_000 });

    const firstTick = await app.scheduler.tick({ trigger: "provider-a" });
    const firstTasks = await app.graph.tasks(missionId);
    const firstCommands = dbRows(s.dbPath, "SELECT id, record_json, status FROM habitat_command_tasks");
    const persisted = firstCommands[0] ? JSON.parse(firstCommands[0].record_json) : null;
    push("A", "a scheduler tick submits an agent.provider task and persists its provider input",
      firstTick.ok === true && firstTick.missions?.submitted === 1 && firstCommands.length === 1 &&
      persisted?.adapter === AGENT_PROVIDER_ADAPTER && persisted?.input?.provider === "local.fixture" &&
      firstTasks.find(task => task.taskKey === "collect")?.state === "queued",
      { firstTick, firstTasks, adapter: persisted?.adapter, input: persisted?.input });

    const collectId = firstCommands[0]?.id;
    const workerOne = child("worker", [s.dbPath, s.artifactsDir]);
    const collectRow = dbRows(s.dbPath, "SELECT status, record_json FROM habitat_command_tasks WHERE id = ?", [collectId])[0];
    const collectRecord = collectRow ? JSON.parse(collectRow.record_json) : null;
    const artifactPath = path.join(s.artifactsDir, String(collectId), "provider-result.json");
    const artifactExists = existsSync(artifactPath);
    const artifactRecord = artifactExists ? JSON.parse(await readFile(artifactPath, "utf8")) : null;
    push("B", "a fresh worker process executes the provider task and records verifiable bytes",
      workerOne.claimed === 1 && workerOne.completed === 1 && collectRow?.status === "done" &&
      artifactExists && artifactRecord?.provider === "local.fixture" &&
      artifactRecord?.taskId === collectId && collectRecord?.result?.evidence?.length > 0 &&
      collectRecord?.result?.providerExecutionId === artifactRecord?.executionId,
      { workerOne, status: collectRow?.status, artifactExists, artifactRecord });

    const resumedTick = child("tick", [s.dbPath, s.artifactsDir, missionId]);
    const afterResume = await app.graph.tasks(missionId);
    const collectAfterResumeRow = dbRows(s.dbPath, "SELECT record_json FROM habitat_command_tasks WHERE id = ?", [collectId])[0];
    const collectAfterResumeRecord = collectAfterResumeRow ? JSON.parse(collectAfterResumeRow.record_json) : null;
    const secondRow = dbRows(s.dbPath, "SELECT id FROM habitat_command_tasks")[1];
    push("C", "a fresh scheduler process independently verifies the provider result and submits the dependant",
      resumedTick.ok === true && resumedTick.missions?.verified === 1 && resumedTick.missions?.submitted === 1 &&
      afterResume.find(task => task.taskKey === "collect")?.state === "verified" &&
      collectAfterResumeRecord?.result?.providerExecutionId === artifactRecord?.executionId &&
      afterResume.find(task => task.taskKey === "summarise")?.state === "queued" && Boolean(secondRow),
      { resumedTick, afterResume, persistedProviderExecutionId: collectAfterResumeRecord?.result?.providerExecutionId, artifactExecutionId: artifactRecord?.executionId });

    const workerTwo = child("worker", [s.dbPath, s.artifactsDir]);
    const finalTick = child("tick", [s.dbPath, s.artifactsDir, missionId]);
    const finalRow = dbRows(s.dbPath, "SELECT status FROM habitat_ax_missions WHERE id = ?", [missionId])[0];
    const finalTasks = await app.graph.tasks(missionId);
    push("D", "the mission completes from provider executions only, through the scheduler",
      workerTwo.completed === 1 && finalTick.ok === true && finalTick.missions?.completed === 1 &&
      finalRow?.status === "completed" && finalTasks.every(task => task.state === "verified"),
      { workerTwo, finalTick, status: finalRow?.status, finalTasks });

    const replayTick = await app.scheduler.tick({ trigger: "provider-e" });
    const commandCount = dbRows(s.dbPath, "SELECT id FROM habitat_command_tasks").length;
    push("E", "a further tick adds no command task and no provider execution",
      replayTick.ok === true && replayTick.missions?.submitted === 0 && commandCount === 2,
      { replayTick, commandCount });
  }

  // ---- F: an ungranted capability is refused at dispatch, so the task fails closed ---------------
  {
    const s = await track("denied");
    const app = await stack({ ...s, scope: ["research", "staging.validate"] });
    const objective = "Attempt a staging validation with an ungranted scope";
    const missionId = await createMission(app.missions, objective);
    await app.graph.admit({ missionId, objective, tasks: [{ id: "validate", capability: "artifact.read" }] });
    await app.scheduler.configure({ enabled: true, intervalMs: 60_000 });
    const tick = await app.scheduler.tick({ trigger: "provider-f" });
    const commandId = dbRows(s.dbPath, "SELECT id FROM habitat_command_tasks")[0]?.id;
    const worker = child("worker", [s.dbPath, s.artifactsDir]);
    const failedRow = dbRows(s.dbPath, "SELECT status, record_json FROM habitat_command_tasks WHERE id = ?", [commandId])[0];
    const failedRecord = failedRow ? JSON.parse(failedRow.record_json) : null;
    const after = child("tick", [s.dbPath, s.artifactsDir, missionId]);
    const tasks = await app.graph.tasks(missionId);
    const missionRow = dbRows(s.dbPath, "SELECT status FROM habitat_ax_missions WHERE id = ?", [missionId])[0];
    push("F", "an ungranted provider capability fails the command and the mission, never a completion",
      tick.ok === true && worker.completed === 0 && worker.failed === 1 &&
      failedRow?.status === "failed" && /scope_not_granted/.test(String(failedRecord?.error)) &&
      tasks[0].state === "failed" && missionRow?.status === "failed",
      { tick, worker, status: failedRow?.status, error: failedRecord?.error, tasks, missionRow });
  }

  // ---- G: provider output that is altered after completion cannot be verified -------------------
  {
    const s = await track("tampered");
    const app = await stack(s);
    const objective = "Produce a report that will be altered before mission verification";
    const missionId = await createMission(app.missions, objective);
    await app.graph.admit({ missionId, objective, tasks: [{ id: "collect", capability: "artifact.read" }] });
    await app.scheduler.configure({ enabled: true, intervalMs: 60_000 });
    await app.scheduler.tick({ trigger: "provider-g" });
    const commandId = dbRows(s.dbPath, "SELECT id FROM habitat_command_tasks")[0]?.id;
    const worker = child("worker", [s.dbPath, s.artifactsDir]);
    const artifactPath = path.join(s.artifactsDir, String(commandId), "provider-result.json");
    const original = await readFile(artifactPath);
    await writeFile(artifactPath, "{\"provider\":\"local.fixture\",\"forged\":true}\n", "utf8");
    const after = child("tick", [s.dbPath, s.artifactsDir, missionId]);
    const tasks = await app.graph.tasks(missionId);
    const missionRow = dbRows(s.dbPath, "SELECT status FROM habitat_ax_missions WHERE id = ?", [missionId])[0];
    const changed = sha256(original) !== sha256(await readFile(artifactPath));
    push("G", "tampered provider output fails mission verification instead of counting as done",
      worker.completed === 1 && changed && after.ok === true &&
      tasks[0].state === "failed" && missionRow?.status === "verification_failed",
      { worker, after, changed, tasks, missionRow });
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
    ok: result.ok,
    ran: result.ran,
    code: result.code || null,
    missions: result.missions ? {
      advanced: result.missions.advanced,
      submitted: result.missions.submitted,
      verified: result.missions.verified,
      completed: result.missions.completed,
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
