import test from "node:test";
import assert from "node:assert/strict";

import { acceptancePayload } from "../scripts/mission-020-one-task-acceptance.mjs";
import { createMission020Stack } from "./helpers/mission-020-stack.mjs";

const SHA = "a".repeat(40);
const NOW = Date.parse("2026-12-11T12:00:00.000Z");

function payload(key = "mission020_auth_0001") {
  return acceptancePayload({ commit: SHA, idempotencyKey: key });
}

function post(base, token, body) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = "Bearer " + token;
  return fetch(base + "/ax/v1/chatgpt/missions", { method: "POST", headers, body: JSON.stringify(body) });
}

test("the gateway accepts only a missions:write axg token for submission and missions:read for read-back", async () => {
  const stack = await createMission020Stack();
  try {
    const missionsWrite = await stack.issue(["missions:write"]);
    const missionsRead = await stack.issue(["missions:read"]);
    const tasksOnly = await stack.issue(["tasks:write"]);

    const missing = await post(stack.base, null, payload());
    assert.equal(missing.status, 401);
    assert.equal((await missing.json()).code, "gateway_token_required");

    const invalid = await post(stack.base, "not-a-gateway-token", payload());
    assert.equal(invalid.status, 401);
    assert.equal((await invalid.json()).code, "gateway_token_invalid");

    const unknown = await post(stack.base, "axg_unknown_" + "x".repeat(32), payload());
    assert.equal(unknown.status, 401);
    assert.equal((await unknown.json()).code, "gateway_client_unknown");

    const insufficient = await post(stack.base, tasksOnly.token, payload());
    assert.equal(insufficient.status, 403);
    const insufficientBody = await insufficient.json();
    assert.equal(insufficientBody.code, "gateway_scope_required");
    assert.equal(insufficientBody.required, "missions:write");
    assert.equal(JSON.stringify(insufficientBody).includes(tasksOnly.token), false, "an error must not echo the credential");

    const accepted = await post(stack.base, missionsWrite.token, payload());
    assert.equal(accepted.status, 202);
    const submission = await accepted.json();
    assert.equal(submission.ok, true);
    assert.match(submission.missionId, /^(mis|msn)_/);
    assert.match(submission.taskId, /^tsk_/);
    assert.equal(submission.delivery.state, "queued");
    assert.equal(submission.delivery.executed, false);
    assert.equal(JSON.stringify(submission).includes(missionsWrite.token), false, "a response must not echo the credential");

    const read = await fetch(stack.base + "/ax/v1/missions/" + submission.missionId, {
      headers: { authorization: "Bearer " + missionsRead.token }
    });
    assert.equal(read.status, 200);
    const readBody = await read.json();
    assert.equal(readBody.ok, true);
    assert.equal(readBody.mission.missionId || readBody.mission.id, submission.missionId);
    assert.equal(readBody.delivery.received, true);
    assert.equal(readBody.delivery.executed, false);
    assert.equal(JSON.stringify(readBody).includes(missionsRead.token), false, "a response must not echo the credential");

    const wrongScope = await fetch(stack.base + "/ax/v1/missions/" + submission.missionId, {
      headers: { authorization: "Bearer " + tasksOnly.token }
    });
    assert.equal(wrongScope.status, 403);
    assert.equal((await wrongScope.json()).required, "missions:read");

    const anonymous = await fetch(stack.base + "/ax/v1/missions/" + submission.missionId);
    assert.equal(anonymous.status, 401);

    const missions = await stack.query("SELECT COUNT(*) AS n FROM habitat_ax_missions");
    assert.equal(Number(missions[0].n), 1, "only the authorized submission created a mission");
    const tasks = await stack.query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries");
    assert.equal(Number(tasks[0].n), 1, "only the authorized submission created a task");
  } finally {
    await stack.close();
  }
});
