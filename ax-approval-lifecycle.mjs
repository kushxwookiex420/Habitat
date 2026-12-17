/**
 * Mission 195: one authoritative approval lifecycle policy.
 *
 * Every approval decision mutation (status-changing owner transitions, same-status approvals,
 * revocations, intake creation, and repository metadata writes) is validated here. Approval state
 * is only derived from the approval entries themselves, never from generic mission metadata.
 *
 * States:
 *   pending  -> approved (owner attestation + consumed approve nonce + mission.approved event)
 *   pending  -> rejected (owner attestation + consumed reject nonce + mission.rejected event)
 *   pending  -> revoked  (owner device proof + mission.approval_revoked event)
 *   approved -> revoked  (owner device proof + mission.approval_revoked event)
 *   rejected, revoked are terminal and cannot be revived.
 *
 * Expiry is evaluated from `expiresAt` at decision/execution time; it is not a stored state.
 * An uncertain commit is a transport outcome, not an approval state; the durable nonce/ledger/event
 * rows and read-back reconciliation determine the committed state.
 */

export const APPROVAL_STATUSES = Object.freeze(["pending", "approved", "rejected", "revoked"]);
export const APPROVAL_TERMINAL_STATUSES = Object.freeze(["rejected", "revoked"]);
export const INITIAL_FORBIDDEN_MISSION_STATUSES = Object.freeze(["completed", "rejected"]);
export const APPROVAL_EVENT_TYPES = Object.freeze({
  approved: "mission.approved",
  rejected: "mission.rejected",
  revoked: "mission.approval_revoked"
});

const STATUS_SET = new Set(APPROVAL_STATUSES);

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
      out[key] = canonicalValue(item);
    }
    return out;
  }
  return value;
}

export function canonicalApprovalJson(value) {
  return JSON.stringify(canonicalValue(value));
}

export function isApprovalStatus(value) {
  return typeof value === "string" && STATUS_SET.has(value);
}

export function approvalStatusOf(approval) {
  if (!approval || typeof approval !== "object") return null;
  const status = approval.status === undefined || approval.status === null ? "pending" : approval.status;
  return isApprovalStatus(status) ? status : null;
}

export function approvalDecisionOf(approval) {
  const decision = approval?.decision;
  return decision === undefined || decision === null ? null : String(decision);
}

/**
 * Transition table for one approval entry. A no-op is not a transition.
 */
export function validateApprovalTransition({ from, to, decision = null, eventType = null } = {}) {
  if (!isApprovalStatus(from) || !isApprovalStatus(to)) {
    return { ok: false, code: "mission_approval_transition_denied", detail: "invalid_status" };
  }
  if (from === to) {
    return { ok: false, code: "mission_approval_transition_denied", detail: "no_transition" };
  }
  const normalizedDecision = decision === null || decision === undefined ? null : String(decision);
  if (from === "pending" && to === "approved") {
    if (normalizedDecision !== "approved" || (eventType && eventType !== APPROVAL_EVENT_TYPES.approved)) {
      return { ok: false, code: "mission_approval_transition_denied", detail: "approval_decision_mismatch" };
    }
    return { ok: true, from, to, eventType: APPROVAL_EVENT_TYPES.approved };
  }
  if (from === "pending" && to === "rejected") {
    if (normalizedDecision !== "rejected" || (eventType && eventType !== APPROVAL_EVENT_TYPES.rejected)) {
      return { ok: false, code: "mission_approval_transition_denied", detail: "rejection_decision_mismatch" };
    }
    return { ok: true, from, to, eventType: APPROVAL_EVENT_TYPES.rejected };
  }
  if ((from === "pending" || from === "approved") && to === "revoked") {
    if (normalizedDecision !== "revoked" || (eventType && eventType !== APPROVAL_EVENT_TYPES.revoked)) {
      return { ok: false, code: "mission_approval_transition_denied", detail: "revocation_decision_mismatch" };
    }
    return { ok: true, from, to, eventType: APPROVAL_EVENT_TYPES.revoked };
  }
  return { ok: false, code: "mission_approval_transition_denied", detail: "transition_not_allowed" };
}

export function validateInitialMissionStatus(status) {
  if (INITIAL_FORBIDDEN_MISSION_STATUSES.includes(status)) {
    return { ok: false, code: "mission_initial_status_not_allowed", status };
  }
  return { ok: true };
}

const APPROVAL_ID_PATTERN = /^\S{1,200}$/;

/** One unique, non-empty, whitespace-free approval id. */
export function validateApprovalIdentifier(value) {
  if (typeof value !== "string" || !APPROVAL_ID_PATTERN.test(value)) {
    return { ok: false, code: "mission_approval_id_invalid" };
  }
  return { ok: true, approvalId: value };
}

/** Approval ids must be valid and unique inside one mission. */
export function validateApprovalIdentitySet(approvals) {
  if (approvals === undefined || approvals === null) return { ok: true, approvalIds: [] };
  if (!Array.isArray(approvals)) return { ok: false, code: "mission_approval_invalid" };
  const seen = new Set();
  for (const approval of approvals) {
    if (!approval || typeof approval !== "object" || Array.isArray(approval)) {
      return { ok: false, code: "mission_approval_invalid" };
    }
    const checked = validateApprovalIdentifier(approval.id);
    if (!checked.ok) return { ok: false, code: "mission_approval_id_invalid", approvalId: approval.id ?? null };
    if (seen.has(checked.approvalId)) {
      return { ok: false, code: "mission_approval_id_duplicate", approvalId: checked.approvalId };
    }
    seen.add(checked.approvalId);
  }
  return { ok: true, approvalIds: [...seen] };
}

/**
 * Initial approval records must be pending, unsigned and uniquely identified. Authoritative decisions
 * are created only by the canonical transition/metadata lifecycle.
 */
export function validateInitialMissionApprovals(record) {
  const approvals = record?.approvals;
  if (approvals === undefined || approvals === null) return { ok: true, approvals: [] };
  if (!Array.isArray(approvals)) return { ok: false, code: "mission_approval_invalid" };
  const identities = validateApprovalIdentitySet(approvals);
  if (!identities.ok) return identities;
  for (const approval of approvals) {
    if (!approval || typeof approval !== "object" || Array.isArray(approval)) {
      return { ok: false, code: "mission_approval_invalid" };
    }
    const status = approval.status === undefined || approval.status === null ? "pending" : approval.status;
    if (status !== "pending") {
      return { ok: false, code: "mission_initial_approval_not_pending", approvalId: approval.id ?? null, status };
    }
    if (approval.decision !== undefined && approval.decision !== null) {
      return { ok: false, code: "mission_initial_approval_not_pending", approvalId: approval.id ?? null, decision: approval.decision };
    }
    if (approval.signed !== undefined && approval.signed !== null) {
      return { ok: false, code: "mission_initial_approval_not_pending", approvalId: approval.id ?? null, detail: "signed" };
    }
    if (approval.revokedAt !== undefined && approval.revokedAt !== null) {
      return { ok: false, code: "mission_initial_approval_not_pending", approvalId: approval.id ?? null, detail: "revoked" };
    }
  }
  return { ok: true, approvals };
}

export function approvalDiff(currentRecord, nextRecord) {
  const oldList = Array.isArray(currentRecord?.approvals) ? currentRecord.approvals : [];
  const newList = Array.isArray(nextRecord?.approvals) ? nextRecord.approvals : [];
  const oldMap = new Map();
  const newMap = new Map();
  for (const item of oldList) if (item && typeof item === "object" && item.id !== undefined) oldMap.set(String(item.id), item);
  for (const item of newList) if (item && typeof item === "object" && item.id !== undefined) newMap.set(String(item.id), item);
  const added = [];
  const removed = [];
  const changed = [];
  for (const [id, item] of newMap) {
    if (!oldMap.has(id)) {
      added.push({ id, after: item });
      continue;
    }
    const before = oldMap.get(id);
    if (canonicalApprovalJson(before) !== canonicalApprovalJson(item)) {
      const keys = new Set([...Object.keys(before), ...Object.keys(item)]);
      const changedKeys = [...keys].filter((key) => canonicalApprovalJson(before[key] ?? null) !== canonicalApprovalJson(item[key] ?? null)).sort();
      changed.push({
        id,
        before,
        after: item,
        fromStatus: approvalStatusOf(before),
        toStatus: approvalStatusOf(item),
        fromDecision: approvalDecisionOf(before),
        toDecision: approvalDecisionOf(item),
        changedKeys
      });
    }
  }
  for (const [id, item] of oldMap) if (!newMap.has(id)) removed.push({ id, before: item });
  // Entries without ids cannot be matched safely; any difference is a change.
  const oldUnidentified = oldList.filter(item => !item || typeof item !== "object" || item.id === undefined);
  const newUnidentified = newList.filter(item => !item || typeof item !== "object" || item.id === undefined);
  const unidentifiedChanged = canonicalApprovalJson(oldUnidentified) !== canonicalApprovalJson(newUnidentified);
  return {
    added,
    removed,
    changed,
    unidentifiedChanged,
    hasChanges: added.length > 0 || removed.length > 0 || changed.length > 0 || unidentifiedChanged
  };
}

const SIGNED_NONCE_PATTERN = /^[A-Za-z0-9._:-]{8,256}$/;

function approvalNonce(approval) {
  const nonce = approval?.signed?.nonce;
  return typeof nonce === "string" && SIGNED_NONCE_PATTERN.test(nonce) ? nonce : null;
}

const APPROVAL_TRANSITION_MUTABLE_KEYS = new Set([
  "status", "decision", "decidedAt", "decidedBy", "grantedAt", "signed",
  // The engine re-binds the persisted approval to the task's canonical action/target/params and
  // recomputes the fingerprint at decision time. The owner signature covers those task fields.
  "fingerprint", "action", "target", "params"
]);

const REVOCATION_MUTABLE_KEYS = new Set(["status", "decision", "revokedAt", "revokedBy", "revokeReason"]);

function onlyKeysChanged(change, allowed) {
  return change.changedKeys.every((key) => allowed.has(key));
}

export function validateApprovalMetadataChange({ currentRecord, nextRecord, event = null } = {}) {
  const oldIdentities = validateApprovalIdentitySet(currentRecord?.approvals);
  if (!oldIdentities.ok) return oldIdentities;
  const newIdentities = validateApprovalIdentitySet(nextRecord?.approvals);
  if (!newIdentities.ok) return newIdentities;
  const diff = approvalDiff(currentRecord, nextRecord);
  const eventType = event?.type || null;
  const payload = event && typeof event.payload === "object" && !Array.isArray(event.payload) ? event.payload : {};
  if (eventType === APPROVAL_EVENT_TYPES.approved) {
    if (nextRecord?.status !== "running") {
      return { ok: false, code: "mission_approval_event_invalid", detail: "status_mismatch" };
    }
    if (diff.added.length || diff.removed.length || diff.unidentifiedChanged) {
      return { ok: false, code: "mission_approval_metadata_immutable", detail: "approval_membership_change" };
    }
    if (diff.changed.length !== 1) {
      return {
        ok: false,
        code: diff.changed.length === 0 ? "mission_approval_transition_denied" : "mission_approval_metadata_immutable",
        detail: diff.changed.length === 0 ? "no_approval_change" : "multiple_approval_changes"
      };
    }
    const change = diff.changed[0];
    if (change.fromStatus !== "pending" || change.toStatus !== "approved" || change.toDecision !== "approved") {
      return { ok: false, code: "mission_approval_transition_denied", approvalId: change.id, detail: "not_pending_to_approved" };
    }
    if (!onlyKeysChanged(change, APPROVAL_TRANSITION_MUTABLE_KEYS)) {
      return { ok: false, code: "mission_approval_metadata_immutable", approvalId: change.id, detail: "immutable_field_changed" };
    }
    const nonce = approvalNonce(change.after);
    if (!nonce) {
      return { ok: false, code: "mission_approval_event_authorization_required", approvalId: change.id, detail: "signed_nonce_required" };
    }
    if (payload.nonce !== undefined && String(payload.nonce) !== nonce) {
      return { ok: false, code: "mission_approval_event_invalid", approvalId: change.id, detail: "event_nonce_mismatch" };
    }
    if (payload.approvalId !== undefined && payload.approvalId !== null && String(payload.approvalId) !== String(change.id)) {
      return { ok: false, code: "mission_approval_event_invalid", approvalId: change.id, detail: "event_approval_mismatch" };
    }
    return {
      ok: true,
      kind: "approved",
      approvalId: change.id,
      approval: change.after,
      nonce,
      approvalIds: [change.id]
    };
  }
  if (eventType === APPROVAL_EVENT_TYPES.revoked) {
    if (diff.added.length || diff.removed.length || diff.unidentifiedChanged) {
      return { ok: false, code: "mission_approval_metadata_immutable", detail: "approval_membership_change" };
    }
    if (diff.changed.length === 0) {
      return { ok: false, code: "mission_approval_transition_denied", detail: "no_approval_change" };
    }
    if (diff.changed.length !== 1) {
      return { ok: false, code: "approval_ambiguous", detail: "single_approval_required" };
    }
    const change = diff.changed[0];
    const transition = validateApprovalTransition({
      from: change.fromStatus,
      to: change.toStatus,
      decision: change.toDecision,
      eventType
    });
    if (!transition.ok) return { ...transition, approvalId: change.id };
    if (!onlyKeysChanged(change, REVOCATION_MUTABLE_KEYS)) {
      return { ok: false, code: "mission_approval_metadata_immutable", approvalId: change.id, detail: "immutable_field_changed" };
    }
    if (typeof change.after.revokedAt !== "string" || !change.after.revokedAt.trim()) {
      return { ok: false, code: "mission_approval_transition_denied", approvalId: change.id, detail: "revoked_at_required" };
    }
    if (typeof change.after.revokedBy !== "string" || !change.after.revokedBy.trim()) {
      return { ok: false, code: "mission_approval_transition_denied", approvalId: change.id, detail: "revoked_by_required" };
    }
    if (String(payload.approvalId ?? "") !== String(change.id)) {
      return { ok: false, code: "mission_approval_event_invalid", approvalId: change.id, detail: "event_approval_mismatch" };
    }
    return { ok: true, kind: "revoked", approvalId: change.id, approvalIds: [change.id], approvals: [change.after] };
  }
  if (eventType === APPROVAL_EVENT_TYPES.rejected) {
    return { ok: false, code: "mission_approval_event_invalid", detail: "same_status_rejection_not_supported" };
  }
  return { ok: false, code: "mission_approval_event_invalid", detail: "unsupported_event_type" };
}

/**
 * Validate the approval portion of a status-changing owner_approval transition. The transition
 * ledger event carries the exact approvalId/nonce and the new record must apply that one pending
 * approval; every other approval and approval membership stays unchanged.
 */
export function validateOwnerApprovalTransition({
  currentRecord, nextRecord, events = [], authority = null
} = {}) {
  const oldIdentities = validateApprovalIdentitySet(currentRecord?.approvals);
  if (!oldIdentities.ok) return oldIdentities;
  const newIdentities = validateApprovalIdentitySet(nextRecord?.approvals);
  if (!newIdentities.ok) return newIdentities;
  if (nextRecord?.status === "running") return validateOwnerEvent({ currentRecord, nextRecord, events, authority, requiredEvent: APPROVAL_EVENT_TYPES.approved, expectedStatus: "approved", decision: "approve" });
  if (nextRecord?.status === "rejected") return validateOwnerEvent({ currentRecord, nextRecord, events, authority, requiredEvent: APPROVAL_EVENT_TYPES.rejected, expectedStatus: "rejected", decision: "reject" });
  return { ok: false, code: "mission_approval_transition_denied", detail: "owner_transition_target_invalid" };
}

function validateOwnerEvent({ currentRecord, nextRecord, events, authority, requiredEvent, expectedStatus, decision }) {
  const matchingEvents = (Array.isArray(events) ? events : []).filter(event => event && event.type === requiredEvent);
  if (matchingEvents.length === 0) {
    return { ok: false, code: "mission_approval_event_authorization_required", detail: "owner_event_required" };
  }
  let payload = null;
  for (const event of matchingEvents) {
    const candidate = event.payloadObject && typeof event.payloadObject === "object" ? event.payloadObject : null;
    if (candidate && typeof candidate.nonce === "string" && candidate.nonce.trim() && typeof candidate.approvalId === "string" && candidate.approvalId.trim()) {
      payload = candidate;
      break;
    }
  }
  if (!payload) {
    return { ok: false, code: "mission_approval_event_authorization_required", detail: "owner_event_identity_required" };
  }
  const nonce = String(payload.nonce);
  const approvalId = String(payload.approvalId);
  if (!SIGNED_NONCE_PATTERN.test(nonce)) {
    return { ok: false, code: "mission_approval_event_authorization_required", detail: "owner_event_nonce_invalid" };
  }
  const diff = approvalDiff(currentRecord, nextRecord);
  if (diff.added.length || diff.removed.length || diff.unidentifiedChanged || diff.changed.length !== 1) {
    return { ok: false, code: "mission_approval_transition_denied", detail: "single_pending_approval_required" };
  }
  const change = diff.changed[0];
  if (String(change.id) !== approvalId) {
    return { ok: false, code: "mission_approval_transition_denied", approvalId, detail: "approval_id_mismatch" };
  }
  const transition = validateApprovalTransition({
    from: change.fromStatus,
    to: change.toStatus,
    decision: change.toDecision,
    eventType: requiredEvent
  });
  if (!transition.ok || change.fromStatus !== "pending" || change.toStatus !== expectedStatus || change.toDecision !== expectedStatus) {
    return { ok: false, code: "mission_approval_transition_denied", approvalId, detail: "approval_state_mismatch" };
  }
  if (!onlyKeysChanged(change, APPROVAL_TRANSITION_MUTABLE_KEYS)) {
    return { ok: false, code: "mission_approval_metadata_immutable", approvalId, detail: "immutable_field_changed" };
  }
  if (approvalNonce(change.after) !== nonce) {
    return { ok: false, code: "mission_approval_event_authorization_required", approvalId, detail: "signed_nonce_mismatch" };
  }
  if (String(change.before?.expiresAt ?? "") !== String(change.after?.expiresAt ?? "")) {
    return { ok: false, code: "mission_approval_metadata_immutable", approvalId, detail: "expiry_changed" };
  }
  if (!authority || typeof authority !== "object" || String(authority.nonce || "") !== nonce || String(authority.approvalId || "") !== approvalId) {
    return { ok: false, code: "mission_approval_event_authorization_required", approvalId, detail: "authority_identity_mismatch" };
  }
  return { ok: true, approvalId, nonce, decision, approvalIds: [approvalId] };
}
