import test from "node:test";
import assert from "node:assert/strict";
import { buildReadiness, READINESS_STATUS } from "../ax-readiness.mjs";

const NOW = "2026-12-06T20:00:00.000Z";
const now = () => NOW;

function healthy(overrides = {}) {
  return {
    controls: { ok: true, state: "running", limits: {} },
    presence: {
      executor: { state: "mounted", configured: true },
      heartbeat: { verified: true, lastHeartbeatAgeSeconds: 12, liveWorkers: 1 }
    },
    queue: { ok: true, eligible: 0, stale: false },
    scheduler: { ok: true, enabled: false, stale: false },
    taskStore: { ok: true },
    checkpoints: { ok: true },
    notifications: { ok: true },
    database: { ok: true, identityOk: true },
    now,
    ...overrides
  };
}

function statusOf(payload, id) {
  return payload.checks.find(item => item.id === id).status;
}

test("a fully reported healthy system is ready", () => {
  const payload = buildReadiness(healthy());
  assert.equal(payload.ok, true);
  assert.equal(payload.ready, true);
  assert.equal(payload.generatedAt, NOW);
  assert.equal(payload.checks.length, 8);
  assert.equal(payload.blockers.length, 0);
  assert.ok(payload.checks.every(item => item.status === READINESS_STATUS.OK));
});

test("a missing fact is unknown and never ready", () => {
  const payload = buildReadiness({ now });
  assert.equal(payload.ready, false);
  assert.equal(payload.checks.length, 8);
  assert.ok(payload.checks.every(item => item.status === READINESS_STATUS.UNKNOWN));
  assert.equal(payload.blockers.length, 8);
});

test("an emergency stop is a blocker, not a degraded state", () => {
  const payload = buildReadiness(healthy({ controls: { ok: true, state: "stopped" } }));
  assert.equal(payload.ready, false);
  assert.equal(statusOf(payload, "control"), READINESS_STATUS.UNAVAILABLE);
  assert.match(payload.blockers.join(" "), /control: unavailable/);
});

test("a paused system is degraded but still ready to be tested", () => {
  const payload = buildReadiness(healthy({ controls: { ok: true, state: "paused" } }));
  assert.equal(payload.ready, true);
  assert.equal(statusOf(payload, "control"), READINESS_STATUS.DEGRADED);
});

test("a stale worker heartbeat is degraded, an absent heartbeat is unavailable", () => {
  const stale = buildReadiness(healthy({
    presence: { executor: { state: "mounted" }, heartbeat: { verified: true, lastHeartbeatAgeSeconds: 400 } }
  }));
  assert.equal(statusOf(stale, "worker"), READINESS_STATUS.DEGRADED);
  assert.equal(stale.ready, true);

  const absent = buildReadiness(healthy({
    presence: { executor: { state: "mounted" }, heartbeat: { verified: false } }
  }));
  assert.equal(statusOf(absent, "worker"), READINESS_STATUS.UNAVAILABLE);
  assert.equal(absent.ready, false);
});

test("a disabled scheduler is healthy, an enabled stale scheduler is degraded", () => {
  const disabled = buildReadiness(healthy());
  assert.equal(disabled.checks.find(item => item.id === "scheduler").detail, "disabled by the owner");

  const stale = buildReadiness(healthy({ scheduler: { ok: true, enabled: true, stale: true, missedTicks: 3 } }));
  assert.equal(statusOf(stale, "scheduler"), READINESS_STATUS.DEGRADED);
  assert.match(stale.checks.find(item => item.id === "scheduler").detail, /stale/);
});

test("a stale queue and a failed notification store are degraded, not hidden", () => {
  const payload = buildReadiness(healthy({
    queue: { ok: true, eligible: 4, stale: true },
    notifications: { ok: false, code: "notifications_unavailable" }
  }));
  assert.equal(statusOf(payload, "queue"), READINESS_STATUS.DEGRADED);
  assert.equal(statusOf(payload, "notifications"), READINESS_STATUS.DEGRADED);
  assert.equal(payload.ready, true);
});

test("a database identity mismatch is unavailable and blocks readiness", () => {
  const payload = buildReadiness(healthy({ database: { ok: true, identityOk: false } }));
  assert.equal(statusOf(payload, "database"), READINESS_STATUS.UNAVAILABLE);
  assert.equal(payload.ready, false);
  assert.match(payload.blockers.join(" "), /identity mismatch/);
});

test("a control plane read failure is unavailable", () => {
  const payload = buildReadiness(healthy({ controls: { ok: false, code: "control_unavailable" } }));
  assert.equal(statusOf(payload, "control"), READINESS_STATUS.UNAVAILABLE);
  assert.match(payload.blockers.join(" "), /control_unavailable/);
});

test("the payload is deterministic for the same facts", () => {
  const a = buildReadiness(healthy());
  const b = buildReadiness(healthy());
  assert.deepEqual(a, b);
});
