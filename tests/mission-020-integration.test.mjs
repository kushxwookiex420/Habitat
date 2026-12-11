import test from "node:test";
import assert from "node:assert/strict";

import { STAGING_BASE } from "../scripts/mission-020-one-task-acceptance.mjs";
import { runRemoteWorker, workerExitCode } from "../scripts/habitat-worker.mjs";
import { createMission020Stack } from "./helpers/mission-020-stack.mjs";

const SHA = "a".repeat(40);
const REPO = "kushxwookiex420/Habitat";
const NOW = Date.parse("2026-12-11T12:00:00.000Z");

function submission(key = "mission020_integration_0001") {
  return {
    idempotencyKey: key,
    spec: {
      objective: "Verify one exact staging revision through the deterministic worker",
      acceptanceCriteria: ["The exact commit has a completed successful workflow run"],
      project: "staging-acceptance",
      constraints: ["read-only", "no external action", "no spend"]
    },
    delivery: { kind: "ci.status", commit: SHA }
  };
}

function mappedFetch(base, calls) {
  return async (url, init = {}) => {
    const text = String(url);
    if (text.startsWith("https://api.github.com/")) {
      calls.push({ target: "github", url: text });
      return {
        ok: true,
        status: 200,
        async json() {
          return { workflow_runs: [{ name: "Build", head_sha: SHA, status: "completed", conclusion: "success" }] };
        }
      };
    }
    if (!text.startsWith(STAGING_BASE)) throw new Error("request left the pinned origin: " + text);
    calls.push({ target: "gateway", url: text, init });
    return fetch(base + text.slice(STAGING_BASE.length), init);
  };
}

test("the real worker and real gateway complete one exact task, keep the other queued, and reject a second claim", async () => {
  const stack = await createMission020Stack();
  try {
    const command = await stack.issue(["missions:write"]);
    const tasks = await stack.issue(["tasks:write"]);
    const calls = [];
    const fetchImpl = mappedFetch(stack.base, calls);

    const first = await fetch(stack.base + "/ax/v1/chatgpt/missions", {
      method: "POST",
      headers: { authorization: "Bearer " + command.token, "content-type": "application/json" },
      body: JSON.stringify(submission())
    });
    assert.equal(first.status, 202);
    const accepted = await first.json();
    assert.equal(accepted.duplicate, false);
    assert.equal(accepted.delivery.state, "queued");
    assert.match(accepted.missionId, /^(mis|msn)_/);
    assert.match(accepted.taskId, /^tsk_/);

    const missionCount = await stack.query("SELECT COUNT(*) AS n FROM habitat_ax_missions");
    assert.equal(Number(missionCount[0].n), 1, "exactly one mission exists");
    const linked = await stack.query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries WHERE mission_id = ?", [accepted.missionId]);
    assert.equal(Number(linked[0].n), 1, "exactly one task belongs to the mission");

    await stack.query(
      "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, created_at, updated_at) VALUES (?, 'github', ?, ?, ?, ?, ?, 'queued', ?, ?)",
      ["tsk_unrelated_020", "mission-020-unrelated", "332042516", 149, "directive", "unrelated queued work", new Date(NOW).toISOString(), new Date(NOW).toISOString()]
    );

    const worker = await runRemoteWorker({
      baseUrl: STAGING_BASE,
      token: tasks.token,
      workerId: "worker-int-020",
      repo: REPO,
      expectedTaskId: accepted.taskId,
      fetchImpl,
      now: () => new Date(NOW).toISOString(),
      nonce: () => "mission020_nonce_" + Math.random().toString(36).slice(2)
    });
    assert.equal(worker.ok, true);
    assert.equal(worker.status, "completed");
    assert.equal(worker.taskId, accepted.taskId);
    assert.equal(worker.readBack, true);
    assert.equal(workerExitCode(worker), 0);
    const steps = worker.lifecycle.map((item) => item.step);
    for (const step of ["acknowledged", "started", "progress", "completion", "readback"]) {
      assert.ok(steps.includes(step), step);
    }
    assert.ok(steps.indexOf("acknowledged") < steps.indexOf("started"));
    assert.ok(steps.indexOf("started") < steps.indexOf("progress"));
    assert.ok(steps.indexOf("progress") < steps.indexOf("completion"));
    assert.ok(steps.indexOf("completion") < steps.lastIndexOf("readback"));

    const readBack = await fetch(stack.base + "/ax/v1/tasks/" + accepted.taskId, {
      headers: { authorization: "Bearer " + tasks.token }
    });
    assert.equal(readBack.status, 200);
    const durable = (await readBack.json()).task;
    assert.equal(durable.state, "completed");
    assert.equal(durable.attempts, 1);
    assert.equal(durable.lease_owner, tasks.clientId);
    assert.equal(durable.mission_id, accepted.missionId);
    assert.equal(durable.evidence.repository, REPO);
    assert.equal(durable.evidence.commitSha, SHA);
    assert.equal(durable.evidence.conclusion, "success");

    const unrelated = await stack.query("SELECT state, lease_owner FROM habitat_ax_task_deliveries WHERE delivery_id = 'tsk_unrelated_020'");
    assert.equal(unrelated[0].state, "queued");
    assert.equal(unrelated[0].lease_owner, null);

    const replay = await fetch(stack.base + "/ax/v1/chatgpt/missions", {
      method: "POST",
      headers: { authorization: "Bearer " + command.token, "content-type": "application/json" },
      body: JSON.stringify(submission())
    });
    assert.equal(replay.status, 202);
    const repeated = await replay.json();
    assert.equal(repeated.duplicate, true);
    assert.equal(repeated.missionId, accepted.missionId);
    assert.equal(repeated.taskId, accepted.taskId);
    const afterReplay = await stack.query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries WHERE mission_id = ?", [accepted.missionId]);
    assert.equal(Number(afterReplay[0].n), 1);

    const secondWorker = await runRemoteWorker({
      baseUrl: STAGING_BASE,
      token: tasks.token,
      workerId: "worker-int-020-second",
      repo: REPO,
      expectedTaskId: accepted.taskId,
      fetchImpl,
      now: () => new Date(NOW).toISOString(),
      nonce: () => "mission020_nonce_second_" + Math.random().toString(36).slice(2)
    });
    assert.equal(secondWorker.ok, false);
    assert.equal(secondWorker.status, "conflict");
    assert.equal(secondWorker.code, "task_not_claimable");
    assert.equal(workerExitCode(secondWorker), 1, "a refused expected claim must not be green idle");
    assert.equal(calls.some((call) => call.target === "github" && call.url.includes("worker-int-020-second")), false);

    const final = await stack.query("SELECT state, attempts, lease_owner FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [accepted.taskId]);
    assert.equal(final[0].state, "completed");
    assert.equal(final[0].attempts, 1);
    assert.equal(final[0].lease_owner, tasks.clientId);
  } finally {
    await stack.close();
  }
});
