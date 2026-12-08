import test from "node:test";
import assert from "node:assert/strict";
import { createSchedulerCompat, SCHEDULER_AUTHORIZATIONS } from "../ax-scheduler-compat.mjs";

const quiet = { log() {}, warn() {}, error() {} };

function fakeBounded({ result = null } = {}) {
  const calls = [];
  return {
    calls,
    async tick(options) {
      calls.push(options);
      if (result) return result(options);
      return options.oneShot
        ? { ok: true, ran: true, runId: "tick_" + options.executionClass, result: { status: "ok" }, executionClass: options.executionClass }
        : { ok: false, ran: false, code: "disabled" };
    },
    async status() { return { ok: true, enabled: false, intervalMs: 300_000 }; }
  };
}

test("the only authorization classes are manual and recurring", () => {
  assert.deepEqual([...SCHEDULER_AUTHORIZATIONS], ["manual", "recurring"]);
});

test("a manual authorization runs once without persisting scheduling enablement", async () => {
  const bounded = fakeBounded();
  const compat = createSchedulerCompat({ bounded, log: quiet });
  const outcome = await compat.tick({ trigger: "owner-073", authorization: "manual" });
  assert.equal(bounded.calls.length, 1);
  assert.equal(bounded.calls[0].oneShot, true);
  assert.equal(bounded.calls[0].executionClass, "manual");
  assert.equal(bounded.calls[0].trigger, "owner-073");
  assert.equal(outcome.ok, true);
  assert.equal(outcome.ran, true);
  assert.equal(outcome.bounded.oneShot, true);
  assert.equal(outcome.bounded.executionClass, "manual");
  // The adapter has no enable path at all: recurrence cannot be armed by a manual tick.
  assert.equal(typeof compat.enableScheduling, "undefined");
  assert.equal((await compat.status()).enabled, false);
});

test("a recurring authorization never receives the one-shot exception", async () => {
  const bounded = fakeBounded();
  const compat = createSchedulerCompat({ bounded, log: quiet });
  const outcome = await compat.tick({ trigger: "cron", authorization: "recurring" });
  assert.equal(bounded.calls[0].oneShot, false);
  assert.equal(bounded.calls[0].executionClass, "recurring");
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "disabled");
  assert.equal(outcome.ran, false);
  assert.equal(outcome.bounded.oneShot, false);
});

test("an absent, unknown or non-string authorization is refused before the scheduler is touched", async () => {
  const bounded = fakeBounded();
  const compat = createSchedulerCompat({ bounded, log: quiet });
  for (const authorization of [undefined, null, "", "owner", "MANUAL-ish", 1, true, {}, ["manual"]]) {
    const outcome = await compat.tick({ trigger: "manual", authorization });
    assert.equal(outcome.ok, false, String(authorization));
    assert.equal(outcome.ran, false, String(authorization));
    assert.equal(outcome.code, "scheduler_authorization_required", String(authorization));
    assert.equal(outcome.bounded.executionClass, null);
  }
  assert.equal(bounded.calls.length, 0, "no unauthorized request reaches the scheduler");
});

test("a trigger string cannot grant the manual class", async () => {
  const bounded = fakeBounded();
  const compat = createSchedulerCompat({ bounded, log: quiet });
  const outcome = await compat.tick({ trigger: "manual", authorization: "recurring" });
  assert.equal(bounded.calls[0].oneShot, false, "the trigger label is not an authorization source");
  assert.equal(outcome.code, "disabled");
});

test("a ledger that cannot record authorization refuses instead of falling back to the legacy scheduler", async () => {
  let legacyTicks = 0;
  const bounded = fakeBounded({
    result: () => ({ ok: false, ran: false, code: "tick_run_authorization_schema_missing" })
  });
  const legacy = () => ({ async tick() { legacyTicks += 1; return { ok: true }; } });
  const compat = createSchedulerCompat({ bounded, legacy, log: quiet });
  const outcome = await compat.tick({ trigger: "owner", authorization: "manual" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ran, false);
  assert.equal(outcome.code, "tick_run_authorization_schema_missing");
  assert.equal(outcome.bounded.unrecorded, true);
  assert.equal(legacyTicks, 0, "an unclassified tick is never executed");
});

test("status reads the legacy scheduler for fields only and never executes it", async () => {
  let legacyTicks = 0;
  let legacyStatusCalls = 0;
  const bounded = fakeBounded({ result: () => ({ ok: false, ran: false, code: "disabled" }) });
  const legacy = () => ({
    async tick() { legacyTicks += 1; return { ok: true }; },
    async status() { legacyStatusCalls += 1; return { legacyOnly: "preserved" }; }
  });
  const compat = createSchedulerCompat({ bounded, legacy, log: quiet });
  const status = await compat.status();
  assert.equal(legacyStatusCalls, 1);
  // Legacy fields the adapter does not own still pass through; execution never goes through it.
  assert.equal(status.legacyOnly, "preserved");
  assert.equal(legacyTicks, 0);
});
