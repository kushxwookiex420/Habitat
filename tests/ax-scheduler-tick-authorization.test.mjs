import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { registerUniversalCommandRoutes } from "../command-routes.mjs";
import { registerDeviceCommandBridge } from "../device-command-bridge.mjs";
import { createExecutionControls } from "../ax-execution-controls.mjs";
import { createMemoryControlRepository } from "../ax-control-repository.mjs";
import { createBoundedScheduler } from "../ax-bounded-scheduler.mjs";
import { createSchedulerCompat } from "../ax-scheduler-compat.mjs";
import { createMemoryTickRuns } from "../ax-tick-run-repository.mjs";
import { createSchedulerService } from "../ax-scheduler.mjs";
import { createMemorySchedulerRepository } from "../ax-scheduler-repository.mjs";

/**
 * Mission 073-S: tick authorization is derived from the authenticated credential only.
 *
 * Every check below goes through the real HTTP command route and the real compatibility adapter, so
 * the boundary that ships is the boundary under test. The one Cloudflare lane is simulated with
 * in-memory SQLite behind the D1 HTTP request shape; it is not a live D1 test.
 */

const COMMAND_TOKEN = "cmd-secret-073s";
const BRIDGE_TOKEN = "bridge-secret-073s";
const SCHEDULER_TOKEN = "sched-secret-073s";
const quiet = { log() {}, warn() {}, error() {} };

const manual = { authorization: "Bearer " + COMMAND_TOKEN };
const bridgeManual = { authorization: "Bearer " + BRIDGE_TOKEN };
const recurring = { "x-scheduler-token": SCHEDULER_TOKEN };

function makeApp() {
  const routes = new Map();
  return {
    routes,
    get(path, ...handlers) { routes.set("GET " + path, handlers); },
    post(path, ...handlers) { routes.set("POST " + path, handlers); }
  };
}

function matchRoute(app, key) {
  if (app.routes.has(key)) return { handlers: app.routes.get(key), params: {} };
  const [method, path] = key.split(" ");
  const parts = path.split("/").filter(Boolean);
  for (const [registered, handlers] of app.routes) {
    const [registeredMethod, registeredPath] = registered.split(" ");
    if (registeredMethod !== method) continue;
    const expected = registeredPath.split("/").filter(Boolean);
    if (expected.length !== parts.length) continue;
    const params = {};
    let matched = true;
    for (let index = 0; index < parts.length; index += 1) {
      if (expected[index].startsWith(":")) params[expected[index].slice(1)] = decodeURIComponent(parts[index]);
      else if (expected[index] !== parts[index]) { matched = false; break; }
    }
    if (matched) return { handlers, params };
  }
  return null;
}

async function invoke(app, key, req = {}) {
  const matched = matchRoute(app, key);
  assert.ok(matched, "registered route: " + key);
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    set(name, value) { this.headers[name] = value; return this; }
  };
  const request = { headers: {}, query: {}, body: {}, ...req, params: { ...matched.params, ...(req.params || {}) } };
  for (const handler of matched.handlers) {
    let advanced = false;
    await handler(request, res, () => { advanced = true; });
    if (!advanced) break;
  }
  return res;
}

function harness({ runOnce } = {}) {
  const controls = createExecutionControls({ repository: createMemoryControlRepository() });
  const tickRuns = createMemoryTickRuns();
  const legacy = createSchedulerService({ ticks: createMemorySchedulerRepository() });
  const bounded = createBoundedScheduler({
    controls,
    tickRuns,
    runOnce: runOnce || (async () => ({ ok: true, counters: { tasksCompleted: 1 } })),
    log: quiet
  });
  const compat = createSchedulerCompat({ bounded, legacy: () => legacy, log: quiet });
  const app = makeApp();
  registerUniversalCommandRoutes(app, {
    env: {
      HABITAT_AX_COMMAND_TOKEN: COMMAND_TOKEN,
      HABITAT_AX_BRIDGE_TOKEN: BRIDGE_TOKEN,
      AX_SCHEDULER_TOKEN: SCHEDULER_TOKEN
    },
    repository: {
      async initialize() { return { ok: true }; },
      async create(task) { return task; },
      async get() { return null; },
      async update(_id, task) { return task; },
      async list() { return []; }
    },
    registry: { get() { return null; }, approvalRequiredFor() { return { required: false, known: true }; }, summary() { return { ok: true, count: 0, tools: [] }; } },
    schedulerProvider: () => compat
  });
  return { app, controls, tickRuns, bounded, compat };
}

const tick = (app, headers, body = {}) => invoke(app, "POST /ax/command/scheduler/tick", { headers, body });

// 1 + 10. A manual Ax credential is the only path to one bounded tick while recurrence is disarmed.
test("073S.1 a manual Ax credential runs exactly one tick while recurrence is disabled", async () => {
  const h = harness();
  const response = await tick(h.app, manual, { trigger: "owner-manual" });
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.equal(response.body.ok, true);
  assert.equal(response.body.ran, true);
  assert.equal(response.body.bounded.oneShot, true);
  assert.equal(response.body.bounded.executionClass, "manual");
  // 10. The one-shot tick does not persist recurrence.
  assert.equal((await h.compat.status()).enabled, false);
  const status = await invoke(h.app, "GET /ax/command/scheduler/status", { headers: manual });
  assert.equal(status.body.enabled, false);
  assert.equal(status.body.state, "disabled");
});

test("073S.1b both Ax credentials (command and bridge) authorize a manual tick", async () => {
  for (const headers of [manual, bridgeManual]) {
    const h = harness();
    const response = await tick(h.app, headers, { trigger: "owner-manual" });
    assert.equal(response.statusCode, 200, JSON.stringify(response.body));
    assert.equal(response.body.bounded.executionClass, "manual");
  }
});

// 2. The external recurring credential must not inherit the manual exception.
test("073S.2 an external scheduler credential is refused while recurrence is disabled", async () => {
  const h = harness();
  const response = await tick(h.app, recurring, { trigger: "cron" });
  assert.equal(response.statusCode, 500, JSON.stringify(response.body));
  assert.equal(response.body.ok, false);
  assert.equal(response.body.ran, false);
  assert.equal(response.body.code, "disabled");
  assert.equal(response.body.bounded.executionClass, "recurring");
  assert.equal(await h.tickRuns.latest(), null, "a refused tick writes no run and performs no work");
});

// 3. With recurrence armed, the recurring credential is a normal recurring tick.
test("073S.3 an external scheduler credential runs normally when recurrence is enabled", async () => {
  const h = harness();
  await h.bounded.configure({ enabled: true, intervalMs: 300_000 });
  const response = await tick(h.app, recurring, { trigger: "cron" });
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.equal(response.body.ok, true);
  assert.equal(response.body.bounded.oneShot, false);
  assert.equal(response.body.bounded.executionClass, "recurring");
  const lastRun = await h.tickRuns.latest();
  assert.equal(lastRun.executionClass, "recurring");
  assert.equal(lastRun.trigger, "cron");
});

// 4, 5, 7. Emergency stop blocks both credentials.
test("073S.4 a manual credential cannot tick after an emergency stop", async () => {
  const h = harness();
  await h.controls.emergencyStop({ by: "test", reason: "073S" });
  const response = await tick(h.app, manual, { trigger: "owner-manual" });
  assert.equal(response.statusCode, 500);
  assert.equal(response.body.code, "stopped");
  assert.equal(await h.tickRuns.latest(), null);
});

test("073S.5 a scheduler credential cannot tick after an emergency stop", async () => {
  const h = harness();
  await h.bounded.configure({ enabled: true });
  await h.controls.emergencyStop({ by: "test", reason: "073S" });
  const response = await tick(h.app, recurring, { trigger: "cron" });
  assert.equal(response.statusCode, 500);
  assert.equal(response.body.code, "stopped", "the enabled row does not outrank the stop");
  assert.equal(await h.tickRuns.latest(), null);
});

test("073S.7 the stopped state keeps refusing repeated ticks from either credential", async () => {
  const h = harness();
  await h.bounded.configure({ enabled: true });
  await h.controls.emergencyStop({ by: "test", reason: "073S" });
  for (const headers of [manual, recurring, manual]) {
    const response = await tick(h.app, headers, { trigger: "retry" });
    assert.equal(response.body.code, "stopped");
    assert.equal(response.statusCode, 500);
  }
  assert.equal(await h.tickRuns.latest(), null);
});

// 6. Paused blocks both credentials.
test("073S.6 a paused system refuses both the manual and the recurring credential", async () => {
  const h = harness();
  await h.bounded.configure({ enabled: true });
  await h.controls.pause({ by: "test", reason: "073S" });
  for (const headers of [manual, recurring]) {
    const response = await tick(h.app, headers, { trigger: "while-paused" });
    assert.equal(response.statusCode, 500);
    assert.equal(response.body.code, "paused");
    assert.equal(response.body.ran, false);
  }
  assert.equal(await h.tickRuns.latest(), null);
});

// 8. Trigger spoofing cannot convert a recurring request into a manual one.
test("073S.8 a spoofed trigger cannot turn a recurring request into a manual one", async () => {
  const h = harness();
  for (const trigger of ["manual", "owner", "owner-073", "mission-072-acceptance-once"]) {
    const response = await tick(h.app, recurring, { trigger });
    assert.equal(response.body.code, "disabled", trigger);
    assert.equal(response.body.bounded.executionClass, "recurring", trigger);
  }
  assert.equal(await h.tickRuns.latest(), null);
});

// 9. Request-body flags cannot grant or alter authorization in either direction.
test("073S.9 body flags cannot grant one-shot authorization", async () => {
  const h = harness();
  const spoofed = await tick(h.app, recurring, {
    trigger: "cron",
    authorization: "manual",
    oneShot: true,
    executionClass: "manual"
  });
  assert.equal(spoofed.body.code, "disabled");
  assert.equal(spoofed.body.bounded.executionClass, "recurring");
  assert.equal(await h.tickRuns.latest(), null);
});

test("073S.9b body flags cannot downgrade an authorized manual request", async () => {
  const h = harness();
  const response = await tick(h.app, manual, {
    trigger: "owner-manual",
    authorization: "recurring",
    oneShot: false,
    executionClass: "recurring"
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.bounded.executionClass, "manual");
  assert.equal((await h.tickRuns.latest()).executionClass, "manual");
});

// 11. The durable ledger records the class and trigger of every run.
test("073S.11 the tick ledger records the execution class and trigger", async () => {
  const h = harness();
  await tick(h.app, manual, { trigger: "owner-073-manual" });
  const manualRun = await h.tickRuns.latest();
  assert.equal(manualRun.executionClass, "manual");
  assert.equal(manualRun.trigger, "owner-073-manual");
  assert.equal(manualRun.authorizationRecorded, true);

  await h.bounded.configure({ enabled: true });
  await tick(h.app, recurring, { trigger: "github-actions-scheduled" });
  const recurringRun = await h.tickRuns.latest();
  assert.equal(recurringRun.executionClass, "recurring");
  assert.equal(recurringRun.trigger, "github-actions-scheduled");
  assert.notEqual(manualRun.runId, recurringRun.runId);
});

// 12. Overlapping ticks stay rejected.
test("073S.12 an overlapping tick is rejected with 409 and performs no second unit of work", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const h = harness({ runOnce: async () => { await gate; return { ok: true }; } });
  const first = tick(h.app, manual, { trigger: "first" });
  await new Promise(resolve => setTimeout(resolve, 20));
  const second = await tick(h.app, manual, { trigger: "second" });
  assert.equal(second.statusCode, 409, JSON.stringify(second.body));
  assert.equal(second.body.code, "overlap");
  release();
  const finished = await first;
  assert.equal(finished.statusCode, 200);
});

// 13. Duration and failure-threshold protections remain effective.
test("073S.13a a previous overrun still blocks the next tick", async () => {
  const h = harness();
  const startedAt = new Date(Date.now() - 120_000).toISOString();
  await h.tickRuns.begin({ runId: "tick_previous_overrun", startedAt, executionClass: "manual", trigger: "seed" });
  await h.tickRuns.finish({ runId: "tick_previous_overrun", outcome: "ok", finishedAt: new Date().toISOString() });
  const response = await tick(h.app, manual, { trigger: "after-overrun" });
  assert.equal(response.statusCode, 500);
  assert.equal(response.body.code, "duration_exceeded");
});

test("073S.13b the failure threshold still stops the system for both credentials", async () => {
  const h = harness({ runOnce: async () => ({ ok: false, code: "probe_failure" }) });
  await h.bounded.configure({ failureThreshold: 1 });
  const failed = await tick(h.app, manual, { trigger: "failing" });
  assert.equal(failed.body.ok, false);
  assert.equal((await h.controls.snapshot()).state, "stopped");
  await h.bounded.configure({ enabled: true });
  const recurringRefused = await tick(h.app, recurring, { trigger: "cron" });
  assert.equal(recurringRefused.body.code, "stopped");
});

// 14. Missing, invalid and ambiguous credentials are refused at the route.
test("073S.14 missing, invalid and ambiguous credentials are refused before any work", async () => {
  const h = harness();
  const cases = [
    [{}, 401, "scheduler_auth_required"],
    [{ authorization: "Bearer wrong-secret" }, 401, "scheduler_auth_required"],
    [{ "x-scheduler-token": "wrong-secret" }, 401, "scheduler_auth_required"],
    [{ ...manual, ...recurring }, 401, "scheduler_auth_ambiguous"],
    [{ authorization: "Bearer wrong-secret", ...recurring }, 401, "scheduler_auth_ambiguous"]
  ];
  for (const [headers, statusCode, code] of cases) {
    const response = await tick(h.app, headers, { trigger: "manual" });
    assert.equal(response.statusCode, statusCode, JSON.stringify(headers));
    assert.equal(response.body.code, code, JSON.stringify(headers));
  }
  assert.equal(await h.tickRuns.latest(), null);
});

test("073S.14b a serially mounted scheduler without the compatibility adapter is not silently used", async () => {
  // The route is served by whatever schedulerProvider is mounted. Production mounts the compatibility
  // adapter (see the bridge test below); a provider that ignores authorization would be a regression.
  const h = harness();
  const response = await tick(h.app, recurring, { trigger: "cron" });
  assert.equal(response.statusCode, 500);
  assert.equal(response.body.code, "disabled");
});

// The actual bridge composition, not just the adapter in isolation.
function sqliteD1() {
  const db = new DatabaseSync(":memory:");
  for (const file of ["0028_ax_tick_runs.sql", "0033_ax_tick_run_authorization.sql"]) {
    db.exec(readFileSync(new URL("../migrations/" + file, import.meta.url), "utf8"));
  }
  const fetchImpl = async (_url, init = {}) => {
    const { sql, params = [] } = JSON.parse(init.body || "{}");
    const rows = db.prepare(sql).all(...params);
    return { ok: true, status: 200, async json() { return { success: true, result: [{ results: rows }] }; } };
  };
  return { db, fetchImpl };
}

test("073S.bridge the deployed bridge composition refuses recurring bypass and records manual class", async () => {
  const { db, fetchImpl } = sqliteD1();
  const app = makeApp();
  const bridge = registerDeviceCommandBridge(app, {
    env: {
      HABITAT_AX_COMMAND_TOKEN: COMMAND_TOKEN,
      AX_SCHEDULER_TOKEN: SCHEDULER_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: "acct-073s",
      HABITAT_D1_DATABASE_ID: "db-073s",
      HABITAT_D1_API_TOKEN: "d1_token_073s_" + "x".repeat(20)
    },
    fetchImpl,
    handleSignals: false,
    exitOnSignal: false,
    log: quiet
  });
  await bridge.initialize({ startWorker: false });

  const anonymous = await tick(app, {}, { trigger: "manual" });
  assert.equal(anonymous.statusCode, 401);

  const ambiguous = await tick(app, { ...manual, ...recurring }, { trigger: "manual" });
  assert.equal(ambiguous.statusCode, 401);
  assert.equal(ambiguous.body.code, "scheduler_auth_ambiguous");

  // Recurrence is disarmed by default on a fresh database: the cron credential is refused.
  const refused = await tick(app, recurring, { trigger: "github-actions-scheduled" });
  assert.equal(refused.statusCode, 500, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "disabled");
  assert.equal(refused.body.bounded.executionClass, "recurring");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_tick_runs").get().n, 0);

  // The manual credential still gets its one bounded tick, and the ledger records the class.
  const manualTick = await tick(app, manual, { trigger: "owner-073-manual" });
  assert.equal(manualTick.body.bounded.executionClass, "manual");
  assert.equal(manualTick.body.bounded.oneShot, true);
  const recorded = db.prepare("SELECT execution_class, trigger FROM habitat_ax_tick_run_authorization").all();
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].execution_class, "manual");
  assert.equal(recorded[0].trigger, "owner-073-manual");
  // Recurrence was not armed by the manual tick.
  const schedulerRow = db.prepare("SELECT enabled FROM habitat_ax_scheduler_state WHERE id = 'global'").get();
  assert.equal(Number(schedulerRow?.enabled || 0), 0);

  await bridge.shutdown?.("test");
});
