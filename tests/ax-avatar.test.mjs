import test from "node:test";
import assert from "node:assert/strict";
import {
  AVATAR_MODES,
  AVATAR_SEED,
  AVATAR_IDENTITY,
  deriveIdentity,
  deriveAvatarState,
  describeState,
  isLive,
  motionAt,
  avatarClientSource
} from "../ax-avatar.mjs";

const healthyPresence = {
  executor: { configured: true, started: true, state: "idle" },
  heartbeat: { verified: true, liveWorkers: 1, asleep: false, lastHeartbeatAgeSeconds: 4 },
  canExecute: true
};
const runningControls = { ok: true, state: "running" };
const NOW = Date.parse("2026-12-06T12:00:00.000Z");

test("a readable control plane and a verified heartbeat are required before AX looks live", () => {
  const offline = deriveAvatarState({ presence: healthyPresence, controls: { ok: false, code: "control_unavailable" }, nowMs: NOW });
  assert.equal(offline.mode, "offline");
  assert.equal(offline.reason, "control_unavailable");
  assert.equal(isLive(offline), false);

  const noPresence = deriveAvatarState({ presence: null, controls: runningControls, nowMs: NOW });
  assert.equal(noPresence.mode, "offline");

  const noBeat = deriveAvatarState({
    presence: { ...healthyPresence, heartbeat: { verified: false, liveWorkers: 0, asleep: true, lastHeartbeatAgeSeconds: null } },
    controls: runningControls,
    nowMs: NOW
  });
  assert.equal(noBeat.mode, "offline");
  assert.equal(noBeat.connected, false);
});

test("emergency stop is degraded, factual and never idle", () => {
  const stopped = deriveAvatarState({
    presence: healthyPresence,
    controls: { ok: true, state: "stopped" },
    nowMs: NOW
  });
  assert.equal(stopped.mode, "degraded");
  assert.equal(stopped.emergencyStop, true);
  assert.equal(stopped.tone, "warn");
  assert.match(stopped.reason, /emergency stop/i);
  assert.notEqual(stopped.mode, "idle");
  assert.equal(isLive(stopped), false);
});

test("pause is idle with the owner's reason, not a health claim", () => {
  const paused = deriveAvatarState({ presence: healthyPresence, controls: { ok: true, state: "paused" }, nowMs: NOW });
  assert.equal(paused.mode, "idle");
  assert.equal(paused.paused, true);
  assert.equal(paused.tone, "warn");
  assert.match(paused.reason, /paused/i);
});

test("thinking only with real active work, listening only with a real voice session", () => {
  const idle = deriveAvatarState({ presence: healthyPresence, controls: runningControls, nowMs: NOW });
  assert.equal(idle.mode, "idle");

  const thinking = deriveAvatarState({ presence: healthyPresence, controls: runningControls, activeRuns: 2, nowMs: NOW });
  assert.equal(thinking.mode, "thinking");
  assert.match(thinking.reason, /2 active tasks/);

  const listening = deriveAvatarState({
    presence: healthyPresence,
    controls: runningControls,
    voice: { active: true, state: "listening" },
    nowMs: NOW
  });
  assert.equal(listening.mode, "listening");

  // A voice session that is not active cannot make AX look like it is listening.
  const inactive = deriveAvatarState({
    presence: healthyPresence,
    controls: runningControls,
    voice: { active: false, state: "listening" },
    nowMs: NOW
  });
  assert.equal(inactive.mode, "idle");
});

test("speaking requires an active voice session that is speaking", () => {
  const speaking = deriveAvatarState({
    presence: healthyPresence,
    controls: runningControls,
    voice: { active: true, state: "speaking" },
    nowMs: NOW
  });
  assert.equal(speaking.mode, "speaking");

  const stale = deriveAvatarState({
    presence: healthyPresence,
    controls: runningControls,
    voice: { active: false, state: "speaking" },
    nowMs: NOW
  });
  assert.equal(stale.mode, "idle");
});

test("a stale heartbeat or a stale enabled scheduler degrades the presence", () => {
  const staleBeat = deriveAvatarState({
    presence: { ...healthyPresence, heartbeat: { ...healthyPresence.heartbeat, lastHeartbeatAgeSeconds: 900 } },
    controls: runningControls,
    nowMs: NOW
  });
  assert.equal(staleBeat.mode, "degraded");
  assert.match(staleBeat.reason, /heartbeat stale/);

  const staleScheduler = deriveAvatarState({
    presence: healthyPresence,
    controls: runningControls,
    scheduler: { ok: true, enabled: true, stale: true },
    nowMs: NOW
  });
  assert.equal(staleScheduler.mode, "degraded");
  assert.match(staleScheduler.reason, /scheduler/i);

  // A disabled scheduler is not an error.
  const disabled = deriveAvatarState({
    presence: healthyPresence,
    controls: runningControls,
    scheduler: { ok: true, enabled: false, stale: false },
    nowMs: NOW
  });
  assert.equal(disabled.mode, "idle");
});

test("a read failure is offline, and describeState reports the fact", () => {
  const failed = deriveAvatarState({ error: "ETIMEDOUT", presence: healthyPresence, controls: runningControls });
  assert.equal(failed.mode, "offline");
  assert.match(describeState(failed), /Unavailable: read_failed/);
  assert.match(describeState({ mode: "degraded", label: "Stopped", reason: "emergency stop is active" }), /Stopped: emergency stop/);
});

test("identity is deterministic from the seed and constant across calls", () => {
  const again = deriveIdentity(AVATAR_SEED);
  assert.deepEqual(again, AVATAR_IDENTITY);
  assert.deepEqual(deriveIdentity(AVATAR_SEED), deriveIdentity(AVATAR_SEED));
  const other = deriveIdentity(AVATAR_SEED + 1);
  assert.notEqual(other.eyeSpacing, AVATAR_IDENTITY.eyeSpacing);
  assert.equal(AVATAR_IDENTITY.seed, AVATAR_SEED);
});

test("micro-motion is bounded, deterministic and reduced under prefers-reduced-motion", () => {
  const live = deriveAvatarState({ presence: healthyPresence, controls: runningControls, nowMs: NOW });
  const first = motionAt(live, 3970);
  assert.deepEqual(motionAt(live, 3970), first, "same time, same motion");
  assert.ok(first.blink > 0.9, "the blink window closes the eye");
  assert.ok(first.gazeX >= -0.2 && first.gazeX <= 0.2);
  assert.ok(first.gazeY >= -0.1 && first.gazeY <= 0.1);
  assert.equal(first.mouthOpen, 0, "closed mouth when not speaking");

  const reduced = motionAt(live, 3970, { reducedMotion: true });
  assert.equal(reduced.blink, 0);
  assert.equal(reduced.gazeX, 0);
  assert.equal(reduced.breathe, 0);

  const offline = deriveAvatarState({ presence: null, controls: runningControls });
  assert.equal(motionAt(offline, 3970).blink, 0, "an offline avatar does not blink");

  const speaking = deriveAvatarState({
    presence: healthyPresence,
    controls: runningControls,
    voice: { active: true, state: "speaking" },
    nowMs: NOW
  });
  assert.ok(motionAt(speaking, 0, { reducedMotion: false }).mouthOpen >= 0.12);
  speaking.amplitude = 0.8;
  assert.ok(motionAt(speaking, 0).mouthOpen > 0.5, "mouth opens with real amplitude");
});

test("the shipped renderer is self-contained and cannot leak a credential or reach the network", () => {
  const source = avatarClientSource();
  assert.match(source, /function startAvatar/);
  assert.match(source, /function deriveIdentity/);
  assert.match(source, /getContext\("2d"/);
  assert.match(source, /prefers-reduced-motion/);
  assert.match(source, /requestAnimationFrame/);
  assert.match(source, /__habitatAvatarState/);
  assert.equal(/https?:\/\//.test(source), false, "no external URL");
  assert.equal(/cdn/i.test(source), false, "no CDN");
  assert.equal(/authorization|bearer|token/i.test(source), false, "no credential reference");
  assert.equal(/eval\(|new Function/.test(source), false, "no dynamic code evaluation");
  assert.ok(AVATAR_MODES.length === 6);
});
