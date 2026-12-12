import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerDeviceCommandBridge } from "../device-command-bridge.mjs";
import { createMemorySchedulerRepository } from "../ax-scheduler-repository.mjs";
import { buildSystemStatus } from "../system-status.mjs";

// A minimal Express-shaped object: route registration only, nothing is served.
const app = { get() {}, post() {}, put() {}, delete() {}, use() {}, all() {} };
const quiet = { info() {}, warn() {}, error() {} };

function buildBridge({ schedulerRepository = null, tickRunRepository = null, env = {} } = {}) {
  return registerDeviceCommandBridge(app, {
    env,
    schedulerRepository,
    tickRunRepository,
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
  assert.equal(observed.runtimeMounted, true, "the bridge reports the process mount fact");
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
  assert.equal(status.components.scheduler.enabledByPolicy, status.components.scheduler.enabled);
  assert.equal(status.components.scheduler.runtimeMounted, true);
  assert.equal(status.components.scheduler.activelyTicking, false);
  assert.equal(status.components.scheduler.lastTickHealthy, false);
  assert.equal(status.components.scheduler.operational, false);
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

test("a one-shot tick row reports the recovery capabilities it actually mounted", async () => {
  const run = {
    runId: "tick_mounted",
    lane: "nexus_tick",
    owner: "nexus-tick",
    outcome: "ok",
    startedAt: new Date(NOW - 5_000).toISOString(),
    finishedAt: new Date(NOW).toISOString(),
    checkpointStore: "d1",
    capabilities: {
      handoffReconciliation: { state: "mounted", lastResult: "ok", at: new Date(NOW - 4_000).toISOString() },
      admissionSweep: { state: "mounted", lastResult: "ok", at: new Date(NOW - 3_000).toISOString() },
      checkpointPersistence: { state: "mounted", store: "d1", writes: "ok", at: new Date(NOW - 1_000).toISOString() }
    }
  };
  const tickRunRepository = {
    async verify() { return { ok: true }; },
    async latest() { return run; }
  };
  const bridge = buildBridge({ tickRunRepository });
  const observed = await bridge.recoveryStatus();
  assert.equal(observed.ok, true);
  assert.equal(observed.handoffReconciliation.mounted, true);
  assert.equal(observed.admissionSweep.mounted, true);
  assert.equal(observed.checkpointPersistence.mounted, true);

  const status = buildSystemStatus({ env: {}, now: NOW, recovery: observed });
  assert.equal(status.components.recovery.state, "observed");
  assert.equal(status.components.recovery.mountedCount, 3, "the durable row is the mount evidence");
});

test("the GitHub scheduler triggers remain manually disabled", async () => {
  const recurring = await readFile(new URL("../.github/workflows/staging-scheduler-recurring.yml", import.meta.url), "utf8");
  const nexus = await readFile(new URL("../.github/workflows/nexus-free-d1-scheduler.yml", import.meta.url), "utf8");
  const health = await readFile(new URL("../.github/workflows/staging-scheduler-health.yml", import.meta.url), "utf8");

  assert.match(recurring, /schedule:\s*\n\s*- cron:/);
  assert.match(recurring, /HABITAT_STAGING_SCHEDULER_ENABLED/);
  assert.match(recurring, /EVENT_NAME.*schedule/);
  assert.match(recurring, /SCHEDULER_ENABLED.*!=.*true/);
  assert.match(recurring, /exit 0/);
  assert.match(nexus, /NEXUS_SCHEDULER_ENABLED/);
  assert.match(nexus, /SCHEDULER_ENABLED.*!=.*true/);
  assert.match(health, /if: vars\.HABITAT_STAGING_SCHEDULER_ENABLED == 'true'/);
});
