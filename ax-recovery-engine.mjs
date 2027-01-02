/**
 * Recovery and failure policy — the safety core of Habitat's autonomous supervisor.
 *
 * WHY THIS MODULE EXISTS
 * ----------------------
 * A worker can die between "the adapter did the thing" and "the result was recorded". When that
 * happens the only safe question is not "can we retry?" but "do we know what already happened?".
 * This module answers that question with rules, not heuristics: an interrupted task is resumed only
 * when a durable, verified checkpoint proves where execution stopped, the idempotency identity
 * still matches, and the adapter is known not to have crossed an external boundary since that
 * checkpoint. Anything less is `recovery_required` — a human decision, not a guess.
 *
 * It is deliberately pure: no I/O, no timers, no storage, no randomness that cannot be injected.
 * That is what makes "never blindly repeat a side effect" testable rather than aspirational, and it
 * is why the supervisor can run this decision on every tick without spending anything.
 */

export const RECOVERY_DECISIONS = Object.freeze([
  "resume",
  "requeue",
  "recovery_required",
  "no_action"
]);

export const FAILURE_CLASSES = Object.freeze([
  "transient_infrastructure",
  "authentication",
  "database",
  "worker_crash",
  "invalid_task",
  "adapter_failure",
  "verification_failure",
  "permission",
  "external_dependency"
]);

/** Classes that a bounded retry may attempt. Everything else escalates instead of repeating. */
const RETRYABLE_CLASSES = Object.freeze(new Set([
  "transient_infrastructure",
  "database",
  "worker_crash",
  "adapter_failure",
  "external_dependency"
]));

const TERMINAL_STATUSES = Object.freeze(new Set(["completed", "failed", "cancelled", "done"]));
const ACTIVE_STATUSES = Object.freeze(new Set(["working", "claimed", "running"]));
const KNOWN_PHASES = Object.freeze(new Set(["before_execution", "after_execution", "mid_execution", "after_verified_step"]));

function text(value) {
  return String(value == null ? "" : value).trim();
}

function finiteInteger(value, fallback = 0) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(0, Math.trunc(numeric));
}

function ageOf(task, now) {
  const candidates = [task?.updatedAt, task?.claimedAt, task?.startedAt, task?.createdAt];
  for (const candidate of candidates) {
    const at = Date.parse(text(candidate));
    if (Number.isFinite(at)) return Math.max(0, Number(now) - at);
  }
  return null;
}

function checkpointEvidence(checkpoint) {
  if (!checkpoint || typeof checkpoint !== "object") return null;
  return {
    id: checkpoint.id == null ? null : String(checkpoint.id),
    verified: checkpoint.verified === true,
    phase: text(checkpoint.phase) || null
  };
}

function evidenceOf({ task, checkpoint, attempts, leaseExpired, adapterSideEffects, autonomyLevel, ageMs }) {
  return {
    taskId: task?.id == null ? null : String(task.id),
    status: text(task?.status) || null,
    attempts: finiteInteger(attempts),
    leaseExpired: leaseExpired === true,
    checkpoint: checkpointEvidence(checkpoint),
    adapterSideEffects: adapterSideEffects === true,
    autonomyLevel: Number.isFinite(Number(autonomyLevel)) ? Number(autonomyLevel) : 0,
    ageMs: ageMs == null ? null : Math.max(0, Math.trunc(ageMs))
  };
}

function blocked({ reason, requiresOwner = false, evidence, intended = "recovery_required" }) {
  return {
    decision: "recovery_required",
    actionable: false,
    intended,
    safe: false,
    reason,
    requiresOwner,
    evidence
  };
}

/**
 * Decide what may happen to an interrupted or suspicious task.
 *
 * Order matters and is load-bearing: every safety refusal is evaluated before autonomy is
 * considered, so a higher autonomy level can never turn an unsafe resume into an allowed one.
 * `actionable` is true only for a decision that both is safe and is permitted at this level.
 */
export function decideRecovery({
  task = null,
  checkpoint = null,
  attempts = 0,
  maxAttempts = 3,
  leaseExpired = false,
  autonomyLevel = 0,
  adapterSideEffects = false,
  idempotencyMatches = null,
  now = Date.now(),
  staleMs = 15 * 60 * 1000
} = {}) {
  const status = text(task?.status).toLowerCase();
  const attemptCount = finiteInteger(attempts);
  const limit = Math.max(1, finiteInteger(maxAttempts, 3));
  const level = Math.max(0, finiteInteger(autonomyLevel));
  const ageMs = ageOf(task, now);
  const evidence = evidenceOf({ task, checkpoint, attempts: attemptCount, leaseExpired, adapterSideEffects, autonomyLevel: level, ageMs });

  if (!task || typeof task !== "object" || !status) {
    return blocked({ reason: "task_unreadable", evidence });
  }

  if (TERMINAL_STATUSES.has(status)) {
    return { decision: "no_action", actionable: false, intended: "no_action", safe: true, reason: "already_terminal", requiresOwner: false, evidence };
  }

  // A missing checkpoint means the last known position is unknown. That is never recoverable by
  // guessing: re-running could repeat an operation whose result was never persisted.
  if (!checkpoint || typeof checkpoint !== "object") {
    return blocked({ reason: "no_checkpoint", evidence });
  }

  if (checkpoint.verified !== true) {
    return blocked({ reason: "checkpoint_not_verified", evidence });
  }

  const phase = text(checkpoint.phase);
  if (!phase || phase === "unknown" || !KNOWN_PHASES.has(phase)) {
    return blocked({ reason: "checkpoint_phase_unknown", evidence });
  }

  // The rule that prevents duplicate external actions: a side-effecting adapter is resumable only
  // when the checkpoint explicitly records that no external effect had completed at that point.
  if (adapterSideEffects === true && checkpoint.externalEffectCompleted !== false) {
    return blocked({ reason: "side_effect_may_have_occurred", evidence });
  }

  if (idempotencyMatches === false) {
    return blocked({ reason: "idempotency_mismatch", evidence });
  }

  if (attemptCount >= limit) {
    return blocked({ reason: "retry_ceiling", requiresOwner: true, evidence });
  }

  if (status === "queued") {
    return { decision: "no_action", actionable: false, intended: "no_action", safe: true, reason: "already_queued", requiresOwner: false, evidence };
  }

  if (status === "blocked" || status === "recovery_required") {
    return blocked({ reason: "already_awaiting_owner", requiresOwner: true, evidence });
  }

  const active = ACTIVE_STATUSES.has(status);
  if (!active) {
    return { decision: "no_action", actionable: false, intended: "no_action", safe: true, reason: "no_interruption_detected", requiresOwner: false, evidence };
  }

  const stale = ageMs !== null && ageMs >= Math.max(1, finiteInteger(staleMs, 15 * 60 * 1000));
  if (!leaseExpired && !stale) {
    return { decision: "no_action", actionable: false, intended: "no_action", safe: true, reason: "still_progressing", requiresOwner: false, evidence };
  }

  // Observe-only is the default. The decision is still reported as `intended` so an operator can
  // see what Habitat would do, but nothing is applied and nothing is claimed to have been applied.
  const intended = leaseExpired ? "requeue" : "resume";
  if (level < 1) {
    return {
      decision: "no_action",
      actionable: false,
      intended,
      safe: true,
      reason: "observe_only",
      requiresOwner: false,
      evidence
    };
  }

  return {
    decision: intended,
    actionable: true,
    intended,
    safe: true,
    reason: leaseExpired ? "lease_expired_safe_to_requeue" : "stalled_with_verified_checkpoint",
    requiresOwner: false,
    evidence
  };
}

/**
 * Classify a failure so retry policy is decided by kind, not by hope.
 * Authentication, permission, invalid input and failed verification are never retried: repeating
 * them cannot succeed and, for verification, would hide the finding instead of escalating it.
 */
export function classifyFailure(input = {}) {
  const source = input && typeof input === "object" ? input : { message: String(input) };
  const code = text(source.code || source.errorCode);
  const httpStatus = Number.isFinite(Number(source.httpStatus)) ? Number(source.httpStatus) : null;
  const message = text(source.message || source.error || "");
  const stage = text(source.stage).toLowerCase();
  const haystack = [code, message].filter(Boolean).join(" ").toLowerCase();

  if (httpStatus === 403 && /permission|forbidden|not_authorized_to/.test(haystack)) {
    return { class: "permission", transient: false, retryable: false, reason: "forbidden_by_policy" };
  }
  if (httpStatus === 401 || httpStatus === 403 || /(^|[^a-z])(auth|token|unauthori[sz]ed|forbidden)/.test(haystack)) {
    return { class: "authentication", transient: false, retryable: false, reason: "credential_or_scope_rejected" };
  }
  if (/verification[ _-]?fail|verify[ _-]?fail|mismatch|did not match|verification_mismatch/.test(haystack)) {
    return { class: "verification_failure", transient: false, retryable: false, reason: "independent_verification_did_not_pass" };
  }
  if (/invalid_objective|invalid_input|invalid_plan|invalid_transition|validation|bad_request|malformed/.test(haystack) || httpStatus === 400 || httpStatus === 422) {
    return { class: "invalid_task", transient: false, retryable: false, reason: "input_rejected_before_execution" };
  }
  if (/worker[ _-]?crash|lease[ _-]?lost|lease_lost|process[ _-]?exit|worker[ _-]?died|killed/.test(haystack)) {
    return { class: "worker_crash", transient: true, retryable: true, reason: "worker_disappeared_mid_execution" };
  }
  if (/\bd1\b|sqlite|database|no such table|schema|tables? missing|d1_query/.test(haystack)) {
    return { class: "database", transient: true, retryable: true, reason: "storage_unavailable_or_schema_missing" };
  }
  if (/external[ _-]?dependency|upstream|dependency_unavailable|provider_unavailable|third[ _-]?party/.test(haystack)) {
    return { class: "external_dependency", transient: true, retryable: true, reason: "an_external_system_is_not_answering" };
  }
  if (/adapter|enoent/.test(haystack) || (stage === "adapter" && /timeout|exceeded/.test(haystack))) {
    return { class: "adapter_failure", transient: true, retryable: true, reason: "adapter_failed_while_bounded" };
  }
  if ((httpStatus !== null && httpStatus >= 500) || /timeout|timed out|etimedout|econnreset|econnrefused|econnaborted|epipe|socket|network|5\d\d/.test(haystack)) {
    return { class: "transient_infrastructure", transient: true, retryable: true, reason: "transient_transport_or_availability_failure" };
  }
  return {
    class: "transient_infrastructure",
    transient: false,
    retryable: false,
    reason: "unclassified_failure_is_not_retried"
  };
}

/**
 * Bounded exponential backoff with jitter in both directions.
 * A ceiling is a stop, not a longer wait: when attempts are exhausted the caller escalates.
 */
export function nextRetry({
  attempts = 1,
  failureClass = "transient_infrastructure",
  baseMs = 1000,
  maxMs = 60000,
  jitterRatio = 0.2,
  random = Math.random,
  maxAttempts = 3
} = {}) {
  const attemptCount = Math.max(1, finiteInteger(attempts, 1));
  const limit = Math.max(1, finiteInteger(maxAttempts, 3));
  const ceiling = Math.max(1, finiteInteger(maxMs, 60000));
  const base = Math.max(1, finiteInteger(baseMs, 1000));
  const ratio = Math.min(1, Math.max(0, Number.isFinite(Number(jitterRatio)) ? Number(jitterRatio) : 0.2));
  const kind = text(failureClass) || "transient_infrastructure";

  if (!RETRYABLE_CLASSES.has(kind)) {
    return { retry: false, delayMs: 0, ceilingHit: false, reason: "non_retryable_class:" + kind };
  }
  if (attemptCount >= limit) {
    return { retry: false, delayMs: 0, ceilingHit: true, reason: "retry_ceiling" };
  }

  const exponent = Math.min(attemptCount - 1, 30);
  const raw = Math.min(ceiling, base * 2 ** exponent);
  const sample = Math.min(1, Math.max(0, Number(typeof random === "function" ? random() : 0.5) || 0));
  const offset = raw * ratio * (sample * 2 - 1);
  const delayMs = Math.min(ceiling, Math.max(0, Math.round(raw + offset)));
  return {
    retry: true,
    delayMs: Number.isFinite(delayMs) ? delayMs : ceiling,
    ceilingHit: false,
    reason: "backoff_attempt_" + attemptCount + "_of_" + limit
  };
}
