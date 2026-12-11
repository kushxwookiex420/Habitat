import test from "node:test";
import assert from "node:assert/strict";

import { acceptancePayload } from "../scripts/mission-020-one-task-acceptance.mjs";
import { createMission020Stack } from "./helpers/mission-020-stack.mjs";

const SHA = "a".repeat(40);
const REPO = "kushxwookiex420/Habitat";
const NOW = Date.parse("2026-12-11T12:00:00.000Z");

let nonceSeq = 0;
const nonce = (label) => "mission020_lifecycle_" + label + "_" + (++nonceSeq);

function payload(key, objectiveSuffix = "") {
  const base = acceptancePayload({ commit: SHA, idempotencyKey: key });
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

async function completionEvents(stack, missionId) {
  const rows = await stack.query(
    "SELECT COUNT(*) AS n FROM habitat_ax_mission_events WHERE mission_id = ? AND type = 'mission.completed'",
    [missionId]
  );
  return Number(rows[0].n);
}

async function preparedMission(stack, key, suffix = "") {
  const missions = await stack.issue(["missions:write", "missions:read"]);
  const tasks = await stack.issue(["tasks:write"]);
  const accepted = await submit(stack, missions.token, payload(key, suffix));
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
    const missions = await stack.issue(["missions:write", "missions:read"]);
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
    const other = await preparedMission(stack, "mission020_life_0009", "other");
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
