/**
 * Exception and notification layer.
 *
 * `detectExceptions` is a pure projection of facts the caller already read. It never touches a store,
 * so it cannot invent a fact and cannot disagree with the status endpoints: a value that is missing is
 * reported as `unknown` by being omitted, never as healthy. `recordExceptions` writes the detections
 * through the real notification service (`ax-notifications.mjs`), which is idempotent on the dedupe
 * key, so a repeated tick cannot flood the owner with the same exception twice.
 *
 * Delivery is in-cockpit only. The notification service has no push, SMS or email transport
 * configured here, and nothing in this module claims one exists.
 */

export const EXCEPTION_KINDS = Object.freeze([
  "task_failed",
  "retry_exhausted",
  "scheduler_stale",
  "worker_crashed",
  "recovery_event",
  "approval_requested",
  "emergency_stop",
  "queue_saturated",
  "integration_failure"
]);

export const EXCEPTION_SEVERITIES = Object.freeze(["info", "warning", "critical"]);

/**
 * Notification types used for each exception. These extend the documented set in
 * `ax-notifications.mjs`; the service validates the `group.name` pattern, which every value below
 * satisfies, so no change to the notification module is required.
 */
export const EXCEPTION_NOTIFICATION_TYPE = Object.freeze({
  task_failed: "task.failed",
  retry_exhausted: "task.retry_exhausted",
  scheduler_stale: "system.scheduler_stale",
  worker_crashed: "system.worker_crashed",
  recovery_event: "system.recovery",
  approval_requested: "task.approval_required",
  emergency_stop: "system.emergency_stop",
  queue_saturated: "system.queue_saturated",
  integration_failure: "system.integration_failure"
});

const DEFAULTS = Object.freeze({
  staleWorkerMs: 120_000,
  schedulerStaleAfterMs: 600_000,
  maxItems: 20,
  titleMax: 80,
  detailMax: 240
});

function clean(value, max = 200) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

function num(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function ageMs(fromIso, atMs) {
  const parsed = Date.parse(String(fromIso || ""));
  return Number.isFinite(parsed) ? Math.max(0, atMs - parsed) : null;
}

function componentsOf(status) {
  if (!status || typeof status !== "object") return null;
  if (status.components && typeof status.components === "object") return status.components;
  return status;
}

/**
 * @param {object} facts
 * @param {object} [facts.status]     /system/status payload or its `components`
 * @param {object} [facts.queue]      queue health: { eligible, blocked, workingRows, exhausted }
 * @param {object} [facts.controls]   control snapshot: { state, stoppedAt, limits }
 * @param {object|Array} [facts.tickRuns] latest run or a recent list
 * @param {object|Array} [facts.approvals] { pending } or the pending list
 * @param {number} [facts.nowMs]
 */
export function detectExceptions(facts = {}) {
  const at = num(facts.nowMs) ?? Date.now();
  const found = [];
  const seen = new Set();

  function push(kind, severity, dedupeKey, title, detail, action) {
    if (!EXCEPTION_KINDS.includes(kind)) return;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    found.push({
      kind,
      severity: EXCEPTION_SEVERITIES.includes(severity) ? severity : "warning",
      dedupeKey: clean(dedupeKey, 200),
      title: clean(title, DEFAULTS.titleMax),
      detail: clean(detail, DEFAULTS.detailMax),
      action: clean(action, 160)
    });
  }

  const components = componentsOf(facts.status);
  const controls = facts.controls && typeof facts.controls === "object" ? facts.controls : null;
  const limits = controls?.limits || {};
  const staleWorkerMs = num(limits.staleWorkerMs) ?? DEFAULTS.staleWorkerMs;

  // ---------------------------------------------------------------- tasks
  if (components) {
    const tasks = components.tasks && typeof components.tasks === "object" ? components.tasks : null;
    const failed = num(tasks?.failed);
    if (failed !== null && failed > 0) {
      push(
        "task_failed",
        "critical",
        "task.failed:ledger:" + failed,
        failed + " failed task(s)",
        "The command task ledger reports " + failed + " failed task(s). Failed work is terminal and is never retried automatically.",
        "Inspect the failed task, then retry only after the cause is understood."
      );
    }
    const retried = num(tasks?.retrying) ?? num(tasks?.exhausted);
    if (retried !== null && retried > 0) {
      push(
        "retry_exhausted",
        "warning",
        "task.retry_exhausted:ledger:" + retried,
        retried + " task(s) exhausted retries",
        "A task reached its attempt ceiling. The worker will not claim it again.",
        "Read the failure reason before granting a new attempt."
      );
    }
  }

  // ---------------------------------------------------------------- queue
  const queue = facts.queue && typeof facts.queue === "object" ? facts.queue : null;
  if (queue) {
    const exhausted = num(queue.exhausted);
    if (exhausted !== null && exhausted > 0) {
      push(
        "retry_exhausted",
        "warning",
        "task.retry_exhausted:queue:" + exhausted,
        exhausted + " task(s) at the retry ceiling",
        "Queue health reports " + exhausted + " task(s) that cannot be claimed again.",
        "Review them before adding new work."
      );
    }
    const eligible = num(queue.eligible) ?? 0;
    const blocked = num(queue.blocked) ?? 0;
    const maxQueueSize = num(limits.maxQueueSize) ?? 100;
    if (eligible + blocked >= maxQueueSize && maxQueueSize > 0) {
      push(
        "queue_saturated",
        "warning",
        "queue.saturated:" + maxQueueSize,
        "Queue at its size limit",
        "The queue holds " + (eligible + blocked) + " of " + maxQueueSize + " allowed task(s); new admissions will be refused.",
        "Drain or cancel work before admitting more."
      );
    }
  }

  // ---------------------------------------------------------------- scheduler
  const scheduler = components?.scheduler && typeof components.scheduler === "object" ? components.scheduler : null;
  if (scheduler) {
    const schedulerStale = scheduler.stale === true || scheduler.state === "stale";
    if (schedulerStale) {
      push(
        "scheduler_stale",
        "warning",
        "scheduler.stale:" + (clean(scheduler.lastRunAt, 40) || "never"),
        "Scheduler is stale",
        "Last scheduler run " +
          (scheduler.lastRunAt ? "at " + scheduler.lastRunAt : "was never recorded") +
          (num(scheduler.missedTicks) !== null ? "; " + num(scheduler.missedTicks) + " missed tick(s)" : "") +
          ".",
        "Confirm the scheduler is intentionally off before treating this as a fault."
      );
    }
  }

  // ---------------------------------------------------------------- workers
  if (components?.workers && typeof components.workers === "object") {
    const items = Array.isArray(components.workers.items) ? components.workers.items : [];
    for (const worker of items) {
      if (!worker || typeof worker !== "object") continue;
      const state = clean(worker.state, 20);
      if (state !== "executing" && state !== "running") continue;
      const age = ageMs(worker.heartbeatAt || worker.lastHeartbeatAt, at);
      if (age === null || age <= staleWorkerMs) continue;
      const id = clean(worker.heartbeatId || worker.id || worker.workerId, 60) || "unknown";
      push(
        "worker_crashed",
        "critical",
        "worker.crashed:" + id,
        "Worker stopped heartbeating",
        "Worker " + id + " last reported " + Math.round(age / 1000) + "s ago while marked " + state + ".",
        "Its leased task becomes recoverable when the lease expires; no manual edit is needed."
      );
    }
  }

  // ---------------------------------------------------------------- recovery
  const runs = Array.isArray(facts.tickRuns)
    ? facts.tickRuns
    : facts.tickRuns && typeof facts.tickRuns === "object" ? [facts.tickRuns] : [];
  const interruptedRunIds = new Set();
  for (const run of runs.slice(0, 10)) {
    if (!run || typeof run !== "object") continue;
    if (run.outcome !== "interrupted" && run.outcome !== "incomplete") continue;
    const id = clean(run.runId, 120) || "unknown";
    interruptedRunIds.add(id);
    push(
      "recovery_event",
      "warning",
      "recovery." + run.outcome + ":" + id,
      run.outcome === "interrupted" ? "Tick was interrupted" : "Tick closed incomplete",
      "Tick " + id + (run.finishedAt ? " was closed as " + run.outcome + " at " + run.finishedAt : " never closed") + ".",
      "The next tick reaps it and requeues any expired lease; no manual edit is needed."
    );
  }
  const recovery = components?.recovery && typeof components.recovery === "object" ? components.recovery : null;
  if (recovery && (recovery.state === "degraded" || recovery.lastRun?.outcome === "interrupted")) {
    const id = clean(recovery.lastRun?.runId, 120) || "latest";
    // The ledger event above is the specific fact; the projection would only repeat it.
    if (!interruptedRunIds.has(id)) {
      push(
        "recovery_event",
        "warning",
        "recovery.status:" + recovery.state + ":" + id,
        "Recovery needs attention",
        "Recovery status is " + clean(recovery.state, 40) + " (last run " + id + (recovery.lastRun?.outcome ? " " + recovery.lastRun.outcome : "") + ").",
        "Open recovery history and confirm the interrupted work was requeued."
      );
    }
  }

  // ---------------------------------------------------------------- approvals
  const approvals = facts.approvals;
  const pendingApprovals = Array.isArray(approvals)
    ? approvals.length
    : num(approvals?.pending) ?? num(components?.approvals?.pending);
  if (pendingApprovals !== null && pendingApprovals > 0) {
    push(
      "approval_requested",
      "warning",
      "approval.pending:" + pendingApprovals,
      pendingApprovals + " approval(s) waiting",
      "Consequential actions stay blocked until the owner decides them.",
      "Approve or deny from the cockpit; an expired request can never be consumed."
    );
  }

  // ---------------------------------------------------------------- controls
  if (controls) {
    if (controls.state === "stopped") {
      push(
        "emergency_stop",
        "critical",
        "control.stopped:" + (clean(controls.stoppedAt, 40) || "unknown"),
        "Execution is stopped",
        "An emergency stop is in force" + (controls.stopReason ? ": " + clean(controls.stopReason, 120) : "."),
        "Nothing will be claimed. Reset only after the cause is understood."
      );
    } else if (controls.state === "paused") {
      push(
        "emergency_stop",
        "info",
        "control.paused:" + (clean(controls.pausedAt, 40) || "unknown"),
        "Execution is paused",
        "New claims are blocked; work already running is allowed to finish.",
        "Resume when you are ready to accept new work."
      );
    }
  }

  // ---------------------------------------------------------------- integrations
  const integrations = Array.isArray(components?.integrations)
    ? components.integrations
    : Array.isArray(facts.integrations) ? facts.integrations : [];
  for (const integration of integrations.slice(0, 10)) {
    if (!integration || typeof integration !== "object") continue;
    if (integration.ok !== false) continue;
    const id = clean(integration.id, 60) || "integration";
    push(
      "integration_failure",
      "warning",
      "integration.failed:" + id,
      "Integration unavailable: " + id,
      clean(integration.detail, 160) || "The integration reported a failure.",
      "Nothing was sent. Fix the configuration before retrying."
    );
  }
  const routes = components?.api?.routes && typeof components.api.routes === "object" ? components.api.routes : null;
  if (routes) {
    const missing = Object.entries(routes).filter(([, mounted]) => mounted === false).map(([name]) => name);
    if (missing.length) {
      push(
        "integration_failure",
        "warning",
        "integration.routes:" + missing.join(","),
        "Route(s) not mounted",
        "This process reports " + missing.join(", ") + " as not mounted.",
        "A missing route is reported, never assumed; check the deployment configuration."
      );
    }
  }

  return found.slice(0, DEFAULTS.maxItems);
}

/**
 * Record detections through the notification service. Idempotent by dedupe key: the service derives
 * the notification id from it, so a replayed exception returns `created: false`.
 */
export async function recordExceptions({ notifications = null, detections = [], project = "habitat" } = {}) {
  const items = Array.isArray(detections) ? detections : [];
  if (!notifications || typeof notifications.record !== "function") {
    return { ok: false, code: "notifications_not_configured", created: 0, duplicates: 0, failed: items.length, results: [] };
  }
  let created = 0;
  let duplicates = 0;
  let failed = 0;
  const results = [];
  for (const detection of items) {
    const type = EXCEPTION_NOTIFICATION_TYPE[detection?.kind];
    if (!type) {
      failed += 1;
      results.push({ kind: detection?.kind || null, ok: false, code: "unknown_exception_kind" });
      continue;
    }
    let outcome;
    try {
      outcome = await notifications.record({
        project,
        type,
        severity: detection.severity,
        title: detection.title,
        body: detection.detail,
        dedupeKey: detection.dedupeKey
      });
    } catch {
      outcome = { ok: false, code: "notification_record_threw" };
    }
    if (!outcome || outcome.ok === false) {
      failed += 1;
      results.push({ kind: detection.kind, ok: false, code: outcome?.code || "notification_failed" });
      continue;
    }
    if (outcome.created) created += 1;
    else duplicates += 1;
    results.push({ kind: detection.kind, ok: true, created: Boolean(outcome.created), id: outcome.notification?.id || null });
  }
  return { ok: failed === 0, created, duplicates, failed, results };
}
