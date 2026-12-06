#!/usr/bin/env node
/**
 * Mission 043 batch A: prove the whole task lifecycle with the real modules.
 *
 * The stack under test is the deployed one: the D1 command repository, the universal command engine,
 * the Nexus worker (claim/lease/fence), the contained artifact adapter and the independent verifier.
 * The only substitution is transport: Cloudflare D1's HTTP endpoint is replaced by a sqlite database
 * through a shim that answers the same request shape, so every SQL statement is the real one.
 *
 * Work is split across processes on purpose. Admission happens in this process; the worker runs in a
 * child process; the final read happens here again. A single process that does all three could keep
 * state in memory and prove nothing about durability.
 *
 * Usage: node scripts/task-lifecycle-acceptance.mjs
 * Writes evidence to .scratch/mission-043/lifecycle.json and exits non-zero on any failed check.
 */

import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createD1CommandTaskRepository } from "../d1-command-task-repository.mjs";
import { createUniversalCommandEngine } from "../universal-command-engine.mjs";
import { createNexusWorker } from "../nexus-runtime.mjs";
import { createContainedArtifactAdapter, CONTAINED_ARTIFACT_ADAPTER } from "../ax-artifact-adapter.mjs";
import { createTaskVerifier } from "../ax-task-verifier.mjs";

const SCRIPT = new URL(import.meta.url).pathname;
const MODE = String(process.argv[2] || "run").replace(/^--/, "");

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const DATABASE = "11111111-2222-4333-8444-555555555555";
const TOKEN = "local-shim-not-a-credential";

function openDb(dbPath) {
  const database = new DatabaseSync(dbPath);
  database.exec("CREATE TABLE IF NOT EXISTS habitat_command_tasks (id TEXT PRIMARY KEY NOT NULL, record_json TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL)");
  database.exec("CREATE TABLE IF NOT EXISTS habitat_nexus_workers (worker_id TEXT PRIMARY KEY NOT NULL, started_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, state TEXT NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, detail TEXT)");
  return database;
}

/** Answer the exact D1 HTTP request shape the repository sends, backed by sqlite. */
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
  const repository = createD1CommandTaskRepository({
    accountId: ACCOUNT,
    databaseId: DATABASE,
    apiToken: TOKEN,
    fetchImpl: d1Fetch(database)
  });
  // The worker talks to raw SQL; the repository and engine talk through the same shim, so both see
  // one database. `d1Fetch` is reused with a trivial one-argument signature for the raw path.
  const rawQuery = async (sql, params = []) => {
    const response = await d1Fetch(database)(null, { body: JSON.stringify({ sql, params }) });
    const body = await response.json();
    return body.result;
  };
  const engine = createUniversalCommandEngine({
    repository,
    registry: { get: () => null, list: () => [] }
  });
  const adapters = createContainedArtifactAdapter({ artifactsDir, log: { warn() {} } });
  const verifier = createTaskVerifier({ artifactsDir, rootDir: process.cwd() });
  return { database, repository, engine, rawQuery, adapters, verifier };
}

function workerFor({ repository, engine, rawQuery, adapters, verifier }) {
  return createNexusWorker({
    repository,
    engine,
    query: rawQuery,
    adapters,
    verifier,
    workerId: "nexus-acceptance",
    leaseMs: 60_000,
    renewLease: false,
    heartbeatMs: 30_000,
    log: { warn() {}, error() {}, info() {} }
  });
}

async function run() {
  const base = await mkdtemp(path.join(tmpdir(), "habitat-lifecycle-"));
  const dbPath = path.join(base, "tasks.sqlite");
  const artifactsDir = path.join(base, "artifacts");
  await mkdir(artifactsDir, { recursive: true });

  const checks = [];
  const push = (name, ok, detail) => checks.push({ name, ok: ok === true, detail: String(detail || "") });
  const { engine, repository } = stack({ dbPath, artifactsDir });

  // 1. Admission with a durable identity.
  const submission = await engine.submit({
    objective: "Produce a harmless staging artifact that proves the lifecycle",
    requestedBy: "mission-043-acceptance",
    role: "ax",
    adapter: CONTAINED_ARTIFACT_ADAPTER,
    input: { name: "result.txt", content: "mission 043 lifecycle evidence\n" },
    idempotencyKey: "mission-043-lifecycle-1"
  });
  push("admission.ok", submission.ok === true, JSON.stringify(submission).slice(0, 200));
  const taskId = submission.taskId || submission.task?.id || submission.task?.taskId;
  push("admission.taskId", Boolean(taskId), String(taskId));


  // 2. Repeated submission must not create a second task or a second execution.
  const repeat = await engine.submit({
    objective: "Produce a harmless staging artifact that proves the lifecycle",
    requestedBy: "mission-043-acceptance",
    role: "ax",
    adapter: CONTAINED_ARTIFACT_ADAPTER,
    input: { name: "result.txt", content: "mission 043 lifecycle evidence\n" },
    idempotencyKey: "mission-043-lifecycle-1"
  });
  push("idempotent.sameTask", (repeat.taskId || repeat.task?.id) === taskId, String(repeat.taskId || repeat.task?.id));
  const counted = engine.list({ limit: 50 });
  const rows = await counted;
  push("idempotent.oneRow", (rows.tasks || rows).length === 1, String((rows.tasks || rows).length));

  // 3. A separate process claims, executes, verifies and completes.
  const workerOut = execFileSync(process.execPath, [SCRIPT, "--worker", dbPath, artifactsDir], { encoding: "utf8" }).trim();
  const workerReport = JSON.parse(workerOut.split("\n").pop());
  push("worker.separateProcess", workerReport.pid !== process.pid, "worker pid " + workerReport.pid);
  push("worker.completed", workerReport.completed === 1, JSON.stringify(workerReport).slice(0, 240));

  // 4. The durable record is complete and names the verifier, not the worker.
  const finalTask = (await repository.get(taskId)) || {};
  push("task.status_done", finalTask?.status === "done", String(finalTask?.status));
  push("task.verifiedByVerifier", finalTask?.result?.verifiedBy === "verifier:independent", String(finalTask?.result?.verifiedBy));
  const evidence = (finalTask?.result?.evidence || []).join(" | ");
  push("task.artifactEvidence", /artifact:.*#sha256:[a-f0-9]{64}#bytes:\d+/.test(evidence), evidence.slice(0, 200));
  const digest = (evidence.match(/#sha256:([a-f0-9]{64})/) || [])[1] || null;
  push("task.digest", Boolean(digest), String(digest));

  // 5. A second tick must not re-execute a completed task.
  const secondPass = await workerFor(stack({ dbPath, artifactsDir })).tick();
  push("worker.noDuplicateExecution", Number(secondPass.completed || 0) === 0, JSON.stringify(secondPass).slice(0, 200));

  // 6. The artifact is independently verifiable after the process that wrote it exited.
  const freshVerifier = createTaskVerifier({ artifactsDir, rootDir: process.cwd() });
  const recheck = await freshVerifier.verify({
    task: { id: taskId, objective: finalTask.objective },
    adapterName: CONTAINED_ARTIFACT_ADAPTER,
    result: finalTask.result
  });
  push("verify.afterProcessExit", recheck.verified === true, recheck.reason);
  push("verify.independentIdentity", recheck.verifierId === "verifier:independent", recheck.verifierId);

  // 7. A corrupted artifact must be rejected, never reported as success.
  await writeFile(path.join(artifactsDir, taskId, "result.txt"), "tampered after the fact\n", "utf8");
  const corrupted = await freshVerifier.verify({
    task: { id: taskId, objective: finalTask.objective },
    adapterName: CONTAINED_ARTIFACT_ADAPTER,
    result: finalTask.result
  });
  push("verify.corruptionRejected", corrupted.verified === false, corrupted.reason);

  // 8. Replay against a different objective is refused.
  const replayed = await freshVerifier.verify({
    task: { id: taskId, objective: "a different objective entirely" },
    adapterName: CONTAINED_ARTIFACT_ADAPTER,
    result: finalTask.result
  });
  push("verify.objectiveBindingRejected", replayed.verified === false, replayed.reason);

  const evidenceDir = path.join(process.cwd(), ".scratch", "mission-043");
  await mkdir(evidenceDir, { recursive: true });
  const report = {
    at: new Date().toISOString(),
    taskId,
    digest,
    verifierId: finalTask?.result?.verifiedBy || null,
    artifactEvidence: evidence,
    worker: workerReport,
    checks,
    passed: checks.filter(check => check.ok).length,
    failed: checks.filter(check => !check.ok).length
  };
  await writeFile(path.join(evidenceDir, "lifecycle.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  await rm(base, { recursive: true, force: true });

  for (const check of checks) console.log((check.ok ? "ok   " : "FAIL ") + check.name + " — " + check.detail);
  console.log("\n" + report.passed + "/" + checks.length + " checks passed; task " + taskId + "; digest " + digest);
  if (report.failed > 0) process.exitCode = 1;
}

async function workerMode(dbPath, artifactsDir) {
  const { repository, engine, rawQuery, adapters, verifier } = stack({ dbPath, artifactsDir });
  const worker = workerFor({ repository, engine, rawQuery, adapters, verifier });
  const result = await worker.tick();
  console.log(JSON.stringify({ pid: process.pid, completed: result.completed, claimed: result.claimed, failed: result.failed, reason: result.reason || null }));
}

if (MODE === "run") {
  await run();
} else if (MODE === "worker") {
  await workerMode(process.argv[3], process.argv[4]);
} else {
  console.error("unknown mode: " + MODE);
  process.exitCode = 2;
}
