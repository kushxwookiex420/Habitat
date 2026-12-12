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
        lastRunAt: components.missions.lastRunAt || null,
        // Passed through from the collector: a stranded delivery advancement is a mission fault the
        // supervisor can see, not a fact only the scheduler ledger knows.
        deliveryRecovery: components.missions.deliveryRecovery || null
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
  collectOperational = null,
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
  async function cycle({ trigger = "manual", autonomyLevel = null, missionEvents = [] } = {}) {
    const missing = requireRepository();
    if (missing) return { ok: false, ...missing };
    const startedMs = now().getTime();
    const startedAt = new Date(startedMs).toISOString();
    const state = await currentState();
    const level = autonomyLevel === null ? state.autonomyLevel : Number(autonomyLevel);
    const cycleId = "sup_" + startedMs.toString(36) + "_" + Math.random().toString(36).slice(2, 8);
    const counters = { tasksScanned: 0, tasksStalled: 0, tasksRecovered: 0, tasksRecoveryRequired: 0, alertsRaised: 0, alertsSuppressed: 0, eventsWritten: 0 };
    const written = [];

    const begun = await repository.beginCycle({ cycleId, trigger, autonomyLevel: level, startedAt, stage: "begin" });
    if (begun?.duplicate) return { ok: false, code: "cycle_overlap", cycleId };

    const emit = async input => {
      const built = buildEvent({ cycleId, at: new Date().toISOString(), ...input });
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

      const signals = typeof collectSignals === "function" ? await collectSignals({ cycleId, autonomyLevel: level }) : {};
      let operational = null;
      if (typeof collectOperational === "function") {
        try { operational = await collectOperational({ cycleId, autonomyLevel: level }); }
        catch (error) {
          log.warn?.("SUPERVISOR_OPERATIONAL_READ_FAILED", String(error?.message || error).slice(0, 160));
          operational = { ok: false, state: "unavailable", reason: "operational_read_failed", controlState: null, observedAt: null };
        }
      }
      health = evaluateSubsystemHealth(signals, { now: startedMs });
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

        let applied = { applied: false, reason: "observe_only" };
        if (decision.actionable && !stopped) applied = await applySafe(decision, facts, level);
        else if (decision.actionable && stopped) applied = { applied: false, reason: "emergency_stop" };

        const decisionId = "dec_" + startedMs.toString(36) + "_" + String(task.id || "task").slice(-10) + "_" + Math.random().toString(36).slice(2, 6);
        try {
          await repository.appendDecision({
            decisionId,
            at: new Date().toISOString(),
            cycleId,
            taskId: String(task.id || "unknown"),
            decision: decision.decision,
            safe: decision.safe === true,
            actionable: decision.actionable === true,
            applied: applied.applied === true,
            requiresOwner: decision.requiresOwner === true,
            reason: applied.applied ? decision.reason : (decision.reason + (applied.reason && applied.reason !== "observe_only" ? ": " + applied.reason : "")),
            checkpointId: facts.checkpoint?.id || null,
            attempts: facts.attempts,
            autonomyLevel: level,
            verification: decision.evidence ? JSON.stringify(decision.evidence).slice(0, 400) : null,
            evidence: decision.evidence ? JSON.stringify(decision.evidence).slice(0, 800) : null
          });
        } catch (error) {
          log.warn?.("SUPERVISOR_DECISION_WRITE_FAILED", String(error?.message || error).slice(0, 160));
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

      // ---------------------------------------------------------------- owner alerts
      const raisedRecent = await repository.listEvents({ kind: "notification.raised", limit: 200 });
      const cooldownStart = startedMs - bounds.alertCooldownMs;
      const alreadyRaised = new Set(
        (raisedRecent || []).filter(event => Date.parse(event.at) >= cooldownStart).map(event => event.fingerprint)
      );

      const candidates = [];
      for (const subsystem of health.subsystems) {
        if (subsystem.state === "REQUIRES_OWNER_ACTION") {
          candidates.push({ fingerprint: "health:" + subsystem.id, severity: "critical", subsystem: subsystem.id, title: "Owner action required: " + subsystem.label, reason: subsystem.reason, requiresOwner: true, detail: subsystem.evidence });
        } else if (subsystem.state === "UNAVAILABLE") {
          candidates.push({ fingerprint: "health:" + subsystem.id, severity: "critical", subsystem: subsystem.id, title: subsystem.label + " is unavailable", reason: subsystem.reason, requiresOwner: false, detail: subsystem.evidence });
        }
      }
      for (const event of written) {
        if (!isOwnerRelevant(event)) continue;
        candidates.push({
          fingerprint: event.fingerprint,
          severity: event.severity,
          subsystem: event.subsystem,
          title: event.kind,
          reason: event.reason || event.kind,
          requiresOwner: event.kind === "task.recovery_required" || event.kind === "approval.requested",
          taskId: event.taskId || null,
          detail: event.detail ? { detail: event.detail } : null
        });
      }

      for (const alert of candidates) {
        if (alreadyRaised.has(alert.fingerprint)) {
          counters.alertsSuppressed += 1;
          await emit({ kind: "notification.suppressed", subsystem: "supervisor", severity: "info", reason: "deduplicated_within_cooldown", actor: "supervisor", detail: { fingerprint: alert.fingerprint } });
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
          detail: { fingerprint: alert.fingerprint, delivered: delivered?.ok === true, code: delivered?.code || null, requiresOwner: alert.requiresOwner === true }
        });
      }

      await repository.finishCycle({
        cycleId, outcome: "ok", stage: "complete", overall,
        counters, durationMs: now().getTime() - startedMs
      });
      await emit({ kind: "cycle.finished", subsystem: "supervisor", severity: "info", newState: overall, reason: "supervision_pass_complete", actor: "supervisor" });

      return {
        ok: true,
        cycleId,
        trigger,
        autonomyLevel: level,
        autonomyName: autonomyName(level),
        overall,
        health,
        operational,
        counters,
        durationMs: now().getTime() - startedMs,
        events: written.slice(-25),
        emergencyStop: stopped
      };
    } catch (error) {
      const code = "supervisor_cycle_failed";
      log.error?.("SUPERVISOR_CYCLE_FAILED", String(error?.message || error).slice(0, 200));
      try {
        await repository.finishCycle({ cycleId, outcome: "failed", stage: "cycle", code, overall, counters, durationMs: now().getTime() - startedMs });
      } catch { /* the failed row is already evidence */ }
      return { ok: false, code, cycleId, error: String(error?.message || error).slice(0, 200), counters };
    }
  }

  /** The control-plane view: everything the owner needs, and nothing that requires another query. */
  async function describe({ eventLimit = bounds.eventLimit } = {}) {
    const missing = requireRepository();
    if (missing) {
      return { ok: false, ...missing, generatedAt: new Date().toISOString() };
    }
    const state = await currentState();
    // A history read that fails is not an empty history. Each list is read explicitly: a missing or
    // unreadable decisions table must never render as "nothing needs the owner" on a 200 response.
    const unreadable = [];
    const readList = async (name, read) => {
      try {
        return await read();
      } catch (error) {
        log.warn?.("SUPERVISOR_HISTORY_READ_FAILED " + name + " " + String(error?.message || error).slice(0, 160));
        unreadable.push(name);
        return null;
      }
    };
    const cycles = await readList("cycles", () => repository.latestCycles({ limit: 5 }));
    const events = await readList("events", () => repository.listEvents({ limit: eventLimit }));
    const decisions = await readList("decisions", () => repository.listDecisions({ limit: 20 }));
    const autonomy = { level: state.autonomyLevel, name: autonomyName(state.autonomyLevel), updatedAt: state.updatedAt, updatedBy: state.updatedBy, persisted: state.persisted };
    if (unreadable.length > 0) {
      return {
        ok: false,
        code: "supervisor_history_unavailable",
        unavailable: unreadable,
        generatedAt: new Date().toISOString(),
        autonomy,
        lastCycle: null,
        cycles,
        events,
        decisions,
        recoveryRequired: null,
        recovered: null,
        counters: null,
        emergencyStop: null
      };
    }
    const last = cycles[0] || null;
    const lastAgeMs = last?.startedAt ? Math.max(0, now().getTime() - Date.parse(last.startedAt)) : null;
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      autonomy,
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
