import test from "node:test";
import assert from "node:assert/strict";
import {
  assessBlockedAcceptanceRecovery, validateRecoveryEvidence, RECOVERY_APPROVAL, BLOCKED_REASON
} from "../scripts/acceptance-recovery-assessment.mjs";

const SHA = "2b032217b2ee876413ba904813112746567339a8";
const TASK_ID = "tsk_54cdfeb5-3bba-4f9a-ac52-0f971578c810";
const MISSION_ID = "msn_18f69f41d544628896237746";
const NOW = "2026-12-12T20:30:00.000Z";

function task(overrides = {}) {
  return {
    delivery_id: TASK_ID,
    mission_id: MISSION_ID,
    kind: "ci.status",
    directive: "/habitat-task ci.status " + SHA,
    state: "blocked",
    attempts: 1,
    lease_owner: null,
    lease_expires_at: null,
    last_error: "ci.status waiting: 1 workflow run(s) are not complete",
    ...overrides
  };
}

function mission(overrides = {}) {
  return {
    missionId: MISSION_ID,
    status: "blocked",
    tasks: [{ id: "delivery", external: true, status: "blocked" }],
    ...overrides
  };
}

function assess(overrides = {}) {
  return assessBlockedAcceptanceRecovery({
    task: task(),
    mission: mission(),
    queue: [task()],
    commit: SHA,
    ownerApproval: RECOVERY_APPROVAL,
    now: () => NOW,
    ...overrides
  });
}

test("the observed blocked acceptance task is eligible for an owner-gated assessment only", () => {
  const result = assess();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.mutation, false, "an assessment never mutates");
  assert.equal(result.taskId, TASK_ID);
  assert.equal(result.missionId, MISSION_ID);
  assert.deepEqual(result.requirements, {
    expectedState: "blocked",
    expectedAttempts: 1,
    nextState: "completed",
    attemptsAfter: 1,
    ownerApproval: RECOVERY_APPROVAL,
    gatewayVerification: "required",
    workerExecution: "forbidden",
    requeue: "forbidden"
  });
  assert.equal(BLOCKED_REASON.test("ci.status waiting: 1 workflow run(s) are not complete"), true);
});

test("no recovery can be assessed without the exact owner approval phrase", () => {
  for (const ownerApproval of ["", "true", true, RECOVERY_APPROVAL + " ", "recover"]) {
    assert.equal(assess({ ownerApproval }).code, "owner_approval_required", String(ownerApproval));
  }
});

test("only the exact full commit and directive can be recovered", () => {
  assert.equal(assess({ commit: SHA.slice(0, 12) }).code, "commit_not_full");
  assert.equal(assess({ commit: "f".repeat(40) }).code, "task_commit_mismatch");
  assert.equal(assess({ task: task({ directive: "/habitat-task ci.status " + "f".repeat(40) }) }).code, "task_commit_mismatch");
});

test("the task must be blocked, on its first attempt, for the known pending-run reason", () => {
  assert.equal(assess({ task: task({ state: "running" }) }).code, "task_not_blocked");
  assert.equal(assess({ task: task({ state: "completed" }) }).code, "task_not_blocked");
  assert.equal(assess({ task: task({ attempts: 0 }) }).code, "task_attempts_unexpected");
  assert.equal(assess({ task: task({ attempts: 2 }) }).code, "task_attempts_unexpected");
  assert.equal(assess({ task: task({ last_error: "unsupported task kind: run.shell" }) }).code, "blocked_reason_not_recoverable");
  assert.equal(assess({ task: task({ last_error: null }) }).code, "blocked_reason_not_recoverable");
});

test("a live lease or foreign work refuses the assessment", () => {
  const live = assess({ task: task({ lease_owner: "other-worker", lease_expires_at: "2026-12-12T20:31:00.000Z" }) });
  assert.equal(live.code, "task_lease_active");
  const expired = assess({ task: task({ lease_owner: "other-worker", lease_expires_at: "2026-12-12T20:29:00.000Z" }) });
  assert.equal(expired.ok, true, "an expired lease is not held");
  assert.equal(assess({ queue: [task(), { delivery_id: "tsk_other", state: "queued" }] }).code, "other_active_work");
  assert.equal(assess({ queue: [task(), { delivery_id: "tsk_done", state: "completed" }] }).ok, true);
});

test("the mission must be the task's own open mission with one external delivery plan", () => {
  assert.equal(assess({ mission: mission({ missionId: "msn_other" }) }).code, "mission_identity_mismatch");
  assert.equal(assess({ mission: mission({ status: "completed" }) }).code, "mission_not_open");
  assert.equal(assess({ mission: mission({ tasks: [] }) }).code, "mission_plan_count_invalid");
  assert.equal(assess({ mission: mission({ tasks: [{ id: "delivery", external: true }, { id: "x", external: true }] }) }).code, "mission_plan_count_invalid");
  assert.equal(assess({ mission: mission({ tasks: [{ id: "other", external: true }] }) }).code, "mission_plan_not_delivery");
  assert.equal(assess({ mission: mission({ tasks: [{ id: "delivery", external: false }] }) }).code, "mission_plan_not_external");
  assert.equal(assess({ mission: mission({ tasks: [{ id: "delivery", external: true, status: "completed" }] }) }).code, "mission_plan_already_completed");
});

test("one task gets one recovery; a recorded recovery refuses a replay", () => {
  assert.equal(assess({ recoveryRecord: { at: NOW, attempts: 1 } }).code, "recovery_already_recorded");
  assert.equal(assess({ recoveryRecord: {} }).code, "recovery_already_recorded");
});

test("a recovery proof must show one terminal completion with no changed attempt count", () => {
  const before = task({ evidence: undefined });
  const after = {
    ...task(),
    state: "completed",
    last_error: null,
    evidence: {
      repository: "kushxwookiex420/Habitat",
      commitSha: SHA,
      runId: 49019864562,
      workflow: ".github/workflows/test_runner.yml",
      conclusion: "success"
    }
  };
  const missionAfter = { mission: mission({ status: "verified", tasks: [{ id: "delivery", external: true, status: "completed" }] }) };
  const record = { at: NOW, attempts: 1 };
  const good = validateRecoveryEvidence({ before, after, missionAfter, verification: { ok: true }, recoveryRecord: record });
  assert.equal(good.ok, true, JSON.stringify(good));

  assert.equal(validateRecoveryEvidence({ before, after: { ...after, attempts: 2 }, missionAfter, recoveryRecord: record }).code, "recovery_attempts_changed");
  assert.equal(validateRecoveryEvidence({ before, after: { ...after, state: "blocked" }, missionAfter, recoveryRecord: record }).code, "recovery_after_not_completed");
  assert.equal(validateRecoveryEvidence({ before, after: { ...after, lease_expires_at: NOW }, missionAfter, recoveryRecord: record }).code, "recovery_lease_not_released");
  assert.equal(validateRecoveryEvidence({ before, after: { ...after, evidence: null }, missionAfter, recoveryRecord: record }).code, "recovery_proof_missing");
  assert.equal(validateRecoveryEvidence({ before, after, missionAfter, verification: { ok: false, code: "ci_run_not_terminal" }, recoveryRecord: record }).code, "recovery_verification_not_ok");
  assert.equal(validateRecoveryEvidence({ before, after, missionAfter, recoveryRecord: null }).code, "recovery_record_missing");
  assert.equal(validateRecoveryEvidence({ before: { ...before, state: "running" }, after, missionAfter, recoveryRecord: record }).code, "recovery_before_not_blocked");
});
