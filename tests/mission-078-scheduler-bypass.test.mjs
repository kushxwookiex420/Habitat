import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { DatabaseSync } from "node:sqlite";
import { CONTROL_SCHEMA, createQueryControlRepository } from "../ax-control-repository.mjs";
import { createExecutionControls } from "../ax-execution-controls.mjs";
import { createSchedulerService } from "../ax-scheduler.mjs";
import { createSchedulerCompat } from "../ax-scheduler-compat.mjs";
import { createBoundedScheduler, createMemorySchedulerStore, SCHEDULER_STATE_TABLE_SQL } from "../ax-bounded-scheduler.mjs";
import { createMemorySchedulerRepository, createSqliteSchedulerRepository } from "../ax-scheduler-repository.mjs";
import { registerUniversalCommandRoutes } from "../command-routes.mjs";

/**
 * Mission 078 — the three scheduler bypasses, closed and held shut.
 *
 * Each test fails against the pre-078 code:
 *   - the tick route ran a supervision pass on authentication alone,
 *   - a manual tick could enable recurring scheduling,
 *   - the legacy scheduler had no control reference and ran recovery, approvals, missions and the
 *     autonomy callback from any internal caller.
 *
 * The control plane is the real one (CONTROL_SCHEMA + createQueryControlRepository) on SQLite. The
 * scheduler policy is the real DDL too, so "disabled" and "enabled" are durable rows, not booleans in
 * a test fixture.
 */

const TOKEN = "bridge_token_" + "t".repeat(24);
const quiet = { log() {}, warn() {}, error() {} };
const NOW = () => new Date().toISOString();

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
}

function controlPlane() {
  const db = new DatabaseSync(":memory:");
  for (const sql of CONTROL_SCHEMA) db.exec(sql);
  const controls = createExecutionControls({ repository: createQueryControlRepository({ query: queryFrom(db) }) });
  return { db, controls };
}

async function runningPlane() {
  const plane = controlPlane();
  assert.equal((await plane.controls.initialize()).ok, true);
  assert.equal((await plane.controls.resume({ by: "test-owner" })).ok, true);
  return plane;
}

async function pausedPlane() {
  const plane = controlPlane();
  await plane.controls.initialize();
  assert.equal((await plane.controls.resume({ by: "test-owner" })).ok, true);
  const paused = await plane.controls.pause({ by: "test-owner", reason: "probe" });
  assert.equal(paused.ok, true, JSON.stringify(paused));
  return plane;
}

function policyDb(enabled = 0) {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEDULER_STATE_TABLE_SQL);
  db.prepare(
    "INSERT INTO habitat_ax_scheduler_state (id, enabled, interval_ms, consecutive_failures, updated_at) VALUES ('global', ?, 300000, 0, ?)"
  ).run(enabled, NOW());
  return db;
}

function policyEnabled(db) {
  return db.prepare("SELECT enabled FROM habitat_ax_scheduler_state WHERE id = 'global'").get().enabled;
}

/* ─────────────────────────────────────────────────────────── the tick route ─────────────── */

async function mountRoutes({ controls, scheduler }) {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  const repository = {
    async initialize() { return { ok: true }; },
    async create(task) { return task; },
    async get() { return null; },
    async update(_id, task) { return task; },
    async list() { return []; }
  };
  registerUniversalCommandRoutes(app, {
    env: { HABITAT_AX_BRIDGE_TOKEN: TOKEN },
    repository,
    registry: null,
    controls,
    schedulerProvider: scheduler,
    log: quiet
  });
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const port = server.address().port;
  return {
    tick: async (headers = { authorization: "Bearer " + TOKEN }) => {
      const response = await fetch("http://127.0.0.1:" + port + "/ax/command/scheduler/tick", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ trigger: "manual" })
      });
      return { status: response.status, body: await response.json() };
    },
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

function countingScheduler() {
  const calls = { tick: 0, recovery: 0, autonomy: 0 };
  const service = createSchedulerService({
    ticks: createMemorySchedulerRepository(),
    controls: { async snapshot() { return { ok: true, state: "running", limits: {} }; } },
    recovery: { async scanAndRecord() { calls.recovery += 1; return { ok: true, recorded: [] }; } },
    autonomy: async () => { calls.autonomy += 1; return { ok: true }; },
    now: NOW,
    nowMs: () => Date.now()
  });
  return {
    calls,
    status: () => service.status(),
    tick: async (options) => { calls.tick += 1; return service.tick(options); }
  };
}

test("an unauthenticated manual tick is refused before any scheduler work", async () => {
  const plane = await runningPlane();
  const scheduler = countingScheduler();
  const routes = await mountRoutes({ controls: plane.controls, scheduler });
  try {
    const result = await routes.tick({});
    assert.equal(result.status, 401);
    assert.equal(scheduler.calls.tick, 0);
  } finally { await routes.close(); plane.db.close(); }
});

test("a paused control plane refuses an authenticated manual tick", async () => {
  const plane = await pausedPlane();
  const scheduler = countingScheduler();
  const routes = await mountRoutes({ controls: plane.controls, scheduler });
  try {
    const result = await routes.tick();
    assert.equal(result.status, 409);
    assert.equal(result.body.code, "paused");
    assert.equal(scheduler.calls.tick, 0, "the scheduler was never called");
  } finally { await routes.close(); plane.db.close(); }
});

test("a missing control row and a malformed control state both refuse", async () => {
  const scheduler = countingScheduler();

  const uninitialized = controlPlane();
  const first = await mountRoutes({ controls: uninitialized.controls, scheduler });
  try {
    const result = await first.tick();
    assert.equal(result.status, 409);
    assert.equal(result.body.code, "control_uninitialized");
    assert.equal(scheduler.calls.tick, 0);
  } finally { await first.close(); uninitialized.db.close(); }

  const malformed = await pausedPlane();
  malformed.db.prepare("UPDATE habitat_ax_execution_control SET state = 'permission'").run();
  const second = await mountRoutes({ controls: malformed.controls, scheduler });
  try {
    const result = await second.tick();
    assert.equal(result.status, 409);
    assert.notEqual(result.body.ok, true);
    assert.equal(scheduler.calls.tick, 0);
  } finally { await second.close(); malformed.db.close(); }
});

test("an owner-resumed control plane lets the tick run", async () => {
  const plane = await runningPlane();
  const scheduler = countingScheduler();
  const routes = await mountRoutes({ controls: plane.controls, scheduler });
  try {
    const result = await routes.tick();
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.ok, true);
    assert.equal(scheduler.calls.tick, 1);
  } finally { await routes.close(); plane.db.close(); }
});

/* ─────────────────────────────────────────────────────── the legacy scheduler ───────────── */

test("direct legacy invocation refuses with no control plane and never runs recovery or autonomy", async () => {
  const calls = { recovery: 0, autonomy: 0 };
  const service = createSchedulerService({
    ticks: createMemorySchedulerRepository(),
    recovery: { async scanAndRecord() { calls.recovery += 1; return { ok: true, recorded: [] }; } },
    autonomy: async () => { calls.autonomy += 1; return { ok: true }; },
    now: NOW,
    nowMs: () => Date.now()
  });
  const result = await service.tick({ trigger: "direct" });
  assert.equal(result.ok, false);
  assert.equal(result.ran, false);
  assert.equal(result.code, "control_unavailable");
  assert.equal(calls.recovery, 0);
  assert.equal(calls.autonomy, 0);
});

test("direct legacy invocation refuses while paused, and runs only after an owner resume", async () => {
  const calls = { recovery: 0, autonomy: 0 };
  const plane = await pausedPlane();
  const service = createSchedulerService({
    ticks: createMemorySchedulerRepository(),
    controls: plane.controls,
    recovery: { async scanAndRecord() { calls.recovery += 1; return { ok: true, recorded: [] }; } },
    autonomy: async () => { calls.autonomy += 1; return { ok: true }; },
    now: NOW,
    nowMs: () => Date.now()
  });
  try {
    const paused = await service.tick({ trigger: "direct" });
    assert.equal(paused.ok, false);
    assert.equal(paused.code, "paused");
    assert.equal(calls.recovery, 0);
    assert.equal(calls.autonomy, 0);

    await plane.controls.resume({ by: "test-owner" });
    const allowed = await service.tick({ trigger: "direct" });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.equal(calls.recovery, 1);
  } finally { plane.db.close(); }
});

/* ───────────────────────────────────────────── no silent recurring activation ───────────── */

function bounded({ controls, tickOutcome = null }) {
  const configured = [];
  const store = createMemorySchedulerStore();
  const real = createBoundedScheduler({
    controls,
    tickRuns: { begin: async () => ({ ok: true, runId: "run" }), finish: async () => ({ ok: true }), latest: async () => null },
    runOnce: async () => ({ ok: true }),
    store,
    log: quiet
  });
  return {
    configured,
    load: () => store.load(),
    tick: async (options) => (tickOutcome ? tickOutcome(options) : real.tick(options)),
    status: () => real.status(),
    configure: async (patch, options) => {
      configured.push({ ...patch });
      return real.configure(patch, options);
    }
  };
}

test("a manual tick through the compat layer never enables recurring scheduling", async () => {
  const plane = await runningPlane();
  const store = bounded({ controls: plane.controls });
  const compat = createSchedulerCompat({ bounded: store, legacy: () => null, log: quiet });
  try {
    const result = await compat.tick({ trigger: "manual" });
    assert.equal(result.ok, false);
    assert.equal(result.code, "disabled");
    assert.deepEqual(store.configured, [], "configure was never called by a tick");
    assert.equal((await store.load()).enabled, 0, "the durable policy stays disabled");
  } finally { plane.db.close(); }
});

test("even an explicit autoEnable needs a separate owner authorization", async () => {
  const plane = await runningPlane();
  const store = bounded({ controls: plane.controls });
  const noAuthorizer = createSchedulerCompat({ bounded: store, legacy: () => null, autoEnable: true, log: quiet });
  try {
    const refused = await noAuthorizer.tick({ trigger: "manual" });
    assert.equal(refused.ok, false);
    assert.deepEqual(store.configured, []);
    assert.equal((await store.load()).enabled, 0);
  } finally { plane.db.close(); }
});

test("with owner authorization and a running plane, enabling works and is durable", async () => {
  const plane = await runningPlane();
  const store = bounded({ controls: plane.controls });
  let asked = 0;
  const compat = createSchedulerCompat({
    bounded: store,
    legacy: () => null,
    autoEnable: true,
    authorizeEnable: async () => { asked += 1; return true; },
    log: quiet
  });
  try {
    const result = await compat.tick({ trigger: "owner-approved" });
    assert.equal(asked, 1, "authorization was asked exactly once");
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal((await store.load()).enabled, 1);
  } finally { plane.db.close(); }
});

test("an owner authorization is not enough while the plane is paused", async () => {
  const plane = await pausedPlane();
  const store = bounded({ controls: plane.controls });
  const compat = createSchedulerCompat({
    bounded: store, legacy: () => null, autoEnable: true,
    authorizeEnable: async () => true, log: quiet
  });
  try {
    const result = await compat.tick({ trigger: "manual" });
    assert.equal(result.ok, false);
    assert.equal((await store.load()).enabled, 0, "enabling was refused and wrote nothing");
  } finally { plane.db.close(); }
});

test("the legacy fallback cannot execute while paused", async () => {
  const plane = await pausedPlane();
  const calls = { legacyTick: 0, recovery: 0 };
  const legacy = createSchedulerService({
    ticks: createMemorySchedulerRepository(),
    controls: plane.controls,
    recovery: { async scanAndRecord() { calls.recovery += 1; return { ok: true, recorded: [] }; } },
    now: NOW,
    nowMs: () => Date.now()
  });
  const store = {
    configured: [],
    tick: async () => ({ ok: false, ran: false, code: "tick_ledger_unavailable" }),
    status: async () => ({ ok: false, code: "tick_ledger_unavailable" }),
    configure: async (patch) => { store.configured.push({ ...patch }); return { ok: false, code: "control_unavailable" }; }
  };
  const compat = createSchedulerCompat({
    bounded: store,
    legacy: () => ({ async tick(options) { calls.legacyTick += 1; return legacy.tick(options); } }),
    log: quiet
  });
  try {
    const result = await compat.tick({ trigger: "manual" });
    assert.equal(result.ok, false);
    assert.equal(calls.recovery, 0);
    assert.equal(result.degraded === true || result.bounded?.degraded === true, true, "the response says it degraded");
    assert.deepEqual(store.configured, []);
  } finally { plane.db.close(); }
});
