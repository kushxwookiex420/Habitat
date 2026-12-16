import test from "node:test";
import assert from "node:assert/strict";
import { createMission179Stack, request, submit, commitFor } from "./helpers/mission-181-stack.mjs";
import {
  acknowledgeExecutionStart,
  acknowledgeTask,
  deliverExpectedTask,
  listEscalations,
  manualRecoverTask,
  parkUndeliverableTask,
  readTaskHistory,
  reportBlocker
} from "../ax-execution-bridge.mjs";

function eventCount(history, type) {
  return history.events.filter((event) => event.event_type === type).length;
}

function byAttempts(history) {
  return [...history.escalations].sort((left, right) => Number(left.attempts) - Number(right.attempts));
}

async function directRunning(stack, { key, owner = "worker.blocker", kind = "bridge.probe" } = {}) {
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
    receipt: delivered.receipt, leaseToken: started.leaseToken
  };
}

async function startNextGeneration(stack, taskId, owner) {
  const delivered = await deliverExpectedTask({
    query: stack.query, taskId, owner, leaseMs: 30000, now: stack.now()
  });
  assert.equal(delivered.ok, true, JSON.stringify(delivered));
  const acknowledged = await acknowledgeTask({
    query: stack.query, taskId, owner, receipt: delivered.receipt,
    leaseToken: delivered.leaseToken, leaseMs: 45000, now: stack.now()
  });
  assert.equal(acknowledged.ok, true, JSON.stringify(acknowledged));
  const started = await acknowledgeExecutionStart({
    query: stack.query, taskId, owner, receipt: delivered.receipt,
    leaseToken: acknowledged.leaseToken, now: stack.now()
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  return { delivered, acknowledged, started, leaseToken: started.leaseToken, receipt: delivered.receipt };
}

test("mission 183 NF-02 repair: first blocker creates an open escalation atomically", async () => {
  const stack = await createMission179Stack();
  try {
    const running = await directRunning(stack, { key: "mission183_nf02_first_blocker" });
    const blocked = await reportBlocker({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "first genuine blocker", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(blocked.ok, true, JSON.stringify(blocked));
    assert.equal(blocked.state, "blocked");
    const history = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    assert.equal(history.task.state, "blocked");
    assert.equal(history.escalations.length, 1);
    assert.equal(history.escalations[0].status, "open");
    assert.equal(history.escalations[0].reason, "blocker_reported");
    assert.equal(history.escalations[0].mission_id, running.missionId);
    assert.equal(history.escalations[0].attempts, 1);
    assert.equal(history.escalations[0].resolved_at, null);
    assert.equal(eventCount(history, "blocker.reported"), 1);
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-02 repair: duplicate first blocker does not create a duplicate escalation", async () => {
  const stack = await createMission179Stack();
  try {
    const running = await directRunning(stack, { key: "mission183_nf02_duplicate_blocker" });
    const first = await reportBlocker({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "first blocker", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    const duplicate = await reportBlocker({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "duplicate blocker", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.code, "blocker_requires_owner_recovery");
    const history = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    assert.equal(history.task.state, "blocked");
    assert.equal(history.escalations.length, 1);
    assert.equal(history.escalations[0].status, "open");
    assert.equal(eventCount(history, "blocker.reported"), 1);
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-02 repair: authorized recovery resolves the original escalation", async () => {
  const stack = await createMission179Stack();
  try {
    const running = await directRunning(stack, { key: "mission183_nf02_recovery_resolves" });
    const blocked = await reportBlocker({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "blocker to resolve", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(blocked.ok, true, JSON.stringify(blocked));
    const before = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    const original = before.escalations[0];
    const attemptsBefore = before.task.attempts;
    const recovered = await manualRecoverTask({
      query: stack.query, taskId: running.taskId, actor: "owner.one",
      reason: "owner reviewed blocker", confirm: "requeue", now: stack.now()
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.state, "queued");
    assert.equal(recovered.manualRecoveries, 1);
    assert.deepEqual(recovered.resolvedEscalations, [original.escalation_id]);
    const after = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    assert.equal(after.task.state, "queued");
    assert.equal(after.task.attempts, attemptsBefore, "task attempt counter is preserved across recovery");
    assert.equal(after.lifecycle.manual_recoveries, 1);
    assert.equal(after.escalations.length, 1);
    assert.equal(after.escalations[0].escalation_id, original.escalation_id);
    assert.equal(after.escalations[0].status, "resolved");
    assert.equal(after.escalations[0].resolved_by, "owner.one");
    assert.equal(after.escalations[0].resolution, "manual_recovery");
    assert.ok(after.escalations[0].resolved_at);
    assert.equal(eventCount(after, "manual.recovery"), 1);
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-02 repair: new blocker after recovery creates a new open escalation", async () => {
  const stack = await createMission179Stack();
  try {
    const running = await directRunning(stack, { key: "mission183_nf02_new_blocker" });
    const blocked1 = await reportBlocker({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "blocker one", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(blocked1.ok, true, JSON.stringify(blocked1));
    const recovered = await manualRecoverTask({
      query: stack.query, taskId: running.taskId, actor: "owner.one",
      reason: "owner cleared first blocker", confirm: "requeue", now: stack.now()
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.resolvedEscalations.length, 1);
    stack.advance(1000);
    const next = await startNextGeneration(stack, running.taskId, running.owner);
    const blocked2 = await reportBlocker({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "blocker two", leaseToken: next.leaseToken, now: stack.now()
    });
    assert.equal(blocked2.ok, true, JSON.stringify(blocked2));
    const history = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    assert.equal(history.task.state, "blocked");
    assert.equal(history.escalations.length, 2, "historical escalation is preserved and a new one is open");
    const rows = byAttempts(history);
    assert.equal(rows[0].status, "resolved");
    assert.equal(rows[0].resolution, "manual_recovery");
    assert.equal(Number(rows[0].attempts), 1);
    assert.equal(rows[1].status, "open");
    assert.equal(rows[1].reason, "blocker_reported");
    assert.equal(Number(rows[1].attempts), 2);
    assert.notEqual(rows[0].escalation_id, rows[1].escalation_id);
    assert.equal(history.escalations.filter((row) => row.status === "open").length, 1);
    assert.equal(eventCount(history, "blocker.reported"), 2);
    assert.equal(eventCount(history, "manual.recovery"), 1);
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-02 repair: repeated ci.status park creates a new escalation after recovery", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const submitted = await submit(stack, missions.token, {
      key: "mission183_nf02_ci_park", kind: "ci.status", commit: commitFor("mission183-ci-park")
    });
    const delivered1 = await deliverExpectedTask({
      query: stack.query, taskId: submitted.taskId, owner: "worker.ci", leaseMs: 30000, now: stack.now()
    });
    assert.equal(delivered1.ok, true, JSON.stringify(delivered1));
    const parked1 = await parkUndeliverableTask({
      query: stack.query, taskId: submitted.taskId, owner: "worker.ci",
      receipt: delivered1.receipt, reason: "unsupported_task_kind", leaseToken: delivered1.leaseToken, now: stack.now()
    });
    assert.equal(parked1.ok, true, JSON.stringify(parked1));
    assert.equal(parked1.state, "blocked");
    const history1 = await readTaskHistory({ query: stack.query, taskId: submitted.taskId });
    assert.equal(history1.escalations.length, 1);
    assert.equal(history1.escalations[0].reason, "execution_adapter_unavailable");
    assert.equal(history1.escalations[0].status, "open");
    assert.equal(Number(history1.escalations[0].attempts), 1);
    const recovered = await manualRecoverTask({
      query: stack.query, taskId: submitted.taskId, actor: "owner.one",
      reason: "ci adapter owner review", confirm: "requeue", now: stack.now()
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.resolvedEscalations.length, 1);
    stack.advance(1000);
    const delivered2 = await deliverExpectedTask({
      query: stack.query, taskId: submitted.taskId, owner: "worker.ci", leaseMs: 30000, now: stack.now()
    });
    assert.equal(delivered2.ok, true, JSON.stringify(delivered2));
    assert.notEqual(delivered2.receipt, delivered1.receipt);
    assert.notEqual(delivered2.leaseToken, delivered1.leaseToken);
    const parked2 = await parkUndeliverableTask({
      query: stack.query, taskId: submitted.taskId, owner: "worker.ci",
      receipt: delivered2.receipt, reason: "unsupported_task_kind", leaseToken: delivered2.leaseToken, now: stack.now()
    });
    assert.equal(parked2.ok, true, JSON.stringify(parked2));
    assert.equal(parked2.state, "blocked");
    const history2 = await readTaskHistory({ query: stack.query, taskId: submitted.taskId });
    assert.equal(history2.escalations.length, 2, "repeated ci.status park creates a second historical escalation");
    const rows = byAttempts(history2);
    assert.equal(rows[0].reason, "execution_adapter_unavailable");
    assert.equal(rows[0].status, "resolved");
    assert.equal(rows[0].resolution, "manual_recovery");
    assert.equal(Number(rows[0].attempts), 1);
    assert.equal(rows[1].reason, "execution_adapter_unavailable");
    assert.equal(rows[1].status, "open");
    assert.equal(Number(rows[1].attempts), 1001);
    assert.notEqual(rows[0].escalation_id, rows[1].escalation_id);
    assert.equal(eventCount(history2, "blocker.reported"), 2);
    assert.equal(eventCount(history2, "manual.recovery"), 1);
    const open = await listEscalations({ query: stack.query, status: "open" });
    assert.equal(open.ok, true);
    assert.equal(open.escalations.filter((row) => row.delivery_id === submitted.taskId).length, 1);
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-02 repair: concurrent blockers do not create duplicate open escalations", async () => {
  const stack = await createMission179Stack();
  try {
    const running = await directRunning(stack, { key: "mission183_nf02_concurrent_blockers", owner: "worker.race" });
    const results = await Promise.all([
      reportBlocker({
        query: stack.query, taskId: running.taskId, owner: running.owner,
        note: "concurrent blocker a", leaseToken: running.leaseToken, now: stack.now()
      }),
      reportBlocker({
        query: stack.query, taskId: running.taskId, owner: running.owner,
        note: "concurrent blocker b", leaseToken: running.leaseToken, now: stack.now()
      })
    ]);
    assert.equal(results.filter((result) => result.ok).length, 1, "exactly one blocking transition wins");
    assert.equal(results.filter((result) => !result.ok).length, 1);
    const history = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    assert.equal(history.task.state, "blocked");
    assert.equal(history.escalations.length, 1);
    assert.equal(history.escalations[0].status, "open");
    assert.equal(history.escalations[0].reason, "blocker_reported");
    assert.equal(eventCount(history, "blocker.reported"), 1);
    assert.equal(history.attempts.filter((attempt) => attempt.status === "uncertain").length, 1);
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-02 repair: stale worker cannot create or resolve an escalation", async () => {
  const stack = await createMission179Stack();
  try {
    const tasks = await stack.issue(["tasks:write"]);
    const running = await directRunning(stack, { key: "mission183_nf02_stale_worker", owner: "worker.same" });
    const blocked1 = await reportBlocker({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "first block", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(blocked1.ok, true, JSON.stringify(blocked1));
    const recovered = await manualRecoverTask({
      query: stack.query, taskId: running.taskId, actor: "owner.one",
      reason: "recover for stale worker test", confirm: "requeue", now: stack.now()
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    const next = await startNextGeneration(stack, running.taskId, running.owner);
    const staleBlocker = await reportBlocker({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "stale worker tries new blocker", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(staleBlocker.ok, false);
    assert.equal(staleBlocker.code, "lease_token_invalid");
    const historyAfterStale = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    assert.equal(historyAfterStale.task.state, "running");
    assert.equal(historyAfterStale.escalations.length, 1);
    assert.equal(historyAfterStale.escalations[0].status, "resolved");
    assert.equal(historyAfterStale.escalations.filter((row) => row.status === "open").length, 0);
    // A current lease holder can create the next genuine escalation.
    const blocked2 = await reportBlocker({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "current worker blocker", leaseToken: next.leaseToken, now: stack.now()
    });
    assert.equal(blocked2.ok, true, JSON.stringify(blocked2));
    const history2 = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    const open = history2.escalations.find((row) => row.status === "open");
    assert.ok(open);
    // Worker credentials cannot invoke the owner-only recovery route to resolve it.
    const denied = await request(stack, tasks.token, "POST", "/ax/v1/tasks/" + running.taskId + "/recover", {
      body: { confirm: "requeue", reason: "stale worker tries to resolve escalation" }
    });
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
    assert.equal(denied.body.code, "gateway_scope_required");
    // Stale token also cannot mutate the blocked task or resolve the escalation.
    const staleAfterBlocked = await reportBlocker({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "stale token after block", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(staleAfterBlocked.ok, false);
    const historyFinal = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    const stillOpen = historyFinal.escalations.find((row) => row.escalation_id === open.escalation_id);
    assert.equal(stillOpen.status, "open");
    assert.equal(stillOpen.resolved_at, null);
    assert.equal(stillOpen.resolved_by, null);
    assert.equal(historyFinal.escalations.length, 2);
    assert.equal(historyFinal.task.state, "blocked");
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-02 repair: failed escalation persistence rolls back the blocking transition", async () => {
  const stack = await createMission179Stack();
  try {
    const running = await directRunning(stack, { key: "mission183_nf02_rollback", owner: "worker.atomic" });
    await stack.query(
      "CREATE TRIGGER mission183_fail_escalation_insert BEFORE INSERT ON habitat_ax_task_escalations " +
      "BEGIN SELECT RAISE(ABORT, 'escalation_persistence_failed'); END"
    );
    const failed = await reportBlocker({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "blocking transition must roll back", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "progress_transition_failed");
    const afterFailure = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    assert.equal(afterFailure.task.state, "running", "task state rolled back with the failed escalation");
    assert.equal(afterFailure.task.last_error, null);
    assert.equal(afterFailure.escalations.length, 0);
    assert.equal(eventCount(afterFailure, "blocker.reported"), 0);
    assert.equal(afterFailure.attempts.length, 1);
    assert.equal(afterFailure.attempts[0].status, "in_flight");
    await stack.query("DROP TRIGGER mission183_fail_escalation_insert");
    const retried = await reportBlocker({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "blocking transition succeeds after fault cleared", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(retried.ok, true, JSON.stringify(retried));
    const afterRetry = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    assert.equal(afterRetry.task.state, "blocked");
    assert.equal(afterRetry.escalations.length, 1);
    assert.equal(afterRetry.escalations[0].status, "open");
    assert.equal(eventCount(afterRetry, "blocker.reported"), 1);
  } finally {
    await stack.close();
  }
});

test("mission 183 NF-02 repair: historical escalation records remain auditable after recovery and new blockers", async () => {
  const stack = await createMission179Stack();
  try {
    const running = await directRunning(stack, { key: "mission183_nf02_history", owner: "worker.history" });
    const blocked1 = await reportBlocker({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "historical blocker one", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(blocked1.ok, true, JSON.stringify(blocked1));
    const beforeRecovery = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    const firstId = beforeRecovery.escalations[0].escalation_id;
    const firstCreatedAt = beforeRecovery.escalations[0].created_at;
    stack.advance(1000);
    const recovered = await manualRecoverTask({
      query: stack.query, taskId: running.taskId, actor: "owner.audit",
      reason: "audit recovery", confirm: "requeue", now: stack.now()
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    stack.advance(1000);
    const next = await startNextGeneration(stack, running.taskId, running.owner);
    const blocked2 = await reportBlocker({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "historical blocker two", leaseToken: next.leaseToken, now: stack.now()
    });
    assert.equal(blocked2.ok, true, JSON.stringify(blocked2));
    const history = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    const rows = byAttempts(history);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].escalation_id, firstId, "the original escalation row is not replaced");
    assert.equal(rows[0].created_at, firstCreatedAt, "creation timestamp is preserved");
    assert.equal(rows[0].status, "resolved");
    assert.equal(rows[0].resolution, "manual_recovery");
    assert.equal(rows[0].resolved_by, "owner.audit");
    assert.ok(rows[0].resolved_at);
    assert.equal(rows[1].status, "open");
    assert.equal(rows[1].reason, "blocker_reported");
    assert.ok(Number(rows[1].attempts) > Number(rows[0].attempts));
    assert.ok(rows[1].created_at > rows[0].created_at);
    assert.equal(rows[1].resolved_at, null);
    const all = await listEscalations({ query: stack.query, status: "all", limit: 100 });
    assert.equal(all.ok, true);
    const ids = all.escalations.filter((row) => row.delivery_id === running.taskId).map((row) => row.escalation_id).sort();
    assert.deepEqual(ids, [rows[0].escalation_id, rows[1].escalation_id].sort());
    assert.equal(eventCount(history, "blocker.reported"), 2);
    assert.equal(eventCount(history, "manual.recovery"), 1);
    assert.equal(history.events.filter((event) => event.event_type === "blocker.reported").length, 2);
  } finally {
    await stack.close();
  }
});
