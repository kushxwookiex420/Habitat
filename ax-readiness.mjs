/**
 * Readiness composition for the owner's phone dashboard.
 *
 * Pure: no I/O, no environment reads, no clock beyond the one injected. Every check copies a fact a
 * different module already reported. A missing fact is `unknown` and can never make the system
 * "ready", so an unconfigured or unreadable service cannot render as healthy.
 */

export const READINESS_STATUS = Object.freeze({
  OK: "ok",
  DEGRADED: "degraded",
  UNAVAILABLE: "unavailable",
  UNKNOWN: "unknown"
});

const STATUSES = new Set(Object.values(READINESS_STATUS));

function check(id, label, status, detail) {
  return { id, label, status: STATUSES.has(status) ? status : READINESS_STATUS.UNKNOWN, detail: detail ? String(detail).slice(0, 240) : null };
}

function objectOrNull(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function num(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

/** Control plane: stopped is not ready, paused is usable but degraded, unreadable is unavailable. */
function controlCheck(controls) {
  const control = objectOrNull(controls);
  if (!control) return check("control", "Execution control", READINESS_STATUS.UNKNOWN, "not reported");
  if (control.ok === false) return check("control", "Execution control", READINESS_STATUS.UNAVAILABLE, control.code || "control_unavailable");
  if (control.state === "stopped") return check("control", "Execution control", READINESS_STATUS.UNAVAILABLE, "emergency stop is active");
  if (control.state === "paused") return check("control", "Execution control", READINESS_STATUS.DEGRADED, "paused by the owner");
  if (control.state === "running") return check("control", "Execution control", READINESS_STATUS.OK, "running");
  return check("control", "Execution control", READINESS_STATUS.UNKNOWN, "state not reported");
}

function storeCheck(id, label, store) {
  const value = objectOrNull(store);
  if (!value) return check(id, label, READINESS_STATUS.UNKNOWN, "not reported");
  if (value.ok === false) return check(id, label, READINESS_STATUS.UNAVAILABLE, value.code || "unavailable");
  return check(id, label, READINESS_STATUS.OK, value.detail || "reachable");
}

function queueCheck(queue) {
  const value = objectOrNull(queue);
  if (!value) return check("queue", "Task queue", READINESS_STATUS.UNKNOWN, "not reported");
  if (value.ok === false) return check("queue", "Task queue", READINESS_STATUS.UNAVAILABLE, value.code || "unreadable");
  if (value.stale === true) return check("queue", "Task queue", READINESS_STATUS.DEGRADED, "eligible work is stale");
  return check("queue", "Task queue", READINESS_STATUS.OK, value.eligible === undefined ? "readable" : String(value.eligible) + " eligible");
}

function workerCheck(presence, staleAfterSeconds) {
  const value = objectOrNull(presence);
  if (!value) return check("worker", "Nexus worker", READINESS_STATUS.UNKNOWN, "not reported");
  const executor = objectOrNull(value.executor);
  if (!executor) return check("worker", "Nexus worker", READINESS_STATUS.UNKNOWN, "executor state not reported");
  if (executor.state === "not_mounted" || executor.state === "unavailable") {
    return check("worker", "Nexus worker", READINESS_STATUS.UNAVAILABLE, executor.reason || executor.state);
  }
  const heartbeat = objectOrNull(value.heartbeat);
  if (!heartbeat || heartbeat.verified !== true) return check("worker", "Nexus worker", READINESS_STATUS.UNAVAILABLE, "no verified heartbeat");
  const age = num(heartbeat.lastHeartbeatAgeSeconds);
  if (age !== null && age > staleAfterSeconds) return check("worker", "Nexus worker", READINESS_STATUS.DEGRADED, "heartbeat stale (" + Math.round(age) + "s)");
  return check("worker", "Nexus worker", READINESS_STATUS.OK, age === null ? "verified" : "heartbeat " + Math.round(age) + "s old");
}

function schedulerCheck(scheduler) {
  const value = objectOrNull(scheduler);
  if (!value) return check("scheduler", "Scheduler", READINESS_STATUS.UNKNOWN, "not reported");
  if (value.ok === false) return check("scheduler", "Scheduler", READINESS_STATUS.UNAVAILABLE, value.code || "scheduler_unavailable");
  if (value.enabled === true && value.stale === true) return check("scheduler", "Scheduler", READINESS_STATUS.DEGRADED, "enabled and stale");
  if (value.enabled === true) return check("scheduler", "Scheduler", READINESS_STATUS.OK, "enabled" + (value.missedTicks ? ", " + value.missedTicks + " missed" : ""));
  return check("scheduler", "Scheduler", READINESS_STATUS.OK, "disabled by the owner");
}

/** A notification-store failure degrades supervision but does not block execution or testing. */
function notificationCheck(notifications) {
  const value = objectOrNull(notifications);
  if (!value) return check("notifications", "Notifications", READINESS_STATUS.UNKNOWN, "not reported");
  if (value.ok === false) return check("notifications", "Notifications", READINESS_STATUS.DEGRADED, value.code || "notification store unavailable");
  return check("notifications", "Notifications", READINESS_STATUS.OK, "reachable");
}

function databaseCheck(database) {
  const value = objectOrNull(database);
  if (!value) return check("database", "D1 persistence", READINESS_STATUS.UNKNOWN, "not reported");
  if (value.ok === false) return check("database", "D1 persistence", READINESS_STATUS.UNAVAILABLE, value.code || "unreachable");
  if (value.identityOk === false) return check("database", "D1 persistence", READINESS_STATUS.UNAVAILABLE, "database identity mismatch");
  return check("database", "D1 persistence", READINESS_STATUS.OK, value.detail || "configured");
}

/**
 * Build the readiness payload.
 *
 * `ready` requires every check to be `ok` or `degraded`: an `unknown` fact is not proof of health,
 * and an `unavailable` fact is a blocker. Each blocker names the check it came from.
 */
export function buildReadiness({
  controls = null,
  presence = null,
  queue = null,
  scheduler = null,
  taskStore = null,
  checkpoints = null,
  notifications = null,
  database = null,
  staleAfterSeconds = 180,
  now = () => new Date().toISOString()
} = {}) {
  const limit = Number.isFinite(Number(staleAfterSeconds)) && Number(staleAfterSeconds) > 0 ? Number(staleAfterSeconds) : 180;
  const checks = [
    controlCheck(controls),
    storeCheck("task_store", "Task store", taskStore),
    queueCheck(queue),
    workerCheck(presence, limit),
    schedulerCheck(scheduler),
    storeCheck("checkpoints", "Checkpoints", checkpoints),
    notificationCheck(notifications),
    databaseCheck(database)
  ];
  const blockers = checks
    .filter(item => item.status === READINESS_STATUS.UNAVAILABLE || item.status === READINESS_STATUS.UNKNOWN)
    .map(item => item.id + ": " + item.status + (item.detail ? " (" + item.detail + ")" : ""));
  return {
    ok: true,
    ready: blockers.length === 0,
    generatedAt: now(),
    checks,
    blockers
  };
}
