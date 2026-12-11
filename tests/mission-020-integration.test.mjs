import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { STAGING_BASE, acceptanceKeyFor, acceptancePayload, reconcile, verify } from "../scripts/mission-020-one-task-acceptance.mjs";
import { runRemoteWorker, workerExitCode } from "../scripts/habitat-worker.mjs";
import { createMission020Stack } from "./helpers/mission-020-stack.mjs";

const SHA = "a".repeat(40);
const REPO = "kushxwookiex420/Habitat";
const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const REPORT_DIR = ".scratch/mission-020-integration";

function submission(key = acceptanceKeyFor(SHA)) {
  return acceptancePayload({ commit: SHA, idempotencyKey: key });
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

function acceptanceEnv(tasks, mission) {
  return {
    STAGING_BASE_URL: STAGING_BASE,
    HABITAT_STAGING_MISSIONS_TOKEN: mission.token,
    HABITAT_STAGING_TASKS_TOKEN: tasks.token,
    HABITAT_EXPECTED_STAGING_COMMIT: SHA,
    HABITAT_STAGING_D1_DATABASE_ID: "staging-db-int",
    HABITAT_D1_DATABASE_ID: "production-db-int",
    HABITAT_ACCEPTANCE_IDEMPOTENCY_KEY: acceptanceKeyFor(SHA),
    WORKER_ID: "worker-int-020",
    HABITAT_GITHUB_REPO: REPO
  };
}

test("the real worker and gateway complete one exact task, keep another queued, reject a second claim and pass final verification", async () => {
  const stack = await createMission020Stack();
  const reportDir = path.join(process.cwd(), REPORT_DIR);
  try {
    const mission = await stack.issue(["missions:write", "missions:read"]);
    const tasks = await stack.issue(["tasks:write"]);
    const calls = [];
    const fetchImpl = mappedFetch(stack.base, calls);

    const first = await fetch(stack.base + "/ax/v1/chatgpt/missions", {
      method: "POST",
      headers: { authorization: "Bearer " + mission.token, "content-type": "application/json" },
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
    assert.equal(worker.workerId, "worker-int-020");
    assert.equal(worker.leaseOwner, tasks.clientId);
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

    const missionsBefore = await stack.query("SELECT COUNT(*) AS n FROM habitat_ax_missions");
    const replay = await fetch(stack.base + "/ax/v1/chatgpt/missions", {
      method: "POST",
      headers: { authorization: "Bearer " + mission.token, "content-type": "application/json" },
      body: JSON.stringify(submission())
    });
    assert.equal(replay.status, 202);
    const repeated = await replay.json();
    assert.equal(repeated.duplicate, true);
    assert.equal(repeated.missionId, accepted.missionId);
    assert.equal(repeated.taskId, accepted.taskId);
    const afterReplay = await stack.query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries WHERE mission_id = ?", [accepted.missionId]);
    assert.equal(Number(afterReplay[0].n), 1);
    const missionsAfter = await stack.query("SELECT COUNT(*) AS n FROM habitat_ax_missions");
    assert.equal(Number(missionsAfter[0].n), Number(missionsBefore[0].n), "a replay must not create a second mission");

    const githubBefore = calls.filter((call) => call.target === "github").length;
    const callsBeforeSecond = calls.length;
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
    assert.equal(calls.filter((call) => call.target === "github").length, githubBefore, "a refused claim must not execute");
    assert.equal(calls.slice(callsBeforeSecond).some((call) => call.url.includes("/start") || call.url.includes("/progress") || call.url.includes("/complete")), false);

    const final = await stack.query("SELECT state, attempts, lease_owner FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [accepted.taskId]);
    assert.equal(final[0].state, "completed");
    assert.equal(final[0].attempts, 1);
    assert.equal(final[0].lease_owner, tasks.clientId);

    await mkdir(reportDir, { recursive: true });
    const submissionPath = REPORT_DIR + "/submission.json";
    const workerPath = REPORT_DIR + "/worker-result.json";
    const conflictPath = REPORT_DIR + "/worker-conflict.json";
    const lifecyclePath = REPORT_DIR + "/lifecycle.json";
    await writeFile(path.join(process.cwd(), submissionPath), JSON.stringify({
      at: new Date(NOW).toISOString(), status: 202, missionId: accepted.missionId, taskId: accepted.taskId,
      idempotencyKey: acceptanceKeyFor(SHA), commit: SHA,
      staging: { name: "staging", marked: true, databaseGuardActive: true },
      preflightTaskIds: ["tsk_unrelated_020"],
      queuedTask: { delivery_id: accepted.taskId, state: "queued" }
    }));
    await writeFile(path.join(process.cwd(), workerPath), JSON.stringify(worker));
    await writeFile(path.join(process.cwd(), conflictPath), JSON.stringify(secondWorker));

    const env = acceptanceEnv(tasks, mission);
    const conflictVerify = await verify({ ...env, WORKER_ID: "worker-int-020-second" }, conflictPath, { submissionPath, lifecyclePath, fetchImpl });
    assert.equal(conflictVerify.ok, false);
    assert.equal(conflictVerify.code, "worker_tick_not_completed", "a conflict worker result cannot pass final verification");

    // The verified delivery advanced its parent mission through the canonical engine, so the read-back
    // is terminal without any fixture editing the mission row. One durable completion event exists.
    const stored = await stack.query("SELECT record_json FROM habitat_ax_missions WHERE id = ?", [accepted.missionId]);
    assert.equal(JSON.parse(stored[0].record_json).status, "completed");
    const completedEvents = await stack.query(
      "SELECT COUNT(*) AS n FROM habitat_ax_mission_events WHERE mission_id = ? AND type = 'mission.completed'",
      [accepted.missionId]
    );
    assert.equal(Number(completedEvents[0].n), 1, "exactly one durable mission.completed event");

    const blockedVerify = await verify(env, workerPath, { submissionPath, lifecyclePath, fetchImpl });
    assert.equal(blockedVerify.ok, false);
    assert.equal(blockedVerify.code, "other_active_work_present", "unrelated active work fails final verification");

    await stack.query("DELETE FROM habitat_ax_task_deliveries WHERE delivery_id = 'tsk_unrelated_020'");
    const verified = await verify(env, workerPath, { submissionPath, lifecyclePath, fetchImpl });
    assert.equal(verified.ok, true, JSON.stringify(verified));
    assert.equal(verified.lifecycle.outcome.state, "PASS");
    assert.equal(verified.lifecycle.worker.id, "worker-int-020");
    assert.equal(verified.lifecycle.worker.owner, tasks.clientId);
    assert.equal(verified.lifecycle.task.terminal.lease_owner, tasks.clientId);
    assert.equal(verified.lifecycle.queueAfter.newTasks, 1);
    assert.equal(verified.lifecycle.queueAfter.newTaskId, accepted.taskId);
    assert.equal(verified.lifecycle.readback.missionStatus, "completed");
    assert.equal(verified.lifecycle.readback.missionVerified, true);

    // A retry sees this completed task in its own preflight, so a queue delta proves nothing. Write the
    // replay record a retry would leave and reconcile against the real stack: it must pass from the
    // mission record and the authenticated task row, and it must send only reads.
    const replayPath = REPORT_DIR + "/submission-replay.json";
    const reconcilePath = REPORT_DIR + "/reconcile.json";
    await writeFile(path.join(process.cwd(), replayPath), JSON.stringify({
      schemaVersion: 2, duplicate: true, missionId: accepted.missionId, taskId: accepted.taskId,
      idempotencyKey: acceptanceKeyFor(SHA), commit: SHA,
      original: { preflightTaskIds: [], newTaskCount: 1 },
      retry: { preflightTaskIds: [accepted.taskId] }
    }));
    const callsBeforeReconcile = calls.length;
    const reconciled = await reconcile({ ...env, WORKER_ID: "" }, { submissionPath: replayPath, lifecyclePath: reconcilePath, fetchImpl });
    assert.equal(reconciled.ok, true, JSON.stringify(reconciled));
    assert.equal(reconciled.lifecycle.outcome.state, "PASS");
    assert.equal(reconciled.lifecycle.proof.retryPreflightUsedAsProof, false);
    assert.equal(reconciled.lifecycle.proof.missionPlanTasks, 1);
    assert.equal(reconciled.lifecycle.task.evidence.commitSha, SHA);
    const reconcileCalls = calls.slice(callsBeforeReconcile).filter((call) => call.target === "gateway");
    assert.ok(reconcileCalls.length >= 4);
    assert.equal(reconcileCalls.every((call) => (call.init?.method || "GET") === "GET"), true, "reconciliation must only read");
    const missionsAfterReconcile = await stack.query("SELECT COUNT(*) AS n FROM habitat_ax_missions");
    assert.equal(Number(missionsAfterReconcile[0].n), Number(missionsBefore[0].n), "reconciliation must not create a mission");
  } finally {
    await rm(reportDir, { recursive: true, force: true });
    await stack.close();
  }
});

test("a second authenticated worker gets the real task_already_claimed conflict and executes nothing", async () => {
  const stack = await createMission020Stack();
  try {
    const first = await stack.issue(["tasks:write"]);
    const second = await stack.issue(["tasks:write"]);
    const calls = [];
    const fetchImpl = mappedFetch(stack.base, calls);
    await stack.query(
      "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, created_at, updated_at) VALUES (?, 'github', ?, ?, ?, ?, ?, 'queued', ?, ?)",
      ["tsk_conflict_020", "mission-020-conflict", "332042516", 149, "directive", "/habitat-task ci.status " + SHA, new Date(NOW).toISOString(), new Date(NOW).toISOString()]
    );

    const claim = await fetch(stack.base + "/ax/v1/tasks/tsk_conflict_020/claim-expected", {
      method: "POST",
      headers: {
        authorization: "Bearer " + first.token,
        "content-type": "application/json",
        "x-ax-nonce": "mission020_conflict_claim",
        "x-ax-timestamp": String(NOW)
      },
      body: "{}"
    });
    assert.equal(claim.status, 200);

    const refused = await runRemoteWorker({
      baseUrl: STAGING_BASE,
      token: second.token,
      workerId: "worker-int-020-loser",
      repo: REPO,
      expectedTaskId: "tsk_conflict_020",
      fetchImpl,
      now: () => new Date(NOW).toISOString(),
      nonce: () => "mission020_nonce_loser_" + Math.random().toString(36).slice(2)
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, "conflict");
    assert.equal(refused.code, "task_already_claimed");
    assert.equal(workerExitCode(refused), 1);
    assert.equal(calls.some((call) => call.url.includes("/start") || call.url.includes("/progress") || call.url.includes("/complete")), false);
    assert.equal(calls.filter((call) => call.target === "github").length, 0);

    const row = await stack.query("SELECT state, lease_owner, attempts FROM habitat_ax_task_deliveries WHERE delivery_id = 'tsk_conflict_020'");
    assert.equal(row[0].state, "acknowledged");
    assert.equal(row[0].lease_owner, first.clientId);
    assert.equal(Number(row[0].attempts), 0);
  } finally {
    await stack.close();
  }
});
