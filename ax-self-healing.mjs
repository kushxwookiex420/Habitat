/**
 * Bounded self-healing foundation.
 *
 * This module composes existing pieces instead of creating a second control plane:
 *   - durable incident identity and deduplication: ax-recovery.mjs / ax-incident-repository.mjs
 *   - failure classification and retry backoff: ax-recovery-engine.mjs
 *
 * It adds the missing decision layer:
 *   observe -> diagnose -> propose -> bounded execute -> independently verify -> learn
 *
 * Safety rules:
 *   - Only four named, low-risk, reversible actions may run without owner approval:
 *     recheck_dependency, reconcile_health_observation, release_expired_lease, retry_read_only.
 *   - Every other action needs a single-use owner approval bound to the exact proposal.
 *   - Destructive or high-consequence actions are always refused.
 *   - UNKNOWN is never promoted to HEALTHY: missing or skipped observations stay UNKNOWN.
 *   - A repair is successful only when an independent verifier confirms its postcondition.
 *   - Retry and timeout budgets are enforced, failed attempts stay visible, and repeated loops
 *     back off and stop when the budget is exhausted.
 *   - Audit records are redacted and retained; credentials never enter them.
 */

import { createHash } from "node:crypto";
import { classifyFailure, nextRetry } from "./ax-recovery-engine.mjs";

export const SELF_HEALING_VERSION = 1;

export const HEALTH_STATES = Object.freeze(["HEALTHY", "DEGRADED", "FAILED", "UNKNOWN", "NOT_CONFIGURED"]);

export const DIAGNOSIS_CLASSES = Object.freeze([
  "transient",
  "persistent",
  "configuration",
  "dependency",
  "authorization",
  "safety",
  "unknown"
]);

export const RISK_LEVELS = Object.freeze(["low", "medium", "high", "prohibited"]);

/** The only actions that may ever execute without owner approval. */
export const AUTONOMOUS_ACTIONS = Object.freeze([
  "recheck_dependency",
  "reconcile_health_observation",
  "release_expired_lease",
  "retry_read_only"
]);

/** Actions that are explicitly approval-required even when described as reversible. */
export const APPROVAL_REQUIRED_ACTIONS = Object.freeze([
  "acknowledge_scheduler_overrun"
]);

/**
 * High-consequence verbs. An action matching this pattern is never permitted by this service,
 * even if a caller registers it or supplies an approval object. Those operations belong to a
 * separate, explicitly approved workflow.
 */
const PROHIBITED_ACTION = /deploy|migrat|d1[_-]?write|sql[_-]?write|delete|drop|truncate|revoke|rotate|credential|secret|pair|unpair|payment|purchase|refund|publish|external[_-]?message|provider[_-]?activat|production|customer[_-]?data|grant|permission/i;

export const SELF_HEALING_POLICY = Object.freeze({
  maxCostUsd: 0,
  defaultTimeoutMs: 5_000,
  maxTimeoutMs: 30_000,
  defaultMaxAttempts: 2,
  maxAttempts: 5,
  cooldownMs: 60_000,
  maxIncidentAttempts: 3,
  persistentAfterOccurrences: 3,
  maxRegressionsBeforeApproval: 3,
  maxEvidencePerIncident: 12,
  maxAuditEntries: 200,
  maxAttemptsRetained: 20
});

const SUBSYSTEMS = new Set([
  "api",
  "database",
  "scheduler",
  "recovery",
  "task_queue",
  "nexus_worker",
  "workforce",
  "missions",
  "provider_gateway",
  "device_bridge",
  "notifications",
  "configuration",
  "integration",
  "unknown"
]);

const SUBSYSTEM_BY_KIND_PREFIX = Object.freeze({
  scheduler: "scheduler",
  recovery: "recovery",
  queue: "task_queue",
  task: "task_queue",
  workers: "nexus_worker",
  worker: "nexus_worker",
  device: "device_bridge",
  notifications: "notifications",
  mission: "missions",
  missions: "missions",
  workforce: "workforce",
  provider: "provider_gateway",
  database: "database",
  storage: "database",
  api: "api"
});

const AUTONOMOUS_DEFAULTS = Object.freeze({
  recheck_dependency: {
    description: "Re-read a transient dependency once, without changing its state.",
    postcondition: "The dependency answers successfully on an independent read.",
    timeoutMs: 5_000,
    maxAttempts: 2,
    containment: "Read-only recheck. Stop after the retry budget; no state is changed.",
    risk: "low",
    permission: "autonomous_low_risk",
    estimatedCostUsd: 0
  },
  reconcile_health_observation: {
    description: "Discard a stale in-memory health observation and take a fresh one.",
    postcondition: "A fresh observation exists with evidence and replaces stale in-memory state.",
    timeoutMs: 2_000,
    maxAttempts: 1,
    containment: "Only in-memory observation state is replaced. Durable records are not changed.",
    risk: "low",
    permission: "autonomous_low_risk",
    estimatedCostUsd: 0
  },
  release_expired_lease: {
    description: "Release one expired, non-destructive lease after ownership and expiry are proven.",
    postcondition: "The lease is released and no live owner or destructive operation is affected.",
    timeoutMs: 5_000,
    maxAttempts: 1,
    containment: "Release only the proven expired lease. Never delete the task or its evidence.",
    risk: "low",
    permission: "autonomous_low_risk",
    estimatedCostUsd: 0
  },
  retry_read_only: {
    description: "Retry one idempotent read-only operation within a strict retry budget.",
    postcondition: "The idempotent read-only operation returns a complete, verified result.",
    timeoutMs: 5_000,
    maxAttempts: 2,
    containment: "Read-only operation only. Stop when attempts or timeout are exhausted.",
    risk: "low",
    permission: "autonomous_low_risk",
    estimatedCostUsd: 0
  }
});

const APPROVAL_DEFAULTS = Object.freeze({
  acknowledge_scheduler_overrun: {
    description: "Ask the owner to acknowledge the exact overrun tick and run one bounded tick.",
    postcondition: "A fresh bounded tick completes with outcome ok and durable ledger evidence.",
    timeoutMs: 120_000,
    maxAttempts: 1,
    containment: "No automatic retry. Acknowledgement is single-use and never changes limits or counters.",
    risk: "medium",
    permission: "owner_approval",
    estimatedCostUsd: 0
  },
  run_one_shot_recovery_tick: {
    description: "Ask the owner to run one bounded one-shot recovery tick from the owner entrypoint.",
    postcondition: "A fresh one-shot recovery tick completes ok and records capability evidence.",
    timeoutMs: 120_000,
    maxAttempts: 1,
    containment: "No automatic retry. Only the owner runs the one-shot tick; this service never triggers it.",
    risk: "medium",
    permission: "owner_approval",
    estimatedCostUsd: 0
  },
  notify_owner: {
    description: "Ask the owner to review the specific incident evidence; no automatic repair is available for this subsystem.",
    postcondition: "The owner reviews the evidence and records the next action for this incident.",
    timeoutMs: 60_000,
    maxAttempts: 1,
    containment: "No automatic repair. The incident stays open with its evidence and failed attempts visible.",
    risk: "medium",
    permission: "owner_approval",
    estimatedCostUsd: 0
  }
});

function clean(value, max = 200) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

function redactText(value, max = 400) {
  return clean(value, max)
    ? clean(value, max)
      .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
      .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}/g, "[redacted]")
      .replace(/\b(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    : null;
}

function digest(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex").slice(0, 24);
}

function words(value) {
  return [clean(value?.code, 120), clean(value?.message || value?.error, 300)].filter(Boolean).join(" ").toLowerCase();
}

function isProhibitedAction(action) {
  return PROHIBITED_ACTION.test(String(action || ""));
}

function normalizeRefs(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(item => redactText(typeof item === "string" ? item : JSON.stringify(item))).filter(Boolean))]
    .slice(0, SELF_HEALING_POLICY.maxEvidencePerIncident);
}

function inferSubsystem(incident = {}) {
  const explicit = clean(incident.subsystem, 60);
  if (explicit && SUBSYSTEMS.has(explicit)) return explicit;
  const prefix = String(incident.kind || "").split(".")[0].toLowerCase();
  return SUBSYSTEM_BY_KIND_PREFIX[prefix] || "unknown";
}

function isoOf(ms) {
  const value = Number(ms);
  return Number.isFinite(value) ? new Date(value).toISOString() : new Date().toISOString();
}

function leasePreconditions(context = {}) {
  const lease = context && typeof context.lease === "object" ? context.lease : null;
  if (!lease) return { ok: false, code: "lease_proof_missing" };
  const expiresMs = Date.parse(String(lease.expiresAt || ""));
  if (!Number.isFinite(expiresMs)) return { ok: false, code: "lease_expiry_missing" };
  if (!clean(lease.leaseId, 120)) return { ok: false, code: "lease_id_missing" };
  if (!clean(lease.owner, 120)) return { ok: false, code: "lease_owner_missing" };
  if (lease.ownershipVerified !== true) return { ok: false, code: "lease_ownership_unproven" };
  if (lease.destructive !== false) return { ok: false, code: "lease_not_proven_non_destructive" };
  return { ok: true, lease, expiresMs };
}

/** Deterministic approval digest bound to the exact proposal and action. */
export function proposalDigest(proposal = {}) {
  const canonical = [
    proposal.proposalId,
    proposal.incidentId,
    proposal.intendedAction,
    proposal.risk,
    proposal.expectedResult?.postcondition || proposal.postcondition,
    proposal.maxAttempts,
    proposal.timeoutMs
  ].map(value => String(value ?? "")).join("|");
  return "pd_" + createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** Build the single-use owner approval object for one exact proposal. */
export function createOwnerApproval(proposal, { approvedBy = "owner", approvedAt = new Date().toISOString(), expiresAt = null } = {}) {
  return {
    approvedBy: clean(approvedBy, 120) || "owner",
    approvedAt: clean(approvedAt, 40) || new Date().toISOString(),
    expiresAt: expiresAt ? clean(expiresAt, 40) : null,
    proposalId: proposal.proposalId,
    incidentId: proposal.incidentId,
    action: proposal.intendedAction,
    proposalDigest: proposalDigest(proposal)
  };
}

/**
 * Classification from evidence. Missing observation is UNKNOWN, never a guessed category.
 * `classifyFailure` supplies the transport/storage/credential vocabulary; this function maps it
 * onto the self-healing vocabulary and applies recurrence only when occurrence evidence exists.
 */
export function classifyDiagnosis({
  failure = null,
  incident = null,
  subsystem = null,
  operation = null,
  observed = true,
  state = null,
  evidenceRefs = [],
  occurrences = null,
  persistentAfter = SELF_HEALING_POLICY.persistentAfterOccurrences
} = {}) {
  const refs = normalizeRefs(evidenceRefs);
  const responsibleSubsystem = subsystem
    ? (SUBSYSTEMS.has(subsystem) ? subsystem : "unknown")
    : inferSubsystem(incident || {});
  const count = Number.isFinite(Number(occurrences))
    ? Number(occurrences)
    : Number(incident?.occurrences || 0);
  const hasFailure = failure && typeof failure === "object" && (failure.code || failure.message || failure.error || failure.httpStatus);
  const isObserved = observed !== false && state !== "UNKNOWN" && state !== "NOT_CONFIGURED" && (hasFailure || Boolean(incident) || state === "FAILED" || state === "DEGRADED");
  const evidence = {
    refs,
    observed: Boolean(isObserved),
    operation: clean(operation, 120) || null,
    state: state ? clean(state, 30) : null,
    occurrences: count || null,
    failureCode: clean(failure?.code, 80) || null,
    failureMessage: redactText(failure?.message || failure?.error, 240) || null
  };

  if (!isObserved) {
    return {
      category: "unknown",
      subsystem: responsibleSubsystem,
      observed: false,
      failedOperation: clean(operation, 120) || null,
      retryable: false,
      reason: "operation_not_observed",
      evidence
    };
  }
  // An incident with neither evidence nor a failure signal cannot be classified from evidence.
  if (!hasFailure && refs.length === 0 && !incident?.detail && !incident?.evidenceRefs?.length) {
    return {
      category: "unknown",
      subsystem: responsibleSubsystem,
      observed: false,
      failedOperation: clean(operation, 120) || null,
      retryable: false,
      reason: "evidence_insufficient",
      evidence
    };
  }

  const failureClass = hasFailure ? classifyFailure(failure) : null;
  const haystack = words(failure);
  const kind = String(incident?.kind || "").toLowerCase();
  const detail = String(incident?.detail || "").toLowerCase();
  const all = [haystack, kind, detail].filter(Boolean).join(" ");
  const repeated = count >= Math.max(2, Number(persistentAfter) || 3);

  let category = "unknown";
  let retryable = failureClass?.retryable === true;
  let reason = failureClass?.reason || "unclassified_failure_is_not_retried";

  if (/unsafe_recovery|approval_required|owner_required|policy_refus|prohibited|blocked_by_policy|safety|acknowledg|destructive/.test(all)) {
    category = "safety";
    retryable = false;
    reason = "safety_or_approval_boundary";
  } else if (["authentication", "permission"].includes(failureClass?.class) ||
    /unauthori[sz]ed|forbidden|credential|token|permission|auth(?:entication|orization)?/.test(all)) {
    category = "authorization";
    retryable = false;
    reason = "credential_or_permission_refused";
  } else if (/invalid_configuration|not_configured|unconfigured|missing[_ ]configuration|config|environment variable|missing key|not_mounted/.test(all) ||
    failureClass?.class === "invalid_task") {
    category = "configuration";
    retryable = false;
    reason = "configuration_or_input_invalid";
  } else if (/\bduration_exceeded\b|\binterrupted\b|\bexhausted\b|retry_ceiling|repeated|persistent|failure_threshold|stuck/.test(all)) {
    category = "persistent";
    retryable = false;
    reason = "repeated_or_bounded_failure";
  } else if (failureClass?.class === "external_dependency" || failureClass?.class === "database" ||
    /dependency|upstream|storage|\bd1\b|database|unavailable|econnrefused|econnaborted/.test(all)) {
    category = repeated ? "persistent" : "dependency";
    retryable = !repeated && (failureClass ? failureClass.retryable === true : /unavailable|econnrefused|econnaborted/.test(all));
    reason = repeated ? "dependency_failure_is_persistent" : (failureClass?.reason || "dependency_unavailable");
  } else if (["transient_infrastructure", "worker_crash", "adapter_failure"].includes(failureClass?.class) ||
    /transient|temporary|try again|worker[ _-]?crash|lease[ _-]?lost/.test(all)) {
    if (repeated) {
      category = "persistent";
      retryable = false;
      reason = "transient_failure_became_persistent";
    } else {
      category = "transient";
      retryable = failureClass ? failureClass.retryable === true || /transient|temporary/.test(all) : true;
      reason = failureClass?.reason || "transient_failure";
    }
  } else if (failureClass?.class === "verification_failure") {
    category = "persistent";
    retryable = false;
    reason = "independent_verification_did_not_pass";
  }

  return {
    category,
    subsystem: responsibleSubsystem,
    observed: true,
    failedOperation: clean(operation || failure?.operation || failure?.stage, 120) || null,
    retryable,
    reason,
    evidence
  };
}

function withTimeout(promise, ms) {
  return new Promise(resolve => {
    let done = false;
    const finish = timedOut => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ timedOut, value: null });
    };
    // Keep the timer referenced while we await the bounded action. An unref timer let the event
    // loop drain before the timeout could resolve when a stuck action had no other handle.
    const timer = setTimeout(() => finish(true), Math.max(1, Number(ms) || 1));
    Promise.resolve(promise).then(
      value => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ timedOut: false, value });
      },
      error => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ timedOut: false, error });
      }
    );
  });
}

export function createSelfHealingService({
  incidents = null,
  actions = {},
  audit = null,
  now = () => new Date().toISOString(),
  nowMs = () => Date.now(),
  policy = {},
  log = console
} = {}) {
  if (!incidents || typeof incidents.record !== "function" || typeof incidents.get !== "function") {
    throw new Error("The self-healing service needs the incident service.");
  }
  const limits = { ...SELF_HEALING_POLICY, ...(policy && typeof policy === "object" ? policy : {}) };
  const registry = new Map();
  const observations = new Map();
  const proposalStore = new Map();
  const auditLog = [];
  const consumedApprovals = new Set();
  const consumedDigests = new Set();

  function registerAction(name, config = {}) {
    const action = clean(name, 80);
    if (!action) return { ok: false, code: "action_name_required" };
    if (typeof config.execute !== "function") return { ok: false, code: "action_executor_required" };
    if (typeof config.verify !== "function") return { ok: false, code: "action_verifier_required" };
    if (isProhibitedAction(action)) return { ok: false, code: "action_prohibited" };
    const autonomous = AUTONOMOUS_ACTIONS.includes(action) && config.requiresApproval !== true;
    if (action === "retry_read_only" && config.idempotentReadOnly !== true) {
      return { ok: false, code: "read_only_idempotency_required" };
    }
    const defaults = AUTONOMOUS_DEFAULTS[action] || APPROVAL_DEFAULTS[action] || {};
    const timeoutMs = Math.max(1, Math.min(Number(config.timeoutMs) || defaults.timeoutMs || limits.defaultTimeoutMs, limits.maxTimeoutMs));
    const maxAttempts = Math.max(1, Math.min(Number(config.maxAttempts) || defaults.maxAttempts || limits.defaultMaxAttempts, limits.maxAttempts));
    registry.set(action, Object.freeze({
      name: action,
      autonomous,
      requiresApproval: !autonomous,
      risk: autonomous ? "low" : (config.risk && RISK_LEVELS.includes(config.risk) && config.risk !== "prohibited" ? config.risk : "medium"),
      permission: autonomous ? "autonomous_low_risk" : "owner_approval",
      description: clean(config.description, 240) || defaults.description || "Bound repair action.",
      postcondition: clean(config.postcondition, 240) || defaults.postcondition || "Independent postcondition confirms the repair.",
      containment: clean(config.containment || config.rollback, 300) || defaults.containment || "Contain and stop; no automatic retry.",
      timeoutMs,
      maxAttempts,
      estimatedCostUsd: Number.isFinite(Number(config.estimatedCostUsd)) ? Math.max(0, Number(config.estimatedCostUsd)) : (defaults.estimatedCostUsd || 0),
      execute: config.execute,
      verify: config.verify,
      idempotentReadOnly: config.idempotentReadOnly === true
    }));
    return { ok: true, action: registry.get(action) };
  }

  for (const [name, config] of Object.entries(actions || {})) {
    registerAction(name, config);
  }

  async function writeAudit(entry, { required = true } = {}) {
    const safe = {
      at: clean(entry?.at, 40) || now(),
      event: clean(entry?.event, 80) || "self_healing.event",
      actor: clean(entry?.actor, 120) || "self-healing",
      authorization: clean(entry?.authorization, 120) || null,
      incidentId: clean(entry?.incidentId, 100) || null,
      proposalId: clean(entry?.proposalId, 100) || null,
      action: clean(entry?.action, 80) || null,
      result: clean(entry?.result, 40) || null,
      code: clean(entry?.code, 80) || null,
      detail: redactText(entry?.detail, 300) || null,
      evidenceRefs: normalizeRefs(entry?.evidenceRefs)
    };
    auditLog.push(safe);
    if (auditLog.length > limits.maxAuditEntries) auditLog.splice(0, auditLog.length - limits.maxAuditEntries);
    if (typeof audit === "function") {
      try {
        const outcome = await audit({ ...safe });
        if (outcome && outcome.ok === false) {
          if (required) throw new Error(outcome.code || "audit_rejected");
          return { ok: false, code: outcome.code || "audit_rejected", entry: safe };
        }
      } catch (error) {
        if (required) throw error;
        return { ok: false, code: clean(error?.message, 80) || "audit_failed", entry: safe };
      }
    }
    return { ok: true, entry: safe };
  }

  function healthSnapshot(subsystem = null) {
    const rows = [...observations.values()].map(item => ({ ...item, evidenceRefs: [...item.evidenceRefs] }));
    const filtered = subsystem ? rows.filter(item => item.subsystem === subsystem) : rows;
    return {
      version: SELF_HEALING_VERSION,
      generatedAt: now(),
      subsystems: filtered,
      counts: {
        healthy: filtered.filter(item => item.state === "HEALTHY").length,
        degraded: filtered.filter(item => item.state === "DEGRADED").length,
        failed: filtered.filter(item => item.state === "FAILED").length,
        unknown: filtered.filter(item => item.state === "UNKNOWN").length,
        notConfigured: filtered.filter(item => item.state === "NOT_CONFIGURED").length
      }
    };
  }

  /**
   * Record one observation. A skipped or missing observation is UNKNOWN and creates no incident.
   * An observed failure creates or updates one persistent incident by fingerprint.
   */
  async function observe(input = {}) {
    const subsystem = clean(input.subsystem, 60);
    if (!subsystem || !SUBSYSTEMS.has(subsystem)) {
      return { ok: false, code: "known_subsystem_required" };
    }
    const at = clean(input.observedAt, 40) || now();
    const ms = nowMs();
    const previous = observations.get(subsystem) || {
      subsystem,
      state: "UNKNOWN",
      lastObservedAt: null,
      lastSuccessfulAt: null,
      consecutiveFailures: 0,
      failureStartedAt: null,
      durationMs: null,
      evidenceRefs: [],
      operation: null,
      source: null,
      failureCode: null,
      diagnosisCategory: null
    };
    const source = clean(input.source, 160) || null;
    const explicitState = clean(input.state, 30);
    const hasState = explicitState !== null || typeof input.healthy === "boolean";
    const observed = input.observed !== false && hasState && explicitState !== "UNKNOWN" && input.skipped !== true;
    const evidence = input.evidence && typeof input.evidence === "object" ? input.evidence : {};
    const refs = normalizeRefs(
      Array.isArray(input.evidenceRefs) && input.evidenceRefs.length
        ? input.evidenceRefs
        : Object.keys(evidence).length
          ? ["obs:" + subsystem + ":" + digest(JSON.stringify(evidence)).slice(0, 12)]
          : []
    );

    let state = "UNKNOWN";
    if (!observed) {
      state = "UNKNOWN";
    } else if (HEALTH_STATES.includes(explicitState)) {
      state = explicitState;
    } else if (input.healthy === true) {
      state = refs.length > 0 ? "HEALTHY" : "UNKNOWN";
    } else if (input.healthy === false) {
      state = input.failure ? "FAILED" : "DEGRADED";
    }
    // Evidence is required for HEALTHY. A missing check is never health.
    if (state === "HEALTHY" && refs.length === 0) state = "UNKNOWN";

    if (state === "HEALTHY") {
      const health = {
        ...previous,
        state: "HEALTHY",
        lastObservedAt: at,
        lastSuccessfulAt: at,
        consecutiveFailures: 0,
        failureStartedAt: null,
        durationMs: 0,
        evidenceRefs: refs,
        operation: clean(input.operation, 120) || null,
        source,
        failureCode: null,
        diagnosisCategory: null
      };
      observations.set(subsystem, health);
      return { ok: true, state: "HEALTHY", incident: null, diagnosis: null, health: { ...health, evidenceRefs: [...health.evidenceRefs] } };
    }

    if (state === "NOT_CONFIGURED") {
      const health = {
        ...previous,
        state: "NOT_CONFIGURED",
        lastObservedAt: at,
        consecutiveFailures: 0,
        failureStartedAt: null,
        durationMs: 0,
        evidenceRefs: refs.length ? refs : previous.evidenceRefs,
        operation: clean(input.operation, 120) || null,
        source,
        failureCode: null,
        diagnosisCategory: null
      };
      observations.set(subsystem, health);
      return { ok: true, state: "NOT_CONFIGURED", incident: null, diagnosis: null, health: { ...health, evidenceRefs: [...health.evidenceRefs] } };
    }

    if (state === "UNKNOWN") {
      const health = {
        ...previous,
        state: "UNKNOWN",
        lastObservedAt: at,
        evidenceRefs: refs.length ? refs : previous.evidenceRefs,
        operation: clean(input.operation, 120) || previous.operation || null,
        source: source || previous.source || null
      };
      observations.set(subsystem, health);
      return { ok: true, state: "UNKNOWN", incident: null, diagnosis: null, health: { ...health, evidenceRefs: [...health.evidenceRefs] } };
    }

    const failure = input.failure && typeof input.failure === "object"
      ? input.failure
      : { code: explicitState === "DEGRADED" ? "degraded" : "failed", message: clean(input.detail, 300) || state.toLowerCase() };
    const kind = clean(input.kind, 60) || subsystem + "." + (clean(failure.code, 40) || state.toLowerCase());
    const title = clean(input.title, 200) || subsystem + " " + state.toLowerCase();
    const detail = clean(input.detail || failure.message || failure.code, 400);
    const severity = ["info", "warning", "high", "critical"].includes(input.severity)
      ? input.severity
      : state === "FAILED" ? "high" : "warning";
    const diagnosis = classifyDiagnosis({
      failure,
      incident: { kind, subsystem, occurrences: (previous.consecutiveFailures || 0) + 1, evidenceRefs: refs, detail },
      subsystem,
      operation: input.operation,
      observed: true,
      state,
      evidenceRefs: refs,
      occurrences: (previous.consecutiveFailures || 0) + 1,
      persistentAfter: limits.persistentAfterOccurrences
    });
    const recorded = await incidents.record({
      kind,
      severity,
      subject: subsystem,
      title,
      detail,
      recommendation: clean(input.recommendation, 300) || null,
      safeAction: input.safeAction || null,
      observedAt: at,
      subsystem,
      operation: clean(input.operation, 120) || null,
      evidenceRefs: refs
    });
    if (!recorded.ok) return { ok: false, code: recorded.code || "incident_record_failed" };
    const incident = recorded.incident;
    const failureStartedAt = previous.failureStartedAt || incident.regressionStartedAt || incident.openedAt || incident.firstObservedAt || at;
    const startMs = Date.parse(failureStartedAt);
    const health = {
      subsystem,
      state,
      lastObservedAt: at,
      lastSuccessfulAt: previous.lastSuccessfulAt || null,
      consecutiveFailures: Number(previous.consecutiveFailures || 0) + 1,
      failureStartedAt,
      durationMs: Number.isFinite(startMs) ? Math.max(0, ms - startMs) : null,
      evidenceRefs: normalizeRefs([...previous.evidenceRefs, ...refs]),
      operation: clean(input.operation, 120) || null,
      source,
      failureCode: clean(failure.code, 80) || null,
      diagnosisCategory: diagnosis.category
    };
    observations.set(subsystem, health);
    return {
      ok: true,
      state,
      incident,
      created: recorded.created === true,
      reopened: recorded.reopened === true,
      diagnosis,
      health: { ...health, evidenceRefs: [...health.evidenceRefs] }
    };
  }

  async function diagnose(incidentOrId, context = {}) {
    const incident = typeof incidentOrId === "string"
      ? await incidents.get(incidentOrId)
      : (incidentOrId && typeof incidentOrId === "object" ? incidentOrId : null);
    if (!incident) return { ok: false, code: "incident_not_found" };
    const evidenceRefs = normalizeRefs([
      ...(Array.isArray(incident.evidenceRefs) ? incident.evidenceRefs : []),
      ...(Array.isArray(context.evidenceRefs) ? context.evidenceRefs : [])
    ]);
    const diagnosis = classifyDiagnosis({
      failure: context.failure || (incident.detail ? { code: incident.kind, message: incident.detail } : null),
      incident,
      subsystem: context.subsystem || incident.subsystem || inferSubsystem(incident),
      operation: context.operation || incident.operation || null,
      observed: context.observed !== false,
      state: context.state || null,
      evidenceRefs,
      occurrences: context.occurrences ?? incident.occurrences,
      persistentAfter: limits.persistentAfterOccurrences
    });
    return { ok: true, incidentId: incident.id, diagnosis };
  }

  function defaultActionFor(diagnosis, incident) {
    const kind = String(incident?.kind || "").toLowerCase();
    const code = String(diagnosis?.evidence?.failureCode || "").toLowerCase();
    const detail = String(incident?.detail || "").toLowerCase();
    if (diagnosis.subsystem === "scheduler" && (diagnosis.category === "safety" || /overrun|acknowledg|duration_exceeded/.test(kind + " " + code + " " + detail))) {
      return "acknowledge_scheduler_overrun";
    }
    if (diagnosis.subsystem === "recovery" && /duration_exceeded|interrupted|failed|degraded/.test(kind + " " + code + " " + detail)) {
      return "run_one_shot_recovery_tick";
    }
    // Only the D1 dependency recheck is a real autonomous runtime handler. Every other subsystem
    // gets an explicit owner-review proposal; this service does not guess a repair it cannot prove.
    if (diagnosis.subsystem === "database" && ["transient", "dependency", "persistent", "configuration", "authorization"].includes(diagnosis.category)) {
      return "recheck_dependency";
    }
    return "notify_owner";
  }

  /**
   * Generate a complete, deterministic repair proposal for one incident.
   */
  async function proposeRepair(incidentOrId, options = {}) {
    const incident = typeof incidentOrId === "string"
      ? await incidents.get(incidentOrId)
      : (incidentOrId && typeof incidentOrId === "object" ? incidentOrId : null);
    if (!incident) return { ok: false, code: "incident_not_found" };
    const diagnosed = await diagnose(incident, options.diagnosisContext || { failure: options.failure, operation: options.operation, state: options.state });
    if (!diagnosed.ok) return diagnosed;
    const diagnosis = diagnosed.diagnosis;
    const actionName = clean(options.action, 80) || defaultActionFor(diagnosis, incident);
    const registered = registry.get(actionName) || null;
    const prohibited = isProhibitedAction(actionName);
    const autonomous = !prohibited && AUTONOMOUS_ACTIONS.includes(actionName) && (registered ? registered.autonomous : true);
    const enforcement = registered || APPROVAL_DEFAULTS[actionName] || null;
    const risk = prohibited
      ? "prohibited"
      : autonomous
        ? "low"
        : (registered ? registered.risk : "medium");
    const requiresApproval = prohibited || !autonomous;
    const permission = prohibited ? "never" : autonomous ? "autonomous_low_risk" : "owner_approval";
    const expectedPostcondition = registered?.postcondition || enforcement?.postcondition ||
      (autonomous ? AUTONOMOUS_DEFAULTS[actionName]?.postcondition : null) ||
      "An independent verifier confirms the intended postcondition.";
    const timeoutMs = registered?.timeoutMs || enforcement?.timeoutMs || limits.defaultTimeoutMs;
    const maxAttempts = registered?.maxAttempts || enforcement?.maxAttempts || limits.defaultMaxAttempts;
    const proposalId = "prop_" + digest(incident.id + ":" + actionName);
    if (proposalStore.has(proposalId)) return { ok: true, proposal: proposalStore.get(proposalId), existing: true };

    const proposal = {
      proposalId,
      incidentId: incident.id,
      subsystem: diagnosis.subsystem,
      createdAt: now(),
      diagnosis,
      evidence: {
        refs: diagnosis.evidence.refs,
        observed: diagnosis.evidence.observed,
        operation: diagnosis.evidence.operation,
        failureCode: diagnosis.evidence.failureCode
      },
      intendedAction: actionName,
      action: actionName,
      description: clean(options.description, 240) || registered?.description || enforcement?.description || AUTONOMOUS_DEFAULTS[actionName]?.description ||
        (prohibited ? "Prohibited action. This service cannot perform it." : "Registered repair action."),
      risk: RISK_LEVELS.includes(risk) ? risk : "prohibited",
      permission,
      requiredPermission: permission,
      requiresApproval,
      autonomous,
      expectedResult: {
        postcondition: expectedPostcondition,
        description: clean(options.expectedResult, 240) || expectedPostcondition
      },
      postcondition: expectedPostcondition,
      timeoutMs,
      maxAttempts,
      retryLimit: maxAttempts,
      containment: clean(options.containment, 300) || registered?.containment || enforcement?.containment || AUTONOMOUS_DEFAULTS[actionName]?.containment || "Contain and stop; no automatic retry.",
      rollback: clean(options.rollback, 300) || registered?.containment || enforcement?.containment || AUTONOMOUS_DEFAULTS[actionName]?.containment || "Contain and stop; no automatic retry.",
      estimatedCostUsd: Number(options.estimatedCostUsd) > 0 ? Number(options.estimatedCostUsd) : 0,
      status: "proposed"
    };
    proposalStore.set(proposalId, proposal);
    await writeAudit({
      at: proposal.createdAt,
      event: "repair.proposed",
      actor: clean(options.proposedBy, 80) || "self-healing",
      authorization: "policy_evaluation",
      incidentId: incident.id,
      proposalId,
      action: actionName,
      result: proposal.status,
      code: prohibited ? "action_prohibited" : requiresApproval ? "owner_approval_required" : "autonomous_allowed",
      detail: diagnosis.reason,
      evidenceRefs: diagnosis.evidence.refs
    }, { required: false });
    return { ok: true, proposal, existing: false };
  }

  function approvalKey(approval) {
    return [approval.proposalId, approval.proposalDigest, approval.approvedBy, approval.approvedAt].join("|");
  }

  async function executeRepair(proposalId, { approval = null, actor = "self-healing", context = {} } = {}) {
    const proposal = proposalStore.get(String(proposalId || ""));
    if (!proposal) return { ok: false, code: "proposal_not_found" };
    if (proposal.status === "verified") return { ok: false, code: "proposal_already_verified", proposal };
    const actionName = proposal.intendedAction;
    const refuse = async (code, detail = null, extra = {}) => {
      await writeAudit({
        event: "repair.refused",
        actor,
        authorization: proposal.requiresApproval ? "owner_approval" : "autonomous_policy",
        incidentId: proposal.incidentId,
        proposalId: proposal.proposalId,
        action: actionName,
        result: "refused",
        code,
        detail,
        evidenceRefs: proposal.evidence?.refs || []
      }, { required: false });
      proposal.status = proposal.status === "proposed" ? "refused" : proposal.status;
      return { ok: false, code, proposal, ...extra };
    };

    if (proposal.risk === "prohibited" || isProhibitedAction(actionName)) {
      return refuse("action_prohibited", "This action can never be executed by the self-healing service.");
    }
    const config = registry.get(actionName);
    if (!config) return refuse("repair_not_registered", "No implementation is registered for this action.");
    if (!config.autonomous && !APPROVAL_REQUIRED_ACTIONS.includes(actionName) && !config.requiresApproval) {
      return refuse("action_not_allowed", "The action is not in the autonomous allowlist.");
    }
    if (actionName === "release_expired_lease") {
      const proof = leasePreconditions(context);
      if (!proof.ok) return refuse("preconditions_not_met", proof.code);
      if (proof.expiresMs > nowMs()) return refuse("preconditions_not_met", "lease_not_expired");
    }

    let incident = await incidents.get(proposal.incidentId);
    if (!incident) return refuse("incident_not_found");
    if (incident.status !== "open") return refuse("incident_closed", "The incident is not open.");

    const requiresApproval = proposal.requiresApproval || config.requiresApproval || proposal.estimatedCostUsd > limits.maxCostUsd ||
      Number(incident.regressionCount || 0) >= limits.maxRegressionsBeforeApproval;

    // Approval boundary: an explicit, exact, single-use owner approval is required. Actor labels do
    // not approve anything, and an approval for another proposal/action cannot be reused.
    let approvalRecord = null;
    if (requiresApproval) {
      if (!approval || typeof approval !== "object") {
        return refuse("owner_approval_required", "An explicit owner approval is required for this proposal.");
      }
      const exact = approval.proposalId === proposal.proposalId &&
        approval.incidentId === proposal.incidentId &&
        approval.action === actionName &&
        approval.proposalDigest === proposalDigest(proposal) &&
        typeof approval.approvedBy === "string" && /^owner(?::|$)/.test(approval.approvedBy.trim());
      if (!exact) return refuse("owner_approval_invalid", "The approval is not bound to this exact proposal.");
      if (approval.expiresAt && Date.parse(approval.expiresAt) <= nowMs()) {
        return refuse("owner_approval_expired", "The approval has expired.");
      }
      const key = approvalKey(approval);
      if (consumedApprovals.has(key) || consumedDigests.has(approval.proposalDigest + ":" + proposal.proposalId)) {
        return refuse("owner_approval_reused", "This approval was already consumed.");
      }
      approvalRecord = {
        approvedBy: clean(approval.approvedBy, 120),
        approvedAt: clean(approval.approvedAt, 40) || now(),
        proposalDigest: approval.proposalDigest
      };
    }

    // Retry and loop budget. Attempts persist in the incident record under recovery.selfHealing.
    const selfHealingState = incident.recovery && typeof incident.recovery.selfHealing === "object"
      ? incident.recovery.selfHealing
      : {};
    const history = Array.isArray(selfHealingState.attempts) ? selfHealingState.attempts : [];
    const attemptsForProposal = history.filter(item => item && item.proposalId === proposal.proposalId);
    const attemptsForIncident = history.filter(item => item && item.incidentId === proposal.incidentId);
    const maxAttempts = Math.max(1, Math.min(proposal.maxAttempts, limits.maxAttempts, limits.maxIncidentAttempts));
    if (attemptsForProposal.length >= maxAttempts || attemptsForIncident.length >= limits.maxIncidentAttempts) {
      proposal.status = "budget_exhausted";
      return refuse("retry_budget_exhausted", "The repair retry budget is exhausted; owner action is required.", {
        attempts: attemptsForProposal.length,
        maxAttempts
      });
    }
    // Cooldown after a failed or unverified attempt prevents tight automatic repair loops.
    const lastAttempt = attemptsForProposal[attemptsForProposal.length - 1] || null;
    if (lastAttempt && ["failed", "unverified", "timeout", "error"].includes(lastAttempt.result)) {
      const backoff = nextRetry({
        attempts: attemptsForProposal.length,
        failureClass: "transient_infrastructure",
        baseMs: Math.max(1, Number(limits.cooldownMs) || 60_000),
        maxMs: Math.max(1, Number(limits.cooldownMs) || 60_000) * 4,
        jitterRatio: 0,
        random: () => 0.5,
        maxAttempts
      });
      const nextAllowedMs = Date.parse(String(lastAttempt.finishedAt || lastAttempt.startedAt || "")) + Math.max(1, Number(limits.cooldownMs) || 60_000);
      if (nowMs() < nextAllowedMs) {
        return refuse("repair_cooldown", "The previous attempt failed; wait before another automatic attempt.", {
          nextAllowedAt: isoOf(nextAllowedMs),
          backoffMs: backoff.delayMs
        });
      }
    }

    const preAudit = await writeAudit({
      event: "repair.started",
      actor,
      authorization: requiresApproval ? "owner_approval:" + approvalRecord.approvedBy : "autonomous_policy",
      incidentId: proposal.incidentId,
      proposalId: proposal.proposalId,
      action: actionName,
      result: "started",
      code: requiresApproval ? "approved_single_use" : "allowlisted_low_risk",
      detail: proposal.description,
      evidenceRefs: proposal.evidence?.refs || []
    }, { required: true }).catch(error => ({ ok: false, code: clean(error?.message, 80) || "audit_unavailable" }));
    if (preAudit?.ok === false) {
      return { ok: false, code: "audit_unavailable", detail: preAudit.code, proposal };
    }
    if (requiresApproval && approvalRecord) {
      consumedApprovals.add(approvalKey(approval));
      consumedDigests.add(approval.proposalDigest + ":" + proposal.proposalId);
    }

    const startedAt = now();
    const startedMs = nowMs();
    const timeoutMs = Math.max(1, Math.min(Number(proposal.timeoutMs) || limits.defaultTimeoutMs, limits.maxTimeoutMs));
    const args = {
      incident,
      proposal,
      context,
      timeoutMs,
      by: actor,
      authorization: requiresApproval ? approvalRecord : { type: "autonomous_policy", policy: "low_risk_allowlist" },
      nowMs
    };

    let actionResult = null;
    let timedOut = false;
    let thrown = null;
    const executed = await withTimeout(Promise.resolve().then(() => config.execute(args)), timeoutMs);
    timedOut = executed.timedOut === true;
    if (!timedOut) {
      if (executed.error) thrown = executed.error;
      else actionResult = executed.value;
    }
    const actionOk = !timedOut && !thrown && actionResult && actionResult.ok === true;

    // Independent postcondition verification. The action's own claim of success is not enough.
    let verification = { configured: typeof config.verify === "function", verified: false, detail: "postcondition not checked" };
    if (!timedOut && typeof config.verify === "function") {
      const verified = await withTimeout(Promise.resolve().then(() => config.verify({
        incident,
        proposal,
        actionResult,
        actionOk,
        context,
        by: actor,
        nowMs
      })), Math.max(1, Math.min(timeoutMs, limits.maxTimeoutMs)));
      if (verified.timedOut) {
        verification = { configured: true, verified: false, detail: "postcondition verification timed out" };
      } else if (verified.error) {
        verification = { configured: true, verified: false, detail: redactText(verified.error?.message || verified.error, 240) };
      } else {
        const answer = verified.value && typeof verified.value === "object" ? verified.value : {};
        verification = {
          configured: true,
          verified: answer.verified === true,
          detail: redactText(answer.detail, 240) || (answer.verified === true ? "postcondition confirmed" : "postcondition not confirmed"),
          evidenceRefs: normalizeRefs(answer.evidenceRefs || [])
        };
      }
    } else if (timedOut) {
      verification = { configured: true, verified: false, detail: "action timed out before verification" };
    }

    const success = actionOk && verification.verified === true;
    const code = success ? "repair_verified"
      : timedOut ? "repair_timeout"
        : thrown ? "repair_failed"
          : actionOk && !verification.verified ? "postcondition_not_verified"
            : "repair_failed";
    const finishedAt = now();
    const finishedMs = nowMs();
    const attempt = {
      attemptId: "att_" + digest(proposal.proposalId + ":" + (history.length + 1) + ":" + startedAt),
      proposalId: proposal.proposalId,
      incidentId: proposal.incidentId,
      action: actionName,
      actor: clean(actor, 120) || "self-healing",
      authorization: requiresApproval
        ? { type: "owner_approval", approvedBy: approvalRecord.approvedBy, approvedAt: approvalRecord.approvedAt, proposalDigest: approvalRecord.proposalDigest }
        : { type: "autonomous_policy", policy: "low_risk_allowlist" },
      startedAt,
      finishedAt,
      durationMs: Math.max(0, finishedMs - startedMs),
      timeoutMs,
      result: success ? "verified" : timedOut ? "timeout" : actionOk ? "unverified" : "failed",
      code,
      detail: redactText(thrown?.message || actionResult?.detail || (timedOut ? "action exceeded timeout" : verification.detail), 300),
      postcondition: {
        configured: verification.configured === true,
        verified: verification.verified === true,
        detail: redactText(verification.detail, 240),
        evidenceRefs: normalizeRefs(verification.evidenceRefs || [])
      },
      containment: proposal.containment
    };

    const storedAttempts = [...history, attempt].slice(-limits.maxAttemptsRetained);
    let noted;
    try {
      noted = await incidents.noteRecovery({
        id: incident.id,
        recovery: {
          ...(incident.recovery && typeof incident.recovery === "object" ? incident.recovery : {}),
          selfHealing: {
            version: SELF_HEALING_VERSION,
            lastAttemptId: attempt.attemptId,
            attempts: storedAttempts
          }
        }
      });
    } catch (error) {
      noted = { ok: false, code: clean(error?.message, 80) || "attempt_record_failed" };
    }
    if (!noted || noted.ok === false) {
      proposal.status = "record_failed";
      await writeAudit({
        event: "repair.record_failed",
        actor,
        authorization: attempt.authorization.type,
        incidentId: proposal.incidentId,
        proposalId: proposal.proposalId,
        action: actionName,
        result: attempt.result,
        code: "attempt_record_failed",
        detail: attempt.detail,
        evidenceRefs: attempt.postcondition.evidenceRefs
      }, { required: false });
      return { ok: false, code: "attempt_record_failed", proposal, attempt, verification };
    }

    let resolved = null;
    if (success) {
      resolved = await incidents.resolve({
        id: incident.id,
        by: clean(actor, 120) || "self-healing",
        verification: {
          verified: true,
          detail: verification.detail,
          evidenceRefs: verification.evidenceRefs || []
        }
      });
      proposal.status = resolved?.ok ? "verified" : "resolve_failed";
    } else {
      proposal.status = timedOut ? "timed_out" : actionOk ? "unverified" : "failed";
    }

    await writeAudit({
      event: success ? "repair.verified" : timedOut ? "repair.timeout" : actionOk ? "repair.unverified" : "repair.failed",
      actor,
      authorization: attempt.authorization.type === "owner_approval"
        ? "owner_approval:" + attempt.authorization.approvedBy
        : "autonomous_policy",
      incidentId: proposal.incidentId,
      proposalId: proposal.proposalId,
      action: actionName,
      result: attempt.result,
      code,
      detail: attempt.detail,
      evidenceRefs: attempt.postcondition.evidenceRefs
    }, { required: false });

    return {
      ok: success && resolved?.ok === true,
      code,
      proposal,
      attempt,
      verification: attempt.postcondition,
      incident: resolved?.incident || noted.incident || null,
      approval: approvalRecord
    };
  }

  return Object.freeze({
    version: SELF_HEALING_VERSION,
    observe,
    diagnose,
    proposeRepair,
    executeRepair,
    registerAction,
    health: healthSnapshot,
    getProposal: id => proposalStore.get(String(id || "")) || null,
    listProposals: ({ incidentId = null, status = null } = {}) => [...proposalStore.values()]
      .filter(item => (incidentId ? item.incidentId === incidentId : true))
      .filter(item => (status ? item.status === status : true))
      .map(item => ({ ...item })),
    auditHistory: () => auditLog.map(item => ({ ...item, evidenceRefs: [...item.evidenceRefs] })),
    allowedAutonomousActions: AUTONOMOUS_ACTIONS.slice(),
    policy: Object.freeze({ ...limits })
  });
}
