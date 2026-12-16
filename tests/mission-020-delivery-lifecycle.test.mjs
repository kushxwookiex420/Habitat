import test from "node:test";
import assert from "node:assert/strict";

import { acceptancePayload } from "../scripts/mission-020-one-task-acceptance.mjs";
import { advanceFailureResponse } from "../ax-gateway.mjs";
import { createMission020Stack } from "./helpers/mission-020-stack.mjs";

const SHA = "a".repeat(40);
const REPO = "kushxwookiex420/Habitat";
const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const ISO = new Date(NOW).toISOString();

/** A valid verifier proof whose compact JSON is exactly `length` characters. */
function proofAt(length) {
  const base = {
    repository: REPO,
    commitSha: SHA,
    runId: 987654,
    workflow: ".github/workflows/build.yml",
    workflowName: "Build",
    conclusion: "success",
    verifiedAt: ISO
  };
  const withoutNote = JSON.stringify({ ...base, note: "" });
  const pad = length - withoutNote.length;
  assert.ok(pad >= 0, "the requested proof length must fit the base record");
  return { ...base, note: "x".repeat(pad) };
}

let nonceSeq = 0;
const nonce = (label) => "mission020_lifecycle_" + label + "_" + (++nonceSeq);

function payload(key, objectiveSuffix = "", commit = SHA) {
  const base = acceptancePayload({ commit, idempotencyKey: key });
  return objectiveSuffix ? { ...base, objective: base.objective + " " + objectiveSuffix } : base;
}

function writeHeaders(token, label) {
  return {
    authorization: "Bearer " + token,
    "content-type": "application/json",
    "x-ax-nonce": nonce(label),
    "x-ax-timestamp": String(NOW)
  };
}

async function submit(stack, token, body) {
  const response = await fetch(stack.base + "/ax/v1/chatgpt/missions", {
    method: "POST",
    headers: writeHeaders(token, "submit"),
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

async function claimExpected(stack, token, taskId) {
  const response = await fetch(stack.base + "/ax/v1/tasks/" + encodeURIComponent(taskId) + "/claim-expected", {
    method: "POST",
    headers: writeHeaders(token, "claim"),
    body: "{}"
  });
  return { status: response.status, body: await response.json() };
}

async function post(stack, token, path, label, body = {}) {
  const response = await fetch(stack.base + path, {
    method: "POST",
    headers: writeHeaders(token, label),
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

async function readMission(stack, token, missionId) {
  const response = await fetch(stack.base + "/ax/v1/missions/" + encodeURIComponent(missionId), {
    headers: { authorization: "Bearer " + token }
  });
  return { status: response.status, body: await response.json() };
}

async function missionRow(stack, missionId) {
  const rows = await stack.query("SELECT status, record_json FROM habitat_ax_missions WHERE id = ?", [missionId]);
  return rows[0] ? JSON.parse(rows[0].record_json) : null;
}

async function deliveryRow(stack, taskId) {
  const rows = await stack.query(
    "SELECT state, last_error, mission_id FROM habitat_ax_task_deliveries WHERE delivery_id = ?",
    [taskId]
  );
  return rows[0] || null;
}

async function completionEvents(stack, missionId) {
  const rows = await stack.query(
    "SELECT COUNT(*) AS n FROM habitat_ax_mission_events WHERE mission_id = ? AND type = 'mission.completed'",
    [missionId]
  );
  return Number(rows[0].n);
}

async function preparedMission(stack, key, suffix = "", commit = SHA) {
  const missions = await stack.issue(["missions:write", "missions:read"]);
  const tasks = await stack.issue(["tasks:write"]);
  const accepted = await submit(stack, missions.token, payload(key, suffix, commit));
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  const claimed = await claimExpected(stack, tasks.token, accepted.body.taskId);
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  return { missions, tasks, missionId: accepted.body.missionId, taskId: accepted.body.taskId };
}

test("a verified delivery advances its parent mission to completed through the canonical engine", async () => {
  const stack = await createMission020Stack();
  try {
    const { missions, tasks, missionId, taskId } = await preparedMission(stack, "mission020_life_0001");
    const record = await missionRow(stack, missionId);
    assert.equal(record.status, "planned");
    assert.equal(record.tasks.length, 1, "a delivery mission plans exactly one task");
    assert.equal(record.tasks[0].id, "delivery");
    assert.equal(record.tasks[0].external, true);
    assert.deepEqual(record.tasks[0].criteria, [0, 1], "the delivery task covers every criterion");

    const started = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/start", "start");
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const completed = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "complete", { outcome: "completed" });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.missionStatus, "completed");
    assert.equal(completed.body.missionId, missionId);

    const mission = await readMission(stack, missions.token, missionId);
    assert.equal(mission.status, 200);
    assert.equal(mission.body.mission.status, "completed");
    assert.equal(mission.body.delivery.verified, true);
    assert.equal(mission.body.delivery.executed, true);

    const advanced = await missionRow(stack, missionId);
    assert.equal(advanced.status, "completed");
    assert.equal(advanced.tasks[0].status, "completed");
    assert.ok(advanced.tasks[0].evidence.length > 0, "the mission task carries the verifier evidence");
    assert.equal(advanced.tasks[0].tests.failed, 0);
    assert.equal(await completionEvents(stack, missionId), 1);
  } finally {
    await stack.close();
  }
});

test("the mission advances only when the independent verifier proves the delivery", async () => {
  let verifiedCalls = 0;
  let refuse = true;
  const stack = await createMission020Stack({
    ciVerifier: async ({ commit }) => {
      verifiedCalls += 1;
      if (refuse) return { ok: false, code: "ci_evidence_unavailable" };
      return {
        ok: true,
        evidence: { repository: REPO, commitSha: commit, runId: 987654, workflow: ".github/workflows/build.yml", workflowName: "Build", conclusion: "success", verifiedAt: new Date(NOW).toISOString() }
      };
    }
  });
  try {
    const { missions, tasks, missionId, taskId } = await preparedMission(stack, "mission020_life_0002", "unverified");
    await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/start", "start");
    const refused = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "complete", { outcome: "completed" });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.missionStatus, undefined, "a refused delivery reports no mission success");
    assert.ok(verifiedCalls >= 1, "the verifier ran before any completion");

    const planned = await missionRow(stack, missionId);
    assert.equal(planned.status, "planned");
    assert.equal(planned.tasks[0].status, "pending");
    const read = await readMission(stack, missions.token, missionId);
    assert.equal(read.body.delivery.verified, false);
    assert.equal(await completionEvents(stack, missionId), 0);

    // The same delivery is accepted once the verifier proves it: the gate, not the caller, decides.
    refuse = false;
    const accepted = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "complete2", { outcome: "completed" });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.missionStatus, "completed");
    assert.equal(await completionEvents(stack, missionId), 1);
  } finally {
    await stack.close();
  }
});

test("a failed delivery marks its mission failed and never completes it", async () => {
  const stack = await createMission020Stack();
  try {
    const { missions, tasks, missionId, taskId } = await preparedMission(stack, "mission020_life_0003", "failed");
    await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/start", "start");
    const failed = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "complete", {
      outcome: "failed",
      evidence: "ci.status rejected: commit SHA must be 7-40 hexadecimal characters"
    });
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal(failed.body.missionStatus, "failed", "the failure is visible at mission level");

    const record = await missionRow(stack, missionId);
    assert.equal(record.status, "failed");
    assert.equal(record.tasks[0].status, "failed");
    assert.equal(record.tasks[0].error, "delivery_failed");
    const read = await readMission(stack, missions.token, missionId);
    assert.equal(read.body.mission.status, "failed");
    assert.equal(read.body.delivery.verified, false);
    assert.equal(await completionEvents(stack, missionId), 0);

    // A permanent failure cannot be rewritten as a success by a later outcome or by recovery.
    const upgrade = await stack.missionRuntime.recordDeliveryOutcome({
      missionId,
      taskId: "delivery",
      deliveryId: taskId,
      evidence: [{ commitSha: SHA, conclusion: "success" }]
    });
    assert.equal(upgrade.ok, false);
    assert.equal(upgrade.code, "external_outcome_failed_terminal");
    assert.equal((await missionRow(stack, missionId)).status, "failed");
    assert.equal(await completionEvents(stack, missionId), 0);
  } finally {
    await stack.close();
  }
});

test("a duplicate completion event replays without a second mission advance", async () => {
  const stack = await createMission020Stack();
  try {
    const { missions, tasks, missionId, taskId } = await preparedMission(stack, "mission020_life_0004", "duplicate");
    await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/start", "start");
    const first = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "complete");
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.replay, undefined);
    const recordAfterFirst = await missionRow(stack, missionId);
    const proofAfterFirst = JSON.stringify(recordAfterFirst);

    const duplicate = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "complete2");
    assert.equal(duplicate.status, 200, JSON.stringify(duplicate.body));
    assert.equal(duplicate.body.replay, true);
    assert.equal(duplicate.body.missionStatus, "completed");

    const record = await missionRow(stack, missionId);
    assert.equal(record.status, "completed");
    assert.equal(record.tasks[0].status, "completed");
    assert.equal(JSON.stringify(record), proofAfterFirst, "a replay rewrites no mission state");
    assert.equal(await completionEvents(stack, missionId), 1, "one durable completion event");
    assert.equal(await readMission(stack, missions.token, missionId).then((r) => r.body.delivery.verified), true);
  } finally {
    await stack.close();
  }
});

test("concurrent completion attempts settle on one completed mission and one event", async () => {
  const stack = await createMission020Stack();
  try {
    const { missions, tasks, missionId, taskId } = await preparedMission(stack, "mission020_life_0005", "concurrent");
    await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/start", "start");
    const [a, b] = await Promise.all([
      post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "completeA"),
      post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "completeB")
    ]);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(b.status, 200, JSON.stringify(b.body));
    assert.equal(a.body.missionStatus, "completed");
    assert.equal(b.body.missionStatus, "completed");

    const record = await missionRow(stack, missionId);
    assert.equal(record.status, "completed");
    assert.equal(record.tasks[0].evidence.length, 1, "the proof is appended exactly once");
    assert.equal(await completionEvents(stack, missionId), 1, "concurrent completion emits one event");
    const rows = await stack.query("SELECT state, attempts FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [taskId]);
    assert.equal(rows[0].state, "completed");
    assert.equal(Number(rows[0].attempts), 1);
    assert.equal(await readMission(stack, missions.token, missionId).then((r) => r.body.delivery.verified), true);
  } finally {
    await stack.close();
  }
});

test("a restart between delivery persistence and mission advancement recovers on replay", async () => {
  const stack = await createMission020Stack();
  try {
    const { missions, tasks, missionId, taskId } = await preparedMission(stack, "mission020_life_0006", "restart");
    await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/start", "start");
    // The delivery write committed and the process died before the mission step ran. The row is the
    // durable truth; the replay of the same authenticated completion is the repair path.
    await stack.query(
      "UPDATE habitat_ax_task_deliveries SET state = 'completed', attempts = 1, last_error = ?, updated_at = ? WHERE delivery_id = ?",
      [JSON.stringify({ repository: REPO, commitSha: SHA, runId: 987654, workflow: ".github/workflows/build.yml", conclusion: "success" }), new Date(NOW).toISOString(), taskId]
    );
    assert.equal((await missionRow(stack, missionId)).status, "planned", "the mission is still behind");

    const repaired = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "repair");
    assert.equal(repaired.status, 200, JSON.stringify(repaired.body));
    assert.equal(repaired.body.replay, true);
    assert.equal(repaired.body.missionStatus, "completed");
    assert.equal((await missionRow(stack, missionId)).status, "completed");
    assert.equal(await completionEvents(stack, missionId), 1);
  } finally {
    await stack.close();
  }
});

test("a failed advancement is visible, leaves the delivery durable, and retries to completion", async () => {
  const stack = await createMission020Stack({
    advanceFailure: { remaining: 1, code: "mission_state_persist_failed" }
  });
  try {
    const { missions, tasks, missionId, taskId } = await preparedMission(stack, "mission020_life_0007", "retry");
    await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/start", "start");
    const broken = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "completeBroken");
    assert.equal(broken.status, 502, JSON.stringify(broken.body));
    assert.equal(broken.body.ok, false);
    assert.equal(broken.body.code, "mission_state_persist_failed");
    assert.equal(broken.body.retryable, true);
    assert.equal((await missionRow(stack, missionId)).status, "planned");
    const delivery = await stack.query("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [taskId]);
    assert.equal(delivery[0].state, "completed", "the verified delivery stays durable");

    const retried = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "completeRetry");
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(retried.body.missionStatus, "completed");
    assert.equal((await missionRow(stack, missionId)).status, "completed");
    assert.equal(await completionEvents(stack, missionId), 1);
  } finally {
    await stack.close();
  }
});

test("a retryable delivery failure does not fail the mission permanently", async () => {
  const stack = await createMission020Stack();
  try {
    const { missions, tasks, missionId, taskId } = await preparedMission(stack, "mission020_life_0013", "retryable");
    await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/start", "start");
    const failed = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "complete", {
      outcome: "failed",
      evidence: "ci.status: no workflow runs matched the requested commit"
    });
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal(failed.body.missionStatus ?? null, null);
    assert.equal(failed.body.missionSkipped, true, "a transient GitHub failure is not a mission failure");

    const record = await missionRow(stack, missionId);
    assert.notEqual(record.status, "failed");
    assert.notEqual(record.status, "completed");
    assert.equal(await completionEvents(stack, missionId), 0);
    const read = await readMission(stack, missions.token, missionId);
    assert.equal(read.body.delivery.verified, false);
  } finally {
    await stack.close();
  }
});

test("the scheduler contract recovers a stranded advancement without another completion request", async () => {
  const stack = await createMission020Stack({ advanceFailure: { remaining: 1, code: "mission_state_persist_failed" } });
  try {
    const { missions, tasks, missionId, taskId } = await preparedMission(stack, "mission020_life_0011", "stranded");
    await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/start", "start");
    const broken = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "completeBroken");
    assert.equal(broken.status, 502, JSON.stringify(broken.body));
    assert.equal((await missionRow(stack, missionId)).status, "planned");

    // No second completion request: the bounded advancement contract finds the durable delivery proof
    // and applies it. This is the path the scheduler or an owner recovery control drives.
    const report = await stack.missionRuntime.advance();
    assert.equal(report.deliveryRecovery.scanned, 1);
    assert.equal(report.deliveryRecovery.advanced, 1);
    assert.equal(report.deliveryRecovery.failed, 0);
    assert.equal((await missionRow(stack, missionId)).status, "completed");
    assert.equal(await completionEvents(stack, missionId), 1);
    assert.equal(await readMission(stack, missions.token, missionId).then((r) => r.body.delivery.verified), true);

    // A second sweep is a no-op because the mission is terminal and drops out of the bounded scan.
    const again = await stack.missionRuntime.advance();
    assert.equal(again.deliveryRecovery.scanned, 0);
    assert.equal(again.deliveryRecovery.advanced, 0);
    assert.equal(await completionEvents(stack, missionId), 1);
  } finally {
    await stack.close();
  }
});

test("recovery refuses a stored proof that does not prove the delivery commit", async () => {
  const stack = await createMission020Stack();
  try {
    const { missions, tasks, missionId, taskId } = await preparedMission(stack, "mission020_life_0012", "badproof");
    await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/start", "start");
    await stack.query(
      "UPDATE habitat_ax_task_deliveries SET state = 'completed', attempts = 1, last_error = ?, updated_at = ? WHERE delivery_id = ?",
      [JSON.stringify({ commitSha: "b".repeat(40), conclusion: "success" }), new Date(NOW).toISOString(), taskId]
    );
    const report = await stack.missionRuntime.advance();
    assert.equal(report.deliveryRecovery.scanned, 1);
    assert.equal(report.deliveryRecovery.advanced, 0);
    assert.equal(report.deliveryRecovery.findings[0].code, "delivery_proof_unverified");
    const after = (await missionRow(stack, missionId)).status;
    assert.notEqual(after, "completed", "an unproven delivery never completes the mission");
    assert.ok(["planned", "running"].includes(after));
    assert.equal(await completionEvents(stack, missionId), 0);
  } finally {
    await stack.close();
  }
});

test("recovery never advances a mission that has no external delivery task", async () => {
  const stack = await createMission020Stack();
  try {
    const missions = await stack.issue(["missions:create", "missions:write", "missions:read"]);
    const created = await post(stack, missions.token, "/ax/v1/missions", "generic", {
      objective: "A generic agent-planned mission",
      acceptanceCriteria: ["first criterion", "second criterion"],
      project: "habitat"
    });
    assert.ok([200, 201, 202].includes(created.status), JSON.stringify(created.body));
    const missionId = created.body.missionId || created.body.mission?.id;
    const record = await missionRow(stack, missionId);
    assert.equal(record.status, "planned");
    assert.equal(record.tasks.length, 2, "the generic plan is unchanged");
    assert.equal(record.tasks.some((task) => task.external === true), false);

    await stack.query(
      "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, mission_id, last_error, created_at, updated_at) VALUES (?, 'github', ?, ?, ?, ?, ?, 'completed', 1, ?, ?, ?, ?)",
      ["tsk_generic_020", "mission-020-generic", "332042599", 149, "directive", "/habitat-task ci.status " + SHA, missionId, JSON.stringify({ commitSha: SHA, conclusion: "success" }), new Date(NOW).toISOString(), new Date(NOW).toISOString()]
    );
    const recovery = await stack.missionRuntime.reconcileDeliveryOutcomes();
    assert.equal(recovery.scanned, 1);
    assert.equal(recovery.advanced, 0);
    const after = (await missionRow(stack, missionId)).status;
    assert.notEqual(after, "completed");
    assert.equal(await completionEvents(stack, missionId), 0);
  } finally {
    await stack.close();
  }
});

test("an unrelated delivery cannot advance the target mission", async () => {
  const stack = await createMission020Stack();
  try {
    const target = await preparedMission(stack, "mission020_life_0008", "target");
    const other = await preparedMission(stack, "mission020_life_0009", "other", "b".repeat(40));
    assert.notEqual(target.missionId, other.missionId);

    await post(stack, other.tasks.token, "/ax/v1/tasks/" + other.taskId + "/start", "startOther");
    const completed = await post(stack, other.tasks.token, "/ax/v1/tasks/" + other.taskId + "/complete", "completeOther");
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.missionId, other.missionId);

    assert.equal((await missionRow(stack, target.missionId)).status, "planned", "the target mission is untouched");
    assert.equal((await missionRow(stack, other.missionId)).status, "completed");
    assert.equal(await completionEvents(stack, target.missionId), 0);

    const read = await readMission(stack, target.missions.token, target.missionId);
    assert.equal(read.body.mission.status, "planned");
    assert.equal(read.body.delivery.verified, false);

    // Even a direct caller that names the target mission cannot close it with another delivery: the
    // durable delivery row, not the argument, decides which mission an outcome may advance.
    const crossed = await stack.missionRuntime.recordDeliveryOutcome({
      missionId: target.missionId,
      taskId: "delivery",
      deliveryId: other.taskId,
      evidence: [{ repository: REPO, commitSha: SHA }]
    });
    assert.equal(crossed.ok, false);
    assert.equal(crossed.code, "delivery_mission_mismatch");
    assert.equal((await missionRow(stack, target.missionId)).status, "planned");
    assert.equal((await missionRow(stack, other.missionId)).status, "completed");
  } finally {
    await stack.close();
  }
});

test("the final authenticated read-back proves the mission, delivery and worker identity", async () => {
  const stack = await createMission020Stack();
  try {
    const { missions, tasks, missionId, taskId } = await preparedMission(stack, "mission020_life_0010", "readback");
    await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/start", "start");
    const completed = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "complete");
    assert.equal(completed.status, 200, JSON.stringify(completed.body));

    const anonymous = await fetch(stack.base + "/ax/v1/missions/" + missionId);
    assert.equal(anonymous.status, 401, "the read-back is authenticated");

    const mission = await readMission(stack, missions.token, missionId);
    assert.equal(mission.body.mission.id, missionId);
    assert.equal(mission.body.mission.status, "completed");
    assert.equal(mission.body.delivery.verified, true);
    assert.equal(mission.body.mission.tasks.length, 1);
    assert.equal(mission.body.mission.tasks[0].id, "delivery");
    assert.equal(mission.body.mission.tasks[0].status, "completed");

    const taskResponse = await fetch(stack.base + "/ax/v1/tasks/" + taskId, {
      headers: { authorization: "Bearer " + tasks.token }
    });
    assert.equal(taskResponse.status, 200);
    const task = (await taskResponse.json()).task;
    assert.equal(task.state, "completed");
    assert.equal(task.mission_id, missionId);
    assert.equal(task.lease_owner, tasks.clientId, "the worker identity is preserved");
    assert.equal(task.evidence.commitSha, SHA);
    assert.equal(task.evidence.conclusion, "success");
    assert.equal(await completionEvents(stack, missionId), 1);
  } finally {
    await stack.close();
  }
});

test("a restart after a durable permanent failure records the mission failure once", async () => {
  const stack = await createMission020Stack();
  try {
    const { missions, missionId, taskId } = await preparedMission(stack, "mission020_life_0014", "durablefail");
    // The delivery write committed and the process died before the mission failure was recorded.
    await stack.query(
      "UPDATE habitat_ax_task_deliveries SET state = 'failed', attempts = 1, last_error = ?, updated_at = ? WHERE delivery_id = ?",
      ["ci.status rejected: commit SHA must be 7-40 hexadecimal characters", ISO, taskId]
    );
    assert.equal((await missionRow(stack, missionId)).status, "planned", "the mission is still behind");

    const report = await stack.missionRuntime.advance();
    assert.equal(report.deliveryRecovery.state, "recovered");
    assert.equal(report.deliveryRecovery.scanned, 1);
    assert.equal(report.deliveryRecovery.failedMissions, 1, "recovery records the durable permanent failure");
    assert.equal(report.deliveryRecovery.deferred, 0);
    assert.equal(report.deliveryRecovery.failed, 0);

    const record = await missionRow(stack, missionId);
    assert.equal(record.status, "failed");
    assert.equal(record.tasks[0].status, "failed");
    assert.equal(record.tasks[0].error, "delivery_failed");
    assert.equal(await completionEvents(stack, missionId), 0, "a failure never emits a completion");
    assert.equal(await readMission(stack, missions.token, missionId).then((r) => r.body.delivery.verified), false);

    // The observation is durable in the runtime status, not just in this response.
    const status = await stack.missionRuntime.status();
    assert.equal(status.deliveryRecovery.state, "recovered");
    assert.equal(status.deliveryRecovery.failedMissions, 1);
    assert.equal(status.deliveryRecovery.at, ISO);

    // A second sweep scans nothing: the mission is terminal and leaves the bounded query.
    const again = await stack.missionRuntime.advance();
    assert.equal(again.deliveryRecovery.scanned, 0);
    assert.equal(again.deliveryRecovery.failedMissions, 0);
    assert.equal((await missionRow(stack, missionId)).status, "failed");
    assert.equal(await completionEvents(stack, missionId), 0);

    // Recovery can never rewrite the durable failure as a success.
    const upgrade = await stack.missionRuntime.recordDeliveryOutcome({
      missionId,
      taskId: "delivery",
      deliveryId: taskId,
      evidence: [{ commitSha: SHA, conclusion: "success" }]
    });
    assert.equal(upgrade.ok, false);
    assert.equal(upgrade.code, "external_outcome_failed_terminal");
    assert.equal((await missionRow(stack, missionId)).status, "failed");
  } finally {
    await stack.close();
  }
});

test("a retryable durable failure is deferred on every sweep and never fails the mission", async () => {
  const stack = await createMission020Stack();
  try {
    const { missionId, taskId } = await preparedMission(stack, "mission020_life_0015", "retryabledurable");
    await stack.query(
      "UPDATE habitat_ax_task_deliveries SET state = 'failed', attempts = 1, last_error = ?, updated_at = ? WHERE delivery_id = ?",
      ["ci.status: no workflow runs matched the requested commit", ISO, taskId]
    );

    // Repeated advances must not turn a transient GitHub failure into a terminal mission failure.
    for (let sweep = 0; sweep < 3; sweep += 1) {
      const report = await stack.missionRuntime.advance();
      assert.equal(report.deliveryRecovery.state, "deferred");
      assert.equal(report.deliveryRecovery.deferred, 1);
      assert.equal(report.deliveryRecovery.failedMissions, 0);
      assert.equal(report.deliveryRecovery.failed, 0);
      // The mission is not executed, but the advancement pass derives it as running; either way it
      // must stay nonterminal.
      const status = (await missionRow(stack, missionId)).status;
      assert.ok(["planned", "running"].includes(status), status);
    }
    assert.equal(await completionEvents(stack, missionId), 0);
    const status = await stack.missionRuntime.status();
    assert.equal(status.deliveryRecovery.state, "deferred");
    assert.equal(status.deliveryRecovery.failedMissions, 0);
  } finally {
    await stack.close();
  }
});

test("replaying a retryable failure cannot turn it into a permanent mission failure", async () => {
  const stack = await createMission020Stack();
  try {
    const { tasks, missionId, taskId } = await preparedMission(stack, "mission020_life_0028", "retryreplay");
    await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/start", "start");
    const reason = "ci.status: no workflow runs matched the requested commit";
    const first = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "complete", { outcome: "failed", evidence: reason });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.missionSkipped, true);

    // The same owner repeats the same terminal failure. The stored class must still read retryable.
    const replay = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "completeReplay", { outcome: "failed", evidence: reason });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.replay, true);
    assert.equal(replay.body.missionSkipped, true);
    const status = (await missionRow(stack, missionId)).status;
    assert.ok(["planned", "running"].includes(status), status);
    assert.equal(await completionEvents(stack, missionId), 0);
  } finally {
    await stack.close();
  }
});

test("a permanent failure behind deferred failures is reached within a bounded number of sweeps", async () => {
  const stack = await createMission020Stack();
  try {
    const deferredRows = [];
    for (let index = 0; index < 4; index += 1) {
      const prepared = await preparedMission(stack, "mission020_life_0029_" + index, "backlog" + index, "b".repeat(39) + index);
      await stack.query(
        "UPDATE habitat_ax_task_deliveries SET state = 'failed', attempts = 1, last_error = ?, updated_at = ? WHERE delivery_id = ?",
        ["ci.status: no workflow runs matched the requested commit", "2026-12-11T11:0" + index + ":00.000Z", prepared.taskId]
      );
      deferredRows.push(prepared);
    }
    const permanent = await preparedMission(stack, "mission020_life_0030", "backlogpermanent", "c".repeat(40));
    await stack.query(
      "UPDATE habitat_ax_task_deliveries SET state = 'failed', attempts = 1, last_error = ?, updated_at = ? WHERE delivery_id = ?",
      ["ci.status rejected: workflow is not allowed", "2026-12-11T11:04:00.000Z", permanent.taskId]
    );

    let sweeps = 0;
    for (; sweeps < 6; sweeps += 1) {
      const report = await stack.missionRuntime.advance();
      assert.equal(report.deliveryRecovery.deferred <= 2, true, "each sweep is bounded");
      if ((await missionRow(stack, permanent.missionId)).status === "failed") break;
    }
    assert.ok(sweeps < 6, "the permanent failure is not hidden by the deferred backlog");
    assert.equal((await missionRow(stack, permanent.missionId)).status, "failed");
    for (const prepared of deferredRows) {
      const status = (await missionRow(stack, prepared.missionId)).status;
      assert.ok(["planned", "running"].includes(status), "a retryable row never fails its mission: " + status);
    }
  } finally {
    await stack.close();
  }
});

test("the mission records the same failure code as the durable document", async () => {
  const stack = await createMission020Stack();
  try {
    const { tasks, missionId, taskId } = await preparedMission(stack, "mission020_life_0031", "failurecode");
    await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/start", "start");
    const failed = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "complete", {
      outcome: "failed",
      evidence: { error: "ci_not_successful" }
    });
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal(failed.body.missionStatus, "failed");

    const record = await missionRow(stack, missionId);
    assert.equal(record.tasks[0].error, "ci_not_successful", "the immediate path keeps the structured code");
    const stored = JSON.parse((await deliveryRow(stack, taskId)).last_error);
    assert.equal(stored.error, "ci_not_successful");
    assert.equal(stored.class, "permanent");
  } finally {
    await stack.close();
  }
});

test("a maximum-size proof is stored whole and survives a restart", async () => {
  const fullProof = proofAt(500);
  assert.equal(JSON.stringify(fullProof).length, 500);
  const stack = await createMission020Stack({ ciVerifier: async ({ commit }) => ({ ok: true, evidence: { ...fullProof, commitSha: commit } }) });
  try {
    const first = await preparedMission(stack, "mission020_life_0016", "maxproof");
    await post(stack, first.tasks.token, "/ax/v1/tasks/" + first.taskId + "/start", "start");
    const completed = await post(stack, first.tasks.token, "/ax/v1/tasks/" + first.taskId + "/complete", "complete");
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.missionStatus, "completed");

    const stored = await deliveryRow(stack, first.taskId);
    assert.equal(stored.state, "completed");
    assert.equal(stored.last_error.length, 500, "the proof is stored at its full length, not cut");
    assert.equal(JSON.parse(stored.last_error).note.length, 500 - JSON.stringify({ ...fullProof, note: "" }).length);

    // The same full proof must survive the crash window: delivery durable, mission still behind.
    const second = await preparedMission(stack, "mission020_life_0017", "maxproofrestart", "b".repeat(40));
    const secondProof = { ...fullProof, commitSha: "b".repeat(40) };
    assert.equal(JSON.stringify(secondProof).length, 500);
    await stack.query(
      "UPDATE habitat_ax_task_deliveries SET state = 'completed', attempts = 1, last_error = ?, updated_at = ? WHERE delivery_id = ?",
      [JSON.stringify(secondProof), ISO, second.taskId]
    );
    const report = await stack.missionRuntime.advance();
    assert.equal(report.deliveryRecovery.advanced, 1);
    const record = await missionRow(stack, second.missionId);
    assert.equal(record.status, "completed");
    assert.equal(record.tasks[0].evidence[0].length, 500, "recovery stores the whole proof");
  } finally {
    await stack.close();
  }
});

test("an oversized proof is refused with no truncated write", async () => {
  const stack = await createMission020Stack({ ciVerifier: async () => ({ ok: true, evidence: proofAt(600) }) });
  try {
    const { tasks, missionId, taskId } = await preparedMission(stack, "mission020_life_0018", "oversized");
    await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/start", "start");
    const refused = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "complete");
    assert.equal(refused.status, 413, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "delivery_evidence_too_large");
    assert.equal(refused.body.retryable, false);
    assert.equal(refused.body.max, 500);
    assert.equal(refused.body.length, 600);

    const stored = await deliveryRow(stack, taskId);
    assert.equal(stored.state, "running", "the task is not completed on a refused proof");
    assert.equal(stored.last_error, null, "nothing truncated was written");
    assert.equal((await missionRow(stack, missionId)).status, "planned");
    assert.equal(await completionEvents(stack, missionId), 0);
  } finally {
    await stack.close();
  }
});

test("a malformed stored proof is stranded, not completed", async () => {
  const stack = await createMission020Stack();
  try {
    const { missions, missionId, taskId } = await preparedMission(stack, "mission020_life_0019", "malformed");
    await stack.query(
      "UPDATE habitat_ax_task_deliveries SET state = 'completed', attempts = 1, last_error = ?, updated_at = ? WHERE delivery_id = ?",
      ['{"repository":"kushxwookiex420/Habitat","commitSha":"', ISO, taskId]
    );
    const report = await stack.missionRuntime.advance();
    assert.equal(report.deliveryRecovery.state, "stranded");
    assert.equal(report.deliveryRecovery.advanced, 0);
    assert.equal(report.deliveryRecovery.findings[0].code, "delivery_proof_unverified");
    const after = (await missionRow(stack, missionId)).status;
    assert.ok(["planned", "running"].includes(after), after);
    assert.equal(await completionEvents(stack, missionId), 0);
    assert.equal(await readMission(stack, missions.token, missionId).then((r) => r.body.delivery.verified), false);

    const status = await stack.missionRuntime.status();
    assert.equal(status.deliveryRecovery.state, "stranded", "the stranded condition stays observable");
    assert.equal(status.deliveryRecovery.findings[0].code, "delivery_proof_unverified");
  } finally {
    await stack.close();
  }
});

test("concurrent reconciliation applies each durable outcome exactly once", async () => {
  const stack = await createMission020Stack();
  try {
    const done = await preparedMission(stack, "mission020_life_0020", "concurrentdone");
    const bad = await preparedMission(stack, "mission020_life_0021", "concurrentbad", "b".repeat(40));
    await stack.query(
      "UPDATE habitat_ax_task_deliveries SET state = 'completed', attempts = 1, last_error = ?, updated_at = ? WHERE delivery_id = ?",
      [JSON.stringify({ repository: REPO, commitSha: SHA, conclusion: "success" }), ISO, done.taskId]
    );
    await stack.query(
      "UPDATE habitat_ax_task_deliveries SET state = 'failed', attempts = 1, last_error = ?, updated_at = ? WHERE delivery_id = ?",
      ["ci.status rejected: workflow is not allowed", ISO, bad.taskId]
    );

    const [left, right] = await Promise.all([stack.missionRuntime.advance(), stack.missionRuntime.advance()]);
    assert.equal(left.deliveryRecovery.ok, true, JSON.stringify(left.deliveryRecovery));
    assert.equal(right.deliveryRecovery.ok, true, JSON.stringify(right.deliveryRecovery));
    assert.equal((await missionRow(stack, done.missionId)).status, "completed");
    assert.equal((await missionRow(stack, bad.missionId)).status, "failed");
    assert.equal((await missionRow(stack, done.missionId)).tasks[0].evidence.length, 1, "the proof is appended once");
    assert.equal(await completionEvents(stack, done.missionId), 1, "one durable completion event");
    assert.equal(await completionEvents(stack, bad.missionId), 0);

    const settled = await stack.missionRuntime.advance();
    assert.equal(settled.deliveryRecovery.scanned, 0, "both missions left the bounded scan");
  } finally {
    await stack.close();
  }
});

test("the owner recovery endpoint returns and applies delivery reconciliation", async () => {
  const stack = await createMission020Stack();
  try {
    const { missions, missionId, taskId } = await preparedMission(stack, "mission020_life_0022", "ownerrecover");
    await stack.query(
      "UPDATE habitat_ax_task_deliveries SET state = 'completed', attempts = 1, last_error = ?, updated_at = ? WHERE delivery_id = ?",
      [JSON.stringify({ repository: REPO, commitSha: SHA, conclusion: "success" }), ISO, taskId]
    );
    const recovered = await post(stack, missions.token, "/ax/v1/recover", "recover");
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(recovered.body.deliveryRecovery.state, "recovered");
    assert.equal(recovered.body.deliveryRecovery.advanced, 1);
    assert.equal((await missionRow(stack, missionId)).status, "completed");
    assert.equal(await completionEvents(stack, missionId), 1);
  } finally {
    await stack.close();
  }
});

test("a completed delivery is not starved by older deferred failures", async () => {
  const stack = await createMission020Stack();
  try {
    const done = await preparedMission(stack, "mission020_life_0023", "prioritydone");
    const older = await preparedMission(stack, "mission020_life_0024", "priorityfail1", "b".repeat(40));
    const older2 = await preparedMission(stack, "mission020_life_0025", "priorityfail2", "c".repeat(40));
    await stack.query(
      "UPDATE habitat_ax_task_deliveries SET state = 'failed', attempts = 1, last_error = ?, updated_at = ? WHERE delivery_id = ?",
      ["ci.status: no workflow runs matched the requested commit", "2026-12-11T11:00:00.000Z", older.taskId]
    );
    await stack.query(
      "UPDATE habitat_ax_task_deliveries SET state = 'failed', attempts = 1, last_error = ?, updated_at = ? WHERE delivery_id = ?",
      ["ci.status: no workflow runs matched the requested commit", "2026-12-11T11:01:00.000Z", older2.taskId]
    );
    await stack.query(
      "UPDATE habitat_ax_task_deliveries SET state = 'completed', attempts = 1, last_error = ?, updated_at = ? WHERE delivery_id = ?",
      [JSON.stringify({ repository: REPO, commitSha: SHA, conclusion: "success" }), ISO, done.taskId]
    );

    // The default bound is 2. The completion must take the first slot, not wait behind two parked rows.
    const report = await stack.missionRuntime.advance();
    assert.equal(report.deliveryRecovery.scanned, 2);
    assert.equal(report.deliveryRecovery.advanced, 1, "the durable success is applied first");
    assert.equal(report.deliveryRecovery.deferred, 1);
    assert.equal((await missionRow(stack, done.missionId)).status, "completed");
    assert.equal(await completionEvents(stack, done.missionId), 1);
  } finally {
    await stack.close();
  }
});

test("a long permanent failure is recorded with an explicit truncation marker", async () => {
  const stack = await createMission020Stack();
  try {
    const { tasks, missionId, taskId } = await preparedMission(stack, "mission020_life_0026", "longfail");
    await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/start", "start");
    const reason = "ci.status rejected: " + "x".repeat(700);
    const failed = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "complete", { outcome: "failed", evidence: reason });
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal(failed.body.missionStatus, "failed", "a long permanent reason still fails the mission");

    const stored = await deliveryRow(stack, taskId);
    assert.ok(stored.last_error.length <= 500, "the diagnostic fits the column");
    const document = JSON.parse(stored.last_error);
    assert.equal(document.class, "permanent");
    assert.equal(document.truncated, true);
    assert.equal(document.originalLength, reason.length);
    assert.equal(document.error, "delivery_failed");
    assert.equal((await missionRow(stack, missionId)).status, "failed");
    assert.equal(await completionEvents(stack, missionId), 0);
  } finally {
    await stack.close();
  }
});

/**
 * A standalone delivery: a signed GitHub intake task that names no mission. Mission 020's own submission
 * always links one, so this is the older supported path that must keep completing.
 */
async function standaloneTask(stack, { missionId = null } = {}) {
  const tasks = await stack.issue(["tasks:write"]);
  const taskId = "tsk_standalone_" + (++nonceSeq);
  const at = new Date(NOW).toISOString();
  await stack.query(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, mission_id, created_at, updated_at) " +
    "VALUES (?, 'github', ?, '332042599', 149, 'ci.status', ?, 'queued', 0, ?, ?, ?)",
    [taskId, "gh-" + taskId, "/habitat-task ci.status " + SHA, missionId, at, at]
  );
  return { taskId, token: tasks.token };
}

/** Count the mission reads the gateway makes, so "skipped" can be proven, not assumed. */
function countingRuntime(counter) {
  return (runtime) => ({
    ...runtime,
    async mission(id) {
      counter.reads += 1;
      return runtime.mission(id);
    }
  });
}

test("a standalone ci.status delivery completes without a mission", async () => {
  const counter = { reads: 0 };
  const stack = await createMission020Stack({ wrapRuntime: countingRuntime(counter) });
  try {
    const { taskId, token } = await standaloneTask(stack);
    assert.equal((await claimExpected(stack, token, taskId)).status, 200, "the exact task is claimable");
    assert.equal((await post(stack, token, "/ax/v1/tasks/" + taskId + "/start", "start")).status, 200);

    const completed = await post(stack, token, "/ax/v1/tasks/" + taskId + "/complete", "complete");
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.state, "completed");
    assert.equal(completed.body.missionSkipped, true, "there is no mission to advance");
    assert.equal(completed.body.missionId, null);
    assert.equal(counter.reads, 0, "a standalone delivery never reads a mission");

    const row = await deliveryRow(stack, taskId);
    assert.equal(row.state, "completed");
    assert.equal(row.mission_id, null);
    assert.ok(row.last_error && JSON.parse(row.last_error).conclusion === "success", "the verifier proof is durable");
    const missions = await stack.query("SELECT COUNT(*) AS n FROM habitat_ax_missions");
    assert.equal(Number(missions[0].n), 0, "no mission row is invented");
  } finally {
    await stack.close();
  }
});

test("a standalone delivery replay returns its durable state without another mission lookup", async () => {
  const counter = { reads: 0 };
  const stack = await createMission020Stack({ wrapRuntime: countingRuntime(counter) });
  try {
    const { taskId, token } = await standaloneTask(stack);
    await claimExpected(stack, token, taskId);
    await post(stack, token, "/ax/v1/tasks/" + taskId + "/start", "start");
    const first = await post(stack, token, "/ax/v1/tasks/" + taskId + "/complete", "complete");
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const storedBefore = await deliveryRow(stack, taskId);

    const replay = await post(stack, token, "/ax/v1/tasks/" + taskId + "/complete", "completeReplay");
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.replay, true);
    assert.equal(replay.body.state, "completed");
    assert.equal(replay.body.missionSkipped, true);
    assert.equal(counter.reads, 0, "the replay does not look up a mission either");
    assert.deepEqual(await deliveryRow(stack, taskId), storedBefore, "the replay rewrites no durable state");
  } finally {
    await stack.close();
  }
});

test("a standalone failed delivery completes without attempting mission advancement", async () => {
  const counter = { reads: 0 };
  const stack = await createMission020Stack({ wrapRuntime: countingRuntime(counter) });
  try {
    const { taskId, token } = await standaloneTask(stack);
    await claimExpected(stack, token, taskId);
    await post(stack, token, "/ax/v1/tasks/" + taskId + "/start", "start");
    const failed = await post(stack, token, "/ax/v1/tasks/" + taskId + "/complete", "complete", {
      outcome: "failed",
      evidence: "ci.status GitHub API returned HTTP 503"
    });
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal(failed.body.state, "failed");
    assert.equal(failed.body.missionSkipped, true, "a standalone failure fails only its own task");
    assert.equal(counter.reads, 0, "a failed standalone delivery reads no mission");
    assert.equal((await deliveryRow(stack, taskId)).state, "failed");
  } finally {
    await stack.close();
  }
});

test("a delivery that names an unknown mission fails closed before completion and is not retryable", async () => {
  const counter = { reads: 0 };
  const stack = await createMission020Stack({ wrapRuntime: countingRuntime(counter) });
  try {
    const { taskId, token } = await standaloneTask(stack, { missionId: "msn_missing_020" });
    await claimExpected(stack, token, taskId);
    await post(stack, token, "/ax/v1/tasks/" + taskId + "/start", "start");
    const refused = await post(stack, token, "/ax/v1/tasks/" + taskId + "/complete", "complete");
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "mission_not_found");
    assert.equal(refused.body.retryable, false, "a missing mission can never succeed on retry");
    // Mission 181: completion is rejected atomically before any state mutation; the running task
    // remains visible and is never marked completed for a mission that does not exist.
    assert.equal(counter.reads, 0, "no runtime advancement is attempted after the atomic refusal");
    assert.equal((await deliveryRow(stack, taskId)).state, "queued", "claim, start and completion all fail closed without a partial state transition");
    const missions = await stack.query("SELECT COUNT(*) AS n FROM habitat_ax_missions");
    assert.equal(Number(missions[0].n), 0);
  } finally {
    await stack.close();
  }
});

test("advancement errors are retryable only when a retry can succeed", () => {
  for (const code of ["mission_not_found", "mission_terminal", "delivery_mission_mismatch", "delivery_not_linked", "external_outcome_failed_terminal", "status_invalid", "unknown_future_code"]) {
    const failure = advanceFailureResponse(code);
    assert.equal(failure.retryable, false, code + " is permanent");
    assert.equal(failure.status, 409, code + " is refused, not retried");
    assert.equal(failure.code, code);
  }
  for (const code of ["mission_state_persist_failed", "mission_read_failed", "mission_advance_failed", "mission_not_completed", "mission_failure_not_recorded", "delivery_read_failed"]) {
    const failure = advanceFailureResponse(code);
    assert.equal(failure.retryable, true, code + " is transient");
    assert.equal(failure.status, 502, code + " asks the worker to retry");
  }
  // A persist conflict carries its own code: it is the concurrency case, so it stays retryable.
  const conflict = advanceFailureResponse("mission_state_persist_failed", "mission_version_conflict");
  assert.equal(conflict.retryable, true);
  // A switched-off capability is a service condition: 503 and retryable, not a permanent refusal.
  const unavailable = advanceFailureResponse("mission_lifecycle_unavailable");
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.retryable, true);
  assert.equal(advanceFailureResponse("missions_disabled").retryable, true);
});

test("a long retryable failure stays retryable across a restart", async () => {
  const stack = await createMission020Stack();
  try {
    const { missions, tasks, missionId, taskId } = await preparedMission(stack, "mission020_life_0027", "longretry");
    await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/start", "start");
    // The retryable keyword is beyond the stored prefix; only the durable class keeps the meaning.
    const reason = "x".repeat(690) + " request timeout";
    const failed = await post(stack, tasks.token, "/ax/v1/tasks/" + taskId + "/complete", "complete", { outcome: "failed", evidence: reason });
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal(failed.body.missionSkipped, true, "the immediate path classifies the full reason as retryable");

    const stored = await deliveryRow(stack, taskId);
    const document = JSON.parse(stored.last_error);
    assert.equal(document.class, "retryable");
    assert.equal(document.truncated, true);
    assert.equal(document.originalLength, reason.length);

    const report = await stack.missionRuntime.advance();
    assert.equal(report.deliveryRecovery.state, "deferred");
    assert.equal(report.deliveryRecovery.failedMissions, 0);
    const status = (await missionRow(stack, missionId)).status;
    assert.ok(["planned", "running"].includes(status), status);
    assert.equal(await readMission(stack, missions.token, missionId).then((r) => r.body.delivery.verified), false);
  } finally {
    await stack.close();
  }
});
