/**
 * Pure one-time recovery for the blocked acceptance delivery from Mission 083.
 *
 * This is the writer that Mission 083 described but did not implement. It never claims, starts,
 * requeues or executes a task. It requires the exact pinned task, mission, commit, attempt count
 * and owner approval phrase, re-verifies CI through the gateway verifier, and moves the delivery
 * from `blocked` to `completed` with one compare-and-set while keeping attempts at 1. A dedicated
 * recovery record keyed by task id makes the action idempotent and makes a second request replay
 * the terminal state without another delivery write, recovery record or mission event.
 *
 * Crash window: the recovery record is written first as `reserved` with the verifier proof. The
 * delivery compare-and-set then moves the record to `delivery_closed`, and mission advancement
 * moves it to `completed`. A crash or failure at any step leaves a durable state that a retry can
 * continue from the stored proof without a second delivery write or a second recovery record.
 *
 * The module performs no request of its own except the injected CI verifier. It writes only the
 * pinned delivery row, the pinned recovery record and the linked mission through the canonical
 * mission runtime. It is disabled when its schema is absent and never falls back to SQL edits.
 */

import {
  assessBlockedAcceptanceRecovery,
  validateRecoveryEvidence,
  RECOVERY_APPROVAL,
  RECOVERY_TASK_ID,
  RECOVERY_MISSION_ID,
  RECOVERY_COMMIT,
  BLOCKED_REASON,
  OPEN_MISSION_STATES
} from "./scripts/acceptance-recovery-assessment.mjs";
import { DEFAULT_WORKFLOW_ALLOWLIST } from "./ax-ci-verifier.mjs";
import { boundedDeliveryEvidence, readTask } from "./ax-task-deliveries.mjs";

export const ACCEPTANCE_RECOVERY_MIGRATION = "0036_ax_acceptance_recoveries";
export const ACCEPTANCE_RECOVERY_TABLE = "habitat_ax_acceptance_recoveries";
export const RECOVERY_RECORD_STATES = Object.freeze(["reserved", "delivery_closed", "completed"]);
export const RECOVERY_REPOSITORY = "kushxwookiex420/Habitat";
export const VERIFICATION_MAX_AGE_MS = 5 * 60_000;
export const RECOVERY_RESERVATION_TTL_MS = 15 * 60_000;
export const RECOVERY_ROLLBACK_POLICY = "forward-only-after-first-record";
const VERIFICATION_FUTURE_SKEW_MS = 60_000;
const ACTIVE_TASK_STATES = Object.freeze(["prepared", "queued", "acknowledged", "dispatched", "running", "blocked"]);
const MISSION_UNAVAILABLE_CODES = new Set([
  "mission_lifecycle_unavailable",
  "missions_disabled",
  "missions_unconfigured",
  "missions_schema_missing",
  "missions_worker_unavailable",
  "missions_not_initialized"
]);

function refuse(code, extra = {}) {
  return { ok: false, code, ...extra };
}

function partialState(closed, extra = {}) {
  const { code: cause = null, ...rest } = closed || {};
  return refuse("recovery_partial_state", { ...rest, cause, ...extra });
}

const text = (value) => String(value ?? "").trim();
const lower = (value) => text(value).toLowerCase();
const schemaMissing = (error) => /no such table|no such column/i.test(String(error?.message || error));
const constraintError = (error) => /unique|constraint|already exists/i.test(String(error?.message || error));

function parseProof(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value === "string" && value.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch { return null; }
  }
  return null;
}

function sameProof(left, right) {
  if (!left || !right) return false;
  const runId = (proof) => typeof proof.runId === "number" ? String(proof.runId) : text(proof.runId);
  return lower(left.repository) === lower(right.repository) &&
    lower(left.commitSha) === lower(right.commitSha) &&
    runId(left) === runId(right) &&
    text(left.workflow) === text(right.workflow) &&
    text(left.conclusion) === text(right.conclusion) &&
    text(left.verifiedAt) === text(right.verifiedAt);
}

/**
 * Fail-closed check of the compact gateway verifier proof. A stored proof from an earlier attempt
 * is checked structurally without an age limit; a fresh verification must also be current.
 */
export function validateRecoveryProof(proof, {
  expectedCommit = RECOVERY_COMMIT, nowMs = null, maxAgeMs = null
} = {}) {
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) return refuse("recovery_proof_missing");
  const sha = lower(expectedCommit);
  if (lower(proof.commitSha) !== sha) return refuse("recovery_proof_commit_mismatch", { commitSha: proof.commitSha ?? null });
  if (sha !== RECOVERY_COMMIT) return refuse("recovery_proof_commit_not_pinned", { commit: sha });
  if (text(proof.repository) !== RECOVERY_REPOSITORY) {
    return refuse("recovery_proof_repository_invalid", { repository: proof.repository ?? null });
  }
  if (!DEFAULT_WORKFLOW_ALLOWLIST.includes(text(proof.workflow))) {
    return refuse("recovery_workflow_not_allowed", { workflow: proof.workflow ?? null });
  }
  const runId = typeof proof.runId === "number" ? String(proof.runId) : text(proof.runId);
  if (!/^[1-9][0-9]*$/.test(runId) || !Number.isSafeInteger(Number(runId))) {
    return refuse("recovery_run_id_invalid", { runId: proof.runId ?? null });
  }
  if (text(proof.conclusion) !== "success") {
    return refuse("recovery_conclusion_not_success", { conclusion: proof.conclusion ?? null });
  }
  const verifiedAt = Date.parse(String(proof.verifiedAt ?? ""));
  if (!Number.isFinite(verifiedAt)) return refuse("recovery_verification_stale", { verifiedAt: proof.verifiedAt ?? null });
  if (maxAgeMs !== null && maxAgeMs !== undefined) {
    if (!Number.isFinite(Number(nowMs))) {
      return refuse("recovery_verification_stale", { verifiedAt: proof.verifiedAt ?? null });
    }
    const age = Number(nowMs) - verifiedAt;
    if (age > Number(maxAgeMs) || age < -VERIFICATION_FUTURE_SKEW_MS) {
      return refuse("recovery_verification_stale", { verifiedAt: proof.verifiedAt ?? null });
    }
  }
  return { ok: true };
}

function mapRecord(row) {
  if (!row) return null;
  return {
    taskId: row.task_id,
    missionId: row.mission_id,
    commit: row.commit_sha,
    attempts: Number(row.attempts),
    approval: row.approval,
    status: row.status,
    missionVersion: Number(row.mission_version),
    blockedReason: row.blocked_reason,
    expiresAt: row.expires_at,
    proofJson: row.proof_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function readActiveQueue(query) {
  try {
    const rows = await query(
      "SELECT delivery_id, state FROM habitat_ax_task_deliveries WHERE delivery_id <> ? " +
      "AND state IN (" + ACTIVE_TASK_STATES.map(() => "?").join(", ") + ") LIMIT 50",
      [RECOVERY_TASK_ID, ...ACTIVE_TASK_STATES]
    );
    return { ok: true, queue: Array.isArray(rows) ? rows : [] };
  } catch (error) {
    if (schemaMissing(error)) return refuse("recovery_schema_missing");
    return refuse("recovery_storage_unavailable", { retryable: true });
  }
}

/**
 * Rollback guard for 0036. A table with any recovery record is audit evidence and must not be
 * dropped. Rollback is allowed only before the first record exists; after that the policy is
 * forward-only and the evidence must be exported and retained.
 */
export async function inspectAcceptanceRecoveryRollback({ query } = {}) {
  if (typeof query !== "function") return refuse("recovery_storage_unavailable", { retryable: false });
  try {
    const rows = await query("SELECT COUNT(*) AS count FROM " + ACCEPTANCE_RECOVERY_TABLE, []);
    const count = Number(rows?.[0]?.count ?? 0);
    if (!Number.isSafeInteger(count) || count < 0) return refuse("recovery_storage_unavailable", { retryable: true });
    if (count > 0) {
      return { ok: false, code: "recovery_audit_evidence_present", records: count, canDropTable: false, policy: RECOVERY_ROLLBACK_POLICY };
    }
    return { ok: true, records: 0, canDropTable: true, policy: RECOVERY_ROLLBACK_POLICY };
  } catch (error) {
    if (schemaMissing(error)) {
      return { ok: true, tableAbsent: true, records: 0, canDropTable: true, policy: RECOVERY_ROLLBACK_POLICY };
    }
    return refuse("recovery_storage_unavailable", { retryable: true });
  }
}

async function readRecoveryRecord(query, taskId) {
  try {
    const rows = await query(
      "SELECT task_id, mission_id, commit_sha, attempts, approval, status, mission_version, blocked_reason, expires_at, proof_json, created_at, updated_at " +
      "FROM " + ACCEPTANCE_RECOVERY_TABLE + " WHERE task_id = ? LIMIT 1",
      [String(taskId)]
    );
    return { ok: true, record: mapRecord(rows?.[0]) };
  } catch (error) {
    if (schemaMissing(error)) return refuse("recovery_schema_missing");
    return refuse("recovery_storage_unavailable", { retryable: true });
  }
}

async function readTaskSafe(query, taskId) {
  try {
    const found = await readTask({ query, taskId });
    if (!found.ok) return refuse(found.code || "task_not_found");
    return { ok: true, task: found.task };
  } catch (error) {
    if (schemaMissing(error)) return refuse("recovery_schema_missing");
    return refuse("recovery_storage_unavailable", { retryable: true });
  }
}

async function readMissionSafe(missionRuntime, missionId) {
  if (!missionRuntime || typeof missionRuntime.mission !== "function") {
    return refuse("mission_lifecycle_unavailable");
  }
  let found;
  try {
    found = await missionRuntime.mission(missionId);
  } catch {
    return refuse("mission_read_failed", { retryable: true });
  }
  if (!found || found.ok !== true || !found.mission) {
    const code = found?.code || "mission_read_failed";
    const retryable = code !== "mission_not_found" && !MISSION_UNAVAILABLE_CODES.has(code);
    return refuse(code, { retryable });
  }
  return { ok: true, mission: found.mission };
}

function checkApprovals(mission) {
  if (!Array.isArray(mission?.approvals)) return refuse("mission_approvals_invalid");
  if (mission.approvals.some((item) => text(item?.status) !== "approved")) {
    return refuse("mission_approval_not_approved");
  }
  return { ok: true };
}

function checkPlan(mission) {
  const plan = Array.isArray(mission?.tasks) ? mission.tasks : null;
  if (!plan) return refuse("mission_plan_missing");
  if (plan.length !== 1) return refuse("mission_plan_count_invalid", { count: plan.length });
  const task = plan[0];
  if (!task || text(task.id) !== "delivery") return refuse("mission_plan_not_delivery", { planTaskId: task?.id ?? null });
  if (task.external !== true) return refuse("mission_plan_not_external");
  return { ok: true, task };
}

/**
 * Task and approval conditions that must hold before the linked mission is advanced. The mission
 * must own exactly one external `delivery` task, no approval may be pending or rejected, and an
 * open mission must have green plan tests and every acceptance criterion covered by that task.
 */
function checkMissionForRecovery(mission, { allowCompleted = false } = {}) {
  const approvals = checkApprovals(mission);
  if (!approvals.ok) return approvals;
  const plan = checkPlan(mission);
  if (!plan.ok) return plan;
  const task = plan.task;
  const missionVersion = Number(mission.version);
  if (!Number.isSafeInteger(missionVersion) || missionVersion < 1) {
    return refuse("mission_version_invalid", { version: mission.version ?? null });
  }
  const status = text(mission.status);
  const taskStatus = text(task.status);
  if (status === "completed") {
    if (!allowCompleted) return refuse("mission_not_open", { status });
    if (taskStatus !== "completed") return refuse("mission_plan_already_completed", { status: taskStatus || null });
    return { ok: true, task, completed: true };
  }
  if (!OPEN_MISSION_STATES.includes(status)) return refuse("mission_not_open", { status: status || null });
  if (taskStatus === "completed") return refuse("mission_plan_already_completed");
  if (taskStatus === "failed") return refuse("mission_plan_task_failed", { status: taskStatus });
  if (!task.tests || typeof task.tests !== "object" || Number(task.tests.failed) !== 0) {
    return refuse("mission_tests_not_green", { tests: task.tests ?? null });
  }
  const criteria = Array.isArray(mission.acceptanceCriteria) ? mission.acceptanceCriteria : null;
  if (!criteria) return refuse("mission_criteria_missing");
  const covered = Array.isArray(task.criteria) ? task.criteria.map(Number) : [];
  for (let index = 0; index < criteria.length; index += 1) {
    if (!covered.includes(index)) return refuse("mission_criteria_uncovered", { index });
  }
  return { ok: true, task, completed: false };
}

async function markRecordStatus(query, taskId, from, to, at) {
  try {
    const rows = await query(
      "UPDATE " + ACCEPTANCE_RECOVERY_TABLE + " SET status = ?, updated_at = ? " +
      "WHERE task_id = ? AND status = ? RETURNING task_id",
      [to, at, String(taskId), from]
    );
    return { ok: true, changed: Array.isArray(rows) && rows.length === 1 };
  } catch (error) {
    if (schemaMissing(error)) return refuse("recovery_schema_missing");
    return refuse("recovery_record_update_failed", { retryable: true });
  }
}

async function deleteReservedRecord(query, taskId, proofText) {
  try {
    const rows = await query(
      "DELETE FROM " + ACCEPTANCE_RECOVERY_TABLE + " WHERE task_id = ? AND status = 'reserved' AND proof_json = ? RETURNING task_id",
      [String(taskId), String(proofText)]
    );
    return rws(rows);
  } catch {
    return false;
  }
}

function rws(rows) {
  return Array.isArray(rows) && rows.length === 1;
}

function checkCompletedDelivery(task, proof) {
  if (!task) return refuse("recovery_state_inconsistent");
  if (text(task.state) !== "completed") return refuse("recovery_state_inconsistent", { state: task.state ?? null });
  if (Number(task.attempts) !== 1) return refuse("recovery_state_inconsistent", { attempts: task.attempts ?? null });
  if (text(task.mission_id) !== RECOVERY_MISSION_ID) return refuse("recovery_state_inconsistent", { missionId: task.mission_id ?? null });
  if (task.lease_expires_at) return refuse("recovery_state_inconsistent", { leaseExpiresAt: task.lease_expires_at });
  if (!sameProof(task.evidence, proof)) return refuse("recovery_state_inconsistent", { proof: "mismatch" });
  return { ok: true };
}

/**
 * After a delivery compare-and-set throws, the write may have committed before the error (for example
 * a timeout or reset on the way back). Re-read once before deciding whether the reserved record can
 * be rolled back. Only a confirmed unchanged row allows rollback; a possibly committed or unreadable
 * state keeps the reservation so a retry converges from durable evidence instead of losing it.
 */
async function observeDeliveryWriteOutcome(query, taskId, proof) {
  const reread = await readTaskSafe(query, taskId);
  if (!reread.ok) return { known: false, committed: false };
  const task = reread.task;
  if (text(task.state) === "completed" && Number(task.attempts) === 1 &&
      text(task.mission_id) === RECOVERY_MISSION_ID && !task.lease_expires_at &&
      sameProof(task.evidence, proof)) {
    return { known: true, committed: true };
  }
  if (text(task.state) === "blocked" && Number(task.attempts) === 1 &&
      text(task.mission_id) === RECOVERY_MISSION_ID) {
    return { known: true, committed: false };
  }
  return { known: false, committed: false };
}

async function closeFromReserved({ query, record, proof, proofText, nowIso, rollbackOnFailure, expectedBlockedNote = null }) {
  const taskId = RECOVERY_TASK_ID;
  const current = await readTaskSafe(query, taskId);
  if (!current.ok) return current;
  const task = current.task;

  if (text(task.state) === "blocked") {
    const directive = "/habitat-task ci.status " + lower(record.commit);
    // A fresh recovery and a reserved resume both bind the blocked reason that passed assessment:
    // the caller passes it as `expectedBlockedNote`. The fallback is only for a caller that has no
    // stored reason; the row must still be blocked, attempts 1 and within the lease fence.
    const blockedNote = expectedBlockedNote !== null ? expectedBlockedNote : task.last_error;
    if (typeof blockedNote !== "string" || blockedNote.length === 0) {
      let rolledBack = false;
      if (rollbackOnFailure) rolledBack = await deleteReservedRecord(query, taskId, proofText);
      return refuse("recovery_state_inconsistent", { state: "blocked", rolledBack });
    }
    let rows;
    try {
      rows = await query(
        "UPDATE habitat_ax_task_deliveries SET state = 'completed', last_error = ?, lease_expires_at = NULL, updated_at = ? " +
        "WHERE delivery_id = ? AND mission_id = ? AND state = 'blocked' AND attempts = 1 AND kind = 'ci.status' " +
        "AND directive = ? AND last_error = ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?) RETURNING delivery_id",
        [proofText, nowIso, taskId, RECOVERY_MISSION_ID, directive, blockedNote, nowIso]
      );
    } catch (error) {
      // The compare-and-set error is ambiguous: the row may already be completed. Roll back the
      // reservation only when a re-read proves the delivery is still blocked; otherwise keep it so a
      // later resume can finish from the stored proof without another verifier call.
      const observed = await observeDeliveryWriteOutcome(query, taskId, proof);
      const keepReservation = !observed.known || observed.committed === true;
      let rolledBack = false;
      if (rollbackOnFailure && !keepReservation) rolledBack = await deleteReservedRecord(query, taskId, proofText);
      if (schemaMissing(error)) return refuse("recovery_schema_missing", { rolledBack, ambiguous: keepReservation });
      return refuse("recovery_delivery_write_failed", {
        retryable: true,
        rolledBack,
        ambiguous: keepReservation,
        observedState: observed.known ? (observed.committed ? "completed" : "blocked") : null
      });
    }
    if (rws(rows)) {
      const moved = await markRecordStatus(query, taskId, "reserved", "delivery_closed", nowIso);
      if (!moved.ok) return moved;
      if (!moved.changed) {
        const reread = await readRecoveryRecord(query, taskId);
        if (!reread.ok) return reread;
        if (!reread.record || !["delivery_closed", "completed"].includes(text(reread.record.status))) {
          return refuse("recovery_record_update_failed", { retryable: true });
        }
      }
      return { ok: true };
    }
    // Zero rows: either another caller already applied the same close, or the row drifted.
    const after = await readTaskSafe(query, taskId);
    if (!after.ok) return after;
    if (text(after.task.state) === "completed" && Number(after.task.attempts) === 1 &&
        text(after.task.mission_id) === RECOVERY_MISSION_ID && !after.task.lease_expires_at &&
        sameProof(after.task.evidence, proof)) {
      const moved = await markRecordStatus(query, taskId, "reserved", "delivery_closed", nowIso);
      if (!moved.ok) return moved;
      if (!moved.changed) {
        const reread = await readRecoveryRecord(query, taskId);
        if (!reread.ok) return reread;
        if (!reread.record || !["delivery_closed", "completed"].includes(text(reread.record.status))) {
          return refuse("recovery_record_update_failed", { retryable: true });
        }
      }
      return { ok: true };
    }
    let rolledBack = false;
    if (rollbackOnFailure) rolledBack = await deleteReservedRecord(query, taskId, proofText);
    return refuse(rollbackOnFailure ? "recovery_state_changed" : "recovery_partial_state", {
      state: after.task.state ?? null,
      attempts: after.task.attempts ?? null,
      rolledBack
    });
  }

  if (text(task.state) === "completed") {
    const closed = checkCompletedDelivery(task, proof);
    if (!closed.ok) {
      let rolledBack = false;
      if (rollbackOnFailure) rolledBack = await deleteReservedRecord(query, taskId, proofText);
      if (rollbackOnFailure) {
        const { code: cause = null, ...rest } = closed || {};
        return refuse("recovery_state_conflict", { ...rest, cause, rolledBack });
      }
      return partialState(closed, { rolledBack });
    }
    const moved = await markRecordStatus(query, taskId, "reserved", "delivery_closed", nowIso);
    if (!moved.ok) return moved;
    if (!moved.changed) {
      const reread = await readRecoveryRecord(query, taskId);
      if (!reread.ok) return reread;
      if (!reread.record || !["delivery_closed", "completed"].includes(text(reread.record.status))) {
        return refuse("recovery_record_update_failed", { retryable: true });
      }
    }
    return { ok: true };
  }

  let rolledBack = false;
  if (rollbackOnFailure) rolledBack = await deleteReservedRecord(query, taskId, proofText);
  return refuse(rollbackOnFailure ? "recovery_state_changed" : "recovery_partial_state", {
    state: task.state ?? null,
    attempts: task.attempts ?? null,
    rolledBack
  });
}

async function advanceRecoveredMission({ missionRuntime, proof, taskId, missionId }) {
  const found = await readMissionSafe(missionRuntime, missionId);
  if (!found.ok) return found;
  const mission = found.mission;
  const gate = checkMissionForRecovery(mission, { allowCompleted: true });
  if (!gate.ok) return gate;
  if (gate.completed) return { ok: true, missionStatus: "completed", alreadyCompleted: true };
  if (typeof missionRuntime.recordDeliveryOutcome !== "function") return refuse("mission_lifecycle_unavailable");

  let applied;
  try {
    applied = await missionRuntime.recordDeliveryOutcome({
      missionId,
      taskId: "delivery",
      deliveryId: taskId,
      evidence: [JSON.stringify(proof)],
      by: "acceptance-recovery"
    });
  } catch {
    return refuse("mission_advance_failed", { retryable: true });
  }
  if (!applied || applied.ok !== true) {
    const code = applied?.code || "mission_advance_failed";
    const persistenceCode = applied?.persistenceCode || null;
    const conflict = code === "mission_state_persist_failed" &&
      ["mission_conflict", "mission_version_conflict"].includes(String(persistenceCode || ""));
    if (conflict) {
      const reread = await readMissionSafe(missionRuntime, missionId);
      if (reread.ok) {
        const rereadGate = checkMissionForRecovery(reread.mission, { allowCompleted: true });
        if (rereadGate.ok && rereadGate.completed) return { ok: true, missionStatus: "completed", converged: true };
      }
    }
    const retryable = !["mission_not_found", "delivery_mission_mismatch", "external_outcome_failed_terminal"].includes(code) &&
      !MISSION_UNAVAILABLE_CODES.has(code);
    return refuse(code, { retryable, persistenceCode });
  }
  if (text(applied.missionStatus) !== "completed") {
    return refuse("mission_not_completed", { retryable: true, missionStatus: applied.missionStatus ?? null });
  }
  return { ok: true, missionStatus: "completed" };
}

function derivedBefore() {
  return {
    delivery_id: RECOVERY_TASK_ID,
    mission_id: RECOVERY_MISSION_ID,
    directive: "/habitat-task ci.status " + RECOVERY_COMMIT,
    state: "blocked",
    attempts: 1
  };
}

async function finishAfterDeliveryClosed({
  query, missionRuntime, record, proof, before, now, repaired, replay
}) {
  const advanced = await advanceRecoveredMission({ missionRuntime, proof, taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID });
  if (!advanced.ok) return advanced;
  const marked = await markRecordStatus(query, RECOVERY_TASK_ID, "delivery_closed", "completed", now());
  if (!marked.ok) return marked;
  if (!marked.changed) {
    const reread = await readRecoveryRecord(query, RECOVERY_TASK_ID);
    if (!reread.ok) return reread;
    if (!reread.record || text(reread.record.status) !== "completed") {
      return refuse("recovery_record_update_failed", { retryable: true });
    }
  }
  const after = await readTaskSafe(query, RECOVERY_TASK_ID);
  if (!after.ok) return after;
  const missionAfter = await readMissionSafe(missionRuntime, RECOVERY_MISSION_ID);
  if (!missionAfter.ok) return missionAfter;
  const validated = validateRecoveryEvidence({
    before: before || derivedBefore(),
    after: after.task,
    missionAfter: { mission: missionAfter.mission },
    verification: { ok: true },
    recoveryRecord: { taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT, attempts: 1 }
  });
  if (!validated.ok) return refuse(validated.code || "recovery_evidence_incomplete");
  return {
    ok: true,
    replay: replay === true,
    repaired: repaired === true,
    taskId: RECOVERY_TASK_ID,
    missionId: RECOVERY_MISSION_ID,
    commit: RECOVERY_COMMIT,
    attempts: 1,
    state: "completed",
    missionStatus: missionAfter.mission.status,
    evidence: after.task.evidence,
    recovery: {
      taskId: RECOVERY_TASK_ID,
      missionId: RECOVERY_MISSION_ID,
      commit: RECOVERY_COMMIT,
      attempts: 1,
      status: "completed"
    }
  };
}

function validateReservationWindow(record, { nowMs, proof, maxAgeMs = VERIFICATION_MAX_AGE_MS }) {
  const version = Number(record.missionVersion);
  if (!Number.isSafeInteger(version) || version < 1) return refuse("recovery_reservation_invalid", { field: "missionVersion" });
  if (typeof record.blockedReason !== "string" || !BLOCKED_REASON.test(record.blockedReason)) {
    return refuse("recovery_reservation_invalid", { field: "blockedReason" });
  }
  const created = Date.parse(String(record.createdAt ?? ""));
  const expires = Date.parse(String(record.expiresAt ?? ""));
  if (!Number.isFinite(created) || !Number.isFinite(expires) || expires <= created ||
      expires - created > RECOVERY_RESERVATION_TTL_MS) {
    return refuse("recovery_reservation_invalid", { field: "window" });
  }
  const nowValue = Number(nowMs);
  if (!Number.isFinite(nowValue)) return refuse("recovery_reservation_invalid", { field: "now" });
  if (nowValue >= expires) return refuse("recovery_reservation_expired", { expiresAt: record.expiresAt });
  const verifiedAt = Date.parse(String(proof?.verifiedAt ?? ""));
  if (!Number.isFinite(verifiedAt)) return refuse("recovery_reservation_invalid", { field: "proofVerifiedAt" });
  const proofAgeAtReserve = created - verifiedAt;
  if (proofAgeAtReserve > Number(maxAgeMs) || proofAgeAtReserve < -VERIFICATION_FUTURE_SKEW_MS) {
    return refuse("recovery_reservation_proof_stale", { verifiedAt: proof.verifiedAt ?? null });
  }
  return { ok: true };
}

async function revalidateStoredReservationOnce({ query, missionRuntime, record, proof, ownerApproval, nowMs, status }) {
  const taskFound = await readTaskSafe(query, RECOVERY_TASK_ID);
  if (!taskFound.ok) return taskFound;
  const missionFound = await readMissionSafe(missionRuntime, RECOVERY_MISSION_ID);
  if (!missionFound.ok) return missionFound;
  const task = taskFound.task;
  const mission = missionFound.mission;
  const missionId = text(mission.missionId || mission.id);
  if (missionId !== RECOVERY_MISSION_ID) return refuse("mission_identity_mismatch", { missionId: missionId || null });
  const currentVersion = Number(mission.version);
  const reservedVersion = Number(record.missionVersion);

  if (text(task.state) === "completed" && (status === "reserved" || status === "delivery_closed")) {
    const closed = checkCompletedDelivery(task, proof);
    if (!closed.ok) return partialState(closed, { state: task.state ?? null });
    const gate = checkMissionForRecovery(mission, { allowCompleted: true });
    if (!gate.ok) return gate;
    if (gate.completed) {
      if (!(currentVersion > reservedVersion)) {
        return refuse("recovery_reservation_mission_changed", {
          expectedVersion: reservedVersion, actualVersion: Number.isFinite(currentVersion) ? currentVersion : null
        });
      }
    } else if (currentVersion !== reservedVersion) {
      return refuse("recovery_reservation_mission_changed", {
        expectedVersion: reservedVersion, actualVersion: Number.isFinite(currentVersion) ? currentVersion : null
      });
    }
    return { ok: true, task, mission, missionCompleted: gate.completed };
  }

  if (status === "delivery_closed") return refuse("recovery_partial_state", { state: task.state ?? null });
  if (text(task.state) !== "blocked") return refuse("recovery_partial_state", { state: task.state ?? null });

  const queueFound = await readActiveQueue(query);
  if (!queueFound.ok) return queueFound;
  const assessment = assessBlockedAcceptanceRecovery({
    task,
    mission,
    queue: queueFound.queue,
    commit: RECOVERY_COMMIT,
    ownerApproval,
    recoveryRecord: null,
    now: () => new Date(nowMs).toISOString()
  });
  if (!assessment.ok) return refuse(assessment.code, { resume: true, evidence: assessment.evidence ?? null });
  if (text(task.last_error) !== record.blockedReason) {
    return refuse("recovery_reservation_conflict", { field: "blockedReason" });
  }
  const openGate = checkMissionForRecovery(mission, { allowCompleted: false });
  if (!openGate.ok) return openGate;
  if (currentVersion !== reservedVersion) {
    return refuse("recovery_reservation_mission_changed", {
      expectedVersion: reservedVersion, actualVersion: Number.isFinite(currentVersion) ? currentVersion : null
    });
  }
  return { ok: true, task, mission, missionCompleted: false };
}

async function revalidateStoredReservation(args) {
  const first = await revalidateStoredReservationOnce(args);
  if (first.ok) return first;
  // A concurrent resume can close the delivery and advance the mission between the two reads.
  // Re-read once before refusing a snapshot that changed under us; real drift still refuses.
  if (["recovery_reservation_mission_changed", "mission_not_open", "recovery_partial_state"].includes(text(first.code))) {
    return revalidateStoredReservationOnce(args);
  }
  return first;
}

async function handleExistingRecord({
  query, missionRuntime, record, ownerApproval, now
}) {
  if (text(ownerApproval) !== RECOVERY_APPROVAL) return refuse("owner_approval_required");
  const status = text(record.status);
  if (text(record.taskId) !== RECOVERY_TASK_ID || text(record.missionId) !== RECOVERY_MISSION_ID ||
      lower(record.commit) !== RECOVERY_COMMIT || Number(record.attempts) !== 1 ||
      text(record.approval) !== RECOVERY_APPROVAL || !RECOVERY_RECORD_STATES.includes(status) ||
      !Number.isSafeInteger(Number(record.missionVersion)) || Number(record.missionVersion) < 1 ||
      typeof record.blockedReason !== "string" || record.blockedReason.length === 0 ||
      typeof record.expiresAt !== "string" || record.expiresAt.length === 0) {
    return refuse("recovery_record_conflict", { status: status || null });
  }
  const proof = parseProof(record.proofJson);
  const proofCheck = validateRecoveryProof(proof, { expectedCommit: RECOVERY_COMMIT, maxAgeMs: null });
  if (!proofCheck.ok) return refuse("recovery_record_conflict", { cause: proofCheck.code });
  const proofText = typeof record.proofJson === "string" ? record.proofJson : JSON.stringify(proof);

  if (status === "reserved" || status === "delivery_closed") {
    const nowMs = Date.parse(String(now()));
    const windowCheck = validateReservationWindow(record, { nowMs, proof });
    if (!windowCheck.ok) return windowCheck;
    const revalidated = await revalidateStoredReservation({
      query, missionRuntime, record, proof, ownerApproval, nowMs, status
    });
    if (!revalidated.ok) return revalidated;
    if (status === "reserved") {
      const closed = await closeFromReserved({
        query, record, proof, proofText, nowIso: new Date(nowMs).toISOString(), rollbackOnFailure: false,
        expectedBlockedNote: record.blockedReason
      });
      if (!closed.ok) return closed;
    }
    return finishAfterDeliveryClosed({
      query, missionRuntime, record, proof, before: derivedBefore(), now, repaired: true, replay: false
    });
  }

  // status === "completed": a duplicate request returns the stored terminal read-back with no write
  // and no second mission advance. It must still prove that the durable state matches the record.
  const current = await readTaskSafe(query, RECOVERY_TASK_ID);
  if (!current.ok) return current;
  const closed = checkCompletedDelivery(current.task, proof);
  if (!closed.ok) return partialState(closed, { state: current.task.state ?? null });
  const missionAfter = await readMissionSafe(missionRuntime, RECOVERY_MISSION_ID);
  if (!missionAfter.ok) return missionAfter;
  if (!(Number(missionAfter.mission.version) > Number(record.missionVersion))) {
    return refuse("recovery_record_conflict", { cause: "mission_version" });
  }
  // A completed record may only replay when the mission is still a valid completed mission with
  // every approval approved and its one external delivery task completed. A later drift to failed,
  // rejected or approval_required must not be reported as a successful replay.
  const replayGate = checkMissionForRecovery(missionAfter.mission, { allowCompleted: true });
  if (!replayGate.ok) return refuse("recovery_record_conflict", { cause: replayGate.code });
  if (!replayGate.completed) return refuse("recovery_record_conflict", { cause: "mission_not_completed" });
  const validated = validateRecoveryEvidence({
    before: derivedBefore(),
    after: current.task,
    missionAfter: { mission: missionAfter.mission },
    verification: { ok: true },
    recoveryRecord: { taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT, attempts: 1 }
  });
  if (!validated.ok) return refuse(validated.code || "recovery_evidence_incomplete");
  return {
    ok: true,
    replay: true,
    repaired: false,
    taskId: RECOVERY_TASK_ID,
    missionId: RECOVERY_MISSION_ID,
    commit: RECOVERY_COMMIT,
    attempts: 1,
    state: "completed",
    missionStatus: missionAfter.mission.status,
    evidence: current.task.evidence,
    recovery: {
      taskId: RECOVERY_TASK_ID,
      missionId: RECOVERY_MISSION_ID,
      commit: RECOVERY_COMMIT,
      attempts: 1,
      status: "completed"
    }
  };
}

/**
 * Attempt the one owner-gated pure recovery. Every failure returns `{ ok: false, code }` and is
 * designed to leave records unchanged unless a delivery compare-and-set already committed, in
 * which case the recovery record keeps the durable state for a safe retry.
 */
export async function recoverBlockedAcceptance({
  query,
  taskId,
  missionId,
  commit,
  ownerApproval = "",
  ciVerifier = null,
  missionRuntime = null,
  now = () => new Date().toISOString(),
  verificationMaxAgeMs = VERIFICATION_MAX_AGE_MS
} = {}) {
  if (typeof query !== "function") return refuse("recovery_storage_unavailable", { retryable: false });
  if (text(taskId) !== RECOVERY_TASK_ID) return refuse("recovery_task_not_pinned", { taskId: text(taskId) || null });
  if (text(missionId) !== RECOVERY_MISSION_ID) return refuse("recovery_mission_not_pinned", { missionId: text(missionId) || null });
  const sha = lower(commit);
  if (!/^[0-9a-f]{40}$/.test(sha)) return refuse("commit_not_full");
  if (sha !== RECOVERY_COMMIT) return refuse("recovery_commit_not_pinned", { commit: sha });
  if (text(ownerApproval) !== RECOVERY_APPROVAL) return refuse("owner_approval_required");

  const existing = await readRecoveryRecord(query, RECOVERY_TASK_ID);
  if (!existing.ok) return existing;
  if (existing.record) {
    return handleExistingRecord({ query, missionRuntime, record: existing.record, ownerApproval, now });
  }

  const current = await readTaskSafe(query, RECOVERY_TASK_ID);
  if (!current.ok) return current;
  const missionFound = await readMissionSafe(missionRuntime, RECOVERY_MISSION_ID);
  if (!missionFound.ok) return missionFound;
  const queueFound = await readActiveQueue(query);
  if (!queueFound.ok) return queueFound;
  const assessment = assessBlockedAcceptanceRecovery({
    task: current.task,
    mission: missionFound.mission,
    queue: queueFound.queue,
    commit: sha,
    ownerApproval,
    recoveryRecord: null,
    now
  });
  if (!assessment.ok) return refuse(assessment.code, { evidence: assessment.evidence ?? null });
  const missionGate = checkMissionForRecovery(missionFound.mission, { allowCompleted: false });
  if (!missionGate.ok) return missionGate;

  if (typeof ciVerifier !== "function") return refuse("ci_verification_unavailable", { retryable: false });
  let verification;
  try {
    verification = await ciVerifier({ commit: sha, taskId: RECOVERY_TASK_ID });
  } catch {
    return refuse("ci_verifier_unavailable", { retryable: true });
  }
  if (!verification || verification.ok !== true) {
    const code = verification?.code || "ci_verification_unavailable";
    const retryable = ["ci_verifier_unavailable", "ci_verifier_invalid_response", "ci_run_not_terminal", "ci_verification_unavailable"].includes(code);
    return refuse(code, { retryable });
  }
  const proof = verification.evidence;
  const proofCheck = validateRecoveryProof(proof, {
    expectedCommit: sha,
    nowMs: Date.parse(now()),
    maxAgeMs: verificationMaxAgeMs
  });
  if (!proofCheck.ok) return refuse(proofCheck.code, proofCheck);
  const bounded = boundedDeliveryEvidence(proof);
  if (!bounded.ok || !bounded.structured) {
    return refuse("delivery_evidence_too_large", { length: bounded.length ?? null, max: 500 });
  }
  const proofText = bounded.text;
  const at = now();
  const atMs = Date.parse(String(at));
  if (!Number.isFinite(atMs)) return refuse("recovery_verification_stale");
  const reservationVersion = Number(missionFound.mission.version);
  if (!Number.isSafeInteger(reservationVersion) || reservationVersion < 1) {
    return refuse("mission_version_invalid", { version: missionFound.mission.version ?? null });
  }
  const blockedReason = current.task.last_error;
  if (typeof blockedReason !== "string" || !BLOCKED_REASON.test(blockedReason)) {
    return refuse("blocked_reason_not_recoverable", { lastError: blockedReason ?? null });
  }
  const expiresAt = new Date(atMs + RECOVERY_RESERVATION_TTL_MS).toISOString();

  let insertedRows;
  try {
    insertedRows = await query(
      "INSERT INTO " + ACCEPTANCE_RECOVERY_TABLE + " " +
      "(task_id, mission_id, commit_sha, attempts, approval, status, mission_version, blocked_reason, expires_at, proof_json, created_at, updated_at) " +
      "VALUES (?, ?, ?, 1, ?, 'reserved', ?, ?, ?, ?, ?, ?) RETURNING task_id",
      [RECOVERY_TASK_ID, RECOVERY_MISSION_ID, RECOVERY_COMMIT, RECOVERY_APPROVAL, reservationVersion, blockedReason, expiresAt, proofText, at, at]
    );
  } catch (error) {
    if (schemaMissing(error)) return refuse("recovery_schema_missing");
    if (constraintError(error)) {
      const raced = await readRecoveryRecord(query, RECOVERY_TASK_ID);
      if (!raced.ok) return raced;
      if (raced.record) {
        return handleExistingRecord({ query, missionRuntime, record: raced.record, ownerApproval, now });
      }
    }
    return refuse("recovery_storage_unavailable", { retryable: true });
  }
  if (!rws(insertedRows)) {
    const raced = await readRecoveryRecord(query, RECOVERY_TASK_ID);
    if (!raced.ok) return raced;
    if (raced.record) {
      return handleExistingRecord({ query, missionRuntime, record: raced.record, ownerApproval, now });
    }
    return refuse("recovery_storage_unavailable", { retryable: true });
  }

  const record = {
    taskId: RECOVERY_TASK_ID,
    missionId: RECOVERY_MISSION_ID,
    commit: RECOVERY_COMMIT,
    attempts: 1,
    approval: RECOVERY_APPROVAL,
    status: "reserved",
    missionVersion: reservationVersion,
    blockedReason,
    expiresAt,
    createdAt: at,
    proofJson: proofText
  };
  const closed = await closeFromReserved({
    query, record, proof, proofText, nowIso: now(), rollbackOnFailure: true,
    expectedBlockedNote: current.task.last_error
  });
  if (!closed.ok) return closed;

  return finishAfterDeliveryClosed({
    query, missionRuntime, record, proof, before: current.task, now, repaired: false, replay: false
  });
}
