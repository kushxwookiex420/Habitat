import test from "node:test";
import assert from "node:assert/strict";
import { recoveryFromTickRun } from "../device-command-bridge.mjs";

/**
 * The owner cockpit reads `recovery.state` and `recovery.lastSuccessfulRunAt`. Before this the bridge
 * published `{ok, latestRun}`, so the phone showed "unknown" and "never" while recovery was healthy.
 */

test("a successful tick is reported as observed with its finish time", () => {
  const view = recoveryFromTickRun({ outcome: "ok", startedAt: "2026-12-09T01:07:56.766Z", finishedAt: "2026-12-09T01:08:09.528Z" });
  assert.equal(view.state, "observed");
  assert.equal(view.lastSuccessfulRunAt, "2026-12-09T01:08:09.528Z");
  assert.equal(view.lastRunAt, "2026-12-09T01:07:56.766Z");
  assert.equal(view.outcome, "ok");
});

test("a failed or interrupted tick is degraded and claims no success", () => {
  for (const outcome of ["failed", "interrupted", "incomplete"]) {
    const view = recoveryFromTickRun({ outcome, startedAt: "2026-12-09T00:00:00.000Z", finishedAt: "2026-12-09T00:01:00.000Z" });
    assert.equal(view.state, "degraded", outcome);
    assert.equal(view.lastSuccessfulRunAt, null, outcome);
  }
});

test("a running tick is running, and no tick at all is unavailable", () => {
  assert.equal(recoveryFromTickRun({ outcome: "running", startedAt: "2026-12-09T00:00:00.000Z" }).state, "running");
  const none = recoveryFromTickRun(null);
  assert.equal(none.state, "unavailable");
  assert.equal(none.lastSuccessfulRunAt, null);
  assert.equal(none.latestRun, null);
});

test("a malformed row does not claim success", () => {
  assert.equal(recoveryFromTickRun("junk").state, "unavailable");
  assert.equal(recoveryFromTickRun({}).state, "degraded");
  assert.equal(recoveryFromTickRun({}).lastSuccessfulRunAt, null);
});
