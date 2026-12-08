/**
 * The autonomous supervisor.
 *
 * One pass of this service answers the owner's real question — "is anything wrong that I need to
 * act on?" — from durable observations instead of from logs, and it writes down why it decided what
 * it decided. It is deliberately not a daemon: a pass is a single bounded function, so a free
 * 512 MB instance can run it from the existing scheduler tick or an authenticated call without a
 * second polling loop competing with task execution.
 *
 * Safety properties, in order of importance:
 *   1. Observe-only is the default. At autonomy level 0 the service computes what it WOULD do and
 *      records it, but performs no recovery.
 *   2. An action must be allowlisted by name AND permitted by the level AND produced by a safe
 *      decision. Three independent refusals, not one.
 *   3. A recovery never guesses. No checkpoint, an unverified checkpoint, an unknown phase or an
 *      adapter that may have had an external side effect all end in 'recovery_required'.
 *   4. The supervisor cannot raise its own permissions. Raising the level requires the owner
 *      credential; anything else may only lower it.
 *   5. Nothing here creates tasks, missions or approvals, and nothing spends.
 */

import { createHash } from "node:crypto";
import { evaluateSubsystemHealth } from "./ax-subsystem-health.mjs";
import { classifyFailure, decideRecovery, nextRetry } from "./ax-recovery-engine.mjs";
import { buildEvent, isOwnerRelevant, severityForKind } from "./ax-operational-events.mjs";

export const AUTONOMY_LEVELS = Object.freeze([
  { level: 0, name: "OBSERVE", allowsRecovery: false, allowsExecution: false, description: "Monitor and report only." },
  { level: 1, name: "SAFE_RECOVERY", allowsRecovery: true, allowsExecution: false, description: "Reclaim expired leases and resume verified work." },
  { level: 2, name: "APPROVED_EXECUTION", allowsRecovery: true, allowsExecution: true, description: "Execute authorized tasks within their permissions." },
  { level: 3, name: "SUPERVISED_AUTONOMY", allowsRecovery: true, allowsExecution: true, description: "Manage eligible missions and continue work without constant intervention." },
  { level: 4, name: "EXPANDED_AUTONOMY", allowsRecovery: true, allowsExecution: true, description: "Reserved for demonstrated reliability at the lower levels." }
]);

export const AUTONOMY_LEVEL_NAMES = Object.freeze(
  AUTONOMY_LEVELS.reduce((names, entry) => ({ ...names, [entry.level]: entry.name }), {})
);

/** The only recovery actions this module can ever perform, and they must be allowlisted by name. */
export const RECOVERY_ACTIONS = Object.freeze(["requeue_expired_lease", "resume_from_checkpoint"]);

export const SUPERVISOR_LIMITS = Object.freeze({
  cycleLeaseMs: 5 * 60 * 1000,
  stallMs: 15 * 60 * 1000,
  alertCooldownMs: 15 * 60 * 1000,
  taskListLimit: 100,
  eventLimit: 25,
  cycleFreshMs: 10 * 60 * 1000
});

const TERMINAL = new Set(["completed", "failed", "cancelled", "done", "blocked"]);
const ACTIVE = new Set(["working", "running", "claimed"]);

export function validateAutonomyLevel(value) {
  const level = Number(value);
  if (!Number.isInteger(level) || level < 0 || level > 4) {
    return { ok: false, code: "invalid_autonomy_level", error: "Autonomy level must be an integer from 0 to 4." };
  }
  return { ok: true, level };
}

export function autonomyName(level) {
  return AUTONOMY_LEVEL_NAMES[Number(level)] || "UNKNOWN";
}

/**
 * Conservative adapter policy: an adapter that is not provably read-only is treated as one that may
 * have had an external side effect, which makes its task unrecoverable automatically. Being wrong in
 * this direction leaves work for the owner; being wrong in the other direction repeats a purchase.
 */
export function defaultAdapterPolicy(adapter) {
  const name = String(adapter || "").trim();
  if (!name) return { known: false, sideEffects: true };
  const readOnly = name === "repo.inspect" || name === "task.inspect" || name === "runtime.health" ||
    name.startsWith("workload.") || name.startsWith("repo.");
  return { known: readOnly, sideEffects: !readOnly };
}

function iso(value) {
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function num(value, fallback = null) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function detailOf(value) {
  if (!value) return null;
  if (typeof value === "object") return value;
  try { return JSON.parse(String(value)); } catch { return null; }
}

function stableFingerprint(prefix, ...parts) {
  return prefix + createHash("sha256").update(parts.map(part => String(part ?? "-")).join("|"), "utf8").digest("hex").slice(0, 32);
}

/**
 * Map the service's existing /system/status output onto the health evaluator's input. Reusing that
 * collector means the supervisor cannot disagree with the surface the owner already reads.
 */
export function signalsFromSystemStatus(status = {}, extras = {}) {
  const body = status && typeof status === "object" ? status : {};
  const components = body.components || {};
  const routes = components.api?.routes || {};
  const tasks = components.tasks || {};
  const workers = components.workers || {};
  const state = components.scheduler || {};

  return {
    api: { checked: true, reachable: body.ok === true, httpStatus: body.ok === true ? 200 : 503, latencyMs: extras.apiLatencyMs ?? null },
    database: {
      configured: components.storage ? components.storage.state !== "unconfigured" : null,
      ready: components.storage ? components.storage.state === "ready" : null,
      error: null
    },
    schema: extras.schema || { checked: false, missing: [] },
    gateway: components.gateway
      ? { enabled: components.gateway.enabled === true, repository: components.gateway.repository === true, lastError: null }
      : null,
    nexus: {
      runtimeEnabled: state.executorEnabled === true,
      workerMounted: routes.nexusRuntime === true,
      liveWorkers: num(workers.live, 0),
      lastHeartbeatAt: workers.lastHeartbeatAt || state.lastRunAt || null
    },
    queue: {
      total: num(tasks.total, 0),
      queued: num(tasks.queued, 0),
      stalled: extras.stalled ?? null,
      oldestQueuedAt: extras.oldestQueuedAt ?? null
    },
    heartbeat: components.heartbeat
      ? { configured: components.heartbeat.enabled === true, lastBeatAt: components.heartbeat.lastHeartbeatAt || null, ageMs: extras.heartbeatAgeMs ?? null }
      : null,
    leases: extras.leases || { checked: false, expired: 0 },
    missions: components.missions
      ? {
        enabled: components.missions.enabled === true,
        active: num(components.missions.counts?.active, 0),
        failed: num(components.missions.counts?.failed, 0),
        lastRunAt: components.missions.lastRunAt || null
      }
      : null,
    scheduler: {
      enabled: state.enabled === true,
      lastRunAt: state.lastRunAt || null,
      fresh: state.fresh === true,
      missedTicks: num(state.missedTicks, 0)
    },
    android: components.device
      ? {
        paired: num(components.device.paired, 0),
        recentlySeen: components.device.recentlySeen === true,
        lastSeenAt: components.device.lastSeenAt || null
      }
      : null,
    integration: components.mcpEvents
      ? { mcpEventsEnabled: components.mcpEvents.enabled === true, channels: extras.channels || [] }
      : null,
    approvals: extras.approvals || { pending: 0, oldestAt: null },
    controls: extras.controls || { state: null }
  };
}

export function createSupervisorService({
  repository = null,
  collectSignals = null,
  // Mission 071: authoritative durable rows (missions, leases, workers, approvals, scheduler,
  // bridge). These override optional status placeholders instead of being merged over by them.
  collectOperational = null,
  leaseRecovery = null,
  verifyRecovery = null,
  listTasks = null,
  controls = null,
  notify = null,
  applyRecovery = null,
  allowedActions = [],
  adapterPolicy = defaultAdapterPolicy,
  now = () => new Date(),
  log = console,
  limits = {}
} = {}) {
  const bounds = { ...SUPERVISOR_LIMITS, ...limits };
  const allowed = new Set((Array.isArray(allowedActions) ? allowedActions : []).filter(action => RECOVERY_ACTIONS.includes(action)));

  function requireRepository() {
    if (!repository) return { ok: false, code: "supervisor_store_unavailable" };
    return null;
  }

  async function currentState() {
    const missing = requireRepository();
    if (missing) return { ok: false, ...missing, autonomyLevel: 0, autonomyName: "OBSERVE", persisted: false };
    try {
      const state = await repository.getState();
      return { ok: true, ...state, autonomyName: autonomyName(state.autonomyLevel) };
    } catch (error) {
      log.error?.("SUPERVISOR_STATE_READ_FAILED", String(error?.message || error).slice(0, 160));
      return { ok: false, code: "state_unreadable", autonomyLevel: 0, autonomyName: "OBSERVE", persisted: false };
    }
  }

  async function setAutonomyLevel({ level, by = "ax" } = {}) {
    const checked = validateAutonomyLevel(level);
    if (!checked.ok) return checked;
    const missing = requireRepository();
    if (missing) return missing;
    const current = await currentState();
    const owner = String(by || "").toLowerCase() === "owner";
    // Permission may only ever go down without the owner credential.
    if (checked.level > current.autonomyLevel && !owner) {
      return { ok: false, code: "owner_required_for_raise", current: current.autonomyLevel, requested: checked.level };
    }
    if (checked.level >= 2 && !owner) {
      return { ok: false, code: "owner_required_for_execution_level", current: current.autonomyLevel, requested: checked.level };
    }
    const outcome = await repository.setAutonomyLevel({ level: checked.level, by: owner ? "owner" : "ax", at: now().toISOString() });
    await writeEvent(buildEvent({
      kind: "autonomy.changed",
      subsystem: "supervisor",
      previousState: autonomyName(current.autonomyLevel),
      newState: autonomyName(checked.level),
      reason: "owner_set_autonomy_level",
      actor: owner ? "owner" : "ax",
      at: now().toISOString()
    }).event);
    return { ok: true, previous: current.autonomyLevel, level: checked.level, name: autonomyName(checked.level), state: outcome.state };
  }

  async function writeEvent(event) {
    if (!event) return { ok: false, code: "invalid_event" };
    try {
      const written = await repository.appendEvent(event);
      return written;
    } catch (error) {
      log.error?.("SUPERVISOR_EVENT_WRITE_FAILED", String(error?.message || error).slice(0, 160));
      return { ok: false, code: "event_write_failed" };
    }
  }

  function checkpointOf(task) {
    const list = Array.isArray(task?.checkpoints) ? task.checkpoints : [];
    if (!list.length) return null;
    const last = list[list.length - 1];
    return {
      id: last.id || last.checkpointId || "checkpoint_" + (last.phase || "unknown"),
      phase: last.phase || last.stage || "unknown",
      verified: last.verified === true || last.verified === "true",
      externalEffectCompleted: last.externalEffectCompleted === true ? true : last.externalEffectCompleted === false ? false : undefined,
      at: last.at || last.createdAt || null
    };
  }

  function taskFacts(task, atMs) {
    const updatedAt = iso(task?.updatedAt || task?.createdAt);
    const ageMs = updatedAt ? Math.max(0, atMs - Date.parse(updatedAt)) : null;
    const leaseAt = iso(task?.leaseExpiresAt || task?.lease?.expiresAt);
    const leaseExpired = leaseAt ? Date.parse(leaseAt) <= atMs : task?.leaseExpired === true;
    const checkpoint = checkpointOf(task);
    const policy = adapterPolicy(task?.adapter);
    const status = String(task?.status || "").toLowerCase();
    return {
      task,
      status,
      updatedAt,
      ageMs,
      leaseExpired: leaseExpired === true,
      checkpoint,
      policy,
      attempts: num(task?.attempts, 0),
      stalled: ACTIVE.has(status) && ageMs !== null && ageMs > bounds.stallMs,
      terminal: TERMINAL.has(status)
    };
  }

  async function applySafe(decision, facts, level) {
    if (level < 1) return { applied: false, reason: "observe_only" };
    if (!decision.actionable) return { applied: false, reason: decision.reason || "not_actionable" };
    if (typeof applyRecovery !== "function") return { applied: false, reason: "no_recovery_executor" };
    const action = decision.decision === "requeue" ? "requeue_expired_lease" : "resume_from_checkpoint";
    if (!allowed.has(action)) return { applied: false, reason: "action_not_allowlisted" };
    try {
      const outcome = await applyRecovery({ action, task: facts.task, checkpoint: facts.checkpoint, decision });
      return { applied: outcome?.ok === true, reason: outcome?.code || (outcome?.ok === true ? null : "recovery_executor_refused"), outcome };
    } catch (error) {
      log.error?.("SUPERVISOR_RECOVERY_FAILED", String(error?.message || error).slice(0, 160));
      return { applied: false, reason: "recovery_executor_threw" };
    }
  }

  /**
   * One supervision pass. Bounded by the caller's task limit and by the number of decisions it may
   * persist; it never loops on its own output.
   */
  async function cycle({ trigger = "manual", autonomyLevel = null, missionEvents = [], cycleKey = null, cycleId: suppliedCycleId = null, signal = null, deadlineMs = null } = {}) {
    const missing = requireRepository();
    if (missing) return { ok: false, ...missing };
    const stoppedByCaller = () => Boolean(signal?.aborted) || (deadlineMs !== null && deadlineMs !== undefined && Number.isFinite(Number(deadlineMs)) && now().getTime() >= Number(deadlineMs));
    if (stoppedByCaller()) return { ok: false, code: signal?.aborted ? "cycle_aborted" : "cycle_deadline_exceeded", cycleId: null };
    const startedMs = now().getTime();
    const startedAt = new Date(startedMs).toISOString();
    const state = await currentState();
    const level = autonomyLevel === null ? state.autonomyLevel : Number(autonomyLevel);
    // A scheduler tick supplies its durable run id. That makes the cycle identity stable across a
    // retry or a process restart, so the same tick can never perform recovery twice. Manual calls
    // keep a unique identity per request.
    const cycleId = suppliedCycleId
      ? String(suppliedCycleId).slice(0, 119)
      : cycleKey
        ? "sup_" + createHash("sha256").update(String(cycleKey), "utf8").digest("hex").slice(0, 40)
        : "sup_" + startedMs.toString(36) + "_" + Math.random().toString(36).slice(2, 8);
    const counters = { tasksScanned: 0, tasksStalled: 0, tasksRecovered: 0, tasksRecoveryRequired: 0, alertsRaised: 0, alertsSuppressed: 0, eventsWritten: 0, leasesRecovered: 0, operationalBlocked: 0 };
    const written = [];

    const lockOwner = "supervisor:" + cycleId;
    let lockHeld = false;
    if (typeof repository.acquireCycleLock === "function") {
      let lock;
      try {
        lock = await repository.acquireCycleLock({ owner: lockOwner, ttlMs: bounds.cycleLeaseMs, at: startedAt });
      } catch (error) {
        log.error?.("SUPERVISOR_CYCLE_LOCK_FAILED", String(error?.message || error).slice(0, 160));
        return { ok: false, code: "cycle_lock_unavailable", cycleId };
      }
      if (!lock?.ok) return { ok: false, code: lock?.code || "cycle_overlap", cycleId, holder: lock?.holder || null };
      lockHeld = true;
    }

    try {
    const begun = await repository.beginCycle({ cycleId, trigger, autonomyLevel: level, startedAt, stage: "begin" });
    if (begun?.duplicate) return { ok: true, duplicate: true, skipped: true, code: "cycle_duplicate", cycleId };

    const emit = async input => {
      // Use the service clock, not the wall clock: a caller/test that supplies `now` must produce
      // ledger timestamps that agree with its own dedupe/cooldown window.
      const built = buildEvent({ cycleId, at: new Date(now().getTime()).toISOString(), ...input });
      if (!built.ok) return null;
      const outcome = await writeEvent(built.event);
      if (outcome?.ok) { counters.eventsWritten += 1; written.push(built.event); }
      return built.event;
    };

    let health = null;
    let overall = "UNKNOWN";
    try {
      // A cycle that never finished is evidence of a crash, not a reason to guess.
      const reaped = await repository.reapStaleCycles({ olderThanIso: new Date(startedMs - bounds.cycleLeaseMs).toISOString(), at: startedAt });
      for (const stale of reaped?.reaped || []) {
        await emit({
          kind: "cycle.interrupted", subsystem: "supervisor", severity: "critical",
          reason: "previous_cycle_never_finished", actor: "supervisor",
          detail: { cycleId: stale.cycleId, startedAt: stale.startedAt }
        });
      }

      const baseSignals = typeof collectSignals === "function" ? await collectSignals({ cycleId, autonomyLevel: level }) : {};
      let operational = null;
      if (typeof collectOperational === "function") {
        try {
          operational = await collectOperational({ cycleId, autonomyLevel: level });
        } catch (error) {
          log.warn?.("SUPERVISOR_OPERATIONAL_SIGNALS_FAILED", String(error?.message || error).slice(0, 160));
          operational = {
            ok: false,
            code: "operational_signals_unavailable",
            signals: {},
            meta: {},
            observedAt: new Date().toISOString()
          };
          await emit({ kind: "task.recovery_required", subsystem: "database", severity: "critical", reason: "operational_signals_unavailable", actor: "supervisor" });
        }
      }
      // Authoritative durable rows win over optional status fields. A failed reader contributes no
      // signals, so the corresponding health entry remains UNKNOWN instead of becoming healthy.
      const signals = { ...baseSignals, ...(operational?.signals || {}) };
      health = evaluateSubsystemHealth(signals, { now: startedMs });
      if (operational?.meta) {
        health.subsystems = health.subsystems.map(item => ({
          ...item,
          observedAt: operational.meta[item.id]?.observedAt || null,
          source: operational.meta[item.id]?.source || "system-status"
        }));
      }
      overall = health.overall;

      const controlState = controls && typeof controls.snapshot === "function"
        ? (await controls.snapshot())?.state || null
        : signals.controls?.state || null;
      const stopped = controlState === "stopped";

      // ---------------------------------------------------------------- task supervision
      let taskRows = [];
      if (typeof listTasks === "function") {
        try {
          const listed = await listTasks({ limit: bounds.taskListLimit });
          taskRows = Array.isArray(listed?.tasks) ? listed.tasks : Array.isArray(listed) ? listed : [];
        } catch (error) {
          log.warn?.("SUPERVISOR_TASK_LIST_FAILED", String(error?.message || error).slice(0, 160));
          await emit({ kind: "task.recovery_required", subsystem: "task_queue", severity: "critical", reason: "task_list_unavailable", actor: "supervisor" });
        }
      }

      const nonTerminal = taskRows.filter(task => !TERMINAL.has(String(task?.status || "").toLowerCase()));
      const seenKeys = new Map();
      for (const task of nonTerminal) {
        const key = task?.idempotencyKey;
        if (!key) continue;
        if (seenKeys.has(key)) {
          await emit({
            kind: "task.duplicate", subsystem: "task_queue", severity: "warning",
            taskId: task.id, previousState: key, newState: "duplicate_of:" + seenKeys.get(key),
            reason: "same_idempotency_key_in_flight", actor: "supervisor"
          });
        } else {
          seenKeys.set(key, task.id);
        }
      }

      for (const task of taskRows) {
        counters.tasksScanned += 1;
        const facts = taskFacts(task, startedMs);
        // Terminal work still needs its verification and retry outcome recorded; it just cannot be
        // 'recovered'. Keeping both in one pass is what makes the ledger a complete history.
        if (!facts.terminal) {
        if (facts.stalled) {
          counters.tasksStalled += 1;
          await emit({
            kind: "task.stalled", subsystem: "task_queue", severity: "warning", taskId: task.id,
            previousState: facts.status, newState: facts.status,
            reason: "no_progress_within_threshold", actor: "supervisor",
            detail: { ageMs: facts.ageMs, thresholdMs: bounds.stallMs, attempts: facts.attempts }
          });
        }
        if (facts.leaseExpired) {
          await emit({
            kind: "lease.expired", subsystem: "leases", severity: "warning", taskId: task.id,
            previousState: facts.status, newState: facts.status, reason: "lease_expired", actor: "supervisor"
          });
        }
        if (facts.leaseExpired && !facts.checkpoint) {
          await emit({
            kind: "checkpoint.missing", subsystem: "leases", severity: "warning", taskId: task.id,
            previousState: facts.status, newState: "recovery_required", reason: "no_checkpoint_to_resume_from", actor: "supervisor"
          });
        }

        const decision = decideRecovery({
          task,
          checkpoint: facts.checkpoint,
          attempts: facts.attempts,
          maxAttempts: num(task?.maxAttempts, 3),
          leaseExpired: facts.leaseExpired,
          autonomyLevel: level,
          adapterSideEffects: facts.policy.sideEffects === true,
          idempotencyMatches: null,
          now: startedMs,
          staleMs: bounds.stallMs
        });

        const decisionId = "dec_" + startedMs.toString(36) + "_" + String(task.id || "task").slice(-10) + "_" + Math.random().toString(36).slice(2, 6);
        let decisionPersisted = false;
        try {
          const appended = await repository.appendDecision({
            decisionId,
            at: new Date().toISOString(),
            cycleId,
            taskId: String(task.id || "unknown"),
            decision: decision.decision,
            safe: decision.safe === true,
            actionable: decision.actionable === true,
            applied: false,
            requiresOwner: decision.requiresOwner === true,
            reason: decision.reason,
            checkpointId: facts.checkpoint?.id || null,
            attempts: facts.attempts,
            autonomyLevel: level,
            verification: "pending",
            evidence: decision.evidence ? JSON.stringify(decision.evidence).slice(0, 800) : null
          });
          decisionPersisted = appended?.ok !== false;
        } catch (error) {
          log.warn?.("SUPERVISOR_DECISION_WRITE_FAILED", String(error?.message || error).slice(0, 160));
        }

        let applied = decisionPersisted
          ? { applied: false, reason: "observe_only" }
          : { applied: false, reason: "decision_not_persisted" };
        if (decisionPersisted && decision.actionable && !stopped) applied = await applySafe(decision, facts, level);
        else if (decisionPersisted && decision.actionable && stopped) applied = { applied: false, reason: "emergency_stop" };
        if (decisionPersisted && typeof repository.finishDecision === "function") {
          try {
            await repository.finishDecision({
              decisionId,
              applied: applied.applied === true,
              verification: applied.applied ? "executor_reported" : "not_applied",
              reason: applied.applied ? decision.reason : (decision.reason + (applied.reason && applied.reason !== "observe_only" ? ": " + applied.reason : "")),
              evidence: decision.evidence ? JSON.stringify(decision.evidence).slice(0, 800) : null
            });
          } catch (error) {
            log.warn?.("SUPERVISOR_DECISION_UPDATE_FAILED", String(error?.message || error).slice(0, 160));
            if (applied.applied) applied = { applied: false, reason: "outcome_not_persisted" };
          }
        }

        if (applied.applied) {
          counters.tasksRecovered += 1;
          await emit({
            kind: "recovery.initiated", subsystem: "task_queue", severity: "warning", taskId: task.id,
            previousState: facts.status, newState: decision.decision === "requeue" ? "queued" : "working",
            reason: decision.reason, actor: "supervisor",
            recoveryAction: decision.decision === "requeue" ? "requeue_expired_lease" : "resume_from_checkpoint",
            verification: "pending"
          });
        } else if (decision.decision === "recovery_required") {
          counters.tasksRecoveryRequired += 1;
          await emit({
            kind: "task.recovery_required", subsystem: "task_queue", severity: "critical", taskId: task.id,
            previousState: facts.status, newState: "recovery_required",
            reason: decision.reason, actor: "supervisor",
            recoveryAction: decision.decision,
            detail: { requiresOwner: decision.requiresOwner === true, applied: false }
          });
        } else if (decision.actionable && !applied.applied) {
          await emit({
            kind: "recovery.refused", subsystem: "supervisor", severity: "info", taskId: task.id,
            previousState: facts.status, newState: facts.status,
            reason: applied.reason || "refused", actor: "supervisor",
            detail: { intended: decision.intended || decision.decision }
          });
        }

        }

        if (facts.status === "failed") {
          const failure = classifyFailure({ code: task?.error?.code || task?.error, message: task?.error?.message || task?.error });
          const retry = nextRetry({ attempts: facts.attempts || 1, failureClass: failure.class, maxAttempts: num(task?.maxAttempts, 3) });
          await emit({
            kind: retry.retry ? "retry.scheduled" : "retry.ceiling",
            subsystem: "task_queue",
            severity: retry.retry ? "info" : "critical",
            taskId: task.id,
            previousState: "failed",
            newState: retry.retry ? "queued" : "recovery_required",
            reason: failure.class,
            actor: "supervisor",
            detail: { delayMs: retry.delayMs, attempts: facts.attempts, retryable: failure.retryable }
          });
        }

        const verification = task?.result?.verified ?? task?.verification?.ok ?? null;
        if (verification === true) {
          await emit({ kind: "verification.passed", subsystem: "task_queue", severity: "info", taskId: task.id, newState: "verified", reason: "independent_verification", actor: "supervisor" });
        } else if (verification === false) {
          await emit({ kind: "verification.failed", subsystem: "task_queue", severity: "critical", taskId: task.id, newState: "recovery_required", reason: "verification_refused_result", actor: "supervisor" });
        }

        const pending = Array.isArray(task?.approvals) ? task.approvals.filter(entry => String(entry?.status || "").toLowerCase() === "pending") : [];
        if (pending.length) {
          await emit({
            kind: "approval.requested", subsystem: "approvals", severity: "warning", taskId: task.id,
            newState: "pending", reason: "owner_approval_required", actor: "supervisor",
            detail: { pending: pending.length }
          });
        }
      }

      for (const entry of Array.isArray(missionEvents) ? missionEvents : []) {
        if (String(entry?.status || "").toLowerCase() === "completed") {
          await emit({ kind: "mission.completed", subsystem: "missions", severity: "info", missionId: entry.id, newState: "completed", reason: "mission_finished", actor: "supervisor" });
        }
      }

      // ------------------------------------------------------- authoritative operational decisions
      // These decisions come from durable rows, not from optional status placeholders. The decision
      // is persisted before any recovery is attempted: a failed decision write is a refusal, never a
      // silent recovery with a missing audit trail.
      const workerAlerts = [];
      if (operational && operational.ok !== false && !stoppedByCaller()) {
        const appendOperationalDecision = async (input) => {
          try {
            const appended = await repository.appendDecision({ ...input, autonomyLevel: level, at: new Date().toISOString(), cycleId });
            return appended?.ok !== false;
          } catch (error) {
            log.warn?.("SUPERVISOR_OPERATIONAL_DECISION_WRITE_FAILED", String(error?.message || error).slice(0, 160));
            return false;
          }
        };

        // An empty result is not proof that the inventory is empty, and a truncated result is not
        // proof that the unseen workers are healthy. Both become explicit owner-attention evidence.
        const workerInventory = operational.workers;
        const workerRows = Array.isArray(workerInventory?.rows) ? workerInventory.rows : [];
        const workerSignals = workerInventory?.signals || {};
        const workerInventoryUnavailable = workerSignals.available === false || workerSignals.checked === false;
        const workerInventoryTruncated = workerSignals.truncated === true;
        const workerInventoryEmpty = workerSignals.checked === true && workerRows.length === 0;
        if (workerInventoryUnavailable || workerInventoryTruncated || workerInventoryEmpty) {
          const reason = workerInventory?.state?.reason || (workerInventoryTruncated ? "worker_inventory_truncated" : workerInventoryUnavailable ? "worker_query_unavailable" : "no_worker_rows");
          const classification = workerInventory?.state?.state || (workerInventoryUnavailable ? "unavailable" : "unknown");
          const severity = classification === "unavailable" ? "critical" : "warning";
          const fingerprint = stableFingerprint("worker_inventory_", classification, reason, workerInventoryTruncated ? "truncated" : "bounded");
          const detail = {
            scope: "inventory", classification, state: classification,
            reason, failureReason: reason,
            source: workerInventory?.state?.source || null,
            observedAt: workerInventory?.state?.observedAt || operational.observedAt,
            checked: workerSignals.checked ?? null, available: workerSignals.available ?? null,
            total: workerSignals.total ?? workerRows.length, truncated: workerInventoryTruncated,
            limit: workerSignals.limit ?? null
          };
          await emit({
            kind: "worker.inventory_incomplete", subsystem: "nexus_worker", severity,
            reason, actor: "supervisor", fingerprint, detail
          });
          const decisionId = "dec_worker_inv_" + cycleId.slice(4, 28) + "_" + createHash("sha256").update(String(reason), "utf8").digest("hex").slice(0, 10);
          const persisted = await appendOperationalDecision({
            decisionId, taskId: "worker-inventory",
            decision: "recovery_required", safe: false, actionable: false, applied: false,
            requiresOwner: true, reason: "worker_inventory_" + reason,
            checkpointId: null, attempts: null, verification: "not_attempted",
            evidence: JSON.stringify(detail).slice(0, 800)
          });
          if (!persisted) {
            await emit({ kind: "recovery.refused", subsystem: "nexus_worker", severity: "critical", reason: "decision_not_persisted", actor: "supervisor", detail: { scope: "inventory" } });
          }
          workerAlerts.push({
            fingerprint, severity, subsystem: "nexus_worker",
            title: "Worker inventory requires owner attention",
            reason, requiresOwner: true, observedAt: detail.observedAt,
            detail: { ...detail, verification: "not_attempted", recoveryAction: null }
          });
        }

        // Worker observations never mutate a worker, its readiness or its lease. They become durable
        // evidence and an owner escalation only; recovery remains conditional and lease-scoped.
        for (const worker of workerRows) {
          const classification = worker.classification;
          if (!classification || classification.state === "healthy" || !worker.workerId) continue;
          counters.operationalBlocked += 1;
          const severity = classification.state === "unavailable" || classification.state === "failed" ? "critical" : "warning";
          const fingerprint = stableFingerprint("worker_", worker.workerId, classification.state, classification.reason);
          const detail = {
            workerId: worker.workerId,
            state: worker.state,
            accepting: worker.accepting === true,
            heartbeatAt: worker.heartbeatAt || null,
            heartbeatAgeMs: worker.heartbeatAgeMs,
            classification: classification.state,
            source: classification.source,
            observedAt: classification.observedAt
          };
          await emit({
            kind: "worker.unhealthy", subsystem: "nexus_worker", severity,
            previousState: worker.state, newState: classification.state,
            reason: classification.reason, actor: "supervisor", fingerprint, detail
          });
          const decisionId = "dec_worker_" + cycleId.slice(4, 28) + "_" + createHash("sha256").update(String(worker.workerId), "utf8").digest("hex").slice(0, 10);
          const persisted = await appendOperationalDecision({
            decisionId, taskId: "worker:" + String(worker.workerId),
            decision: "recovery_required", safe: false, actionable: false, applied: false,
            requiresOwner: true, reason: "worker_" + classification.reason,
            checkpointId: null, attempts: null, verification: "not_attempted",
            evidence: JSON.stringify(detail).slice(0, 800)
          });
          if (!persisted) {
            await emit({ kind: "recovery.refused", subsystem: "nexus_worker", severity: "critical", reason: "decision_not_persisted", actor: "supervisor", detail: { workerId: worker.workerId } });
          }
          workerAlerts.push({
            fingerprint, severity, subsystem: "nexus_worker",
            title: "Worker " + worker.workerId + " is " + classification.state,
            reason: classification.reason, requiresOwner: true,
            workerId: worker.workerId, observedAt: classification.observedAt,
            detail: { ...detail, verification: "not_attempted", recoveryAction: null }
          });
        }

        for (const mission of operational.missions?.rows || []) {
          const classification = mission.classification;
          if (!classification || classification.state === "healthy") continue;
          if (classification.state === "unknown") continue;
          counters.operationalBlocked += 1;
          const kind = classification.state === "stalled" ? "task.stalled" : "task.recovery_required";
          const severity = classification.state === "failed" || classification.state === "blocked" ? "critical" : "warning";
          await emit({
            kind, subsystem: "missions", severity,
            missionId: mission.id, taskId: mission.id, newState: classification.state,
            reason: classification.reason, actor: "supervisor",
            detail: { ...classification.evidence, observedAt: operational.observedAt }
          });
          const decisionId = "dec_op_" + cycleId.slice(4, 28) + "_" + String(mission.id).slice(-10);
          const persisted = await appendOperationalDecision({
            decisionId, taskId: String(mission.id || "mission"),
            decision: "recovery_required", safe: false, actionable: false, applied: false,
            requiresOwner: true, reason: "mission_" + classification.state,
            checkpointId: null, attempts: null,
            verification: "not_attempted",
            evidence: JSON.stringify({ ...classification.evidence, source: classification.source || null }).slice(0, 800)
          });
          if (!persisted) {
            await emit({ kind: "recovery.refused", subsystem: "missions", severity: "critical", missionId: mission.id, taskId: mission.id, reason: "decision_not_persisted", actor: "supervisor" });
          }
        }

        const leaseInventory = operational.leases;
        if (leaseInventory?.signals?.truncated === true) {
          const reason = "lease_inventory_truncated";
          const fingerprint = stableFingerprint("lease_inventory_", reason);
          const detail = {
            scope: "inventory", source: leaseInventory.state?.source || null,
            classification: leaseInventory.state?.state || null,
            observedAt: leaseInventory.state?.observedAt || operational.observedAt,
            failureReason: reason, limit: leaseInventory.signals.limit ?? null,
            active: leaseInventory.signals.active ?? null,
            expired: leaseInventory.signals.expired ?? null,
            uncertain: leaseInventory.signals.uncertain ?? null,
            truncated: true
          };
          await emit({
            kind: "lease.inventory_incomplete", subsystem: "leases", severity: "critical",
            reason, actor: "supervisor", fingerprint, detail
          });
          const decisionId = "dec_lease_inv_" + cycleId.slice(4, 28) + "_" + createHash("sha256").update(reason, "utf8").digest("hex").slice(0, 10);
          const persisted = await appendOperationalDecision({
            decisionId, taskId: "lease-inventory",
            decision: "recovery_required", safe: false, actionable: false, applied: false,
            requiresOwner: true, reason: "lease_inventory_truncated",
            checkpointId: null, attempts: null, verification: "not_attempted",
            evidence: JSON.stringify(detail).slice(0, 800)
          });
          if (!persisted) {
            await emit({ kind: "recovery.refused", subsystem: "leases", severity: "critical", reason: "decision_not_persisted", actor: "supervisor", detail: { scope: "lease_inventory" } });
          }
        }

        // The execution ledger is the only proof that no uncertain external operation is hidden.
        // A failed or truncated execution inventory is therefore an owner-visible gap, not a clean
        // lease result. The probe row is never included in `executions`, so no extra row is acted on.
        const executionTruncated = leaseInventory?.signals?.executionTruncated === true;
        const executionUnavailable = leaseInventory?.signals?.executionQueryAvailable === false;
        if (executionTruncated || executionUnavailable) {
          const reason = executionTruncated ? "execution_inventory_truncated" : "execution_query_unavailable";
          const fingerprint = stableFingerprint("execution_inventory_", reason, leaseInventory.signals.executionLimit ?? "-");
          const detail = {
            scope: "execution_inventory",
            source: leaseInventory.state?.source || null,
            classification: leaseInventory.state?.state || null,
            observedAt: leaseInventory.state?.observedAt || operational.observedAt,
            failureReason: reason, limit: leaseInventory.signals.executionLimit ?? null,
            truncated: executionTruncated, executionInventoryComplete: false,
            executionQueryAvailable: leaseInventory.signals.executionQueryAvailable ?? null,
            uncertain: leaseInventory.signals.uncertain ?? null,
            uncertainExecutions: leaseInventory.signals.uncertainExecutions ?? null
          };
          await emit({
            kind: "execution.inventory_incomplete", subsystem: "leases", severity: "critical",
            reason, actor: "supervisor", fingerprint, detail
          });
          const decisionId = "dec_execution_inv_" + cycleId.slice(4, 28) + "_" + createHash("sha256").update(reason, "utf8").digest("hex").slice(0, 10);
          const persisted = await appendOperationalDecision({
            decisionId, taskId: "execution-inventory",
            decision: "recovery_required", safe: false, actionable: false, applied: false,
            requiresOwner: true, reason,
            checkpointId: null, attempts: null, verification: "not_attempted",
            evidence: JSON.stringify(detail).slice(0, 800)
          });
          if (!persisted) {
            await emit({ kind: "recovery.refused", subsystem: "leases", severity: "critical", reason: "decision_not_persisted", actor: "supervisor", detail: { scope: "execution_inventory" } });
          }
          workerAlerts.push({
            fingerprint, severity: "critical", subsystem: "leases",
            title: "Execution inventory requires owner attention",
            reason, requiresOwner: true, observedAt: detail.observedAt,
            detail: { ...detail, verification: "not_attempted", recoveryAction: null }
          });
        }

        for (const lease of operational.leases?.expired || []) {
          const decisionId = "dec_lease_" + cycleId.slice(4, 24) + "_" + String(lease.leaseId).slice(-12);
          const action = "requeue_expired_lease";
          const executable = level >= 1 && allowed.has(action) && !stopped && !stoppedByCaller() && leaseRecovery && typeof leaseRecovery.releaseExpired === "function";
          const blockers = [];
          if (level < 1) blockers.push("observe_only");
          if (!allowed.has(action)) blockers.push("action_not_allowlisted");
          if (stopped) blockers.push("emergency_stop");
          if (stoppedByCaller()) blockers.push(signal?.aborted ? "aborted" : "deadline_exceeded");
          if (!leaseRecovery) blockers.push("no_recovery_executor");
          const evidence = {
            leaseId: lease.leaseId, taskId: lease.taskId, missionId: lease.missionId,
            workerId: lease.workerId, expiresAt: lease.expiresAt, observedAt: operational.observedAt,
            source: "habitat_ax_workforce_leases"
          };
          const persisted = await appendOperationalDecision({
            decisionId, taskId: String(lease.taskId || lease.leaseId),
            decision: "requeue", safe: true, actionable: executable, applied: false,
            requiresOwner: false, reason: executable ? "expired_lease_owned_by_observed_worker" : (blockers.join(",") || "recovery_unavailable"),
            checkpointId: null, attempts: lease.attempt, verification: "pending",
            evidence: JSON.stringify(evidence).slice(0, 800)
          });
          if (!persisted) {
            await emit({
              kind: "recovery.refused", subsystem: "leases", severity: "critical", taskId: lease.taskId,
              previousState: "active", newState: "active", reason: "decision_not_persisted", actor: "supervisor",
              detail: { leaseId: lease.leaseId, workerId: lease.workerId }
            });
            continue;
          }
          if (!executable) {
            if (stopped) {
              await emit({ kind: "recovery.refused", subsystem: "leases", severity: "info", taskId: lease.taskId, reason: "emergency_stop", actor: "supervisor", detail: { leaseId: lease.leaseId } });
            }
            continue;
          }
          let outcome;
          try {
            outcome = await leaseRecovery.releaseExpired({ leaseId: lease.leaseId, workerId: lease.workerId, expectedExpiresAt: lease.expiresAt });
          } catch (error) {
            log.warn?.("SUPERVISOR_LEASE_RECOVERY_FAILED", String(error?.message || error).slice(0, 160));
            outcome = { ok: false, verified: false, code: "lease_recovery_threw" };
          }
          let verification = outcome?.verified === true;
          if (outcome?.ok === true && typeof verifyRecovery === "function") {
            try {
              const checked = await verifyRecovery({ action, targetType: "lease", leaseId: lease.leaseId, workerId: lease.workerId, outcome });
              verification = checked?.verified === true;
            } catch {
              verification = false;
            }
          }
          const applied = outcome?.ok === true && verification;
          try {
            await repository.finishDecision({
              decisionId, applied,
              verification: applied ? "verified_from_durable_storage" : "verification_failed",
              reason: applied ? "expired_lease_released_and_verified" : (outcome?.code || "recovery_not_verified"),
              evidence: JSON.stringify({ ...evidence, outcome: outcome?.code || null, verified: verification }).slice(0, 800)
            });
          } catch (error) {
            // The write already happened; report the uncertainty instead of claiming a clean outcome.
            log.warn?.("SUPERVISOR_DECISION_UPDATE_FAILED", String(error?.message || error).slice(0, 160));
            verification = false;
          }
          if (applied) {
            counters.leasesRecovered += 1;
            counters.tasksRecovered += 1;
            await emit({
              kind: "recovery.verified", subsystem: "leases", severity: "warning", taskId: lease.taskId,
              missionId: lease.missionId, previousState: "active", newState: "expired",
              reason: "expired_lease_released", actor: "supervisor", recoveryAction: action,
              verification: "verified_from_durable_storage",
              detail: { leaseId: lease.leaseId, workerId: lease.workerId }
            });
          } else {
            await emit({
              kind: "recovery.refused", subsystem: "leases", severity: "critical", taskId: lease.taskId,
              missionId: lease.missionId, previousState: "active", newState: "active",
              reason: outcome?.code || "recovery_not_verified", actor: "supervisor",
              detail: { leaseId: lease.leaseId, workerId: lease.workerId, verified: verification }
            });
          }
        }

        for (const lease of operational.leases?.uncertainLeases || []) {
          counters.operationalBlocked += 1;
          const fingerprint = stableFingerprint("lease_uncertain_", lease.leaseId, lease.workerId, lease.taskId);
          await emit({
            kind: "task.recovery_required", subsystem: "leases", severity: "critical",
            taskId: lease.taskId, missionId: lease.missionId, newState: "uncertain",
            reason: "uncertain_lease_never_released", actor: "supervisor", fingerprint,
            detail: {
              leaseId: lease.leaseId, workerId: lease.workerId, expiresAt: lease.expiresAt,
              source: operational.leases?.state?.source || null, observedAt: operational.observedAt
            }
          });
          const decisionId = "dec_lease_u_" + cycleId.slice(4, 24) + "_" + createHash("sha256").update(String(lease.leaseId), "utf8").digest("hex").slice(0, 10);
          await appendOperationalDecision({
            decisionId, taskId: String(lease.taskId || lease.leaseId),
            decision: "recovery_required", safe: false, actionable: false, applied: false,
            requiresOwner: true, reason: "uncertain_lease_requires_owner",
            checkpointId: null, attempts: lease.attempt, verification: "not_attempted",
            evidence: JSON.stringify({ leaseId: lease.leaseId, workerId: lease.workerId, expiresAt: lease.expiresAt, observedAt: operational.observedAt }).slice(0, 800)
          });
        }

        for (const execution of operational.leases?.executions || []) {
          counters.operationalBlocked += 1;
          await emit({
            kind: "task.recovery_required", subsystem: "leases", severity: "critical",
            taskId: execution.task_id, missionId: execution.mission_id, newState: "uncertain",
            reason: "uncertain_execution_never_replayed", actor: "supervisor",
            detail: {
              idempotencyKey: execution.idempotency_key, leaseId: execution.lease_id || null,
              workerId: execution.worker_id || null, source: operational.leases?.state?.source || null,
              observedAt: operational.observedAt
            }
          });
        }
        for (const pending of operational.pendingAssignmentReleases || []) {
          counters.operationalBlocked += 1;
          await emit({
            kind: "task.recovery_required", subsystem: "missions", severity: "critical",
            taskId: pending.taskId, missionId: pending.missionId, newState: "blocked",
            reason: "assignment_release_pending_reconciliation", actor: "supervisor",
            detail: { assignmentId: pending.assignmentId || null, code: pending.code || null }
          });
        }
        for (const pending of operational.pendingLeaseReleases || []) {
          counters.operationalBlocked += 1;
          await emit({
            kind: "task.recovery_required", subsystem: "leases", severity: "critical",
            taskId: pending.taskId, missionId: pending.missionId, newState: "blocked",
            reason: "lease_release_pending_reconciliation", actor: "supervisor",
            detail: { leaseId: pending.leaseId || null, workerId: pending.workerId || null, code: pending.code || null }
          });
        }
        if (Number(operational.approvals?.pending || 0) > 0) {
          counters.operationalBlocked += Number(operational.approvals.pending);
          await emit({
            kind: "approval.requested", subsystem: "approvals", severity: "warning",
            newState: "pending", reason: "owner_approval_pending", actor: "supervisor",
            detail: { pending: Number(operational.approvals.pending), oldestAt: operational.approvals.oldestAt || null }
          });
        }
      }

      // ---------------------------------------------------------------- owner alerts
      const raisedRecent = await repository.listEvents({ kind: "notification.raised", limit: 200 });
      const cooldownStart = startedMs - bounds.alertCooldownMs;
      // Only a delivered alert starts the cooldown. A failed inbox write must be retried on the next
      // cycle, otherwise the owner never sees the alert and the suppression looks like success.
      const alreadyRaised = new Set(
        (raisedRecent || [])
          .filter(event => Date.parse(event.at) >= cooldownStart)
          .filter(event => (detailOf(event.detail) || {}).delivered === true)
          .map(event => event.fingerprint)
      );

      const candidates = [];
      candidates.push(...workerAlerts);
      for (const subsystem of health.subsystems) {
        if (subsystem.state === "REQUIRES_OWNER_ACTION") {
          candidates.push({ fingerprint: "health:" + subsystem.id, severity: "critical", subsystem: subsystem.id, title: "Owner action required: " + subsystem.label, reason: subsystem.reason, requiresOwner: true, detail: subsystem.evidence });
        } else if (subsystem.state === "UNAVAILABLE") {
          candidates.push({ fingerprint: "health:" + subsystem.id, severity: "critical", subsystem: subsystem.id, title: subsystem.label + " is unavailable", reason: subsystem.reason, requiresOwner: false, detail: subsystem.evidence });
        }
      }
      for (const event of written) {
        if (!isOwnerRelevant(event)) continue;
        const evidence = detailOf(event.detail) || {};
        candidates.push({
          fingerprint: event.fingerprint,
          severity: event.severity,
          subsystem: event.subsystem,
          title: event.kind,
          reason: event.reason || event.kind,
          requiresOwner: event.kind === "task.recovery_required" || event.kind === "approval.requested" || event.kind === "cycle.interrupted",
          taskId: event.taskId || null,
          missionId: event.missionId || null,
          workerId: evidence.workerId || null,
          leaseId: evidence.leaseId || null,
          observedAt: event.at || startedAt,
          detail: event.detail ? { detail: event.detail, verification: event.verification || null, recoveryAction: event.recoveryAction || null } : null
        });
      }

      const candidateFingerprints = new Set();
      for (const alert of candidates) {
        if (!alert?.fingerprint) continue;
        if (candidateFingerprints.has(alert.fingerprint)) {
          counters.alertsSuppressed += 1;
          continue;
        }
        candidateFingerprints.add(alert.fingerprint);
        if (alreadyRaised.has(alert.fingerprint)) {
          counters.alertsSuppressed += 1;
          await emit({ kind: "notification.suppressed", subsystem: "supervisor", severity: "info", fingerprint: alert.fingerprint, reason: "deduplicated_within_cooldown", actor: "supervisor", detail: { fingerprint: alert.fingerprint } });
          continue;
        }
        let delivered = { ok: false, code: "notifier_unavailable" };
        if (typeof notify === "function") {
          try {
            delivered = await notify({ ...alert, cycleId, at: new Date().toISOString() });
          } catch (error) {
            delivered = { ok: false, code: "notifier_threw" };
          }
        }
        counters.alertsRaised += 1;
        await emit({
          kind: "notification.raised", subsystem: "supervisor", severity: alert.severity,
          fingerprint: alert.fingerprint,
          reason: alert.title, actor: "supervisor",
          detail: {
            fingerprint: alert.fingerprint, workerId: alert.workerId || null,
            leaseId: alert.leaseId || null, taskId: alert.taskId || null,
            missionId: alert.missionId || null, alertReason: alert.reason || null,
            delivered: delivered?.ok === true, code: delivered?.code || null,
            requiresOwner: alert.requiresOwner === true
          }
        });
        if (delivered?.ok !== true) {
          await emit({
            kind: "notification.delivery_failed", subsystem: "supervisor", severity: "critical",
            fingerprint: alert.fingerprint, reason: "owner_alert_not_delivered", actor: "supervisor",
            detail: { fingerprint: alert.fingerprint, code: delivered?.code || "notifier_failed" }
          });
        }
      }

      const finished = await repository.finishCycle({
        cycleId, outcome: "ok", stage: "complete", overall,
        counters, durationMs: now().getTime() - startedMs
      });
      if (finished?.ok === false) {
        return {
          ok: false,
          code: "cycle_completion_not_persisted",
          cycleId,
          statePersisted: false,
          overall,
          counters,
          durationMs: now().getTime() - startedMs,
          events: written.slice(-25)
        };
      }
      await emit({ kind: "cycle.finished", subsystem: "supervisor", severity: "info", newState: overall, reason: "supervision_pass_complete", actor: "supervisor" });

      return {
        ok: true,
        cycleId,
        trigger,
        autonomyLevel: level,
        autonomyName: autonomyName(level),
        overall,
        health,
        operational: operational ? {
          observedAt: operational.observedAt,
          missions: operational.missions?.state || null,
          leases: operational.leases?.state || null,
          workers: operational.workers?.state || null,
          approvals: operational.approvals?.state || null,
          scheduler: operational.scheduler?.state || null,
          bridge: operational.bridge?.state || null
        } : null,
        counters,
        durationMs: now().getTime() - startedMs,
        events: written.slice(-25),
        emergencyStop: stopped,
        statePersisted: true
      };
    } catch (error) {
      const code = "supervisor_cycle_failed";
      log.error?.("SUPERVISOR_CYCLE_FAILED", String(error?.message || error).slice(0, 200));
      try {
        await repository.finishCycle({ cycleId, outcome: "failed", stage: "cycle", code, overall, counters, durationMs: now().getTime() - startedMs });
      } catch { /* the failed row is already evidence */ }
      return { ok: false, code, cycleId, error: String(error?.message || error).slice(0, 200), counters };
    }
    } finally {
      if (lockHeld) {
        try {
          await repository.releaseCycleLock({ owner: lockOwner, at: new Date().toISOString() });
        } catch (error) {
          log.warn?.("SUPERVISOR_CYCLE_UNLOCK_FAILED", String(error?.message || error).slice(0, 160));
        }
      }
    }
  }

  /** The control-plane view: everything the owner needs, and nothing that requires another query. */
  async function describe({ eventLimit = bounds.eventLimit } = {}) {
    const missing = requireRepository();
    if (missing) {
      return { ok: false, ...missing, generatedAt: new Date().toISOString() };
    }
    const state = await currentState();
    const cycles = await repository.latestCycles({ limit: 5 }).catch(() => []);
    const events = await repository.listEvents({ limit: eventLimit }).catch(() => []);
    const decisions = await repository.listDecisions({ limit: 20 }).catch(() => []);
    const last = cycles[0] || null;
    const lastAgeMs = last?.startedAt ? Math.max(0, now().getTime() - Date.parse(last.startedAt)) : null;
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      autonomy: { level: state.autonomyLevel, name: autonomyName(state.autonomyLevel), updatedAt: state.updatedAt, updatedBy: state.updatedBy, persisted: state.persisted },
      lastCycle: last
        ? { ...last, ageMs: lastAgeMs, fresh: last.outcome !== "running" && lastAgeMs !== null && lastAgeMs <= bounds.cycleFreshMs }
        : null,
      cycles,
      events,
      decisions,
      recoveryRequired: decisions.filter(entry => entry.decision === "recovery_required").map(entry => entry.taskId),
      recovered: decisions.filter(entry => entry.applied).map(entry => entry.taskId),
      counters: {
        events: events.length,
        raised: events.filter(event => event.kind === "notification.raised").length,
        suppressed: events.filter(event => event.kind === "notification.suppressed").length,
        recoveryRequired: events.filter(event => event.kind === "task.recovery_required").length
      },
      emergencyStop: null
    };
  }

  return { cycle, describe, getState: currentState, setAutonomyLevel, allowedActions: [...allowed], limits: bounds };
}
