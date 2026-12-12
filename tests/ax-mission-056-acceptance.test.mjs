import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { runTick } from "../scripts/nexus-tick.mjs";
import { createD1CommandTaskRepository } from "../d1-command-task-repository.mjs";
import {
  createD1Query,
  createD1RowQuery,
  createNexusWorker,
  NEXUS_HEARTBEAT_TABLE_SQL
} from "../nexus-runtime.mjs";
import { createUniversalCommandEngine } from "../universal-command-engine.mjs";
import { createToolRegistry } from "../tool-registry.mjs";
import { createExecutionControls } from "../ax-execution-controls.mjs";
import { createQueryControlRepository } from "../ax-control-repository.mjs";
import { createBoundedScheduler } from "../ax-bounded-scheduler.mjs";
import { createMemoryTickRuns } from "../ax-tick-run-repository.mjs";
import { createQueryCheckpoints } from "../ax-checkpoint-d1.mjs";
import { registerControlRoutes } from "../ax-control-routes.mjs";
import { buildCockpitPayload } from "../ax-cockpit.mjs";
import { detectExceptions, recordExceptions } from "../ax-exceptions.mjs";
import { riskClassForTask, canExecuteWithoutApproval } from "../ax-task-risk.mjs";

/**
 * Mission 056 integrated acceptance suite.
 *
 * Every assertion below runs the production code path — the command engine, the Nexus worker, the
 * one-shot tick, the durable control plane, the bounded scheduler, the control routes — over SQLite
 * behind the real D1 HTTP shape. Nothing here is a mock of the behaviour under test.
 *
 * This is NOT a live Cloudflare D1 test and proves nothing about a deployment. It does not use the
 * network, staging, Render or GitHub.
 *
 * The two migrations it executes (0026, 0028) are read from the repository so the suite also proves
 * they are forward-applicable to an empty database and additive-only.
 */

const CREDS = Object.freeze({
  CLOUDFLARE_ACCOUNT_ID: "acct-accept",
  HABITAT_D1_DATABASE_ID: "db-accept-0001",
  HABITAT_D1_API_TOKEN: "d1_token_accept_" + "y".repeat(20),
  NEXUS_RUNTIME_ENABLED: "true"
});

const quiet = { log() {}, warn() {}, error() {} };

const MIGRATION_0026 = readFileSync(new URL("../migrations/0026_ax_run_checkpoints.sql", import.meta.url), "utf8");
const MIGRATION_0028 = readFileSync(new URL("../migrations/0028_ax_tick_runs.sql", import.meta.url), "utf8");

/**
 * A D1 transport shim: same request shape as the repository, SQLite as the engine. `fail(sql)` may be
 * installed to inject a persistence failure for one statement, which is how the fault tests work.
 */
function makeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(MIGRATION_0026);
  db.exec(MIGRATION_0028);
  const urls = [];
  let failure = null;
  const fetchImpl = async (url, init = {}) => {
    urls.push(String(url));
    const { sql, params = [] } = JSON.parse(init.body || "{}");
    if (failure && failure(sql, params)) throw new Error("injected_d1_failure");
    const rows = db.prepare(sql).all(...params);
    return { ok: true, status: 200, async json() { return { success: true, result: [{ results: rows }] }; } };
  };
  const config = {
    accountId: CREDS.CLOUDFLARE_ACCOUNT_ID,
    databaseId: CREDS.HABITAT_D1_DATABASE_ID,
    apiToken: CREDS.HABITAT_D1_API_TOKEN,
    fetchImpl
  };
  const repository = createD1CommandTaskRepository(config);
  const query = createD1Query(config);
  const rowQuery = createD1RowQuery(config);
  const controls = createExecutionControls({ repository: createQueryControlRepository({ query: rowQuery }) });
  return {
    db,
    urls,
    fetchImpl,
    repository,
    query,
    rowQuery,
    controls,
    fail(matcher) { failure = matcher; },
    clearFailure() { failure = null; },
    async init() {
      await repository.initialize();
      await query(NEXUS_HEARTBEAT_TABLE_SQL);
      await controls.initialize();
    }
  };
}

function task(id, { adapter = "runtime.health", status = "queued", approvals = [] } = {}) {
  const at = new Date().toISOString();
  return {
    id,
    objective: "acceptance task " + id,
    requestedBy: "ax",
    role: "ax",
    status,
    adapter,
    attempts: 0,
    approvals,
    createdAt: at,
    updatedAt: at,
    history: []
  };
}

function engineOver(d1) {
  return createUniversalCommandEngine({
    repository: d1.repository,
    registry: createToolRegistry({ env: {} })
  });
}

function workerOver(d1, { adapters = {}, ...options } = {}) {
  return createNexusWorker({
    repository: d1.repository,
    query: d1.query,
    engine: engineOver(d1),
    adapters,
    controls: d1.controls,
    log: quiet,
    ...options
  });
}

function tickEnv(extra = {}) {
  return { ...CREDS, ...extra };
}

function tickRows(d1) {
  return d1.db.prepare("SELECT outcome, tasks_claimed, tasks_completed FROM habitat_ax_tick_runs ORDER BY started_at ASC, rowid ASC").all();
}

// ---------------------------------------------------------------------------------- 1, 2, 3, 11
test("admission is validated, durable and idempotent; a reused key is one task", async () => {
  const d1 = makeD1();
  await d1.init();
  const engine = engineOver(d1);

  const first = await engine.submit({ objective: "check runtime health", adapter: "runtime.health", idempotencyKey: "accept-1" });
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);

  const second = await engine.submit({ objective: "check runtime health", adapter: "runtime.health", idempotencyKey: "accept-1" });
  assert.equal(second.ok, true);
  assert.equal(second.replayed, true);
  assert.equal(second.task.id, first.task.id);

  const stored = await d1.repository.get(first.task.id);
  assert.equal(stored.status, "queued");
  assert.equal(stored.idempotencyKey, "accept-1");
  assert.equal((await d1.repository.list({ limit: 50 })).length, 1, "one durable row, not two");

  const conflict = await engine.submit({ objective: "a different objective", adapter: "runtime.health", idempotencyKey: "accept-1" });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "idempotency_conflict");
  assert.equal((await d1.repository.list({ limit: 50 })).length, 1);
});

// ---------------------------------------------------------------------------------- 4, 8, 12, 13
test("a fenced claim executes exactly once and the durable tick ledger records it", async () => {
  const d1 = makeD1();
  await d1.init();
  await d1.controls.resume({ by: "test-owner" });
  await d1.repository.create(task("cmd_claim"));

  let observed = null;
  let calls = 0;
  const worker = workerOver(d1, {
    workerId: "w-accept",
    adapters: {
      "runtime.health": async claimed => {
        calls += 1;
        observed = await d1.repository.get(claimed.id);
        return { ok: true, summary: "runtime healthy", evidence: ["runtime:ok"] };
      }
    }
  });

  const first = await worker.tick();
  assert.equal(first.claimed, 1);
  assert.equal(first.completed, 1);
  assert.equal(observed.status, "working", "the row was working while the adapter ran");
  assert.ok(observed.fence, "the claim is fenced");
  assert.ok(Date.parse(observed.leaseUntil) > Date.now() - 1_000, "the claim has a lease");

  const second = await worker.tick();
  assert.equal(second.claimed, 0, "a completed task is not claimed again");
  assert.equal(calls, 1, "the adapter ran exactly once");

  const stored = await d1.repository.get("cmd_claim");
  assert.equal(stored.status, "done");
  assert.equal(stored.result.verifiedBy, "w-accept");

  // The orchestrated path records the same outcome in the 0028 ledger.
  await d1.repository.create(task("cmd_ledger"));
  const { exitCode, report } = await runTick({ env: tickEnv(), fetchImpl: d1.fetchImpl, log: quiet });
  assert.equal(exitCode, 0, JSON.stringify(report));
  assert.equal(report.tickRun.recorded, true);
  const rows = tickRows(d1);
  const last = rows[rows.length - 1];
  assert.equal(last.outcome, "ok");
  assert.equal(last.tasks_claimed, 1);
  assert.equal(last.tasks_completed, 1);
});

// ---------------------------------------------------------------------------------- 5
test("concurrency and duration limits are enforced at the execution boundary", async () => {
  const d1 = makeD1();
  await d1.init();
  await d1.controls.resume({ by: "test-owner" });
  await d1.controls.setLimits({ maxConcurrentTasks: 1, maxQueueSize: 100 });

  const working = task("cmd_working", { status: "working" });
  Object.assign(working, {
    fence: "fence-live",
    claimedBy: "alive",
    leaseUntil: new Date(Date.now() + 60_000).toISOString()
  });
  await d1.repository.create(working);
  await d1.repository.create(task("cmd_next"));

  const blocked = await runTick({ env: tickEnv(), fetchImpl: d1.fetchImpl, log: quiet });
  assert.equal(blocked.exitCode, 4, JSON.stringify(blocked.report));
  assert.equal(blocked.report.tick.reason, "concurrency_limit");
  assert.equal((await d1.repository.get("cmd_next")).status, "queued");

  // A hung adapter is bounded by the durable limit, not only by worker configuration.
  const d1b = makeD1();
  await d1b.init();
  await d1b.controls.resume({ by: "test-owner" });
  // 120ms is below the durable bound's 1s minimum and is refused; 1s is the smallest enforceable
  // attempt ceiling, and it must win over a much larger worker-configured timeout.
  const tooSmall = await d1b.controls.setLimits({ maxTaskDurationMs: 120 });
  assert.equal(tooSmall.ok, false);
  assert.equal(tooSmall.code, "invalid_limits");
  const applied = await d1b.controls.setLimits({ maxTaskDurationMs: 1_000 });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  await d1b.repository.create(task("cmd_slow"));
  const slowWorker = workerOver(d1b, {
    adapterTimeoutMs: 60_000,
    adapters: { "runtime.health": () => new Promise(() => {}) }
  });
  const started = Date.now();
  await slowWorker.tick();
  const took = Date.now() - started;
  const failed = await d1b.repository.get("cmd_slow");
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /timed out after 1000ms/);
  assert.ok(took < 5_000, "the durable bound ended the attempt");
});

test("the queue cap is enforced at admission and never deadlocks the drain", async () => {
  const d1 = makeD1();
  await d1.init();
  await d1.controls.resume({ by: "test-owner" });
  await d1.controls.setLimits({ maxQueueSize: 1, maxConcurrentTasks: 5 });
  await d1.repository.create(task("cmd_cap"));

  // Admission refuses new work at the cap...
  const admission = await d1.controls.gateAdmission({ queueSize: 1 });
  assert.equal(admission.ok, false);
  assert.equal(admission.code, "queue_saturated");
  // ...but the claim that drains the queue is still allowed, so a full queue cannot deadlock.
  const ran = await runTick({ env: tickEnv(), fetchImpl: d1.fetchImpl, log: quiet });
  assert.equal(ran.exitCode, 0, JSON.stringify(ran.report));
  assert.equal(ran.report.tick.claimed, 1);
  assert.equal((await d1.repository.get("cmd_cap")).status, "done");
});

// ---------------------------------------------------------------------------------- 6, 7
test("risk classes fail closed and consequential work is parked until approval", async () => {
  assert.equal(riskClassForTask({ adapter: "runtime.health" }), "read_only");
  assert.equal(riskClassForTask({ adapter: "publish.demo" }), "consequential_external");
  assert.equal(riskClassForTask({}), "consequential_external", "an unknown adapter is the most gated class");
  assert.equal(canExecuteWithoutApproval({ adapter: "runtime.health" }).ok, true);
  assert.equal(canExecuteWithoutApproval({ id: "t", adapter: "publish.demo" }).code, "approval_required");
  assert.equal(
    canExecuteWithoutApproval({ id: "t", adapter: "publish.demo", approvals: [{ taskId: "t", state: "expired" }] }).code,
    "approval_expired"
  );
  assert.equal(
    canExecuteWithoutApproval({ id: "t", adapter: "publish.demo", approvals: [{ taskId: "t", state: "denied" }] }).code,
    "approval_rejected"
  );
  assert.equal(
    canExecuteWithoutApproval({ id: "t", adapter: "publish.demo", approvals: [{ taskId: "t", state: "approved" }] }).ok,
    true
  );

  const d1 = makeD1();
  await d1.init();
  await d1.controls.resume({ by: "test-owner" });
  await d1.repository.create(task("cmd_publish", { adapter: "publish.demo" }));
  let calls = 0;
  const worker = workerOver(d1, {
    adapters: {
      "publish.demo": async () => {
        calls += 1;
        return { ok: true, summary: "published", evidence: ["published"] };
      }
    }
  });
  await worker.tick();
  assert.equal(calls, 0, "the consequential adapter never ran");
  const parked = await d1.repository.get("cmd_publish");
  assert.equal(parked.status, "needs_approval");
  assert.equal(parked.approvalRequirement.riskClass, "consequential_external");
  assert.equal(parked.fence, undefined, "the fence was released so the owner can decide");
  const events = await d1.controls.events({ limit: 20 });
  assert.ok((events.events || events).some(event => event.event === "task.approval_required"));

  // A granted approval on the task's own list allows exactly one execution.
  await d1.repository.create(task("cmd_publish_ok", { adapter: "publish.demo", approvals: [{ state: "approved" }] }));
  await worker.tick();
  assert.equal(calls, 1);
  assert.equal((await d1.repository.get("cmd_publish_ok")).status, "done");
});

// ---------------------------------------------------------------------------------- 9
test("a verified checkpoint is durable and resumption does not re-run the adapter", async () => {
  const d1 = makeD1();
  await d1.init();
  await d1.controls.resume({ by: "test-owner" });
  const checkpoints = createQueryCheckpoints({ query: d1.rowQuery });
  (await checkpoints.verify()).ok;

  let calls = 0;
  const worker = workerOver(d1, {
    workerId: "w-checkpoint",
    checkpoints,
    adapters: {
      "runtime.health": async () => {
        calls += 1;
        return { ok: true, summary: "first run evidence", evidence: ["runtime:ok"] };
      }
    }
  });

  await d1.repository.create(task("cmd_cp1"));
  await worker.tick();
  assert.equal((await d1.repository.get("cmd_cp1")).status, "done");
  const saved = await checkpoints.load("cmd_cp1");
  assert.ok(saved, "the verified result was persisted before completion");
  assert.equal(saved.step, "verified");
  assert.equal(saved.payload.adapter, "runtime.health");

  // A task whose verified checkpoint already exists completes from it.
  await d1.repository.create(task("cmd_cp2"));
  await checkpoints.save({
    threadId: "cmd_cp2",
    checkpointId: "cmd_cp2:verified",
    owner: "w-checkpoint",
    step: "verified",
    payload: { adapter: "runtime.health", result: { summary: "resumed result", evidence: ["runtime:ok"] } }
  });
  const before = calls;
  await worker.tick();
  assert.equal(calls, before, "the adapter was not run again");
  const resumed = await d1.repository.get("cmd_cp2");
  assert.equal(resumed.status, "done");
  assert.equal(resumed.result.summary, "resumed result");
});

// ---------------------------------------------------------------------------------- 10, 11
test("recovery requeues only expired leases and leaves a live lease alone", async () => {
  const d1 = makeD1();
  await d1.init();
  const expired = task("cmd_expired", { status: "working" });
  Object.assign(expired, { fence: "fence-dead", claimedBy: "dead", leaseUntil: "2000-01-01T00:00:00.000Z" });
  const live = task("cmd_live", { status: "working" });
  Object.assign(live, { fence: "fence-alive", claimedBy: "alive", leaseUntil: new Date(Date.now() + 60_000).toISOString() });
  await d1.repository.create(expired);
  await d1.repository.create(live);

  const worker = workerOver(d1);
  const outcome = await worker.recoverExpired();
  assert.deepEqual(outcome, { requeued: 1, exhausted: 0, lost: 0 });

  const recovered = await d1.repository.get("cmd_expired");
  assert.equal(recovered.status, "queued");
  assert.equal(recovered.attempts, 1);
  assert.equal(recovered.fence, null);
  assert.equal((await d1.repository.get("cmd_live")).status, "working", "a live lease was not stolen");
});

test("two workers racing one task execute it exactly once", async () => {
  const d1 = makeD1();
  await d1.init();
  await d1.controls.resume({ by: "test-owner" });
  await d1.repository.create(task("cmd_race"));

  let calls = 0;
  const adapters = {
    "runtime.health": async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 15));
      return { ok: true, summary: "race winner", evidence: ["runtime:ok"] };
    }
  };
  const first = workerOver(d1, { workerId: "w-race-1", adapters });
  const second = workerOver(d1, { workerId: "w-race-2", adapters });
  await Promise.all([first.tick(), second.tick()]);

  assert.equal(calls, 1, "one adapter invocation across both workers");
  const stored = await d1.repository.get("cmd_race");
  assert.equal(stored.status, "done");
  assert.ok(["w-race-1", "w-race-2"].includes(stored.result.verifiedBy));
});

// ---------------------------------------------------------------------------------- 16
test("pause, cancel, emergency stop and reset are enforced in the tick path", async () => {
  const d1 = makeD1();
  await d1.init();
  await d1.repository.create(task("cmd_pausable"));

  await d1.controls.pause({ by: "owner", reason: "acceptance pause" });
  let result = await runTick({ env: tickEnv(), fetchImpl: d1.fetchImpl, log: quiet });
  assert.equal(result.exitCode, 4);
  assert.equal(result.report.tick.reason, "paused");
  assert.equal((await d1.repository.get("cmd_pausable")).status, "queued", "paused claims, not the row");
  await d1.controls.resume({ by: "owner" });

  const engine = engineOver(d1);
  const cancelled = await engine.cancel({ taskId: "cmd_pausable", by: "owner", reason: "acceptance cancel" });
  assert.equal(cancelled.ok, true);
  assert.equal((await d1.repository.get("cmd_pausable")).status, "cancelled");
  result = await runTick({ env: tickEnv(), fetchImpl: d1.fetchImpl, log: quiet });
  assert.equal(result.report.tick.claimed, 0, "a cancelled task is never claimed");

  const dead = task("cmd_dead", { status: "working" });
  Object.assign(dead, { fence: "fence-dead", claimedBy: "dead", leaseUntil: "2000-01-01T00:00:00.000Z" });
  await d1.repository.create(dead);
  await d1.controls.emergencyStop({ by: "owner", reason: "acceptance stop" });
  result = await runTick({ env: tickEnv(), fetchImpl: d1.fetchImpl, log: quiet });
  assert.equal(result.exitCode, 4);
  assert.equal(result.report.tick.reason, "stopped");
  assert.equal((await d1.repository.get("cmd_dead")).status, "working", "stop freezes recovery");

  await d1.controls.reset({ by: "owner", reason: "acceptance reset" });
  result = await runTick({ env: tickEnv(), fetchImpl: d1.fetchImpl, log: quiet });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(result.report.tick.recovered, 1, "reset restores the safe recovery path");
});

test("cancellation cannot race a fenced completion", async () => {
  const d1 = makeD1();
  await d1.init();
  const fenced = task("cmd_fenced", { status: "working" });
  Object.assign(fenced, {
    fence: "fence-live",
    claimedBy: "w-live",
    leaseUntil: new Date(Date.now() + 60_000).toISOString()
  });
  await d1.repository.create(fenced);

  const outcome = await engineOver(d1).cancel({ taskId: "cmd_fenced", by: "owner", reason: "race" });
  assert.equal(outcome.ok, false);
  // ACTUAL BEHAVIOUR: the engine refuses with `claim_required`; the control route's status map does
  // not translate that code, so the cockpit sees 400 rather than the documented 409
  // `task_owned_by_worker`. The refusal itself is correct (no owner overwrite of a fenced task).
  // Reported to the integration owner as a P2 contract/status mismatch.
  assert.equal(outcome.code, "claim_required");
  assert.equal((await d1.repository.get("cmd_fenced")).status, "working", "the owner cannot overwrite a fenced task");
});

// ---------------------------------------------------------------------------------- 17
function makeApp() {
  const routes = new Map();
  return {
    routes,
    post(path, ...handlers) { routes.set("POST " + path, handlers); },
    get(path, ...handlers) { routes.set("GET " + path, handlers); }
  };
}

function recorder() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    set(key, value) { this.headers[key] = value; return this; }
  };
}

function matchRoute(pattern, path) {
  const a = pattern.split("/").filter(Boolean);
  const b = path.split("/").filter(Boolean);
  if (a.length !== b.length) return null;
  const params = {};
  for (let index = 0; index < a.length; index += 1) {
    if (a[index].startsWith(":")) params[a[index].slice(1)] = decodeURIComponent(b[index]);
    else if (a[index] !== b[index]) return null;
  }
  return params;
}

async function invoke(app, key, req = {}) {
  const [method, path] = key.split(" ");
  let handlers = app.routes.get(key);
  let params = {};
  if (!handlers) {
    for (const [routeKey, candidate] of app.routes) {
      const [routeMethod, routePath] = routeKey.split(" ");
      if (routeMethod !== method) continue;
      const match = matchRoute(routePath, path);
      if (match) { handlers = candidate; params = match; break; }
    }
  }
  assert.ok(handlers, "route exists: " + key);
  const request = { ...req, params: { ...params, ...(req.params || {}) } };
  const res = recorder();
  let index = 0;
  let called = true;
  while (index < handlers.length && called) {
    called = false;
    await handlers[index](request, res, () => { called = true; index += 1; });
  }
  return res;
}

test("protected control operations refuse missing, invalid and non-owner credentials", async () => {
  const d1 = makeD1();
  await d1.init();
  await d1.controls.resume({ by: "test-owner" });
  const engine = engineOver(d1);
  const base = { controls: d1.controls, engine, taskRepository: d1.repository, log: quiet };

  // No authentication middleware at all: the route answers 503, never 200.
  const unguarded = makeApp();
  registerControlRoutes(unguarded, base);
  let res = await invoke(unguarded, "POST /ax/command/control/pause", { body: {} });
  assert.equal(res.statusCode, 503);
  assert.equal((await d1.controls.snapshot()).state, "running", "nothing changed");

  // An invalid Ax credential is refused before the control plane is touched.
  const denyAx = (req, resOut) => resOut.status(401).json({ ok: false, code: "unauthorized" });
  const denyOwner = (req, resOut) => resOut.status(403).json({ ok: false, code: "forbidden" });
  const credentialed = makeApp();
  registerControlRoutes(credentialed, { ...base, requireAx: denyAx, requireOwnerDevice: denyOwner });
  res = await invoke(credentialed, "POST /ax/command/control/pause", { body: {} });
  assert.equal(res.statusCode, 401);
  res = await invoke(credentialed, "POST /ax/command/control/stop", { body: {} });
  assert.equal(res.statusCode, 401);

  // Valid Ax credential, but no owner device: a consequential control is refused.
  const passAx = (req, _res, next) => { req.axRole = "bridge"; return next(); };
  const ownerRequired = makeApp();
  registerControlRoutes(ownerRequired, { ...base, requireAx: passAx, requireOwnerDevice: denyOwner });
  res = await invoke(ownerRequired, "POST /ax/command/control/stop", { body: {} });
  assert.equal(res.statusCode, 403);
  assert.equal((await d1.controls.snapshot()).state, "running", "a non-owner cannot stop execution");

  // Owner device present: the action is applied and the response is the durable state.
  const ownerOk = (req, _res, next) => { req.ownerDeviceId = "galaxy-s26"; return next(); };
  const owned = makeApp();
  registerControlRoutes(owned, { ...base, requireAx: passAx, requireOwnerDevice: ownerOk });
  res = await invoke(owned, "POST /ax/command/control/stop", { body: { reason: "acceptance" } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.control.state, "stopped");
  assert.equal((await d1.controls.snapshot()).state, "stopped");
  assert.equal(JSON.stringify(res.body).includes(CREDS.HABITAT_D1_API_TOKEN), false, "no credential is echoed");

  // A fenced task cannot be cancelled through the route.
  const fenced = task("cmd_route_fenced", { status: "working" });
  Object.assign(fenced, { fence: "f", claimedBy: "w", leaseUntil: new Date(Date.now() + 60_000).toISOString() });
  await d1.repository.create(fenced);
  res = await invoke(owned, "POST /ax/command/control/cancel/cmd_route_fenced", { body: {} });
  // Refused with the documented 409 (the engine names its refusal `claim_required`), never 200.
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, "claim_required");
  assert.notEqual((await d1.repository.get("cmd_route_fenced")).status, "cancelled");
});

// ---------------------------------------------------------------------------------- 18
test("a declared production database id stops the tick before any claim", async () => {
  const d1 = makeD1();
  await d1.init();
  await d1.repository.create(task("cmd_isolated"));

  const { exitCode, report } = await runTick({
    env: tickEnv({ HABITAT_PRODUCTION_D1_DATABASE_ID: CREDS.HABITAT_D1_DATABASE_ID }),
    fetchImpl: d1.fetchImpl,
    log: quiet
  });

  assert.equal(exitCode, 4, JSON.stringify(report));
  assert.equal(report.state, "invariant_failed");
  assert.deepEqual(report.failures, ["databaseIdentityOk"]);
  assert.equal((await d1.repository.get("cmd_isolated")).status, "queued", "no work was claimed");
  assert.equal((await d1.controls.snapshot()).state, "stopped", "the invariant guard stopped execution");
  assert.ok(d1.urls.every(url => url.includes(CREDS.HABITAT_D1_DATABASE_ID)), "only the configured database was addressed");
  assert.ok(d1.urls.every(url => !url.includes("db-production")));
});

// ---------------------------------------------------------------------------------- fault injection
test("a failing persistence write fails closed, never reports healthy", async () => {
  const d1 = makeD1();
  await d1.init();
  await d1.controls.resume({ by: "test-owner" });
  await d1.repository.create(task("cmd_fault"));
  d1.fail(sql => sql.includes("SET status = 'working'"));

  const { exitCode, report } = await runTick({ env: tickEnv(), fetchImpl: d1.fetchImpl, log: quiet });
  assert.equal(exitCode, 1, JSON.stringify(report));
  assert.equal(report.ok, false);
  assert.equal(report.state, "tick_failed");
  assert.equal((await d1.repository.get("cmd_fault")).status, "queued", "the task is recoverable, not lost");
  assert.equal(tickRows(d1).at(-1).outcome, "failed", "the ledger did not record success");
});

test("an unreadable control plane refuses the tick instead of executing", async () => {
  const d1 = makeD1();
  await d1.init();
  await d1.repository.create(task("cmd_no_controls"));
  d1.fail(sql => sql.trim().startsWith("SELECT") && sql.includes("habitat_ax_execution_control"));

  const { exitCode, report } = await runTick({ env: tickEnv(), fetchImpl: d1.fetchImpl, log: quiet });
  assert.equal(exitCode, 4, JSON.stringify(report));
  assert.equal(report.state, "control_blocked");
  assert.equal(report.tick.reason, "control_unavailable");
  assert.equal((await d1.repository.get("cmd_no_controls")).status, "queued");
});

// ---------------------------------------------------------------------------------- scheduler
test("the bounded scheduler is disabled by default and refuses overlapping ticks", async () => {
  const d1 = makeD1();
  await d1.init();
  await d1.controls.resume({ by: "test-owner" });
  const tickRuns = createMemoryTickRuns();
  let runs = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const scheduler = createBoundedScheduler({
    controls: d1.controls,
    tickRuns,
    runOnce: async () => {
      runs += 1;
      await gate;
      return { ok: true, counters: { tasksClaimed: 1, tasksCompleted: 1 } };
    },
    log: quiet
  });

  const disabled = await scheduler.tick();
  assert.equal(disabled.ok, false);
  assert.equal(disabled.code, "disabled");
  assert.equal(runs, 0, "a disabled scheduler runs nothing");

  const configured = await scheduler.configure({ enabled: true }, { by: "owner" });
  assert.equal(configured.ok, true);

  const first = scheduler.tick();
  await new Promise(resolve => setTimeout(resolve, 10));
  const overlapping = await scheduler.tick();
  assert.equal(overlapping.ok, false);
  assert.equal(overlapping.code, "overlap");
  assert.equal(overlapping.ran, false);

  release();
  const finished = await first;
  assert.equal(finished.ok, true);
  assert.equal(runs, 1, "the run body executed once");

  const status = await scheduler.status();
  assert.equal(status.ok, true);
  assert.equal(status.enabled, true);
  assert.ok(status.lastRun, "the durable ledger has the run");
  assert.equal(status.lastRun.outcome, "ok");
});

// ---------------------------------------------------------------------------------- 14
test("the cockpit projects durable state and never turns unknown into healthy", async () => {
  const d1 = makeD1();
  await d1.init();
  await d1.controls.resume({ by: "test-owner" });
  await d1.repository.create(task("cmd_cockpit"));
  await runTick({ env: tickEnv(), fetchImpl: d1.fetchImpl, log: quiet });

  const snapshot = await d1.controls.snapshot();
  const status = {
    generatedAt: new Date().toISOString(),
    commit: "acceptance",
    components: {
      backend: { state: "ok" },
      tasks: { total: 1, queued: 0, claimed: 0, running: 0, completed: 1, failed: 0 },
      workers: { execution: { state: "idle", canExecute: false } },
      recovery: { state: "ok" }
    }
  };
  const payload = buildCockpitPayload({
    status,
    controls: snapshot,
    scheduler: null,
    queue: { eligible: 0, blocked: 0, stale: false },
    approvals: null,
    events: [],
    exceptions: []
  });
  assert.equal(payload.ok, true);
  assert.equal(payload.controls.state, "running");
  assert.equal(payload.tasks.completed, 1);
  assert.equal(payload.generatedAt, status.generatedAt, "the timestamp is the collector's, not a new claim");
  assert.equal(JSON.stringify(payload).includes(CREDS.HABITAT_D1_API_TOKEN), false);

  const unknown = buildCockpitPayload({});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.controls.state, null, "unknown state is distinct from healthy");
  assert.equal(unknown.tasks, null);
});

// ---------------------------------------------------------------------------------- 15
test("exceptions are deduplicated and a notification store failure is reported, never hidden", async () => {
  const facts = {
    status: { components: { tasks: { failed: 2 } } },
    queue: { eligible: 100, blocked: 0 },
    controls: { state: "stopped", stoppedAt: "2026-01-01T00:00:00.000Z", limits: { maxQueueSize: 100 } },
    nowMs: 0
  };
  const first = detectExceptions(facts);
  const second = detectExceptions(facts);
  assert.deepEqual(second, first, "the projection is deterministic");
  const keys = first.map(item => item.dedupeKey);
  assert.equal(new Set(keys).size, keys.length, "no duplicate dedupe keys");
  assert.ok(first.some(item => item.kind === "task_failed"));
  assert.ok(first.some(item => item.kind === "emergency_stop"));
  assert.ok(first.some(item => item.kind === "queue_saturated"));

  const seen = new Set();
  const notifications = {
    async record({ dedupeKey }) {
      const created = !seen.has(dedupeKey);
      seen.add(dedupeKey);
      return { ok: true, created, notification: { id: "n_" + dedupeKey } };
    }
  };
  const recorded = await recordExceptions({ notifications, detections: first });
  assert.equal(recorded.failed, 0);
  assert.equal(recorded.created, first.length);
  const replayed = await recordExceptions({ notifications, detections: first });
  assert.equal(replayed.created, 0);
  assert.equal(replayed.duplicates, first.length);

  const unwired = await recordExceptions({ detections: first });
  assert.equal(unwired.ok, false);
  assert.equal(unwired.code, "notifications_not_configured");
  assert.equal(unwired.created, 0, "never claims a notification was kept");
});
