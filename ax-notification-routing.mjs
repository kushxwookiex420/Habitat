/**
 * Exception-based supervision: attention routing and alert de-duplication.
 *
 * `ax-exceptions.mjs` owns *what* is wrong. This module owns *how loudly the owner is told*, and it is
 * deliberately pure: it reads a detection, returns a classification, an Android-shaped payload and an
 * audit record, and never touches a store or a network. The caller persists `state` (it is plain,
 * JSON-serializable data) and decides whether anything is actually delivered.
 *
 * Nothing here sends a notification. The only delivery channel implemented in Habitat today is the
 * in-cockpit inbox; Android channels are *prepared* (stable channel ids, collapse keys, bounded text)
 * so a future owner-approved integration does not need a second taxonomy.
 */

import { EXCEPTION_KINDS, EXCEPTION_NOTIFICATION_TYPE } from "./ax-exceptions.mjs";

export const ATTENTION_LEVELS = Object.freeze(["now", "soon", "digest", "silent"]);
export const ROUTE_CHANNELS = Object.freeze(["critical", "action", "status"]);

/**
 * The attention policy, stated per exception kind. `silent` is intentionally unreachable from a
 * detection: an unknown or newly added kind must fail safe to `soon`, never to silence.
 */
export const ATTENTION_POLICY = Object.freeze({
  // The owner must act before anything else happens.
  emergency_stop: "now",
  approval_requested: "now",
  // Something is broken or degraded and needs attention today, but nothing is executing unsafely.
  task_failed: "soon",
  retry_exhausted: "soon",
  worker_crashed: "soon",
  scheduler_stale: "soon",
  queue_saturated: "soon",
  integration_failure: "soon",
  // Informational: the system already recovered, or repaired itself.
  recovery_event: "digest"
});

export const ROUTING_DEFAULTS = Object.freeze({
  // One notification per key per quiet window. Repeats inside it are counted, not re-sent.
  quietWindowMs: 5 * 60_000,
  // A repeated exception escalates to `now` exactly once, when it has repeated this many times.
  escalationThreshold: 3,
  // Bounded memory: keys older than this are pruned so a long-running process cannot grow forever.
  stateTtlMs: 60 * 60_000,
  maxTrackedKeys: 200,
  titleMax: 65,
  bodyMax: 240,
  tagMax: 64
});

const URGENCY = Object.freeze({ silent: 0, digest: 1, soon: 2, now: 3 });
const CHANNEL_FOR = Object.freeze({ now: "critical", soon: "action", digest: "status", silent: "status" });
const ANDROID_PRIORITY = Object.freeze({ now: "max", soon: "high", digest: "default", silent: "low" });
const ANDROID_CHANNEL = Object.freeze({ critical: "habitat_critical", action: "habitat_action", status: "habitat_status" });

function clean(value, max = 200) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

function num(value, fallback = null) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

/** Strip credentials, long opaque identifiers and query strings from anything that leaves Habitat. */
export function sanitizeText(value, max = 240) {
  const text = clean(value, Math.max(1, max) * 4) || "";
  const scrubbed = text
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/gh[pousr]_[A-Za-z0-9]{12,}/g, "[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, "[redacted]")
    .replace(/\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-z]{2,}\b/gi, "[redacted]")
    // A D1/database identifier, API token or opaque hex digest is not useful to the owner in an alert.
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[id]")
    .replace(/\b[0-9a-f]{32,}\b/gi, "[id]")
    .replace(/\?[^\s]*/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return scrubbed.slice(0, Math.max(1, max));
}

/** Detectable kinds are the detector's own list; anything else is an integration bug, not a routine. */
export function isKnownKind(kind) {
  return EXCEPTION_KINDS.includes(kind);
}

/**
 * Classify one detection. The durability of a *repeated* failure is handled by `routeBatch`, not here:
 * this function only says how urgent this instance is.
 */
export function classify(detection = {}) {
  const kind = clean(detection.kind, 64);
  if (!kind || !isKnownKind(kind)) {
    return {
      attention: "soon",
      channel: CHANNEL_FOR.soon,
      reason: "unknown_kind_fails_safe",
      kind: kind || "unknown",
      known: false
    };
  }
  let attention = ATTENTION_POLICY[kind] || "soon";
  let reason = "policy:" + kind;
  // A critical severity is never quieter than `soon`. This can raise a digest item; it never lowers a
  // `now` item, so an emergency stop cannot be demoted by a mislabelled severity.
  if (detection.severity === "critical" && URGENCY[attention] < URGENCY.soon) {
    attention = "soon";
    reason = "severity_floor:critical";
  }
  return { attention, channel: CHANNEL_FOR[attention], reason, kind, known: true };
}

/** Stable, bounded identity for de-duplication. The detector's key is authoritative when present. */
export function routingKey(detection = {}) {
  const kind = clean(detection.kind, 64) || "unknown";
  const subject = clean(detection.dedupeKey, 160) || clean(detection.action, 80) || clean(detection.title, 80) || "global";
  return (kind + "|" + subject).slice(0, 220);
}

function shortTaskReference(value) {
  const match = String(value || "").match(/\b((?:cmd|tick|run)_[a-z0-9]{6})/i);
  return match ? match[1] : null;
}

/**
 * Android notification payload. Returned only; nothing is delivered. `tag` and `collapseKey` are
 * derived from the routing key so a repeat replaces the earlier alert instead of stacking, and the
 * body never contains a credential, an email address or a full database id.
 */
export function androidNotification(detection = {}, classification = classify(detection), options = {}) {
  const titleMax = num(options.titleMax, ROUTING_DEFAULTS.titleMax);
  const bodyMax = num(options.bodyMax, ROUTING_DEFAULTS.bodyMax);
  const key = routingKey(detection);
  const kind = clean(detection.kind, 64) || "unknown";
  const severity = ["info", "warning", "critical"].includes(detection.severity) ? detection.severity : "warning";
  const title = sanitizeText(detection.title || kind, titleMax) || kind;
  const body = sanitizeText(detection.detail || detection.action || "", bodyMax);
  const taskRef = shortTaskReference(detection.dedupeKey) || shortTaskReference(detection.detail);
  return {
    channelId: ANDROID_CHANNEL[classification.channel] || ANDROID_CHANNEL.status,
    // Habitat's own channels; native ChatGPT voice/notifications are separate and untouched.
    title,
    body,
    tag: key.slice(0, ROUTING_DEFAULTS.tagMax),
    collapseKey: kind.slice(0, ROUTING_DEFAULTS.tagMax),
    group: kind,
    priority: ANDROID_PRIORITY[classification.attention] || "default",
    attention: classification.attention,
    severity,
    type: EXCEPTION_NOTIFICATION_TYPE[kind] || "system." + (kind.replace(/[^a-z0-9_]/g, "_") || "unknown"),
    data: {
      kind,
      attention: classification.attention,
      action: clean(detection.action, 120),
      taskRef
    }
  };
}

/** The durable audit shape. Append-only; a duplicate decision is recorded once by its dedupe key. */
export function auditEntry(detection = {}, classification = classify(detection), extra = {}) {
  const key = routingKey(detection);
  const repeat = num(extra.repeat, 1);
  return {
    event: extra.suppressed ? "exception.suppressed" : "exception.notified",
    actor: "system",
    subject: clean(detection.dedupeKey, 120) || clean(detection.kind, 64),
    detail: clean([detection.title, detection.detail].filter(Boolean).join(" — "), 240),
    outcome: classification.attention,
    dedupeKey: (extra.suppressed ? "suppressed:" : "notified:") + key + ":" + repeat,
    kind: clean(detection.kind, 64),
    severity: ["info", "warning", "critical"].includes(detection.severity) ? detection.severity : "warning",
    channel: classification.channel,
    repeat
  };
}

export function emptyRoutingState() {
  return { version: 1, items: {} };
}

function normalizeState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return emptyRoutingState();
  const items = state.items && typeof state.items === "object" && !Array.isArray(state.items) ? state.items : {};
  return { version: 1, items };
}

/**
 * Route a batch of detections, returning what should be shown now, what was suppressed, and the new
 * state for the caller to persist. Pure: the same inputs and `nowMs` always produce the same result.
 *
 * Escalation is explicit and one-shot: after `escalationThreshold` repeats inside the quiet window the
 * item is raised to `now` once. Further repeats stay suppressed until the window resets, so a
 * persistent failure produces one alert and one escalation, never a storm.
 */
export function routeBatch(detections = [], state = null, options = {}) {
  const quietWindowMs = num(options.quietWindowMs, ROUTING_DEFAULTS.quietWindowMs);
  const escalationThreshold = Math.max(2, num(options.escalationThreshold, ROUTING_DEFAULTS.escalationThreshold));
  const stateTtlMs = num(options.stateTtlMs, ROUTING_DEFAULTS.stateTtlMs);
  const maxTrackedKeys = Math.max(1, num(options.maxTrackedKeys, ROUTING_DEFAULTS.maxTrackedKeys));
  const at = num(options.nowMs, Date.now());
  const previous = normalizeState(state);
  const items = { ...previous.items };

  const notify = [];
  const suppressed = [];
  const escalated = [];

  const list = Array.isArray(detections) ? detections : [];
  for (const detection of list) {
    if (!detection || typeof detection !== "object") continue;
    const key = routingKey(detection);
    const base = classify(detection);
    const prior = items[key] && typeof items[key] === "object" ? items[key] : null;
    const entry = prior
      ? { ...prior }
      : { count: 0, firstAtMs: at, lastNotifiedAtMs: null, escalatedAtMs: null };
    entry.count = num(entry.count, 0) + 1;
    entry.lastAtMs = at;

    const inQuietWindow = entry.lastNotifiedAtMs !== null && at - entry.lastNotifiedAtMs < quietWindowMs;
    let action = "notify";
    let attention = base.attention;

    if (inQuietWindow) {
      const shouldEscalate = entry.count >= escalationThreshold && entry.escalatedAtMs === null && URGENCY[base.attention] < URGENCY.now;
      if (shouldEscalate) {
        action = "escalate";
        attention = "now";
        entry.escalatedAtMs = at;
        entry.lastNotifiedAtMs = at;
      } else {
        action = "suppress";
      }
    } else {
      // A new quiet window is a new incident: its repetition count restarts, so `repeat` means
      // "occurrences in this window" and escalation can happen once per window again.
      entry.count = 1;
      entry.lastNotifiedAtMs = at;
      entry.escalatedAtMs = null;
    }

    items[key] = entry;
    const effective = { ...base, attention, channel: CHANNEL_FOR[attention], kind: base.kind };
    const enriched = {
      key,
      detection,
      classification: effective,
      repeat: entry.count,
      escalated: action === "escalate"
    };

    if (action === "suppress") {
      suppressed.push({ key, repeat: entry.count, attention: effective.attention, detection });
      continue;
    }
    if (action === "escalate") escalated.push({ key, repeat: entry.count, detection });
    notify.push({
      ...enriched,
      android: androidNotification(detection, effective, options),
      audit: auditEntry(detection, effective, { repeat: entry.count })
    });
  }

  // Bound the state: drop stale keys first, then the least recently seen if still over the cap.
  for (const [key, entry] of Object.entries(items)) {
    if (!entry || typeof entry !== "object") { delete items[key]; continue; }
    if (num(at - num(entry.lastAtMs, 0), 0) > stateTtlMs) delete items[key];
  }
  const keys = Object.keys(items);
  if (keys.length > maxTrackedKeys) {
    keys
      .sort((a, b) => num(items[a].lastAtMs, 0) - num(items[b].lastAtMs, 0))
      .slice(0, keys.length - maxTrackedKeys)
      .forEach(key => { delete items[key]; });
  }

  return { notify, suppressed, escalated, state: { version: 1, items } };
}

/** Convenience for a caller that wants every routed notification's audit shape in one list. */
export function auditEntries(routed = {}) {
  const entries = [];
  for (const item of routed.notify || []) if (item.audit) entries.push(item.audit);
  for (const item of routed.suppressed || []) {
    entries.push(auditEntry(item.detection || {}, classify(item.detection || {}), { suppressed: true, repeat: item.repeat }));
  }
  return entries;
}

export function describePolicy() {
  return {
    levels: ATTENTION_LEVELS.slice(),
    channels: ROUTE_CHANNELS.slice(),
    policy: { ...ATTENTION_POLICY },
    quietWindowMs: ROUTING_DEFAULTS.quietWindowMs,
    escalationThreshold: ROUTING_DEFAULTS.escalationThreshold,
    externalDelivery: "not_implemented"
  };
}
