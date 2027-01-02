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

function completedTask() {
  return {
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
}

function completedMission() {
  return {
    mission: mission({ status: "verified", tasks: [{ id: "delivery", external: true, status: "completed" }] })
  };
}

function recoveryRecord(overrides = {}) {
  return { taskId: TASK_ID, missionId: MISSION_ID, commit: SHA, attempts: 1, at: NOW, ...overrides };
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
  assert.equal(assess({ commit: "f".repeat(40) }).code, "recovery_commit_not_pinned");
  assert.equal(assess({ task: task({ directive: "/habitat-task ci.status " + "f".repeat(40) }) }).code, "task_commit_mismatch");
});

test("only the one known task, mission and commit can be assessed", () => {
  assert.equal(assess({ task: task({ delivery_id: "tsk_other" }) }).code, "recovery_task_not_pinned");
  assert.equal(assess({ task: task({ mission_id: "msn_other" }) }).code, "recovery_mission_not_pinned");
  assert.equal(assess({ commit: "a".repeat(40) }).code, "recovery_commit_not_pinned");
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
  const record = recoveryRecord();
  const good = validateRecoveryEvidence({ before, after, missionAfter, verification: { ok: true }, recoveryRecord: record });
  assert.equal(good.ok, true, JSON.stringify(good));

  assert.equal(validateRecoveryEvidence({ before, after: { ...after, attempts: 2 }, missionAfter, recoveryRecord: record }).code, "recovery_attempts_changed");
  assert.equal(validateRecoveryEvidence({ before, after: { ...after, state: "blocked" }, missionAfter, recoveryRecord: record }).code, "recovery_after_not_completed");
  assert.equal(validateRecoveryEvidence({ before, after: { ...after, lease_expires_at: NOW }, missionAfter, recoveryRecord: record }).code, "recovery_lease_not_released");
  assert.equal(validateRecoveryEvidence({ before, after: { ...after, evidence: null }, missionAfter, verification: { ok: true }, recoveryRecord: record }).code, "recovery_proof_missing");
  assert.equal(validateRecoveryEvidence({ before, after, missionAfter, verification: { ok: false, code: "ci_run_not_terminal" }, recoveryRecord: record }).code, "recovery_verification_not_ok");
  assert.equal(validateRecoveryEvidence({ before, after, missionAfter, verification: { ok: true }, recoveryRecord: null }).code, "recovery_record_missing");
  assert.equal(validateRecoveryEvidence({ before: { ...before, state: "running" }, after, missionAfter, recoveryRecord: record }).code, "recovery_before_not_blocked");
});

test("the recovery proof requires a present and successful independent verification", () => {
  const before = task();
  const after = completedTask();
  const missionAfter = completedMission();
  const record = recoveryRecord();

  assert.equal(validateRecoveryEvidence({ before, after, missionAfter, recoveryRecord: record }).code, "recovery_verification_missing");
  assert.equal(validateRecoveryEvidence({ before, after, missionAfter, verification: null, recoveryRecord: record }).code, "recovery_verification_missing");
  assert.equal(validateRecoveryEvidence({ before, after, missionAfter, verification: { ok: false }, recoveryRecord: record }).code, "recovery_verification_not_ok");
  assert.equal(validateRecoveryEvidence({ before, after, missionAfter, verification: { ok: "true" }, recoveryRecord: record }).code, "recovery_verification_not_ok");
});

test("the stored proof must name an allowed workflow, a positive run id and success", () => {
  const before = task();
  const missionAfter = completedMission();
  const record = recoveryRecord();
  const verification = { ok: true };
  const withProof = (patch) => ({ ...completedTask(), evidence: { ...completedTask().evidence, ...patch } });

  for (const runId of [undefined, null, 0, -1, 1.5, "abc", "0", "01", "1e5"]) {
    assert.equal(
      validateRecoveryEvidence({ before, after: withProof({ runId }), missionAfter, verification, recoveryRecord: record }).code,
      "recovery_run_id_invalid", String(runId)
    );
  }
  assert.equal(
    validateRecoveryEvidence({ before, after: withProof({ workflow: ".github/workflows/staging-one-task-acceptance.yml" }), missionAfter, verification, recoveryRecord: record }).code,
    "recovery_workflow_not_allowed"
  );
  assert.equal(
    validateRecoveryEvidence({ before, after: withProof({ workflow: ".github/workflows/unknown.yml" }), missionAfter, verification, recoveryRecord: record }).code,
    "recovery_workflow_not_allowed"
  );
  for (const conclusion of ["failure", "cancelled", "timed_out", null]) {
    assert.equal(
      validateRecoveryEvidence({ before, after: withProof({ conclusion }), missionAfter, verification, recoveryRecord: record }).code,
      "recovery_conclusion_not_success", String(conclusion)
    );
  }
});

test("the validator refuses a proof for a different commit, task or mission", () => {
  const record = recoveryRecord();
  const verification = { ok: true };
  const before = task();
  const missionAfter = completedMission();

  // Proof names another commit, with a matching other-commit directive.
  const otherCommit = "f".repeat(40);
  const otherCommitBefore = task({ directive: "/habitat-task ci.status " + otherCommit });
  const otherCommitAfter = { ...completedTask(), evidence: { ...completedTask().evidence, commitSha: otherCommit } };
  assert.equal(
    validateRecoveryEvidence({ before: otherCommitBefore, after: otherCommitAfter, missionAfter, verification, recoveryRecord: record }).code,
    "recovery_proof_commit_not_pinned"
  );
  assert.equal(
    validateRecoveryEvidence({ before, after: { ...completedTask(), evidence: { ...completedTask().evidence, commitSha: otherCommit } }, missionAfter, verification, recoveryRecord: record }).code,
    "recovery_proof_commit_mismatch"
  );

  // A different task is refused before any proof is trusted.
  const otherTask = "tsk_other";
  assert.equal(
    validateRecoveryEvidence({ before: task({ delivery_id: otherTask }), after: { ...completedTask(), delivery_id: otherTask }, missionAfter, verification, recoveryRecord: record }).code,
    "recovery_task_not_pinned"
  );
  assert.equal(
    validateRecoveryEvidence({ before, after: { ...completedTask(), delivery_id: otherTask }, missionAfter, verification, recoveryRecord: record }).code,
    "recovery_task_identity_changed"
  );

  // A completed read-back for another mission is refused.
  assert.equal(
    validateRecoveryEvidence({ before, after: completedTask(), missionAfter: { mission: { ...missionAfter.mission, missionId: "msn_other" } }, verification, recoveryRecord: record }).code,
    "recovery_mission_not_pinned"
  );
});

test("the before task must carry the pinned mission itself", () => {
  const verification = { ok: true };
  const recovery = recoveryRecord();
  assert.equal(
    validateRecoveryEvidence({ before: task({ mission_id: undefined }), after: completedTask(), missionAfter: completedMission(), verification, recoveryRecord: recovery }).code,
    "recovery_before_mission_missing"
  );
  assert.equal(
    validateRecoveryEvidence({ before: task({ mission_id: null }), after: completedTask(), missionAfter: completedMission(), verification, recoveryRecord: recovery }).code,
    "recovery_before_mission_missing"
  );
  assert.equal(
    validateRecoveryEvidence({ before: task({ mission_id: "msn_other" }), after: completedTask(), missionAfter: completedMission(), verification, recoveryRecord: recovery }).code,
    "recovery_before_mission_mismatch"
  );
});

test("the after task must carry the pinned mission itself", () => {
  const verification = { ok: true };
  const recovery = recoveryRecord();
  const check = (afterPatch) => validateRecoveryEvidence({
    before: task(), after: { ...completedTask(), ...afterPatch }, missionAfter: completedMission(), verification, recoveryRecord: recovery
  }).code;

  assert.equal(check({ mission_id: undefined }), "recovery_after_mission_missing");
  assert.equal(check({ mission_id: null }), "recovery_after_mission_missing");
  assert.equal(check({ mission_id: "" }), "recovery_after_mission_missing");
  assert.equal(check({ mission_id: "msn_other" }), "recovery_after_mission_mismatch");
  assert.equal(check({}), "recovery_evidence_complete");
});

test("the recovery record must name the pinned mission itself", () => {
  const verification = { ok: true };
  const check = (overrides) => validateRecoveryEvidence({
    before: task(), after: completedTask(), missionAfter: completedMission(), verification, recoveryRecord: recoveryRecord(overrides)
  }).code;

  assert.equal(check({ missionId: undefined }), "recovery_record_mission_missing");
  assert.equal(check({ missionId: null }), "recovery_record_mission_missing");
  assert.equal(check({ missionId: "" }), "recovery_record_mission_missing");
  assert.equal(check({ missionId: "msn_other" }), "recovery_record_mission_mismatch");
  assert.equal(check({}), "recovery_evidence_complete");
});

test("the post-recovery mission plan must be exactly one completed external delivery task", () => {
  const verification = { ok: true };
  const recovery = recoveryRecord();
  const check = (missionAfter) => validateRecoveryEvidence({
    before: task(), after: completedTask(), missionAfter, verification, recoveryRecord: recovery
  }).code;
  const plan = (tasks) => ({ mission: mission({ status: "verified", tasks }) });
  const done = { id: "delivery", external: true, status: "completed" };

  assert.equal(check({ mission: { missionId: MISSION_ID, status: "verified" } }), "recovery_mission_plan_missing");
  assert.equal(check(plan([])), "recovery_mission_plan_count_invalid");
  assert.equal(check(plan([done, { ...done }])), "recovery_mission_plan_count_invalid");
  assert.equal(check(plan([{ ...done, id: "other" }])), "recovery_mission_task_not_delivery");
  assert.equal(check(plan([{ ...done, external: false }])), "recovery_mission_task_not_external");
  assert.equal(check(plan([{ ...done, status: "blocked" }])), "recovery_mission_task_not_completed");
  assert.equal(check(plan([{ id: "delivery", external: true }])), "recovery_mission_task_not_completed");
  assert.equal(validateRecoveryEvidence({
    before: task(), after: completedTask(), missionAfter: completedMission(), verification, recoveryRecord: recovery
  }).ok, true);
});

test("the recovery record must bind the pinned task, commit and one attempt", () => {
  const verification = { ok: true };
  const check = (recoveryRecord) => validateRecoveryEvidence({
    before: task(), after: completedTask(), missionAfter: completedMission(), verification, recoveryRecord
  }).code;

  assert.equal(check(null), "recovery_record_missing");
  assert.equal(check({}), "recovery_record_task_mismatch");
  assert.equal(check(recoveryRecord({ taskId: "tsk_other" })), "recovery_record_task_mismatch");
  assert.equal(check(recoveryRecord({ taskId: undefined })), "recovery_record_task_mismatch");
  assert.equal(check(recoveryRecord({ commit: undefined })), "recovery_record_commit_mismatch");
  assert.equal(check(recoveryRecord({ commit: "f".repeat(40) })), "recovery_record_commit_mismatch");
  assert.equal(check(recoveryRecord({ commit: SHA.toUpperCase() })), "recovery_evidence_complete");
  for (const attempts of [0, 2, -1, "1", 1.5, null, undefined]) {
    assert.equal(check(recoveryRecord({ attempts })), "recovery_record_attempts_invalid", String(attempts));
  }
  assert.equal(check(recoveryRecord()), "recovery_evidence_complete");
});
