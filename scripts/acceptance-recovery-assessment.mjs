/**
 * Read-only assessment for the one blocked acceptance task.
 *
 * This module performs no request and no write. It answers one question: may an owner-authorized
 * recovery be attempted for this task, with the facts that are known now? A caller still needs a
 * separate, explicit recovery action. Nothing here requeues, claims, retries or completes work, and
 * a missing fact is a refusal.
 *
 * The only approved recovery shape is a single compare-and-set from `blocked` to `completed` after
 * the gateway re-verifies CI. It does not execute the task again and does not change the attempt
 * count. A second attempt must find the recovery record and refuse.
 */

import { DEFAULT_WORKFLOW_ALLOWLIST } from "../ax-ci-verifier.mjs";

export const RECOVERY_APPROVAL = "recover-one-blocked-acceptance";
// The assessment exists for one known failed acceptance. Any other task, mission or commit is not
// covered by the owner decision and must be refused.
export const RECOVERY_TASK_ID = "tsk_54cdfeb5-3bba-4f9a-ac52-0f971578c810";
export const RECOVERY_MISSION_ID = "msn_18f69f41d544628896237746";
export const RECOVERY_COMMIT = "2b032217b2ee876413ba904813112746567339a8";
export const BLOCKED_REASON = /^ci\.status waiting: [1-9][0-9]* workflow run\(s\) are not complete$/;
export const ACTIVE_TASK_STATES = Object.freeze(["prepared", "queued", "acknowledged", "dispatched", "running", "blocked"]);
// Engine mission states that may be advanced to completed by the pure delivery recovery. `running`
// is accepted because the canonical mission runtime accepts it and derives `completed` after the
// one external delivery task completes; the recovery mission gate still requires all approvals,
// green tests, full criteria coverage and one external delivery task. `blocked` is accepted for the
// pinned blocked-acceptance case. All other engine states are refused (see MISSION_STATUSES in
// ax-mission-engine.mjs); a completed mission is accepted only on repair with its delivery task
// already completed.
export const OPEN_MISSION_STATES = Object.freeze(["planned", "running", "blocked"]);

function refuse(code, evidence = null) {
  return { ok: false, code, evidence };
}

const text = (value) => String(value ?? "").trim();

/**
 * All facts must agree before a recovery may be considered. `ownerApproval` is an exact phrase, not
 * a boolean, so a stray `true` from another flow cannot authorize it.
 */
export function assessBlockedAcceptanceRecovery({
  task, mission, queue = [], commit, ownerApproval = "", recoveryRecord = null, now = () => new Date().toISOString()
} = {}) {
  const sha = text(commit).toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sha)) return refuse("commit_not_full");
  if (sha !== RECOVERY_COMMIT) return refuse("recovery_commit_not_pinned", { commit: sha });
  if (ownerApproval !== RECOVERY_APPROVAL) return refuse("owner_approval_required");
  if (!task || typeof task !== "object" || !mission || typeof mission !== "object") {
    return refuse("recovery_read_missing");
  }

  const taskId = text(task.delivery_id);
  const missionId = text(task.mission_id);
  if (!taskId || !missionId) return refuse("task_identity_missing");
  if (taskId !== RECOVERY_TASK_ID) return refuse("recovery_task_not_pinned", { taskId });
  if (missionId !== RECOVERY_MISSION_ID) return refuse("recovery_mission_not_pinned", { missionId });
  if (text(task.kind) !== "ci.status") return refuse("task_kind_not_ci_status");
  if (text(task.directive) !== "/habitat-task ci.status " + sha) return refuse("task_commit_mismatch");
  if (text(task.state) !== "blocked") return refuse("task_not_blocked", { state: task.state ?? null });
  if (Number(task.attempts) !== 1) return refuse("task_attempts_unexpected", { attempts: task.attempts ?? null });
  if (!BLOCKED_REASON.test(text(task.last_error))) {
    return refuse("blocked_reason_not_recoverable", { lastError: task.last_error ?? null });
  }
  // A live lease belongs to another actor. Refuse instead of racing it; an expired or absent lease is
  // safe because the task is blocked and no worker can claim a blocked row with claim-expected.
  if (task.lease_expires_at && Date.parse(task.lease_expires_at) > Date.parse(now())) {
    return refuse("task_lease_active", { leaseOwner: task.lease_owner ?? null, leaseExpiresAt: task.lease_expires_at });
  }

  const foundMission = text(mission.missionId || mission.id);
  if (!foundMission) return refuse("mission_identity_missing");
  if (foundMission !== missionId) return refuse("mission_identity_mismatch", { missionId: foundMission });
  const status = text(mission.status);
  if (!OPEN_MISSION_STATES.includes(status)) return refuse("mission_not_open", { status: status || null });
  const plan = Array.isArray(mission.tasks) ? mission.tasks : null;
  if (!plan) return refuse("mission_plan_missing");
  if (plan.length !== 1) return refuse("mission_plan_count_invalid", { count: plan.length });
  const planTask = plan[0];
  if (!planTask || text(planTask.id) !== "delivery") return refuse("mission_plan_not_delivery", { planTaskId: planTask?.id ?? null });
  if (planTask.external !== true) return refuse("mission_plan_not_external");
  if (text(planTask.status) === "completed") return refuse("mission_plan_already_completed");

  const otherActive = (Array.isArray(queue) ? queue : [])
    .filter((row) => String(row?.delivery_id || row?.id || "") !== taskId)
    .filter((row) => ACTIVE_TASK_STATES.includes(text(row?.state)));
  if (otherActive.length) {
    return refuse("other_active_work", { tasks: otherActive.map((row) => ({ id: row.delivery_id || row.id || null, state: row.state })) });
  }

  // One task gets one recovery. A second request with the same record is a replay, not a new action.
  if (recoveryRecord) return refuse("recovery_already_recorded", { at: recoveryRecord.at ?? null });

  return {
    ok: true,
    code: "recovery_eligible",
    taskId,
    missionId,
    commit: sha,
    action: "owner-gated compare-and-set blocked -> completed after independent CI verification",
    mutation: false,
    requirements: {
      expectedState: "blocked",
      expectedAttempts: 1,
      nextState: "completed",
      attemptsAfter: 1,
      ownerApproval: RECOVERY_APPROVAL,
      gatewayVerification: "required",
      workerExecution: "forbidden",
      requeue: "forbidden"
    }
  };
}

/**
 * The proof a completed recovery must leave. The attempt count must not move, the task id must not
 * change, and the stored CI proof must name the same commit and an allowed workflow run.
 */
export function validateRecoveryEvidence({
  before, after, missionAfter, verification, recoveryRecord = null
} = {}) {
  if (!before || !after) return refuse("recovery_evidence_missing");
  if (text(before.delivery_id) !== text(after.delivery_id)) return refuse("recovery_task_identity_changed");
  if (text(after.delivery_id) !== RECOVERY_TASK_ID) return refuse("recovery_task_not_pinned", { taskId: after.delivery_id ?? null });
  // The before record must name its own mission. It may not borrow the mission from `missionAfter`.
  if (!text(before.mission_id)) return refuse("recovery_before_mission_missing");
  if (text(before.mission_id) !== RECOVERY_MISSION_ID) {
    return refuse("recovery_before_mission_mismatch", { missionId: before.mission_id });
  }
  // The after record must also name its own mission. A completion read-back that lost or changed
  // the mission is not evidence for this recovery.
  if (!text(after.mission_id)) return refuse("recovery_after_mission_missing");
  if (text(after.mission_id) !== RECOVERY_MISSION_ID) {
    return refuse("recovery_after_mission_mismatch", { missionId: after.mission_id });
  }
  if (text(before.state) !== "blocked") return refuse("recovery_before_not_blocked");
  if (text(after.state) !== "completed") return refuse("recovery_after_not_completed");
  if (Number(before.attempts) !== Number(after.attempts)) return refuse("recovery_attempts_changed");
  if (after.lease_expires_at) return refuse("recovery_lease_not_released");
  if (!verification || typeof verification !== "object") return refuse("recovery_verification_missing");
  if (verification.ok !== true) return refuse("recovery_verification_not_ok", { verification });
  const proof = after.evidence && typeof after.evidence === "object" ? after.evidence : null;
  if (!proof) return refuse("recovery_proof_missing");
  const expectedCommit = text(before.directive).replace(/^\/habitat-task ci\.status\s+/i, "").toLowerCase();
  if (text(proof.commitSha).toLowerCase() !== expectedCommit) {
    return refuse("recovery_proof_commit_mismatch", { commitSha: proof.commitSha ?? null });
  }
  if (expectedCommit !== RECOVERY_COMMIT) return refuse("recovery_proof_commit_not_pinned", { commit: expectedCommit });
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
  const mission = missionAfter?.mission;
  if (text(mission?.missionId || mission?.id) !== RECOVERY_MISSION_ID) {
    return refuse("recovery_mission_not_pinned", { missionId: mission?.missionId ?? mission?.id ?? null });
  }
  const plan = mission?.tasks;
  if (!Array.isArray(plan)) return refuse("recovery_mission_plan_missing");
  if (plan.length !== 1) return refuse("recovery_mission_plan_count_invalid", { count: plan.length });
  const planTask = plan[0];
  if (!planTask || text(planTask.id) !== "delivery") {
    return refuse("recovery_mission_task_not_delivery", { planTaskId: planTask?.id ?? null });
  }
  if (planTask.external !== true) return refuse("recovery_mission_task_not_external");
  if (text(planTask.status) !== "completed") {
    return refuse("recovery_mission_task_not_completed", { status: planTask.status ?? null });
  }
  // No acceptance-recovery table or writer exists today. The one-time action must persist this exact
  // record; a record that cannot name its task and commit is not evidence and is refused.
  if (!recoveryRecord || typeof recoveryRecord !== "object") return refuse("recovery_record_missing");
  if (text(recoveryRecord.taskId) !== RECOVERY_TASK_ID) {
    return refuse("recovery_record_task_mismatch", { taskId: recoveryRecord.taskId ?? null });
  }
  if (!text(recoveryRecord.missionId)) return refuse("recovery_record_mission_missing");
  if (text(recoveryRecord.missionId) !== RECOVERY_MISSION_ID) {
    return refuse("recovery_record_mission_mismatch", { missionId: recoveryRecord.missionId });
  }
  if (text(recoveryRecord.commit).toLowerCase() !== RECOVERY_COMMIT) {
    return refuse("recovery_record_commit_mismatch", { commit: recoveryRecord.commit ?? null });
  }
  if (recoveryRecord.attempts !== 1) {
    return refuse("recovery_record_attempts_invalid", { attempts: recoveryRecord.attempts ?? null });
  }
  return { ok: true, code: "recovery_evidence_complete" };
}
