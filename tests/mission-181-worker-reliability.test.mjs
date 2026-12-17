import test from "node:test";
import assert from "node:assert/strict";

import {
  acknowledgeExecutionStart,
  acknowledgeTask,
  deliverExpectedTask,
  manualRecoverTask,
  readTaskHistory,
  renewLease,
  reportBlocker
} from "../ax-execution-bridge.mjs";
import { completeTask, readTask, startTask, sweepExpiredLeases } from "../ax-task-deliveries.mjs";
import { createBridgeWorker, createHttpBridgeWorker, createProbeAdapter } from "../ax-bridge-worker.mjs";
import {
  commitFor, createMission179Stack, request, runningTask, submit
} from "./helpers/mission-181-stack.mjs";

const NOW = Date.parse("2026-12-11T12:00:00.000Z");

function eventTypes(history) {
  return history.events.map((event) => event.event_type);
}

function eventCount(history, type) {
  return eventTypes(history).filter((item) => item === type).length;
}

test("mission 181: F-03 HTTP worker renews a live lease past 45 seconds with server-authoritative fencing", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const tasks = await stack.issue(["tasks:write"]);
    const task = await submit(stack, missions.token, {
      key: "mission181_f03_long", kind: "bridge.probe", commit: commitFor("f03-long")
    });
    const beats = [];
    let timerStopped = false;
    let workMs = 0;
    let firstRenew = null;
    let secondRenew = null;
    const probe = createProbeAdapter({ simulated: true, now: stack.iso });
    const adapter = {
      ...probe,
      async execute(args) {
        assert.equal(args.context.idempotencyKey, "ax-task-" + task.taskId);
        assert.equal(args.context.executionAttempt?.attemptNo, 1);
        assert.equal(typeof args.context.leaseToken, "string");
        const initial = await args.assertLeaseLive();
        assert.equal(initial.ok, true, JSON.stringify(initial));
        assert.equal(beats.length, 1, "the renewal beat was scheduled after execution start");

        // 30 seconds of work and a renewal: still inside the original 45-second acknowledgement lease.
        stack.advance(30000);
        workMs += 30000;
        firstRenew = await beats[0]();
        assert.equal(firstRenew.ok, true, JSON.stringify(firstRenew));
        assert.equal(firstRenew.serverTime, new Date(NOW + 30000).toISOString());
        assert.ok(firstRenew.fencingVersion > 0);
        assert.equal(args.signal.aborted, false);

        // Another 30 seconds: total work is 60 seconds, beyond the former 45-second boundary.
        stack.advance(30000);
        workMs += 30000;
        const mid = await args.assertLeaseLive();
        assert.equal(mid.ok, true, JSON.stringify(mid));
        secondRenew = await beats[0]();
        assert.equal(secondRenew.ok, true, JSON.stringify(secondRenew));
        assert.equal(secondRenew.serverTime, new Date(NOW + 60000).toISOString());
        assert.ok(secondRenew.fencingVersion > firstRenew.fencingVersion, "fencing version advances on renewal");
        const finalCheck = await args.assertLeaseLive();
        assert.equal(finalCheck.ok, true, JSON.stringify(finalCheck));
        return {
          ok: true,
          evidence: { kind: "bridge.probe", status: "completed", sideEffects: [], simulated: true, workMs }
        };
      }
    };
    const worker = createHttpBridgeWorker({
      baseUrl: stack.base, token: tasks.token, workerId: "worker.renew.long", adapter,
      now: stack.iso, leaseMs: 30000, ackLeaseMs: 45000, renewEveryMs: 15000,
      scheduleRenewal: (beat) => {
        beats.push(beat);
        return () => { timerStopped = true; };
      }
    });
    const result = await worker.runOnce({ taskId: task.taskId });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.status, "completed");
    assert.equal(result.evidence.workMs, 60000);
    assert.equal(workMs, 60000);
    assert.equal(timerStopped, true, "the renewal timer stops at completion");
    assert.equal(firstRenew.leaseToken, secondRenew.leaseToken, "the fencing token stays stable across renewal");

    const history = await request(stack, tasks.token, "GET", "/ax/v1/tasks/" + task.taskId + "/history");
    assert.equal(history.status, 200, JSON.stringify(history.body));
    assert.equal(history.body.task.state, "completed");
    assert.equal(eventCount(history.body, "lease.renewed"), 2);
    assert.equal(eventCount(history.body, "completion.recorded"), 1);
    assert.equal(history.body.lifecycle.finished_at !== null, true);
    assert.equal(history.body.attempts.length, 1);
    assert.equal(history.body.attempts[0].status, "succeeded");
  } finally {
    await stack.close();
  }
});

test("mission 181: F-03 renewal fails after mission blocking and cannot extend or complete work", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const tasks = await stack.issue(["tasks:write"]);
    const task = await submit(stack, missions.token, {
      key: "mission181_f03_block", kind: "bridge.probe", commit: commitFor("f03-block")
    });
    const beats = [];
    let failedRenew = null;
    let successRenew = null;
    let expiryAfterSuccess = null;
    let latestToken = null;
    const probe = createProbeAdapter({ simulated: true, now: stack.iso });
    const adapter = {
      ...probe,
      async execute(args) {
        const initial = await args.assertLeaseLive();
        assert.equal(initial.ok, true, JSON.stringify(initial));
        stack.advance(30000);
        successRenew = await beats[0]();
        assert.equal(successRenew.ok, true, JSON.stringify(successRenew));
        latestToken = args.context.leaseToken;
        const beforeBlock = await args.readTask();
        expiryAfterSuccess = beforeBlock.task.lease_expires_at;
        assert.ok(Date.parse(expiryAfterSuccess) > NOW + 45000, "successful renewal extended the lease");
        stack.forceMissionStatus(task.missionId, "blocked");
        failedRenew = await beats[0]();
        assert.equal(failedRenew.ok, false);
        assert.equal(failedRenew.code, "mission_not_active");
        assert.equal(args.signal.aborted, true, "renewal failure aborts the in-flight adapter");
        return { ok: true, evidence: { kind: "bridge.probe", status: "completed", sideEffects: [], simulated: true } };
      }
    };
    const worker = createHttpBridgeWorker({
      baseUrl: stack.base, token: tasks.token, workerId: "worker.renew.blocked", adapter,
      now: stack.iso, leaseMs: 30000, ackLeaseMs: 45000, renewEveryMs: 15000,
      scheduleRenewal: (beat) => { beats.push(beat); return () => {}; }
    });
    const result = await worker.runOnce({ taskId: task.taskId });
    assert.equal(result.ok, false);
    assert.equal(result.status, "recovering");
    assert.equal(result.code, "lease_lost");
    assert.equal(latestToken, successRenew.leaseToken);
    assert.equal(failedRenew.code, "mission_not_active");

    const history = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(history.task.state, "running");
    assert.equal(history.task.lease_expires_at, expiryAfterSuccess, "failed renewal did not extend the lease");
    assert.equal(eventCount(history, "completion.recorded"), 0);
    assert.equal(history.attempts[0].status, "in_flight");

    const directRenew = await renewLease({
      query: stack.query, taskId: task.taskId, owner: "worker.renew.blocked",
      leaseToken: latestToken, leaseMs: 45000, now: stack.now()
    });
    assert.equal(directRenew.ok, false);
    assert.equal(directRenew.code, "mission_not_active");
    const directComplete = await completeTask({
      query: stack.query, taskId: task.taskId, owner: "worker.renew.blocked", state: "completed",
      evidence: JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: [] }),
      leaseToken: latestToken, now: stack.now()
    });
    assert.equal(directComplete.ok, false);
    assert.equal(directComplete.code, "mission_not_active");
    const afterRefusal = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(afterRefusal.task.state, "running", "the worker cannot complete after losing its lease");
    assert.equal(eventCount(afterRefusal, "completion.recorded"), 0);
  } finally {
    await stack.close();
  }
});

test("mission 181: F-03 expiry during execution blocks completion and the sweeper parks uncertain work", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const tasks = await stack.issue(["tasks:write"]);
    const task = await submit(stack, missions.token, {
      key: "mission181_f03_expire", kind: "bridge.probe", commit: commitFor("f03-expire")
    });
    let expiredCheck = null;
    let aborted = false;
    const probe = createProbeAdapter({ simulated: true, now: stack.iso });
    const adapter = {
      ...probe,
      async execute(args) {
        const initial = await args.assertLeaseLive();
        assert.equal(initial.ok, true, JSON.stringify(initial));
        stack.advance(46000);
        expiredCheck = await args.assertLeaseLive();
        aborted = args.signal.aborted;
        return { ok: true, evidence: { kind: "bridge.probe", status: "completed", sideEffects: [], simulated: true } };
      }
    };
    const worker = createHttpBridgeWorker({
      baseUrl: stack.base, token: tasks.token, workerId: "worker.expire", adapter,
      now: stack.iso, leaseMs: 30000, ackLeaseMs: 45000, renewEveryMs: 15000,
      scheduleRenewal: () => () => {}
    });
    const result = await worker.runOnce({ taskId: task.taskId });
    assert.equal(result.ok, false);
    assert.equal(result.status, "recovering");
    assert.equal(result.code, "lease_lost");
    assert.equal(expiredCheck.ok, false);
    assert.equal(expiredCheck.code, "lease_expired");
    assert.equal(aborted, true, "expiry aborts the adapter");

    const beforeSweep = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(beforeSweep.task.state, "running");
    assert.equal(eventCount(beforeSweep, "completion.recorded"), 0);
    const sweep = await sweepExpiredLeases({ query: stack.query, now: stack.now(), maxAttempts: 3, backoffMs: 30000, limit: 50 });
    assert.equal(sweep.ok, true, JSON.stringify(sweep));
    assert.ok(sweep.uncertain.includes(task.taskId), JSON.stringify(sweep));
    const after = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(after.task.state, "blocked");
    assert.equal(after.task.last_error, "execution_outcome_uncertain");
    assert.equal(after.attempts.length, 1);
    assert.equal(after.attempts[0].status, "uncertain");
    assert.equal(after.escalations.length, 1);
    assert.equal(after.escalations[0].reason, "execution_outcome_uncertain");
    assert.equal(after.escalations[0].status, "open");
    assert.equal(eventCount(after, "execution.uncertain"), 1);
    assert.equal(eventCount(after, "completion.recorded"), 0);
    // No automatic retry after an uncertain running execution.
    const redeliver = await deliverExpectedTask({ query: stack.query, taskId: task.taskId, owner: "worker.retry", now: stack.now() });
    assert.equal(redeliver.ok, false);
    assert.equal(redeliver.code, "blocker_requires_owner_recovery");
    const sweepAgain = await sweepExpiredLeases({ query: stack.query, now: stack.now(), maxAttempts: 3, backoffMs: 30000 });
    assert.equal(sweepAgain.ok, true);
    assert.deepEqual(sweepAgain.uncertain, []);
  } finally {
    await stack.close();
  }
});

test("mission 181: F-03 stale renewals, fencing changes and competing workers are rejected", async () => {
  const stack = await createMission179Stack();
  try {
    const tasks = await runningTask(stack, { key: "mission181_f03_fence", owner: "worker.old" });
    stack.advance(30000);
    const missingToken = await renewLease({
      query: stack.query, taskId: tasks.taskId, owner: tasks.owner, leaseMs: 45000, now: stack.now()
    });
    assert.equal(missingToken.ok, false);
    assert.equal(missingToken.code, "lease_token_required");
    const wrongFencing = await renewLease({
      query: stack.query, taskId: tasks.taskId, owner: tasks.owner, leaseToken: tasks.leaseToken,
      fencingVersion: Math.max(0, Number(tasks.fencingVersion || 1) - 1), leaseMs: 45000, now: stack.now()
    });
    assert.equal(wrongFencing.ok, false);
    assert.equal(wrongFencing.code, "lease_token_invalid");
    const renewed = await renewLease({
      query: stack.query, taskId: tasks.taskId, owner: tasks.owner, leaseToken: tasks.leaseToken,
      leaseMs: 45000, now: stack.now()
    });
    assert.equal(renewed.ok, true, JSON.stringify(renewed));
    assert.equal(renewed.serverTime, stack.iso());
    assert.ok(renewed.fencingVersion > tasks.fencingVersion, "fencing version advances");
    const oldToken = renewed.leaseToken;
    const oldFencing = renewed.fencingVersion;

    // Task blocking stops renewal; owner recovery rotates the fencing token and queues new work.
    const blocker = await reportBlocker({
      query: stack.query, taskId: tasks.taskId, owner: tasks.owner,
      note: "fencing blocker", leaseToken: oldToken, now: stack.now()
    });
    assert.equal(blocker.ok, true, JSON.stringify(blocker));
    const blockedRenew = await renewLease({
      query: stack.query, taskId: tasks.taskId, owner: tasks.owner,
      leaseToken: oldToken, leaseMs: 45000, now: stack.now()
    });
    assert.equal(blockedRenew.ok, false);
    const recovered = await manualRecoverTask({
      query: stack.query, taskId: tasks.taskId, actor: "owner.fence",
      reason: "owner rotated fencing", confirm: "requeue", now: stack.now()
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    const fresh = await deliverExpectedTask({
      query: stack.query, taskId: tasks.taskId, owner: "worker.new", leaseMs: 30000, now: stack.now()
    });
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
    assert.notEqual(fresh.leaseToken, oldToken, "new delivery rotates the lease token");
    assert.ok(fresh.fencingVersion > oldFencing, "new delivery advances the fencing version");
    const freshAck = await acknowledgeTask({
      query: stack.query, taskId: tasks.taskId, owner: "worker.new", receipt: fresh.receipt,
      leaseMs: 45000, leaseToken: fresh.leaseToken, now: stack.now()
    });
    assert.equal(freshAck.ok, true, JSON.stringify(freshAck));
    const freshStart = await acknowledgeExecutionStart({
      query: stack.query, taskId: tasks.taskId, owner: "worker.new",
      receipt: fresh.receipt, leaseToken: freshAck.leaseToken, now: stack.now()
    });
    assert.equal(freshStart.ok, true, JSON.stringify(freshStart));
    const staleRenew = await renewLease({
      query: stack.query, taskId: tasks.taskId, owner: "worker.old",
      leaseToken: oldToken, fencingVersion: oldFencing, leaseMs: 45000, now: stack.now()
    });
    assert.equal(staleRenew.ok, false);
    assert.equal(["lease_not_held", "lease_token_invalid"].includes(staleRenew.code), true, JSON.stringify(staleRenew));
    stack.advance(1000);
    const newRenew = await renewLease({
      query: stack.query, taskId: tasks.taskId, owner: "worker.new",
      leaseToken: freshStart.leaseToken, leaseMs: 45000, now: stack.now()
    });
    assert.equal(newRenew.ok, true, JSON.stringify(newRenew));
    assert.ok(newRenew.fencingVersion > freshStart.fencingVersion);
    const staleComplete = await completeTask({
      query: stack.query, taskId: tasks.taskId, owner: "worker.old", state: "completed",
      evidence: "{}", leaseToken: oldToken, now: stack.now()
    });
    assert.equal(staleComplete.ok, false);
    assert.equal((await readTask({ query: stack.query, taskId: tasks.taskId })).task.state, "running");

    // Competing deliverers and concurrent starts: only one worker owns the execution attempt.
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const competing = await submit(stack, missions.token, {
      key: "mission181_f03_compete", kind: "bridge.probe", commit: commitFor("f03-compete")
    });
    const deliveries = await Promise.all([
      deliverExpectedTask({ query: stack.query, taskId: competing.taskId, owner: "worker.a", leaseMs: 30000, now: stack.now() }),
      deliverExpectedTask({ query: stack.query, taskId: competing.taskId, owner: "worker.b", leaseMs: 30000, now: stack.now() })
    ]);
    assert.equal(deliveries.filter((item) => item.ok).length, 1, "only one competing deliverer wins");
    const winner = deliveries.find((item) => item.ok);
    const loser = deliveries.find((item) => !item.ok);
    assert.equal(loser.ok, false);
    const loserAck = await acknowledgeTask({
      query: stack.query, taskId: competing.taskId, owner: winner.leaseOwner === "worker.a" ? "worker.b" : "worker.a",
      receipt: winner.receipt, leaseToken: winner.leaseToken, leaseMs: 45000, now: stack.now()
    });
    assert.equal(loserAck.ok, false);
    const winnerAck = await acknowledgeTask({
      query: stack.query, taskId: competing.taskId, owner: winner.leaseOwner, receipt: winner.receipt,
      leaseMs: 45000, leaseToken: winner.leaseToken, now: stack.now()
    });
    assert.equal(winnerAck.ok, true, JSON.stringify(winnerAck));
    const starts = await Promise.all([
      acknowledgeExecutionStart({
        query: stack.query, taskId: competing.taskId, owner: winner.leaseOwner,
        receipt: winner.receipt, leaseToken: winnerAck.leaseToken, now: stack.now()
      }),
      acknowledgeExecutionStart({
        query: stack.query, taskId: competing.taskId, owner: winner.leaseOwner,
        receipt: winner.receipt, leaseToken: winnerAck.leaseToken, now: stack.now()
      })
    ]);
    // Mission 200: an exact concurrent duplicate of a committed start reconciles the same attempt
    // and returns replay metadata instead of opening or reporting a second execution attempt.
    assert.equal(starts.filter((item) => item.ok).length, 2, "exact concurrent start retries resolve to one committed attempt");
    assert.ok(starts.some((item) => item.replay === true), "the losing duplicate is reconciled as a replay");
    for (const result of starts) {
      assert.equal(result.state, "running");
      assert.equal(result.executionAttempt.attemptNo, 1);
      assert.equal(result.idempotencyKey, "ax-task-" + competing.taskId);
      assert.equal(result.attempts, 1);
    }
    assert.equal(starts[0].leaseToken, starts[1].leaseToken);
    assert.equal(starts[0].fencingVersion, starts[1].fencingVersion);
    const competingHistory = await readTaskHistory({ query: stack.query, taskId: competing.taskId });
    assert.equal(competingHistory.attempts.length, 1);
    assert.equal(eventCount(competingHistory, "execution.started"), 1);
  } finally {
    await stack.close();
  }
});

test("mission 181: F-04 crash before adapter invocation never executes or auto-retries", async () => {
  const stack = await createMission179Stack();
  try {
    let sideEffects = 0;
    const task = await runningTask(stack, { key: "mission181_f04_before", owner: "worker.crash.before" });
    // The worker died after execution start and before invoking the adapter. No result or receipt exists.
    stack.advance(46000);
    const sweep = await sweepExpiredLeases({ query: stack.query, now: stack.now(), maxAttempts: 3, backoffMs: 30000, limit: 50 });
    assert.equal(sweep.ok, true, JSON.stringify(sweep));
    assert.ok(sweep.uncertain.includes(task.taskId), JSON.stringify(sweep));
    const history = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(sideEffects, 0);
    assert.equal(history.task.state, "blocked");
    assert.equal(history.task.last_error, "execution_outcome_uncertain");
    assert.equal(history.attempts.length, 1);
    assert.equal(history.attempts[0].status, "uncertain");
    assert.equal(history.escalations.length, 1);
    assert.equal(history.escalations[0].reason, "execution_outcome_uncertain");
    assert.equal(eventCount(history, "completion.recorded"), 0);
    const retry = await deliverExpectedTask({ query: stack.query, taskId: task.taskId, owner: "worker.retry", now: stack.now() });
    assert.equal(retry.ok, false, "uncertain work is never automatically retried");
    assert.equal(retry.code, "blocker_requires_owner_recovery");
    assert.equal(sideEffects, 0);
  } finally {
    await stack.close();
  }
});

test("mission 181: F-04 crash during adapter invocation parks uncertain with evidence from one attempt", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const task = await submit(stack, missions.token, {
      key: "mission181_f04_during", kind: "bridge.probe", commit: commitFor("f04-during")
    });
    let sideEffects = 0;
    const probe = createProbeAdapter({ simulated: true, now: stack.iso });
    const adapter = {
      ...probe,
      idempotent: false,
      async execute() {
        sideEffects += 1;
        throw new Error("adapter_side_effect_then_crash");
      }
    };
    const worker = createBridgeWorker({
      query: stack.query, workerId: "worker.crash.during", adapter, now: stack.now, autoSweep: false
    });
    const result = await worker.runOnce({ taskId: task.taskId });
    assert.equal(result.ok, false);
    assert.equal(result.status, "blocked");
    assert.equal(result.code, "execution_outcome_uncertain");
    assert.equal(sideEffects, 1);
    const history = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(history.task.state, "blocked");
    assert.equal(history.task.last_error, "execution_outcome_uncertain");
    assert.equal(history.attempts.length, 1);
    assert.equal(history.attempts[0].status, "uncertain");
    assert.equal(history.escalations.length, 1);
    assert.equal(history.escalations[0].reason, "execution_outcome_uncertain");
    assert.equal(eventCount(history, "completion.recorded"), 0);
    const sweep = await sweepExpiredLeases({ query: stack.query, now: stack.now(), maxAttempts: 3, backoffMs: 30000 });
    assert.equal(sweep.ok, true);
    assert.deepEqual(sweep.uncertain, []);
    const deliverAgain = await deliverExpectedTask({ query: stack.query, taskId: task.taskId, owner: "worker.other", now: stack.now() });
    assert.equal(deliverAgain.ok, false);
    assert.equal(sideEffects, 1, "side-effect count never exceeds one on automatic recovery");
  } finally {
    await stack.close();
  }
});

test("mission 181: F-04 lost completion acknowledgment does not duplicate the adapter side effect", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const tasks = await stack.issue(["tasks:write"]);
    const task = await submit(stack, missions.token, {
      key: "mission181_f04_lost_ack", kind: "bridge.probe", commit: commitFor("f04-lost-ack")
    });
    let sideEffects = 0;
    let droppedCompletionResponse = false;
    const realFetch = fetch;
    const fetchImpl = async (url, init) => {
      const response = await realFetch(url, init);
      if (!droppedCompletionResponse && init?.method === "POST" && String(url).endsWith("/complete")) {
        droppedCompletionResponse = true;
        throw new Error("simulated_lost_completion_acknowledgment");
      }
      return response;
    };
    const probe = createProbeAdapter({ simulated: true, now: stack.iso });
    const adapter = {
      ...probe,
      async execute() {
        sideEffects += 1;
        return {
          ok: true,
          evidence: { kind: "bridge.probe", status: "completed", sideEffects: [], simulated: true }
        };
      }
    };
    const worker = createHttpBridgeWorker({
      baseUrl: stack.base, token: tasks.token, workerId: "worker.lostack", adapter,
      now: stack.iso, fetchImpl
    });
    const first = await worker.runOnce({ taskId: task.taskId });
    assert.equal(droppedCompletionResponse, true);
    assert.equal(first.ok, false, "the worker saw a transport failure");
    assert.equal(first.status, "recovering");
    assert.equal(sideEffects, 1);
    // The server committed completion before the response was lost.
    const history = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(history.task.state, "completed");
    assert.equal(history.attempts.length, 1);
    assert.equal(history.attempts[0].status, "succeeded");
    assert.equal(eventCount(history, "completion.recorded"), 1);
    // Replaying the worker does not deliver or execute the task again.
    const replay = await worker.runOnce({ taskId: task.taskId });
    assert.equal(replay.ok, false);
    assert.equal(sideEffects, 1, "given the completed receipt, the side effect happens once");
    const afterReplay = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(afterReplay.attempts.length, 1);
    assert.equal(eventCount(afterReplay, "completion.recorded"), 1);
  } finally {
    await stack.close();
  }
});

test("mission 181: F-04 crash after side effect before completion persistence is parked for owner recovery", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const task = await submit(stack, missions.token, {
      key: "mission181_f04_persist", kind: "bridge.probe", commit: commitFor("f04-persist")
    });
    let sideEffects = 0;
    const probe = createProbeAdapter({ simulated: true, now: stack.iso });
    const adapter = {
      ...probe,
      async execute() {
        sideEffects += 1;
        return {
          ok: true,
          evidence: { kind: "bridge.probe", status: "completed", sideEffects: [], simulated: true }
        };
      }
    };
    stack.db.exec(
      "CREATE TEMP TRIGGER fail_completion_persist BEFORE INSERT ON habitat_ax_task_lifecycle_events " +
      "WHEN NEW.delivery_id = '" + task.taskId + "' AND NEW.event_type = 'completion.recorded' " +
      "BEGIN SELECT RAISE(ABORT, 'injected_completion_persist_failure'); END;"
    );
    let result;
    try {
      const worker = createBridgeWorker({
        query: stack.query, workerId: "worker.crash.persist", adapter, now: stack.now, autoSweep: false
      });
      result = await worker.runOnce({ taskId: task.taskId });
    } finally {
      stack.db.exec("DROP TRIGGER IF EXISTS temp.fail_completion_persist");
    }
    assert.equal(result.ok, false);
    assert.equal(result.status, "recovering");
    assert.equal(sideEffects, 1);
    const beforeSweep = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(beforeSweep.task.state, "running", "the failed completion rolled back");
    assert.equal(beforeSweep.attempts.length, 1);
    assert.equal(beforeSweep.attempts[0].status, "in_flight");
    assert.equal(eventCount(beforeSweep, "completion.recorded"), 0);
    // The process died with the side effect already done. Expiry parks it uncertain, never retries it.
    stack.advance(46000);
    const sweep = await sweepExpiredLeases({ query: stack.query, now: stack.now(), maxAttempts: 3, backoffMs: 30000, limit: 50 });
    assert.equal(sweep.ok, true, JSON.stringify(sweep));
    assert.ok(sweep.uncertain.includes(task.taskId), JSON.stringify(sweep));
    const afterSweep = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(afterSweep.task.state, "blocked");
    assert.equal(afterSweep.task.last_error, "execution_outcome_uncertain");
    assert.equal(afterSweep.attempts.length, 1);
    assert.equal(afterSweep.attempts[0].status, "uncertain");
    assert.equal(afterSweep.escalations.length, 1);
    assert.equal(afterSweep.escalations[0].reason, "execution_outcome_uncertain");
    assert.equal(eventCount(afterSweep, "completion.recorded"), 0);
    const automaticRetry = await deliverExpectedTask({ query: stack.query, taskId: task.taskId, owner: "worker.retry", now: stack.now() });
    assert.equal(automaticRetry.ok, false);
    assert.equal(automaticRetry.code, "blocker_requires_owner_recovery");
    assert.equal(sideEffects, 1);
  } finally {
    await stack.close();
  }
});

test("mission 181: F-04 retry encounters an existing successful execution receipt and cannot start again", async () => {
  const stack = await createMission179Stack();
  try {
    const task = await runningTask(stack, { key: "mission181_f04_receipt", owner: "worker.receipt" });
    const evidence = JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: [] });
    const completed = await completeTask({
      query: stack.query, taskId: task.taskId, owner: task.owner, state: "completed",
      evidence, leaseToken: task.leaseToken, now: stack.now()
    });
    assert.equal(completed.ok, true, JSON.stringify(completed));
    const historyCompleted = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(historyCompleted.task.state, "completed");
    assert.equal(historyCompleted.attempts.length, 1);
    assert.equal(historyCompleted.attempts[0].status, "succeeded");
    assert.equal(historyCompleted.attempts[0].idempotency_key, "ax-task-" + task.taskId);
    assert.ok(historyCompleted.attempts[0].evidence, "the successful attempt retains its evidence");

    // Force a retry window for the same task: it still carries the durable successful attempt.
    const future = new Date(stack.now() + 30000).toISOString();
    await stack.query(
      "UPDATE habitat_ax_task_deliveries SET state = 'acknowledged', lease_owner = 'worker.receipt.retry', lease_expires_at = ?, updated_at = ? WHERE delivery_id = ?",
      [future, stack.iso(), task.taskId]
    );
    const grant = await stack.query("SELECT lease_token, fencing_version FROM habitat_ax_task_leases WHERE delivery_id = ?", [task.taskId]);
    const retryStart = await startTask({
      query: stack.query, taskId: task.taskId, owner: "worker.receipt.retry",
      leaseToken: grant[0].lease_token, now: stack.now()
    });
    assert.equal(retryStart.ok, false, JSON.stringify(retryStart));
    assert.equal(retryStart.code, "execution_receipt_exists");
    const historyRetry = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(historyRetry.task.state, "acknowledged");
    assert.equal(historyRetry.attempts.length, 1, "no duplicate execution attempt is created");
    assert.equal(eventCount(historyRetry, "execution.started"), 1);
    assert.ok(historyRetry.attempts[0].evidence, "previous attempt evidence is preserved");
  } finally {
    await stack.close();
  }
});

test("mission 181: F-04 two workers racing for the same execution invoke the adapter once", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const task = await submit(stack, missions.token, {
      key: "mission181_f04_concurrent", kind: "bridge.probe", commit: commitFor("f04-concurrent")
    });
    let sideEffects = 0;
    const probe = createProbeAdapter({ simulated: true, now: stack.iso });
    const adapter = {
      ...probe,
      async execute() {
        sideEffects += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        return {
          ok: true,
          evidence: { kind: "bridge.probe", status: "completed", sideEffects: [], simulated: true }
        };
      }
    };
    const workerOne = createBridgeWorker({
      query: stack.query, workerId: "worker.race.one", adapter, now: stack.now, autoSweep: false
    });
    const workerTwo = createBridgeWorker({
      query: stack.query, workerId: "worker.race.two", adapter, now: stack.now, autoSweep: false
    });
    const [first, second] = await Promise.all([
      workerOne.runOnce({ taskId: task.taskId }),
      workerTwo.runOnce({ taskId: task.taskId })
    ]);
    assert.equal([first, second].filter((item) => item.ok).length, 1, JSON.stringify([first, second]));
    assert.equal(sideEffects, 1, "only one worker executes the task");
    const history = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(history.task.state, "completed");
    assert.equal(history.attempts.length, 1);
    assert.equal(history.attempts[0].status, "succeeded");
    assert.equal(eventCount(history, "execution.started"), 1);
    assert.equal(eventCount(history, "completion.recorded"), 1);
  } finally {
    await stack.close();
  }
});
