import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createGatewayRepository } from "../d1-gateway-repository.mjs";
import { createMissionRuntime } from "../ax-mission-runtime.mjs";
import { issueClientToken, registerAxGateway } from "../ax-gateway.mjs";
import { runningControls } from "./helpers/running-controls.mjs";
import {
  recoverBlockedAcceptance,
  validateRecoveryProof,
  inspectAcceptanceRecoveryRollback,
  ACCEPTANCE_RECOVERY_MIGRATION,
  ACCEPTANCE_RECOVERY_TABLE,
  RECOVERY_RESERVATION_TTL_MS,
  RECOVERY_ROLLBACK_POLICY
} from "../ax-acceptance-recovery.mjs";
import { MISSION_STATUSES } from "../ax-mission-engine.mjs";
import {
  RECOVERY_APPROVAL,
  RECOVERY_TASK_ID,
  RECOVERY_MISSION_ID,
  RECOVERY_COMMIT
} from "../scripts/acceptance-recovery-assessment.mjs";

const quiet = { log() {}, warn() {}, error() {} };
const NOW_ISO = "2026-12-12T20:30:00.000Z";
const NOW = Date.parse(NOW_ISO);
const EXPIRED_ISO = "2026-12-12T20:00:00.000Z";
const OLD_ISO = "2026-12-12T19:00:00.000Z";
const NOTE = "ci.status waiting: 1 workflow run(s) are not complete";
const SHA = RECOVERY_COMMIT;
const TASK_ID = RECOVERY_TASK_ID;
const MISSION_ID = RECOVERY_MISSION_ID;

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

function proof(overrides = {}) {
  return {
    repository: "kushxwookiex420/Habitat",
    commitSha: SHA,
    runId: 49019864562,
    workflow: ".github/workflows/test_runner.yml",
    workflowName: "Test runner",
    conclusion: "success",
    verifiedAt: NOW_ISO,
    ...overrides
  };
}

function missionRecord(overrides = {}) {
  return {
    id: MISSION_ID,
    project: "habitat",
    objective: "Complete a verified Habitat milestone",
    requirements: [],
    acceptanceCriteria: [{ id: "c1", statement: "The mission is persisted and can be read back.", required: true }],
    constraints: [],
    risks: [],
    approvals: [],
    milestones: [{ id: "m1", title: "Milestone 1", tasks: ["delivery"] }],
    tasks: [{
      id: "delivery",
      title: "Complete the verified ci.status delivery",
      requires: ["coding"],
      dependsOn: [],
      criteria: [0],
      approvalRequired: false,
      external: true,
      action: null,
      target: null,
      params: null,
      status: "pending",
      attempts: 0,
      assignmentId: null,
      agentId: null,
      verifierAgentId: null,
      evidence: [],
      verificationEvidence: [],
      tests: { ran: 0, passed: 0, failed: 0 },
      error: null
    }],
    status: "planned",
    version: 1,
    submittedBy: "chatgpt",
    createdAt: OLD_ISO,
    updatedAt: OLD_ISO,
    ...overrides
  };
}

async function seedRecovery(h, overrides = {}) {
  const createdAt = overrides.createdAt || NOW_ISO;
  const status = overrides.status || "reserved";
  const row = {
    taskId: TASK_ID,
    missionId: MISSION_ID,
    commit: SHA,
    attempts: 1,
    approval: RECOVERY_APPROVAL,
    status,
    missionVersion: 1,
    blockedReason: NOTE,
    expiresAt: overrides.expiresAt || new Date(Date.parse(createdAt) + RECOVERY_RESERVATION_TTL_MS).toISOString(),
    proofJson: JSON.stringify(overrides.proof || proof()),
    createdAt,
    updatedAt: overrides.updatedAt || createdAt
  };
  await h.query(
    "INSERT INTO " + ACCEPTANCE_RECOVERY_TABLE + " (task_id, mission_id, commit_sha, attempts, approval, status, mission_version, blocked_reason, expires_at, proof_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    [row.taskId, row.missionId, row.commit, row.attempts, row.approval, row.status, row.missionVersion,
      row.blockedReason, row.expiresAt, row.proofJson, row.createdAt, row.updatedAt]
  );
  return row;
}

async function fixture({
  mission = missionRecord(),
  task = {},
  extraTasks = [],
  verifier = null,
  wrapQuery = null,
  wrapRuntime = null
} = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0011_ax_missions.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0036_ax_acceptance_recoveries.sql", import.meta.url), "utf8"));
  const baseQuery = queryFrom(db);
  const query = wrapQuery ? wrapQuery(baseQuery, db) : baseQuery;

  const missionStore = createMissionRepository({ query, now: () => NOW_ISO });
  await missionStore.initialize();
  await query(
    "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [MISSION_ID, mission.project || "habitat", mission.status || "planned", Number(mission.version) || 1, JSON.stringify(mission),
      mission.createdAt || OLD_ISO, mission.updatedAt || OLD_ISO]
  );

  const taskRow = {
    delivery_id: TASK_ID,
    source: "chatgpt",
    github_delivery_id: "chatgpt:gw-fixture:fixture-key",
    actor_id: "gw-fixture",
    issue_number: null,
    kind: "ci.status",
    directive: "/habitat-task ci.status " + SHA,
    state: "blocked",
    attempts: 1,
    lease_owner: "worker-old",
    lease_expires_at: EXPIRED_ISO,
    mission_id: MISSION_ID,
    last_error: NOTE,
    created_at: OLD_ISO,
    updated_at: EXPIRED_ISO,
    ...task
  };
  await query(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, " +
    "lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [taskRow.delivery_id, taskRow.source, taskRow.github_delivery_id, taskRow.actor_id, taskRow.issue_number, taskRow.kind,
      taskRow.directive, taskRow.state, taskRow.attempts, taskRow.lease_owner, taskRow.lease_expires_at, taskRow.mission_id,
      taskRow.last_error, taskRow.created_at, taskRow.updated_at]
  );
  for (const row of extraTasks) {
    await query(
      "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, " +
      "lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [row.delivery_id, row.source || "github", row.github_delivery_id || ("github:" + row.delivery_id), row.actor_id || "244590000",
        row.issue_number ?? 149, row.kind || "ci.status", row.directive || "/habitat-task ci.status " + SHA, row.state || "blocked",
        row.attempts ?? 1, row.lease_owner ?? null, row.lease_expires_at ?? null, row.mission_id ?? null,
        row.last_error ?? "other blocked work", row.created_at || OLD_ISO, row.updated_at || OLD_ISO]
    );
  }

  const runtime = createMissionRuntime({
    controls: runningControls(),
    env: {
      HABITAT_MISSIONS_ENABLED: "true",
      CLOUDFLARE_ACCOUNT_ID: "a",
      HABITAT_D1_DATABASE_ID: "d",
      HABITAT_D1_API_TOKEN: "t"
    },
    query,
    repository: missionStore,
    workforce: { agents: () => [], assign: async () => ({ ok: false, code: "no_worker" }) },
    executors: {},
    now: () => NOW_ISO,
    log: quiet
  });
  await runtime.initialize();
  assert.equal(runtime.configuration().enabled, true);
  const exposedRuntime = wrapRuntime ? wrapRuntime(runtime, db) : runtime;
  const calls = { verify: 0 };
  const ciVerifier = verifier === null
    ? null
    : async (input) => { calls.verify += 1; return verifier(input); };

  const snapshot = async () => ({
    task: (await query("SELECT delivery_id, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, updated_at FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [TASK_ID]))[0],
    tasks: await query("SELECT delivery_id, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, updated_at FROM habitat_ax_task_deliveries ORDER BY delivery_id"),
    mission: (await query("SELECT id, status, version, record_json FROM habitat_ax_missions WHERE id = ?", [MISSION_ID]))[0],
    missionEvents: await query("SELECT seq, type FROM habitat_ax_mission_events WHERE mission_id = ? ORDER BY seq", [MISSION_ID]),
    recoveries: await query("SELECT task_id, mission_id, commit_sha, attempts, approval, status, mission_version, blocked_reason, expires_at, proof_json FROM " + ACCEPTANCE_RECOVERY_TABLE + " ORDER BY task_id")
  });

  const recover = (overrides = {}) => recoverBlockedAcceptance({
    query,
    taskId: TASK_ID,
    missionId: MISSION_ID,
    commit: SHA,
    ownerApproval: RECOVERY_APPROVAL,
    ciVerifier,
    missionRuntime: exposedRuntime,
    now: () => NOW_ISO,
    ...overrides
  });

  return { db, query, missionStore, runtime: exposedRuntime, ciVerifier, calls, snapshot, recover, taskRow, mission };
}

function assertUnchanged(before, after, label) {
  assert.deepEqual(after.task, before.task, label + ": target delivery unchanged");
  assert.deepEqual(after.mission, before.mission, label + ": mission unchanged");
  assert.deepEqual(after.missionEvents, before.missionEvents, label + ": mission events unchanged");
  assert.deepEqual(after.recoveries, before.recoveries, label + ": recovery records unchanged");
  assert.deepEqual(after.tasks, before.tasks, label + ": all deliveries unchanged");
}

/* ---------------------------------------------- migration ---------------------------------------------- */

test("0036 creates the unique recovery record table and is idempotent and additive", async () => {
  assert.equal(ACCEPTANCE_RECOVERY_MIGRATION, "0036_ax_acceptance_recoveries");
  const db = new DatabaseSync(":memory:");
  const sql = readFileSync(new URL("../migrations/0036_ax_acceptance_recoveries.sql", import.meta.url), "utf8");
  db.exec(sql);
  db.exec(sql);
  const insert = db.prepare(
    "INSERT INTO " + ACCEPTANCE_RECOVERY_TABLE + " (task_id, mission_id, commit_sha, attempts, approval, status, mission_version, blocked_reason, expires_at, proof_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"
  );
  const add = (taskId, over = {}) => insert.run(
    taskId, over.missionId || MISSION_ID, over.commit || SHA, over.attempts ?? 1, over.approval || RECOVERY_APPROVAL,
    over.status || "reserved", over.missionVersion ?? 1, over.blockedReason ?? NOTE,
    over.expiresAt || "2026-12-12T20:45:00.000Z", over.proofJson || "{}", NOW_ISO, NOW_ISO
  );
  add(TASK_ID);
  assert.throws(() => add(TASK_ID), /UNIQUE|PRIMARY KEY/i);
  assert.throws(() => add("tsk_second", { attempts: 2 }), /CHECK/i);
  assert.throws(() => add("tsk_third", { status: "other" }), /CHECK/i);
  assert.throws(() => add("tsk_fourth", { commit: "short" }), /CHECK/i);
  assert.throws(() => add("tsk_fifth", { missionVersion: 0 }), /CHECK/i);
  assert.throws(() => add("tsk_sixth", { blockedReason: "" }), /CHECK/i);
  assert.throws(() => add("tsk_seventh", { expiresAt: "short" }), /CHECK/i);
  db.close();
});

/* ---------------------------------------------- valid recovery ---------------------------------------------- */

test("valid recovery closes the delivery with attempts 1, clears only the lease and advances the mission once", async () => {
  const h = await fixture({ verifier: ({ commit }) => ({ ok: true, evidence: proof({ commitSha: commit }) }) });
  try {
    const before = await h.snapshot();
    const result = await h.recover();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.replay, false);
    assert.equal(result.state, "completed");
    assert.equal(result.missionStatus, "completed");
    assert.equal(result.attempts, 1);
    assert.equal(result.recovery.attempts, 1);
    assert.equal(result.recovery.status, "completed");

    const after = await h.snapshot();
    assert.equal(after.task.state, "completed");
    assert.equal(Number(after.task.attempts), 1, "attempts must stay at 1");
    assert.equal(after.task.lease_expires_at, null, "the expired lease is cleared");
    assert.equal(after.task.lease_owner, "worker-old", "only the lease expiry is cleared");
    assert.equal(after.task.mission_id, MISSION_ID);
    const stored = JSON.parse(after.task.last_error);
    assert.equal(stored.commitSha, SHA);
    assert.equal(stored.workflow, ".github/workflows/test_runner.yml");
    assert.equal(stored.conclusion, "success");
    assert.equal(stored.repository, "kushxwookiex420/Habitat");
    assert.equal(stored.runId, 49019864562);
    assert.equal(after.task.updated_at, NOW_ISO);
    assert.notDeepEqual(after.task, before.task);

    assert.equal(after.recoveries.length, 1);
    assert.equal(after.recoveries[0].task_id, TASK_ID);
    assert.equal(after.recoveries[0].mission_id, MISSION_ID);
    assert.equal(after.recoveries[0].commit_sha, SHA);
    assert.equal(Number(after.recoveries[0].attempts), 1);
    assert.equal(after.recoveries[0].approval, RECOVERY_APPROVAL);
    assert.equal(after.recoveries[0].status, "completed");
    assert.equal(Number(after.recoveries[0].mission_version), 1);
    assert.equal(after.recoveries[0].blocked_reason, NOTE);
    assert.equal(after.recoveries[0].expires_at, new Date(NOW + RECOVERY_RESERVATION_TTL_MS).toISOString());

    const missionRow = await h.query("SELECT id, status, version, record_json FROM habitat_ax_missions WHERE id = ?", [MISSION_ID]);
    assert.equal(missionRow[0].status, "completed");
    assert.equal(Number(missionRow[0].version), 2, "the mission advances exactly once");
    const mission = JSON.parse(missionRow[0].record_json);
    assert.equal(mission.tasks.length, 1);
    assert.equal(mission.tasks[0].id, "delivery");
    assert.equal(mission.tasks[0].status, "completed");
    assert.equal(mission.tasks[0].evidence.length, 1);
    assert.equal(JSON.parse(mission.tasks[0].evidence[0]).commitSha, SHA);

    assert.deepEqual(after.missionEvents.map((row) => row.type), ["task.external_verified", "mission.completed"]);
    assert.equal(h.calls.verify, 1, "the verifier is called once");
  } finally {
    h.db.close();
  }
});

test("a completed task that is not the target is untouched and does not block isolation", async () => {
  const h = await fixture({
    verifier: ({ commit }) => ({ ok: true, evidence: proof({ commitSha: commit }) }),
    extraTasks: [{ delivery_id: "tsk_done", state: "completed", attempts: 2, last_error: "{\"old\":true}" }]
  });
  try {
    const before = await h.snapshot();
    const result = await h.recover();
    assert.equal(result.ok, true, JSON.stringify(result));
    const after = await h.snapshot();
    const doneBefore = before.tasks.find((row) => row.delivery_id === "tsk_done");
    const doneAfter = after.tasks.find((row) => row.delivery_id === "tsk_done");
    assert.deepEqual(doneAfter, doneBefore, "another delivery row is never changed");
    assert.equal(after.tasks.length, before.tasks.length);
  } finally {
    h.db.close();
  }
});

/* ---------------------------------------------- verification evidence ---------------------------------------------- */

test("missing, unverifiable, pending, failed and stale CI evidence refuse before any write", async () => {
  const cases = [
    { name: "no verifier wired", verifier: null, configure: null, code: "ci_verification_unavailable" },
    { name: "verifier throws", verifier: () => { throw new Error("github down"); }, code: "ci_verifier_unavailable" },
    { name: "verifier reports pending", verifier: () => ({ ok: false, code: "ci_run_not_terminal", runId: 7 }), code: "ci_run_not_terminal" },
    { name: "verifier reports failed run", verifier: () => ({ ok: false, code: "ci_run_not_successful", runId: 7 }), code: "ci_run_not_successful" },
    { name: "verifier reports missing run", verifier: () => ({ ok: false, code: "ci_run_missing" }), code: "ci_run_missing" },
    { name: "verifier reports incomplete list", verifier: () => ({ ok: false, code: "ci_run_list_incomplete" }), code: "ci_run_list_incomplete" },
    { name: "success without evidence", verifier: () => ({ ok: true }), code: "recovery_proof_missing" },
    { name: "evidence without conclusion", verifier: () => ({ ok: true, evidence: proof({ conclusion: null }) }), code: "recovery_conclusion_not_success" },
    { name: "evidence without allowed workflow", verifier: () => ({ ok: true, evidence: proof({ workflow: ".github/workflows/staging-one-task-acceptance.yml" }) }), code: "recovery_workflow_not_allowed" },
    { name: "evidence without valid run id", verifier: () => ({ ok: true, evidence: proof({ runId: 0 }) }), code: "recovery_run_id_invalid" },
    { name: "evidence without verifiedAt", verifier: () => ({ ok: true, evidence: proof({ verifiedAt: null }) }), code: "recovery_verification_stale" },
    { name: "stale evidence", verifier: () => ({ ok: true, evidence: proof({ verifiedAt: "2026-12-12T20:00:00.000Z" }) }), code: "recovery_verification_stale" },
    { name: "contradictory commit", verifier: () => ({ ok: true, evidence: proof({ commitSha: "f".repeat(40) }) }), code: "recovery_proof_commit_mismatch" },
    { name: "wrong repository", verifier: () => ({ ok: true, evidence: proof({ repository: "someone/else" }) }), code: "recovery_proof_repository_invalid" }
  ];
  for (const item of cases) {
    const h = await fixture({ verifier: item.verifier });
    try {
      const before = await h.snapshot();
      const result = await h.recover(item.configure || {});
      assert.equal(result.ok, false, item.name);
      assert.equal(result.code, item.code, item.name + ": " + JSON.stringify(result));
      assertUnchanged(before, await h.snapshot(), item.name);
    } finally {
      h.db.close();
    }
  }
});

test("oversized verifier evidence is refused rather than truncated", async () => {
  const h = await fixture({ verifier: () => ({ ok: true, evidence: proof({ padding: "x".repeat(600) }) }) });
  try {
    const before = await h.snapshot();
    const result = await h.recover();
    assert.equal(result.ok, false);
    assert.equal(result.code, "delivery_evidence_too_large");
    assertUnchanged(before, await h.snapshot(), "oversized proof");
  } finally {
    h.db.close();
  }
});

/* ---------------------------------------------- identity and commit checks ---------------------------------------------- */

test("wrong task, mission or commit is refused before the database or verifier is touched", async () => {
  const h = await fixture({ verifier: () => { throw new Error("must not be called"); } });
  try {
    const before = await h.snapshot();
    const wrongCommit = "a".repeat(40);
    assert.equal((await h.recover({ taskId: "tsk_other" })).code, "recovery_task_not_pinned");
    assert.equal((await h.recover({ missionId: "msn_other" })).code, "recovery_mission_not_pinned");
    assert.equal((await h.recover({ commit: SHA.slice(0, 12) })).code, "commit_not_full");
    assert.equal((await h.recover({ commit: wrongCommit })).code, "recovery_commit_not_pinned");
    assert.equal((await h.recover({ ownerApproval: "" })).code, "owner_approval_required");
    assert.equal((await h.recover({ ownerApproval: true })).code, "owner_approval_required");
    assert.equal((await h.recover({ ownerApproval: RECOVERY_APPROVAL + " " })).code, "owner_approval_required");
    assert.equal(h.calls.verify, 0, "no verifier call for an identity refusal");
    assertUnchanged(before, await h.snapshot(), "identity refusals");
  } finally {
    h.db.close();
  }
});

test("a task directive for another commit is refused without a write", async () => {
  const h = await fixture({
    verifier: () => ({ ok: true, evidence: proof() }),
    task: { directive: "/habitat-task ci.status " + "b".repeat(40) }
  });
  try {
    const before = await h.snapshot();
    const result = await h.recover();
    assert.equal(result.ok, false);
    assert.equal(result.code, "task_commit_mismatch");
    assert.equal(h.calls.verify, 0);
    assertUnchanged(before, await h.snapshot(), "task directive mismatch");
  } finally {
    h.db.close();
  }
});

/* ---------------------------------------------- changed delivery state ---------------------------------------------- */

test("a changed delivery state, attempt count, lease or blocked reason is refused unchanged", async () => {
  const cases = [
    { task: { state: "running", lease_expires_at: "2026-12-12T20:40:00.000Z" }, code: "task_not_blocked" },
    { task: { state: "completed", attempts: 1 }, code: "task_not_blocked" },
    { task: { attempts: 2 }, code: "task_attempts_unexpected" },
    { task: { attempts: 0 }, code: "task_attempts_unexpected" },
    { task: { last_error: "ci.status waiting: 0 workflow run(s) are not complete" }, code: "blocked_reason_not_recoverable" },
    { task: { last_error: null }, code: "blocked_reason_not_recoverable" },
    { task: { lease_expires_at: "2026-12-12T20:40:00.000Z" }, code: "task_lease_active" },
    { task: { kind: "run.shell" }, code: "task_kind_not_ci_status" },
    { task: { mission_id: "msn_other" }, code: "recovery_mission_not_pinned" }
  ];
  for (const item of cases) {
    const h = await fixture({ verifier: () => ({ ok: true, evidence: proof() }), task: item.task });
    try {
      const before = await h.snapshot();
      const result = await h.recover();
      assert.equal(result.ok, false, JSON.stringify(item));
      assert.equal(result.code, item.code, JSON.stringify(result));
      assert.equal(h.calls.verify, 0, "refused before verification: " + item.code);
      assertUnchanged(before, await h.snapshot(), item.code);
    } finally {
      h.db.close();
    }
  }
});

test("a delivery that changes between the read and compare-and-set rolls back the reserved record", async () => {
  let drifted = false;
  const h = await fixture({
    verifier: () => ({ ok: true, evidence: proof() }),
    wrapQuery: (base, db) => async (sql, params = []) => {
      if (!drifted && /^UPDATE habitat_ax_task_deliveries SET state = 'completed'/.test(sql.trim())) {
        drifted = true;
        db.prepare("UPDATE habitat_ax_task_deliveries SET state = 'running', attempts = 2, lease_owner = 'other-worker', lease_expires_at = ? WHERE delivery_id = ?")
          .run("2026-12-12T20:40:00.000Z", TASK_ID);
      }
      return base(sql, params);
    }
  });
  try {
    const result = await h.recover();
    assert.equal(result.ok, false);
    assert.equal(result.code, "recovery_state_changed", JSON.stringify(result));
    assert.equal(result.rolledBack, true);
    const after = await h.snapshot();
    assert.equal(after.task.state, "running", "the competing state is left as it was");
    assert.equal(Number(after.task.attempts), 2);
    assert.equal(after.recoveries.length, 0, "the reserved record is rolled back");
    assert.equal(after.mission.status, "planned");
    assert.equal(after.missionEvents.length, 0);
    assert.equal(h.calls.verify, 1);
  } finally {
    h.db.close();
  }
});

/* ---------------------------------------------- changed mission state and approvals ---------------------------------------------- */

test("changed mission state, plan or approvals is refused before any write", async () => {
  const cases = [
    { mission: missionRecord({ approvals: [{ id: "a1", status: "pending" }] }), code: "mission_approval_not_approved" },
    { mission: missionRecord({ approvals: [{ id: "a1", status: "rejected" }] }), code: "mission_approval_not_approved" },
    { mission: missionRecord({ approvals: [{ id: "a1", status: "expired" }] }), code: "mission_approval_not_approved" },
    { mission: missionRecord({ approvals: null }), code: "mission_approvals_invalid" },
    { mission: missionRecord({ approvals: [{ id: "a1", status: "approved" }] }), code: null, ok: true },
    { mission: missionRecord({ status: "completed", tasks: [{ ...missionRecord().tasks[0], status: "completed" }] }), code: "mission_not_open" },
    { mission: missionRecord({ status: "failed" }), code: "mission_not_open" },
    { mission: missionRecord({ status: "rejected" }), code: "mission_not_open" },
    { mission: missionRecord({ status: "verification_failed" }), code: "mission_not_open" },
    { mission: missionRecord({ tasks: [{ ...missionRecord().tasks[0], status: "failed" }] }), code: "mission_plan_task_failed" },
    { mission: missionRecord({ tasks: [{ ...missionRecord().tasks[0], tests: { ran: 2, passed: 1, failed: 1 } }] }), code: "mission_tests_not_green" },
    { mission: missionRecord({ tasks: [{ ...missionRecord().tasks[0], tests: null }] }), code: "mission_tests_not_green" },
    { mission: missionRecord({ tasks: [{ ...missionRecord().tasks[0], criteria: [] }] }), code: "mission_criteria_uncovered" },
    { mission: missionRecord({ acceptanceCriteria: null }), code: "mission_criteria_missing" },
    { mission: missionRecord({ tasks: [{ ...missionRecord().tasks[0] }, { id: "extra", external: true, status: "pending" }] }), code: "mission_plan_count_invalid" },
    { mission: missionRecord({ tasks: [{ ...missionRecord().tasks[0], id: "other" }] }), code: "mission_plan_not_delivery" },
    { mission: missionRecord({ tasks: [{ ...missionRecord().tasks[0], external: false }] }), code: "mission_plan_not_external" },
    { mission: missionRecord({ tasks: [{ ...missionRecord().tasks[0], status: "completed" }] }), code: "mission_plan_already_completed" },
    { mission: missionRecord({ id: "msn_other" }), code: "mission_identity_mismatch" }
  ];
  for (const item of cases) {
    // The approved-approval case is a valid recovery and is checked separately below.
    const h = await fixture({ mission: item.mission, verifier: () => ({ ok: true, evidence: proof() }) });
    try {
      const before = await h.snapshot();
      const result = await h.recover();
      if (item.ok) {
        assert.equal(result.ok, true, JSON.stringify(result));
      } else {
        assert.equal(result.ok, false, JSON.stringify(item));
        assert.equal(result.code, item.code, JSON.stringify(result));
        assert.equal(h.calls.verify, 0, "refused before verification: " + item.code);
        assertUnchanged(before, await h.snapshot(), item.code);
      }
    } finally {
      h.db.close();
    }
  }
});

/* ---------------------------------------------- unrelated blocked work ---------------------------------------------- */

test("an unrelated blocked delivery is never recovered and blocks isolation", async () => {
  const h = await fixture({ verifier: () => { throw new Error("must not be called"); } });
  try {
    const before = await h.snapshot();
    assert.equal((await h.recover({ taskId: "tsk_unrelated" })).code, "recovery_task_not_pinned");
    assertUnchanged(before, await h.snapshot(), "unrelated task id");
  } finally {
    h.db.close();
  }
  const h2 = await fixture({
    verifier: () => ({ ok: true, evidence: proof() }),
    extraTasks: [{ delivery_id: "tsk_other_blocked", state: "blocked", attempts: 1, last_error: "some other block" }]
  });
  try {
    const before = await h2.snapshot();
    const result = await h2.recover();
    assert.equal(result.ok, false);
    assert.equal(result.code, "other_active_work", JSON.stringify(result));
    assert.equal(h2.calls.verify, 0);
    assertUnchanged(before, await h2.snapshot(), "other blocked work exists");
  } finally {
    h2.db.close();
  }
});

/* ---------------------------------------------- idempotency and concurrency ---------------------------------------------- */

test("a duplicate recovery replays the terminal state without a second write, event or verifier call", async () => {
  const h = await fixture({ verifier: ({ commit }) => ({ ok: true, evidence: proof({ commitSha: commit }) }) });
  try {
    const first = await h.recover();
    assert.equal(first.ok, true, JSON.stringify(first));
    const afterFirst = await h.snapshot();
    const result1 = await h.query("SELECT status, version, updated_at, record_json FROM habitat_ax_missions WHERE id = ?", [MISSION_ID]);
    const second = await h.recover();
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.replay, true);
    assert.equal(second.state, "completed");
    assert.equal(second.missionStatus, "completed");
    assert.equal(h.calls.verify, 1, "the replay does not call the verifier");
    const afterSecond = await h.snapshot();
    assert.deepEqual(afterSecond.task, afterFirst.task, "the delivery is not written again");
    assert.deepEqual(afterSecond.recoveries, afterFirst.recoveries, "no second recovery record");
    assert.deepEqual(afterSecond.missionEvents, afterFirst.missionEvents, "no second mission event");
    const result2 = await h.query("SELECT status, version, updated_at, record_json FROM habitat_ax_missions WHERE id = ?", [MISSION_ID]);
    assert.deepEqual(result2, result1, "the mission version is not bumped again");
    assert.equal(afterSecond.recoveries.length, 1);
    assert.equal(afterSecond.missionEvents.length, 2);
  } finally {
    h.db.close();
  }
});

test("concurrent recovery attempts converge on one record, one close and one mission advance", async () => {
  const h = await fixture({ verifier: ({ commit }) => ({ ok: true, evidence: proof({ commitSha: commit }) }) });
  try {
    const [left, right] = await Promise.all([h.recover(), h.recover()]);
    assert.equal(left.ok, true, JSON.stringify(left));
    assert.equal(right.ok, true, JSON.stringify(right));
    const after = await h.snapshot();
    assert.equal(after.task.state, "completed");
    assert.equal(Number(after.task.attempts), 1);
    assert.equal(after.task.lease_expires_at, null);
    assert.equal(after.recoveries.length, 1);
    assert.equal(after.recoveries[0].status, "completed");
    assert.equal(after.mission.status, "completed");
    assert.equal(Number(after.mission.version), 2);
    assert.deepEqual(after.missionEvents.map((row) => row.type), ["task.external_verified", "mission.completed"]);
  } finally {
    h.db.close();
  }
});

test("a reserved record left by a crash resumes from the stored proof without another verifier call", async () => {
  const h = await fixture({ verifier: () => { throw new Error("verifier must not be called on resume"); } });
  try {
    await seedRecovery(h, {});
    const before = await h.snapshot();
    assert.equal(before.task.state, "blocked");
    const result = await h.recover();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.repaired, true);
    assert.equal(h.calls.verify, 0, "the stored proof is reused");
    const after = await h.snapshot();
    assert.equal(after.task.state, "completed");
    assert.equal(Number(after.task.attempts), 1);
    assert.equal(after.recoveries.length, 1);
    assert.equal(after.recoveries[0].status, "completed");
    assert.equal(after.mission.status, "completed");
    assert.equal(after.missionEvents.length, 2);
  } finally {
    h.db.close();
  }
});

/* ---------------------------------------------- interruption and rollback ---------------------------------------------- */

test("a reserved record with an already completed delivery resumes without rewriting it or calling the verifier", async () => {
  const h = await fixture({ verifier: () => { throw new Error("verifier must not be called on resume"); } });
  try {
    const proofText = JSON.stringify(proof());
    await seedRecovery(h, {});
    await h.query(
      "UPDATE habitat_ax_task_deliveries SET state = 'completed', last_error = ?, lease_expires_at = NULL, updated_at = ? WHERE delivery_id = ?",
      [proofText, NOW_ISO, TASK_ID]
    );
    const before = await h.snapshot();
    assert.equal(before.task.state, "completed");
    const result = await h.recover();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.repaired, true);
    assert.equal(h.calls.verify, 0, "the stored proof is reused");
    const after = await h.snapshot();
    assert.deepEqual(after.task, before.task, "the completed delivery is not written again");
    assert.equal(after.recoveries.length, 1);
    assert.equal(after.recoveries[0].status, "completed");
    assert.equal(after.mission.status, "completed");
    assert.equal(Number(after.mission.version), 2);
    assert.deepEqual(after.missionEvents.map((row) => row.type), ["task.external_verified", "mission.completed"]);
  } finally {
    h.db.close();
  }
});

test("a delivery_closed record with an already completed mission finishes without another mission advance or event", async () => {
  const completedMission = missionRecord({
    status: "completed",
    version: 2,
    tasks: [{ ...missionRecord().tasks[0], status: "completed", evidence: [JSON.stringify(proof())] }]
  });
  const h = await fixture({
    mission: completedMission,
    task: { state: "completed", lease_expires_at: null, last_error: JSON.stringify(proof()) },
    verifier: () => { throw new Error("verifier must not be called on resume"); },
    wrapRuntime: (runtime) => ({
      ...runtime,
      mission: (id) => runtime.mission(id),
      recordDeliveryOutcome: async () => { throw new Error("completed mission must not be advanced again"); }
    })
  });
  try {
    await seedRecovery(h, { status: "delivery_closed", missionVersion: 1 });
    const before = await h.snapshot();
    const result = await h.recover();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.repaired, true);
    assert.equal(result.missionStatus, "completed");
    assert.equal(h.calls.verify, 0);
    const after = await h.snapshot();
    assert.deepEqual(after.task, before.task, "the delivery is not written again");
    assert.deepEqual(after.mission, before.mission, "the mission is not written again");
    assert.deepEqual(after.missionEvents, before.missionEvents, "no mission event is emitted again");
    assert.equal(after.missionEvents.length, 0);
    assert.equal(after.recoveries.length, 1);
    assert.equal(after.recoveries[0].status, "completed");
  } finally {
    h.db.close();
  }
});

test("a mission version conflict converges when a concurrent writer completed the mission", async () => {
  const h = await fixture({
    verifier: ({ commit }) => ({ ok: true, evidence: proof({ commitSha: commit }) }),
    wrapRuntime: (runtime) => ({
      ...runtime,
      mission: (id) => runtime.mission(id),
      recordDeliveryOutcome: async (input) => {
        const applied = await runtime.recordDeliveryOutcome(input);
        assert.equal(applied.ok, true, "the concurrent writer applied the mission outcome");
        return { ok: false, code: "mission_state_persist_failed", persistenceCode: "mission_version_conflict" };
      }
    })
  });
  try {
    const result = await h.recover();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.repaired, false);
    assert.equal(result.missionStatus, "completed");
    assert.equal(h.calls.verify, 1);
    const after = await h.snapshot();
    assert.equal(after.task.state, "completed");
    assert.equal(Number(after.task.attempts), 1);
    assert.equal(after.recoveries.length, 1);
    assert.equal(after.recoveries[0].status, "completed");
    assert.equal(after.mission.status, "completed");
    assert.equal(Number(after.mission.version), 2, "the mission is advanced once");
    assert.deepEqual(after.missionEvents.map((row) => row.type), ["task.external_verified", "mission.completed"]);
  } finally {
    h.db.close();
  }
});

test("a blocked reason change after assessment is refused even when the re-read reason is non-empty", async () => {
  let drifted = false;
  const h = await fixture({
    verifier: () => ({ ok: true, evidence: proof() }),
    wrapQuery: (base) => async (sql, params = []) => {
      const result = await base(sql, params);
      if (!drifted && /^INSERT INTO habitat_ax_acceptance_recoveries/.test(sql.trim())) {
        drifted = true;
        await base("UPDATE habitat_ax_task_deliveries SET last_error = ? WHERE delivery_id = ?", [NOTE + " (changed after assessment)", TASK_ID]);
      }
      return result;
    }
  });
  try {
    const before = await h.snapshot();
    const result = await h.recover();
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, "recovery_state_changed");
    assert.equal(result.rolledBack, true);
    const after = await h.snapshot();
    assert.equal(after.task.state, "blocked", "the drifted delivery is not closed");
    assert.equal(Number(after.task.attempts), 1);
    assert.equal(after.task.lease_expires_at, before.task.lease_expires_at);
    assert.equal(after.recoveries.length, 0, "the reserved record is rolled back");
    assert.deepEqual(after.mission, before.mission, "mission unchanged");
    assert.deepEqual(after.missionEvents, before.missionEvents, "no mission event");
  } finally {
    h.db.close();
  }
});

test("a blocked reason change between assessment and compare-and-set rolls back the reserved record", async () => {
  let drifted = false;
  const h = await fixture({
    verifier: () => ({ ok: true, evidence: proof() }),
    wrapQuery: (base) => async (sql, params = []) => {
      if (!drifted && /^UPDATE habitat_ax_task_deliveries SET state = 'completed'/.test(sql.trim())) {
        drifted = true;
        await base("UPDATE habitat_ax_task_deliveries SET last_error = ? WHERE delivery_id = ?", [NOTE + " (changed)", TASK_ID]);
      }
      return base(sql, params);
    }
  });
  try {
    const before = await h.snapshot();
    const result = await h.recover();
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, "recovery_state_changed");
    assert.equal(result.rolledBack, true);
    const after = await h.snapshot();
    assert.equal(after.task.state, "blocked", "the drifted delivery is not closed");
    assert.equal(Number(after.task.attempts), 1);
    assert.equal(after.task.lease_expires_at, before.task.lease_expires_at);
    assert.equal(after.recoveries.length, 0, "the reserved record is rolled back");
    assert.deepEqual(after.tasks.find((row) => row.delivery_id !== TASK_ID), undefined);
    assert.deepEqual(after.mission, before.mission, "mission unchanged");
    assert.deepEqual(after.missionEvents, before.missionEvents, "no mission event");
    assert.equal(after.missionEvents.length, 0);
  } finally {
    h.db.close();
  }
});

test("a failure during the delivery compare-and-set keeps the reserved record and the retry converges without a second verifier call", async () => {
  let failed = false;
  const h = await fixture({
    verifier: () => ({ ok: true, evidence: proof() }),
    wrapQuery: (base) => async (sql, params = []) => {
      if (!failed && /^UPDATE habitat_ax_task_deliveries SET state = 'completed'/.test(sql.trim())) {
        failed = true;
        throw new Error("injected delivery write failure");
      }
      return base(sql, params);
    }
  });
  try {
    const before = await h.snapshot();
    const interrupted = await h.recover();
    assert.equal(interrupted.ok, false);
    assert.equal(interrupted.code, "recovery_delivery_write_failed");
    assert.equal(interrupted.retryable, true);
    assert.equal(interrupted.rolledBack, false, "a write error never deletes the reservation");
    assert.equal(interrupted.ambiguous, true);
    assert.equal(interrupted.observedState, "blocked");
    const middle = await h.snapshot();
    assert.deepEqual(middle.task, before.task, "the blocked delivery is unchanged");
    assert.equal(middle.recoveries.length, 1);
    assert.equal(middle.recoveries[0].status, "reserved", "the reservation is kept for convergence");
    assert.deepEqual(middle.mission, before.mission, "mission unchanged");
    assert.deepEqual(middle.missionEvents, before.missionEvents, "no mission event");

    const retried = await h.recover();
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.repaired, true);
    assert.equal(h.calls.verify, 1, "the stored proof is reused without another verifier call");
    const after = await h.snapshot();
    assert.equal(after.task.state, "completed");
    assert.equal(Number(after.task.attempts), 1);
    assert.equal(after.recoveries.length, 1);
    assert.equal(after.recoveries[0].status, "completed");
    assert.equal(after.mission.status, "completed");
    assert.equal(Number(after.mission.version), 2);
    assert.deepEqual(after.missionEvents.map((row) => row.type), ["task.external_verified", "mission.completed"]);
  } finally {
    h.db.close();
  }
});

test("a failure during mission advancement leaves a repairable state and the retry does not rewrite the delivery", async () => {
  let advanced = false;
  const h = await fixture({
    verifier: ({ commit }) => ({ ok: true, evidence: proof({ commitSha: commit }) }),
    wrapRuntime: (runtime) => ({
      ...runtime,
      mission: (id) => runtime.mission(id),
      recordDeliveryOutcome: async (input) => {
        if (!advanced) {
          advanced = true;
          return { ok: false, code: "mission_advance_failed" };
        }
        return runtime.recordDeliveryOutcome(input);
      }
    })
  });
  try {
    const before = await h.snapshot();
    const interrupted = await h.recover();
    assert.equal(interrupted.ok, false);
    assert.equal(interrupted.code, "mission_advance_failed");
    assert.equal(interrupted.retryable, true);
    const middle = await h.snapshot();
    assert.equal(middle.task.state, "completed", "the delivery close is durable");
    assert.equal(Number(middle.task.attempts), 1);
    assert.equal(middle.task.lease_expires_at, null);
    assert.equal(middle.recoveries.length, 1);
    assert.equal(middle.recoveries[0].status, "delivery_closed", "mission advancement is the only pending step");
    assert.equal(middle.mission.status, "planned");
    assert.equal(middle.missionEvents.length, 0);
    assert.notDeepEqual(middle.task, before.task);

    const retried = await h.recover();
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.repaired, true);
    assert.equal(h.calls.verify, 1, "the retry reuses the stored proof and does not call the verifier again");
    const after = await h.snapshot();
    assert.deepEqual(after.task, middle.task, "the delivery is not written a second time");
    assert.equal(after.recoveries.length, 1);
    assert.equal(after.recoveries[0].status, "completed");
    assert.equal(after.mission.status, "completed");
    assert.equal(Number(after.mission.version), 2);
    assert.deepEqual(after.missionEvents.map((row) => row.type), ["task.external_verified", "mission.completed"]);
  } finally {
    h.db.close();
  }
});

test("a storage failure while inserting the recovery record refuses with no write", async () => {
  let failed = false;
  const h = await fixture({
    verifier: () => ({ ok: true, evidence: proof() }),
    wrapQuery: (base) => async (sql, params = []) => {
      if (!failed && /^INSERT INTO habitat_ax_acceptance_recoveries/.test(sql.trim())) {
        failed = true;
        throw new Error("injected recovery record failure");
      }
      return base(sql, params);
    }
  });
  try {
    const before = await h.snapshot();
    const result = await h.recover();
    assert.equal(result.ok, false);
    assert.equal(result.code, "recovery_storage_unavailable");
    assert.equal(result.retryable, true);
    assertUnchanged(before, await h.snapshot(), "interrupted recovery record insert");
  } finally {
    h.db.close();
  }
});

test("a missing recovery table fails closed as schema missing", async () => {
  const h = await fixture({ verifier: () => ({ ok: true, evidence: proof() }) });
  try {
    const before = await h.snapshot();
    h.db.exec("DROP TABLE " + ACCEPTANCE_RECOVERY_TABLE);
    const result = await h.recover();
    assert.equal(result.ok, false);
    assert.equal(result.code, "recovery_schema_missing");
    const afterTask = (await h.query("SELECT delivery_id, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, updated_at FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [TASK_ID]))[0];
    assert.deepEqual(afterTask, before.task);
    const afterMission = (await h.query("SELECT id, status, version, record_json FROM habitat_ax_missions WHERE id = ?", [MISSION_ID]))[0];
    assert.deepEqual(afterMission, before.mission);
    assert.equal((await h.query("SELECT COUNT(*) AS n FROM habitat_ax_mission_events WHERE mission_id = ?", [MISSION_ID]))[0].n, 0);
  } finally {
    h.db.close();
  }
});

/* ---------------------------------------------- mission state handling ---------------------------------------------- */

test("mission state gate supports planned, running and blocked and refuses every other state", async () => {
  const supported = ["planned", "running", "blocked"];
  const scenarios = [
    { status: "planned", planStatus: "pending" },
    { status: "running", planStatus: "pending" },
    { status: "blocked", planStatus: "pending" },
    { status: "blocked", planStatus: "blocked" }
  ];
  for (const { status, planStatus } of scenarios) {
    const h = await fixture({
      mission: missionRecord({
        status,
        tasks: [{ ...missionRecord().tasks[0], status: planStatus }]
      }),
      verifier: ({ commit }) => ({ ok: true, evidence: proof({ commitSha: commit }) })
    });
    try {
      const result = await h.recover();
      assert.equal(result.ok, true, status + "/" + planStatus + ": " + JSON.stringify(result));
      const after = await h.snapshot();
      assert.equal(after.mission.status, "completed", status + " advances through the canonical runtime");
      assert.equal(Number(after.mission.version), 2);
      assert.equal(after.task.state, "completed");
      assert.equal(Number(after.task.attempts), 1);
      assert.deepEqual(after.missionEvents.map((row) => row.type), ["task.external_verified", "mission.completed"]);
    } finally {
      h.db.close();
    }
  }
  const refusedEngine = MISSION_STATUSES.filter((status) => status !== "completed" && !supported.includes(status));
  assert.equal(supported.length + refusedEngine.length + 1, MISSION_STATUSES.length,
    "every engine mission status is partitioned into supported, refused, or completed-repair");
  const refused = [
    ...refusedEngine,
    "completed", "queued", "working", "awaiting_approval", "paused", ""
  ];
  for (const status of refused) {
    const h = await fixture({
      mission: missionRecord({ status }),
      verifier: () => { throw new Error("verifier must not be called for mission status " + status); }
    });
    try {
      const before = await h.snapshot();
      const result = await h.recover();
      assert.equal(result.ok, false, status);
      assert.equal(result.code, "mission_not_open", status + ": " + JSON.stringify(result));
      assert.equal(h.calls.verify, 0, status);
      assertUnchanged(before, await h.snapshot(), "mission state " + status);
    } finally {
      h.db.close();
    }
  }
});

/* ---------------------------------------------- reserved resume safety ---------------------------------------------- */

test("reserved resume revalidates evidence, delivery reason, identity, approvals and mission version", async () => {
  const cases = [
    {
      name: "changed stored proof commit",
      setup: async (h) => { await seedRecovery(h, { proof: proof({ commitSha: "c".repeat(40) }) }); },
      code: "recovery_record_conflict"
    },
    {
      name: "changed delivery evidence after close",
      setup: async (h) => {
        await seedRecovery(h, {});
        await h.query(
          "UPDATE habitat_ax_task_deliveries SET state = 'completed', last_error = ?, lease_expires_at = NULL WHERE delivery_id = ?",
          [JSON.stringify(proof({ runId: 999 })), TASK_ID]
        );
      },
      code: "recovery_partial_state"
    },
    {
      name: "changed blocked reason",
      setup: async (h) => {
        await seedRecovery(h, {});
        await h.query(
          "UPDATE habitat_ax_task_deliveries SET last_error = ? WHERE delivery_id = ?",
          ["ci.status waiting: 2 workflow run(s) are not complete", TASK_ID]
        );
      },
      code: "recovery_reservation_conflict"
    },
    {
      name: "stored proof stale at reservation",
      setup: async (h) => {
        await seedRecovery(h, {
          createdAt: "2026-12-12T20:26:00.000Z",
          expiresAt: "2026-12-12T20:41:00.000Z",
          proof: proof({ verifiedAt: "2026-12-12T20:00:00.000Z" })
        });
      },
      code: "recovery_reservation_proof_stale"
    },
    {
      name: "wrong owner approval phrase",
      args: { ownerApproval: "recover" },
      setup: async (h) => { await seedRecovery(h, {}); },
      code: "owner_approval_required"
    },
    {
      name: "changed mission approvals",
      mission: missionRecord({ approvals: [{ id: "a1", status: "approved" }] }),
      setup: async (h) => {
        await seedRecovery(h, {});
        const changed = missionRecord({ approvals: [{ id: "a1", status: "pending" }] });
        await h.query("UPDATE habitat_ax_missions SET record_json = ? WHERE id = ?", [JSON.stringify(changed), MISSION_ID]);
      },
      code: "mission_approval_not_approved"
    },
    {
      name: "changed mission version",
      setup: async (h) => {
        await seedRecovery(h, {});
        const changed = missionRecord({ version: 2 });
        await h.query("UPDATE habitat_ax_missions SET version = ?, record_json = ? WHERE id = ?", [2, JSON.stringify(changed), MISSION_ID]);
      },
      code: "recovery_reservation_mission_changed"
    },
    {
      name: "other active work",
      setup: async (h) => {
        await seedRecovery(h, {});
        await h.query(
          "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          ["tsk_other_blocked", "github", "github:tsk_other_blocked", "244590000", 149, "ci.status", "/habitat-task ci.status " + SHA,
            "blocked", 1, null, null, null, "other blocked work", OLD_ISO, OLD_ISO]
        );
      },
      code: "other_active_work"
    },
    {
      name: "changed mission identity",
      setup: async (h) => {
        await seedRecovery(h, {});
        const other = missionRecord({ id: "msn_other_mission" });
        await h.query("UPDATE habitat_ax_missions SET record_json = ? WHERE id = ?", [JSON.stringify(other), MISSION_ID]);
      },
      code: "mission_identity_mismatch"
    },
    {
      name: "changed mission status",
      setup: async (h) => {
        await seedRecovery(h, {});
        const failed = missionRecord({ status: "failed" });
        await h.query("UPDATE habitat_ax_missions SET status = ?, record_json = ? WHERE id = ?", ["failed", JSON.stringify(failed), MISSION_ID]);
      },
      code: "mission_not_open"
    },
    {
      name: "changed delivery state",
      setup: async (h) => {
        await seedRecovery(h, {});
        await h.query(
          "UPDATE habitat_ax_task_deliveries SET state = 'running', lease_expires_at = ? WHERE delivery_id = ?",
          ["2026-12-12T20:40:00.000Z", TASK_ID]
        );
      },
      code: "recovery_partial_state"
    }
  ];
  for (const item of cases) {
    const h = await fixture({
      mission: item.mission || missionRecord(),
      verifier: () => { throw new Error("verifier must not be called on resume: " + item.name); }
    });
    try {
      await item.setup(h);
      const before = await h.snapshot();
      const result = await h.recover(item.args || {});
      assert.equal(result.ok, false, item.name + ": " + JSON.stringify(result));
      assert.equal(result.code, item.code, item.name + ": " + JSON.stringify(result));
      assert.equal(h.calls.verify, 0, item.name);
      assertUnchanged(before, await h.snapshot(), item.name);
    } finally {
      h.db.close();
    }
  }
});

test("a reserved record with an already completed delivery and mission finishes without another mission write or event", async () => {
  const completedMission = missionRecord({
    status: "completed",
    version: 2,
    tasks: [{ ...missionRecord().tasks[0], status: "completed", evidence: [JSON.stringify(proof())] }]
  });
  const h = await fixture({
    mission: completedMission,
    task: { state: "completed", lease_expires_at: null, last_error: JSON.stringify(proof()) },
    verifier: () => { throw new Error("verifier must not be called on resume"); },
    wrapRuntime: (runtime) => ({
      ...runtime,
      mission: (id) => runtime.mission(id),
      recordDeliveryOutcome: async () => { throw new Error("completed mission must not be advanced again"); }
    })
  });
  try {
    await seedRecovery(h, { status: "reserved", missionVersion: 1 });
    const before = await h.snapshot();
    const result = await h.recover();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.repaired, true);
    assert.equal(result.missionStatus, "completed");
    assert.equal(h.calls.verify, 0);
    const after = await h.snapshot();
    assert.deepEqual(after.task, before.task, "the delivery is not written again");
    assert.deepEqual(after.mission, before.mission, "the mission is not written again");
    assert.deepEqual(after.missionEvents, before.missionEvents, "no mission event is emitted again");
    assert.equal(after.missionEvents.length, 0);
    assert.equal(after.recoveries.length, 1);
    assert.equal(after.recoveries[0].status, "completed");
  } finally {
    h.db.close();
  }
});

test("an expired pending reservation fails closed for reserved and delivery_closed records", async () => {
  for (const status of ["reserved", "delivery_closed"]) {
    const h = await fixture({
      task: status === "delivery_closed"
        ? { state: "completed", lease_expires_at: null, last_error: JSON.stringify(proof()) }
        : {},
      verifier: () => { throw new Error("verifier must not be called on an expired reservation"); }
    });
    try {
      await seedRecovery(h, {
        status,
        createdAt: "2026-12-12T20:14:30.000Z",
        expiresAt: "2026-12-12T20:29:30.000Z",
        proof: proof({ verifiedAt: "2026-12-12T20:14:00.000Z" })
      });
      const before = await h.snapshot();
      const result = await h.recover();
      assert.equal(result.ok, false, status);
      assert.equal(result.code, "recovery_reservation_expired", status + ": " + JSON.stringify(result));
      assert.equal(h.calls.verify, 0, status);
      assertUnchanged(before, await h.snapshot(), status + " expired reservation");
    } finally {
      h.db.close();
    }
  }
});

test("duplicate reserved resume is idempotent and concurrent resumes converge", async () => {
  const h = await fixture({ verifier: () => { throw new Error("verifier must not be called on resume"); } });
  try {
    await seedRecovery(h, {});
    const first = await h.recover();
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.repaired, true);
    const middle = await h.snapshot();
    const second = await h.recover();
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.replay, true);
    const after = await h.snapshot();
    assert.deepEqual(after.task, middle.task, "the delivery is not written again");
    assert.deepEqual(after.recoveries, middle.recoveries, "no second recovery write");
    assert.deepEqual(after.missionEvents, middle.missionEvents, "no second mission event");
    assert.equal(after.missionEvents.length, 2);
    assert.equal(after.mission.status, "completed");
    assert.equal(Number(after.mission.version), 2);
    assert.equal(h.calls.verify, 0);
  } finally {
    h.db.close();
  }
  const h2 = await fixture({ verifier: () => { throw new Error("verifier must not be called on resume"); } });
  try {
    await seedRecovery(h2, {});
    const [left, right] = await Promise.all([h2.recover(), h2.recover()]);
    assert.equal(left.ok, true, JSON.stringify(left));
    assert.equal(right.ok, true, JSON.stringify(right));
    const after = await h2.snapshot();
    assert.equal(after.task.state, "completed");
    assert.equal(Number(after.task.attempts), 1);
    assert.equal(after.task.lease_expires_at, null);
    assert.equal(after.recoveries.length, 1);
    assert.equal(after.recoveries[0].status, "completed");
    assert.equal(after.mission.status, "completed");
    assert.equal(Number(after.mission.version), 2);
    assert.deepEqual(after.missionEvents.map((row) => row.type), ["task.external_verified", "mission.completed"]);
    assert.equal(h2.calls.verify, 0);
  } finally {
    h2.db.close();
  }
});

/* ---------------------------------------------- rollback evidence guard ---------------------------------------------- */

test("rollback guard refuses to drop recovery audit evidence once any record exists", async () => {
  const h = await fixture({ verifier: ({ commit }) => ({ ok: true, evidence: proof({ commitSha: commit }) }) });
  try {
    assert.equal(RECOVERY_ROLLBACK_POLICY, "forward-only-after-first-record");
    const empty = await inspectAcceptanceRecoveryRollback({ query: h.query });
    assert.equal(empty.ok, true);
    assert.equal(empty.records, 0);
    assert.equal(empty.canDropTable, true);

    await seedRecovery(h, {});
    const reserved = await inspectAcceptanceRecoveryRollback({ query: h.query });
    assert.equal(reserved.ok, false);
    assert.equal(reserved.code, "recovery_audit_evidence_present");
    assert.equal(reserved.records, 1);
    assert.equal(reserved.canDropTable, false);
    assert.equal((await h.snapshot()).recoveries.length, 1, "the guard does not change or drop the record");

    const done = await h.recover();
    assert.equal(done.ok, true, JSON.stringify(done));
    const completed = await inspectAcceptanceRecoveryRollback({ query: h.query });
    assert.equal(completed.ok, false);
    assert.equal(completed.code, "recovery_audit_evidence_present");
    assert.equal(completed.records, 1);
    assert.equal(completed.canDropTable, false);
    const after = await h.snapshot();
    assert.equal(after.recoveries.length, 1);
    assert.equal(after.recoveries[0].status, "completed");
  } finally {
    h.db.close();
  }
  const db = new DatabaseSync(":memory:");
  const absent = await inspectAcceptanceRecoveryRollback({ query: queryFrom(db) });
  assert.equal(absent.ok, true);
  assert.equal(absent.tableAbsent, true);
  assert.equal(absent.canDropTable, true);
  db.close();
});

/* ---------------------------------------------- AX-M357 hardening ---------------------------------------------- */

test("an ambiguous delivery write that committed despite an error keeps the reservation and a retry converges", async () => {
  let thrown = false;
  const h = await fixture({
    verifier: ({ commit }) => ({ ok: true, evidence: proof({ commitSha: commit }) }),
    wrapQuery: (base) => async (sql, params = []) => {
      if (!thrown && /^UPDATE habitat_ax_task_deliveries SET state = 'completed'/.test(sql.trim())) {
        thrown = true;
        await base(sql, params);
        throw new Error("injected timeout after the delivery write committed");
      }
      return base(sql, params);
    }
  });
  try {
    const before = await h.snapshot();
    const interrupted = await h.recover();
    assert.equal(interrupted.ok, false);
    assert.equal(interrupted.code, "recovery_delivery_write_failed");
    assert.equal(interrupted.retryable, true);
    assert.equal(interrupted.rolledBack, false, "a possibly committed write must not delete its reservation");
    assert.equal(interrupted.ambiguous, true);
    assert.equal(interrupted.observedState, "completed");

    const middle = await h.snapshot();
    assert.equal(middle.task.state, "completed", "the committed delivery is observed");
    assert.equal(Number(middle.task.attempts), 1);
    assert.equal(middle.task.lease_expires_at, null);
    assert.notDeepEqual(middle.task, before.task);
    assert.equal(middle.recoveries.length, 1);
    assert.equal(middle.recoveries[0].status, "reserved", "the reservation is kept for convergence");
    assert.equal(middle.mission.status, "planned");
    assert.equal(middle.missionEvents.length, 0);

    const retried = await h.recover();
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.repaired, true);
    assert.equal(h.calls.verify, 1, "the stored proof is reused without another verifier call");
    const after = await h.snapshot();
    assert.deepEqual(after.task, middle.task, "the delivery is not written a second time");
    assert.equal(after.recoveries.length, 1);
    assert.equal(after.recoveries[0].status, "completed");
    assert.equal(after.mission.status, "completed");
    assert.equal(Number(after.mission.version), 2);
    assert.deepEqual(after.missionEvents.map((row) => row.type), ["task.external_verified", "mission.completed"]);
  } finally {
    h.db.close();
  }
});

test("an unreadable delivery state after a write error keeps the reservation and a retry converges", async () => {
  let thrown = false;
  let blind = false;
  const h = await fixture({
    verifier: ({ commit }) => ({ ok: true, evidence: proof({ commitSha: commit }) }),
    wrapQuery: (base) => async (sql, params = []) => {
      if (!thrown && /^UPDATE habitat_ax_task_deliveries SET state = 'completed'/.test(sql.trim())) {
        thrown = true;
        throw new Error("injected delivery write timeout");
      }
      if (thrown && !blind) {
        blind = true;
        throw new Error("injected read failure after the write error");
      }
      return base(sql, params);
    }
  });
  try {
    const interrupted = await h.recover();
    assert.equal(interrupted.ok, false);
    assert.equal(interrupted.code, "recovery_delivery_write_failed");
    assert.equal(interrupted.retryable, true);
    assert.equal(interrupted.rolledBack, false);
    assert.equal(interrupted.ambiguous, true);
    assert.equal(interrupted.observedState, null);
    const middle = await h.snapshot();
    assert.equal(middle.task.state, "blocked", "the unreadable row was not assumed changed");
    assert.equal(middle.recoveries.length, 1);
    assert.equal(middle.recoveries[0].status, "reserved");
    assert.equal(middle.missionEvents.length, 0);

    const retried = await h.recover();
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.repaired, true);
    assert.equal(h.calls.verify, 1, "the stored proof is reused without another verifier call");
    const after = await h.snapshot();
    assert.equal(after.task.state, "completed");
    assert.equal(Number(after.task.attempts), 1);
    assert.equal(after.recoveries.length, 1);
    assert.equal(after.recoveries[0].status, "completed");
    assert.equal(after.mission.status, "completed");
    assert.deepEqual(after.missionEvents.map((row) => row.type), ["task.external_verified", "mission.completed"]);
  } finally {
    h.db.close();
  }
});

test("a reservation is expired at its exact expires_at instant", async () => {
  const h = await fixture({ verifier: () => { throw new Error("verifier must not be called on an expired reservation"); } });
  try {
    await seedRecovery(h, {
      createdAt: "2026-12-12T20:15:00.000Z",
      expiresAt: NOW_ISO,
      proof: proof({ verifiedAt: "2026-12-12T20:14:30.000Z" })
    });
    const before = await h.snapshot();
    const result = await h.recover();
    assert.equal(result.ok, false);
    assert.equal(result.code, "recovery_reservation_expired", JSON.stringify(result));
    assert.equal(h.calls.verify, 0);
    assertUnchanged(before, await h.snapshot(), "exact-expiry reservation");
  } finally {
    h.db.close();
  }
});

test("a completed replay is refused when the mission drifted from completed or gained a pending approval", async () => {
  for (const item of [
    { name: "failed mission", status: "failed", approvals: [], cause: "mission_not_open" },
    { name: "pending approval", status: "completed", approvals: [{ id: "late", status: "pending" }], cause: "mission_approval_not_approved" },
    { name: "completed status with pending delivery task", status: "completed", taskStatus: "pending", approvals: [], cause: "mission_plan_already_completed" }
  ]) {
    const h = await fixture({ verifier: ({ commit }) => ({ ok: true, evidence: proof({ commitSha: commit }) }) });
    try {
      const first = await h.recover();
      assert.equal(first.ok, true, JSON.stringify(first));
      const drifted = missionRecord({
        status: item.status,
        version: 2,
        approvals: item.approvals,
        tasks: [{ ...missionRecord().tasks[0], status: item.taskStatus || "completed", evidence: [JSON.stringify(proof())] }]
      });
      await h.query(
        "UPDATE habitat_ax_missions SET status = ?, version = 2, record_json = ? WHERE id = ?",
        [item.status, JSON.stringify(drifted), MISSION_ID]
      );
      const before = await h.snapshot();
      const replay = await h.recover();
      assert.equal(replay.ok, false, item.name + ": " + JSON.stringify(replay));
      assert.equal(replay.code, "recovery_record_conflict", item.name);
      assert.equal(replay.cause, item.cause, item.name);
      assert.equal(h.calls.verify, 1, item.name + ": the replay never calls the verifier");
      assertUnchanged(before, await h.snapshot(), item.name);
    } finally {
      h.db.close();
    }
  }
});

/* ---------------------------------------------- proof validation unit checks ---------------------------------------------- */

test("validateRecoveryProof enforces repository, workflow, run id, conclusion, commit and freshness", () => {
  assert.equal(validateRecoveryProof(proof(), { nowMs: NOW, maxAgeMs: 300_000 }).ok, true);
  assert.equal(validateRecoveryProof(proof({ verifiedAt: new Date(NOW + 60_000).toISOString() }), { nowMs: NOW, maxAgeMs: 300_000 }).ok, true, "60 seconds of future skew is allowed");
  assert.equal(validateRecoveryProof(proof({ verifiedAt: new Date(NOW + 61_000).toISOString() }), { nowMs: NOW, maxAgeMs: 300_000 }).code, "recovery_verification_stale", "more than 60 seconds future is stale");
      assert.equal(validateRecoveryProof(proof(), { nowMs: NOW + 300_000, maxAgeMs: 300_000 }).ok, true, "exactly 5 minutes old is still fresh");
    assert.equal(validateRecoveryProof(proof(), { nowMs: NOW + 300_001, maxAgeMs: 300_000 }).code, "recovery_verification_stale");
  assert.equal(validateRecoveryProof(proof(), { nowMs: "not-a-date", maxAgeMs: 300_000 }).code, "recovery_verification_stale");
  assert.equal(validateRecoveryProof(proof(), { nowMs: null, maxAgeMs: 300_000 }).code, "recovery_verification_stale");
  assert.equal(validateRecoveryProof(proof(), { maxAgeMs: null }).ok, true, "a stored proof is not aged out");
  assert.equal(validateRecoveryProof(proof({ repository: "other/repo" })).code, "recovery_proof_repository_invalid");
  assert.equal(validateRecoveryProof(proof({ workflow: "x.yml" })).code, "recovery_workflow_not_allowed");
  assert.equal(validateRecoveryProof(proof({ runId: "01" })).code, "recovery_run_id_invalid");
  assert.equal(validateRecoveryProof(proof({ runId: 1.5 })).code, "recovery_run_id_invalid");
  assert.equal(validateRecoveryProof(proof({ conclusion: "failure" })).code, "recovery_conclusion_not_success");
  assert.equal(validateRecoveryProof(proof({ commitSha: "c".repeat(40) })).code, "recovery_proof_commit_mismatch");
  assert.equal(validateRecoveryProof(null).code, "recovery_proof_missing");
});

/* ---------------------------------------------- gateway route ---------------------------------------------------- */

function nonce() {
  return {
    "x-ax-nonce": "n" + NOW.toString(36) + Math.random().toString(36).slice(2),
    "x-ax-timestamp": String(NOW)
  };
}

async function gatewayFixture({ verifier = ({ commit }) => ({ ok: true, evidence: proof({ commitSha: commit }) }) } = {}) {
  const h = await fixture({ verifier });
  const gatewayRepository = createGatewayRepository({ query: h.query, now: () => NOW_ISO });
  await gatewayRepository.initialize();
  const app = express();
  app.use(express.json({ limit: "64kb" }));
  registerAxGateway(app, {
    enabled: true,
    repository: gatewayRepository,
    missionRuntime: h.runtime,
    ciVerifier: h.ciVerifier,
    now: () => NOW,
    log: quiet
  });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  server.unref();
  const base = "http://127.0.0.1:" + server.address().port;
  const issued = await issueClientToken({
    repository: gatewayRepository,
    label: "owner-recovery",
    scopes: ["missions:write"],
    now: () => NOW_ISO
  });
  const worker = await issueClientToken({
    repository: gatewayRepository,
    label: "task-worker",
    scopes: ["tasks:write"],
    now: () => NOW_ISO
  });
  assert.equal(issued.ok, true);
  assert.equal(worker.ok, true);
  const body = () => ({ missionId: MISSION_ID, commit: SHA, ownerApproval: RECOVERY_APPROVAL });
  const post = async (token, payload = body(), headers = {}) => fetch(base + "/ax/v1/tasks/" + TASK_ID + "/recover", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...nonce(),
      ...headers
    },
    body: JSON.stringify(payload)
  });
  return { ...h, gatewayRepository, server, base, issued, worker, body, post };
}

test("the recovery route requires authentication, missions:write, a nonce and the exact owner approval phrase", async () => {
  const h = await gatewayFixture();
  try {
    const before = await h.snapshot();
    assert.equal((await h.post("")).status, 401);
    const wrongScope = await h.post(h.worker.token);
    assert.equal(wrongScope.status, 403);
    assert.equal((await wrongScope.json()).code, "gateway_scope_required");
    const wrongPhrase = await h.post(h.issued.token, { ...h.body(), ownerApproval: "recover" });
    assert.equal(wrongPhrase.status, 403);
    assert.equal((await wrongPhrase.json()).code, "owner_approval_required");
    const missingNonce = await fetch(h.base + "/ax/v1/tasks/" + TASK_ID + "/recover", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + h.issued.token, "x-ax-timestamp": String(NOW) },
      body: JSON.stringify(h.body())
    });
    assert.equal(missingNonce.status, 400);
    assert.equal((await missingNonce.json()).code, "gateway_nonce_required");
    assert.equal(h.calls.verify, 0, "no refusal called the verifier");
    assertUnchanged(before, await h.snapshot(), "route auth refusals");
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("the recovery route recovers once, audits both requests and replays without another write or event", async () => {
  const h = await gatewayFixture();
  try {
    const firstResponse = await h.post(h.issued.token);
    const first = await firstResponse.json();
    assert.equal(firstResponse.status, 200, JSON.stringify(first));
    assert.equal(first.state, "completed");
    assert.equal(first.replay, false);
    const afterFirst = await h.snapshot();

    const replayResponse = await h.post(h.issued.token);
    const replay = await replayResponse.json();
    assert.equal(replayResponse.status, 200, JSON.stringify(replay));
    assert.equal(replay.replay, true);
    assert.equal(h.calls.verify, 1);
    const afterReplay = await h.snapshot();
    assert.deepEqual(afterReplay.task, afterFirst.task);
    assert.deepEqual(afterReplay.recoveries, afterFirst.recoveries);
    assert.deepEqual(afterReplay.missionEvents, afterFirst.missionEvents);
    assert.equal(afterReplay.missionEvents.length, 2);

    const audit = await h.gatewayRepository.listAudit({ limit: 20 });
    const entries = audit.filter((entry) => entry.path === "/ax/v1/tasks/" + TASK_ID + "/recover");
    assert.equal(entries.length, 2, "one audit row per request");
    assert.equal(entries[0].status, 200);
    assert.equal(entries[0].outcome, "blocked_acceptance_recovery_replay");
    assert.equal(entries[1].status, 200);
    assert.equal(entries[1].outcome, "blocked_acceptance_recovered");
    assert.equal(entries.every((entry) => entry.clientId === h.issued.clientId), true);
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("a replayed nonce is refused without a second recovery", async () => {
  const h = await gatewayFixture();
  try {
    const headers = nonce();
    const first = await h.post(h.issued.token, h.body(), headers);
    assert.equal(first.status, 200);
    const before = await h.snapshot();
    const replayed = await h.post(h.issued.token, h.body(), headers);
    assert.equal(replayed.status, 409);
    assert.equal((await replayed.json()).code, "gateway_nonce_replayed");
    assert.deepEqual(await h.snapshot(), before, "a replayed nonce changes nothing");
  } finally {
    h.server.close();
    h.db.close();
  }
});
