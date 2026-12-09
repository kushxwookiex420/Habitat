import test from "node:test";
import assert from "node:assert/strict";
import { createSchedulerService } from "../ax-scheduler.mjs";
import { createMemorySchedulerRepository } from "../ax-scheduler-repository.mjs";
import { createSchedulerCompat } from "../ax-scheduler-compat.mjs";

test("legacy scheduler refuses before acquiring a lease when controls are missing", async () => {
  const ticks = createMemorySchedulerRepository();
  let recoveryCalls = 0;
  const scheduler = createSchedulerService({
    ticks,
    recovery: { async scanAndRecord() { recoveryCalls += 1; return { ok: true, recorded: [] }; } }
  });
  const result = await scheduler.tick();
  assert.equal(result.ok, false);
  assert.equal(result.code, "control_unavailable");
  assert.equal(result.ran, false);
  assert.equal(recoveryCalls, 0);
  assert.equal((await ticks.status()).tickCount, 0);
});

test("legacy scheduler refuses before lease acquisition when controls are paused", async () => {
  const ticks = createMemorySchedulerRepository();
  let recoveryCalls = 0;
  const scheduler = createSchedulerService({
    ticks,
    controls: { async snapshot() { return { ok: true, state: "paused" }; } },
    recovery: { async scanAndRecord() { recoveryCalls += 1; return { ok: true, recorded: [] }; } }
  });
  const result = await scheduler.tick();
  assert.equal(result.ok, false);
  assert.equal(result.code, "paused");
  assert.equal(recoveryCalls, 0);
  assert.equal((await ticks.status()).tickCount, 0);
});

test("scheduler compatibility manual tick does not auto-enable recurring scheduling", async () => {
  let configureCalls = 0;
  let legacyCalls = 0;
  const bounded = {
    async tick() { return { ok: false, code: "disabled", ran: false }; },
    async status() { return { ok: true, enabled: false, state: "disabled", intervalMs: 300000 }; },
    async configure() { configureCalls += 1; return { ok: true }; }
  };
  const compat = createSchedulerCompat({
    bounded,
    legacy: async () => ({ async tick() { legacyCalls += 1; return { ok: true }; } })
  });
  const result = await compat.tick({ trigger: "manual" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "disabled");
  assert.equal(configureCalls, 0);
  assert.equal(legacyCalls, 0);
  assert.equal((await compat.status()).enabled, false);
});
