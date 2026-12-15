/**
 * Provider-neutral execution bridge ledger operations.
 *
 * The bridge never talks to an agent provider. It owns the durable, authenticated lifecycle:
 *
 *   queued -> delivered -> acknowledged -> running -> completed
 *                 |                    |
 *                 +--- blocked / failed / timed_out
 *
 * Every transition uses the storage lease clock and the same mission-state gate as the task
 * ledger. Delivery is a distinct persisted state with a verifiable receipt; acknowledgment and
 * execution start are separate authenticated writes. Append-only history and owner-visible
 * escalations live in migration 0038. Legacy claim paths fail closed when 0038 is present.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  TASK_BRIDGE_MIGRATION,
  appendTaskLifecycleEvent,
  completeTask,
  isActiveMissionStatus,
  missionGateSql,
  missionTableAvailable,
  readTask,
  recordProgress,
  startTask,
  sweepExpiredLeases,
  taskBridgeAvailable,
  taskLeaseClock,
  taskMissionActive
} from "./ax-task-deliveries.mjs";

export { TASK_BRIDGE_MIGRATION };

function clockFailure(clock) {
  return { ok: false, code: clock.code || "clock_unavailable" };
}

async function ensureLifecycleRow(query, taskId, iso) {
  await query(
    "INSERT INTO habitat_ax_task_lifecycle (delivery_id, updated_at) VALUES (?, ?) " +
      "ON CONFLICT(delivery_id) DO NOTHING",
    [String(taskId), String(iso)]
  );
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

async function deliverOne({
  query, taskId, owner, leaseMs = 30000, now = null, id = () => randomUUID()
} = {}) {
  if (!taskId || !owner) return { ok: false, code: "delivery_arguments_required" };
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  const at = clock.ms;
  const iso = clock.iso;
  const leaseExpiresAt = new Date(at + leaseMs).toISOString();
  const missionsAvailable = await missionTableAvailable(query);
  const current = await readTask({ query, taskId });
  if (!current.ok) return current;
  if (current.task.mission_id !== null && current.task.mission_id !== undefined) {
    const mission = await taskMissionActive({ query, missionId: current.task.mission_id });
    if (!mission.ok) return { ok: false, code: "mission_not_active", state: current.task.state };
  }
  if (current.task.state !== "queued") {
    const code = current.task.state === "delivered" ? "task_already_delivered"
      : current.task.state === "acknowledged" ? "task_already_acknowledged"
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
  await ensureLifecycleRow(query, taskId, iso);
  const updated = await query(
    "UPDATE habitat_ax_task_deliveries SET state = 'delivered', lease_owner = ?, lease_expires_at = ?, " +
      "last_error = NULL, updated_at = ? WHERE delivery_id = ? AND state = 'queued' " +
      "AND NOT EXISTS (SELECT 1 FROM habitat_ax_task_lifecycle l WHERE l.delivery_id = habitat_ax_task_deliveries.delivery_id " +
      "AND l.next_attempt_at IS NOT NULL AND l.next_attempt_at > ?)" +
      missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id") +
      " RETURNING delivery_id, mission_id",
    [String(owner), leaseExpiresAt, iso, String(taskId), iso]
  );
  if (!Array.isArray(updated) || updated.length !== 1) {
    const after = await readTask({ query, taskId });
    if (!after.ok) return after;
    if (after.task.mission_id !== null && after.task.mission_id !== undefined) {
      const mission = await taskMissionActive({ query, missionId: after.task.mission_id });
      if (!mission.ok) return { ok: false, code: "mission_not_active", state: after.task.state };
    }
    const latest = await query("SELECT next_attempt_at FROM habitat_ax_task_lifecycle WHERE delivery_id = ? LIMIT 1", [String(taskId)]);
    const retryAt = latest?.[0]?.next_attempt_at || null;
    if (retryAt && String(retryAt) > iso) return { ok: false, code: "delivery_backoff", retryAt: String(retryAt), state: after.task.state };
    return { ok: false, code: after.task.state === "delivered" ? "task_already_delivered" : "task_not_deliverable", state: after.task.state };
  }
  const receipt = "rcpt_" + String(id());
  const lifecycle = await query(
    "UPDATE habitat_ax_task_lifecycle SET delivery_receipt = ?, delivery_attempts = delivery_attempts + 1, " +
      "delivered_at = ?, acknowledged_at = NULL, started_at = NULL, finished_at = NULL, timeout_reason = NULL, " +
      "next_attempt_at = NULL, updated_at = ? WHERE delivery_id = ? RETURNING delivery_attempts",
    [receipt, iso, iso, String(taskId)]
  );
  const deliveryAttempts = Number(lifecycle?.[0]?.delivery_attempts || 1);
  await appendTaskLifecycleEvent({
    query, taskId, type: "delivery.receipt_recorded", from: "queued", to: "delivered",
    actor: String(owner), detail: { deliveryAttempt: deliveryAttempts, leaseExpiresAt }, now: iso
  });
  return {
    ok: true, taskId: String(taskId), state: "delivered", receipt, leaseOwner: String(owner),
    leaseExpiresAt, deliveryAttempts, missionId: updated[0].mission_id || null
  };
}

/** Deliver the oldest due queued task to an authenticated worker. Delivery is not execution. */
export async function deliverNextTask({ query, owner, leaseMs = 30000, now = null, id = () => randomUUID() } = {}) {
  if (!owner) return { ok: false, code: "delivery_arguments_required" };
  if (!(await taskBridgeAvailable(query))) return { ok: false, code: "bridge_migration_missing" };
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  const missionsAvailable = await missionTableAvailable(query);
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
  return deliverOne({ query, taskId, owner, leaseMs, now, id });
}

/** Deliver one exact queued task. The path id is the only candidate; no other row is touched. */
export async function deliverExpectedTask({
  query, taskId, owner, leaseMs = 30000, now = null, id = () => randomUUID()
} = {}) {
  if (!taskId || !owner) return { ok: false, code: "delivery_arguments_required" };
  if (!(await taskBridgeAvailable(query))) return { ok: false, code: "bridge_migration_missing" };
  return deliverOne({ query, taskId, owner, leaseMs, now, id });
}

/** Worker receipt acknowledgment: requires the exact live delivery receipt and lease owner. */
export async function acknowledgeTask({
  query, taskId, owner, receipt, leaseMs = 30000, now = null
} = {}) {
  if (!taskId || !owner || !receipt) return { ok: false, code: "acknowledgement_arguments_required" };
  if (!(await taskBridgeAvailable(query))) return { ok: false, code: "bridge_migration_missing" };
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  const atMs = clock.ms;
  const iso = clock.iso;
  const leaseExpiresAt = new Date(atMs + leaseMs).toISOString();
  const current = await readTask({ query, taskId });
  if (!current.ok) return current;
  if (current.task.mission_id !== null && current.task.mission_id !== undefined) {
    const mission = await taskMissionActive({ query, missionId: current.task.mission_id });
    if (!mission.ok) return { ok: false, code: "mission_not_active", state: current.task.state };
  }
  if (!(await receiptMatches(query, taskId, receipt))) {
    return { ok: false, code: "receipt_invalid", state: current.task.state };
  }
  const missionsAvailable = await missionTableAvailable(query);
  const updated = await query(
    "UPDATE habitat_ax_task_deliveries SET state = 'acknowledged', lease_expires_at = ?, updated_at = ? " +
      "WHERE delivery_id = ? AND lease_owner = ? AND state = 'delivered' AND lease_expires_at IS NOT NULL " +
      "AND lease_expires_at > ?" +
      missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id") +
      " RETURNING delivery_id",
    [leaseExpiresAt, iso, String(taskId), String(owner), iso]
  );
  if (Array.isArray(updated) && updated.length === 1) {
    await query(
      "UPDATE habitat_ax_task_lifecycle SET acknowledged_at = ?, next_attempt_at = NULL, timeout_reason = NULL, updated_at = ? " +
        "WHERE delivery_id = ?",
      [iso, iso, String(taskId)]
    );
    await appendTaskLifecycleEvent({
      query, taskId, type: "receipt.acknowledged", from: "delivered", to: "acknowledged",
      actor: String(owner), detail: { receiptVerified: true, leaseExpiresAt }, now: iso
    });
    return { ok: true, taskId: String(taskId), state: "acknowledged", receiptVerified: true, leaseExpiresAt, replay: false };
  }
  if (current.task.state === "acknowledged" &&
      String(current.task.lease_owner || "") === String(owner) &&
      current.task.lease_expires_at && String(current.task.lease_expires_at) > iso) {
    return { ok: true, taskId: String(taskId), state: "acknowledged", receiptVerified: true, leaseExpiresAt: current.task.lease_expires_at, replay: true };
  }
  if (current.task.state === "delivered" && String(current.task.lease_owner || "") === String(owner) &&
      current.task.lease_expires_at && String(current.task.lease_expires_at) <= iso) {
    return { ok: false, code: "lease_expired", state: current.task.state };
  }
  if (String(current.task.lease_owner || "") !== String(owner) && ["delivered", "acknowledged"].includes(current.task.state)) {
    return { ok: false, code: "lease_not_held", state: current.task.state };
  }
  return { ok: false, code: "task_not_acknowledgeable", state: current.task.state };
}

/** Separate execution-start acknowledgment with the same receipt and live lease. */
export async function acknowledgeExecutionStart({
  query, taskId, owner, receipt, now = null
} = {}) {
  if (!taskId || !owner || !receipt) return { ok: false, code: "start_arguments_required" };
  if (!(await taskBridgeAvailable(query))) return { ok: false, code: "bridge_migration_missing" };
  if (!(await receiptMatches(query, taskId, receipt))) {
    const current = await readTask({ query, taskId });
    return { ok: false, code: "receipt_invalid", state: current.ok ? current.task.state : null };
  }
  const started = await startTask({ query, taskId, owner, now });
  if (!started.ok) return started;
  return { ...started, receiptVerified: true };
}

/** Report validated progress; only the live authenticated lease owner may write. */
export async function reportProgress({ query, taskId, owner, note, now = null } = {}) {
  return recordProgress({ query, taskId, owner, state: "running", note, now });
}

/** Report a blocker. The task parks in `blocked`; only an explicit owner recovery requeues it. */
export async function reportBlocker({ query, taskId, owner, note, now = null } = {}) {
  return recordProgress({ query, taskId, owner, state: "blocked", note, now });
}

/** Verify that the caller still holds a live, mission-authorized running lease. */
export async function verifyTaskLease({ query, taskId, owner, now = null } = {}) {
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
    if (!mission.ok) return { ok: false, code: "mission_not_active", state: task.state };
  }
  if (!task.lease_expires_at || String(task.lease_expires_at) <= clock.iso) {
    return { ok: false, code: "lease_expired", state: task.state };
  }
  return { ok: true, state: task.state, leaseExpiresAt: task.lease_expires_at };
}

/**
 * Owner-authenticated safe manual recovery. Only a blocked or timed_out task can be requeued, the
 * mission gate still applies, the reason is recorded, open escalations are resolved, and the number
 * of manual recoveries is bounded so it cannot create an infinite loop.
 */
export async function manualRecoverTask({
  query, taskId, actor, reason, confirm, now = null, maxManualRecoveries = 1
} = {}) {
  if (!taskId || !actor) return { ok: false, code: "manual_recovery_arguments_required" };
  if (confirm !== "requeue") return { ok: false, code: "manual_recovery_confirmation_required" };
  const why = String(reason || "").trim();
  if (why.length < 3) return { ok: false, code: "manual_recovery_reason_required" };
  if (!(await taskBridgeAvailable(query))) return { ok: false, code: "bridge_migration_missing" };
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  const iso = clock.iso;
  const current = await readTask({ query, taskId });
  if (!current.ok) return current;
  if (!["blocked", "timed_out"].includes(String(current.task.state))) {
    return { ok: false, code: "task_not_recoverable", state: current.task.state };
  }
  if (current.task.mission_id !== null && current.task.mission_id !== undefined) {
    const mission = await taskMissionActive({ query, missionId: current.task.mission_id });
    if (!mission.ok) return { ok: false, code: "mission_not_active", state: current.task.state };
  }
  await ensureLifecycleRow(query, taskId, iso);
  const lifecycle = await query(
    "SELECT manual_recoveries FROM habitat_ax_task_lifecycle WHERE delivery_id = ? LIMIT 1",
    [String(taskId)]
  );
  const already = Number(lifecycle?.[0]?.manual_recoveries || 0);
  if (already >= Math.max(1, Number(maxManualRecoveries) || 1)) {
    return { ok: false, code: "manual_recovery_limit_reached", state: current.task.state };
  }
  const missionsAvailable = await missionTableAvailable(query);
  const updated = await query(
    "UPDATE habitat_ax_task_deliveries SET state = 'queued', lease_owner = NULL, lease_expires_at = NULL, " +
      "attempts = 0, last_error = 'manual_recovery', updated_at = ? " +
      "WHERE delivery_id = ? AND state IN ('blocked', 'timed_out')" +
      missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id") +
      " RETURNING delivery_id",
    [iso, String(taskId)]
  );
  if (!Array.isArray(updated) || updated.length !== 1) {
    const after = await readTask({ query, taskId });
    if (!after.ok) return after;
    if (after.task.mission_id !== null && after.task.mission_id !== undefined) {
      const mission = await taskMissionActive({ query, missionId: after.task.mission_id });
      if (!mission.ok) return { ok: false, code: "mission_not_active", state: after.task.state };
    }
    return { ok: false, code: "task_not_recoverable", state: after.task.state };
  }
  const nextManual = already + 1;
  await query(
    "UPDATE habitat_ax_task_lifecycle SET manual_recoveries = ?, delivery_attempts = 0, delivery_receipt = NULL, " +
      "delivered_at = NULL, acknowledged_at = NULL, started_at = NULL, finished_at = NULL, timeout_reason = NULL, " +
      "next_attempt_at = NULL, updated_at = ? WHERE delivery_id = ?",
    [nextManual, iso, String(taskId)]
  );
  const resolved = await query(
    "UPDATE habitat_ax_task_escalations SET status = 'resolved', resolved_at = ?, resolved_by = ?, resolution = 'manual_recovery' " +
      "WHERE delivery_id = ? AND status = 'open' RETURNING escalation_id",
    [iso, String(actor), String(taskId)]
  );
  await appendTaskLifecycleEvent({
    query, taskId, type: "manual.recovery", from: current.task.state, to: "queued", actor: String(actor),
    detail: { reason: why.slice(0, 280), manualRecoveries: nextManual }, now: iso
  });
  return {
    ok: true, taskId: String(taskId), state: "queued", manualRecoveries: nextManual,
    resolvedEscalations: (resolved || []).map((row) => row.escalation_id)
  };
}

/** Complete read-back: task row, bridge lifecycle summary, append-only events and escalations. */
export async function readTaskHistory({ query, taskId } = {}) {
  if (!taskId) return { ok: false, code: "task_id_required" };
  if (!(await taskBridgeAvailable(query))) return { ok: false, code: "bridge_migration_missing" };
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
  const row = lifecycleRows?.[0] || null;
  return {
    ok: true,
    task: current.task,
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
    escalations: escalations || []
  };
}

/** Owner-visible escalation inbox listing. */
export async function listEscalations({ query, status = "open", limit = 50 } = {}) {
  if (!(await taskBridgeAvailable(query))) return { ok: false, code: "bridge_migration_missing" };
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

/** Compatibility export for callers that import completion from the bridge module. */
export { completeTask, readTask, recordProgress, startTask, sweepExpiredLeases, isActiveMissionStatus };
