import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  acknowledgeExecutionStart,
  acknowledgeTask,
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
import { completeTask, startTask, sweepExpiredLeases } from "../ax-task-deliveries.mjs";
import { createHttpBridgeWorker, createProbeAdapter } from "../ax-bridge-worker.mjs";
import {
  commitFor, createMission179Stack, request, runningTask, submit
} from "./helpers/mission-181-stack.mjs";
import { migrationFiles } from "../scripts/d1-staging-verify.mjs";
import {
  EXPECTED_INDEXES, EXPECTED_TABLES, MIGRATION_CREATES, MIGRATION_REQUIRES
} from "../scripts/staging-migrate.mjs";
import {
  BRIDGE_HARDENING_INDEXES, BRIDGE_HARDENING_TABLES, BRIDGE_HARDENING_TRIGGERS,
  bridgeHardeningRollbackStatements
} from "../scripts/migration-rollback-check.mjs";

function eventTypes(history) {
  return history.events.map((event) => event.event_type);
}

function detailOf(event) {
  if (!event?.detail) return null;
  try { return JSON.parse(event.detail); } catch { return null; }
}

test("mission 181: F-01 task mission identity is immutable and authorized at every transition", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const tasksToken = await stack.issue(["tasks:write"]);
    const a = await submit(stack, missions.token, {
      key: "mission181_f01_a", kind: "bridge.probe", commit: commitFor("f01-a")
    });
    const b = await submit(stack, missions.token, {
      key: "mission181_f01_b", kind: "bridge.probe", commit: commitFor("f01-b")
    });
    assert.notEqual(a.missionId, b.missionId, "two active missions exist for the bypass attempt");
    assert.equal(a.taskId !== b.taskId, true);

    const owner = "worker.identity";
    const delivered = await deliverExpectedTask({ query: stack.query, taskId: a.taskId, owner, leaseMs: 30000, now: stack.now() });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    const acked = await acknowledgeTask({
      query: stack.query, taskId: a.taskId, owner, receipt: delivered.receipt,
      leaseMs: 45000, leaseToken: delivered.leaseToken, now: stack.now()
    });
    assert.equal(acked.ok, true, JSON.stringify(acked));
    const started = await acknowledgeExecutionStart({
      query: stack.query, taskId: a.taskId, owner, receipt: delivered.receipt,
      leaseToken: acked.leaseToken, now: stack.now()
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    const firstProgress = await reportProgress({
      query: stack.query, taskId: a.taskId, owner, note: "original mission work",
      missionId: a.missionId, leaseToken: started.leaseToken, now: stack.now()
    });
    assert.equal(firstProgress.ok, true, JSON.stringify(firstProgress));

    // The original mission becomes blocked. The attacker supplies another active mission.
    await stack.query("UPDATE habitat_ax_missions SET status = 'blocked', record_json = ? WHERE id = ?", [
      JSON.stringify({ id: a.missionId, status: "blocked", approvals: [] }), a.missionId
    ]);

    // 1. A worker cannot reassign a task to another mission through progress, completion or SQL.
    const reassignProgress = await reportProgress({
      query: stack.query, taskId: a.taskId, owner, note: "steal ownership",
      missionId: b.missionId, leaseToken: started.leaseToken, now: stack.now()
    });
    assert.equal(reassignProgress.ok, false);
    assert.equal(reassignProgress.code, "mission_identity_mismatch");
    const reassignComplete = await completeTask({
      query: stack.query, taskId: a.taskId, owner, state: "completed",
      missionId: b.missionId, evidence: "{}", leaseToken: started.leaseToken, now: stack.now()
    });
    assert.equal(reassignComplete.ok, false);
    assert.equal(reassignComplete.code, "mission_identity_mismatch");
    await assert.rejects(
      () => stack.query("UPDATE habitat_ax_task_deliveries SET mission_id = ? WHERE delivery_id = ?", [b.missionId, a.taskId]),
      /task_mission_identity_immutable/
    );
    const afterAttempt = await readTaskHistory({ query: stack.query, taskId: a.taskId });
    assert.equal(afterAttempt.task.mission_id, a.missionId, "persisted ownership stays on mission A");
    assert.equal(afterAttempt.task.state, "running", "rejected writes do not complete the task");

    // 2. A blocked original mission cannot be bypassed by selecting another active mission.
    const bypassProgress = await reportProgress({
      query: stack.query, taskId: a.taskId, owner, note: "bypass gate",
      leaseToken: started.leaseToken, now: stack.now()
    });
    assert.equal(bypassProgress.ok, false);
    assert.equal(bypassProgress.code, "mission_not_active");
    const bypassComplete = await completeTask({
      query: stack.query, taskId: a.taskId, owner, state: "completed",
      evidence: JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: [] }),
      leaseToken: started.leaseToken, now: stack.now()
    });
    assert.equal(bypassComplete.ok, false);
    assert.equal(bypassComplete.code, "mission_not_active");
    const httpBypass = await request(stack, tasksToken.token, "POST", "/ax/v1/tasks/" + a.taskId + "/progress", {
      body: { note: "bypass over HTTP", missionId: b.missionId, leaseToken: started.leaseToken }
    });
    assert.equal(httpBypass.status, 409, JSON.stringify(httpBypass.body));
    assert.equal(httpBypass.body.code, "mission_identity_mismatch");
    const historyBlocked = await readTaskHistory({ query: stack.query, taskId: a.taskId });
    assert.equal(historyBlocked.task.mission_id, a.missionId);
    assert.equal(historyBlocked.task.state, "running");

    // 3. A mission identity change between read and write is rejected. The wrapper attempts to
    // reassign the mission after the read and blocks the original mission before the write runs.
    const c = await submit(stack, missions.token, {
      key: "mission181_f01_c", kind: "bridge.probe", commit: commitFor("f01-c")
    });
    const cDelivered = await deliverExpectedTask({ query: stack.query, taskId: c.taskId, owner: "worker.race", leaseMs: 30000, now: stack.now() });
    assert.equal(cDelivered.ok, true);
    const cAcked = await acknowledgeTask({
      query: stack.query, taskId: c.taskId, owner: "worker.race", receipt: cDelivered.receipt,
      leaseMs: 45000, leaseToken: cDelivered.leaseToken, now: stack.now()
    });
    assert.equal(cAcked.ok, true);
    let injected = false;
    let raceError = null;
    const racingQuery = async (sql, params = []) => {
      if (!injected && /UPDATE habitat_ax_task_deliveries SET state = 'running'/.test(sql) && params.includes(c.taskId)) {
        injected = true;
        try {
          await stack.query("UPDATE habitat_ax_task_deliveries SET mission_id = ? WHERE delivery_id = ?", [b.missionId, c.taskId]);
        } catch (error) {
          raceError = error;
        }
        await stack.query("UPDATE habitat_ax_missions SET status = 'blocked', record_json = ? WHERE id = ?", [
          JSON.stringify({ id: c.missionId, status: "blocked", approvals: [] }), c.missionId
        ]);
      }
      return stack.query(sql, params);
    };
    const raced = await acknowledgeExecutionStart({
      query: racingQuery, taskId: c.taskId, owner: "worker.race",
      receipt: cDelivered.receipt, leaseToken: cAcked.leaseToken, now: stack.now()
    });
    assert.equal(injected, true, "the read/write race was injected");
    assert.match(String(raceError?.message || ""), /task_mission_identity_immutable/);
    assert.equal(raced.ok, false);
    assert.equal(raced.code, "mission_not_active");
    const cHistory = await readTaskHistory({ query: stack.query, taskId: c.taskId });
    assert.equal(cHistory.task.mission_id, c.missionId);
    assert.equal(cHistory.task.state, "acknowledged");
    assert.equal(cHistory.attempts.length, 0, "a rejected start creates no execution attempt");

    // 4. Completion fails if the persisted parent mission is no longer eligible.
    assert.equal((await completeTask({
      query: stack.query, taskId: a.taskId, owner, state: "completed",
      evidence: JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: [] }),
      leaseToken: started.leaseToken, now: stack.now()
    })).ok, false);
    const historyAfterRefusal = await readTaskHistory({ query: stack.query, taskId: a.taskId });
    assert.equal(historyAfterRefusal.task.state, "running");
    assert.equal(eventTypes(historyAfterRefusal).includes("completion.recorded"), false);
    assert.equal(historyAfterRefusal.attempts[0].status, "in_flight");

    // 5. The event ledger retains the original immutable mission identity, never mission B.
    for (const event of historyAfterRefusal.events) {
      const detail = detailOf(event);
      if (detail && Object.prototype.hasOwnProperty.call(detail, "missionId")) {
        assert.equal(detail.missionId, a.missionId, "event " + event.event_type + " is attributed to mission A");
      }
    }
    assert.ok(eventTypes(historyAfterRefusal).includes("delivery.receipt_recorded"));
    assert.ok(eventTypes(historyAfterRefusal).includes("execution.started"));
    assert.ok(eventTypes(historyAfterRefusal).includes("progress.reported"));
    const serialisedEvents = JSON.stringify(historyAfterRefusal.events);
    assert.equal(serialisedEvents.includes(b.missionId), false, "mission B never enters mission A's ledger");
  } finally {
    await stack.close();
  }
});

test("mission 181: F-02 blocked tasks require explicit authorized atomic owner recovery", async () => {
  const stack = await createMission179Stack();
  try {
    const tasksToken = await stack.issue(["tasks:write"]);
    const approve = await stack.issue(["missions:approve", "tasks:write"]);
    const task = await runningTask(stack, { key: "mission181_f02_a", owner: "worker.blocked" });
    const blocker = await reportBlocker({
      query: stack.query, taskId: task.taskId, owner: task.owner, note: "owner input needed",
      leaseToken: task.leaseToken, now: stack.now()
    });
    assert.equal(blocker.ok, true, JSON.stringify(blocker));
    assert.equal(blocker.state, "blocked");

    // Progress and completion cannot resume a blocked task.
    const progress = await reportProgress({
      query: stack.query, taskId: task.taskId, owner: task.owner, note: "resume myself",
      leaseToken: task.leaseToken, now: stack.now()
    });
    assert.equal(progress.ok, false);
    assert.equal(progress.code, "blocker_requires_owner_recovery");
    const complete = await completeTask({
      query: stack.query, taskId: task.taskId, owner: task.owner, state: "completed",
      evidence: "{}", leaseToken: task.leaseToken, now: stack.now()
    });
    assert.equal(complete.ok, false);
    assert.equal(complete.code, "blocker_requires_owner_recovery");
    const httpProgress = await request(stack, tasksToken.token, "POST", "/ax/v1/tasks/" + task.taskId + "/progress", {
      body: { note: "resume over HTTP", leaseToken: task.leaseToken }
    });
    assert.equal(httpProgress.status, 409, JSON.stringify(httpProgress.body));
    assert.equal(httpProgress.body.code, "blocker_requires_owner_recovery");
    const httpComplete = await request(stack, tasksToken.token, "POST", "/ax/v1/tasks/" + task.taskId + "/complete", {
      body: { outcome: "completed", evidence: { kind: "bridge.probe", status: "completed", sideEffects: [] }, leaseToken: task.leaseToken }
    });
    assert.equal(httpComplete.status, 409, JSON.stringify(httpComplete.body));
    assert.equal(httpComplete.body.code, "blocker_requires_owner_recovery");

    // Blocking stops renewal and completion immediately.
    const blockedHistory = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    const expiryBefore = blockedHistory.task.lease_expires_at;
    const blockedRenew = await renewLease({
      query: stack.query, taskId: task.taskId, owner: task.owner,
      leaseToken: task.leaseToken, leaseMs: 45000, now: stack.now()
    });
    assert.equal(blockedRenew.ok, false);
    const blockedAgain = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(blockedAgain.task.lease_expires_at, expiryBefore, "renewal never extends a blocked task");

    // Ordinary worker credentials cannot recover.
    const unauthorized = await request(stack, tasksToken.token, "POST", "/ax/v1/tasks/" + task.taskId + "/recover", {
      body: { confirm: "requeue", reason: "worker tries to recover itself" }
    });
    assert.equal(unauthorized.status, 403, JSON.stringify(unauthorized.body));
    // Owner recovery requires the exact confirmation and a reason.
    const noConfirm = await request(stack, approve.token, "POST", "/ax/v1/tasks/" + task.taskId + "/recover", {
      body: { reason: "owner checked it" }
    });
    assert.equal(noConfirm.status, 409);
    assert.equal(noConfirm.body.code, "manual_recovery_confirmation_required");
    const noReason = await request(stack, approve.token, "POST", "/ax/v1/tasks/" + task.taskId + "/recover", {
      body: { confirm: "requeue", reason: " " }
    });
    assert.equal(noReason.status, 409);
    assert.equal(noReason.body.code, "manual_recovery_reason_required");

    const recovered = await request(stack, approve.token, "POST", "/ax/v1/tasks/" + task.taskId + "/recover", {
      body: { confirm: "requeue", reason: "owner verified the blocker" }
    });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(recovered.body.state, "queued");
    assert.equal(recovered.body.manualRecoveries, 1);
    assert.equal(recovered.body.resolvedEscalations.length, 1);
    const historyRecovered = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(historyRecovered.task.state, "queued");
    assert.equal(historyRecovered.escalations.every((item) => item.status === "resolved"), true);
    assert.equal(eventTypes(historyRecovered).filter((type) => type === "manual.recovery").length, 1);

    // Duplicate recovery fails and a stale worker cannot override the newer decision.
    const duplicate = await manualRecoverTask({
      query: stack.query, taskId: task.taskId, actor: "owner.one",
      reason: "duplicate", confirm: "requeue", now: stack.now()
    });
    assert.equal(duplicate.ok, false);
    const staleProgress = await reportProgress({
      query: stack.query, taskId: task.taskId, owner: task.owner, note: "stale resume",
      leaseToken: task.leaseToken, now: stack.now()
    });
    assert.equal(staleProgress.ok, false);
    const staleComplete = await completeTask({
      query: stack.query, taskId: task.taskId, owner: task.owner, state: "completed",
      evidence: "{}", leaseToken: task.leaseToken, now: stack.now()
    });
    assert.equal(staleComplete.ok, false);
    assert.equal((await readTaskHistory({ query: stack.query, taskId: task.taskId })).task.state, "queued");

    // Concurrent recovery attempts: one compare-and-swap winner, one refusal, one event.
    const concurrent = await runningTask(stack, { key: "mission181_f02_b", owner: "worker.concurrent" });
    const blockedConcurrent = await reportBlocker({
      query: stack.query, taskId: concurrent.taskId, owner: concurrent.owner,
      note: "concurrent recovery", leaseToken: concurrent.leaseToken, now: stack.now()
    });
    assert.equal(blockedConcurrent.ok, true);
    const results = await Promise.all([
      manualRecoverTask({
        query: stack.query, taskId: concurrent.taskId, actor: "owner.a",
        reason: "race recovery a", confirm: "requeue", now: stack.now()
      }),
      manualRecoverTask({
        query: stack.query, taskId: concurrent.taskId, actor: "owner.b",
        reason: "race recovery b", confirm: "requeue", now: stack.now()
      })
    ]);
    assert.equal(results.filter((item) => item.ok).length, 1, "exactly one concurrent recovery wins");
    assert.equal(results.filter((item) => !item.ok).length, 1);
    const concurrentHistory = await readTaskHistory({ query: stack.query, taskId: concurrent.taskId });
    assert.equal(concurrentHistory.task.state, "queued");
    assert.equal(concurrentHistory.lifecycle.manual_recoveries, 1);
    assert.equal(eventTypes(concurrentHistory).filter((type) => type === "manual.recovery").length, 1);
  } finally {
    await stack.close();
  }
});

test("mission 181: F-05 accepted ci.status tasks park durably with a specific reason and stay discoverable", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const tasks = await stack.issue(["tasks:write"]);
    const task = await submit(stack, missions.token, {
      key: "mission181_f05", kind: "ci.status", commit: commitFor("f05-ci")
    });

    const queuedView = await request(stack, tasks.token, "GET", "/ax/v1/tasks?state=queued");
    assert.equal(queuedView.status, 200, JSON.stringify(queuedView.body));
    assert.ok(queuedView.body.tasks.some((row) => row.delivery_id === task.taskId), "accepted task is discoverable");

    const worker = createHttpBridgeWorker({
      baseUrl: stack.base, token: tasks.token, workerId: "worker.ci.status",
      adapter: createProbeAdapter({ simulated: true, now: stack.iso }), now: stack.iso
    });
    const result = await worker.runOnce({ taskId: task.taskId });
    assert.equal(result.ok, false);
    assert.equal(result.status, "blocked");
    assert.equal(result.code, "execution_adapter_unavailable");
    assert.equal(result.reason, "unsupported_task_kind");

    const history = await request(stack, tasks.token, "GET", "/ax/v1/tasks/" + task.taskId + "/history");
    assert.equal(history.status, 200, JSON.stringify(history.body));
    assert.equal(history.body.task.state, "blocked");
    assert.match(history.body.task.last_error, /^execution_adapter_unavailable:unsupported_task_kind/);
    assert.equal(history.body.lifecycle.receipt_recorded, true);
    assert.equal(history.body.attempts.length, 0, "no execution started, so no probe execution receipt exists");
    assert.equal(eventTypes(history.body).includes("execution.started"), false);
    assert.equal(eventTypes(history.body).includes("completion.recorded"), false);
    assert.equal(history.body.escalations.length, 1);
    assert.equal(history.body.escalations[0].status, "open");
    assert.equal(history.body.escalations[0].reason, "execution_adapter_unavailable");
    assert.equal(history.body.escalations[0].mission_id, task.missionId);
    const blockerEvent = history.body.events.find((event) => event.event_type === "blocker.reported");
    assert.equal(detailOf(blockerEvent)?.reason, "execution_adapter_unavailable");
    assert.equal(detailOf(blockerEvent)?.missionId, task.missionId);

    const blockedView = await request(stack, tasks.token, "GET", "/ax/v1/tasks?state=blocked");
    assert.equal(blockedView.status, 200);
    assert.ok(blockedView.body.tasks.some((row) => row.delivery_id === task.taskId));
    const single = await request(stack, tasks.token, "GET", "/ax/v1/tasks/" + task.taskId);
    assert.equal(single.status, 200);
    assert.equal(single.body.task.state, "blocked");

    // Legacy claim paths stay fail-closed; they do not execute or silently drop the task.
    for (const suffix of ["claim", "claim-expected"]) {
      const legacy = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + task.taskId + "/" + suffix, { body: {} });
      assert.equal(legacy.status, 409, JSON.stringify(legacy.body));
      assert.equal(legacy.body.code, "delivery_lifecycle_required");
    }
    const legacyNext = await request(stack, tasks.token, "POST", "/ax/v1/tasks/claim-next", { body: {} });
    assert.equal(legacyNext.status, 404);
    assert.equal(legacyNext.body.code, "delivery_lifecycle_required");
    const complete = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + task.taskId + "/complete", {
      body: { outcome: "completed", evidence: { kind: "ci.status", status: "success" } }
    });
    assert.equal(complete.status >= 400, true);
    assert.equal((await readTaskHistory({ query: stack.query, taskId: task.taskId })).task.state, "blocked");

    // Sweeping long after expiry does not silently time out or retry a blocked task.
    stack.advance(3_600_000);
    const swept = await sweepExpiredLeases({ query: stack.query, now: stack.now(), maxAttempts: 3, backoffMs: 30000, limit: 50 });
    assert.equal(swept.ok, true, JSON.stringify(swept));
    assert.equal(swept.deliveryTimedOut.includes(task.taskId), false);
    const after = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(after.task.state, "blocked");
    assert.equal(after.escalations.length, 1);
    assert.equal(after.escalations[0].status, "open");
  } finally {
    await stack.close();
  }
});

test("mission 181: F-06 missing mission rows fail closed at every lifecycle endpoint and in the sweeper", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const tasks = await stack.issue(["tasks:write"]);
    const approve = await stack.issue(["missions:approve", "tasks:write"]);

    // Orphan queued task: deliver, acknowledge and start fail closed with controlled errors.
    const orphan = await submit(stack, missions.token, {
      key: "mission181_f06_orphan", kind: "bridge.probe", commit: commitFor("f06-orphan")
    });
    await stack.query("DELETE FROM habitat_ax_missions WHERE id = ?", [orphan.missionId]);
    const orphanDeliver = await deliverExpectedTask({ query: stack.query, taskId: orphan.taskId, owner: "worker.orphan", now: stack.now() });
    assert.equal(orphanDeliver.ok, false);
    assert.equal(orphanDeliver.code, "mission_not_found");
    const orphanDeliverHttp = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + orphan.taskId + "/deliver", { body: {} });
    assert.equal(orphanDeliverHttp.status, 404, JSON.stringify(orphanDeliverHttp.body));
    assert.equal(orphanDeliverHttp.body.code, "mission_not_found");
    const orphanAck = await acknowledgeTask({
      query: stack.query, taskId: orphan.taskId, owner: "worker.orphan", receipt: "rcpt_missing", now: stack.now()
    });
    assert.equal(orphanAck.ok, false);
    assert.equal(orphanAck.code, "mission_not_found");
    const orphanAckHttp = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + orphan.taskId + "/acknowledge", {
      body: { receipt: "rcpt_missing" }
    });
    assert.equal(orphanAckHttp.status, 404, JSON.stringify(orphanAckHttp.body));
    assert.equal(orphanAckHttp.body.code, "mission_not_found");
    const orphanStart = await startTask({ query: stack.query, taskId: orphan.taskId, owner: "worker.orphan", now: stack.now() });
    assert.equal(orphanStart.ok, false);
    assert.equal(orphanStart.code, "mission_not_found");
    const orphanStartHttp = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + orphan.taskId + "/start", { body: {} });
    assert.equal(orphanStartHttp.status >= 400, true);
    assert.equal(orphanStartHttp.body.code, "mission_not_found");
    const orphanProgress = await reportProgress({
      query: stack.query, taskId: orphan.taskId, owner: "worker.orphan", note: "orphan write", now: stack.now()
    });
    assert.equal(orphanProgress.ok, false);
    assert.equal(orphanProgress.code, "mission_not_found");

    // Task delivered before the mission disappears: execution-start and park fail closed.
    const disappearing = await submit(stack, missions.token, {
      key: "mission181_f06_ackstart", kind: "bridge.probe", commit: commitFor("f06-ackstart")
    });
    const delivered = await deliverExpectedTask({
      query: stack.query, taskId: disappearing.taskId, owner: "worker.gone", leaseMs: 30000, now: stack.now()
    });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    await stack.query("DELETE FROM habitat_ax_missions WHERE id = ?", [disappearing.missionId]);
    const missingAckStart = await acknowledgeExecutionStart({
      query: stack.query, taskId: disappearing.taskId, owner: "worker.gone",
      receipt: delivered.receipt, leaseToken: delivered.leaseToken, now: stack.now()
    });
    assert.equal(missingAckStart.ok, false);
    assert.equal(missingAckStart.code, "mission_not_found");
    const missingAckStartHttp = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + disappearing.taskId + "/acknowledge-start", {
      body: { receipt: delivered.receipt, leaseToken: delivered.leaseToken }
    });
    assert.equal(missingAckStartHttp.status, 404, JSON.stringify(missingAckStartHttp.body));
    assert.equal(missingAckStartHttp.body.code, "mission_not_found");
    const missingPark = await parkUndeliverableTask({
      query: stack.query, taskId: disappearing.taskId, owner: "worker.gone",
      receipt: delivered.receipt, reason: "unsupported_task_kind", now: stack.now()
    });
    assert.equal(missingPark.ok, false);
    assert.equal(missingPark.code, "mission_not_found");
    const missingParkHttp = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + disappearing.taskId + "/adapter-unavailable", {
      body: { receipt: delivered.receipt, reason: "unsupported_task_kind" }
    });
    assert.equal(missingParkHttp.status, 404, JSON.stringify(missingParkHttp.body));
    assert.equal(missingParkHttp.body.code, "mission_not_found");

    // Running task whose mission is deleted: every mutation fails, no completion evidence exists.
    const running = await runningTask(stack, { key: "mission181_f06_running", owner: "worker.running" });
    await stack.query("DELETE FROM habitat_ax_missions WHERE id = ?", [running.missionId]);
    const missingProgress = await reportProgress({
      query: stack.query, taskId: running.taskId, owner: running.owner, note: "after delete",
      leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(missingProgress.ok, false);
    assert.equal(missingProgress.code, "mission_not_found");
    const missingProgressHttp = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + running.taskId + "/progress", {
      body: { note: "after delete over HTTP" }
    });
    assert.equal(missingProgressHttp.status, 404, JSON.stringify(missingProgressHttp.body));
    assert.equal(missingProgressHttp.body.code, "mission_not_found");
    const missingRenew = await renewLease({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      leaseToken: running.leaseToken, leaseMs: 45000, now: stack.now()
    });
    assert.equal(missingRenew.ok, false);
    assert.equal(missingRenew.code, "mission_not_found");
    const missingRenewHttp = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + running.taskId + "/renew", {
      body: { leaseToken: running.leaseToken, leaseMs: 45000 }
    });
    assert.equal(missingRenewHttp.status, 404, JSON.stringify(missingRenewHttp.body));
    assert.equal(missingRenewHttp.body.code, "mission_not_found");
    const missingComplete = await completeTask({
      query: stack.query, taskId: running.taskId, owner: running.owner, state: "completed",
      evidence: JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: [] }),
      leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(missingComplete.ok, false);
    assert.equal(missingComplete.code, "mission_not_found");
    const missingCompleteHttp = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + running.taskId + "/complete", {
      body: { outcome: "completed", evidence: { kind: "bridge.probe", status: "completed", sideEffects: [] } }
    });
    assert.equal(missingCompleteHttp.status, 409, JSON.stringify(missingCompleteHttp.body));
    assert.equal(missingCompleteHttp.body.code, "mission_not_found");
    assert.equal(missingCompleteHttp.body.retryable, false);
    const missingVerify = await verifyTaskLease({
      query: stack.query, taskId: running.taskId, owner: running.owner, leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(missingVerify.ok, false);
    assert.equal(missingVerify.code, "mission_not_found");
    const missingUncertain = await reportExecutionUncertain({
      query: stack.query, taskId: running.taskId, owner: running.owner, note: "orphan uncertain",
      leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(missingUncertain.ok, false);
    assert.equal(missingUncertain.code, "mission_not_found");
    const missingUncertainHttp = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + running.taskId + "/uncertain", {
      body: { reason: "orphan uncertain", leaseToken: running.leaseToken }
    });
    assert.equal(missingUncertainHttp.status, 404, JSON.stringify(missingUncertainHttp.body));
    assert.equal(missingUncertainHttp.body.code, "mission_not_found");

    // Blocked task whose mission is deleted: owner recovery also fails closed.
    const blockedTask = await runningTask(stack, { key: "mission181_f06_recover", owner: "worker.recover" });
    assert.equal((await reportBlocker({
      query: stack.query, taskId: blockedTask.taskId, owner: blockedTask.owner,
      note: "blocked before delete", leaseToken: blockedTask.leaseToken, now: stack.now()
    })).ok, true);
    await stack.query("DELETE FROM habitat_ax_missions WHERE id = ?", [blockedTask.missionId]);
    const missingRecover = await manualRecoverTask({
      query: stack.query, taskId: blockedTask.taskId, actor: "owner.test",
      reason: "mission was deleted", confirm: "requeue", now: stack.now()
    });
    assert.equal(missingRecover.ok, false);
    assert.equal(missingRecover.code, "mission_not_found");
    const missingRecoverHttp = await request(stack, approve.token, "POST", "/ax/v1/tasks/" + blockedTask.taskId + "/recover", {
      body: { confirm: "requeue", reason: "mission was deleted" }
    });
    assert.equal(missingRecoverHttp.status, 404, JSON.stringify(missingRecoverHttp.body));
    assert.equal(missingRecoverHttp.body.code, "mission_not_found");

    // Sweeper closes expired running work whose mission disappeared and escalates it.
    const sweptOrphan = await runningTask(stack, { key: "mission181_f06_sweep", owner: "worker.sweep" });
    await stack.query("DELETE FROM habitat_ax_missions WHERE id = ?", [sweptOrphan.missionId]);
    stack.advance(46000);
    const swept = await sweepExpiredLeases({ query: stack.query, now: stack.now(), maxAttempts: 3, backoffMs: 30000, limit: 50 });
    assert.equal(swept.ok, true, JSON.stringify(swept));
    assert.ok(swept.timedOutInactive.includes(sweptOrphan.taskId), JSON.stringify(swept));
    const sweptHistory = await readTaskHistory({ query: stack.query, taskId: sweptOrphan.taskId });
    assert.equal(sweptHistory.task.state, "timed_out");
    assert.equal(sweptHistory.task.last_error, "mission_not_active");
    assert.equal(sweptHistory.lifecycle.timeout_reason, "mission_not_active");
    assert.equal(sweptHistory.attempts[0].status, "uncertain");
    assert.equal(sweptHistory.escalations.length, 1);
    assert.equal(sweptHistory.escalations[0].status, "open");
    assert.equal(sweptHistory.escalations[0].reason, "mission_not_active");
    assert.equal(eventTypes(sweptHistory).includes("completion.recorded"), false);

    // No orphan transition produced completion evidence.
    for (const id of [orphan.taskId, disappearing.taskId, running.taskId, blockedTask.taskId]) {
      const history = await readTaskHistory({ query: stack.query, taskId: id });
      assert.equal(history.task.state === "completed", false);
      assert.equal(eventTypes(history).includes("completion.recorded"), false);
      assert.deepEqual(history.attempts.filter((attempt) => attempt.status === "succeeded"), []);
    }
  } finally {
    await stack.close();
  }
});

test("mission 181: F-07 lifecycle state, receipt, metadata and event roll back atomically on injected faults", async () => {
  const stack = await createMission179Stack();
  const tempTrigger = async (name, sql, body) => {
    stack.db.exec(sql);
    try {
      return await body();
    } finally {
      stack.db.exec("DROP TRIGGER IF EXISTS temp." + name);
    }
  };
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);

    // Delivery metadata update boundary: lifecycle update fails; no state, metadata, lease or event remains.
    const metaTask = await submit(stack, missions.token, {
      key: "mission181_f07_delivery_meta", kind: "bridge.probe", commit: commitFor("f07-delivery-meta")
    });
    const beforeMeta = await stack.query(
      "SELECT lease_token, fencing_version FROM habitat_ax_task_leases WHERE delivery_id = ?", [metaTask.taskId]
    );
    const metaEventsBefore = (await readTaskHistory({ query: stack.query, taskId: metaTask.taskId })).events.length;
    const failedMeta = await tempTrigger(
      "fail_delivery_lifecycle_meta",
      "CREATE TEMP TRIGGER fail_delivery_lifecycle_meta BEFORE UPDATE ON habitat_ax_task_lifecycle " +
        "WHEN NEW.delivery_id = '" + metaTask.taskId + "' BEGIN SELECT RAISE(ABORT, 'injected_lifecycle_failure'); END;",
      () => deliverExpectedTask({ query: stack.query, taskId: metaTask.taskId, owner: "worker.f07", now: stack.now() })
    );
    assert.equal(failedMeta.ok, false);
    let row = await readTaskHistory({ query: stack.query, taskId: metaTask.taskId });
    assert.equal(row.task.state, "queued");
    assert.equal(row.lifecycle, null, "rolled back lifecycle insert and metadata");
    assert.equal(row.events.length, metaEventsBefore, "no delivery event was appended");
    assert.equal(row.attempts.length, 0);
    const metaLease = await stack.query(
      "SELECT lease_token, fencing_version FROM habitat_ax_task_leases WHERE delivery_id = ?", [metaTask.taskId]
    );
    assert.equal(metaLease[0].fencing_version, beforeMeta[0].fencing_version);
    assert.equal(metaLease[0].lease_token, beforeMeta[0].lease_token);
    const metaRetry = await deliverExpectedTask({ query: stack.query, taskId: metaTask.taskId, owner: "worker.f07", now: stack.now() });
    assert.equal(metaRetry.ok, true, JSON.stringify(metaRetry));
    row = await readTaskHistory({ query: stack.query, taskId: metaTask.taskId });
    assert.equal(row.task.state, "delivered");
    assert.equal(row.lifecycle.delivery_attempts, 1);
    assert.equal(eventTypes(row).filter((type) => type === "delivery.receipt_recorded").length, 1);

    // Delivery event boundary: trigger aborts after state/metadata writes; whole statement rolls back.
    const deliveryTask = await submit(stack, missions.token, {
      key: "mission181_f07_delivery_event", kind: "bridge.probe", commit: commitFor("f07-delivery-event")
    });
    const deliveryEventsBefore = (await readTaskHistory({ query: stack.query, taskId: deliveryTask.taskId })).events.length;
    const failedDelivery = await tempTrigger(
      "fail_delivery_event",
      "CREATE TEMP TRIGGER fail_delivery_event BEFORE INSERT ON habitat_ax_task_lifecycle_events " +
        "WHEN NEW.delivery_id = '" + deliveryTask.taskId + "' AND NEW.event_type = 'delivery.receipt_recorded' " +
        "BEGIN SELECT RAISE(ABORT, 'injected_event_failure'); END;",
      () => deliverExpectedTask({ query: stack.query, taskId: deliveryTask.taskId, owner: "worker.f07", now: stack.now() })
    );
    assert.equal(failedDelivery.ok, false);
    row = await readTaskHistory({ query: stack.query, taskId: deliveryTask.taskId });
    assert.equal(row.task.state, "queued");
    assert.equal(row.lifecycle, null);
    assert.equal(row.events.length, deliveryEventsBefore);
    assert.equal((await stack.query("SELECT fencing_version FROM habitat_ax_task_leases WHERE delivery_id = ?", [deliveryTask.taskId]))[0].fencing_version, 0);
    const deliveryRetry = await deliverExpectedTask({ query: stack.query, taskId: deliveryTask.taskId, owner: "worker.f07", now: stack.now() });
    assert.equal(deliveryRetry.ok, true, JSON.stringify(deliveryRetry));

    // Acknowledge event boundary.
    const ackBefore = await readTaskHistory({ query: stack.query, taskId: deliveryTask.taskId });
    const ackFenceBefore = (await stack.query("SELECT fencing_version FROM habitat_ax_task_leases WHERE delivery_id = ?", [deliveryTask.taskId]))[0].fencing_version;
    const failedAck = await tempTrigger(
      "fail_ack_event",
      "CREATE TEMP TRIGGER fail_ack_event BEFORE INSERT ON habitat_ax_task_lifecycle_events " +
        "WHEN NEW.delivery_id = '" + deliveryTask.taskId + "' AND NEW.event_type = 'receipt.acknowledged' " +
        "BEGIN SELECT RAISE(ABORT, 'injected_event_failure'); END;",
      () => acknowledgeTask({
        query: stack.query, taskId: deliveryTask.taskId, owner: "worker.f07",
        receipt: deliveryRetry.receipt, leaseMs: 45000, leaseToken: deliveryRetry.leaseToken, now: stack.now()
      })
    );
    assert.equal(failedAck.ok, false);
    row = await readTaskHistory({ query: stack.query, taskId: deliveryTask.taskId });
    assert.equal(row.task.state, "delivered");
    assert.equal(row.lifecycle.acknowledged_at, null);
    assert.equal(row.lifecycle.updated_at, ackBefore.lifecycle.updated_at);
    assert.equal(eventTypes(row).includes("receipt.acknowledged"), false);
    assert.equal((await stack.query("SELECT fencing_version FROM habitat_ax_task_leases WHERE delivery_id = ?", [deliveryTask.taskId]))[0].fencing_version, ackFenceBefore);
    const ackRetry = await acknowledgeTask({
      query: stack.query, taskId: deliveryTask.taskId, owner: "worker.f07",
      receipt: deliveryRetry.receipt, leaseMs: 45000, leaseToken: deliveryRetry.leaseToken, now: stack.now()
    });
    assert.equal(ackRetry.ok, true, JSON.stringify(ackRetry));

    // Execution-start event boundary: no attempt, no started metadata, no event.
    const startFenceBefore = (await stack.query("SELECT fencing_version FROM habitat_ax_task_leases WHERE delivery_id = ?", [deliveryTask.taskId]))[0].fencing_version;
    const failedStart = await tempTrigger(
      "fail_start_event",
      "CREATE TEMP TRIGGER fail_start_event BEFORE INSERT ON habitat_ax_task_lifecycle_events " +
        "WHEN NEW.delivery_id = '" + deliveryTask.taskId + "' AND NEW.event_type = 'execution.started' " +
        "BEGIN SELECT RAISE(ABORT, 'injected_event_failure'); END;",
      () => acknowledgeExecutionStart({
        query: stack.query, taskId: deliveryTask.taskId, owner: "worker.f07",
        receipt: deliveryRetry.receipt, leaseToken: ackRetry.leaseToken, now: stack.now()
      })
    );
    assert.equal(failedStart.ok, false);
    row = await readTaskHistory({ query: stack.query, taskId: deliveryTask.taskId });
    assert.equal(row.task.state, "acknowledged");
    assert.equal(row.lifecycle.started_at, null);
    assert.equal(row.attempts.length, 0);
    assert.equal(eventTypes(row).includes("execution.started"), false);
    assert.equal((await stack.query("SELECT fencing_version FROM habitat_ax_task_leases WHERE delivery_id = ?", [deliveryTask.taskId]))[0].fencing_version, startFenceBefore);
    const startRetry = await acknowledgeExecutionStart({
      query: stack.query, taskId: deliveryTask.taskId, owner: "worker.f07",
      receipt: deliveryRetry.receipt, leaseToken: ackRetry.leaseToken, now: stack.now()
    });
    assert.equal(startRetry.ok, true, JSON.stringify(startRetry));
    row = await readTaskHistory({ query: stack.query, taskId: deliveryTask.taskId });
    assert.equal(row.attempts.length, 1);
    assert.equal(row.attempts[0].status, "in_flight");

    // Progress event and lifecycle metadata boundaries.
    stack.advance(1000);
    const progressBefore = await readTaskHistory({ query: stack.query, taskId: deliveryTask.taskId });
    const progressFenceBefore = (await stack.query("SELECT fencing_version FROM habitat_ax_task_leases WHERE delivery_id = ?", [deliveryTask.taskId]))[0].fencing_version;
    const failedProgressEvent = await tempTrigger(
      "fail_progress_event",
      "CREATE TEMP TRIGGER fail_progress_event BEFORE INSERT ON habitat_ax_task_lifecycle_events " +
        "WHEN NEW.delivery_id = '" + deliveryTask.taskId + "' AND NEW.event_type = 'progress.reported' " +
        "BEGIN SELECT RAISE(ABORT, 'injected_event_failure'); END;",
      () => reportProgress({
        query: stack.query, taskId: deliveryTask.taskId, owner: "worker.f07", note: "must roll back",
        leaseToken: startRetry.leaseToken, now: stack.now()
      })
    );
    assert.equal(failedProgressEvent.ok, false);
    row = await readTaskHistory({ query: stack.query, taskId: deliveryTask.taskId });
    assert.equal(row.task.last_error, progressBefore.task.last_error);
    assert.equal(row.task.updated_at, progressBefore.task.updated_at);
    assert.equal(row.lifecycle.updated_at, progressBefore.lifecycle.updated_at);
    assert.equal(eventTypes(row).includes("progress.reported"), false);
    assert.equal((await stack.query("SELECT fencing_version FROM habitat_ax_task_leases WHERE delivery_id = ?", [deliveryTask.taskId]))[0].fencing_version, progressFenceBefore);
    const failedProgressMeta = await tempTrigger(
      "fail_progress_meta",
      "CREATE TEMP TRIGGER fail_progress_meta BEFORE UPDATE ON habitat_ax_task_lifecycle " +
        "WHEN NEW.delivery_id = '" + deliveryTask.taskId + "' BEGIN SELECT RAISE(ABORT, 'injected_lifecycle_failure'); END;",
      () => reportProgress({
        query: stack.query, taskId: deliveryTask.taskId, owner: "worker.f07", note: "meta must roll back",
        leaseToken: startRetry.leaseToken, now: stack.now()
      })
    );
    assert.equal(failedProgressMeta.ok, false);
    row = await readTaskHistory({ query: stack.query, taskId: deliveryTask.taskId });
    assert.equal(row.task.last_error, progressBefore.task.last_error);
    assert.equal(eventTypes(row).includes("progress.reported"), false);
    const progressRetry = await reportProgress({
      query: stack.query, taskId: deliveryTask.taskId, owner: "worker.f07", note: "progress committed once",
      leaseToken: startRetry.leaseToken, now: stack.now()
    });
    assert.equal(progressRetry.ok, true, JSON.stringify(progressRetry));
    row = await readTaskHistory({ query: stack.query, taskId: deliveryTask.taskId });
    assert.equal(row.task.last_error, "progress committed once");
    assert.equal(eventTypes(row).filter((type) => type === "progress.reported").length, 1);

    // Completion event boundary: state, finish metadata, attempt result and event all roll back.
    stack.advance(1000);
    const evidence = JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: [] });
    const failedComplete = await tempTrigger(
      "fail_completion_event",
      "CREATE TEMP TRIGGER fail_completion_event BEFORE INSERT ON habitat_ax_task_lifecycle_events " +
        "WHEN NEW.delivery_id = '" + deliveryTask.taskId + "' AND NEW.event_type = 'completion.recorded' " +
        "BEGIN SELECT RAISE(ABORT, 'injected_event_failure'); END;",
      () => completeTask({
        query: stack.query, taskId: deliveryTask.taskId, owner: "worker.f07", state: "completed",
        evidence, leaseToken: startRetry.leaseToken, now: stack.now()
      })
    );
    assert.equal(failedComplete.ok, false);
    row = await readTaskHistory({ query: stack.query, taskId: deliveryTask.taskId });
    assert.equal(row.task.state, "running");
    assert.equal(row.task.evidence, undefined);
    assert.equal(row.lifecycle.finished_at, null);
    assert.equal(row.attempts[0].status, "in_flight");
    assert.equal(row.attempts[0].evidence, null);
    assert.equal(eventTypes(row).includes("completion.recorded"), false);

    // Completion lifecycle metadata boundary: same rollback, then retry commits exactly once.
    const failedCompleteMeta = await tempTrigger(
      "fail_completion_meta",
      "CREATE TEMP TRIGGER fail_completion_meta BEFORE UPDATE ON habitat_ax_task_lifecycle " +
        "WHEN NEW.delivery_id = '" + deliveryTask.taskId + "' BEGIN SELECT RAISE(ABORT, 'injected_lifecycle_failure'); END;",
      () => completeTask({
        query: stack.query, taskId: deliveryTask.taskId, owner: "worker.f07", state: "completed",
        evidence, leaseToken: startRetry.leaseToken, now: stack.now()
      })
    );
    assert.equal(failedCompleteMeta.ok, false);
    row = await readTaskHistory({ query: stack.query, taskId: deliveryTask.taskId });
    assert.equal(row.task.state, "running");
    assert.equal(row.lifecycle.finished_at, null);
    assert.equal(row.attempts[0].status, "in_flight");
    assert.equal(eventTypes(row).includes("completion.recorded"), false);

    const completionRetry = await completeTask({
      query: stack.query, taskId: deliveryTask.taskId, owner: "worker.f07", state: "completed",
      evidence, leaseToken: startRetry.leaseToken, now: stack.now()
    });
    assert.equal(completionRetry.ok, true, JSON.stringify(completionRetry));
    row = await readTaskHistory({ query: stack.query, taskId: deliveryTask.taskId });
    assert.equal(row.task.state, "completed");
    assert.equal(row.attempts.length, 1);
    assert.equal(row.attempts[0].status, "succeeded");
    assert.equal(row.lifecycle.finished_at !== null, true);
    assert.equal(eventTypes(row).filter((type) => type === "completion.recorded").length, 1);
    await assert.rejects(
      () => stack.query("UPDATE habitat_ax_task_lifecycle_events SET detail = 'tampered' WHERE delivery_id = ?", [deliveryTask.taskId]),
      /append_only/i
    );
  } finally {
    await stack.close();
  }
});

test("mission 181: F-08 migration 0039 is registered, ordered behind 0038 prerequisites and rollback-safe", () => {
  const files = migrationFiles(process.cwd());
  assert.ok(files.includes("0038_ax_execution_bridge.sql"));
  assert.ok(files.includes("0039_ax_execution_bridge_hardening.sql"));
  const prefixes = files.map((name) => name.slice(0, 4));
  assert.equal(new Set(prefixes).size, prefixes.length, "no duplicate migration prefix in this tree");
  assert.equal(prefixes.includes("0036"), true);

  const req38 = MIGRATION_REQUIRES["0038_ax_execution_bridge.sql"];
  assert.ok(req38.tables.includes("habitat_ax_task_deliveries"));
  assert.ok(req38.tables.includes("habitat_ax_lease_clock"), "0038 requires the 0036 trusted clock table");
  assert.ok(req38.tables.includes("habitat_ax_ack_reconciliations"), "0038 requires the 0037 reconciliation table");
  assert.ok(req38.indexes.includes("habitat_ax_ack_reconciliations_delivery"));
  const req39 = MIGRATION_REQUIRES["0039_ax_execution_bridge_hardening.sql"];
  assert.ok(req39.tables.includes("habitat_ax_task_lifecycle"));
  assert.ok(req39.tables.includes("habitat_ax_task_lifecycle_events"));
  assert.ok(req39.tables.includes("habitat_ax_task_escalations"));
  assert.ok(req39.tables.includes("habitat_ax_task_deliveries"));
  assert.deepEqual(MIGRATION_CREATES["0039_ax_execution_bridge_hardening.sql"].tables, [...BRIDGE_HARDENING_TABLES].reverse());
  assert.ok(EXPECTED_TABLES.includes("habitat_ax_task_leases"));
  assert.ok(EXPECTED_TABLES.includes("habitat_ax_task_execution_attempts"));
  assert.ok(EXPECTED_INDEXES.includes("habitat_ax_task_execution_attempts_delivery"));
  assert.ok(BRIDGE_HARDENING_INDEXES.includes("habitat_ax_task_execution_attempts_delivery"));

  const sql = readFileSync(new URL("../migrations/0039_ax_execution_bridge_hardening.sql", import.meta.url), "utf8");
  for (const trigger of BRIDGE_HARDENING_TRIGGERS) {
    assert.ok(sql.includes("CREATE TRIGGER IF NOT EXISTS " + trigger), "0039 creates " + trigger);
  }
  const drops = bridgeHardeningRollbackStatements();
  for (const trigger of BRIDGE_HARDENING_TRIGGERS) {
    assert.ok(drops.includes("DROP TRIGGER IF EXISTS " + trigger), "rollback drops " + trigger);
  }
  for (const table of BRIDGE_HARDENING_TABLES) {
    assert.ok(drops.includes("DROP TABLE IF EXISTS " + table), "rollback drops " + table);
  }

  const workflow = readFileSync(new URL("../.github/workflows/staging-migrate.yml", import.meta.url), "utf8");
  const exactScope = "0034_ax_acceptance_claims.sql,0035_ax_tick_run_capabilities.sql,0036_ax_lease_clock.sql,0037_ax_ack_reconciliations.sql,0038_ax_execution_bridge.sql,0039_ax_execution_bridge_hardening.sql,0040_ax_execution_bridge_escalation.sql,0041_ax_task_recoveries.sql";
  assert.ok(workflow.includes("SCOPE_EXPECT: \"" + exactScope + "\""));
  assert.ok(workflow.includes("STAGING_MIGRATE_EXPECT: \"" + exactScope + "\""));
  assert.equal(/STAGING_MIGRATE_FROM: "0038"/.test(workflow), false, "no stale 0038-only dispatch path");
});
