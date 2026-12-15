import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  claimExpectedTask, claimNextTask, claimTask, completeTask, readTask, reconcilePreparedTasks, startTask, sweepExpiredLeases
} from "../ax-task-deliveries.mjs";
import { createAdapter, createMemoryCheckpoints, createWakeCoordinator, executeOnce, verifyRun } from "../ax-runtime.mjs";

const AT = "2026-12-15T12:00:00.000Z";
const PAST = "2026-12-15T11:59:00.000Z";
const FUTURE = "2026-12-15T12:05:00.000Z";

function migration(name) {
  return readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8");
}

function createLedger({ withMissions = true } = {}) {
  const db = new DatabaseSync(":memory:");
  if (withMissions) db.exec(migration("0011_ax_missions.sql"));
  db.exec(migration("0025_ax_task_deliveries.sql"));
  db.exec(migration("0036_ax_lease_clock.sql"));
  db.exec(migration("0037_ax_ack_reconciliations.sql"));
  let storage = AT;
  const baseQuery = async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
  const query = async (sql, params = []) => {
    if (/strftime\('%Y-%m-%dT%H:%M:%fZ', 'now'\)/.test(sql)) return [{ now: storage }];
    return baseQuery(sql, params);
  };
  return {
    db,
    query,
    setStorageNow(value) { storage = value; },
    insertMission(id, status, { approvals = [], omitApprovals = false } = {}) {
      const body = { id, status };
      if (!omitApprovals) body.approvals = approvals;
      db.prepare(
        "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', ?, 1, ?, ?, ?)"
      ).run(id, status, JSON.stringify(body), AT, AT);
    },
    setMissionStatus(id, status) {
      db.prepare("UPDATE habitat_ax_missions SET status = ? WHERE id = ?").run(status, id);
    },
    insertDelivery({ id, state = "queued", owner = null, expires = null, missionId = null, attempts = 0, createdAt = AT }) {
      db.prepare(
        "INSERT INTO habitat_ax_task_deliveries " +
          "(delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, created_at, updated_at) " +
          "VALUES (?, 'chatgpt', ?, 'c1', NULL, 'ci.status', '/habitat-task ci.status a46f6dc2', ?, ?, ?, ?, ?, ?, ?)"
      ).run(id, id, state, attempts, owner, expires, missionId, createdAt, createdAt);
    }
  };
}

test("prepared tasks recover for a mission with no approval gate, while malformed approval records fail closed", async () => {
  const ledger = createLedger();
  ledger.insertMission("m-empty", "planned", { approvals: [] });
  ledger.insertDelivery({ id: "d-empty", state: "prepared", missionId: "m-empty" });
  ledger.insertMission("m-approved", "planned", { approvals: [{ status: "approved" }] });
  ledger.insertDelivery({ id: "d-approved", state: "prepared", missionId: "m-approved" });
  ledger.insertMission("m-pending", "planned", { approvals: [{ status: "pending" }] });
  ledger.insertDelivery({ id: "d-pending", state: "prepared", missionId: "m-pending" });
  ledger.insertMission("m-missing", "planned", { omitApprovals: true });
  ledger.insertDelivery({ id: "d-missing", state: "prepared", missionId: "m-missing" });
  ledger.db.prepare(
    "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES ('m-malformed', 'habitat', 'planned', 1, '{bad json', ?, ?)"
  ).run(AT, AT);
  ledger.insertDelivery({ id: "d-malformed", state: "prepared", missionId: "m-malformed" });

  const reconciled = await reconcilePreparedTasks({ query: ledger.query, now: () => AT });
  assert.equal(reconciled.ok, true);
  assert.deepEqual(reconciled.promoted.sort(), ["d-approved", "d-empty"]);
  for (const id of ["d-pending", "d-missing", "d-malformed"]) {
    const row = (await readTask({ query: ledger.query, taskId: id })).task;
    assert.equal(row.state, "prepared", id + " must stay behind the gate");
  }
  for (const id of ["d-approved", "d-empty"]) {
    assert.equal((await readTask({ query: ledger.query, taskId: id })).task.state, "queued");
  }
  ledger.db.close();
});

test("claim-next and exact claim refuse tasks for gated, blocked or rejected missions", async () => {
  const ledger = createLedger();
  ledger.insertMission("m-active", "working");
  ledger.insertMission("m-approval", "approval_required");
  ledger.insertMission("m-blocked", "blocked");
  ledger.insertMission("m-rejected", "rejected");
  ledger.insertDelivery({ id: "d-active", state: "queued", missionId: "m-active" });
  ledger.insertDelivery({ id: "d-gated-ack", state: "acknowledged", owner: "old", expires: PAST, missionId: "m-approval", attempts: 1 });
  ledger.insertDelivery({ id: "d-blocked-queued", state: "queued", missionId: "m-blocked" });
  ledger.insertDelivery({ id: "d-rejected-queued", state: "queued", missionId: "m-rejected" });

  const firstClaim = await claimNextTask({ query: ledger.query, owner: "w-new", now: () => AT });
  assert.equal(firstClaim.ok, true);
  assert.equal(firstClaim.taskId, "d-active");
  const secondClaim = await claimNextTask({ query: ledger.query, owner: "w-new", now: () => AT });
  assert.equal(secondClaim.ok, false);
  assert.equal(secondClaim.code, "no_claimable_task");

  const gatedExact = await claimExpectedTask({ query: ledger.query, taskId: "d-gated-ack", owner: "w-new", now: () => AT });
  assert.equal(gatedExact.ok, false);
  assert.equal(gatedExact.code, "mission_not_active");
  const blockedExact = await claimExpectedTask({ query: ledger.query, taskId: "d-blocked-queued", owner: "w-new", now: () => AT });
  assert.equal(blockedExact.ok, false);
  assert.equal(blockedExact.code, "mission_not_active");
  const rejectedExact = await claimExpectedTask({ query: ledger.query, taskId: "d-rejected-queued", owner: "w-new", now: () => AT });
  assert.equal(rejectedExact.ok, false);
  assert.equal(rejectedExact.code, "mission_not_active");

  const explicitAck = await claimTask({ query: ledger.query, taskId: "d-gated-ack", owner: "w-new", now: () => AT });
  assert.equal(explicitAck.ok, false);
  assert.equal(explicitAck.code, "mission_not_active");
  const explicitBlocked = await claimTask({ query: ledger.query, taskId: "d-blocked-queued", owner: "w-new", now: () => AT });
  assert.equal(explicitBlocked.ok, false);
  assert.equal(explicitBlocked.code, "mission_not_active");

  for (const [id, expectedState, expectedOwner] of [
    ["d-gated-ack", "acknowledged", "old"],
    ["d-blocked-queued", "queued", null],
    ["d-rejected-queued", "queued", null]
  ]) {
    const row = (await readTask({ query: ledger.query, taskId: id })).task;
    assert.equal(row.state, expectedState);
    assert.equal(row.lease_owner, expectedOwner);
  }
  ledger.db.close();
});

test("claim paths fail closed for mission-linked work when the mission table is absent", async () => {
  const ledger = createLedger({ withMissions: false });
  ledger.insertDelivery({ id: "d-linked", state: "queued", missionId: "m-unknown" });
  ledger.insertDelivery({ id: "d-unlinked", state: "queued", missionId: null });
  const exact = await claimExpectedTask({ query: ledger.query, taskId: "d-linked", owner: "w1", now: () => AT });
  assert.equal(exact.ok, false);
  assert.equal(exact.code, "mission_not_active");
  const next = await claimNextTask({ query: ledger.query, owner: "w1", now: () => AT });
  assert.equal(next.ok, true);
  assert.equal(next.taskId, "d-unlinked");
  assert.equal((await readTask({ query: ledger.query, taskId: "d-linked" })).task.state, "queued");
  ledger.db.close();
});

test("startTask refuses a mission that becomes gated after acknowledgment", async () => {
  const ledger = createLedger();
  ledger.insertMission("m-start", "planned");
  ledger.insertDelivery({ id: "d-start", state: "queued", missionId: "m-start" });
  const claimed = await claimNextTask({ query: ledger.query, owner: "w1", now: () => AT });
  assert.equal(claimed.ok, true);
  ledger.setMissionStatus("m-start", "approval_required");
  const refused = await startTask({ query: ledger.query, taskId: "d-start", owner: "w1", now: () => AT });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "mission_not_active");
  assert.equal(refused.state, "acknowledged");
  assert.equal((await readTask({ query: ledger.query, taskId: "d-start" })).task.state, "acknowledged");
  ledger.setMissionStatus("m-start", "running");
  const started = await startTask({ query: ledger.query, taskId: "d-start", owner: "w1", now: () => AT });
  assert.equal(started.ok, true);
  assert.equal((await readTask({ query: ledger.query, taskId: "d-start" })).task.state, "running");
  ledger.db.close();
});

test("sweepExpiredLeases closes inactive-mission running leases and requeues only active missions", async () => {
  const ledger = createLedger();
  ledger.insertMission("m-blocked", "blocked");
  ledger.insertMission("m-rejected", "rejected");
  ledger.insertMission("m-active", "working");
  ledger.insertMission("m-limit", "running");
  ledger.insertDelivery({ id: "d-blocked-run", state: "running", owner: "old", expires: PAST, missionId: "m-blocked", attempts: 1 });
  ledger.insertDelivery({ id: "d-rejected-run", state: "running", owner: "old", expires: PAST, missionId: "m-rejected", attempts: 1 });
  ledger.insertDelivery({ id: "d-active-run", state: "running", owner: "old", expires: PAST, missionId: "m-active", attempts: 1 });
  ledger.insertDelivery({ id: "d-limit-run", state: "running", owner: "old", expires: PAST, missionId: "m-limit", attempts: 3 });

  const swept = await sweepExpiredLeases({ query: ledger.query, now: () => AT, maxAttempts: 3 });
  assert.equal(swept.ok, true);
  assert.deepEqual(swept.requeued, ["d-active-run"]);
  assert.deepEqual(swept.timedOut, ["d-limit-run"]);
  assert.deepEqual(swept.timedOutInactive.sort(), ["d-blocked-run", "d-rejected-run"]);
  assert.deepEqual(swept.reconciledAcks, []);
  assert.deepEqual(swept.timedOutAcks, []);

  assert.equal((await readTask({ query: ledger.query, taskId: "d-active-run" })).task.state, "queued");
  const limitRow = (await readTask({ query: ledger.query, taskId: "d-limit-run" })).task;
  assert.equal(limitRow.state, "timed_out");
  assert.equal(limitRow.last_error, "retry_limit_reached");
  for (const id of ["d-blocked-run", "d-rejected-run"]) {
    const row = (await readTask({ query: ledger.query, taskId: id })).task;
    assert.equal(row.state, "timed_out");
    assert.equal(row.last_error, "mission_not_active");
  }
  const claimed = await claimNextTask({ query: ledger.query, owner: "w-new", now: () => AT });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.taskId, "d-active-run");
  ledger.db.close();
});

test("executeOnce does not invoke the adapter after start when the mission becomes gated", async () => {
  const ledger = createLedger();
  ledger.insertMission("m-race", "planned");
  ledger.insertDelivery({ id: "d-race-start", state: "queued", missionId: "m-race" });
  let gated = false;
  const racingQuery = async (sql, params = []) => {
    const rows = await ledger.query(sql, params);
    if (!gated && /SET state = 'running'/.test(sql) && Array.isArray(rows) && rows.length === 1) {
      gated = true;
      ledger.setMissionStatus("m-race", "blocked");
    }
    return rows;
  };
  let adapterCalls = 0;
  const now = () => AT;
  const outcome = await executeOnce({
    query: racingQuery,
    workerId: "w1",
    agentId: "agent-a",
    coordinator: createWakeCoordinator({ now }),
    checkpoints: createMemoryCheckpoints(),
    now,
    leaseNow: now,
    adapter: createAdapter({
      name: "never", configured: true,
      invoke: async () => { adapterCalls += 1; return { action: { tool: "repo.read" }, evidence: "x" }; }
    }),
    toolHandlers: { "repo.read": async () => ({}) }
  });
  assert.equal(gated, true);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, "recovering");
  assert.equal(outcome.code, "mission_not_active");
  assert.equal(adapterCalls, 0);
  assert.equal((await readTask({ query: ledger.query, taskId: "d-race-start" })).task.state, "running");
  ledger.db.close();
});

test("executeOnce does not run a tool when the mission becomes gated during adapter invocation", async () => {
  const ledger = createLedger();
  ledger.insertMission("m-race-tool", "planned");
  ledger.insertDelivery({ id: "d-race-tool", state: "queued", missionId: "m-race-tool" });
  let toolCalls = 0;
  const now = () => AT;
  const adapter = createAdapter({
    name: "gates-mid-run", configured: true,
    invoke: async () => {
      ledger.setMissionStatus("m-race-tool", "blocked");
      return { action: { tool: "repo.read" }, evidence: "adapter returned after gate" };
    }
  });
  const outcome = await executeOnce({
    query: ledger.query,
    workerId: "w1",
    agentId: "agent-a",
    coordinator: createWakeCoordinator({ now }),
    checkpoints: createMemoryCheckpoints(),
    now,
    leaseNow: now,
    adapter,
    toolHandlers: { "repo.read": async () => { toolCalls += 1; return {}; } }
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, "recovering");
  assert.equal(outcome.code, "mission_not_active");
  assert.equal(toolCalls, 0);
  ledger.db.close();
});

test("verifyRun and resumed execution refuse running work on an inactive mission", async () => {
  const ledger = createLedger();
  ledger.insertMission("m-inactive", "blocked");
  ledger.insertDelivery({ id: "d-inactive-run", state: "running", owner: "w1", expires: FUTURE, missionId: "m-inactive", attempts: 1 });
  const checked = await verifyRun({ query: ledger.query, taskId: "d-inactive-run", now: () => AT });
  assert.equal(checked.ok, false);
  assert.equal(checked.code, "mission_not_active");
  let adapterCalls = 0;
  const now = () => AT;
  const resumed = await executeOnce({
    query: ledger.query,
    workerId: "w1",
    agentId: "agent-a",
    coordinator: createWakeCoordinator({ now }),
    checkpoints: createMemoryCheckpoints(),
    now,
    leaseNow: now,
    claimTaskId: "d-inactive-run",
    resumeOwned: true,
    adapter: createAdapter({
      name: "never", configured: true,
      invoke: async () => { adapterCalls += 1; return { action: { tool: "repo.read" }, evidence: "x" }; }
    }),
    toolHandlers: { "repo.read": async () => ({}) }
  });
  assert.equal(resumed.ok, false);
  assert.equal(resumed.code, "mission_not_active");
  assert.equal(adapterCalls, 0);
  ledger.db.close();
});

test("completeTask refuses running work after the linked mission becomes inactive", async () => {
  const ledger = createLedger();
  ledger.insertMission("m-complete-gate", "running");
  ledger.insertDelivery({
    id: "d-complete-gate", state: "running", owner: "w1", expires: FUTURE,
    missionId: "m-complete-gate", attempts: 1
  });
  ledger.setMissionStatus("m-complete-gate", "blocked");

  const completed = await completeTask({
    query: ledger.query, taskId: "d-complete-gate", owner: "w1", state: "completed",
    evidence: "should not finalize", now: () => AT
  });
  assert.equal(completed.ok, false);
  assert.equal(completed.code, "mission_not_active");
  const failed = await completeTask({
    query: ledger.query, taskId: "d-complete-gate", owner: "w1", state: "failed",
    evidence: "should not finalize", now: () => AT
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "mission_not_active");
  const held = (await readTask({ query: ledger.query, taskId: "d-complete-gate" })).task;
  assert.equal(held.state, "running");
  assert.equal(held.lease_owner, "w1");

  ledger.setMissionStatus("m-complete-gate", "running");
  const allowed = await completeTask({
    query: ledger.query, taskId: "d-complete-gate", owner: "w1", state: "completed",
    evidence: "active mission may finalize", now: () => AT
  });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.state, "completed");
  const done = (await readTask({ query: ledger.query, taskId: "d-complete-gate" })).task;
  assert.equal(done.state, "completed");
  ledger.db.close();
});
