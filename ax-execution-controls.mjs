/**
 * Execution control plane.
 *
 * One durable row decides whether the runtime may claim and execute work; one append-only log
 * records who decided what. The control plane owns no task state and no approval state: it reads the
 * task and its approvals handed to it by the caller, so there is exactly one source of truth for
 * each fact.
 *
 * Semantics that the execution path depends on:
 *   - pause blocks *claims* only, so a task already running is never corrupted;
 *   - stopped blocks claims and recovery;
 *   - resume is only valid from paused; leaving stopped requires an explicit, audited reset;
 *   - a control row that cannot be read is a hard failure, never an implicit "running".
 */

import { createHash } from "node:crypto";
import { RISK_CLASSES, canExecuteWithoutApproval, riskClassForTask, requiresApproval } from "./ax-task-risk.mjs";

export const CONTROL_STATES = Object.freeze(["running", "paused", "stopped"]);

/**
 * The one rule every protected entry path shares: work may start only when the durable control plane is
 * readable and says exactly `running`. A missing plane, a thrown read, a failed snapshot, a null state
 * or any state this build does not know is a refusal, never an implied permission. Returns null only
 * for an explicitly readable `running` snapshot.
 *
 * This is exported so a caller cannot re-implement the rule with a slightly wider default. An absent
 * control plane used to be permission to execute; that is the fail-open this function removes.
 */
export async function executionRefusal(controls) {
  if (!controls || typeof controls.snapshot !== "function") {
    return { ok: false, code: "control_unavailable", state: null, error: "The execution control plane is missing, so this work refuses to start." };
  }
  let snapshot;
  try {
    snapshot = await controls.snapshot();
  } catch {
    return { ok: false, code: "control_unavailable", state: null, error: "The execution control plane could not be read, so this work refuses to start." };
  }
  // A state value alone is not proof that the durable read succeeded. Require the affirmative
  // success marker as well as an explicitly allowed state; missing/null/false `ok` must refuse.
  if (!snapshot || typeof snapshot !== "object" || snapshot.ok !== true) {
    return { ok: false, code: snapshot?.code || "control_unavailable", state: null, error: "The execution control state is unreadable, so this work refuses to start." };
  }
  if (snapshot.state === "running") return null;
  if (snapshot.state === "paused") {
    return { ok: false, code: "paused", state: "paused", error: "Execution is paused by the owner; this work will not start." };
  }
  if (snapshot.state === "stopped") {
    return { ok: false, code: "stopped", state: "stopped", error: "Execution is stopped by the owner; this work will not start." };
  }
  return {
    ok: false,
    code: "control_state_unknown",
    state: snapshot.state === undefined ? null : snapshot.state,
    error: "The execution control state is unknown, so this work refuses to start."
  };
}

export const DEFAULT_LIMITS = Object.freeze({
  maxConcurrentTasks: 1,
  maxTaskDurationMs: 120_000,
  maxAttempts: 3,
  retryBackoffMs: 30_000,
  maxQueueSize: 100,
  maxTasksPerTick: 1,
  maxTickDurationMs: 60_000,
  failureThreshold: 5,
  staleWorkerMs: 120_000
});

export const LIMIT_BOUNDS = Object.freeze({
  maxConcurrentTasks: { min: 1, max: 10 },
  maxTaskDurationMs: { min: 1_000, max: 900_000 },
  maxAttempts: { min: 1, max: 10 },
  retryBackoffMs: { min: 0, max: 3_600_000 },
  maxQueueSize: { min: 1, max: 10_000 },
  maxTasksPerTick: { min: 1, max: 10 },
  maxTickDurationMs: { min: 5_000, max: 900_000 },
  failureThreshold: { min: 1, max: 50 },
  staleWorkerMs: { min: 30_000, max: 3_600_000 }
});

export const DEFAULT_SCHEDULER = Object.freeze({
  enabled: false,
  intervalMs: 300_000,
  consecutiveFailures: 0,
  lastRunAt: null,
  lastRunId: null,
  lastOutcome: null
});

const TERMINAL_TASK_STATES = new Set(["done", "failed", "cancelled"]);

function clean(value, max = 200) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function isMissingTableError(error) {
  return /no such table/i.test(String(error?.message || error));
}

function eventIdFor(dedupeKey) {
  return "ctl_" + createHash("sha256").update(String(dedupeKey), "utf8").digest("hex").slice(0, 24);
}

export function defaultControlRow(nowIso) {
  return {
    id: "global",
    state: "paused",
    pausedAt: null,
    pausedBy: null,
    pauseReason: null,
    stoppedAt: null,
    stoppedBy: null,
    stopReason: null,
    limits: { ...DEFAULT_LIMITS },
    scheduler: { ...DEFAULT_SCHEDULER },
    version: 1,
    updatedAt: nowIso
  };
}

function publicView(row) {
  return {
    ok: true,
    state: row.state,
    pausedAt: row.pausedAt,
    pausedBy: row.pausedBy,
    pauseReason: row.pauseReason,
    stoppedAt: row.stoppedAt,
    stoppedBy: row.stoppedBy,
    stopReason: row.stopReason,
    limits: { ...row.limits },
    scheduler: { ...row.scheduler },
    version: row.version,
    updatedAt: row.updatedAt
  };
}

export function validateLimits(patch = {}) {
  const problems = [];
  const applied = {};
  for (const [key, raw] of Object.entries(patch || {})) {
    const bounds = LIMIT_BOUNDS[key];
    if (!bounds) {
      problems.push("unknown limit: " + key);
      continue;
    }
    const value = Number(raw);
    if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) {
      problems.push(key + " must be an integer from " + bounds.min + " to " + bounds.max);
      continue;
    }
    applied[key] = value;
  }
  if (!Object.keys(applied).length && !problems.length) problems.push("no limits supplied");
  return { ok: problems.length === 0, applied, problems };
}

export function createExecutionControls({ repository, now = () => new Date().toISOString(), nowMs = () => Date.now() } = {}) {
  if (!repository || typeof repository.loadSingleton !== "function" || typeof repository.saveSingleton !== "function") {
    throw new Error("Execution controls need a control repository.");
  }

  /** Load the singleton, creating the documented defaults on a first run. */
  async function loadRow({ create = false } = {}) {
    const existing = await repository.loadSingleton();
    if (existing) return existing;
    if (!create) return null;
    const row = defaultControlRow(now());
    const saved = await repository.saveSingleton(row);
    if (saved && saved.ok === false) {
      // Another process won the first write; adopt whatever is durable.
      const raced = await repository.loadSingleton();
      if (raced) return raced;
      throw new Error("control_first_write_failed");
    }
    return row;
  }

  async function persist(row, { expectVersion }) {
    const saved = await repository.saveSingleton(row, { expectVersion });
    if (saved && saved.ok === false) {
      return { ok: false, code: saved.code || "control_conflict", version: saved.version };
    }
    return { ok: true, version: row.version };
  }

  async function audit({ event, actor = "system", subject = null, detail = null, outcome = null, dedupeKey = null } = {}) {
    const name = clean(event, 80);
    if (!name) return { ok: false, code: "event_required" };
    const key = clean(dedupeKey, 160) || [name, clean(actor, 60), clean(subject, 120), clean(outcome, 40), now()].join(":");
    try {
      const result = await repository.appendEvent({
        eventId: eventIdFor(key),
        event: name,
        actor: clean(actor, 80) || "system",
        subject: clean(subject, 160) || null,
        detail: clean(detail, 500) || null,
        outcome: clean(outcome, 60) || null,
        dedupeKey: key,
        createdAt: now()
      });
      return { ok: true, inserted: result?.inserted === true, duplicate: result?.duplicate === true };
    } catch (error) {
      return { ok: false, code: "audit_failed", error: clean(error?.message || error, 160) };
    }
  }

  async function snapshot() {
    try {
      // Observation must never manufacture permission. A missing singleton is uninitialized,
      // not a healthy running control plane. Only an explicit owner transition (resume/reset)
      // may establish the initial running state from the safe paused default.
      const row = await loadRow({ create: false });
      if (!row) {
        return { ok: false, code: "control_uninitialized", state: null };
      }
      if (!CONTROL_STATES.includes(row.state)) {
        return { ok: false, code: "control_state_unknown", state: row.state ?? null };
      }
      return publicView(row);
    } catch (error) {
      return { ok: false, code: "control_unavailable", error: clean(error?.message || error, 160) };
    }
  }

  async function mutate({ change, event, actor, subject = null, detail = null, outcome = null, dedupeKey = null }) {
    let row;
    try {
      row = await loadRow({ create: true });
    } catch (error) {
      return { ok: false, code: "control_unavailable", error: clean(error?.message || error, 160) };
    }
    const decision = change(row);
    if (decision && decision.ok === false) return decision;
    const next = decision.row;
    next.version = Number(row.version || 0) + 1;
    next.updatedAt = now();
    const saved = await persist(next, { expectVersion: row.version });
    if (saved.ok === false) return saved;
    await audit({ event, actor: actor || "owner", subject, detail, outcome, dedupeKey });
    return publicView(next);
  }

  async function pause({ by = "owner", reason = null } = {}) {
    return mutate({
      event: "execution.paused",
      actor: by,
      detail: reason,
      outcome: "paused",
      change(row) {
        if (row.state === "stopped") return { ok: false, code: "stopped", state: row.state };
        if (row.state === "paused") return { ok: true, row: { ...row }, unchanged: true };
        return {
          ok: true,
          row: { ...row, state: "paused", pausedAt: now(), pausedBy: clean(by, 80) || "owner", pauseReason: clean(reason, 200) || null }
        };
      }
    });
  }

  async function resume({ by = "owner" } = {}) {
    return mutate({
      event: "execution.resumed",
      actor: by,
      outcome: "running",
      change(row) {
        if (row.state === "stopped") return { ok: false, code: "stopped_requires_reset", state: row.state };
        if (row.state === "running") return { ok: false, code: "not_paused", state: row.state };
        return {
          ok: true,
          row: { ...row, state: "running", pausedAt: null, pausedBy: null, pauseReason: null }
        };
      }
    });
  }

  async function emergencyStop({ by = "owner", reason = "emergency_stop" } = {}) {
    return mutate({
      event: "execution.stopped",
      actor: by,
      detail: reason,
      outcome: "stopped",
      change(row) {
        if (row.state === "stopped") return { ok: true, row: { ...row }, unchanged: true };
        return {
          ok: true,
          row: {
            ...row,
            state: "stopped",
            stoppedAt: now(),
            stoppedBy: clean(by, 80) || "owner",
            stopReason: clean(reason, 200) || "emergency_stop"
          }
        };
      }
    });
  }

  async function reset({ by = "owner", reason = null } = {}) {
    return mutate({
      event: "execution.reset",
      actor: by,
      detail: reason,
      outcome: "running",
      change(row) {
        if (row.state !== "stopped") return { ok: false, code: "not_stopped", state: row.state };
        return {
          ok: true,
          row: { ...row, state: "running", stoppedAt: null, stoppedBy: null, stopReason: null, pausedAt: null, pausedBy: null, pauseReason: null }
        };
      }
    });
  }

  async function setLimits(patch = {}, { by = "owner" } = {}) {
    const checked = validateLimits(patch);
    if (!checked.ok) return { ok: false, code: "invalid_limits", problems: checked.problems };
    return mutate({
      event: "execution.limits_updated",
      actor: by,
      detail: JSON.stringify(checked.applied),
      outcome: "updated",
      dedupeKey: "limits:" + clean(by, 60) + ":" + JSON.stringify(checked.applied),
      change(row) {
        return { ok: true, row: { ...row, limits: { ...row.limits, ...checked.applied } } };
      }
    });
  }

  /**
   * Scheduler configuration lives in the same control row so the cockpit reads one document. The
   * bounded scheduler validates its own fields; this only persists the merged object and audits it.
   */
  async function setScheduler(patch = {}, { by = "owner", event = "scheduler.configured" } = {}) {
    return mutate({
      event,
      actor: by,
      detail: JSON.stringify(patch),
      outcome: "updated",
      dedupeKey: event + ":" + clean(by, 60) + ":" + JSON.stringify(patch),
      change(row) {
        return { ok: true, row: { ...row, scheduler: { ...row.scheduler, ...patch } } };
      }
    });
  }

  /**
   * May a claim start? Paused/stopped and an exhausted concurrency budget refuse. A saturated queue
   * deliberately does NOT: refusing the claim that drains the queue is a deadlock. The queue cap is
   * enforced at admission (`gateAdmission`) instead.
   */
  async function gateClaim({ queueSize = 0, runningCount = 0 } = {}) {
    let row;
    try {
      row = await loadRow({ create: false });
    } catch (error) {
      return { ok: false, code: "control_unavailable", error: clean(error?.message || error, 160) };
    }
    if (!row) return { ok: false, code: "control_uninitialized", state: null };
    if (!CONTROL_STATES.includes(row.state)) return { ok: false, code: "control_state_unknown", state: row.state ?? null };
    if (row.state === "stopped") return { ok: false, code: "stopped", state: row.state };
    if (row.state === "paused") return { ok: false, code: "paused", state: row.state };
    if (Number(runningCount) >= row.limits.maxConcurrentTasks) {
      return { ok: false, code: "concurrency_limit", state: row.state, runningCount, limit: row.limits.maxConcurrentTasks };
    }
    return { ok: true, code: null, state: row.state, queueSize, limits: { maxConcurrentTasks: row.limits.maxConcurrentTasks, maxQueueSize: row.limits.maxQueueSize } };
  }

  /**
   * May new work be admitted? The queue cap belongs here: refusing an admission bounds the queue,
   * while refusing a claim at the cap would make the queue undrainable. Paused and stopped still
   * accept work so it can wait for the owner; only a saturated or unreadable queue refuses.
   */
  async function gateAdmission({ queueSize = null } = {}) {
    let row;
    try {
      row = await loadRow({ create: false });
    } catch (error) {
      return { ok: false, code: "control_unavailable", error: clean(error?.message || error, 160) };
    }
    if (!row) return { ok: false, code: "control_uninitialized", state: null };
    if (!CONTROL_STATES.includes(row.state)) return { ok: false, code: "control_state_unknown", state: row.state ?? null };
    const size = queueSize === null || queueSize === undefined ? NaN : Number(queueSize);
    if (!Number.isFinite(size)) return { ok: false, code: "queue_state_unavailable", state: row.state };
    if (size >= row.limits.maxQueueSize) {
      return { ok: false, code: "queue_saturated", state: row.state, queueSize: size, limit: row.limits.maxQueueSize };
    }
    return { ok: true, code: null, state: row.state, queueSize: size, limit: row.limits.maxQueueSize };
  }

  /**
   * May this task run? Pause deliberately does not block an already-claimed task; only a stop does.
   * Consequential and destructive work needs a granted approval from the task's own approval list.
   */
  async function gateTask({ task = {}, approvals = null } = {}) {
    let row;
    try {
      row = await loadRow({ create: false });
    } catch (error) {
      return { ok: false, code: "control_unavailable", riskClass: riskClassForTask(task), requiresApproval: false };
    }
    const decision = canExecuteWithoutApproval(task, { approvals });
    if (!row) return { ok: false, code: "control_uninitialized", state: null, riskClass: riskClassForTask(task), requiresApproval: false };
    if (!CONTROL_STATES.includes(row.state)) {
      return { ok: false, code: "control_state_unknown", state: row.state ?? null, riskClass: decision.riskClass, requiresApproval: decision.requiresApproval };
    }
    if (row.state === "stopped") {
      return { ok: false, code: "stopped", state: row.state, riskClass: decision.riskClass, requiresApproval: decision.requiresApproval };
    }
    if (!decision.ok) {
      return { ok: false, code: decision.code, state: row.state, riskClass: decision.riskClass, requiresApproval: decision.requiresApproval };
    }
    return { ok: true, code: null, state: row.state, riskClass: decision.riskClass, requiresApproval: decision.requiresApproval, approvalState: decision.approvalState ?? null };
  }

  /**
   * A failed safety invariant stops execution. Only an explicit `false` is a failure: an unknown
   * fact was not evaluated, and is reported as such by the caller, not silently treated as healthy.
   */
  async function evaluateInvariants(facts = {}) {
    const failures = [];
    for (const key of ["databaseIdentityOk", "schemaOk", "checkpointOk", "workerOwnershipOk"]) {
      if (facts[key] === false) failures.push(key);
    }
    if (!failures.length) return { ok: true, failures, state: null };
    const stopped = await emergencyStop({ by: "invariant-guard", reason: "invariant_failed:" + failures.join(",") });
    return {
      ok: false,
      code: "invariant_failed",
      failures,
      state: stopped.state || "stopped",
      stop: stopped
    };
  }

  /** Bounded execution time for one attempt. */
  function withinTaskDuration(startedAt, { limitMs = null } = {}) {
    const started = Date.parse(String(startedAt || ""));
    if (!Number.isFinite(started)) return { ok: false, code: "invalid_start", elapsedMs: null };
    const elapsed = Math.max(0, nowMs() - started);
    const limit = Number(limitMs || DEFAULT_LIMITS.maxTaskDurationMs);
    return { ok: elapsed <= limit, code: elapsed <= limit ? null : "duration_exceeded", elapsedMs: elapsed, limitMs: limit };
  }

  /** Retry budget and backoff for a task that failed or lost its lease. */
  function retryDecision({ attempts = 0, limits = DEFAULT_LIMITS } = {}) {
    const used = Number(attempts) || 0;
    const max = Number(limits.maxAttempts || DEFAULT_LIMITS.maxAttempts);
    if (used >= max) return { allowed: false, code: "retry_exhausted", attempts: used, maxAttempts: max, nextDelayMs: null };
    return { allowed: true, code: null, attempts: used, maxAttempts: max, nextDelayMs: Number(limits.retryBackoffMs || 0) };
  }

  /** A worker whose heartbeat is older than the limit is stale, not healthy. */
  function staleWorkerDecision({ heartbeatAt = null, limits = DEFAULT_LIMITS } = {}) {
    const beat = Date.parse(String(heartbeatAt || ""));
    if (!Number.isFinite(beat)) return { stale: true, code: "heartbeat_missing", ageMs: null };
    const age = Math.max(0, nowMs() - beat);
    const limit = Number(limits.staleWorkerMs || DEFAULT_LIMITS.staleWorkerMs);
    return { stale: age > limit, code: age > limit ? "worker_stale" : null, ageMs: age, limitMs: limit };
  }

  /**
   * Cancellation intent. The caller applies it through the real task engine, because only the engine
   * may transition a task; this only says whether the request is meaningful and records it.
   */
  async function requestCancel({ task = {}, by = "owner", reason = null } = {}) {
    const status = clean(task?.status, 40);
    if (TERMINAL_TASK_STATES.has(status)) return { ok: false, code: "already_terminal", status };
    await audit({
      event: "task.cancel_requested",
      actor: by,
      subject: clean(task?.id, 160) || null,
      detail: reason,
      outcome: "requested",
      dedupeKey: "cancel:" + clean(task?.id, 120) + ":" + clean(reason, 60)
    });
    return { ok: true, code: null, taskId: clean(task?.id, 160) || null, status };
  }

  async function events({ limit = 50 } = {}) {
    try {
      const rows = await repository.listEvents({ limit });
      return { ok: true, events: Array.isArray(rows) ? rows : [] };
    } catch (error) {
      return { ok: false, code: "audit_unavailable", events: [] };
    }
  }

  /** Create the additive control tables if they are absent. Safe to call on every tick. */
  async function initialize() {
    if (typeof repository.initialize !== "function") return { ok: true, skipped: true };
    try {
      const result = await repository.initialize();
      return { ok: true, ...(result || {}) };
    } catch (error) {
      return { ok: false, code: isMissingTableError(error) ? "control_schema_unavailable" : "control_schema_failed", error: clean(error?.message || error, 160) };
    }
  }

  return Object.freeze({
    initialize,
    snapshot,
    pause,
    resume,
    emergencyStop,
    reset,
    setLimits,
    setScheduler,
    gateClaim,
    gateAdmission,
    gateTask,
    evaluateInvariants,
    withinTaskDuration,
    retryDecision,
    staleWorkerDecision,
    requestCancel,
    audit,
    events
  });
}

export { RISK_CLASSES, requiresApproval, riskClassForTask };
