/**
 * Owner cockpit payload composition.
 *
 * This module is pure: it performs no I/O, reads no environment variable and never invents a value.
 * Every field is copied from an input that some other module already owns — the system status
 * collector, the execution-control plane, the bounded scheduler, the task queue and the audit log.
 * An input that is missing stays null ("unknown"), so an unconfigured or unavailable subsystem can
 * never render as healthy.
 *
 * The cockpit therefore has exactly one source of truth per concept, and a second implementation of
 * task, approval or scheduler state is impossible by construction.
 */

export const COCKPIT_VERSION = 1;

const TASK_COUNT_KEYS = Object.freeze(["total", "queued", "claimed", "running", "completed", "failed", "blocked", "other"]);

function objectOrNull(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function copyList(value, limit = 25) {
  return Array.isArray(value) ? value.slice(0, Math.max(0, limit)) : [];
}

function numberOrNull(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

/**
 * Copy the status collector's task counts without re-deriving them. `null` means "not reported",
 * which is different from zero and must stay distinguishable in the UI.
 */
export function summarizeTaskCounts(components = null) {
  const tasks = objectOrNull(objectOrNull(components)?.tasks);
  if (!tasks) return null;
  const out = {};
  for (const key of TASK_COUNT_KEYS) out[key] = numberOrNull(tasks[key]);
  return out;
}

/**
 * Copy the mission runtime's last delivery reconciliation. It is a bounded summary, never re-derived,
 * and `null` means "no pass observed" rather than "clear".
 */
export function summarizeDeliveryRecovery(value) {
  const model = objectOrNull(value);
  if (!model) return null;
  return {
    state: model.state ?? null,
    at: model.at ?? null,
    scanned: numberOrNull(model.scanned),
    advanced: numberOrNull(model.advanced),
    failedMissions: numberOrNull(model.failedMissions),
    deferred: numberOrNull(model.deferred),
    findings: copyList(model.findings, 10)
  };
}

function summarizeAutonomy(value) {
  const model = objectOrNull(value);
  if (!model) return null;
  return {
    version: numberOrNull(model.version),
    generatedAt: model.generatedAt ?? null,
    overall: model.overall ?? null,
    // Only the model's own booleans are copied. The cockpit never re-derives operational state.
    operational: model.operational === true,
    verified: model.verified === true,
    ownerActionRequired: model.ownerActionRequired === true,
    blockers: copyList(model.blockers, 25),
    subsystems: copyList(model.subsystems, 25).map(item => ({
      id: item?.id ?? null,
      label: item?.label ?? null,
      state: item?.state ?? null,
      operational: item?.operational === true,
      configured: item?.configured === true,
      mounted: item?.mounted === true,
      running: item?.running === true,
      requiresOwner: item?.requiresOwner === true,
      reason: item?.reason ?? null,
      evidence: objectOrNull(item?.evidence),
      verification: item?.verification
        ? { verifierId: item.verification.verifierId ?? null, evidenceDigest: item.verification.evidenceDigest ?? null }
        : null
    })),
    loop: objectOrNull(model.loop)
  };
}

function coreFrom(status) {
  const components = objectOrNull(status?.components) || {};
  return {
    // These are the collector's own words. `unknown` is used only when the collector did not report
    // the section at all, never as a substitute for a reported failure.
    backend: objectOrNull(components.backend)?.state ?? null,
    brain: objectOrNull(components.brain)?.state ?? null,
    nexus: objectOrNull(objectOrNull(components.workers)?.execution) ?? null,
    environment: objectOrNull(components.environment) ?? null
  };
}

/**
 * Build the single cockpit payload.
 *
 * @param {object} input
 * @param {object|null} input.status      output of the system status collector
 * @param {object|null} input.controls    output of controls.snapshot()
 * @param {object|null} input.scheduler   output of scheduler.status()
 * @param {object|null} input.queue       queue health ({ eligible, blocked, stale, ... })
 * @param {object|null} input.approvals   pending approval list or summary from the approval owner
 * @param {Array}      [input.events]     audit tail
 * @param {Array}      [input.exceptions] detected exceptions
 * @param {Array}      [input.failures]   bounded recent failures reported by the task owner
 * @param {Array}      [input.workloads]  business-workload readiness from ax-workloads.mjs
 * @param {object}     [input.autonomy]   authoritative output of ax-autonomy-status.mjs
 * @param {string}     [input.now]        caller-supplied timestamp
 */
export function normalizeCockpitRecovery(value) {
  const recovery = objectOrNull(value);
  if (!recovery) return null;
  // `ok` is a success claim, not a read claim. Only an observed recovery may carry it; a failed,
  // interrupted, running or unverified row must not appear to the owner as a successful recovery.
  const observed = recovery.state === "observed";
  return {
    ...recovery,
    ok: observed && recovery.ok !== false,
    lastSuccessfulRunAt: observed ? recovery.lastSuccessfulRunAt ?? null : null
  };
}

export function buildCockpitPayload({
  status = null,
  controls = null,
  scheduler = null,
  queue = null,
  approvals = null,
  events = [],
  exceptions = [],
  failures = [],
  workloads = [],
  autonomy = null,
  operational = null,
  now = null
} = {}) {
  const statusObject = objectOrNull(status);
  const components = objectOrNull(statusObject?.components) || {};
  const control = objectOrNull(controls);
  const schedule = objectOrNull(scheduler) || objectOrNull(components.scheduler);
  const taskCounts = summarizeTaskCounts(components);

  return {
    // A cockpit is only "ok" when the status collector answered. Composition itself never fails.
    ok: Boolean(statusObject),
    version: COCKPIT_VERSION,
    generatedAt: now ?? statusObject?.generatedAt ?? null,
    commit: statusObject?.commit ?? null,
    core: statusObject ? coreFrom(statusObject) : null,
    scheduler: schedule,
    workers: objectOrNull(components.workers),
    queue: objectOrNull(queue),
    tasks: taskCounts
      ? { running: taskCounts.running, completed: taskCounts.completed, failed: taskCounts.failed, queued: taskCounts.queued, total: taskCounts.total }
      : null,
    recovery: normalizeCockpitRecovery(components.recovery),
    // The explicit mission-delivery condition: a stranded advancement or a reconciled permanent
    // failure is visible in the cockpit itself, not only in the scheduler ledger it came from.
    delivery: summarizeDeliveryRecovery(objectOrNull(components.missions)?.deliveryRecovery),
    operational: objectOrNull(operational),
    approvals: objectOrNull(approvals) || (Array.isArray(approvals) ? { pending: approvals, count: approvals.length } : null),
    events: copyList(events, 25),
    exceptions: copyList(exceptions, 25),
    failures: copyList(failures, 10),
    workloads: copyList(workloads, 20),
    // One authoritative status model. Null means it was not supplied; it is never synthesized here.
    autonomy: summarizeAutonomy(autonomy),
    controls: {
      state: control?.state ?? null,
      limits: objectOrNull(control?.limits),
      pausedAt: control?.pausedAt ?? null,
      pauseReason: control?.pauseReason ?? null,
      stoppedAt: control?.stoppedAt ?? null,
      stopReason: control?.stopReason ?? null,
      version: numberOrNull(control?.version),
      schedulerEnabled: typeof schedule?.enabled === "boolean" ? schedule.enabled : null
    }
  };
}

/** Sections that the cockpit requires before it can claim to show real state. */
export function missingCockpitInputs(payload = {}) {
  const missing = [];
  if (!payload.ok) missing.push("status");
  if (!payload.scheduler) missing.push("scheduler");
  if (!payload.controls || payload.controls.state === null) missing.push("controls");
  if (!payload.queue) missing.push("queue");
  return missing;
}
