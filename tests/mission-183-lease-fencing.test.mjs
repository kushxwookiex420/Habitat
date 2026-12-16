import test from "node:test";
import assert from "node:assert/strict";
import { createMission179Stack, request, submit, commitFor } from "./helpers/mission-181-stack.mjs";
import {
  acknowledgeExecutionStart,
  acknowledgeTask,
  completeTask,
  deliverExpectedTask,
  manualRecoverTask,
  parkUndeliverableTask,
  readTaskHistory,
  renewLease,
  reportBlocker,
  reportExecutionUncertain,
  reportProgress,
  verifyTaskLease
} from "../ax-execution-bridge.mjs";
import { createBridgeWorker } from "../ax-bridge-worker.mjs";

async function directRunning(stack, { key, owner = "worker.one", kind = "bridge.probe" } = {}) {
  const missions = await stack.issue(["missions:write", "missions:read"]);
  const submitted = await submit(stack, missions.token, { key, kind, commit: commitFor(key) });
  const delivered = await deliverExpectedTask({
    query: stack.query, taskId: submitted.taskId, owner, leaseMs: 30000, now: stack.now()
  });
  assert.equal(delivered.ok, true, JSON.stringify(delivered));
  const acknowledged = await acknowledgeTask({
    query: stack.query, taskId: submitted.taskId, owner, receipt: delivered.receipt,
    leaseToken: delivered.leaseToken, leaseMs: 45000, now: stack.now()
  });
  assert.equal(acknowledged.ok, true, JSON.stringify(acknowledged));
  const started = await acknowledgeExecutionStart({
    query: stack.query, taskId: submitted.taskId, owner, receipt: delivered.receipt,
    leaseToken: acknowledged.leaseToken, now: stack.now()
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  return {
    ...submitted, missions, owner, delivered, acknowledged, started,
    receipt: delivered.receipt, leaseToken: started.leaseToken,
    oldToken: delivered.leaseToken, fencingVersion: started.fencingVersion
  };
}

async function httpRunning(stack, { tasksToken, missionsToken, key, kind = "bridge.probe" } = {}) {
  const submitted = await submit(stack, missionsToken, { key, kind, commit: commitFor(key) });
  const delivered = await request(stack, tasksToken, "POST", "/ax/v1/tasks/" + submitted.taskId + "/deliver", {
    body: { leaseMs: 45000 }
  });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  const acknowledged = await request(stack, tasksToken, "POST", "/ax/v1/tasks/" + submitted.taskId + "/acknowledge", {
    body: { receipt: delivered.body.receipt, leaseToken: delivered.body.leaseToken, leaseMs: 45000 }
  });
  assert.equal(acknowledged.status, 200, JSON.stringify(acknowledged.body));
  const started = await request(stack, tasksToken, "POST", "/ax/v1/tasks/" + submitted.taskId + "/acknowledge-start", {
    body: { receipt: delivered.body.receipt, leaseToken: acknowledged.body.leaseToken }
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  return {
    ...submitted, delivered: delivered.body, acknowledged: acknowledged.body, started: started.body,
    receipt: delivered.body.receipt, leaseToken: started.body.leaseToken,
    oldToken: delivered.body.leaseToken, fencingVersion: started.body.fencingVersion
  };
}

async function recoverAndRestartDirect(stack, running, { owner = running.owner } = {}) {
  const blocked = await reportBlocker({
    query: stack.query, taskId: running.taskId, owner: running.owner,
    note: "blocked before recovery", leaseToken: running.leaseToken, now: stack.now()
  });
  assert.equal(blocked.ok, true, JSON.stringify(blocked));
  const recovered = await manualRecoverTask({
    query: stack.query, taskId: running.taskId, actor: "owner.one",
    reason: "owner rotation test", confirm: "requeue", now: stack.now()
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.resolvedEscalations.length, 1);
  const delivered = await deliverExpectedTask({
    query: stack.query, taskId: running.taskId, owner, leaseMs: 30000, now: stack.now()
  });
  assert.equal(delivered.ok, true, JSON.stringify(delivered));
  const acknowledged = await acknowledgeTask({
    query: stack.query, taskId: running.taskId, owner, receipt: delivered.receipt,
    leaseToken: delivered.leaseToken, leaseMs: 45000, now: stack.now()
  });
  assert.equal(acknowledged.ok, true, JSON.stringify(acknowledged));
  const started = await acknowledgeExecutionStart({
    query: stack.query, taskId: running.taskId, owner, receipt: delivered.receipt,
    leaseToken: acknowledged.leaseToken, now: stack.now()
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  return { owner, recovered, delivered, acknowledged, started, leaseToken: started.leaseToken };
}

test("mission 183 NF-01 repair: progress with missing lease token is rejected", async () => {
  const stack = await createMission179Stack();
  try {
    const tasks = await stack.issue(["tasks:write"]);
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const running = await httpRunning(stack, {
      tasksToken: tasks.token, missionsToken: missions.token, key: "mission183_nf01_missing_progress"
    });
    const http = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + running.taskId + "/progress", {
      body: { note: "omitted token" }
    });
    assert.equal(http.status, 409, JSON.stringify(http.body));
    assert.equal(http.body.code, "lease_token_required");
    assert.equal(Object.prototype.hasOwnProperty.call(http.body, "leaseToken"), false, "no credential field is returned");
    assert.equal(JSON.stringify(http.body).includes(running.leaseToken), false, "no credential value is returned");
    const direct = await reportProgress({
      query: stack.query, taskId: running.taskId, owner: tasks.clientId, note: "direct omitted token", now: stack.now()
    });
    assert.equal(direct.ok, false);
    assert.equal(direct.code, "lease_token_required");
    const history = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    assert.equal(history.task.state, "running");
    assert.equal(history.events.some((event) => event.event_type === "progress.reported" && event.detail?.includes("omitted token")), false);
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-01 repair: completion with missing lease token is rejected", async () => {
  const stack = await createMission179Stack();
  try {
    const tasks = await stack.issue(["tasks:write"]);
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const running = await httpRunning(stack, {
      tasksToken: tasks.token, missionsToken: missions.token, key: "mission183_nf01_missing_complete"
    });
    const http = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + running.taskId + "/complete", {
      body: { outcome: "completed", evidence: { kind: "bridge.probe", status: "completed", sideEffects: [] } }
    });
    assert.equal(http.status, 409, JSON.stringify(http.body));
    assert.equal(http.body.code, "lease_token_required");
    assert.equal(http.body.state === "completed", false);
    const direct = await completeTask({
      query: stack.query, taskId: running.taskId, owner: tasks.clientId, state: "completed",
      evidence: JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: [] }), now: stack.now()
    });
    assert.equal(direct.ok, false);
    assert.equal(direct.code, "lease_token_required");
    const history = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    assert.equal(history.task.state, "running");
    assert.equal(history.task.evidence, undefined);
    assert.equal(history.events.some((event) => event.event_type === "completion.recorded"), false);
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-01 repair: progress with stale token is rejected", async () => {
  const stack = await createMission179Stack();
  try {
    const running = await directRunning(stack, { key: "mission183_nf01_stale_progress", owner: "worker.same" });
    const restarted = await recoverAndRestartDirect(stack, running, { owner: "worker.same" });
    assert.notEqual(restarted.leaseToken, running.leaseToken, "recovery rotated the lease token");
    const stale = await reportProgress({
      query: stack.query, taskId: running.taskId, owner: "worker.same",
      note: "stale progress", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, "lease_token_invalid");
    const history = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    assert.equal(history.task.state, "running");
    assert.equal(history.events.some((event) => event.event_type === "progress.reported" && String(event.detail || "").includes("stale progress")), false);
    const current = await reportProgress({
      query: stack.query, taskId: running.taskId, owner: "worker.same",
      note: "current progress", leaseToken: restarted.leaseToken, now: stack.now()
    });
    assert.equal(current.ok, true, JSON.stringify(current));
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-01 repair: completion with stale token is rejected", async () => {
  const stack = await createMission179Stack();
  try {
    const running = await directRunning(stack, { key: "mission183_nf01_stale_complete", owner: "worker.same" });
    const restarted = await recoverAndRestartDirect(stack, running, { owner: "worker.same" });
    const stale = await completeTask({
      query: stack.query, taskId: running.taskId, owner: "worker.same", state: "completed",
      evidence: JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: [] }),
      leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, "lease_token_invalid");
    const history = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    assert.equal(history.task.state, "running");
    assert.equal(history.events.some((event) => event.event_type === "completion.recorded"), false);
    const current = await completeTask({
      query: stack.query, taskId: running.taskId, owner: "worker.same", state: "completed",
      evidence: JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: [] }),
      leaseToken: restarted.leaseToken, now: stack.now()
    });
    assert.equal(current.ok, true, JSON.stringify(current));
    assert.equal((await readTaskHistory({ query: stack.query, taskId: running.taskId })).task.state, "completed");
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-01 repair: empty token is rejected on progress and completion", async () => {
  const stack = await createMission179Stack();
  try {
    const tasks = await stack.issue(["tasks:write"]);
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const running = await httpRunning(stack, {
      tasksToken: tasks.token, missionsToken: missions.token, key: "mission183_nf01_empty_token"
    });
    const progressHttp = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + running.taskId + "/progress", {
      body: { note: "empty token", leaseToken: "" }
    });
    assert.equal(progressHttp.status, 409, JSON.stringify(progressHttp.body));
    assert.equal(progressHttp.body.code, "lease_token_required");
    const completeHttp = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + running.taskId + "/complete", {
      body: { outcome: "completed", evidence: { kind: "bridge.probe", status: "completed", sideEffects: [] }, leaseToken: "" }
    });
    assert.equal(completeHttp.status, 409, JSON.stringify(completeHttp.body));
    assert.equal(completeHttp.body.code, "lease_token_required");
    const directProgress = await reportProgress({
      query: stack.query, taskId: running.taskId, owner: tasks.clientId, note: "empty direct", leaseToken: "", now: stack.now()
    });
    assert.equal(directProgress.ok, false);
    assert.equal(directProgress.code, "lease_token_required");
    const directComplete = await completeTask({
      query: stack.query, taskId: running.taskId, owner: tasks.clientId, state: "completed",
      evidence: "{}", leaseToken: "", now: stack.now()
    });
    assert.equal(directComplete.ok, false);
    assert.equal(directComplete.code, "lease_token_required");
    assert.equal((await readTaskHistory({ query: stack.query, taskId: running.taskId })).task.state, "running");
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-01 repair: wrong-task token is rejected", async () => {
  const stack = await createMission179Stack();
  try {
    const tasks = await stack.issue(["tasks:write"]);
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const runningA = await httpRunning(stack, {
      tasksToken: tasks.token, missionsToken: missions.token, key: "mission183_nf01_wrong_task_a"
    });
    const runningB = await httpRunning(stack, {
      tasksToken: tasks.token, missionsToken: missions.token, key: "mission183_nf01_wrong_task_b"
    });
    assert.notEqual(runningA.leaseToken, runningB.leaseToken);
    const progressWrong = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + runningA.taskId + "/progress", {
      body: { note: "token from another task", leaseToken: runningB.leaseToken }
    });
    assert.equal(progressWrong.status, 409, JSON.stringify(progressWrong.body));
    assert.equal(progressWrong.body.code, "lease_token_invalid");
    const completeWrong = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + runningA.taskId + "/complete", {
      body: { outcome: "completed", evidence: { kind: "bridge.probe", status: "completed", sideEffects: [] }, leaseToken: runningB.leaseToken }
    });
    assert.equal(completeWrong.status, 409, JSON.stringify(completeWrong.body));
    assert.equal(completeWrong.body.code, "lease_token_invalid");
    const directWrong = await reportProgress({
      query: stack.query, taskId: runningA.taskId, owner: tasks.clientId,
      note: "direct wrong task", leaseToken: runningB.leaseToken, now: stack.now()
    });
    assert.equal(directWrong.ok, false);
    assert.equal(directWrong.code, "lease_token_invalid");
    assert.equal((await readTaskHistory({ query: stack.query, taskId: runningA.taskId })).task.state, "running");
    assert.equal((await readTaskHistory({ query: stack.query, taskId: runningB.taskId })).task.state, "running");
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-01 repair: wrong-worker token is rejected", async () => {
  const stack = await createMission179Stack();
  try {
    const tasksA = await stack.issue(["tasks:write"]);
    const tasksB = await stack.issue(["tasks:write"]);
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const running = await httpRunning(stack, {
      tasksToken: tasksA.token, missionsToken: missions.token, key: "mission183_nf01_wrong_worker"
    });
    assert.notEqual(tasksA.clientId, tasksB.clientId);
    const progressHttp = await request(stack, tasksB.token, "POST", "/ax/v1/tasks/" + running.taskId + "/progress", {
      body: { note: "wrong worker", leaseToken: running.leaseToken }
    });
    assert.equal(progressHttp.status, 403, JSON.stringify(progressHttp.body));
    assert.equal(progressHttp.body.code, "lease_not_held");
    const completeHttp = await request(stack, tasksB.token, "POST", "/ax/v1/tasks/" + running.taskId + "/complete", {
      body: { outcome: "completed", evidence: { kind: "bridge.probe", status: "completed", sideEffects: [] }, leaseToken: running.leaseToken }
    });
    assert.equal(completeHttp.status, 403, JSON.stringify(completeHttp.body));
    assert.equal(completeHttp.body.code, "lease_not_held");
    const directProgress = await reportProgress({
      query: stack.query, taskId: running.taskId, owner: "worker.other",
      note: "direct wrong worker", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(directProgress.ok, false);
    assert.equal(directProgress.code, "lease_not_held");
    const directComplete = await completeTask({
      query: stack.query, taskId: running.taskId, owner: "worker.other", state: "completed",
      evidence: "{}", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(directComplete.ok, false);
    assert.equal(directComplete.code, "lease_not_held");
    assert.equal((await readTaskHistory({ query: stack.query, taskId: running.taskId })).task.state, "running");
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-01 repair: expired token is rejected", async () => {
  const stack = await createMission179Stack();
  try {
    const running = await directRunning(stack, { key: "mission183_nf01_expired", owner: "worker.expiry" });
    stack.advance(46000);
    const progress = await reportProgress({
      query: stack.query, taskId: running.taskId, owner: "worker.expiry",
      note: "expired progress", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(progress.ok, false);
    assert.equal(progress.code, "lease_expired");
    const complete = await completeTask({
      query: stack.query, taskId: running.taskId, owner: "worker.expiry", state: "completed",
      evidence: "{}", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(complete.ok, false);
    assert.equal(complete.code, "lease_expired");
    assert.equal((await readTaskHistory({ query: stack.query, taskId: running.taskId })).task.state, "running");
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-01 repair: old token fails after owner recovery rotates the token", async () => {
  const stack = await createMission179Stack();
  try {
    const running = await directRunning(stack, { key: "mission183_nf01_rotation", owner: "worker.same" });
    const blocked = await reportBlocker({
      query: stack.query, taskId: running.taskId, owner: "worker.same",
      note: "blocker for rotation", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(blocked.ok, true, JSON.stringify(blocked));
    const recovered = await manualRecoverTask({
      query: stack.query, taskId: running.taskId, actor: "owner.one",
      reason: "rotate stale credentials", confirm: "requeue", now: stack.now()
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    const delivered = await deliverExpectedTask({
      query: stack.query, taskId: running.taskId, owner: "worker.same", leaseMs: 30000, now: stack.now()
    });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    assert.notEqual(delivered.leaseToken, running.leaseToken, "recovery rotated the old lease token");
    const acknowledged = await acknowledgeTask({
      query: stack.query, taskId: running.taskId, owner: "worker.same", receipt: delivered.receipt,
      leaseToken: delivered.leaseToken, leaseMs: 45000, now: stack.now()
    });
    assert.equal(acknowledged.ok, true, JSON.stringify(acknowledged));
    const started = await acknowledgeExecutionStart({
      query: stack.query, taskId: running.taskId, owner: "worker.same", receipt: delivered.receipt,
      leaseToken: acknowledged.leaseToken, now: stack.now()
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.ok(started.fencingVersion > running.fencingVersion, "fencing generation advanced");
    const oldProgress = await reportProgress({
      query: stack.query, taskId: running.taskId, owner: "worker.same",
      note: "old progress", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(oldProgress.ok, false);
    assert.equal(oldProgress.code, "lease_token_invalid");
    const oldComplete = await completeTask({
      query: stack.query, taskId: running.taskId, owner: "worker.same", state: "completed",
      evidence: "{}", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(oldComplete.ok, false);
    assert.equal(oldComplete.code, "lease_token_invalid");
    const staleFencing = await reportProgress({
      query: stack.query, taskId: running.taskId, owner: "worker.same",
      note: "old fencing", leaseToken: started.leaseToken, fencingVersion: running.fencingVersion, now: stack.now()
    });
    assert.equal(staleFencing.ok, false);
    assert.equal(staleFencing.code, "lease_token_invalid");
    assert.equal((await readTaskHistory({ query: stack.query, taskId: running.taskId })).task.state, "running");
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-01 repair: current token succeeds for authorized execution", async () => {
  const stack = await createMission179Stack();
  try {
    const tasks = await stack.issue(["tasks:write"]);
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const running = await httpRunning(stack, {
      tasksToken: tasks.token, missionsToken: missions.token, key: "mission183_nf01_current_ok"
    });
    const progress = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + running.taskId + "/progress", {
      body: { note: "authorized progress", leaseToken: running.leaseToken, fencingVersion: running.fencingVersion }
    });
    assert.equal(progress.status, 202, JSON.stringify(progress.body));
    assert.equal(progress.body.ok, true);
    const complete = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + running.taskId + "/complete", {
      body: {
        outcome: "completed",
        evidence: { kind: "bridge.probe", status: "completed", sideEffects: [] },
        leaseToken: running.leaseToken, fencingVersion: running.fencingVersion
      }
    });
    assert.equal(complete.status, 200, JSON.stringify(complete.body));
    assert.equal(complete.body.ok, true);
    const history = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    assert.equal(history.task.state, "completed");
    assert.equal(history.attempts.at(-1).status, "succeeded");
    assert.ok(history.events.some((event) => event.event_type === "progress.reported"));
    assert.ok(history.events.some((event) => event.event_type === "completion.recorded"));
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-01 repair: concurrent recovery invalidates the previous generation", async () => {
  const stack = await createMission179Stack();
  try {
    const running = await directRunning(stack, { key: "mission183_nf01_concurrent_recover", owner: "worker.race" });
    const blocked = await reportBlocker({
      query: stack.query, taskId: running.taskId, owner: "worker.race",
      note: "blocker for concurrent recover", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(blocked.ok, true, JSON.stringify(blocked));
    const before = await stack.query("SELECT lease_token, fencing_version FROM habitat_ax_task_leases WHERE delivery_id = ?", [running.taskId]);
    const results = await Promise.all([
      manualRecoverTask({
        query: stack.query, taskId: running.taskId, actor: "owner.a",
        reason: "concurrent recover a", confirm: "requeue", now: stack.now()
      }),
      manualRecoverTask({
        query: stack.query, taskId: running.taskId, actor: "owner.b",
        reason: "concurrent recover b", confirm: "requeue", now: stack.now()
      })
    ]);
    assert.equal(results.filter((result) => result.ok).length, 1, "exactly one recovery wins");
    assert.equal(results.filter((result) => !result.ok).length, 1);
    const winner = results.find((result) => result.ok);
    assert.equal(winner.resolvedEscalations.length, 1);
    const after = await stack.query("SELECT lease_token, fencing_version FROM habitat_ax_task_leases WHERE delivery_id = ?", [running.taskId]);
    assert.notEqual(after[0].lease_token, before[0].lease_token, "recovery rotated the token");
    assert.ok(Number(after[0].fencing_version || 0) > Number(before[0].fencing_version || 0), "recovery advanced fencing");
    const delivered = await deliverExpectedTask({
      query: stack.query, taskId: running.taskId, owner: "worker.race", leaseMs: 30000, now: stack.now()
    });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    const acknowledged = await acknowledgeTask({
      query: stack.query, taskId: running.taskId, owner: "worker.race", receipt: delivered.receipt,
      leaseToken: delivered.leaseToken, leaseMs: 45000, now: stack.now()
    });
    assert.equal(acknowledged.ok, true, JSON.stringify(acknowledged));
    const started = await acknowledgeExecutionStart({
      query: stack.query, taskId: running.taskId, owner: "worker.race", receipt: delivered.receipt,
      leaseToken: acknowledged.leaseToken, now: stack.now()
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    const oldProgress = await reportProgress({
      query: stack.query, taskId: running.taskId, owner: "worker.race",
      note: "previous generation", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(oldProgress.ok, false);
    assert.equal(oldProgress.code, "lease_token_invalid");
    const oldComplete = await completeTask({
      query: stack.query, taskId: running.taskId, owner: "worker.race", state: "completed",
      evidence: "{}", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(oldComplete.ok, false);
    assert.equal(oldComplete.code, "lease_token_invalid");
    const current = await reportProgress({
      query: stack.query, taskId: running.taskId, owner: "worker.race",
      note: "winner generation", leaseToken: started.leaseToken, now: stack.now()
    });
    assert.equal(current.ok, true, JSON.stringify(current));
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-01 repair: in-process worker cannot bypass HTTP route enforcement", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const submitted = await submit(stack, missions.token, {
      key: "mission183_nf01_inprocess", kind: "bridge.probe", commit: commitFor("mission183-inprocess")
    });
    let captured = null;
    let blockerResult = null;
    const adapter = {
      name: "capturing-in-process-adapter",
      async execute({ workerId: activeWorker, reportProgress: progress, reportBlocker: block }) {
        captured = { activeWorker, progress, block };
        blockerResult = await block({ note: "in-process blocker" });
        return { ok: false, blocker: true, blockerReported: blockerResult.ok, code: "adapter_blocked" };
      }
    };
    const worker = createBridgeWorker({
      query: stack.query, workerId: "worker.inprocess", adapter,
      now: stack.now, leaseMs: 30000, ackLeaseMs: 45000, renewEveryMs: 0, autoSweep: false
    });
    const first = await worker.tick({ taskId: submitted.taskId });
    assert.equal(first.ok, false);
    assert.equal(first.status, "blocked");
    assert.equal(blockerResult.ok, true, JSON.stringify(blockerResult));
    const blockedHistory = await readTaskHistory({ query: stack.query, taskId: submitted.taskId });
    assert.equal(blockedHistory.task.state, "blocked");
    assert.equal(blockedHistory.task.lease_owner, "worker.inprocess");
    const oldToken = (await stack.query("SELECT lease_token FROM habitat_ax_task_leases WHERE delivery_id = ?", [submitted.taskId]))[0].lease_token;
    const recovered = await manualRecoverTask({
      query: stack.query, taskId: submitted.taskId, actor: "owner.one",
      reason: "recover in-process blocker", confirm: "requeue", now: stack.now()
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    const delivered = await deliverExpectedTask({
      query: stack.query, taskId: submitted.taskId, owner: "worker.inprocess", leaseMs: 30000, now: stack.now()
    });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    const acknowledged = await acknowledgeTask({
      query: stack.query, taskId: submitted.taskId, owner: "worker.inprocess", receipt: delivered.receipt,
      leaseToken: delivered.leaseToken, leaseMs: 45000, now: stack.now()
    });
    assert.equal(acknowledged.ok, true, JSON.stringify(acknowledged));
    const started = await acknowledgeExecutionStart({
      query: stack.query, taskId: submitted.taskId, owner: "worker.inprocess", receipt: delivered.receipt,
      leaseToken: acknowledged.leaseToken, now: stack.now()
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    const staleProgress = await captured.progress({ note: "stale in-process progress" });
    assert.equal(staleProgress.ok, false);
    assert.equal(staleProgress.code, "lease_token_invalid");
    const staleBlocker = await captured.block({ note: "stale in-process blocker" });
    assert.equal(staleBlocker.ok, false);
    assert.equal(staleBlocker.code, "lease_token_invalid");
    const staleComplete = await completeTask({
      query: stack.query, taskId: submitted.taskId, owner: "worker.inprocess", state: "completed",
      evidence: "{}", leaseToken: oldToken, now: stack.now()
    });
    assert.equal(staleComplete.ok, false);
    assert.equal(staleComplete.code, "lease_token_invalid");
    const history = await readTaskHistory({ query: stack.query, taskId: submitted.taskId });
    assert.equal(history.task.state, "running");
    assert.equal(history.events.some((event) => String(event.detail || "").includes("stale in-process progress")), false);
    assert.equal(history.events.some((event) => event.event_type === "completion.recorded"), false);
    assert.equal(history.escalations.filter((row) => row.status === "open").length, 0);
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-01 repair: repository-level direct calls cannot bypass fencing", async () => {
  const stack = await createMission179Stack();
  try {
    const running = await directRunning(stack, { key: "mission183_nf01_repository", owner: "repo.worker" });
    const calls = [
      ["recordProgress", await reportProgress({ query: stack.query, taskId: running.taskId, owner: running.owner, note: "no token", now: stack.now() })],
      ["reportBlocker", await reportBlocker({ query: stack.query, taskId: running.taskId, owner: running.owner, note: "no token", now: stack.now() })],
      ["completeTask", await completeTask({ query: stack.query, taskId: running.taskId, owner: running.owner, state: "completed", evidence: "{}", now: stack.now() })],
      ["renewLease", await renewLease({ query: stack.query, taskId: running.taskId, owner: running.owner, leaseMs: 45000, now: stack.now() })],
      ["verifyTaskLease", await verifyTaskLease({ query: stack.query, taskId: running.taskId, owner: running.owner, now: stack.now() })],
      ["reportExecutionUncertain", await reportExecutionUncertain({ query: stack.query, taskId: running.taskId, owner: running.owner, note: "no token", now: stack.now() })]
    ];
    for (const [name, result] of calls) {
      assert.equal(result.ok, false, name + " must reject a missing token");
      assert.equal(result.code, "lease_token_required", name + " code");
    }
    const malformed = await reportProgress({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "malformed", leaseToken: "not-a-lease-token", now: stack.now()
    });
    assert.equal(malformed.ok, false);
    assert.equal(malformed.code, "lease_token_invalid");
    const stale = await reportProgress({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "stale direct", leaseToken: "lease_" + "0".repeat(32), now: stack.now()
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, "lease_token_invalid");
    const history = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    assert.equal(history.task.state, "running");
    assert.equal(history.events.some((event) => event.event_type === "completion.recorded"), false);
    assert.equal(history.escalations.length, 0);
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-01 repair: remaining lease-dependent transitions require valid tokens", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const deliveredTask = await submit(stack, missions.token, {
      key: "mission183_nf01_paths_delivered", kind: "ci.status", commit: commitFor("mission183-paths-delivered")
    });
    const delivered = await deliverExpectedTask({
      query: stack.query, taskId: deliveredTask.taskId, owner: "worker.paths", leaseMs: 30000, now: stack.now()
    });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    const missingAck = await acknowledgeTask({
      query: stack.query, taskId: deliveredTask.taskId, owner: "worker.paths", receipt: delivered.receipt, leaseMs: 45000, now: stack.now()
    });
    assert.equal(missingAck.ok, false);
    assert.equal(missingAck.code, "lease_token_required");
    const missingPark = await parkUndeliverableTask({
      query: stack.query, taskId: deliveredTask.taskId, owner: "worker.paths", receipt: delivered.receipt,
      reason: "unsupported_task_kind", now: stack.now()
    });
    assert.equal(missingPark.ok, false);
    assert.equal(missingPark.code, "lease_token_required");
    const acknowledged = await acknowledgeTask({
      query: stack.query, taskId: deliveredTask.taskId, owner: "worker.paths", receipt: delivered.receipt,
      leaseToken: delivered.leaseToken, leaseMs: 45000, now: stack.now()
    });
    assert.equal(acknowledged.ok, true, JSON.stringify(acknowledged));
    const missingStart = await acknowledgeExecutionStart({
      query: stack.query, taskId: deliveredTask.taskId, owner: "worker.paths", receipt: delivered.receipt, now: stack.now()
    });
    assert.equal(missingStart.ok, false);
    assert.equal(missingStart.code, "lease_token_required");
    const missingStartReplay = await acknowledgeExecutionStart({
      query: stack.query, taskId: deliveredTask.taskId, owner: "worker.paths", receipt: delivered.receipt, now: stack.now()
    });
    assert.equal(missingStartReplay.ok, false);
    const history = await readTaskHistory({ query: stack.query, taskId: deliveredTask.taskId });
    assert.equal(history.task.state, "acknowledged");
    assert.equal(history.escalations.length, 0);
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-01 exact Mission 182 reproduction: stale worker cannot omit or reuse its token after recovery", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const tasks = await stack.issue(["tasks:write"]);
    const approve = await stack.issue(["missions:approve", "tasks:write"]);
    const submitted = await submit(stack, missions.token, {
      key: "mission183_nf01_exact_repro", kind: "bridge.probe", commit: commitFor("mission183-exact-repro")
    });
    // First generation under worker identity clientId.
    const d1 = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/deliver", { body: { leaseMs: 45000 } });
    assert.equal(d1.status, 200, JSON.stringify(d1.body));
    const a1 = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/acknowledge", {
      body: { receipt: d1.body.receipt, leaseToken: d1.body.leaseToken, leaseMs: 45000 }
    });
    assert.equal(a1.status, 200, JSON.stringify(a1.body));
    const s1 = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/acknowledge-start", {
      body: { receipt: d1.body.receipt, leaseToken: a1.body.leaseToken }
    });
    assert.equal(s1.status, 200, JSON.stringify(s1.body));
    const oldToken = s1.body.leaseToken;
    const blocked = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/progress", {
      body: { blocked: true, note: "first generation blocker", leaseToken: oldToken }
    });
    assert.equal(blocked.status, 202, JSON.stringify(blocked.body));
    const recovered = await request(stack, approve.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/recover", {
      body: { confirm: "requeue", reason: "Mission 182 reproduction recovery" }
    });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(recovered.body.resolvedEscalations.length, 1);
    // New execution begins under the same worker identity/client id.
    const d2 = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/deliver", { body: { leaseMs: 45000 } });
    assert.equal(d2.status, 200, JSON.stringify(d2.body));
    assert.notEqual(d2.body.leaseToken, oldToken, "recovery rotated the token");
    const a2 = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/acknowledge", {
      body: { receipt: d2.body.receipt, leaseToken: d2.body.leaseToken, leaseMs: 45000 }
    });
    assert.equal(a2.status, 200, JSON.stringify(a2.body));
    const s2 = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/acknowledge-start", {
      body: { receipt: d2.body.receipt, leaseToken: a2.body.leaseToken }
    });
    assert.equal(s2.status, 200, JSON.stringify(s2.body));
    const newToken = s2.body.leaseToken;
    assert.notEqual(newToken, oldToken);
    assert.ok(Number(s2.body.fencingVersion) > Number(s1.body.fencingVersion));
    // Mission 182 NF-01: stale same identity omitted leaseToken and succeeded. Now every variant fails.
    const staleMissingProgress = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/progress", {
      body: { note: "stale omitted token progress" }
    });
    assert.equal(staleMissingProgress.status, 409, JSON.stringify(staleMissingProgress.body));
    assert.equal(staleMissingProgress.body.code, "lease_token_required");
    const staleMissingComplete = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/complete", {
      body: { outcome: "completed", evidence: { kind: "bridge.probe", status: "completed", sideEffects: [] } }
    });
    assert.equal(staleMissingComplete.status, 409, JSON.stringify(staleMissingComplete.body));
    assert.equal(staleMissingComplete.body.code, "lease_token_required");
    const staleOldProgress = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/progress", {
      body: { note: "stale old token progress", leaseToken: oldToken }
    });
    assert.equal(staleOldProgress.status, 409, JSON.stringify(staleOldProgress.body));
    assert.equal(staleOldProgress.body.code, "lease_token_invalid");
    const staleOldComplete = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/complete", {
      body: { outcome: "completed", evidence: { kind: "bridge.probe", status: "completed", sideEffects: [] }, leaseToken: oldToken }
    });
    assert.equal(staleOldComplete.status, 409, JSON.stringify(staleOldComplete.body));
    assert.equal(staleOldComplete.body.code, "lease_token_invalid");
    const before = await readTaskHistory({ query: stack.query, taskId: submitted.taskId });
    assert.equal(before.task.state, "running");
    assert.equal(before.attempts.at(-1).status, "in_flight");
    assert.equal(before.events.some((event) => String(event.detail || "").includes("stale omitted token progress")), false);
    assert.equal(before.events.some((event) => String(event.detail || "").includes("stale old token progress")), false);
    // Current generation succeeds.
    const currentProgress = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/progress", {
      body: { note: "current generation progress", leaseToken: newToken }
    });
    assert.equal(currentProgress.status, 202, JSON.stringify(currentProgress.body));
    const currentComplete = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/complete", {
      body: { outcome: "completed", evidence: { kind: "bridge.probe", status: "completed", sideEffects: [] }, leaseToken: newToken }
    });
    assert.equal(currentComplete.status, 200, JSON.stringify(currentComplete.body));
    const after = await readTaskHistory({ query: stack.query, taskId: submitted.taskId });
    assert.equal(after.task.state, "completed");
    assert.equal(after.attempts.map((attempt) => attempt.status).join(","), "uncertain,succeeded");
    assert.ok(after.events.some((event) => String(event.detail || "").includes("current generation progress")));
    assert.equal(after.events.some((event) => String(event.detail || "").includes("stale omitted token progress")), false);
    assert.equal(after.events.some((event) => String(event.detail || "").includes("stale old token progress")), false);
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-01 repair: completion replay requires the current lease token", async () => {
  const stack = await createMission179Stack();
  try {
    const tasks = await stack.issue(["tasks:write"]);
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const running = await httpRunning(stack, {
      tasksToken: tasks.token, missionsToken: missions.token, key: "mission183_nf01_replay"
    });
    const evidence = { kind: "bridge.probe", status: "completed", sideEffects: [] };
    const first = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + running.taskId + "/complete", {
      body: { outcome: "completed", evidence, leaseToken: running.leaseToken }
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const missing = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + running.taskId + "/complete", {
      body: { outcome: "completed", evidence }
    });
    assert.equal(missing.status, 409, JSON.stringify(missing.body));
    assert.equal(missing.body.code, "lease_token_required");
    const wrong = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + running.taskId + "/complete", {
      body: { outcome: "completed", evidence, leaseToken: "lease_" + "0".repeat(32) }
    });
    assert.equal(wrong.status, 409, JSON.stringify(wrong.body));
    assert.equal(wrong.body.code, "lease_token_invalid");
    const replay = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + running.taskId + "/complete", {
      body: { outcome: "completed", evidence, leaseToken: running.leaseToken }
    });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.replay, true);
    assert.equal((await readTaskHistory({ query: stack.query, taskId: running.taskId })).task.state, "completed");
  } finally {
    await stack.close();
  }
});

test("mission 183 F-10: legacy start route requires a valid receipt and lease token under the bridge", async () => {
  const stack = await createMission179Stack();
  try {
    const tasks = await stack.issue(["tasks:write"]);
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const submitted = await submit(stack, missions.token, {
      key: "mission183_f10_legacy_start", kind: "bridge.probe", commit: commitFor("mission183-f10")
    });
    const delivered = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/deliver", {
      body: { leaseMs: 45000 }
    });
    assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
    const acknowledged = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/acknowledge", {
      body: { receipt: delivered.body.receipt, leaseToken: delivered.body.leaseToken, leaseMs: 45000 }
    });
    assert.equal(acknowledged.status, 200, JSON.stringify(acknowledged.body));
    const noBody = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/start", { body: {} });
    assert.equal(noBody.status, 409, JSON.stringify(noBody.body));
    assert.equal(noBody.body.code, "start_arguments_required");
    const noToken = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/start", {
      body: { receipt: delivered.body.receipt }
    });
    assert.equal(noToken.status, 409, JSON.stringify(noToken.body));
    assert.equal(noToken.body.code, "lease_token_required");
    const wrongReceipt = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/start", {
      body: { receipt: "rcpt_wrong", leaseToken: delivered.body.leaseToken }
    });
    assert.equal(wrongReceipt.status, 403, JSON.stringify(wrongReceipt.body));
    assert.equal(wrongReceipt.body.code, "receipt_invalid");
    const wrongToken = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/start", {
      body: { receipt: delivered.body.receipt, leaseToken: "lease_" + "0".repeat(32) }
    });
    assert.equal(wrongToken.status, 409, JSON.stringify(wrongToken.body));
    assert.equal(wrongToken.body.code, "lease_token_invalid");
    const before = await readTaskHistory({ query: stack.query, taskId: submitted.taskId });
    assert.equal(before.task.state, "acknowledged");
    const started = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + submitted.taskId + "/start", {
      body: { receipt: delivered.body.receipt, leaseToken: delivered.body.leaseToken }
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal(started.body.state, "running");
    assert.equal(started.body.receiptVerified, true);
    const after = await readTaskHistory({ query: stack.query, taskId: submitted.taskId });
    assert.equal(after.task.state, "running");
    assert.ok(after.events.some((event) => event.event_type === "execution.started"));
  } finally {
    await stack.close();
  }
});
