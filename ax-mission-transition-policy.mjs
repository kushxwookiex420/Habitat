/**
 * Mission 191: one authoritative mission-status transition policy.
 *
 * Every mission-state mutation derives its valid statuses from MISSION_STATUSES. There is no second
 * status list and no caller-supplied whitelist. Ordinary execution, external outcomes and owner
 * approval are distinct transition types with distinct source and destination sets.
 *
 * Blocked missions have no ordinary outgoing transition. This module deliberately exposes no
 * owner-recovery transition: reopening a blocked mission needs its own explicit, owner-authenticated
 * workflow and audit evidence, which does not exist in this mission. A blocked mission therefore
 * remains blocked until such a workflow is designed and reviewed.
 */

export const MISSION_STATUSES = Object.freeze([
  "planned",
  "running",
  "blocked",
  "verification_failed",
  "approval_required",
  "completed",
  "rejected",
  "failed"
]);

const CANONICAL = new Set(MISSION_STATUSES);

// Derived, never independently authored. Only planned and running are executable mission states.
export const ACTIVE_MISSION_STATES = Object.freeze(
  MISSION_STATUSES.filter((status) => status === "planned" || status === "running")
);
const ACTIVE = new Set(ACTIVE_MISSION_STATES);

// Terminal statuses that ordinary execution must never reactivate. `failed` and
// `verification_failed` are also not executable by ordinary transitions; a new mission or a future
// owner workflow is needed to continue them.
export const TERMINAL_MISSION_STATUSES = Object.freeze(["completed", "rejected"]);

// Expected versions are JSON/SQLite safe integers. Keeping expected_version at most MAX_SAFE_INTEGER - 1
// makes the single next_version increment exactly representable as a JavaScript number. Migration 0042
// enforces the same numeric bounds in the database.
export const MAX_MISSION_VERSION = Number.MAX_SAFE_INTEGER - 1;
export const MAX_PERSISTED_MISSION_VERSION = Number.MAX_SAFE_INTEGER;

export const MISSION_TRANSITION_TYPES = Object.freeze([
  "execute",
  "external_outcome",
  "owner_approval",
  "repair"
]);

export const MISSION_TRANSITION_POLICIES = Object.freeze({
  execute: Object.freeze({
    from: ACTIVE_MISSION_STATES,
    to: Object.freeze(["running", "blocked", "verification_failed", "approval_required", "completed", "failed"])
  }),
  external_outcome: Object.freeze({
    from: ACTIVE_MISSION_STATES,
    to: Object.freeze(["running", "blocked", "verification_failed", "approval_required", "completed", "failed"])
  }),
  owner_approval: Object.freeze({
    from: Object.freeze(["approval_required", "running"]),
    to: Object.freeze(["running", "rejected"]),
    authority: "owner_attestation"
  }),
  // Bounded pipeline repair only. Never from blocked, completed, rejected or any unknown state.
  repair: Object.freeze({
    from: Object.freeze(["failed", "verification_failed"]),
    to: Object.freeze(["running"])
  })
});

export function isCanonicalMissionStatus(value) {
  return typeof value === "string" && CANONICAL.has(value);
}

export function isActiveMissionStatus(value) {
  return typeof value === "string" && ACTIVE.has(value);
}

/**
 * Expected version must be a safe, exact, positive integer number within the supported range.
 * Strings, booleans, fractions, null, undefined, NaN, Infinity, unsafe integers, out-of-range
 * values, negative values and objects are refused without coercion.
 */
export function validateExpectedVersion(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_MISSION_VERSION) {
    return { ok: false, code: "mission_version_invalid" };
  }
  return { ok: true, version: value };
}

export function validateMissionTransition({
  type,
  from,
  to,
  actor = null,
  reason = null,
  authority = null,
  evidence = null
} = {}) {
  if (!isCanonicalMissionStatus(from)) {
    return { ok: false, code: "mission_status_invalid", status: from ?? null, field: "from" };
  }
  if (!isCanonicalMissionStatus(to)) {
    return { ok: false, code: "mission_status_invalid", status: to ?? null, field: "to" };
  }
  if (!MISSION_TRANSITION_TYPES.includes(type)) {
    return { ok: false, code: "mission_transition_type_invalid", transitionType: type ?? null };
  }
  if (from === to) {
    // Same-status requests are not transitions. They must not advance a version, write a pending
    // ledger authorization or report success; metadata-only owner metadata is handled separately.
    return { ok: false, code: "mission_transition_noop", transitionType: type, from, to };
  }
  const policy = MISSION_TRANSITION_POLICIES[type];
  if (!policy.from.includes(from) || !policy.to.includes(to)) {
    const inactiveSource = ["execute", "external_outcome"].includes(type) && !policy.from.includes(from);
    return {
      ok: false,
      code: inactiveSource ? "mission_not_active" : "mission_transition_not_allowed",
      transitionType: type,
      from,
      to
    };
  }
  if (typeof actor !== "string" || !actor.trim()) {
    return { ok: false, code: "mission_actor_required", transitionType: type };
  }
  if (typeof reason !== "string" || !reason.trim()) {
    return { ok: false, code: "mission_reason_required", transitionType: type };
  }
  if (policy.authority === "owner_attestation") {
    if (!authority || typeof authority !== "object" ||
        authority.kind !== "owner_attestation" || authority.verified !== true ||
        typeof authority.actor !== "string" || !authority.actor.trim()) {
      return { ok: false, code: "owner_attestation_required", transitionType: type };
    }
    if (actor.trim() !== authority.actor.trim()) {
      return { ok: false, code: "owner_attestation_actor_mismatch", transitionType: type };
    }
  }
  if (to === "completed" && !(evidence && typeof evidence === "object" && !Array.isArray(evidence))) {
    return { ok: false, code: "mission_completion_evidence_required", transitionType: type };
  }
  return {
    ok: true,
    transitionType: type,
    from,
    to,
    actor: actor.trim().slice(0, 120),
    reason: reason === null || reason === undefined ? null : String(reason).slice(0, 500)
  };
}

/** Valid statuses in a SQL IN-list, derived from the single canonical list. */
export function missionStatusSqlList() {
  return MISSION_STATUSES.map((status) => "'" + status + "'").join(", ");
}

/** Executable mission statuses in a SQL IN-list, derived from ACTIVE_MISSION_STATES. */
export function activeMissionStatusSqlList() {
  return ACTIVE_MISSION_STATES.map((status) => "'" + status + "'").join(", ");
}
