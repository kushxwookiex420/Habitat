#!/usr/bin/env node
/**
 * Autonomous supervisor acceptance — separate processes, one database.
 *
 * A unit test that passes in one process does not prove operational recovery: the failure this
 * milestone must survive is the process disappearing. So this harness writes state in one child
 * process, kills it, and then asks a SECOND process to notice the unfinished cycle, find the
 * checkpoint, refuse an unsafe resume, and finally recover the task exactly once when the owner has
 * raised the autonomy level and allowlisted the action.
 *
 * It uses node:sqlite behind a D1-shaped query shim. No Cloudflare account, Render service,
 * credential or network call is involved. Every check below maps to a requirement in mission 040.
 *
 *   node scripts/supervisor-acceptance.mjs            # run
 *   node scripts/supervisor-acceptance.mjs --child=a  # internal: crash simulation
 *   node scripts/supervisor-acceptance.mjs --child=b  # internal: resume in a new process
 */

import { spawn } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createSupervisorService, signalsFromSystemStatus } from "../ax-supervisor-service.mjs";
import { createQuerySupervisorRepository, SUPERVISOR_SCHEMA } from "../ax-supervisor-repository.mjs";
import { nextRetry } from "../ax-recovery-engine.mjs";

const EVIDENCE_DIR = ".scratch/supervisor-acceptance";
const NOW = Date.parse("2026-12-06T12:00:00.000Z");

function dbPathOf() {
  return process.env.SUPERVISOR_DB || path.resolve(process.cwd(), EVIDENCE_DIR, "supervisor.sqlite");
}

function openQuery(file) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS habitat_command_tasks (
    id TEXT PRIMARY KEY, status TEXT NOT NULL, adapter TEXT, updated_at TEXT, lease_expires_at TEXT,
    attempts INTEGER DEFAULT 0, idempotency_key TEXT, error TEXT, result TEXT, checkpoints TEXT, approvals TEXT)`);
  for (const statement of SUPERVISOR_SCHEMA) db.exec(statement);
  const query = (sql, params = []) => {
    const statement = db.prepare(sql);
    const kind = sql.trim().slice(0, 6).toUpperCase();
    if (kind === "SELECT") return { results: statement.all(...params) };
    if (kind === "INSERT" || kind === "UPDATE" || kind === "DELETE") {
      const info = statement.run(...params);
      return { results: [], meta: { changes: Number(info.changes) } };
    }
    statement.run(...params);
    return { results: [] };
  };
  return { db, query };
}

function insertTask(query, task) {
  query(
    `INSERT OR REPLACE INTO habitat_command_tasks
     (id, status, adapter, updated_at, lease_expires_at, attempts, idempotency_key, error, result, checkpoints, approvals)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [task.id, task.status, task.adapter || null, task.updatedAt || null, task.leaseExpiresAt || null,
      task.attempts || 0, task.idempotencyKey || null, task.error || null,
      task.result ? JSON.stringify(task.result) : null,
      task.checkpoints ? JSON.stringify(task.checkpoints) : null,
      task.approvals ? JSON.stringify(task.approvals) : null]
  );
}

function listTasksFromQuery(query) {
  return async ({ limit = 100 } = {}) => {
    const rows = query("SELECT * FROM habitat_command_tasks ORDER BY updated_at ASC LIMIT ?", [Math.min(limit, 200)]).results;
    return {
      ok: true,
      tasks: rows.map(row => ({
        id: row.id,
        status: row.status,
        adapter: row.adapter,
        updatedAt: row.updated_at,
        leaseExpiresAt: row.lease_expires_at,
        attempts: row.attempts,
        idempotencyKey: row.idempotency_key,
        error: row.error,
        result: row.result ? JSON.parse(row.result) : null,
        checkpoints: row.checkpoints ? JSON.parse(row.checkpoints) : [],
        approvals: row.approvals ? JSON.parse(row.approvals) : []
      }))
    };
  };
}

function healthySignals(overrides = {}) {
  return {
    api: { checked: true, reachable: true, latencyMs: 40 },
    database: { configured: true, ready: true },
    schema: { checked: true, missing: [] },
    gateway: { enabled: true, repository: true },
    nexus: { runtimeEnabled: true, workerMounted: true, liveWorkers: 1, lastHeartbeatAt: new Date(NOW - 1000).toISOString() },
    queue: { total: 0, queued: 0, stalled: 0 },
    heartbeat: { configured: true, ageMs: 1000 },
    leases: { checked: true, expired: 0, uncertain: 0, executionQueryAvailable: true, inventoryComplete: true, executionInventoryComplete: true },
    missions: { enabled: true, active: 0, failed: 0 },
    scheduler: { enabled: true, fresh: true, lastRunAt: new Date(NOW - 1000).toISOString() },
    android: { paired: 1, recentlySeen: true },
    integration: { mcpEventsEnabled: true, channels: [] },
    approvals: { pending: 0 },
    controls: { state: "running" },
    ...overrides
  };
}

/**
 * Production isolation is a property of the target, not of a promise: the same identifier must never
 * appear on both sides of the guard.
 */
export function productionGuard(env = {}) {
  const staging = String(env.HABITAT_D1_DATABASE_ID || "").trim();
  const production = String(env.HABITAT_PRODUCTION_D1_DATABASE_ID || "").trim();
  if (!production) return { ok: true, reason: "no_production_id_declared" };
  if (staging && staging === production) return { ok: false, code: "production_database_refused" };
  return { ok: true, reason: "identities_differ" };
}

// ---------------------------------------------------------------------------- child processes
async function runChild(kind) {
  const { db, query } = openQuery(dbPathOf());
  const repository = createQuerySupervisorRepository({ query });

  if (kind === "a") {
    // The cycle that dies: started beyond its lease and left 'running' on purpose.
    await repository.beginCycle({
      cycleId: "cyc_crashed_process",
      trigger: "acceptance-crash",
      autonomyLevel: 0,
      startedAt: new Date(NOW - 30 * 60 * 1000).toISOString(),
      stage: "begin"
    });
    insertTask(query, {
      id: "task_survivor",
      status: "working",
      adapter: "workload.repo_health",
      updatedAt: new Date(NOW - 40 * 60 * 1000).toISOString(),
      leaseExpiresAt: new Date(NOW - 20 * 60 * 1000).toISOString(),
      attempts: 1,
      idempotencyKey: "acceptance-survivor",
      checkpoints: [{ id: "ckp_survivor", phase: "after_verified_step", verified: true, externalEffectCompleted: false }]
    });
    db.close();
    console.log(JSON.stringify({ child: "a", wrote: ["cyc_crashed_process", "task_survivor"] }));
    process.exit(1); // the point: this process never finishes its cycle
  }

  // Child b is a fresh process: it must detect the dead cycle from storage alone.
  const service = createSupervisorService({
    repository,
    collectSignals: async () => healthySignals(),
    listTasks: listTasksFromQuery(query),
    controls: { snapshot: async () => ({ state: "running" }) },
    allowedActions: ["requeue_expired_lease"],
    applyRecovery: async ({ task }) => {
      query("UPDATE habitat_command_tasks SET status = ? WHERE id = ?", ["queued", task.id]);
      return { ok: true };
    },
    now: () => new Date(NOW),
    log: { log() {}, warn() {}, error() {} }
  });
  const report = await service.cycle({ trigger: "acceptance-resume" });
  const decisions = await repository.listDecisions({ taskId: "task_survivor" });
  const events = await repository.listEvents({ limit: 50 });
  console.log(JSON.stringify({ child: "b", report, decisions, events }));
  db.close();
}

function spawnChild(kind, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [new URL(import.meta.url).pathname, "--child=" + kind], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "";
    let err = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.stderr.on("data", chunk => { err += chunk; });
    child.on("error", reject);
    child.on("exit", code => resolve({ code, out, err }));
  });
}

// ---------------------------------------------------------------------------- parent
async function main() {
  if (process.argv.includes("--child=a")) return runChild("a");
  if (process.argv.includes("--child=b")) return runChild("b");

  await mkdir(path.resolve(process.cwd(), EVIDENCE_DIR), { recursive: true });
  const dbFile = dbPathOf();
  // Each run starts from an empty database: state left by a previous run would make every
  // "first time" assertion meaningless.
  await rm(dbFile, { force: true });
  const results = [];
  const check = async (name, fn) => {
    const started = Date.now();
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail: detail ?? null, ms: Date.now() - started });
    } catch (error) {
      results.push({ name, ok: false, error: String(error?.message || error).slice(0, 300), ms: Date.now() - started });
    }
  };
  const assert = (condition, message) => { if (!condition) throw new Error(message); };

  const { db, query } = openQuery(dbFile);
  const repository = createQuerySupervisorRepository({ query });
  const listTasks = listTasksFromQuery(query);
  const quiet = { log() {}, warn() {}, error() {} };
  const makeService = (overrides = {}) => createSupervisorService({
    repository,
    collectSignals: async () => healthySignals(),
    listTasks,
    controls: { snapshot: async () => ({ state: "running" }) },
    now: () => new Date(NOW),
    log: quiet,
    ...overrides
  });

  // 1-2: heartbeat freshness is read from the worker view, not assumed.
  await check("1 worker heartbeat healthy", async () => {
    const report = await makeService().cycle({ trigger: "acceptance" });
    const worker = report.health.subsystems.find(entry => entry.id === "nexus_worker");
    assert(worker.state === "HEALTHY", "worker should be HEALTHY with a live heartbeat");
    return { state: worker.state };
  });
  await check("2 missed heartbeat degraded", async () => {
    const report = await makeService({
      collectSignals: async () => healthySignals({
        nexus: { runtimeEnabled: true, workerMounted: true, liveWorkers: 0, lastHeartbeatAt: new Date(NOW - 600000).toISOString() }
      })
    }).cycle({ trigger: "acceptance" });
    const worker = report.health.subsystems.find(entry => entry.id === "nexus_worker");
    assert(worker.state !== "HEALTHY", "a worker with no live heartbeat must not read HEALTHY");
    return { state: worker.state, reason: worker.reason };
  });

  // 3-7, 14: cross-process crash detection and checkpoint retrieval.
  const crashed = await spawnChild("a", { SUPERVISOR_DB: dbFile });
  await check("3 worker crash detected across processes", async () => {
    assert(crashed.code === 1, "child a was expected to die with code 1, got " + crashed.code);
    const cycles = await repository.latestCycles({ limit: 5 });
    const dead = cycles.find(cycle => cycle.cycleId === "cyc_crashed_process");
    assert(dead && dead.outcome === "running", "the crashed cycle must still be 'running' before recovery");
    return { cycleId: dead.cycleId, outcome: dead.outcome };
  });

  const resumed = await spawnChild("b", { SUPERVISOR_DB: dbFile });
  const childReport = (() => { try { return JSON.parse(resumed.out.trim().split("\n").pop()); } catch { return null; } })();

  await check("4 expired lease detected", async () => {
    assert(childReport?.report?.ok === true, "child b failed: " + resumed.err.slice(0, 200));
    assert(childReport.events.some(event => event.kind === "lease.expired"), "no lease.expired event");
    return { events: childReport.events.length };
  });
  await check("5 checkpoint retrieved in a new process", async () => {
    const decision = childReport.decisions[0];
    assert(decision, "no recovery decision was recorded");
    assert(decision.checkpointId === "ckp_survivor", "wrong checkpoint: " + decision.checkpointId);
    assert(decision.safe === true, "a verified read-only checkpoint should be safe");
    return { checkpointId: decision.checkpointId, decision: decision.decision };
  });
  await check("6 interrupted task is not recovered at level 0", async () => {
    const decision = childReport.decisions[0];
    assert(decision.decision === "no_action", "observe-only must not act, got " + decision.decision);
    assert(decision.applied === false, "observe-only applied an action");
    assert(/observe_only/.test(decision.reason || ""), "reason must say observe_only: " + decision.reason);
    return { reason: decision.reason };
  });
  await check("7 checkpoint persistence across process restart", async () => {
    const row = query("SELECT status FROM habitat_command_tasks WHERE id = ?", ["task_survivor"]).results[0];
    assert(row.status === "working", "the task must be untouched by an observe-only pass, got " + row.status);
    return { status: row.status };
  });
  await check("14 supervisor restart recovery (dead cycle reaped)", async () => {
    const cycles = await repository.latestCycles({ limit: 10 });
    const reaped = cycles.find(cycle => cycle.cycleId === "cyc_crashed_process");
    assert(reaped.outcome === "interrupted", "dead cycle outcome: " + reaped.outcome);
    assert(childReport.events.some(event => event.kind === "cycle.interrupted"), "no cycle.interrupted event");
    return { outcome: reaped.outcome };
  });

  // 8-9: exactly-once recovery. The child proved refusal; the parent now lets level 1 act.
  await check("8 safe lease recovery applied exactly once", async () => {
    await repository.setAutonomyLevel({ level: 1, by: "owner" });
    const service = makeService({
      allowedActions: ["requeue_expired_lease"],
      applyRecovery: async ({ task }) => {
        query("UPDATE habitat_command_tasks SET status = ? WHERE id = ?", ["queued", task.id]);
        return { ok: true };
      }
    });
    const first = await service.cycle({ trigger: "acceptance-recover" });
    assert(first.counters.tasksRecovered === 1, "expected one recovery, got " + first.counters.tasksRecovered);
    const second = await service.cycle({ trigger: "acceptance-recover-again" });
    assert(second.counters.tasksRecovered === 0, "the same task was recovered twice");
    const row = query("SELECT status FROM habitat_command_tasks WHERE id = ?", ["task_survivor"]).results[0];
    assert(row.status === "queued", "task status after recovery: " + row.status);
    return { firstRecovered: first.counters.tasksRecovered, secondRecovered: second.counters.tasksRecovered };
  });

  // 10-13: retry policy, verification escalation, approval enforcement, stop.
  await check("9 retry limits stop at the ceiling", async () => {
    const retry = nextRetry({ attempts: 3, failureClass: "transient_infrastructure", maxAttempts: 3 });
    assert(retry.retry === false && retry.ceilingHit === true, "ceiling not enforced");
    return retry;
  });
  await check("10 exponential backoff with a cap", async () => {
    const one = nextRetry({ attempts: 1, baseMs: 1000, random: () => 0 });
    const two = nextRetry({ attempts: 2, baseMs: 1000, random: () => 0 });
    const capped = nextRetry({ attempts: 9, baseMs: 1000, maxMs: 5000, maxAttempts: 20, random: () => 0 });
    assert(one.delayMs === 800, "attempt 1 delay: " + one.delayMs);
    assert(two.delayMs === 1600, "attempt 2 delay: " + two.delayMs);
    assert(capped.delayMs === 4000, "capped delay: " + capped.delayMs);
    return { one: one.delayMs, two: two.delayMs, capped: capped.delayMs };
  });
  await check("11 failed verification escalates to the owner", async () => {
    insertTask(query, { id: "task_bad_verify", status: "failed", updatedAt: new Date(NOW).toISOString(), attempts: 1, result: { verified: false } });
    let alerts = 0;
    const report = await makeService({ notify: async () => { alerts += 1; return { ok: true }; } }).cycle({ trigger: "acceptance-verify" });
    const events = await repository.listEvents({ taskId: "task_bad_verify" });
    assert(events.some(event => event.kind === "verification.failed"), "no verification.failed event");
    assert(alerts >= 1, "the owner was not alerted");
    return { alerts, overall: report.overall };
  });
  await check("12 owner approval enforced for autonomy", async () => {
    const denied = await makeService().setAutonomyLevel({ level: 3, by: "ax" });
    assert(denied.ok === false, "ax raised the level: " + JSON.stringify(denied));
    assert(/owner_required/.test(denied.code || ""), "refusal did not name the owner requirement: " + denied.code);
    const allowed = await makeService().setAutonomyLevel({ level: 3, by: "owner" });
    assert(allowed.ok === true, "owner could not set the level");
    await repository.setAutonomyLevel({ level: 1, by: "owner" });
    return { denied: denied.code };
  });
  await check("13 emergency stop prevents recovery", async () => {
    insertTask(query, {
      id: "task_stopped", status: "working", updatedAt: new Date(NOW - 40 * 60 * 1000).toISOString(),
      leaseExpiresAt: new Date(NOW - 20 * 60 * 1000).toISOString(), attempts: 1, adapter: "workload.repo_health",
      checkpoints: [{ id: "ckp_stop", phase: "after_verified_step", verified: true }]
    });
    let applied = 0;
    const report = await makeService({
      controls: { snapshot: async () => ({ state: "stopped" }) },
      allowedActions: ["requeue_expired_lease"],
      applyRecovery: async () => { applied += 1; return { ok: true }; }
    }).cycle({ trigger: "acceptance-stop" });
    assert(applied === 0, "recovery ran during an emergency stop");
    assert(report.emergencyStop === true, "stop state was not observed");
    return { applied, emergencyStop: report.emergencyStop };
  });

  // 15: dedupe across cycles and across the event ledger.
  await check("15 notification deduplication", async () => {
    let raised = 0;
    const service = makeService({
      collectSignals: async () => healthySignals({ schema: { checked: true, missing: ["habitat_ax_tick_runs"] } }),
      notify: async () => { raised += 1; return { ok: true }; }
    });
    await service.cycle({ trigger: "acceptance-alert-1" });
    await service.cycle({ trigger: "acceptance-alert-2" });
    await service.cycle({ trigger: "acceptance-alert-3" });
    assert(raised === 1, "expected one alert across three cycles, got " + raised);
    const raisedEvents = await repository.listEvents({ kind: "notification.raised", limit: 200 });
    const fingerprints = raisedEvents.map(event => event.fingerprint);
    assert(new Set(fingerprints).size === fingerprints.length, "a fingerprint was raised twice");
    const suppressed = await repository.listEvents({ kind: "notification.suppressed", limit: 200 });
    assert(suppressed.length >= 1, "nothing was suppressed on the repeat cycles");
    return { raised, uniqueFingerprints: new Set(fingerprints).size, suppressed: suppressed.length };
  });

  // 16: a database outage is reported, never hidden.
  await check("16 database outage handling", async () => {
    const broken = {
      getState: async () => { throw new Error("no such table: habitat_ax_supervisor_state"); },
      beginCycle: async () => ({ ok: true }), finishCycle: async () => ({ ok: true }),
      latestCycles: async () => [], reapStaleCycles: async () => ({ ok: true, reaped: [] }),
      appendEvent: async () => ({ ok: true }), listEvents: async () => [],
      appendDecision: async () => ({ ok: true }), listDecisions: async () => [],
      setAutonomyLevel: async () => ({ ok: true })
    };
    const service = makeService({ repository: broken });
    const state = await service.getState();
    assert(state.ok === false, "an unreadable store reported success");
    assert(state.autonomyLevel === 0, "an unreadable store did not fail closed to OBSERVE");
    return { code: state.code };
  });

  // 17: scheduler staleness is visible as degraded, not healthy.
  await check("17 scheduler failure detection", async () => {
    const signals = signalsFromSystemStatus({
      ok: true,
      components: {
        storage: { state: "ready" }, gateway: { enabled: true, repository: true },
        api: { routes: { nexusRuntime: false } },
        scheduler: { enabled: true, executorEnabled: false, fresh: false, missedTicks: 2501 },
        tasks: { total: 0, queued: 0 }, heartbeat: { enabled: true },
        missions: { enabled: false, counts: {} }, device: { paired: 1, recentlySeen: false }
      }
    });
    const report = await makeService({ collectSignals: async () => signals }).cycle({ trigger: "acceptance-scheduler" });
    const scheduler = report.health.subsystems.find(entry => entry.id === "scheduler");
    assert(scheduler.state === "DEGRADED", "stale scheduler state: " + scheduler.state);
    return { state: scheduler.state, reason: scheduler.reason };
  });

  // 18: production isolation.
  await check("18 production isolation", async () => {
    const refused = productionGuard({ HABITAT_D1_DATABASE_ID: "db-1", HABITAT_PRODUCTION_D1_DATABASE_ID: "db-1" });
    assert(refused.ok === false && refused.code === "production_database_refused", "identical ids were accepted");
    const allowed = productionGuard({ HABITAT_D1_DATABASE_ID: "db-staging", HABITAT_PRODUCTION_D1_DATABASE_ID: "db-prod" });
    assert(allowed.ok === true, "different ids were refused");
    return { refused: refused.code, allowed: allowed.reason };
  });

  db.close();

  const passed = results.filter(entry => entry.ok).length;
  const failed = results.length - passed;
  for (const entry of results) {
    console.log((entry.ok ? "PASS " : "FAIL ") + entry.name + (entry.ok ? "" : " — " + entry.error));
  }
  console.log("\n" + passed + "/" + results.length + " checks passed, " + failed + " failed");
  const evidencePath = path.resolve(process.cwd(), EVIDENCE_DIR, "evidence.json");
  await writeFile(evidencePath, JSON.stringify({
    at: new Date().toISOString(),
    database: path.basename(dbFile),
    processes: [crashed.code, resumed.code],
    passed,
    failed,
    results
  }, null, 2) + "\n", "utf8");
  console.log("evidence: " + evidencePath);
  process.exitCode = failed ? 1 : 0;
}

main().catch(error => {
  console.error("acceptance harness failed:", String(error?.message || error));
  process.exitCode = 1;
});
