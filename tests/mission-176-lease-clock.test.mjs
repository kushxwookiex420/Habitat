import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import express from "express";
import {
  claimExpectedTask, claimNextTask, completeTask, readTask, recordProgress, renewLease, startTask, sweepExpiredLeases
} from "../ax-task-deliveries.mjs";
import { createAdapter, createMemoryCheckpoints, createWakeCoordinator, executeOnce } from "../ax-runtime.mjs";
import { hashToken, registerAxGateway } from "../ax-gateway.mjs";

const quiet = { log() {}, warn() {}, error() {} };
const AT = "2026-12-15T12:00:00.000Z";

function migration(name) {
  return readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8");
}

function createLedger() {
  const db = new DatabaseSync(":memory:");
  db.exec(migration("0011_ax_missions.sql"));
  db.exec(migration("0025_ax_task_deliveries.sql"));
  db.exec(migration("0036_ax_lease_clock.sql"));
  db.exec(migration("0037_ax_ack_reconciliations.sql"));
  let storageNow = AT;
  const baseQuery = async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
  const query = async (sql, params = []) => {
    if (/strftime\('%Y-%m-%dT%H:%M:%fZ', 'now'\)/.test(sql)) return [{ now: storageNow }];
    return baseQuery(sql, params);
  };
  return {
    db,
    query,
    setStorageNow(value) { storageNow = value; },
    async insertMission(id, status) {
      await query(
        "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', ?, 1, ?, ?, ?)",
        [id, status, JSON.stringify({ id, status }), AT, AT]
      );
    },
    async insertDelivery({ id, state = "queued", owner = null, expires = null, missionId = null, attempts = 0 }) {
      await query(
        "INSERT INTO habitat_ax_task_deliveries " +
          "(delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, created_at, updated_at) " +
          "VALUES (?, 'github', ?, '332042516', 149, 'queue.inspect', '/habitat-task queue.inspect', ?, ?, ?, ?, ?, ?, ?)",
        [id, id, state, attempts, owner, expires, missionId, AT, AT]
      );
    }
  };
}

test("lease decisions use the storage clock and reject a clock rollback", async () => {
  const ledger = createLedger();
  await ledger.insertDelivery({ id: "d-clock" });

  const claimed = await claimNextTask({ query: ledger.query, owner: "w1", leaseMs: 60_000 });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.taskId, "d-clock");

  ledger.setStorageNow("2026-12-15T12:00:30.000Z");
  const started = await startTask({ query: ledger.query, taskId: "d-clock", owner: "w1" });
  assert.equal(started.ok, true);
  const renewed = await renewLease({ query: ledger.query, taskId: "d-clock", owner: "w1", leaseMs: 60_000 });
  assert.equal(renewed.ok, true);
  assert.equal(renewed.leaseExpiresAt, "2026-12-15T12:01:30.000Z");

  ledger.setStorageNow("2026-12-15T12:02:00.000Z");
  const expiredRenew = await renewLease({ query: ledger.query, taskId: "d-clock", owner: "w1" });
  assert.equal(expiredRenew.ok, false);
  const expiredProgress = await recordProgress({ query: ledger.query, taskId: "d-clock", owner: "w1", note: "late" });
  assert.equal(expiredProgress.ok, false);
  const expiredComplete = await completeTask({ query: ledger.query, taskId: "d-clock", owner: "w1", state: "completed", evidence: "late" });
  assert.equal(expiredComplete.ok, false);
  const afterStale = await readTask({ query: ledger.query, taskId: "d-clock" });
  assert.equal(afterStale.task.state, "running");

  ledger.setStorageNow("2026-12-15T11:00:00.000Z");
  const rolledBack = await claimNextTask({ query: ledger.query, owner: "w2" });
  assert.equal(rolledBack.ok, false);
  assert.equal(rolledBack.code, "clock_rollback");
  const rollbackProgress = await recordProgress({ query: ledger.query, taskId: "d-clock", owner: "w1", note: "rollback" });
  assert.equal(rollbackProgress.ok, false);
  assert.equal(rollbackProgress.code, "clock_rollback");
  const highWaterAfterRollback = await ledger.query("SELECT high_water FROM habitat_ax_lease_clock WHERE id = 1");
  assert.equal(highWaterAfterRollback[0].high_water, "2026-12-15T12:02:00.000Z");

  ledger.setStorageNow("2026-12-15T12:05:00.000Z");
  const forward = await claimNextTask({ query: ledger.query, owner: "w2" });
  assert.equal(forward.code, "no_claimable_task");
  const highWaterAfterForward = await ledger.query("SELECT high_water FROM habitat_ax_lease_clock WHERE id = 1");
  assert.equal(highWaterAfterForward[0].high_water, "2026-12-15T12:05:00.000Z");
  ledger.db.close();
});

test("a lease that expires while an adapter runs never executes the tool or completes the task", async () => {
  const ledger = createLedger();
  await ledger.insertDelivery({ id: "d-race" });
  let clock = "2026-12-15T12:00:00.000Z";
  const now = () => clock;
  let toolCalls = 0;
  const adapter = createAdapter({
    name: "race",
    configured: true,
    capabilities: ["invoke"],
    invoke: async () => {
      clock = "2026-12-15T12:03:00.000Z";
      return { action: { tool: "repo.read", args: {} }, evidence: "adapter finished after expiry" };
    }
  });
  const outcome = await executeOnce({
    query: ledger.query,
    workerId: "w1",
    agentId: "agent-a",
    coordinator: createWakeCoordinator({ now }),
    checkpoints: createMemoryCheckpoints(),
    now,
    adapter,
    toolHandlers: { "repo.read": async () => { toolCalls += 1; return { files: 1 }; } }
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, "recovering");
  assert.equal(outcome.code, "lease_expired");
  assert.equal(toolCalls, 0);
  const row = await readTask({ query: ledger.query, taskId: "d-race" });
  assert.equal(row.task.state, "running");
  assert.equal(row.task.last_error, null);
  ledger.db.close();
});

test("expired resumed and finish-owned workers are refused before any work or completion", async () => {
  const ledger = createLedger();
  await ledger.insertDelivery({ id: "d-expired", state: "running", owner: "old", expires: "2026-12-15T11:59:00.000Z", attempts: 1 });
  let toolCalls = 0;
  const adapter = createAdapter({
    name: "stale",
    configured: true,
    capabilities: ["invoke"],
    invoke: async () => ({ action: { tool: "repo.read", args: {} }, evidence: "stale" })
  });
  const base = {
    query: ledger.query,
    workerId: "old",
    agentId: "agent-a",
    coordinator: createWakeCoordinator({ now: () => AT }),
    checkpoints: createMemoryCheckpoints(),
    now: () => AT,
    adapter,
    toolHandlers: { "repo.read": async () => { toolCalls += 1; return {}; } },
    claimTaskId: "d-expired"
  };
  const resumed = await executeOnce({ ...base, resumeOwned: true });
  assert.equal(resumed.ok, false);
  assert.equal(resumed.code, "lease_expired");
  const finished = await executeOnce({ ...base, finishOwned: true });
  assert.equal(finished.ok, false);
  assert.equal(finished.code, "lease_expired");
  assert.equal(toolCalls, 0);
  const row = await readTask({ query: ledger.query, taskId: "d-expired" });
  assert.equal(row.task.state, "running");
  ledger.db.close();
});

test("an expired acknowledgement reconciles to queued with one audit row and fences the stale owner", async () => {
  const ledger = createLedger();
  await ledger.insertMission("m-active", "working");
  await ledger.insertDelivery({
    id: "d-ack", state: "acknowledged", owner: "old", expires: "2026-12-15T11:59:00.000Z",
    missionId: "m-active", attempts: 1
  });
  const staleStart = await startTask({ query: ledger.query, taskId: "d-ack", owner: "old" });
  assert.equal(staleStart.ok, false);
  const staleProgress = await recordProgress({ query: ledger.query, taskId: "d-ack", owner: "old", note: "late" });
  assert.equal(staleProgress.ok, false);
  const staleRenew = await renewLease({ query: ledger.query, taskId: "d-ack", owner: "old" });
  assert.equal(staleRenew.ok, false);
  const staleComplete = await completeTask({ query: ledger.query, taskId: "d-ack", owner: "old", state: "completed", evidence: "late" });
  assert.equal(staleComplete.ok, false);

  const swept = await sweepExpiredLeases({ query: ledger.query });
  assert.equal(swept.ok, true);
  assert.deepEqual(swept.reconciledAcks, ["d-ack"]);
  assert.deepEqual(swept.timedOutAcks, []);
  const afterSweep = await readTask({ query: ledger.query, taskId: "d-ack" });
  assert.equal(afterSweep.task.state, "queued");
  assert.equal(afterSweep.task.lease_owner, null);
  assert.equal(afterSweep.task.last_error, "acknowledgement_expired");
  const audit = await ledger.query("SELECT * FROM habitat_ax_ack_reconciliations WHERE delivery_id = 'd-ack'");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].outcome, "queued");
  assert.equal(audit[0].reason, "acknowledgement_expired");
  assert.equal(audit[0].prior_owner, "old");
  assert.equal(audit[0].mission_id, "m-active");

  const sweptAgain = await sweepExpiredLeases({ query: ledger.query });
  assert.deepEqual(sweptAgain.reconciledAcks, []);
  const auditAgain = await ledger.query("SELECT COUNT(*) AS n FROM habitat_ax_ack_reconciliations WHERE delivery_id = 'd-ack'");
  assert.equal(auditAgain[0].n, 1);

  const claimedByNew = await claimExpectedTask({ query: ledger.query, taskId: "d-ack", owner: "new" });
  assert.equal(claimedByNew.ok, true);
  assert.equal(claimedByNew.state, "acknowledged");
  const startedByNew = await startTask({ query: ledger.query, taskId: "d-ack", owner: "new", now: () => AT });
  assert.equal(startedByNew.ok, true);
  const staleAfterNew = await completeTask({ query: ledger.query, taskId: "d-ack", owner: "old", state: "completed", evidence: "stale" });
  assert.equal(staleAfterNew.ok, false);
  const completedByNew = await completeTask({ query: ledger.query, taskId: "d-ack", owner: "new", state: "completed", evidence: "done", now: () => AT });
  assert.equal(completedByNew.ok, true);
  const finalRow = await readTask({ query: ledger.query, taskId: "d-ack" });
  assert.equal(finalRow.task.state, "completed");
  ledger.db.close();
});

test("an expired acknowledgement for an inactive mission is closed as timed_out with audit evidence", async () => {
  const ledger = createLedger();
  await ledger.insertMission("m-cancelled", "cancelled");
  await ledger.insertDelivery({
    id: "d-dead", state: "acknowledged", owner: "old", expires: "2026-12-15T11:59:00.000Z",
    missionId: "m-cancelled", attempts: 1
  });
  const swept = await sweepExpiredLeases({ query: ledger.query });
  assert.equal(swept.ok, true);
  assert.deepEqual(swept.timedOutAcks, ["d-dead"]);
  assert.deepEqual(swept.reconciledAcks, []);
  const row = await readTask({ query: ledger.query, taskId: "d-dead" });
  assert.equal(row.task.state, "timed_out");
  assert.equal(row.task.last_error, "mission_not_active");
  const audit = await ledger.query("SELECT outcome, reason FROM habitat_ax_ack_reconciliations WHERE delivery_id = 'd-dead'");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].outcome, "timed_out");
  assert.equal(audit[0].reason, "mission_not_active");
  ledger.db.close();
});

test("gateway task routes return 503 when the storage clock rolls back or is unavailable", async () => {
  const ledger = createLedger();
  await ledger.query(
    "INSERT INTO habitat_ax_lease_clock (id, high_water, updated_at) VALUES (1, '2999-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z')"
  );
  const secret = "a".repeat(40);
  const client = {
    id: "gw-test", tokenHash: hashToken(secret), scopes: ["tasks:write"],
    revokedAt: null, expiresAt: null
  };
  const repository = {
    query: ledger.query,
    async getClient(id) { return id === client.id ? client : null; },
    async touchClient() {},
    async useNonce() { return { ok: true }; },
    async appendAudit() {},
    async consumeRateLimit() { return { shared: false, ok: true }; }
  };
  const app = express();
  app.use(express.json({ limit: "64kb" }));
  registerAxGateway(app, { enabled: true, repository, log: quiet });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  try {
    const headers = {
      authorization: "Bearer axg_gw-test_" + secret,
      "x-ax-nonce": "n".repeat(20),
      "x-ax-timestamp": String(Date.now()),
      "content-type": "application/json"
    };
    const claimResponse = await fetch("http://127.0.0.1:" + server.address().port + "/ax/v1/tasks/claim-next", {
      method: "POST", headers, body: "{}"
    });
    assert.equal(claimResponse.status, 503);
    const claimBody = await claimResponse.json();
    assert.equal(claimBody.code, "clock_rollback");
    const progressResponse = await fetch("http://127.0.0.1:" + server.address().port + "/ax/v1/tasks/any/progress", {
      method: "POST", headers, body: JSON.stringify({ note: "x" })
    });
    assert.equal(progressResponse.status, 503);
    const progressBody = await progressResponse.json();
    assert.equal(progressBody.code, "clock_rollback");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    ledger.db.close();
  }
});
