import test from "node:test";
import assert from "node:assert/strict";
import { createSchedulerCompat } from "../ax-scheduler-compat.mjs";

const quiet = { log() {}, warn() {}, error() {} };

test("a disabled scheduler stays disabled after a manual tick", async () => {
  let configured = 0;
  const bounded = {
    async tick() { return { ok: false, ran: false, code: "disabled" }; },
    async status() { return { ok: true, enabled: false, intervalMs: 300_000 }; },
    async configure() { configured += 1; return { ok: true }; }
  };
  const compat = createSchedulerCompat({ bounded, log: quiet });
  const outcome = await compat.tick({ trigger: "manual" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "disabled");
  assert.equal(configured, 0, "the tick must not leave scheduling enabled behind it");
  assert.equal(outcome.bounded.configuredOnDemand, false);
});

test("enablement is opt-in for callers that explicitly need it", async () => {
  let configured = 0;
  let attempts = 0;
  const bounded = {
    async tick() {
      attempts += 1;
      return attempts === 1
        ? { ok: false, ran: false, code: "disabled" }
        : { ok: true, ran: true, runId: "tick_after_enable", result: { status: "ok" } };
    },
    async status() { return { ok: true, enabled: configured > 0, intervalMs: 300_000 }; },
    async configure() { configured += 1; return { ok: true }; }
  };
  const compat = createSchedulerCompat({ bounded, autoEnable: true, log: quiet });
  const outcome = await compat.tick({ trigger: "explicit" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.ran, true);
  assert.equal(configured, 1);
  assert.equal(outcome.bounded.configuredOnDemand, true);
});
