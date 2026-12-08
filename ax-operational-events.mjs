/**
 * Operational event ledger for the autonomous supervisor.
 *
 * A console line disappears when the process does. Every event that explains why the system is in
 * the state it is in is therefore built here as a durable row: what happened, to which task or
 * mission, from which state to which, who did it, what recovery was attempted and whether it was
 * verified. This module is pure — it builds and normalises events; storage lives in
 * ax-supervisor-repository.mjs.
 *
 * Two properties matter more than completeness:
 *   1. an event id is deterministic from its content, so a retried cycle that rebuilds the same
 *      event cannot create a second one;
 *   2. a fingerprint is stable across repeats, so the alerting layer can suppress a storm without
 *      losing the individual events.
 */

import { createHash } from "node:crypto";

export const OPERATIONAL_EVENT_KINDS = Object.freeze([
  "cycle.started",
  "cycle.finished",
  "cycle.interrupted",
  "worker.started",
  "worker.heartbeat",
  "worker.unhealthy",
  "worker.inventory_incomplete",
  "task.claimed",
  "task.stalled",
  "task.duplicate",
  "checkpoint.created",
  "checkpoint.missing",
  "lease.expired",
  "lease.inventory_incomplete",
  "execution.inventory_incomplete",
  "recovery.initiated",
  "recovery.refused",
  "recovery.verified",
  "retry.scheduled",
  "retry.ceiling",
  "verification.passed",
  "verification.failed",
  "approval.requested",
  "task.recovered",
  "task.recovery_required",
  "emergency_stop.activated",
  "security.boundary",
  "notification.raised",
  "notification.delivery_failed",
  "notification.suppressed",
  "mission.completed",
  "autonomy.changed",
  "autonomy.refused"
]);

export const EVENT_SUBSYSTEMS = Object.freeze([
  "supervisor",
  "api",
  "database",
  "schema",
  "gateway",
  "nexus_worker",
  "task_queue",
  "heartbeat",
  "leases",
  "missions",
  "scheduler",
  "android_bridge",
  "integration",
  "approvals"
]);

export const EVENT_SEVERITIES = Object.freeze(["info", "warning", "critical"]);

export const EVENT_LIMITS = Object.freeze({
  reasonMax: 300,
  detailMax: 1200,
  actorMax: 80,
  idMax: 120,
  listDefault: 50,
  listMax: 200
});

const KIND_SEVERITY = Object.freeze({
  "cycle.started": "info",
  "cycle.finished": "info",
  "cycle.interrupted": "critical",
  "worker.started": "info",
  "worker.heartbeat": "info",
  "worker.unhealthy": "warning",
  "worker.inventory_incomplete": "warning",
  "task.claimed": "info",
  "task.stalled": "warning",
  "task.duplicate": "warning",
  "checkpoint.created": "info",
  "checkpoint.missing": "warning",
  "lease.expired": "warning",
  "lease.inventory_incomplete": "warning",
  "execution.inventory_incomplete": "critical",
  "recovery.initiated": "warning",
  "recovery.refused": "info",
  "recovery.verified": "info",
  "retry.scheduled": "info",
  "retry.ceiling": "critical",
  "verification.passed": "info",
  "verification.failed": "critical",
  "approval.requested": "warning",
  "task.recovered": "warning",
  "task.recovery_required": "critical",
  "emergency_stop.activated": "critical",
  "security.boundary": "critical",
  "notification.raised": "info",
  "notification.delivery_failed": "critical",
  "notification.suppressed": "info",
  "mission.completed": "info",
  "autonomy.changed": "warning",
  "autonomy.refused": "warning"
});

export const SEVERITY_FOR_EVENT = Object.freeze(KIND_SEVERITY);

function clean(value, max) {
  if (value === null || value === undefined) return null;
  return String(value).replace(/\s+/g, " ").trim().slice(0, max) || null;
}

function isoAt(value) {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  const text = String(value || "").trim();
  if (!text) return new Date().toISOString();
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
}

export function severityForKind(kind) {
  return KIND_SEVERITY[kind] || "info";
}

/**
 * A stable key for "the same problem". Deliberately excludes timestamps and counters so a repeat
 * maps to one alert, while the ledger still records each occurrence separately.
 */
export function eventFingerprint({ kind, subsystem, taskId = null, missionId = null, reason = null }) {
  const material = [kind, subsystem, taskId || "-", missionId || "-", clean(reason, 120) || "-"].join("|");
  return createHash("sha256").update(material, "utf8").digest("hex").slice(0, 24);
}

/**
 * Build one normalised event. `eventId` may be supplied by the caller (the acceptance harness does,
 * to prove idempotent insert); otherwise it is derived from the content, not from a counter.
 */
export function buildEvent(input = {}) {
  const kind = String(input.kind || "").trim();
  if (!OPERATIONAL_EVENT_KINDS.includes(kind)) {
    return { ok: false, code: "unknown_event_kind", detail: kind || null };
  }
  const subsystem = String(input.subsystem || "supervisor").trim();
  if (!EVENT_SUBSYSTEMS.includes(subsystem)) {
    return { ok: false, code: "unknown_event_subsystem", detail: subsystem || null };
  }
  const at = isoAt(input.at);
  const reason = clean(input.reason, EVENT_LIMITS.reasonMax);
  const taskId = clean(input.taskId, EVENT_LIMITS.idMax);
  const missionId = clean(input.missionId, EVENT_LIMITS.idMax);
  const fingerprint = clean(input.fingerprint, 64) || eventFingerprint({ kind, subsystem, taskId, missionId, reason });
  const severity = EVENT_SEVERITIES.includes(input.severity) ? input.severity : severityForKind(kind);
  const detail = input.detail && typeof input.detail === "object"
    ? JSON.stringify(input.detail).slice(0, EVENT_LIMITS.detailMax)
    : clean(input.detail, EVENT_LIMITS.detailMax);
  const verification = input.verification && typeof input.verification === "object"
    ? JSON.stringify(input.verification).slice(0, EVENT_LIMITS.detailMax)
    : clean(input.verification, 40);

  return {
    ok: true,
    event: {
      // The kind is part of the identity: a notification.raised event deliberately shares its
      // source event's fingerprint, but it must still be its own durable row so alert dedupe can
      // find it on the next cycle.
      eventId: clean(input.eventId, EVENT_LIMITS.idMax) || "evt_" + createHash("sha256")
        .update([kind, subsystem, fingerprint, at].join("|"), "utf8")
        .digest("hex")
        .slice(0, 20) + "_" + Date.parse(at).toString(36),
      at,
      cycleId: clean(input.cycleId, EVENT_LIMITS.idMax),
      kind,
      subsystem,
      severity,
      fingerprint,
      taskId,
      missionId,
      previousState: clean(input.previousState, 60),
      newState: clean(input.newState, 60),
      reason,
      actor: clean(input.actor, EVENT_LIMITS.actorMax),
      recoveryAction: clean(input.recoveryAction, 60),
      verification,
      detail
    }
  };
}

/** Events that must reach the owner (subject to the alerting layer's dedupe, not this module). */
export function isOwnerRelevant(event) {
  if (!event) return false;
  if (event.severity === "critical") return true;
  return event.kind === "approval.requested" || event.kind === "verification.failed" || event.kind === "mission.completed";
}

export function countByKind(events = []) {
  const counts = {};
  for (const event of events) {
    if (!event || !event.kind) continue;
    counts[event.kind] = (counts[event.kind] || 0) + 1;
  }
  return counts;
}
