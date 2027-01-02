/**
 * AX holographic presence.
 *
 * The avatar is a projection of observed backend state, not a personality and not a decoration. Every
 * mode is derived from facts another module already owns (presence heartbeat, execution controls,
 * bounded scheduler, active run count, a real voice session), and a missing fact produces `offline`
 * or `degraded` — never `idle`.
 *
 * The renderer is dependency-free 2D canvas shipped as source text (the same pattern as the control
 * center's WebGL brain), so it has no build step, no CDN, no network access and no credential. It
 * reads `window.__habitatAvatarState`, which the cockpit sets from the authenticated API.
 *
 * Facial identity is derived from a fixed seed, so the same AX looks the same across sessions and
 * devices. Nothing here claims the avatar is intelligent, emotional, or listening when it is not.
 */

export const AVATAR_MODES = Object.freeze(["offline", "degraded", "idle", "listening", "thinking", "speaking"]);

/** Fixed identity seed. Changing it changes AX's face everywhere, so treat it as an identity record. */
export const AVATAR_SEED = 20261206;

export const AVATAR_DEFAULTS = Object.freeze({
  // A heartbeat older than this is stale even when the last reported beat is "verified".
  staleAfterSeconds: 180,
  // Reduced motion still blinks, but only every few seconds and without particle motion.
  reducedMotion: false
});

const MODE_TONE = Object.freeze({
  offline: "bad",
  degraded: "warn",
  idle: "good",
  listening: "good",
  thinking: "good",
  speaking: "good"
});

function text(value, max = 160) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function finite(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * Deterministic facial parameters. A small LCG keeps the face identical on every device without a
 * network call or an asset download.
 */
export function deriveIdentity(seed = AVATAR_SEED) {
  let state = Number(seed) >>> 0;
  if (!state) state = AVATAR_SEED >>> 0;
  function next() {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  }
  const between = (min, max) => min + (max - min) * next();
  return Object.freeze({
    seed: Number(seed) >>> 0,
    faceWidth: Number(between(0.92, 1.06).toFixed(4)),
    faceLength: Number(between(1.02, 1.16).toFixed(4)),
    jawWidth: Number(between(0.6, 0.74).toFixed(4)),
    chin: Number(between(0.28, 0.4).toFixed(4)),
    cheek: Number(between(0.5, 0.62).toFixed(4)),
    eyeSpacing: Number(between(0.3, 0.38).toFixed(4)),
    eyeWidth: Number(between(0.12, 0.16).toFixed(4)),
    eyeHeight: Number(between(0.055, 0.078).toFixed(4)),
    irisRadius: Number(between(0.032, 0.042).toFixed(4)),
    browTilt: Number(between(-0.05, 0.05).toFixed(4)),
    browLift: Number(between(0.02, 0.06).toFixed(4)),
    noseLength: Number(between(0.11, 0.17).toFixed(4)),
    noseWidth: Number(between(0.05, 0.08).toFixed(4)),
    mouthWidth: Number(between(0.15, 0.2).toFixed(4)),
    lipFullness: Number(between(0.016, 0.028).toFixed(4)),
    earLevel: Number(between(0.0, 0.04).toFixed(4)),
    // Hologram palette is part of the identity so AX reads the same in every surface.
    skinLightness: Number(between(0.72, 0.82).toFixed(4)),
    huePrimary: Number(between(168, 182).toFixed(2)),
    hueAccent: Number(between(186, 198).toFixed(2))
  });
}

export const AVATAR_IDENTITY = deriveIdentity(AVATAR_SEED);

/**
 * Pure state derivation.
 *
 * @param {object} input
 * @param {object|null} input.presence  `/ax/command/presence` (executor, heartbeat, queue, canExecute)
 * @param {object|null} input.controls  controls.snapshot() ({ok, state}) or the cockpit's controls block
 * @param {object|null} input.scheduler bounded scheduler status ({ok, enabled, stale})
 * @param {number}      [input.activeRuns] observed unsettled work (running/claimed), not an estimate
 * @param {object|null} input.voice     a real voice session ({active, state: listening|thinking|speaking})
 * @param {string|null} input.error     a real transport/read failure
 * @param {number}      [input.nowMs]
 * @param {number}      [input.staleAfterSeconds]
 */
export function deriveAvatarState({
  presence = null,
  controls = null,
  scheduler = null,
  activeRuns = 0,
  voice = null,
  error = null,
  nowMs = Date.now(),
  staleAfterSeconds = AVATAR_DEFAULTS.staleAfterSeconds
} = {}) {
  const runs = Math.max(0, Math.floor(finite(activeRuns) || 0));
  const voiceActive = Boolean(voice && voice.active === true);
  const voiceState = voiceActive ? text(voice.state, 20).toLowerCase() : null;
  const base = {
    at: new Date(nowMs).toISOString(),
    activeRuns: runs,
    voiceActive,
    voiceState,
    connected: false,
    operational: false,
    emergencyStop: false,
    paused: false,
    heartbeatAgeSeconds: null,
    scheduler: null
  };

  if (error) {
    return { ...base, mode: "offline", reason: "read_failed: " + text(error), tone: MODE_TONE.offline, label: "Unavailable" };
  }
  // A control plane that cannot be read is not a healthy system: the worker itself refuses to claim.
  if (!controls || controls.ok === false) {
    return { ...base, mode: "offline", reason: "control_unavailable", tone: MODE_TONE.offline, label: "Unavailable" };
  }
  if (!presence || typeof presence !== "object") {
    return { ...base, mode: "offline", reason: "no presence report", tone: MODE_TONE.offline, label: "Unavailable" };
  }

  const executor = presence.executor && typeof presence.executor === "object" ? presence.executor : null;
  const heartbeat = presence.heartbeat && typeof presence.heartbeat === "object" ? presence.heartbeat : null;
  const age = heartbeat ? finite(heartbeat.lastHeartbeatAgeSeconds) : null;
  const verified = Boolean(heartbeat && heartbeat.verified === true);
  const liveWorkers = heartbeat ? Math.max(0, finite(heartbeat.liveWorkers) || 0) : 0;

  const state = {
    ...base,
    connected: verified,
    heartbeatAgeSeconds: age,
    emergencyStop: controls.state === "stopped",
    paused: controls.state === "paused"
  };

  if (!executor || executor.state === "not_mounted" || executor.state === "unavailable") {
    return { ...state, mode: "offline", reason: text(executor?.reason || "executor not mounted"), tone: MODE_TONE.offline, label: "Unavailable" };
  }
  if (!heartbeat || !verified) {
    return { ...state, mode: "offline", reason: "no verified worker heartbeat", tone: MODE_TONE.offline, label: "Disconnected" };
  }
  if (age !== null && age > staleAfterSeconds) {
    return { ...state, mode: "degraded", reason: "heartbeat stale (" + age.toFixed(0) + "s)", tone: MODE_TONE.degraded, label: "Stale" };
  }
  if (state.emergencyStop) {
    return { ...state, mode: "degraded", reason: "emergency stop is active; execution is frozen", tone: MODE_TONE.degraded, label: "Stopped" };
  }

  const schedulerBlock = scheduler && typeof scheduler === "object"
    ? { ok: scheduler.ok !== false, enabled: scheduler.enabled === true, stale: scheduler.stale === true }
    : null;
  state.scheduler = schedulerBlock;

  if (schedulerBlock && schedulerBlock.ok && schedulerBlock.enabled && schedulerBlock.stale) {
    return { ...state, mode: "degraded", reason: "scheduler is enabled and stale", tone: MODE_TONE.degraded, label: "Scheduler stale" };
  }
  if (state.paused) {
    return { ...state, mode: "idle", reason: "paused by the owner; new claims are blocked", tone: MODE_TONE.degraded, label: "Paused" };
  }
  if (heartbeat.asleep === true) {
    return { ...state, mode: "idle", reason: "worker is asleep; no live execution", tone: MODE_TONE.degraded, label: "Asleep" };
  }

  state.operational = true;
  if (voiceActive && voiceState === "speaking") {
    return { ...state, mode: "speaking", reason: "voice session is speaking", tone: MODE_TONE.good, label: "Speaking" };
  }
  if (voiceActive && voiceState === "listening") {
    return { ...state, mode: "listening", reason: "voice session is listening", tone: MODE_TONE.good, label: "Listening" };
  }
  // Thinking is only claimed while real unsettled work exists.
  if (runs > 0) {
    return { ...state, mode: "thinking", reason: runs + " active task" + (runs === 1 ? "" : "s"), tone: MODE_TONE.good, label: "Working" };
  }
  if (liveWorkers === 0) {
    return { ...state, mode: "idle", reason: "no live worker and no active work", tone: MODE_TONE.degraded, label: "Idle" };
  }
  return { ...state, mode: "idle", reason: "connected; no active work", tone: MODE_TONE.good, label: "Ready" };
}

/** One short sentence for the UI. The reason is the fact, not an interpretation. */
export function describeState(state = {}) {
  const mode = AVATAR_MODES.includes(state.mode) ? state.mode : "offline";
  const label = text(state.label, 40) || mode;
  const reason = text(state.reason, 200);
  return reason ? label + ": " + reason : label;
}

/** True only when the avatar may animate as a connected presence. */
export function isLive(state = {}) {
  return state.mode === "idle" || state.mode === "listening" || state.mode === "thinking" || state.mode === "speaking";
}

/**
 * Deterministic micro-motion. Given a timestamp, returns bounded animation parameters so two clients
 * showing the same state look the same and a test can assert them without a browser.
 */
export function motionAt(state = {}, tMs = 0, { reducedMotion = AVATAR_DEFAULTS.reducedMotion } = {}) {
  const mode = AVATAR_MODES.includes(state.mode) ? state.mode : "offline";
  const live = isLive(state);
  const t = Math.max(0, finite(tMs) || 0);
  const amplitude = mode === "speaking" ? Math.min(1, Math.max(0, finite(state.amplitude) || 0)) : 0;

  // Blink: one short closure roughly every 4.2s, deterministic per interval. No blink while offline.
  const interval = 4200;
  const phase = t % interval;
  const blink = live && !reducedMotion ? (phase > 3900 && phase < 4040 ? 1 - Math.abs(phase - 3970) / 70 : 0) : 0;

  // Saccades: a new gaze target every 2.6s, bounded to the eye socket.
  const gazeStep = Math.floor(t / 2600);
  const gazeX = live ? (reducedMotion ? 0 : (((gazeStep * 37) % 11) / 11 - 0.5) * 0.28) : 0;
  const gazeY = live ? (reducedMotion ? 0 : (((gazeStep * 53) % 7) / 7 - 0.5) * 0.12) : 0;

  const breathe = live && !reducedMotion ? Math.sin(t / 2400) * 0.008 : 0;
  const pulse = mode === "thinking" ? 0.5 + 0.5 * Math.sin(t / 620) : 0;
  const mouthOpen = mode === "speaking" ? 0.12 + amplitude * 0.78 : 0;
  const ring = mode === "listening" ? 0.5 + 0.5 * Math.sin(t / 900) : 0;

  return {
    mode,
    live,
    blink: Number(blink.toFixed(4)),
    eyelid: Number(Math.min(1, Math.max(0, blink)).toFixed(4)),
    gazeX: Number(gazeX.toFixed(4)),
    gazeY: Number(gazeY.toFixed(4)),
    breathe: Number(breathe.toFixed(4)),
    pulse: Number(pulse.toFixed(4)),
    mouthOpen: Number(mouthOpen.toFixed(4)),
    ring: Number(ring.toFixed(4)),
    amplitude: Number(amplitude.toFixed(4))
  };
}

/**
 * The browser renderer. Written as a real function so `node --check` validates it, then shipped with
 * `.toString()`. It paints a layered holographic face on a 2D canvas: no WebGL context loss, no
 * external asset, no network, no token, and a bounded per-frame cost suitable for a phone.
 */
function startAvatar() {
  "use strict";
  const canvas = document.getElementById("ax-avatar");
  if (!canvas || !canvas.getContext) return;
  const ctx = canvas.getContext("2d", { alpha: true });
  if (!ctx) return;

  const seed = 20261206;
  const identity = deriveIdentity(seed);
  const media = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  let reduced = Boolean(media && media.matches);

  function resize() {
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(1, Math.floor(rect.width * ratio));
    const height = Math.max(1, Math.floor(rect.height * ratio));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    return { width, height, ratio };
  }

  function readState() {
    const raw = window.__habitatAvatarState;
    if (!raw || typeof raw !== "object") return { mode: "offline", reason: "no state reported", amplitude: 0 };
    return {
      mode: ["offline", "degraded", "idle", "listening", "thinking", "speaking"].includes(raw.mode) ? raw.mode : "offline",
      reason: typeof raw.reason === "string" ? raw.reason.slice(0, 200) : "",
      amplitude: Math.min(1, Math.max(0, Number(raw.amplitude) || 0))
    };
  }

  function palette(mode) {
    if (mode === "offline") return { line: "rgba(150,170,180,0.55)", glow: "rgba(120,140,150,0.35)", fill: "rgba(28,38,46,0.85)" };
    if (mode === "degraded") return { line: "rgba(255,200,97,0.9)", glow: "rgba(255,180,70,0.4)", fill: "rgba(48,38,20,0.85)" };
    if (mode === "thinking") return { line: "rgba(157,123,255,0.95)", glow: "rgba(120,90,255,0.45)", fill: "rgba(24,22,52,0.86)" };
    return { line: "rgba(120,246,234,0.95)", glow: "rgba(67,227,208,0.42)", fill: "rgba(10,30,38,0.86)" };
  }

  function smooth(previous, next) {
    return previous + (next - previous) * 0.18;
  }

  let lid = 0;
  let gazeX = 0;
  let gazeY = 0;
  let mouth = 0;
  let last = 0;

  function draw(t) {
    const size = resize();
    const w = size.width;
    const h = size.height;
    const cx = w / 2;
    const cy = h * 0.47;
    const scale = Math.min(w, h) * 0.34;
    const state = readState();
    const colors = palette(state.mode);
    const live = state.mode !== "offline";
    const amp = state.mode === "speaking" ? state.amplitude : 0;

    ctx.clearRect(0, 0, w, h);

    // Holographic receding rings: visual depth only, not a claim of activity.
    const rings = reduced ? 0 : 3;
    for (let index = 0; index < rings; index += 1) {
      const radius = scale * (0.78 + index * 0.14) + (reduced ? 0 : Math.sin(t / 1800 + index) * 2);
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.strokeStyle = colors.glow;
      ctx.lineWidth = Math.max(1, size.ratio * 0.6);
      ctx.globalAlpha = 0.16 + index * 0.05;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // Neck and shoulders, cropped: a presence, not a portrait.
    ctx.beginPath();
    ctx.moveTo(cx - scale * 0.3, cy + scale * 0.8);
    ctx.quadraticCurveTo(cx, cy + scale * 0.55, cx + scale * 0.3, cy + scale * 0.8);
    ctx.lineTo(cx + scale * 0.72, h);
    ctx.lineTo(cx - scale * 0.72, h);
    ctx.closePath();
    ctx.fillStyle = colors.fill;
    ctx.fill();
    ctx.strokeStyle = colors.glow;
    ctx.lineWidth = size.ratio * 0.8;
    ctx.stroke();

    // Head: deterministic proportions from the fixed identity.
    const faceW = scale * identity.faceWidth;
    const faceH = scale * identity.faceLength;
    ctx.save();
    ctx.shadowColor = colors.glow;
    ctx.shadowBlur = reduced ? 0 : 22 * size.ratio;
    ctx.beginPath();
    ctx.ellipse(cx, cy, faceW, faceH, 0, 0, Math.PI * 2);
    const gradient = ctx.createLinearGradient(cx - faceW, cy - faceH, cx + faceW, cy + faceH);
    gradient.addColorStop(0, "hsla(" + identity.huePrimary + ",70%,62%,0.30)");
    gradient.addColorStop(0.5, colors.fill);
    gradient.addColorStop(1, "hsla(" + identity.hueAccent + ",80%,55%,0.24)");
    ctx.fillStyle = gradient;
    ctx.fill();
    ctx.strokeStyle = colors.line;
    ctx.lineWidth = size.ratio * 1.1;
    ctx.stroke();
    ctx.restore();

    // Jaw and chin line: a low-poly hologram cue rather than a photoreal claim.
    ctx.beginPath();
    ctx.moveTo(cx - faceW * identity.jawWidth, cy + faceH * 0.22);
    ctx.quadraticCurveTo(cx, cy + faceH * (0.62 + identity.chin * 0.2), cx + faceW * identity.jawWidth, cy + faceH * 0.22);
    ctx.strokeStyle = colors.glow;
    ctx.lineWidth = size.ratio * 0.7;
    ctx.stroke();

    // Eyes.
    const eyeY = cy - faceH * 0.10;
    const eyeDX = faceW * identity.eyeSpacing;
    const eyeW = faceW * identity.eyeWidth;
    const eyeH = faceH * identity.eyeHeight * (1 - lid * 0.94);
    for (const side of [-1, 1]) {
      const ex = cx + side * eyeDX + gazeX * eyeW;
      const ey = eyeY + gazeY * eyeH;
      ctx.beginPath();
      ctx.ellipse(ex, ey, eyeW, Math.max(0.6, eyeH), 0, 0, Math.PI * 2);
      ctx.fillStyle = live ? "rgba(230,255,252,0.16)" : "rgba(150,170,180,0.12)";
      ctx.fill();
      ctx.strokeStyle = colors.line;
      ctx.lineWidth = size.ratio * 0.7;
      ctx.stroke();
      if (eyeH > 0.8) {
        const irisR = faceW * identity.irisRadius;
        const iris = ctx.createRadialGradient(ex, ey, 0, ex, ey, irisR * 2.2);
        iris.addColorStop(0, "rgba(240,255,253,0.95)");
        iris.addColorStop(0.35, colors.line);
        iris.addColorStop(1, "rgba(0,0,0,0)");
        ctx.beginPath();
        ctx.arc(ex, ey, irisR * 2.2, 0, Math.PI * 2);
        ctx.fillStyle = iris;
        ctx.fill();
      }
    }

    // Brows: fixed tilt, no emotion claim.
    for (const side of [-1, 1]) {
      const bx = cx + side * eyeDX;
      const by = eyeY - faceH * (0.09 + identity.browLift);
      ctx.beginPath();
      ctx.moveTo(bx - eyeW * 0.9, by + identity.browTilt * faceW * 0.5);
      ctx.quadraticCurveTo(bx, by - faceH * 0.012, bx + eyeW * 0.9, by - identity.browTilt * faceW * 0.5);
      ctx.strokeStyle = colors.glow;
      ctx.lineWidth = size.ratio * 0.9;
      ctx.stroke();
    }

    // Nose: a single hologram ridge line.
    ctx.beginPath();
    ctx.moveTo(cx, eyeY + faceH * 0.02);
    ctx.lineTo(cx - faceW * identity.noseWidth, cy + faceH * identity.noseLength);
    ctx.lineTo(cx + faceW * identity.noseWidth * 0.6, cy + faceH * identity.noseLength);
    ctx.strokeStyle = colors.glow;
    ctx.lineWidth = size.ratio * 0.6;
    ctx.stroke();

    // Mouth: closed lip line at rest; opens only with real speaking amplitude.
    const mouthY = cy + faceH * 0.34;
    const mouthW = faceW * identity.mouthWidth;
    const opening = Math.max(0, mouth) * faceH * 0.16;
    ctx.beginPath();
    ctx.moveTo(cx - mouthW, mouthY);
    ctx.quadraticCurveTo(cx, mouthY + opening * 0.9, cx + mouthW, mouthY);
    ctx.quadraticCurveTo(cx, mouthY + opening * 1.9 + faceH * identity.lipFullness, cx - mouthW, mouthY);
    ctx.closePath();
    ctx.fillStyle = "rgba(8,20,26,0.55)";
    ctx.fill();
    ctx.strokeStyle = colors.line;
    ctx.lineWidth = size.ratio * 0.9;
    ctx.stroke();

    // Scanlines: a display artifact, cheap to draw, removed under reduced motion.
    if (!reduced) {
      ctx.globalAlpha = 0.06;
      ctx.fillStyle = colors.line;
      for (let y = (t / 26) % 6; y < h; y += 6) ctx.fillRect(0, y, w, 1);
      ctx.globalAlpha = 1;
    }

    // Status caption is text from the caller, never invented here.
    if (state.reason) {
      ctx.font = "600 " + Math.round(size.ratio * 11) + "px ui-monospace, monospace";
      ctx.fillStyle = colors.line;
      ctx.textAlign = "center";
      ctx.fillText(state.reason.slice(0, 70), cx, h - size.ratio * 10);
    }
  }

  function frame(now) {
    const t = now || 0;
    const state = readState();
    const live = state.mode !== "offline";
    const motion = (function compute() {
      const amplitude = state.mode === "speaking" ? state.amplitude : 0;
      const interval = 4200;
      const phase = t % interval;
      const blink = live && !reduced ? (phase > 3900 && phase < 4040 ? 1 - Math.abs(phase - 3970) / 70 : 0) : 0;
      const gazeStep = Math.floor(t / 2600);
      return {
        blink,
        gazeX: live ? (reduced ? 0 : (((gazeStep * 37) % 11) / 11 - 0.5) * 0.28) : 0,
        gazeY: live ? (reduced ? 0 : (((gazeStep * 53) % 7) / 7 - 0.5) * 0.12) : 0,
        mouthOpen: state.mode === "speaking" ? 0.12 + amplitude * 0.78 : 0
      };
    })();
    lid = smooth(lid, motion.blink);
    gazeX = smooth(gazeX, motion.gazeX);
    gazeY = smooth(gazeY, motion.gazeY);
    mouth = smooth(mouth, motion.mouthOpen);
    draw(t);
    last = t;
    window.requestAnimationFrame(frame);
  }

  if (media && typeof media.addEventListener === "function") {
    media.addEventListener("change", event => { reduced = Boolean(event.matches); });
  }
  window.__habitatAvatar = {
    state: readState,
    identity,
    lastFrameAt: () => last,
    reducedMotion: () => reduced
  };
  window.requestAnimationFrame(frame);
}

/** The renderer as text, with its identity function, for a dependency-free `<script>`. */
export function avatarClientSource() {
  return "var deriveIdentity = " + deriveIdentity.toString() + ";\nvar startAvatar = " + startAvatar.toString() + ";\nstartAvatar();";
}
