import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createShutdownHandler } from "../ax-shutdown.mjs";
import { createTaskSweeper, resolveSweeperConfig } from "../ax-task-sweeper.mjs";

const quiet = { warn: () => {} };

test("shutdown stops the sweeper, workforce heartbeat loop and server once, for both signals", () => {
  let sweeperStops = 0;
  let workforceStops = 0;
  let serverCloses = 0;
  const shutdown = createShutdownHandler({
    stopSweeper: () => { sweeperStops += 1; },
    stopWorkforce: () => { workforceStops += 1; },
    closeServer: () => { serverCloses += 1; },
    log: quiet
  });
  const signals = new EventEmitter();
  signals.on("SIGTERM", shutdown.handler);
  signals.on("SIGINT", shutdown.handler);
  assert.deepEqual(shutdown.handler(), { ok: true, repeat: false });
  assert.deepEqual(shutdown.handler(), { ok: true, repeat: true }, "a repeated invocation is idempotent");
  signals.emit("SIGTERM");
  signals.emit("SIGINT");
  assert.equal(sweeperStops, 1);
  assert.equal(workforceStops, 1, "the heartbeat loop is stopped exactly once");
  assert.equal(serverCloses, 1, "the HTTP server is closed exactly once");
  assert.equal(shutdown.isDone(), true);
});

test("a failing sweeper stop still stops the workforce and closes the server", () => {
  let workforceStops = 0;
  let serverCloses = 0;
  const logged = [];
  const shutdown = createShutdownHandler({
    stopSweeper: () => { throw new Error("already stopped"); },
    stopWorkforce: () => { workforceStops += 1; },
    closeServer: () => { serverCloses += 1; },
    log: { warn: (...args) => logged.push(args) }
  });
  const result = shutdown.handler();
  assert.equal(result.ok, true);
  assert.equal(workforceStops, 1);
  assert.equal(serverCloses, 1);
  assert.equal(logged[0][0], "AX_SHUTDOWN_SWEEPER_FAILED");
});

test("a failing workforce stop is logged and still closes the server", () => {
  let serverCloses = 0;
  const logged = [];
  const shutdown = createShutdownHandler({
    stopWorkforce: () => { throw new Error("timer already stopped"); },
    closeServer: () => { serverCloses += 1; },
    log: { warn: (...args) => logged.push(args) }
  });
  const result = shutdown.handler();
  assert.equal(result.ok, true);
  assert.equal(serverCloses, 1);
  assert.equal(logged[0][0], "AX_SHUTDOWN_WORKFORCE_FAILED");
  assert.deepEqual(shutdown.handler(), { ok: true, repeat: true });
  assert.equal(serverCloses, 1, "a repeated signal cannot close twice");
});

test("an invalid configured interval keeps the sweeper disabled and unscheduled", async () => {
  const invalid = resolveSweeperConfig({ HABITAT_TASK_SWEEPER_ENABLED: "true", HABITAT_TASK_SWEEPER_INTERVAL_MS: "100" });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.enabled, false);
  assert.equal(invalid.code, "sweep_interval_too_small");
  const garbage = resolveSweeperConfig({ HABITAT_TASK_SWEEPER_ENABLED: "true", HABITAT_TASK_SWEEPER_INTERVAL_MS: "soon" });
  assert.equal(garbage.code, "sweep_interval_invalid");
  assert.equal(garbage.intervalMs, undefined, "no interval is substituted");

  let calls = 0;
  const sweeper = createTaskSweeper({ enabled: invalid.enabled, query: async () => { calls += 1; return []; }, log: quiet });
  sweeper.start();
  assert.equal(sweeper.running(), false, "no timer is created");
  const result = await sweeper.sweepOnce();
  assert.equal(result.skipped, "disabled");
  assert.equal(calls, 0, "no sweep is performed");
});

test("a valid configured interval schedules the sweeper", () => {
  const valid = resolveSweeperConfig({ HABITAT_TASK_SWEEPER_ENABLED: "true", HABITAT_TASK_SWEEPER_INTERVAL_MS: "60000" });
  assert.equal(valid.ok, true);
  assert.equal(valid.enabled, true);
  assert.equal(valid.intervalMs, 60000);
  const sweeper = createTaskSweeper({ enabled: valid.enabled, intervalMs: valid.intervalMs, query: async () => [], log: quiet });
  sweeper.start();
  assert.equal(sweeper.running(), true);
  sweeper.stop();
});
