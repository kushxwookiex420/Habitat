import test from "node:test";
import assert from "node:assert/strict";

import { createProbeAdapter, createHttpBridgeWorker, createBridgeWorker } from "../ax-bridge-worker.mjs";
import {
  acknowledgeExecutionStart,
  acknowledgeTask,
  deliverExpectedTask,
  listEscalations,
  manualRecoverTask,
  readTaskHistory,
  reportBlocker,
  reportProgress,
  verifyTaskLease
} from "../ax-execution-bridge.mjs";
import { completeTask, sweepExpiredLeases } from "../ax-task-deliveries.mjs";
import { executeOnce, createWakeCoordinator, createAdapter, createMemoryCheckpoints } from "../ax-runtime.mjs";
import { createMission179Stack } from "./helpers/mission-179-stack.mjs";

const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const SHA = "b".repeat(40);
const REPO = "kushxwookiex420/Habitat";
let nonceSeq = 0;
const nextNonce = (label) => "mission179_" + label + "_" + (++nonceSeq);

function headers(token, label = "call", at = NOW) {
  return {
    authorization: "Bearer " + token,
    "content-type": "application/json",
    "x-ax-nonce": nextNonce(label),
    "x-ax-timestamp": String(at)
  };
}

async function request(stack, token, method, path, { body, label = "call", authenticated = true } = {}) {
  const response = await fetch(stack.base + path, {
    method,
    headers: authenticated ? headers(token, label, stack.now()) : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, body: await response.json() };
}

function probePayload(key, { commit = SHA, suffix = "" } = {}) {
  return {
    idempotencyKey: key,
    spec: {
      objective: "Run the harmless provider-neutral bridge probe" + (suffix ? " " + suffix : ""),
      acceptanceCriteria: [
        "The task moves queued -> delivered -> acknowledged -> running -> completed",
        "Completion evidence reports no side effects"
      ],
      project: "staging-acceptance",
      constraints: ["read-only", "no deploy", "no provider", "no spend"]
    },
    delivery: { kind: "bridge.probe", commit }
  };
}

async function submitProbe(stack, missions, key, options = {}) {
  const result = await request(stack, missions.token, "POST", "/ax/v1/chatgpt/missions", {
    body: probePayload(key, options), label: "submit"
  });
  assert.equal(result.status, 202, JSON.stringify(result.body));
  return result.body;
}

async function taskCount(stack) {
  const rows = await stack.query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries");
  return Number(rows[0].n);
}

function eventTypes(history) {
  return history.events.map((event) => event.event_type);
}

test("mission 179: bridge.probe completes end-to-end with read-back, idempotency and append-only history", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const tasks = await stack.issue(["tasks:write"]);
    const submitted = await submitProbe(stack, missions, "mission179_probe_0001");
    assert.equal(submitted.ok, true);
    assert.equal(submitted.duplicate, false);
    assert.equal(submitted.delivery.state, "queued");
    assert.ok(submitted.missionId);
    assert.ok(submitted.taskId);
    const { missionId, taskId } = submitted;

    const probe = createProbeAdapter({ simulated: true, now: stack.iso });
    let executions = 0;
    const adapter = {
      ...probe,
      async execute(args) {
        executions += 1;
        return probe.execute(args);
      }
    };
    const worker = createHttpBridgeWorker({
      baseUrl: stack.base, token: tasks.token, workerId: "worker.probe.one",
      adapter, now: stack.iso
    });
    const completed = await worker.runOnce({ taskId });
    assert.equal(completed.ok, true, JSON.stringify(completed));
    assert.equal(completed.status, "completed");
    assert.equal(completed.missionId, missionId);
    assert.equal(completed.missionStatus, "completed");
    assert.equal(executions, 1, "the adapter executes once");
    assert.equal(completed.evidence.kind, "bridge.probe");
    assert.equal(completed.evidence.status, "completed");
    assert.deepEqual(completed.evidence.sideEffects, []);
    assert.equal(completed.evidence.simulated, true, "local simulation is labeled");

    const history = await request(stack, tasks.token, "GET", "/ax/v1/tasks/" + encodeURIComponent(taskId) + "/history");
    assert.equal(history.status, 200, JSON.stringify(history.body));
    assert.equal(history.body.task.state, "completed");
    assert.equal(history.body.task.evidence.kind, "bridge.probe");
    assert.equal(history.body.lifecycle.receipt_recorded, true);
    assert.ok(history.body.lifecycle.delivered_at);
    assert.ok(history.body.lifecycle.acknowledged_at);
    assert.ok(history.body.lifecycle.started_at);
    assert.ok(history.body.lifecycle.finished_at);
    const types = eventTypes(history.body);
    for (const expected of [
      "task.created", "delivery.receipt_recorded", "receipt.acknowledged",
      "execution.started", "progress.reported", "completion.recorded"
    ]) {
      assert.ok(types.includes(expected), "missing lifecycle event " + expected + " in " + types.join(","));
    }
    assert.ok(types.indexOf("delivery.receipt_recorded") < types.indexOf("receipt.acknowledged"));
    assert.ok(types.indexOf("receipt.acknowledged") < types.indexOf("execution.started"));
    assert.ok(types.indexOf("execution.started") < types.indexOf("completion.recorded"));
    assert.ok(types.includes("state.changed"), "persisted state transitions append history");

    const mission = await request(stack, missions.token, "GET", "/ax/v1/missions/" + encodeURIComponent(missionId));
    assert.equal(mission.status, 200, JSON.stringify(mission.body));
    assert.equal(mission.body.mission.status, "completed");
    assert.equal(mission.body.delivery.verified, true);
    assert.equal(mission.body.delivery.executed, true);

    // Repeating the same task id must not deliver or execute it a second time.
    const replay = await worker.runOnce({ taskId });
    assert.equal(replay.ok, false);
    assert.equal(executions, 1);
    // Repeating the same submission is a durable replay with one task row.
    const duplicate = await request(stack, missions.token, "POST", "/ax/v1/chatgpt/missions", {
      body: probePayload("mission179_probe_0001"), label: "submit_duplicate"
    });
    assert.equal(duplicate.status, 202, JSON.stringify(duplicate.body));
    assert.equal(duplicate.body.duplicate, true);
    assert.equal(duplicate.body.taskId, taskId);
    // A conflicting payload under the same idempotency key is refused.
    const conflict = await request(stack, missions.token, "POST", "/ax/v1/chatgpt/missions", {
      body: probePayload("mission179_probe_0001", { suffix: "conflict" }), label: "submit_conflict"
    });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
    assert.equal(conflict.body.ok, false);
    assert.equal(await taskCount(stack), 1);
    assert.equal(executions, 1);

    // Append-only: no update or delete may rewrite history.
    await assert.rejects(
      () => stack.query("UPDATE habitat_ax_task_lifecycle_events SET detail = 'tampered' WHERE delivery_id = ?", [taskId]),
      /append_only/i
    );
    await assert.rejects(
      () => stack.query("DELETE FROM habitat_ax_task_lifecycle_events WHERE delivery_id = ?", [taskId]),
      /append_only/i
    );
  } finally {
    await stack.close();
  }
});

test("mission 179: receipt, worker identity, legacy bypass, replay and stale lease are authenticated", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const tasksA = await stack.issue(["tasks:write"]);
    const tasksB = await stack.issue(["tasks:write"]);
    const readonly = await stack.issue(["missions:read"]);
    const submitted = await submitProbe(stack, missions, "mission179_security_0001");
    const taskId = submitted.taskId;

    // Authentication and authorization are required before delivery.
    const unauth = await request(stack, "", "POST", "/ax/v1/tasks/next-delivery", { authenticated: false });
    assert.equal(unauth.status, 401);
    const forbidden = await request(stack, readonly.token, "POST", "/ax/v1/tasks/next-delivery");
    assert.equal(forbidden.status, 403);

    const delivered = await request(stack, tasksA.token, "POST", "/ax/v1/tasks/" + taskId + "/deliver", { body: {} });
    assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
    assert.match(delivered.body.receipt, /^rcpt_/);
    const receipt = delivered.body.receipt;

    // Another worker cannot claim, acknowledge, start or progress the same delivery.
    const otherNext = await request(stack, tasksB.token, "POST", "/ax/v1/tasks/next-delivery", { body: {} });
    assert.equal(otherNext.status, 404);
    const otherDeliver = await request(stack, tasksB.token, "POST", "/ax/v1/tasks/" + taskId + "/deliver", { body: {} });
    assert.equal(otherDeliver.status, 409);
    const wrongReceipt = await request(stack, tasksA.token, "POST", "/ax/v1/tasks/" + taskId + "/acknowledge", { body: { receipt: "rcpt_wrong" } });
    assert.equal(wrongReceipt.status, 403);
    assert.equal(wrongReceipt.body.code, "receipt_invalid");
    const wrongOwner = await request(stack, tasksB.token, "POST", "/ax/v1/tasks/" + taskId + "/acknowledge", { body: { receipt, leaseToken: delivered.body.leaseToken } });
    assert.equal(wrongOwner.status, 403);
    assert.equal(wrongOwner.body.code, "lease_not_held");
    const wrongStartReceipt = await request(stack, tasksA.token, "POST", "/ax/v1/tasks/" + taskId + "/acknowledge-start", { body: { receipt: "rcpt_wrong" } });
    assert.equal(wrongStartReceipt.status, 403);
    assert.equal(wrongStartReceipt.body.code, "receipt_invalid");

    const acknowledged = await request(stack, tasksA.token, "POST", "/ax/v1/tasks/" + taskId + "/acknowledge", { body: { receipt, leaseToken: delivered.body.leaseToken } });
    assert.equal(acknowledged.status, 200, JSON.stringify(acknowledged.body));
    assert.equal(acknowledged.body.state, "acknowledged");
    assert.equal(acknowledged.body.receiptVerified, true);
    const ackReplay = await request(stack, tasksA.token, "POST", "/ax/v1/tasks/" + taskId + "/acknowledge", { body: { receipt, leaseToken: delivered.body.leaseToken } });
    assert.equal(ackReplay.status, 200, JSON.stringify(ackReplay.body));
    assert.equal(ackReplay.body.replay, true);
    const startWrongReceipt = await request(stack, tasksB.token, "POST", "/ax/v1/tasks/" + taskId + "/acknowledge-start", { body: { receipt } });
    assert.equal(startWrongReceipt.status, 409);
    const started = await request(stack, tasksA.token, "POST", "/ax/v1/tasks/" + taskId + "/acknowledge-start", { body: { receipt, leaseToken: delivered.body.leaseToken } });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal(started.body.state, "running");

    const otherProgress = await request(stack, tasksB.token, "POST", "/ax/v1/tasks/" + taskId + "/progress", { body: { note: "impersonation", leaseToken: delivered.body.leaseToken } });
    assert.equal(otherProgress.status, 403);
    assert.equal(otherProgress.body.code, "lease_not_held");
    const otherComplete = await request(stack, tasksB.token, "POST", "/ax/v1/tasks/" + taskId + "/complete", { body: { outcome: "completed", evidence: { kind: "bridge.probe", status: "completed", sideEffects: [] }, leaseToken: delivered.body.leaseToken } });
    assert.equal(otherComplete.status, 403);
    assert.equal(otherComplete.body.code, "lease_not_held");

    // Legacy claim and runtime paths fail closed while migration 0038 is present.
    for (const path of ["/ax/v1/tasks/" + taskId + "/claim", "/ax/v1/tasks/" + taskId + "/claim-expected"]) {
      const legacy = await request(stack, tasksA.token, "POST", path, { body: {} });
      assert.equal(legacy.status, 409, path + " " + JSON.stringify(legacy.body));
      assert.equal(legacy.body.code, "delivery_lifecycle_required");
    }
    const legacyNext = await request(stack, tasksA.token, "POST", "/ax/v1/tasks/claim-next", { body: {} });
    assert.equal(legacyNext.status, 404, JSON.stringify(legacyNext.body));
    assert.equal(legacyNext.body.code, "delivery_lifecycle_required");
    const runtime = await executeOnce({
      query: stack.query,
      agentId: "legacy.agent",
      adapter: createAdapter({ name: "legacy", configured: true, async invoke() { return { text: "never" }; } }),
      checkpoints: createMemoryCheckpoints(),
      coordinator: createWakeCoordinator({ now: stack.iso }),
      workerId: "legacy.worker",
      now: stack.iso,
      leaseNow: stack.now()
    });
    assert.equal(runtime.ok, false);
    assert.equal(runtime.code, "bridge_worker_required");

    // A second task proves stale lease recovery and stale-worker rejection after reassignment.
    const second = await submitProbe(stack, missions, "mission179_security_0002", { commit: "c".repeat(40) });
    const stale = await deliverExpectedTask({ query: stack.query, taskId: second.taskId, owner: "stale.worker", leaseMs: 30000, now: stack.now() });
    assert.equal(stale.ok, true);
    stack.advance(31000);
    const staleAck = await acknowledgeTask({ query: stack.query, taskId: second.taskId, owner: "stale.worker", receipt: stale.receipt, leaseToken: stale.leaseToken, leaseMs: 30000, now: stack.now() });
    assert.equal(staleAck.ok, false);
    assert.equal(staleAck.code, "lease_expired");
    const sweep = await sweepExpiredLeases({ query: stack.query, now: stack.now(), maxAttempts: 3, backoffMs: 30000 });
    assert.equal(sweep.ok, true, JSON.stringify(sweep));
    assert.ok(sweep.deliveryRequeued.includes(second.taskId));
    const historyAfterSweep = await readTaskHistory({ query: stack.query, taskId: second.taskId });
    assert.equal(historyAfterSweep.task.state, "queued");
    assert.equal(historyAfterSweep.lifecycle.receipt_recorded, false, "expired receipt is cleared");
    const blockedDelivery = await deliverExpectedTask({ query: stack.query, taskId: second.taskId, owner: "fresh.worker", leaseMs: 30000, now: stack.now() });
    assert.equal(blockedDelivery.ok, false);
    assert.equal(blockedDelivery.code, "delivery_backoff");
    stack.advance(30000);
    const fresh = await deliverExpectedTask({ query: stack.query, taskId: second.taskId, owner: "fresh.worker", leaseMs: 30000, now: stack.now() });
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
    assert.notEqual(fresh.receipt, stale.receipt);
    const oldReceipt = await acknowledgeTask({ query: stack.query, taskId: second.taskId, owner: "stale.worker", receipt: stale.receipt, leaseToken: stale.leaseToken, now: stack.now() });
    assert.equal(oldReceipt.ok, false);
    assert.equal(oldReceipt.code, "receipt_invalid");
    const staleProgress = await reportProgress({ query: stack.query, taskId: second.taskId, owner: "stale.worker", note: "late", leaseToken: stale.leaseToken, now: stack.now() });
    assert.equal(staleProgress.ok, false);
    const freshAck = await acknowledgeTask({ query: stack.query, taskId: second.taskId, owner: "fresh.worker", receipt: fresh.receipt, leaseToken: fresh.leaseToken, leaseMs: 45000, now: stack.now() });
    assert.equal(freshAck.ok, true);
    const freshStart = await acknowledgeExecutionStart({ query: stack.query, taskId: second.taskId, owner: "fresh.worker", receipt: fresh.receipt, leaseToken: fresh.leaseToken, now: stack.now() });
    assert.equal(freshStart.ok, true);
    const staleComplete = await completeTask({ query: stack.query, taskId: second.taskId, owner: "stale.worker", state: "completed", evidence: "{}", leaseToken: stale.leaseToken, now: stack.now() });
    assert.equal(staleComplete.ok, false);
    assert.equal(staleComplete.code, "lease_not_held");
    const liveLease = await verifyTaskLease({ query: stack.query, taskId: second.taskId, owner: "fresh.worker", leaseToken: fresh.leaseToken, now: stack.now() });
    assert.equal(liveLease.ok, true);
  } finally {
    await stack.close();
  }
});

test("mission 179: missing receipt acknowledgement retries with backoff then escalates once", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const tasks = await stack.issue(["tasks:write"]);
    const approve = await stack.issue(["missions:approve", "tasks:write"]);
    const submitted = await submitProbe(stack, missions, "mission179_acktimeout_0001");
    const taskId = submitted.taskId;

    // Attempt 1: deliver, never acknowledge, lease expires, requeue with backoff.
    const first = await deliverExpectedTask({ query: stack.query, taskId, owner: "worker.one", leaseMs: 30000, now: stack.now() });
    assert.equal(first.ok, true);
    assert.equal(first.deliveryAttempts, 1);
    stack.advance(31000);
    const sweep1 = await sweepExpiredLeases({ query: stack.query, now: stack.now(), maxAttempts: 3, backoffMs: 30000 });
    assert.ok(sweep1.deliveryRequeued.includes(taskId), JSON.stringify(sweep1));
    assert.deepEqual(sweep1.escalated, []);
    const hist1 = await readTaskHistory({ query: stack.query, taskId });
    assert.equal(hist1.task.state, "queued");
    assert.equal(hist1.lifecycle.timeout_reason, null);
    assert.ok(hist1.lifecycle.next_attempt_at > stack.iso());
    const tooEarly = await deliverExpectedTask({ query: stack.query, taskId, owner: "worker.two", leaseMs: 30000, now: stack.now() });
    assert.equal(tooEarly.ok, false);
    assert.equal(tooEarly.code, "delivery_backoff");
    assert.equal((await taskCount(stack)) >= 1, true);

    // Attempt 2: backoff doubles.
    stack.advance(30000);
    const second = await deliverExpectedTask({ query: stack.query, taskId, owner: "worker.two", leaseMs: 30000, now: stack.now() });
    assert.equal(second.ok, true);
    assert.equal(second.deliveryAttempts, 2);
    stack.advance(31000);
    const sweep2 = await sweepExpiredLeases({ query: stack.query, now: stack.now(), maxAttempts: 3, backoffMs: 30000 });
    assert.ok(sweep2.deliveryRequeued.includes(taskId));
    const hist2 = await readTaskHistory({ query: stack.query, taskId });
    const backoff2 = Date.parse(hist2.lifecycle.next_attempt_at) - stack.now();
    assert.equal(backoff2, 60000, "second backoff doubles");
    stack.advance(59999);
    const stillEarly = await deliverExpectedTask({ query: stack.query, taskId, owner: "worker.three", leaseMs: 30000, now: stack.now() });
    assert.equal(stillEarly.code, "delivery_backoff");
    stack.advance(1);

    // Attempt 3 exhausts the bound: terminal timeout plus one persisted escalation.
    const third = await deliverExpectedTask({ query: stack.query, taskId, owner: "worker.three", leaseMs: 30000, now: stack.now() });
    assert.equal(third.ok, true);
    assert.equal(third.deliveryAttempts, 3);
    stack.advance(31000);
    const sweep3 = await sweepExpiredLeases({ query: stack.query, now: stack.now(), maxAttempts: 3, backoffMs: 30000 });
    assert.ok(sweep3.deliveryTimedOut.includes(taskId), JSON.stringify(sweep3));
    assert.equal(sweep3.escalated.length, 1);
    const hist3 = await readTaskHistory({ query: stack.query, taskId });
    assert.equal(hist3.task.state, "timed_out");
    assert.equal(hist3.task.last_error, "delivery_ack_timeout_exhausted");
    assert.equal(hist3.lifecycle.timeout_reason, "delivery_ack_timeout");
    assert.equal(hist3.escalations.length, 1);
    assert.equal(hist3.escalations[0].status, "open");
    assert.equal(hist3.escalations[0].reason, "delivery_ack_timeout");
    assert.equal(hist3.escalations[0].attempts, 3);
    assert.ok(eventTypes(hist3).includes("delivery.ack_timeout"));
    assert.ok(eventTypes(hist3).includes("timeout.terminal"));

    // A repeated sweep and further clock movement never retry or duplicate.
    const sweepAgain = await sweepExpiredLeases({ query: stack.query, now: stack.now(), maxAttempts: 3, backoffMs: 30000 });
    assert.equal(sweepAgain.ok, true);
    assert.deepEqual(sweepAgain.deliveryTimedOut, []);
    assert.deepEqual(sweepAgain.escalated, []);
    stack.advance(3600000);
    const noRetry = await deliverExpectedTask({ query: stack.query, taskId, owner: "worker.after", leaseMs: 30000, now: stack.now() });
    assert.equal(noRetry.ok, false);
    assert.equal(noRetry.code, "task_not_deliverable");
    assert.equal(await taskCount(stack), 1);
    const open = await request(stack, approve.token, "GET", "/ax/v1/escalations?status=open");
    assert.equal(open.status, 200, JSON.stringify(open.body));
    assert.ok(open.body.escalations.some((item) => item.delivery_id === taskId));
    const denied = await request(stack, tasks.token, "GET", "/ax/v1/escalations");
    assert.equal(denied.status, 403);
    const deniedRecover = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + taskId + "/recover", {
      body: { confirm: "requeue", reason: "not owner" }
    });
    assert.equal(deniedRecover.status, 403);

    // Safe owner manual recovery requires confirmation and a reason, resolves the escalation, and
    // is bounded to a single manual requeue by default.
    const noConfirm = await request(stack, approve.token, "POST", "/ax/v1/tasks/" + taskId + "/recover", {
      body: { reason: "owner checked worker outage" }
    });
    assert.equal(noConfirm.status, 409);
    assert.equal(noConfirm.body.code, "manual_recovery_confirmation_required");
    const noReason = await request(stack, approve.token, "POST", "/ax/v1/tasks/" + taskId + "/recover", {
      body: { confirm: "requeue", reason: "" }
    });
    assert.equal(noReason.status, 409);
    assert.equal(noReason.body.code, "manual_recovery_reason_required");
    const recovered = await request(stack, approve.token, "POST", "/ax/v1/tasks/" + taskId + "/recover", {
      body: { confirm: "requeue", reason: "owner checked worker outage" }
    });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(recovered.body.state, "queued");
    assert.equal(recovered.body.manualRecoveries, 1);
    assert.equal(recovered.body.resolvedEscalations.length, 1);
    const resolvedList = await listEscalations({ query: stack.query, status: "resolved" });
    assert.equal(resolvedList.ok, true);
    assert.ok(resolvedList.escalations.some((item) => item.delivery_id === taskId && item.resolution === "manual_recovery"));
    const historyRecovered = await readTaskHistory({ query: stack.query, taskId });
    assert.equal(historyRecovered.task.state, "queued");
    assert.equal(historyRecovered.lifecycle.manual_recoveries, 1);
    assert.ok(eventTypes(historyRecovered).includes("manual.recovery"));

    // Park it as blocked with a new live lease and prove the manual recovery budget is enforced.
    const deliveredAgain = await deliverExpectedTask({ query: stack.query, taskId, owner: "worker.four", leaseMs: 30000, now: stack.now() });
    assert.equal(deliveredAgain.ok, true, JSON.stringify(deliveredAgain));
    const ackAgain = await acknowledgeTask({ query: stack.query, taskId, owner: "worker.four", receipt: deliveredAgain.receipt, leaseToken: deliveredAgain.leaseToken, leaseMs: 45000, now: stack.now() });
    assert.equal(ackAgain.ok, true);
    const startAgain = await acknowledgeExecutionStart({ query: stack.query, taskId, owner: "worker.four", receipt: deliveredAgain.receipt, leaseToken: ackAgain.leaseToken, now: stack.now() });
    assert.equal(startAgain.ok, true);
    const blocked = await reportBlocker({ query: stack.query, taskId, owner: "worker.four", note: "needs owner input", leaseToken: startAgain.leaseToken, now: stack.now() });
    assert.equal(blocked.ok, true);
    assert.equal(blocked.state, "blocked");
    const limit = await manualRecoverTask({
      query: stack.query, taskId, actor: "owner.test", reason: "second manual attempt", confirm: "requeue", now: stack.now()
    });
    assert.equal(limit.ok, false);
    assert.equal(limit.code, "manual_recovery_limit_reached");
  } finally {
    await stack.close();
  }
});

test("mission 179: execution-start timeout is bounded and escalates after retry exhaustion", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const submitted = await submitProbe(stack, missions, "mission179_starttimeout_0001");
    const taskId = submitted.taskId;

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (attempt > 1) {
        const hist = await readTaskHistory({ query: stack.query, taskId });
        assert.ok(hist.lifecycle.next_attempt_at, "backoff was persisted");
        stack.advance(Math.max(0, Date.parse(hist.lifecycle.next_attempt_at) - stack.now()));
      }
      const delivered = await deliverExpectedTask({ query: stack.query, taskId, owner: "worker.start." + attempt, leaseMs: 30000, now: stack.now() });
      assert.equal(delivered.ok, true, JSON.stringify(delivered));
      assert.equal(delivered.deliveryAttempts, attempt);
      const acknowledged = await acknowledgeTask({
        query: stack.query, taskId, owner: "worker.start." + attempt, receipt: delivered.receipt, leaseToken: delivered.leaseToken, leaseMs: 45000, now: stack.now()
      });
      assert.equal(acknowledged.ok, true, JSON.stringify(acknowledged));
      const before = await readTaskHistory({ query: stack.query, taskId });
      assert.equal(before.task.state, "acknowledged");
      assert.equal(before.lifecycle.started_at, null, "acknowledgement is not execution start");
      stack.advance(45001);
      const swept = await sweepExpiredLeases({ query: stack.query, now: stack.now(), maxAttempts: 3, backoffMs: 30000, limit: 50 });
      assert.equal(swept.ok, true, JSON.stringify(swept));
      if (attempt < 3) {
        assert.ok(swept.reconciledAcks.includes(taskId), JSON.stringify(swept));
        assert.deepEqual(swept.timedOutAcks, []);
        const after = await readTaskHistory({ query: stack.query, taskId });
        assert.equal(after.task.state, "queued");
        assert.equal(after.task.attempts, 0, "execution never started");
        assert.ok(eventTypes(after).includes("execution.start_timeout"));
        assert.ok(!eventTypes(after).includes("execution.started"));
      } else {
        assert.ok(swept.timedOutAcks.includes(taskId), JSON.stringify(swept));
        assert.equal(swept.escalated.length, 1);
        const after = await readTaskHistory({ query: stack.query, taskId });
        assert.equal(after.task.state, "timed_out");
        assert.equal(after.task.last_error, "acknowledgement_retry_exhausted");
        assert.equal(after.lifecycle.timeout_reason, "acknowledgement_retry_exhausted");
        assert.equal(after.lifecycle.started_at, null);
        assert.equal(after.escalations.length, 1);
        assert.equal(after.escalations[0].reason, "acknowledgement_retry_exhausted");
        assert.equal(after.escalations[0].attempts, 3);
      }
    }
  } finally {
    await stack.close();
  }
});

test("mission 179: mission gate blocks delivery, progress, completion and expired recovery", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const submitted = await submitProbe(stack, missions, "mission179_missiongate_0001");
    const { missionId, taskId } = submitted;

    // Empty approvals cannot override a non-executable mission status.
    const row = await stack.query("SELECT record_json FROM habitat_ax_missions WHERE id = ?", [missionId]);
    const record = JSON.parse(row[0].record_json);
    record.approvals = [];
    await stack.query("UPDATE habitat_ax_missions SET status = 'approval_required', record_json = ? WHERE id = ?", [JSON.stringify(record), missionId]);
    const deliverBlocked = await deliverExpectedTask({ query: stack.query, taskId, owner: "worker.blocked", leaseMs: 30000, now: stack.now() });
    assert.equal(deliverBlocked.ok, false);
    assert.equal(deliverBlocked.code, "mission_not_active");
    const afterBlocked = await readTaskHistory({ query: stack.query, taskId });
    assert.equal(afterBlocked.task.state, "queued");
    assert.equal(afterBlocked.lifecycle?.receipt_recorded ?? false, false);
    assert.equal(afterBlocked.lifecycle, null, "no delivery lifecycle row is created for refused delivery");

    // An active mission allows delivery and start, then losing executable status stops every write.
    await stack.query("UPDATE habitat_ax_missions SET status = 'planned', record_json = ? WHERE id = ?", [JSON.stringify(record), missionId]);
    const delivered = await deliverExpectedTask({ query: stack.query, taskId, owner: "worker.live", leaseMs: 30000, now: stack.now() });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    const acked = await acknowledgeTask({ query: stack.query, taskId, owner: "worker.live", receipt: delivered.receipt, leaseToken: delivered.leaseToken, leaseMs: 45000, now: stack.now() });
    assert.equal(acked.ok, true);
    const started = await acknowledgeExecutionStart({ query: stack.query, taskId, owner: "worker.live", receipt: delivered.receipt, leaseToken: acked.leaseToken, now: stack.now() });
    assert.equal(started.ok, true);
    await stack.query("UPDATE habitat_ax_missions SET status = 'blocked' WHERE id = ?", [missionId]);
    const progressBlocked = await reportProgress({ query: stack.query, taskId, owner: "worker.live", note: "should fail", leaseToken: started.leaseToken, now: stack.now() });
    assert.equal(progressBlocked.ok, false);
    assert.equal(progressBlocked.code, "mission_not_active");
    const leaseBlocked = await verifyTaskLease({ query: stack.query, taskId, owner: "worker.live", leaseToken: started.leaseToken, now: stack.now() });
    assert.equal(leaseBlocked.ok, false);
    assert.equal(leaseBlocked.code, "mission_not_active");
    const completeBlocked = await completeTask({
      query: stack.query, taskId, owner: "worker.live", state: "completed",
      evidence: JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: [] }), leaseToken: started.leaseToken, now: stack.now()
    });
    assert.equal(completeBlocked.ok, false);
    assert.equal(completeBlocked.code, "mission_not_active");
    const stillRunning = await readTaskHistory({ query: stack.query, taskId });
    assert.equal(stillRunning.task.state, "running");

    // Expired work for an inactive mission is closed as timed_out with escalation, never requeued.
    stack.advance(46000);
    const swept = await sweepExpiredLeases({ query: stack.query, now: stack.now(), maxAttempts: 3, backoffMs: 30000 });
    assert.equal(swept.ok, true, JSON.stringify(swept));
    assert.ok(swept.timedOutInactive.includes(taskId), JSON.stringify(swept));
    assert.equal(swept.requeued.includes(taskId), false);
    const afterSweep = await readTaskHistory({ query: stack.query, taskId });
    assert.equal(afterSweep.task.state, "timed_out");
    assert.equal(afterSweep.task.last_error, "mission_not_active");
    assert.equal(afterSweep.lifecycle.timeout_reason, "mission_not_active");
    assert.equal(afterSweep.escalations.length, 1);
    assert.equal(afterSweep.escalations[0].reason, "mission_not_active");
  } finally {
    await stack.close();
  }
});

test("mission 179: in-process bridge worker uses the provider-neutral adapter contract", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const rejectedTask = await submitProbe(stack, missions, "mission179_inprocess_0001", { commit: "d".repeat(40) });
    const submitted = await submitProbe(stack, missions, "mission179_inprocess_0002");
    const taskId = submitted.taskId;

    // A rejecting adapter must not acknowledge or start the task it received.
    const rejectWorker = createBridgeWorker({
      query: stack.query,
      workerId: "worker.reject",
      adapter: { name: "rejecting-provider", validateTask: () => ({ ok: false, code: "unsupported_task_kind" }), async execute() { return { ok: true, evidence: "never" }; } },
      now: stack.now,
      autoSweep: false
    });
    const rejected = await rejectWorker.tick({ taskId: rejectedTask.taskId });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.code, "unsupported_task_kind");
    // Delivery is durable, but no acknowledgement or start was written by a rejected adapter.
    const afterReject = await readTaskHistory({ query: stack.query, taskId: rejectedTask.taskId });
    assert.equal(afterReject.task.state, "delivered");
    assert.equal(afterReject.lifecycle.acknowledged_at, null);
    assert.equal(afterReject.lifecycle.started_at, null);
    assert.ok(eventTypes(afterReject).includes("delivery.receipt_recorded"));
    assert.ok(!eventTypes(afterReject).includes("receipt.acknowledged"));

    // A valid adapter completes its own task with explicit progress and evidence.
    const probe = createProbeAdapter({ simulated: true, now: stack.iso });
    const worker = createBridgeWorker({
      query: stack.query, workerId: "worker.valid", adapter: probe, now: stack.now,
      leaseMs: 30000, ackLeaseMs: 45000, renewEveryMs: 0, autoSweep: false
    });
    const completed = await worker.tick({ taskId });
    assert.equal(completed.ok, true, JSON.stringify(completed));
    assert.equal(completed.status, "completed");
    assert.equal(completed.evidence.kind, "bridge.probe");
    assert.deepEqual(completed.evidence.sideEffects, []);
    const history = await readTaskHistory({ query: stack.query, taskId });
    assert.equal(history.task.state, "completed");
    const types = eventTypes(history);
    assert.ok(types.includes("receipt.acknowledged"));
    assert.ok(types.includes("execution.started"));
    assert.ok(types.includes("progress.reported"));
    assert.ok(types.includes("completion.recorded"));
    assert.ok(types.indexOf("delivery.receipt_recorded") < types.indexOf("receipt.acknowledged"));
    assert.ok(types.indexOf("receipt.acknowledged") < types.indexOf("execution.started"));
  } finally {
    await stack.close();
  }
});
