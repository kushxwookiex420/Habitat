import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { registerAxGateway } from "../ax-gateway.mjs";
import {
  acknowledgeExecutionStart,
  acknowledgeTask,
  completeTask,
  deliverExpectedTask,
  manualRecoverTask,
  readTask,
  readTaskHistory,
  reportProgress,
  sweepExpiredLeases
} from "../ax-execution-bridge.mjs";
import { createMission179Stack, request, submit } from "./helpers/mission-181-stack.mjs";

const quiet = { log() {}, warn() {}, error() {} };

// Mission 198 task-claim and lease reconciliation against the real migration chain, task delivery
// repository, bridge lifecycle triggers, and manual recovery path. Faults are injected only at the
// SQL query boundary; durable state is always read back through the real bridge.
async function queuedTask(stack, key) {
  const missions = await stack.issue(["missions:write", "missions:read"]);
  const submitted = await submit(stack, missions.token, { key, kind: "bridge.probe" });
  return { ...submitted, missions };
}

async function runningTask(stack, { key, owner = "worker.one" } = {}) {
  const task = await queuedTask(stack, key);
  const delivered = await deliverExpectedTask({ query: stack.query, taskId: task.taskId, owner, leaseMs: 30_000, now: stack.now() });
  assert.equal(delivered.ok, true, JSON.stringify(delivered));
  const acknowledged = await acknowledgeTask({
    query: stack.query, taskId: task.taskId, owner, receipt: delivered.receipt,
    leaseToken: delivered.leaseToken, leaseMs: 45_000, now: stack.now()
  });
  assert.equal(acknowledged.ok, true, JSON.stringify(acknowledged));
  const started = await acknowledgeExecutionStart({
    query: stack.query, taskId: task.taskId, owner, receipt: delivered.receipt,
    leaseToken: acknowledged.leaseToken, now: stack.now()
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  return {
    ...task, owner, receipt: delivered.receipt,
    leaseToken: started.leaseToken, fencingVersion: started.fencingVersion,
    executionAttempt: started.executionAttempt, idempotencyKey: started.idempotencyKey
  };
}

async function lifecycleCount(stack, taskId) {
  const rows = await stack.query(
    "SELECT COUNT(*) AS n FROM habitat_ax_task_lifecycle WHERE delivery_id = ?",
    [taskId]
  );
  return Number(rows[0].n);
}

// ---------------------------------------------------------------------------------------------
// Scenario 1: database timeout before commit.
// ---------------------------------------------------------------------------------------------
test("M198 claim 1: timeout before commit proves rollback and retry delivers once", async () => {
  const stack = await createMission179Stack();
  try {
    const task = await queuedTask(stack, "m198_claim_timeout_before_commit");
    let armed = true;
    const query = async (sql, params = []) => {
      if (armed && /^\s*UPDATE\s+habitat_ax_task_deliveries\s+SET\s+state\s*=\s*'delivered'/i.test(String(sql))) {
        armed = false;
        throw new Error("m198_delivery_timeout_before_commit");
      }
      return stack.query(sql, params);
    };
    const first = await deliverExpectedTask({ query, taskId: task.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() });
    assert.equal(first.ok, false, JSON.stringify(first));
    assert.equal(first.code, "delivery_transition_failed");
    const beforeRetry = await readTask({ query: stack.query, taskId: task.taskId });
    assert.equal(beforeRetry.task.state, "queued");
    assert.equal(beforeRetry.task.lease_owner, null);

    const retry = await deliverExpectedTask({ query: stack.query, taskId: task.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.state, "delivered");
    assert.equal(retry.leaseOwner, "worker.a");
    assert.ok(retry.receipt);
    assert.ok(retry.leaseToken);
    assert.equal(await lifecycleCount(stack, task.taskId), 1);
    const durable = await readTask({ query: stack.query, taskId: task.taskId });
    assert.equal(durable.task.state, "delivered");
    assert.equal(durable.task.lease_owner, "worker.a");
    assert.equal(durable.task.lease_expires_at, retry.leaseExpiresAt);
  } finally {
    await stack.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Scenario 2: database timeout after commit, with readback available.
// ---------------------------------------------------------------------------------------------
test("M198 claim 2: timeout after commit reconciles the exact committed delivery and replays it once", async () => {
  const stack = await createMission179Stack();
  try {
    const task = await queuedTask(stack, "m198_claim_timeout_after_commit");
    let armed = true;
    const query = async (sql, params = []) => {
      const rows = await stack.query(sql, params);
      if (armed && /^\s*UPDATE\s+habitat_ax_task_deliveries\s+SET\s+state\s*=\s*'delivered'/i.test(String(sql))) {
        armed = false;
        throw new Error("m198_delivery_transport_lost_after_commit");
      }
      return rows;
    };
    const first = await deliverExpectedTask({ query, taskId: task.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.state, "delivered");
    assert.equal(first.leaseOwner, "worker.a");
    assert.equal(first.recovered, true);
    assert.equal(first.reconciled, true);
    assert.ok(first.receipt);
    assert.ok(first.leaseToken);
    assert.equal(first.leaseExpiresAt, new Date(stack.now() + 30_000).toISOString());

    const durable = await readTask({ query: stack.query, taskId: task.taskId });
    assert.equal(durable.task.state, "delivered");
    assert.equal(durable.task.lease_owner, "worker.a");
    assert.equal(durable.task.lease_expires_at, first.leaseExpiresAt);

    const replay = await deliverExpectedTask({ query: stack.query, taskId: task.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() });
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replay, true);
    assert.equal(replay.reconciled, true);
    assert.equal(replay.receipt, first.receipt);
    assert.equal(replay.leaseToken, first.leaseToken);
    assert.equal(replay.fencingVersion, first.fencingVersion);
    assert.equal(replay.leaseExpiresAt, first.leaseExpiresAt);

    const other = await deliverExpectedTask({ query: stack.query, taskId: task.taskId, owner: "worker.b", leaseMs: 30_000, now: stack.now() });
    assert.equal(other.ok, false, JSON.stringify(other));
    assert.equal(other.code, "task_already_delivered");
    assert.equal(await lifecycleCount(stack, task.taskId), 1);
  } finally {
    await stack.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Scenarios 2/3/4: timeout after commit with readback lost, then concurrent same-owner retry.
// ---------------------------------------------------------------------------------------------
test("M198 claim 3: lost commit response stays uncertain until durable readback proves the claim, then replays safely", async () => {
  const stack = await createMission179Stack();
  try {
    const task = await queuedTask(stack, "m198_claim_readback_lost");
    let armed = true;
    let committed = false;
    const query = async (sql, params = []) => {
      const text = String(sql);
      if (armed && /^\s*UPDATE\s+habitat_ax_task_deliveries\s+SET\s+state\s*=\s*'delivered'/i.test(text)) {
        const rows = await stack.query(sql, params);
        committed = true;
        throw new Error("m198_delivery_commit_then_readback_lost");
      }
      if (armed && committed && /^\s*SELECT\s+delivery_id,\s+actor_id,\s+issue_number/i.test(text)) {
        throw new Error("m198_delivery_readback_unavailable");
      }
      return stack.query(sql, params);
    };
    const first = await deliverExpectedTask({ query, taskId: task.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() });
    assert.equal(first.ok, false, JSON.stringify(first));
    assert.equal(first.code, "delivery_outcome_uncertain");
    assert.equal(first.uncertain, true);
    assert.equal(first.retryable, true);

    const durable = await readTask({ query: stack.query, taskId: task.taskId });
    assert.equal(durable.task.state, "delivered");
    assert.equal(durable.task.lease_owner, "worker.a");
    assert.equal(await lifecycleCount(stack, task.taskId), 1);

    const retries = await Promise.all([
      deliverExpectedTask({ query: stack.query, taskId: task.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() }),
      deliverExpectedTask({ query: stack.query, taskId: task.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() })
    ]);
    for (const result of retries) {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.replay, true);
      assert.equal(result.reconciled, true);
      assert.equal(result.leaseOwner, "worker.a");
      assert.equal(result.receipt, retries[0].receipt);
    }
    const other = await deliverExpectedTask({ query: stack.query, taskId: task.taskId, owner: "worker.b", leaseMs: 30_000, now: stack.now() });
    assert.equal(other.ok, false);
    assert.equal(other.code, "task_already_delivered");
    assert.equal(await lifecycleCount(stack, task.taskId), 1);
    assert.equal((await readTask({ query: stack.query, taskId: task.taskId })).task.state, "delivered");
  } finally {
    await stack.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Scenarios 4/6/10: lost response after success, fresh service/query instance, DB unavailable.
// ---------------------------------------------------------------------------------------------
test("M198 claim 4: lost success response replays across a fresh query instance and fails closed while the database is unavailable", async () => {
  const stack = await createMission179Stack();
  try {
    const task = await queuedTask(stack, "m198_claim_lost_response_restart");
    const first = await deliverExpectedTask({ query: stack.query, taskId: task.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() });
    assert.equal(first.ok, true, JSON.stringify(first));

    // Fresh process style: new query function, no in-memory bridge state. Only the durable DB is shared.
    const freshQuery = async (sql, params = []) => stack.query(sql, params);
    const fresh = await deliverExpectedTask({ query: freshQuery, taskId: task.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() });
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
    assert.equal(fresh.replay, true);
    assert.equal(fresh.receipt, first.receipt);
    assert.equal(fresh.leaseToken, first.leaseToken);
    assert.equal(fresh.fencingVersion, first.fencingVersion);
    assert.equal(fresh.leaseExpiresAt, first.leaseExpiresAt);
    assert.equal(await lifecycleCount(stack, task.taskId), 1);

    let unavailable = true;
    const flaky = async (sql, params = []) => {
      if (unavailable && /^\s*SELECT\s+delivery_id,\s+actor_id,\s+issue_number/i.test(String(sql))) {
        throw new Error("m198_task_read_unavailable_during_reconciliation");
      }
      return stack.query(sql, params);
    };
    const whileDown = await deliverExpectedTask({ query: flaky, taskId: task.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() });
    assert.equal(whileDown.ok, false, JSON.stringify(whileDown));
    assert.equal(whileDown.code, "delivery_outcome_uncertain");
    assert.equal(whileDown.uncertain, true);
    assert.equal(whileDown.retryable, true);
    assert.equal((await readTask({ query: stack.query, taskId: task.taskId })).task.state, "delivered");

    unavailable = false;
    const afterRecovery = await deliverExpectedTask({ query: flaky, taskId: task.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() });
    assert.equal(afterRecovery.ok, true, JSON.stringify(afterRecovery));
    assert.equal(afterRecovery.replay, true);
    assert.equal(afterRecovery.receipt, first.receipt);
    assert.equal(await lifecycleCount(stack, task.taskId), 1);
  } finally {
    await stack.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Scenario 2/4: acknowledgement and start timeouts after commit.
// ---------------------------------------------------------------------------------------------
test("M198 claim 5: acknowledgement and start timeouts after commit reconcile without duplicate attempts", async () => {
  const stack = await createMission179Stack();
  try {
    const task = await queuedTask(stack, "m198_claim_ack_start_after_commit");
    const delivered = await deliverExpectedTask({ query: stack.query, taskId: task.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));

    let armAck = true;
    const ackQuery = async (sql, params = []) => {
      const rows = await stack.query(sql, params);
      if (armAck && /^\s*UPDATE\s+habitat_ax_task_deliveries\s+SET\s+state\s*=\s*'acknowledged'/i.test(String(sql))) {
        armAck = false;
        throw new Error("m198_ack_transport_lost_after_commit");
      }
      return rows;
    };
    const acknowledged = await acknowledgeTask({
      query: ackQuery, taskId: task.taskId, owner: "worker.a", receipt: delivered.receipt,
      leaseToken: delivered.leaseToken, leaseMs: 45_000, now: stack.now()
    });
    assert.equal(acknowledged.ok, true, JSON.stringify(acknowledged));
    assert.equal(acknowledged.state, "acknowledged");
    assert.equal(acknowledged.recovered, true);
    assert.equal(acknowledged.reconciled, true);
    assert.equal(acknowledged.replay, true);
    assert.equal(acknowledged.receiptVerified, true);
    assert.equal(acknowledged.leaseExpiresAt, new Date(stack.now() + 45_000).toISOString());
    const ackReplay = await acknowledgeTask({
      query: stack.query, taskId: task.taskId, owner: "worker.a", receipt: delivered.receipt,
      leaseToken: acknowledged.leaseToken, leaseMs: 45_000, now: stack.now()
    });
    assert.equal(ackReplay.ok, true, JSON.stringify(ackReplay));
    assert.equal(ackReplay.replay, true);
    assert.equal(ackReplay.leaseExpiresAt, acknowledged.leaseExpiresAt);

    let armStart = true;
    const startQuery = async (sql, params = []) => {
      const rows = await stack.query(sql, params);
      if (armStart && /^\s*UPDATE\s+habitat_ax_task_deliveries\s+SET\s+state\s*=\s*'running'/i.test(String(sql))) {
        armStart = false;
        throw new Error("m198_start_transport_lost_after_commit");
      }
      return rows;
    };
    const started = await acknowledgeExecutionStart({
      query: startQuery, taskId: task.taskId, owner: "worker.a", receipt: delivered.receipt,
      leaseToken: acknowledged.leaseToken, now: stack.now()
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.state, "running");
    assert.equal(started.recovered, true);
    assert.equal(started.reconciled, true);
    assert.equal(started.replay, true);
    assert.equal(started.receiptVerified, true);
    assert.equal(started.executionAttempt.status, "in_flight");
    assert.ok(started.executionAttempt.idempotencyKey);
    assert.equal(started.idempotencyKey, started.executionAttempt.idempotencyKey);

    // Mission 200: a same-process retry after a committed start reconciles the exact running
    // outcome and replays the same attempt instead of returning task_not_startable.
    const duplicateStart = await acknowledgeExecutionStart({
      query: stack.query, taskId: task.taskId, owner: "worker.a", receipt: delivered.receipt,
      leaseToken: started.leaseToken, now: stack.now()
    });
    assert.equal(duplicateStart.ok, true, JSON.stringify(duplicateStart));
    assert.equal(duplicateStart.state, "running");
    assert.equal(duplicateStart.replay, true);
    assert.equal(duplicateStart.reconciled, true);
    assert.equal(duplicateStart.executionAttempt.attemptNo, started.executionAttempt.attemptNo);
    assert.equal(duplicateStart.executionAttempt.idempotencyKey, started.executionAttempt.idempotencyKey);
    assert.equal(duplicateStart.idempotencyKey, started.idempotencyKey);
    assert.equal(duplicateStart.leaseToken, started.leaseToken);
    assert.equal(duplicateStart.fencingVersion, started.fencingVersion);
    const attempts = await stack.query(
      "SELECT COUNT(*) AS n FROM habitat_ax_task_execution_attempts WHERE delivery_id = ?",
      [task.taskId]
    );
    assert.equal(Number(attempts[0].n), 1, "reconciliation and replay never create a second execution attempt");
    const durable = await readTask({ query: stack.query, taskId: task.taskId });
    assert.equal(durable.task.state, "running");
    assert.equal(durable.task.attempts, 1);
  } finally {
    await stack.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Scenario 5: concurrent same-owner and cross-owner claim requests.
// ---------------------------------------------------------------------------------------------
test("M198 claim 6: concurrent claims allow one durable owner and same-owner duplicates replay the same lane", async () => {
  const stack = await createMission179Stack();
  try {
    const sameOwnerTask = await queuedTask(stack, "m198_claim_concurrent_same_owner");
    const sameOwner = await Promise.all([
      deliverExpectedTask({ query: stack.query, taskId: sameOwnerTask.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() }),
      deliverExpectedTask({ query: stack.query, taskId: sameOwnerTask.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() })
    ]);
    for (const result of sameOwner) assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(sameOwner[0].receipt, sameOwner[1].receipt);
    assert.equal(sameOwner[0].leaseExpiresAt, sameOwner[1].leaseExpiresAt);
    assert.equal(await lifecycleCount(stack, sameOwnerTask.taskId), 1);

    const crossOwnerTask = await queuedTask(stack, "m198_claim_concurrent_cross_owner");
    const crossOwner = await Promise.all([
      deliverExpectedTask({ query: stack.query, taskId: crossOwnerTask.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() }),
      deliverExpectedTask({ query: stack.query, taskId: crossOwnerTask.taskId, owner: "worker.b", leaseMs: 30_000, now: stack.now() })
    ]);
    const winners = crossOwner.filter((result) => result.ok === true);
    const losers = crossOwner.filter((result) => result.ok === false);
    assert.equal(winners.length, 1, JSON.stringify(crossOwner));
    assert.equal(losers.length, 1, JSON.stringify(crossOwner));
    assert.equal(losers[0].code, "task_already_delivered");
    const durable = await readTask({ query: stack.query, taskId: crossOwnerTask.taskId });
    assert.equal(durable.task.state, "delivered");
    assert.equal(durable.task.lease_owner, winners[0].leaseOwner);
    assert.equal(await lifecycleCount(stack, crossOwnerTask.taskId), 1);
  } finally {
    await stack.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Scenario 7/9: expired leases, stale generation completion and exactly-once terminal history.
// ---------------------------------------------------------------------------------------------
test("M198 claim 7: expired leases refuse success, owner recovery advances generation, and stale completion is fenced", async () => {
  const stack = await createMission179Stack();
  try {
    const expiredTask = await queuedTask(stack, "m198_claim_expired_lease");
    const delivered = await deliverExpectedTask({
      query: stack.query, taskId: expiredTask.taskId, owner: "worker.a", leaseMs: 1_000, now: stack.now()
    });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    stack.advance(2_000);
    const expiredRetry = await deliverExpectedTask({
      query: stack.query, taskId: expiredTask.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now()
    });
    assert.equal(expiredRetry.ok, false, JSON.stringify(expiredRetry));
    assert.equal(expiredRetry.code, "lease_expired");
    const otherOwner = await deliverExpectedTask({
      query: stack.query, taskId: expiredTask.taskId, owner: "worker.b", leaseMs: 30_000, now: stack.now()
    });
    assert.equal(otherOwner.ok, false, JSON.stringify(otherOwner));
    assert.equal(otherOwner.code, "task_already_delivered");
    const expiredAck = await acknowledgeTask({
      query: stack.query, taskId: expiredTask.taskId, owner: "worker.a", receipt: delivered.receipt,
      leaseToken: delivered.leaseToken, leaseMs: 30_000, now: stack.now()
    });
    assert.equal(expiredAck.ok, false, JSON.stringify(expiredAck));
    assert.equal(expiredAck.code, "lease_expired");

    const task = await runningTask(stack, { key: "m198_claim_stale_generation", owner: "worker.a" });
    stack.advance(120_000);
    const lateCompletion = await completeTask({
      query: stack.query, taskId: task.taskId, owner: task.owner, state: "completed",
      evidence: JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: [] }),
      leaseToken: task.leaseToken, fencingVersion: task.fencingVersion,
      idempotencyKey: task.idempotencyKey, receipt: task.receipt, now: stack.now()
    });
    assert.equal(lateCompletion.ok, false, JSON.stringify(lateCompletion));
    assert.equal(lateCompletion.code, "lease_expired");

    const swept = await sweepExpiredLeases({ query: stack.query, now: stack.now() });
    assert.equal(swept.ok, true, JSON.stringify(swept));
    assert.ok((swept.uncertain || []).some((row) => String(row.delivery_id || row) === task.taskId), JSON.stringify(swept));
    const parked = await readTask({ query: stack.query, taskId: task.taskId });
    assert.equal(parked.task.state, "blocked");
    assert.equal(parked.task.last_error, "execution_outcome_uncertain");

    const recovered = await manualRecoverTask({
      query: stack.query, taskId: task.taskId, actor: "owner.one",
      reason: "rotate stale generation", confirm: "requeue", now: stack.now()
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    const redelivered = await deliverExpectedTask({
      query: stack.query, taskId: task.taskId, owner: "worker.b", leaseMs: 30_000, now: stack.now()
    });
    assert.equal(redelivered.ok, true, JSON.stringify(redelivered));
    assert.notEqual(redelivered.leaseToken, task.leaseToken);
    const reacknowledged = await acknowledgeTask({
      query: stack.query, taskId: task.taskId, owner: "worker.b", receipt: redelivered.receipt,
      leaseToken: redelivered.leaseToken, leaseMs: 45_000, now: stack.now()
    });
    assert.equal(reacknowledged.ok, true, JSON.stringify(reacknowledged));
    const restarted = await acknowledgeExecutionStart({
      query: stack.query, taskId: task.taskId, owner: "worker.b", receipt: redelivered.receipt,
      leaseToken: reacknowledged.leaseToken, now: stack.now()
    });
    assert.equal(restarted.ok, true, JSON.stringify(restarted));
    assert.ok(Number(restarted.fencingVersion) > Number(task.fencingVersion));

    const staleProgress = await reportProgress({
      query: stack.query, taskId: task.taskId, owner: task.owner,
      note: "stale progress", leaseToken: task.leaseToken, fencingVersion: task.fencingVersion, now: stack.now()
    });
    assert.equal(staleProgress.ok, false, JSON.stringify(staleProgress));
    assert.ok(["lease_not_held", "lease_token_invalid"].includes(staleProgress.code), JSON.stringify(staleProgress));
    const staleComplete = await completeTask({
      query: stack.query, taskId: task.taskId, owner: task.owner, state: "completed",
      evidence: JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: ["stale"] }),
      leaseToken: task.leaseToken, fencingVersion: task.fencingVersion,
      idempotencyKey: task.idempotencyKey, receipt: task.receipt, now: stack.now()
    });
    assert.equal(staleComplete.ok, false, JSON.stringify(staleComplete));
    assert.ok(["lease_not_held", "lease_token_invalid", "idempotency_key_stale", "completion_receipt_stale", "attempt_generation_stale"].includes(staleComplete.code), JSON.stringify(staleComplete));
    assert.equal((await readTask({ query: stack.query, taskId: task.taskId })).task.state, "running");

    const completed = await completeTask({
      query: stack.query, taskId: task.taskId, owner: "worker.b", state: "completed",
      evidence: JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: [] }),
      leaseToken: restarted.leaseToken, fencingVersion: restarted.fencingVersion,
      idempotencyKey: restarted.idempotencyKey, receipt: redelivered.receipt,
      attemptNo: restarted.executionAttempt?.attemptNo, now: stack.now()
    });
    assert.equal(completed.ok, true, JSON.stringify(completed));
    assert.equal(completed.state, "completed");
    const history = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(history.task.state, "completed");
    assert.equal(history.events.filter((event) => event.event_type === "completion.recorded").length, 1);

    const duplicateCompletion = await completeTask({
      query: stack.query, taskId: task.taskId, owner: "worker.b", state: "completed",
      evidence: JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: ["duplicate"] }),
      leaseToken: restarted.leaseToken, fencingVersion: restarted.fencingVersion,
      idempotencyKey: restarted.idempotencyKey, receipt: redelivered.receipt,
      attemptNo: restarted.executionAttempt?.attemptNo, now: stack.now()
    });
    assert.equal(duplicateCompletion.ok, false, JSON.stringify(duplicateCompletion));
    const afterDuplicate = await readTaskHistory({ query: stack.query, taskId: task.taskId });
    assert.equal(afterDuplicate.events.filter((event) => event.event_type === "completion.recorded").length, 1);
    assert.deepEqual(afterDuplicate.task, history.task);
  } finally {
    await stack.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Scenario 3/10: lease-grant readback failure after commit stays uncertain, never null fencing.
// ---------------------------------------------------------------------------------------------
test("M198 claim 8: lease-grant readback failure returns uncertain instead of success without fencing", async () => {
  const stack = await createMission179Stack();
  try {
    const task = await queuedTask(stack, "m198_claim_grant_readback_failed");
    let failGrant = true;
    const query = async (sql, params = []) => {
      const rows = await stack.query(sql, params);
      if (failGrant && /^\s*SELECT\s+lease_token,\s+fencing_version,\s+updated_at\s+FROM\s+habitat_ax_task_leases/i.test(String(sql))) {
        throw new Error("m198_lease_grant_readback_failed");
      }
      return rows;
    };
    const first = await deliverExpectedTask({ query, taskId: task.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() });
    assert.equal(first.ok, false, JSON.stringify(first));
    assert.equal(first.code, "delivery_outcome_uncertain");
    assert.equal(first.uncertain, true);
    assert.equal(first.retryable, true);
    assert.equal(first.leaseToken, undefined);
    assert.equal(first.fencingVersion, undefined);
    const durable = await readTask({ query: stack.query, taskId: task.taskId });
    assert.equal(durable.task.state, "delivered");
    assert.equal(durable.task.lease_owner, "worker.a");
    assert.equal(await lifecycleCount(stack, task.taskId), 1);

    failGrant = false;
    const retry = await deliverExpectedTask({ query, taskId: task.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.replay, true);
    assert.ok(retry.leaseToken);
    assert.equal(typeof retry.fencingVersion, "number");
    assert.equal(await lifecycleCount(stack, task.taskId), 1);
  } finally {
    await stack.close();
  }
});

// ---------------------------------------------------------------------------------------------
// API boundary: task delivery uncertainty keeps 503 + retry metadata and can replay after recovery.
// ---------------------------------------------------------------------------------------------
test("M198 claim 9: gateway delivery uncertainty returns 503 with retryable recovery metadata", async () => {
  const stack = await createMission179Stack();
  try {
    const task = await queuedTask(stack, "m198_claim_gateway_uncertain");
    const worker = await stack.issue(["tasks:write"]);
    let failDelivery = true;
    let committed = false;
    const flaky = async (sql, params = []) => {
      const text = String(sql);
      if (failDelivery && /^\s*UPDATE\s+habitat_ax_task_deliveries\s+SET\s+state\s*=\s*'delivered'/i.test(text)) {
        const rows = await stack.query(sql, params);
        committed = true;
        throw new Error("m198_gateway_delivery_commit_then_transport_lost");
      }
      if (failDelivery && committed && /^\s*SELECT\s+delivery_id,\s+actor_id,\s+issue_number/i.test(text)) {
        throw new Error("m198_gateway_delivery_readback_unavailable");
      }
      return stack.query(sql, params);
    };
    const app = express();
    app.use(express.json({ limit: "64kb" }));
    registerAxGateway(app, {
      enabled: true, repository: { ...stack.gatewayRepo, query: flaky },
      missionRuntime: stack.missionRuntime, ownerVerifier: stack.ownerVerifier,
      now: stack.now, log: quiet
    });
    const server = await new Promise((resolve) => {
      const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    });
    server.unref();
    try {
      const gatewayStack = { base: "http://127.0.0.1:" + server.address().port, now: stack.now };
      const first = await request(gatewayStack, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/deliver`, {
        body: { leaseMs: 30_000 }, label: "gateway-deliver-uncertain"
      });
      assert.equal(first.status, 503, JSON.stringify(first.body));
      assert.equal(first.body.code, "delivery_outcome_uncertain");
      assert.equal(first.body.uncertain, true);
      assert.equal(first.body.retryable, true);
      assert.equal(first.body.ok, false);
      const durable = await readTask({ query: stack.query, taskId: task.taskId });
      assert.equal(durable.task.state, "delivered");
      assert.equal(durable.task.lease_owner, worker.clientId);
      assert.equal(await lifecycleCount(stack, task.taskId), 1);

      failDelivery = false;
      const replay = await request(gatewayStack, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/deliver`, {
        body: { leaseMs: 30_000 }, label: "gateway-deliver-retry"
      });
      assert.equal(replay.status, 200, JSON.stringify(replay.body));
      assert.equal(replay.body.ok, true);
      assert.equal(replay.body.replay, true);
      assert.ok(replay.body.leaseToken);
      assert.equal(typeof replay.body.fencingVersion, "number");
      assert.equal(await lifecycleCount(stack, task.taskId), 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await stack.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Scenario 3/7: start attempt readback failure after commit returns structured uncertainty.
test("M198 claim 10: start attempt readback failure after commit returns structured uncertainty and one attempt", async () => {
  const stack = await createMission179Stack();
  try {
    const task = await queuedTask(stack, "m198_claim_start_attempt_readback");
    const delivered = await deliverExpectedTask({ query: stack.query, taskId: task.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    const acknowledged = await acknowledgeTask({
      query: stack.query, taskId: task.taskId, owner: "worker.a", receipt: delivered.receipt,
      leaseToken: delivered.leaseToken, leaseMs: 45_000, now: stack.now()
    });
    assert.equal(acknowledged.ok, true, JSON.stringify(acknowledged));

    let committed = false;
    const query = async (sql, params = []) => {
      const text = String(sql);
      const rows = await stack.query(sql, params);
      if (/^\s*UPDATE\s+habitat_ax_task_deliveries\s+SET\s+state\s*=\s*'running'/i.test(text)) committed = true;
      if (committed && /^\s*SELECT\s+id,\s+attempt_no,\s+lease_owner,\s+idempotency_key,\s+status\s+FROM\s+habitat_ax_task_execution_attempts/i.test(text)) {
        throw new Error("m198_start_attempt_readback_unavailable");
      }
      return rows;
    };
    const started = await acknowledgeExecutionStart({
      query, taskId: task.taskId, owner: "worker.a", receipt: delivered.receipt,
      leaseToken: acknowledged.leaseToken, now: stack.now()
    });
    assert.equal(started.ok, false, JSON.stringify(started));
    assert.equal(started.code, "start_outcome_uncertain");
    assert.equal(started.uncertain, true);
    assert.equal(started.retryable, true);
    assert.equal(started.committed, true);
    assert.equal(started.detail, "attempt_readback_unavailable");

    const durable = await readTask({ query: stack.query, taskId: task.taskId });
    assert.equal(durable.task.state, "running");
    assert.equal(durable.task.attempts, 1);
    const attempts = await stack.query(
      "SELECT COUNT(*) AS n FROM habitat_ax_task_execution_attempts WHERE delivery_id = ?",
      [task.taskId]
    );
    assert.equal(Number(attempts[0].n), 1);

    const retry = await acknowledgeExecutionStart({
      query: stack.query, taskId: task.taskId, owner: "worker.a", receipt: delivered.receipt,
      leaseToken: acknowledged.leaseToken, now: stack.now()
    });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.state, "running");
    assert.equal(retry.replay, true);
    assert.equal(retry.reconciled, true);
    assert.equal(retry.executionAttempt.attemptNo, 1);
    assert.equal(retry.executionAttempt.status, "in_flight");
    assert.equal(retry.idempotencyKey, "ax-task-" + task.taskId);
    const afterRetry = await stack.query(
      "SELECT COUNT(*) AS n FROM habitat_ax_task_execution_attempts WHERE delivery_id = ?",
      [task.taskId]
    );
    assert.equal(Number(afterRetry[0].n), 1);
  } finally {
    await stack.close();
  }
});
