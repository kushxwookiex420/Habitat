import test from "node:test";
import assert from "node:assert/strict";
import { registerDeviceCommandBridge } from "../device-command-bridge.mjs";
import { createMemorySchedulerRepository } from "../ax-scheduler-repository.mjs";
import { buildSystemStatus } from "../system-status.mjs";

// A minimal Express-shaped object: route registration only, nothing is served.
const app = { get() {}, post() {}, put() {}, delete() {}, use() {}, all() {} };
const quiet = { info() {}, warn() {}, error() {} };

function buildBridge({ schedulerRepository = null, env = {} } = {}) {
  return registerDeviceCommandBridge(app, {
    env,
    schedulerRepository,
    fetchImpl: async () => { throw new Error("no network in this test"); },
    log: quiet
  });
}

function repositoryWith(state) {
  return createMemorySchedulerRepository({ state });
}

// The scheduler service computes freshness against the real clock, so this test anchors on it too.
const NOW = Date.now();

test("the bridge exposes the scheduler's own durable verdict", async () => {
  const repository = repositoryWith({
    lease: null,
    lastStartAt: new Date(NOW - 40_000).toISOString(),
    lastSuccessAt: new Date(NOW - 20_000).toISOString(),
    lastStatus: "ok",
    lastTickId: "tick_1",
    tickCount: 3,
    failures: 0
  });
  const bridge = buildBridge({ schedulerRepository: repository });

  const observed = await bridge.schedulerStatus();
  assert.equal(observed.ok, true);
  assert.equal(observed.scheduler.status, "healthy");
  assert.equal(observed.scheduler.lastSuccessAt, new Date(NOW - 20_000).toISOString());
  assert.equal(observed.scheduler.tickCount, 3);

  const status = buildSystemStatus({ env: {}, now: NOW, scheduler: observed });
  assert.equal(status.components.scheduler.state, "healthy");
  assert.equal(status.components.scheduler.lastRunAt, new Date(NOW - 20_000).toISOString());
  assert.equal(status.components.scheduler.executorEnabled, false);
});

test("a historical success in the durable record is stale once the window has passed", async () => {
  // The record says "healthy" because it was healthy when written. Three hours later that success is
  // not current health, and the status path must not present it as such.
  const repository = repositoryWith({
    lease: null,
    lastStartAt: new Date(NOW - 3 * 60 * 60_000).toISOString(),
    lastSuccessAt: new Date(NOW - 3 * 60 * 60_000).toISOString(),
    lastStatus: "ok",
    tickCount: 9,
    failures: 0
  });
  const bridge = buildBridge({ schedulerRepository: repository });
  const observed = await bridge.schedulerStatus();
  assert.notEqual(observed.scheduler.healthy, true, "a three-hour-old success is not healthy at the source");

  const status = buildSystemStatus({ env: {}, now: Date.now(), scheduler: observed });
  assert.equal(status.components.scheduler.state, "stale");
  assert.equal(status.components.scheduler.fresh, false);
  assert.ok(status.components.scheduler.ageMs >= 3 * 60 * 60_000, "the reported age is the real one");
});

test("a scheduler store that cannot be read is unavailable, never healthy", async () => {
  const broken = {
    durable: false,
    table: "habitat_ax_scheduler",
    async initialize() { return { ok: true }; },
    async status() { throw new Error("d1 unreachable"); }
  };
  const bridge = buildBridge({ schedulerRepository: broken });
  const observed = await bridge.schedulerStatus();
  assert.equal(observed.ok, false);
  assert.equal(observed.code, "scheduler_status_unavailable");

  const status = buildSystemStatus({ env: {}, now: NOW, scheduler: observed });
  assert.equal(status.components.scheduler.state, "unavailable");
  assert.equal(status.components.scheduler.lastRunAt, null);
});

test("no scheduler store at all is not_configured, and no run is claimed", async () => {
  const bridge = buildBridge({});
  const observed = await bridge.schedulerStatus();
  assert.equal(observed.ok, false);
  assert.equal(observed.code, "scheduler_not_configured");

  const status = buildSystemStatus({ env: {}, now: NOW, scheduler: observed });
  assert.equal(status.components.scheduler.state, "not_configured");
  assert.equal(status.components.scheduler.lastRunAt, null);
  assert.equal(status.components.recovery.state, "not_mounted", "recovery is untouched by scheduler wiring");
});

test("a scheduler that has never ticked reports never_run, not health", async () => {
  const bridge = buildBridge({ schedulerRepository: repositoryWith(null) });
  const observed = await bridge.schedulerStatus();
  const status = buildSystemStatus({ env: {}, now: NOW, scheduler: observed });
  assert.equal(status.components.scheduler.state, "never_run");
  assert.equal(status.components.scheduler.fresh, null);
});
