/**
 * Provider-neutral execution bridge ledger operations.
 *
 * The bridge never talks to an agent provider. It owns the durable, authenticated lifecycle:
 *
 *   queued -> delivered -> acknowledged -> running -> completed
 *                 |                    |
 *                 +--- blocked / uncertain / failed / timed_out
 *
 * Mission 181 hardening:
 *   - mission identity is immutable and always read from the persisted task row;
 *   - missing mission rows fail closed at every transition;
 *   - blocked tasks never resume through worker progress;
 *   - lifecycle metadata, lease grants and detailed events are written by migration 0039
 *     triggers in the same statement as the authoritative task state change;
 *   - execution starts create a durable attempt with a stable idempotency key; expired started
 *     work is parked as uncertain instead of being auto-retried.
 */
import { timingSafeEqual } from "node:crypto";
import {
  TASK_BRIDGE_MIGRATION,
  bridgeLeaseGrant,
  completeTask,
  isActiveMissionStatus,
  missionGateRefusal,
  missionGateSql,
  missionTableState,
  readLeaseGrant,
  readTask,
  recordProgress,
  renewLease,
  startTask,
  sweepExpiredLeases,
  taskBridgeSchemaState,
  taskLeaseClock,
  taskMissionActive,
  verifyBridgeLeaseToken
} from "./ax-task-deliveries.mjs";

export { TASK_BRIDGE_MIGRATION };
export { completeTask, readTask, recordProgress, renewLease, startTask, sweepExpiredLeases, isActiveMissionStatus };

function clockFailure(clock) {
  return { ok: false, code: clock.code || "clock_unavailable" };
}

function transitionFailure(error, fallbackCode = "atomic_transition_failed") {
  const message = String(error?.message || error || "");
  if (/task_mission_identity_immutable/.test(message)) return { ok: false, code: "mission_identity_mismatch" };
  if (/blocker_requires_owner_recovery/.test(message)) return { ok: false, code: "blocker_requires_owner_recovery", state: "blocked" };
  if (/execution_receipt_exists/.test(message)) return { ok: false, code: "execution_receipt_exists" };
  if (/execution_adapter_unavailable/.test(message)) return { ok: false, code: "execution_adapter_unavailable" };
  return { ok: false, code: fallbackCode, retryable: false };
}

async function bridgePrecondition(query) {
  const schema = await taskBridgeSchemaState(query);
  if (!schema.ok) {
    return { ok: false, code: "bridge_schema_unavailable", uncertain: true, retryable: true, detail: "schema_probe_unavailable" };
  }
  if (schema.state === "incomplete") return { ok: false, code: "bridge_schema_incomplete", retryable: false };
  if (schema.state !== "present") return { ok: false, code: "bridge_migration_missing" };
  return null;
}

async function receiptMatches(query, taskId, receipt) {
  if (!receipt) return false;
  const rows = await query(
    "SELECT delivery_receipt FROM habitat_ax_task_lifecycle WHERE delivery_id = ? LIMIT 1",
    [String(taskId)]
  );
  const stored = String(rows?.[0]?.delivery_receipt || "");
  const given = String(receipt || "");
  if (!stored || !given) return false;
  const a = Buffer.from(stored);
  const b = Buffer.from(given);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function deliveryOutcome({ query, taskId, owner, leaseExpiresAt, iso, missionId = null, recovered = false } = {}) {
  let lifecycle;
  try {
    lifecycle = await query(
      "SELECT delivery_receipt, delivery_attempts FROM habitat_ax_task_lifecycle WHERE delivery_id = ? LIMIT 1",
      [String(taskId)]
    );
  } catch {
    return { ok: false, code: "delivery_receipt_unavailable", retryable: true, uncertain: true };
  }
  const receipt = String(lifecycle?.[0]?.delivery_receipt || "");
  if (!receipt) return { ok: false, code: "delivery_receipt_unavailable", retryable: true };
  const deliveryAttempts = Number(lifecycle?.[0]?.delivery_attempts || 1);
  let grant = { ok: false };
  try { grant = await readLeaseGrant({ query, taskId }); } catch { grant = { ok: false, code: "lease_grant_unavailable" }; }
  if (!grant.ok) {
    // A delivered row without readable lease fencing is not a complete claim outcome. Fail closed
    // so the caller retries and reconciles the exact grant instead of receiving null fencing.
    return {
      ok: false, code: "delivery_outcome_uncertain", uncertain: true, retryable: true,
      detail: grant.code || "lease_grant_unavailable"
    };
  }
  return {
    ok: true, taskId: String(taskId), state: "delivered", receipt, leaseOwner: String(owner),
    leaseExpiresAt, deliveryAttempts, missionId,
    leaseToken: grant.leaseToken,
    fencingVersion: grant.fencingVersion,
    serverTime: iso,
    ...(recovered ? { recovered: true, reconciled: true } : {})
  };
}

async function deliverOne({
  query, taskId, owner, leaseMs = 30000, now = null
} = {}) {
  if (!taskId || !owner) return { ok: false, code: "delivery_arguments_required" };
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  const at = clock.ms;
  const iso = clock.iso;
  const leaseExpiresAt = new Date(at + leaseMs).toISOString();
  const mission = await missionTableState(query);
  if (!mission.ok) {
    return { ok: false, code: "delivery_outcome_uncertain", uncertain: true, retryable: true, detail: mission.code };
  }
  const missionsAvailable = mission.available;
  let current;
  try { current = await readTask({ query, taskId }); } catch {
    return { ok: false, code: "delivery_outcome_uncertain", uncertain: true, retryable: true };
  }
  if (!current.ok) return current;
  if (current.task.mission_id !== null && current.task.mission_id !== undefined) {
    const mission = await taskMissionActive({ query, missionId: current.task.mission_id });
    if (!mission.ok) return { ok: false, code: mission.code || "mission_not_active", state: current.task.state };
  }
  if (current.task.state !== "queued") {
    if (current.task.state === "delivered" && String(current.task.lease_owner || "") === String(owner)) {
      if (current.task.lease_expires_at && String(current.task.lease_expires_at) > iso) {
        const replay = await deliveryOutcome({
          query, taskId, owner, leaseExpiresAt: current.task.lease_expires_at, iso,
          missionId: current.task.mission_id || null
        });
        return replay.ok ? { ...replay, replay: true, reconciled: true } : replay;
      }
      if (current.task.lease_expires_at && String(current.task.lease_expires_at) <= iso) {
        return { ok: false, code: "lease_expired", state: "delivered", leaseOwner: String(owner), leaseExpiresAt: current.task.lease_expires_at };
      }
    }
    const code = current.task.state === "delivered" ? "task_already_delivered"
      : current.task.state === "acknowledged" ? "task_already_acknowledged"
        : current.task.state === "blocked" ? "blocker_requires_owner_recovery"
          : "task_not_deliverable";
    return { ok: false, code, state: current.task.state };
  }
  const blocked = await query(
    "SELECT next_attempt_at FROM habitat_ax_task_lifecycle WHERE delivery_id = ? LIMIT 1",
    [String(taskId)]
  );
  const nextAttemptAt = blocked?.[0]?.next_attempt_at || null;
  if (nextAttemptAt && String(nextAttemptAt) > iso) {
    return { ok: false, code: "delivery_backoff", retryAt: String(nextAttemptAt), state: current.task.state };
  }
  let updated;
  try {
    updated = await query(
      "UPDATE habitat_ax_task_deliveries SET state = 'delivered', lease_owner = ?, lease_expires_at = ?, " +
        "last_error = NULL, updated_at = ? WHERE delivery_id = ? AND state = 'queued' " +
        "AND NOT EXISTS (SELECT 1 FROM habitat_ax_task_lifecycle l WHERE l.delivery_id = habitat_ax_task_deliveries.delivery_id " +
        "AND l.next_attempt_at IS NOT NULL AND l.next_attempt_at > ?)" +
        missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id") +
        " RETURNING delivery_id, mission_id",
      [String(owner), leaseExpiresAt, iso, String(taskId), iso]
    );
  } catch (error) {
    // The UPDATE may have committed before the transport failed. Reconcile from durable state:
    // an exact same-owner delivery is the committed outcome, a queued row proves rollback, and
    // an unreadable row stays explicitly uncertain instead of becoming success.
    let after;
    try { after = await readTask({ query, taskId }); } catch {
      return { ok: false, code: "delivery_outcome_uncertain", uncertain: true, retryable: true };
    }
    if (!after.ok) return after;
    let active = { ok: true };
    try {
      if (after.task.mission_id !== null && after.task.mission_id !== undefined) {
        active = await taskMissionActive({ query, missionId: after.task.mission_id });
      }
    } catch {
      return { ok: false, code: "delivery_outcome_uncertain", uncertain: true, retryable: true, state: after.task.state };
    }
    if (!active.ok) return { ok: false, code: active.code || "mission_not_active", state: after.task.state };
    if (after.task.state === "delivered" && String(after.task.lease_owner || "") === String(owner)) {
      if (after.task.lease_expires_at && String(after.task.lease_expires_at) > iso) {
        const exactGrant = String(after.task.lease_expires_at) === String(leaseExpiresAt);
        const outcome = await deliveryOutcome({
          query, taskId, owner, leaseExpiresAt: after.task.lease_expires_at, iso,
          missionId: after.task.mission_id || null, recovered: exactGrant
        });
        return outcome.ok ? { ...outcome, ...(exactGrant ? {} : { replay: true, reconciled: true }) } : outcome;
      }
      return { ok: false, code: "lease_expired", state: "delivered", leaseOwner: String(owner), leaseExpiresAt: after.task.lease_expires_at };
    }
    if (after.task.state === "delivered") return { ok: false, code: "task_already_delivered", state: "delivered" };
    if (after.task.state === "blocked") return { ok: false, code: "blocker_requires_owner_recovery", state: "blocked" };
    return transitionFailure(error, "delivery_transition_failed");
  }
  if (!Array.isArray(updated) || updated.length !== 1) {
    const after = await readTask({ query, taskId });
    if (!after.ok) return after;
    if (after.task.mission_id !== null && after.task.mission_id !== undefined) {
      const mission = await taskMissionActive({ query, missionId: after.task.mission_id });
      if (!mission.ok) return { ok: false, code: mission.code || "mission_not_active", state: after.task.state };
    }
    const latest = await query("SELECT next_attempt_at FROM habitat_ax_task_lifecycle WHERE delivery_id = ? LIMIT 1", [String(taskId)]);
    const retryAt = latest?.[0]?.next_attempt_at || null;
    if (retryAt && String(retryAt) > iso) return { ok: false, code: "delivery_backoff", retryAt: String(retryAt), state: after.task.state };
    if (after.task.state === "blocked") return { ok: false, code: "blocker_requires_owner_recovery", state: "blocked" };
    if (after.task.state === "delivered" && String(after.task.lease_owner || "") === String(owner)) {
      if (after.task.lease_expires_at && String(after.task.lease_expires_at) > iso) {
        const replay = await deliveryOutcome({
          query, taskId, owner, leaseExpiresAt: after.task.lease_expires_at, iso,
          missionId: after.task.mission_id || null
        });
        return replay.ok ? { ...replay, replay: true, reconciled: true } : replay;
      }
      if (after.task.lease_expires_at && String(after.task.lease_expires_at) <= iso) {
        return { ok: false, code: "lease_expired", state: "delivered", leaseOwner: String(owner), leaseExpiresAt: after.task.lease_expires_at };
      }
    }
    return { ok: false, code: after.task.state === "delivered" ? "task_already_delivered" : "task_not_deliverable", state: after.task.state };
  }
  return deliveryOutcome({
    query, taskId, owner, leaseExpiresAt, iso, missionId: updated[0].mission_id || null
  });
}

/** Deliver the oldest due queued task to an authenticated worker. Delivery is not execution. */
export async function deliverNextTask({ query, owner, leaseMs = 30000, now = null } = {}) {
  if (!owner) return { ok: false, code: "delivery_arguments_required" };
  const schemaFailure = await bridgePrecondition(query);
  if (schemaFailure) return schemaFailure;
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  const mission = await missionTableState(query);
  if (!mission.ok) {
    return { ok: false, code: "delivery_outcome_uncertain", uncertain: true, retryable: true, detail: mission.code };
  }
  const missionsAvailable = mission.available;
  const rows = await query(
    "SELECT d.delivery_id FROM habitat_ax_task_deliveries d " +
      "LEFT JOIN habitat_ax_task_lifecycle l ON l.delivery_id = d.delivery_id " +
      "WHERE d.state = 'queued' AND (l.next_attempt_at IS NULL OR l.next_attempt_at <= ?)" +
      missionGateSql(missionsAvailable, "d.mission_id") +
      " ORDER BY d.rowid LIMIT 1",
    [clock.iso]
  );
  const taskId = rows?.[0]?.delivery_id;
  if (!taskId) return { ok: false, code: "no_deliverable_task" };
  return deliverOne({ query, taskId, owner, leaseMs, now });
}

/** Deliver one exact queued task. The path id is the only candidate; no other row is touched. */
export async function deliverExpectedTask({
  query, taskId, owner, leaseMs = 30000, now = null
} = {}) {
  if (!taskId || !owner) return { ok: false, code: "delivery_arguments_required" };
  const schemaFailure = await bridgePrecondition(query);
  if (schemaFailure) return schemaFailure;
  return deliverOne({ query, taskId, owner, leaseMs, now });
}

/** Worker receipt acknowledgment: requires the exact live delivery receipt and lease owner. */
export async function acknowledgeTask({
  query, taskId, owner, receipt, leaseMs = 30000, leaseToken = null, fencingVersion = null, now = null
} = {}) {
  if (!taskId || !owner || !receipt) return { ok: false, code: "acknowledgement_arguments_required" };
  const schemaFailure = await bridgePrecondition(query);
  if (schemaFailure) return schemaFailure;
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  const atMs = clock.ms;
  const iso = clock.iso;
  const leaseExpiresAt = new Date(atMs + leaseMs).toISOString();
  let current;
  try { current = await readTask({ query, taskId }); } catch {
    return { ok: false, code: "acknowledgement_outcome_uncertain", uncertain: true, retryable: true };
  }
  if (!current.ok) return current;
  if (current.task.mission_id !== null && current.task.mission_id !== undefined) {
    const mission = await taskMissionActive({ query, missionId: current.task.mission_id });
    if (!mission.ok) return { ok: false, code: mission.code || "mission_not_active", state: current.task.state };
  }
  if (!(await receiptMatches(query, taskId, receipt))) {
    return { ok: false, code: "receipt_invalid", state: current.task.state };
  }
  const mission = await missionTableState(query);
  if (!mission.ok) {
    return { ok: false, code: "acknowledgement_outcome_uncertain", uncertain: true, retryable: true, detail: mission.code, state: current.task.state };
  }
  const missionsAvailable = mission.available;
  const grant = await bridgeLeaseGrant(query, { leaseToken, fencingVersion, requireAttempt: false });
  if (!grant.ok) return { ...grant, state: current.task.state };
  let updated;
  try {
    updated = await query(
      "UPDATE habitat_ax_task_deliveries SET state = 'acknowledged', lease_expires_at = ?, updated_at = ? " +
        "WHERE delivery_id = ? AND lease_owner = ? AND state = 'delivered' AND lease_expires_at IS NOT NULL " +
        "AND lease_expires_at > ? AND EXISTS (SELECT 1 FROM habitat_ax_task_lifecycle l WHERE l.delivery_id = habitat_ax_task_deliveries.delivery_id AND l.delivery_receipt = ?)" +
        missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id") + grant.sql +
        " RETURNING delivery_id",
      [leaseExpiresAt, iso, String(taskId), String(owner), iso, String(receipt), ...grant.params]
    );
  } catch (error) {
    let after;
    try { after = await readTask({ query, taskId }); } catch {
      return { ok: false, code: "acknowledgement_outcome_uncertain", uncertain: true, retryable: true };
    }
    if (!after.ok) return after;
    let active = { ok: true };
    try {
      if (after.task.mission_id !== null && after.task.mission_id !== undefined) {
        active = await taskMissionActive({ query, missionId: after.task.mission_id });
      }
    } catch {
      return { ok: false, code: "acknowledgement_outcome_uncertain", uncertain: true, retryable: true, state: after.task.state };
    }
    if (!active.ok) return { ok: false, code: active.code || "mission_not_active", state: after.task.state };
    if (String(after.task.lease_owner || "") === String(owner) && after.task.state === "acknowledged") {
      let matches = false;
      try { matches = await receiptMatches(query, taskId, receipt); } catch { matches = false; }
      if (matches && after.task.lease_expires_at && String(after.task.lease_expires_at) > iso) {
        let next = { ok: false };
        try { next = await readLeaseGrant({ query, taskId }); } catch { next = { ok: false }; }
        if (!next.ok) {
          return { ok: false, code: "acknowledgement_outcome_uncertain", uncertain: true, retryable: true, committed: true, detail: next.code || "lease_grant_unavailable" };
        }
        return {
          ok: true, taskId: String(taskId), state: "acknowledged", receiptVerified: true,
          leaseExpiresAt: after.task.lease_expires_at, replay: true, recovered: true, reconciled: true,
          leaseToken: next.leaseToken,
          fencingVersion: next.fencingVersion,
          serverTime: iso
        };
      }
      if (matches && after.task.lease_expires_at && String(after.task.lease_expires_at) <= iso) {
        return { ok: false, code: "lease_expired", state: "acknowledged" };
      }
    }
    if (String(after.task.lease_owner || "") !== String(owner) && ["delivered", "acknowledged"].includes(after.task.state)) {
      return { ok: false, code: "lease_not_held", state: after.task.state };
    }
    return transitionFailure(error, "acknowledgement_transition_failed");
  }
  if (Array.isArray(updated) && updated.length === 1) {
    const next = await readLeaseGrant({ query, taskId });
    if (!next.ok) {
      return { ok: false, code: "acknowledgement_outcome_uncertain", uncertain: true, retryable: true, committed: true, detail: next.code || "lease_grant_unavailable" };
    }
    return {
      ok: true, taskId: String(taskId), state: "acknowledged", receiptVerified: true, leaseExpiresAt, replay: false,
      leaseToken: next.leaseToken,
      fencingVersion: next.fencingVersion,
      serverTime: iso
    };
  }
  if (String(current.task.lease_owner || "") !== String(owner) && ["delivered", "acknowledged"].includes(current.task.state)) {
    return { ok: false, code: "lease_not_held", state: current.task.state };
  }
  if (grant.bridge) {
    const tokenCheck = await verifyBridgeLeaseToken({ query, taskId, leaseToken });
    if (!tokenCheck.ok) return { ok: false, code: tokenCheck.code, state: current.task.state };
  }
  if (current.task.state === "acknowledged" &&
      String(current.task.lease_owner || "") === String(owner) &&
      current.task.lease_expires_at && String(current.task.lease_expires_at) > iso) {
    const next = await readLeaseGrant({ query, taskId });
    if (!next.ok) {
      return { ok: false, code: "acknowledgement_outcome_uncertain", uncertain: true, retryable: true, committed: true, detail: next.code || "lease_grant_unavailable" };
    }
    return {
      ok: true, taskId: String(taskId), state: "acknowledged", receiptVerified: true,
      leaseExpiresAt: current.task.lease_expires_at, replay: true,
      leaseToken: next.leaseToken,
      fencingVersion: next.fencingVersion,
      serverTime: iso
    };
  }
  if (current.task.state === "delivered" && String(current.task.lease_owner || "") === String(owner) &&
      current.task.lease_expires_at && String(current.task.lease_expires_at) <= iso) {
    return { ok: false, code: "lease_expired", state: current.task.state };
  }
  return { ok: false, code: "task_not_acknowledgeable", state: current.task.state };
}

/** Separate execution-start acknowledgment with the same receipt and live lease. */
export async function acknowledgeExecutionStart({
  query, taskId, owner, receipt, leaseToken = null, now = null
} = {}) {
  if (!taskId || !owner) return { ok: false, code: "start_arguments_required" };
  const schema = await taskBridgeSchemaState(query);
  if (!schema.ok) {
    return { ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, committed: null, detail: "schema_probe_unavailable" };
  }
  if (schema.state === "incomplete") {
    return { ok: false, code: "bridge_schema_incomplete", retryable: false, committed: null };
  }
  if (schema.state !== "present") return { ok: false, code: "bridge_migration_missing" };
  // Mission gate precedes receipt and token checks so a missing or inactive mission can never be
  // masked by an authentication error; active tasks still require both receipt and token below.
  let current;
  try { current = await readTask({ query, taskId }); } catch {
    return { ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, detail: "task_read_unavailable" };
  }
  if (!current.ok) return current;
  let inactive = null;
  try { inactive = await missionGateRefusal(query, current.task); } catch {
    return { ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, state: current.task.state, detail: "mission_read_unavailable" };
  }
  if (inactive) return inactive;
  if (!receipt) return { ok: false, code: "start_arguments_required", state: current.task.state };
  let receiptOk = false;
  try { receiptOk = await receiptMatches(query, taskId, receipt); } catch {
    return { ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, state: current.task.state, detail: "receipt_read_unavailable" };
  }
  if (!receiptOk) {
    return { ok: false, code: "receipt_invalid", state: current.task.state };
  }
  const started = await startTask({ query, taskId, owner, leaseToken, now });
  if (!started.ok) return started;
  return { ...started, receiptVerified: true };
}

/** Report validated progress; only the live authenticated lease owner may write. */
export async function reportProgress({ query, taskId, owner, note, missionId, leaseToken = null, fencingVersion = null, now = null } = {}) {
  return recordProgress({ query, taskId, owner, state: "running", note, missionId, leaseToken, fencingVersion, now });
}

/** Report a blocker. The task parks in `blocked`; only an explicit owner recovery requeues it. */
export async function reportBlocker({ query, taskId, owner, note, missionId, leaseToken = null, fencingVersion = null, now = null } = {}) {
  return recordProgress({ query, taskId, owner, state: "blocked", note, missionId, leaseToken, fencingVersion, now });
}

/**
 * Park a running execution whose outcome is uncertain (adapter crash, lost result, renewal loss).
 * The attempt is retained as uncertain and an escalation is created atomically by migration 0039.
 * No automatic retry is permitted from this state; owner recovery is required.
 */
export async function reportExecutionUncertain({
  query, taskId, owner, note = null, leaseToken = null, now = null
} = {}) {
  if (!taskId || !owner) return { ok: false, code: "uncertain_arguments_required" };
  const schemaFailure = await bridgePrecondition(query);
  if (schemaFailure) return schemaFailure;
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  const iso = clock.iso;
  const mission = await missionTableState(query);
  if (!mission.ok) {
    return { ok: false, code: "execution_outcome_uncertain", uncertain: true, retryable: true, detail: mission.code };
  }
  const missionsAvailable = mission.available;
  const grant = await bridgeLeaseGrant(query, { leaseToken, requireAttempt: true });
  if (!grant.ok) return { ...grant };
  let updated;
  try {
    updated = await query(
      "UPDATE habitat_ax_task_deliveries SET state = 'blocked', lease_expires_at = NULL, " +
        "last_error = 'execution_outcome_uncertain', updated_at = ? " +
        "WHERE delivery_id = ? AND lease_owner = ? AND state = 'running' AND lease_expires_at > ?" +
        missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id") + grant.sql + " RETURNING delivery_id",
      [iso, String(taskId), String(owner), iso, ...grant.params]
    );
  } catch (error) {
    return transitionFailure(error, "uncertain_transition_failed");
  }
  if (Array.isArray(updated) && updated.length === 1) {
    return { ok: true, taskId: String(taskId), state: "blocked", code: "execution_outcome_uncertain", note: note ? String(note).slice(0, 240) : null };
  }
  const current = await readTask({ query, taskId });
  if (!current.ok) return current;
  const active = current.task.mission_id === null || current.task.mission_id === undefined
    ? { ok: true } : await taskMissionActive({ query, missionId: current.task.mission_id });
  if (!active.ok) return { ok: false, code: active.code || "mission_not_active", state: current.task.state };
  if (current.task.state === "running") {
    if (String(current.task.lease_owner || "") !== String(owner)) return { ok: false, code: "lease_not_held", state: current.task.state };
    const tokenCheck = await verifyBridgeLeaseToken({ query, taskId, leaseToken });
    if (!tokenCheck.ok) return { ok: false, code: tokenCheck.code, state: current.task.state };
    if (!current.task.lease_expires_at || String(current.task.lease_expires_at) <= iso) return { ok: false, code: "lease_expired", state: current.task.state };
    return { ok: false, code: "task_not_running", state: current.task.state };
  }
  if (current.task.state === "blocked") {
    if (grant.bridge) {
      if (String(current.task.lease_owner || "") !== String(owner)) return { ok: false, code: "lease_not_held", state: current.task.state };
      const tokenCheck = await verifyBridgeLeaseToken({ query, taskId, leaseToken });
      if (!tokenCheck.ok) return { ok: false, code: tokenCheck.code, state: current.task.state };
    }
    return { ok: true, taskId: String(taskId), state: "blocked", code: "execution_outcome_uncertain", replay: true };
  }
  return { ok: false, code: "task_not_running", state: current.task.state };
}

/**
 * Park a delivered task whose kind has no supported bridge adapter, instead of leaving it
 * delivered until timeout or pretending it executed. Requires the live delivery receipt.
 */
export async function parkUndeliverableTask({
  query, taskId, owner, receipt, reason = "unsupported_task_kind", leaseToken = null, now = null
} = {}) {
  if (!taskId || !owner || !receipt) return { ok: false, code: "adapter_unavailable_arguments_required" };
  const schemaFailure = await bridgePrecondition(query);
  if (schemaFailure) return schemaFailure;
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  const iso = clock.iso;
  const current = await readTask({ query, taskId });
  if (!current.ok) return current;
  if (current.task.mission_id !== null && current.task.mission_id !== undefined) {
    const mission = await taskMissionActive({ query, missionId: current.task.mission_id });
    if (!mission.ok) return { ok: false, code: mission.code || "mission_not_active", state: current.task.state };
  }
  if (!(await receiptMatches(query, taskId, receipt))) return { ok: false, code: "receipt_invalid", state: current.task.state };
  const mission = await missionTableState(query);
  if (!mission.ok) {
    return { ok: false, code: "delivery_outcome_uncertain", uncertain: true, retryable: true, detail: mission.code, state: current.task.state };
  }
  const missionsAvailable = mission.available;
  const cleanReason = String(reason || "unsupported_task_kind").slice(0, 120);
  const lastError = "execution_adapter_unavailable:" + cleanReason;
  const grant = await bridgeLeaseGrant(query, { leaseToken, requireAttempt: false });
  if (!grant.ok) return { ...grant, state: current.task.state };
  let updated;
  try {
    updated = await query(
      "UPDATE habitat_ax_task_deliveries SET state = 'blocked', last_error = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ? " +
        "WHERE delivery_id = ? AND state = 'delivered' AND lease_owner = ? AND lease_expires_at IS NOT NULL AND lease_expires_at > ? " +
        "AND EXISTS (SELECT 1 FROM habitat_ax_task_lifecycle l WHERE l.delivery_id = habitat_ax_task_deliveries.delivery_id AND l.delivery_receipt = ?)" +
        missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id") + grant.sql + " RETURNING delivery_id",
      [lastError, iso, String(taskId), String(owner), iso, String(receipt), ...grant.params]
    );
  } catch (error) {
    return transitionFailure(error, "adapter_unavailable_transition_failed");
  }
  if (Array.isArray(updated) && updated.length === 1) {
    return { ok: true, taskId: String(taskId), state: "blocked", code: "execution_adapter_unavailable", reason: cleanReason, lastError };
  }
  if (current.task.state === "blocked" && String(current.task.last_error || "").startsWith("execution_adapter_unavailable")) {
    if (grant.bridge) {
      const tokenCheck = await verifyBridgeLeaseToken({ query, taskId, leaseToken });
      if (!tokenCheck.ok) return { ok: false, code: tokenCheck.code, state: current.task.state };
    }
    return { ok: true, taskId: String(taskId), state: "blocked", code: "execution_adapter_unavailable", replay: true, lastError: current.task.last_error };
  }
  if (current.task.state === "running" || current.task.state === "delivered") {
    if (String(current.task.lease_owner || "") !== String(owner)) return { ok: false, code: "lease_not_held", state: current.task.state };
    const tokenCheck = await verifyBridgeLeaseToken({ query, taskId, leaseToken });
    if (!tokenCheck.ok) return { ok: false, code: tokenCheck.code, state: current.task.state };
  }
  return { ok: false, code: "task_not_parkable", state: current.task.state };
}

/** Verify that the caller still holds a live, mission-authorized running lease. */
export async function verifyTaskLease({ query, taskId, owner, leaseToken = null, now = null } = {}) {
  if (!taskId || !owner) return { ok: false, code: "lease_arguments_required" };
  const current = await readTask({ query, taskId });
  if (!current.ok) return current;
  const task = current.task;
  if (String(task.lease_owner || "") !== String(owner)) return { ok: false, code: "lease_not_held", state: task.state };
  if (task.state !== "running") return { ok: false, code: "task_not_running", state: task.state };
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  if (task.mission_id !== null && task.mission_id !== undefined) {
    const mission = await taskMissionActive({ query, missionId: task.mission_id });
    if (!mission.ok) return { ok: false, code: mission.code || "mission_not_active", state: task.state };
  }
  if (!task.lease_expires_at || String(task.lease_expires_at) <= clock.iso) {
    return { ok: false, code: "lease_expired", state: task.state };
  }
  const tokenCheck = await verifyBridgeLeaseToken({ query, taskId, leaseToken });
  if (!tokenCheck.ok) return { ok: false, code: tokenCheck.code, state: task.state };
  if (tokenCheck.bridge) {
    const attempts = await query(
      "SELECT 1 FROM habitat_ax_task_execution_attempts WHERE delivery_id = ? AND status = 'in_flight' " +
        "AND lease_owner = ? ORDER BY attempt_no DESC LIMIT 1",
      [String(taskId), String(owner)]
    );
    if (!(attempts || []).length) return { ok: false, code: "lease_not_held", state: task.state };
  }
  return {
    ok: true, state: task.state, leaseExpiresAt: task.lease_expires_at,
    fencingVersion: tokenCheck.bridge ? tokenCheck.fencingVersion : null, serverTime: clock.iso
  };
}

/**
 * Owner-authenticated safe manual recovery. Only a blocked or timed_out task can be requeued, the
 * mission gate still applies, the reason is recorded, open escalations are resolved, and the number
 * of manual recoveries is bounded. The update is a compare-and-swap on task state, mission identity
 * and the recovery budget; lifecycle counters, token rotation, escalation resolution and the audit
 * event are committed by the 0039 trigger in the same statement.
 */
export async function manualRecoverTask({
  query, taskId, actor, reason, confirm, now = null, maxManualRecoveries = 1
} = {}) {
  if (!taskId || !actor) return { ok: false, code: "manual_recovery_arguments_required" };
  if (confirm !== "requeue") return { ok: false, code: "manual_recovery_confirmation_required" };
  const why = String(reason || "").trim();
  if (why.length < 3) return { ok: false, code: "manual_recovery_reason_required" };
  const schemaFailure = await bridgePrecondition(query);
  if (schemaFailure) return schemaFailure;
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  const iso = clock.iso;
  const current = await readTask({ query, taskId });
  if (!current.ok) return current;
  if (current.task.mission_id !== null && current.task.mission_id !== undefined) {
    const mission = await taskMissionActive({ query, missionId: current.task.mission_id });
    if (!mission.ok) return { ok: false, code: mission.code || "mission_not_active", state: current.task.state };
  }
  if (!["blocked", "timed_out"].includes(String(current.task.state))) {
    return { ok: false, code: "task_not_recoverable", state: current.task.state };
  }
  const lifecycle = await query(
    "SELECT manual_recoveries FROM habitat_ax_task_lifecycle WHERE delivery_id = ? LIMIT 1",
    [String(taskId)]
  );
  const already = Number(lifecycle?.[0]?.manual_recoveries || 0);
  const maxAllowed = Math.max(1, Number(maxManualRecoveries) || 1);
  if (already >= maxAllowed) {
    return { ok: false, code: "manual_recovery_limit_reached", state: current.task.state };
  }
  const openEscalations = await query(
    "SELECT escalation_id FROM habitat_ax_task_escalations WHERE delivery_id = ? AND status = 'open' ORDER BY created_at ASC, escalation_id ASC",
    [String(taskId)]
  );
  const mission = await missionTableState(query);
  if (!mission.ok) {
    return { ok: false, code: "manual_recovery_outcome_uncertain", uncertain: true, retryable: true, detail: mission.code, state: current.task.state };
  }
  const missionsAvailable = mission.available;
  const marker = JSON.stringify({ manualRecovery: true, actor: String(actor).slice(0, 80), reason: why.slice(0, 280) });
  let updated;
  try {
    updated = await query(
      "UPDATE habitat_ax_task_deliveries SET state = 'queued', lease_owner = NULL, lease_expires_at = NULL, " +
        "last_error = ?, updated_at = ? " +
        "WHERE delivery_id = ? AND state = ? AND mission_id IS ?" +
        missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id") +
        " AND (SELECT COALESCE(manual_recoveries, 0) FROM habitat_ax_task_lifecycle WHERE delivery_id = ?) < ? " +
        "RETURNING delivery_id",
      [marker, iso, String(taskId), String(current.task.state), current.task.mission_id ?? null, String(taskId), maxAllowed]
    );
  } catch (error) {
    return transitionFailure(error, "manual_recovery_transition_failed");
  }
  if (!Array.isArray(updated) || updated.length !== 1) {
    const after = await readTask({ query, taskId });
    if (!after.ok) return after;
    if (after.task.mission_id !== null && after.task.mission_id !== undefined) {
      const mission = await taskMissionActive({ query, missionId: after.task.mission_id });
      if (!mission.ok) return { ok: false, code: mission.code || "mission_not_active", state: after.task.state };
    }
    return { ok: false, code: "task_not_recoverable", state: after.task.state };
  }
  const nextLifecycle = await query(
    "SELECT manual_recoveries FROM habitat_ax_task_lifecycle WHERE delivery_id = ? LIMIT 1",
    [String(taskId)]
  );
  const nextManual = Number(nextLifecycle?.[0]?.manual_recoveries || already + 1);
  return {
    ok: true, taskId: String(taskId), state: "queued", manualRecoveries: nextManual,
    resolvedEscalations: (openEscalations || []).map((row) => row.escalation_id)
  };
}

/** Complete read-back: task row, bridge lifecycle summary, append-only events, attempts and escalations. */
export async function readTaskHistory({ query, taskId, owner = null, now = null } = {}) {
  if (!taskId) return { ok: false, code: "task_id_required" };
  const schemaFailure = await bridgePrecondition(query);
  if (schemaFailure) return schemaFailure;
  const current = await readTask({ query, taskId });
  if (!current.ok) return current;
  const lifecycleRows = await query(
    "SELECT delivery_id, delivery_attempts, manual_recoveries, delivered_at, acknowledged_at, started_at, finished_at, " +
      "timeout_reason, next_attempt_at, updated_at, " +
      "CASE WHEN delivery_receipt IS NULL OR delivery_receipt = '' THEN 0 ELSE 1 END AS receipt_recorded " +
      "FROM habitat_ax_task_lifecycle WHERE delivery_id = ? LIMIT 1",
    [String(taskId)]
  );
  const events = await query(
    "SELECT id, event_type, from_state, to_state, actor, detail, created_at " +
      "FROM habitat_ax_task_lifecycle_events WHERE delivery_id = ? ORDER BY id ASC LIMIT 500",
    [String(taskId)]
  );
  const escalations = await query(
    "SELECT escalation_id, delivery_id, mission_id, reason, status, attempts, detail, created_at, resolved_at, resolved_by, resolution " +
      "FROM habitat_ax_task_escalations WHERE delivery_id = ? ORDER BY created_at ASC, escalation_id ASC LIMIT 100",
    [String(taskId)]
  );
  let attempts = [];
  try {
    const rows = await query(
      "SELECT id, attempt_no, lease_owner, idempotency_key, status, evidence, started_at, finished_at, updated_at " +
        "FROM habitat_ax_task_execution_attempts WHERE delivery_id = ? ORDER BY attempt_no ASC, id ASC LIMIT 100",
      [String(taskId)]
    );
    attempts = rows || [];
  } catch {
    attempts = [];
  }
  const row = lifecycleRows?.[0] || null;
  const task = current.task;
  let lease = null;
  if (owner) {
    const clock = await taskLeaseClock(query, now);
    if (!clock.ok) {
      lease = { live: false, code: clock.code || "clock_unavailable", expiresAt: task.lease_expires_at || null, serverTime: null };
    } else {
      const active = task.mission_id === null || task.mission_id === undefined
        ? { ok: true } : await taskMissionActive({ query, missionId: task.mission_id });
      const grant = await readLeaseGrant({ query, taskId });
      const ownerMatches = String(task.lease_owner || "") === String(owner);
      const running = task.state === "running";
      const unexpired = Boolean(task.lease_expires_at && String(task.lease_expires_at) > clock.iso);
      const live = Boolean(active.ok && ownerMatches && running && unexpired);
      const code = live ? null : !active.ok ? (active.code || "mission_not_active")
        : !ownerMatches ? "lease_not_held" : !running ? "task_not_running" : "lease_expired";
      lease = {
        live, code, expiresAt: task.lease_expires_at || null, serverTime: clock.iso,
        fencingVersion: grant.ok ? grant.fencingVersion : null,
        leaseOwner: task.lease_owner || null
      };
    }
  }
  return {
    ok: true,
    task,
    lifecycle: row ? {
      delivery_id: row.delivery_id,
      delivery_attempts: Number(row.delivery_attempts || 0),
      manual_recoveries: Number(row.manual_recoveries || 0),
      delivered_at: row.delivered_at || null,
      acknowledged_at: row.acknowledged_at || null,
      started_at: row.started_at || null,
      finished_at: row.finished_at || null,
      timeout_reason: row.timeout_reason || null,
      next_attempt_at: row.next_attempt_at || null,
      updated_at: row.updated_at || null,
      receipt_recorded: Boolean(Number(row.receipt_recorded || 0))
    } : null,
    events: events || [],
    escalations: escalations || [],
    attempts: attempts || [],
    lease
  };
}

/** Owner-visible escalation inbox listing. */
export async function listEscalations({ query, status = "open", limit = 50 } = {}) {
  const schemaFailure = await bridgePrecondition(query);
  if (schemaFailure) return schemaFailure;
  const wanted = String(status || "open");
  if (!["open", "resolved", "all"].includes(wanted)) return { ok: false, code: "escalation_status_invalid" };
  const size = Math.min(100, Math.max(1, Number(limit) || 50));
  const rows = wanted === "all"
    ? await query(
      "SELECT escalation_id, delivery_id, mission_id, reason, status, attempts, detail, created_at, resolved_at, resolved_by, resolution " +
        "FROM habitat_ax_task_escalations ORDER BY created_at DESC, escalation_id DESC LIMIT ?",
      [size]
    )
    : await query(
      "SELECT escalation_id, delivery_id, mission_id, reason, status, attempts, detail, created_at, resolved_at, resolved_by, resolution " +
        "FROM habitat_ax_task_escalations WHERE status = ? ORDER BY created_at DESC, escalation_id DESC LIMIT ?",
      [wanted, size]
    );
  return { ok: true, escalations: rows || [], status: wanted, limit: size };
}
