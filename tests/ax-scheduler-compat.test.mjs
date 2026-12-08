import test from "node:test";
import assert from "node:assert/strict";
import { createSchedulerCompat } from "../ax-scheduler-compat.mjs";

const quiet = { log() {}, warn() {}, error() {} };

test("a manual tick runs once without persisting scheduling enablement", async () => {
  let configured = 0;
  let oneShotSeen = false;
  const bounded = {
    async tick({ oneShot = false } = {}) {
      oneShotSeen = oneShot;
      return oneShot
        ? { ok: true, ran: true, runId: "tick_manual", result: { status: "ok" }, supervision: { ok: true, cycleId: "cycle_manual", autonomyLevel: 0 } }
        : { ok: false, ran: false, code: "disabled" };
    },
    async status() { return { ok: true, enabled: false, intervalMs: 300_000 }; },
    async configure() { configured += 1; return { ok: true }; }
  };
  const compat = createSchedulerCompat({ bounded, log: quiet });
  const outcome = await compat.tick({ trigger: "manual" });
  assert.equal(oneShotSeen, true);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.ran, true);
  assert.equal(outcome.bounded.oneShot, true);
  assert.equal(outcome.bounded.configuredOnDemand, false);
  assert.deepEqual(outcome.bounded.supervision, { ok: true, cycleId: "cycle_manual", autonomyLevel: 0 });
  assert.equal(configured, 0, "the manual tick must not persist scheduling enablement");
  assert.equal((await compat.status()).enabled, false);
});

test("the legacy explicit-enable fallback remains available", async () => {
  let configured = 0;
  let attempts = 0;
  const bounded = {
    async tick() {
      attempts += 1;
      if (configured === 0) return { ok: false, ran: false, code: "disabled" };
      return { ok: true, ran: true, runId: "tick_after_enable", result: { status: "ok" } };
    },
    async status() { return { ok: true, enabled: configured > 0, intervalMs: 300_000 }; },
    async configure() { configured += 1; return { ok: true }; }
  };
  const compat = createSchedulerCompat({ bounded, autoEnable: true, log: quiet });
  const outcome = await compat.tick({ trigger: "explicit" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.ran, true);
  assert.equal(attempts, 2);
  assert.equal(configured, 1);
  assert.equal(outcome.bounded.configuredOnDemand, true);
});
