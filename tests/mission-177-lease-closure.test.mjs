import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import express from "express";
import { readLeaseClock } from "../ax-lease-clock.mjs";
import { claimNextTask, readTask, reconcilePreparedTasks, sweepExpiredLeases } from "../ax-task-deliveries.mjs";
import { createAdapter, createMemoryCheckpoints, createWakeCoordinator, executeOnce } from "../ax-runtime.mjs";
import { runWorkerWithRuntime } from "../ax-task-worker.mjs";
import { hashToken, registerAxGateway } from "../ax-gateway.mjs";

const quiet = { log() {}, warn() {}, error() {} };
const AT = "2026-12-15T12:00:00.000Z";
const EXPIRED = "2026-12-15T12:03:00.000Z";

function migration(name) {
  return readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8");
}

function createLedger({ withClock = true, withAudit = true, storageNow = AT } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(migration("0011_ax_missions.sql"));
  db.exec(migration("0025_ax_task_deliveries.sql"));
  if (withClock) db.exec(migration("0036_ax_lease_clock.sql"));
  if (withAudit) db.exec(migration("0037_ax_ack_reconciliations.sql"));
  let storage = storageNow;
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
    db, query,
    setStorageNow(value) { storage = value; },
    insertDelivery({ id, state = "queued", owner = null, expires = null, missionId = null, attempts = 0 }) {
      db.prepare(
        "INSERT INTO habitat_ax_task_deliveries " +
          "(delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, created_at, updated_at) " +
          "VALUES (?, 'github', ?, '332042516', 149, 'queue.inspect', '/habitat-task queue.inspect', ?, ?, ?, ?, ?, ?, ?)"
      ).run(id, id, state, attempts, owner, expires, missionId, AT, AT);
    }
  };
}

test("storage clock accepts equal and forward time and rejects malformed or unavailable storage", async () => {
  const ledger = createLedger();
  const first = await readLeaseClock(ledger.query);
  assert.equal(first.ok, true);
  const equal = await readLeaseClock(ledger.query);
  assert.equal(equal.ok, true);
  assert.equal(equal.iso, AT);
  ledger.setStorageNow("2026-12-15T12:01:00.000Z");
  const forward = await readLeaseClock(ledger.query);
  assert.equal(forward.ok, true);
  assert.equal(forward.highWater, "2026-12-15T12:01:00.000Z");
  ledger.setStorageNow("2026-12-15T11:00:00.000Z");
  const rollback = await readLeaseClock(ledger.query);
  assert.equal(rollback.code, "clock_rollback");
  ledger.db.close();

  const malformed = createLedger({ storageNow: "not-a-time" });
  assert.equal((await readLeaseClock(malformed.query)).code, "clock_invalid");
  malformed.db.close();

  const readError = createLedger();
  const original = readError.query;
  const readFail = async (sql, params = []) => {
    if (/strftime/.test(sql)) throw new Error("d1 unavailable");
    return original(sql, params);
  };
  assert.equal((await readLeaseClock(readFail)).code, "clock_unavailable");
  readError.db.close();

  const writeError = createLedger();
  const writeFail = async (sql, params = []) => {
    if (/INSERT INTO habitat_ax_lease_clock/.test(sql)) throw new Error("write failed");
    return writeError.query(sql, params);
  };
  assert.equal((await readLeaseClock(writeFail)).code, "clock_unavailable");
  writeError.db.close();
});

test("a missing lease-clock migration fails closed and grants no lease", async () => {
  const ledger = createLedger({ withClock: false });
  ledger.insertDelivery({ id: "d-no-clock" });
  const claimed = await claimNextTask({ query: ledger.query, owner: "w1", leaseMs: 60_000 });
  assert.equal(claimed.ok, false);
  assert.equal(claimed.code, "clock_high_water_missing");
  const row = (await readTask({ query: ledger.query, taskId: "d-no-clock" })).task;
  assert.equal(row.state, "queued");
  assert.equal(row.lease_owner, null);
  ledger.db.close();
});

test("executeOnce reports a storage-clock claim failure as recovery, not idle", async () => {
  const ledger = createLedger();
  ledger.db.prepare("INSERT INTO habitat_ax_lease_clock (id, high_water, updated_at) VALUES (1, ?, ?)")
    .run("2999-01-01T00:00:00.000Z", "2999-01-01T00:00:00.000Z");
  ledger.insertDelivery({ id: "d-rollback" });
  let toolCalls = 0;
  const outcome = await executeOnce({
    query: ledger.query,
    workerId: "w1",
    agentId: "agent-a",
    coordinator: createWakeCoordinator(),
    checkpoints: createMemoryCheckpoints(),
    adapter: createAdapter({
      name: "x", configured: true,
      invoke: async () => ({ action: { tool: "repo.read" }, evidence: "x" })
    }),
    toolHandlers: { "repo.read": async () => { toolCalls += 1; return {}; } }
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, "recovering");
  assert.equal(outcome.code, "clock_rollback");
  assert.equal(toolCalls, 0);
  const row = (await readTask({ query: ledger.query, taskId: "d-rollback" })).task;
  assert.equal(row.state, "queued");
  ledger.db.close();
});

test("runWorkerWithRuntime uses storage time and cannot execute when the storage clock is rolled back", async () => {
  const ledger = createLedger();
  ledger.db.prepare("INSERT INTO habitat_ax_lease_clock (id, high_water, updated_at) VALUES (1, ?, ?)")
    .run("2999-01-01T00:00:00.000Z", "2999-01-01T00:00:00.000Z");
  ledger.insertDelivery({ id: "d-helper" });
  let toolCalls = 0;
  const outcome = await runWorkerWithRuntime({
    query: ledger.query,
    workerId: "w1",
    agentId: "agent-a",
    checkpoints: createMemoryCheckpoints(),
    adapter: createAdapter({
      name: "x", configured: true,
      invoke: async () => ({ action: { tool: "repo.read" }, evidence: "x" })
    }),
    toolHandlers: { "repo.read": async () => { toolCalls += 1; return {}; } }
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "clock_rollback");
  assert.equal(toolCalls, 0);
  const row = (await readTask({ query: ledger.query, taskId: "d-helper" })).task;
  assert.equal(row.state, "queued");
  ledger.db.close();
});

test("an adapter that throws after lease expiry reports recovery and leaves the task running", async () => {
  const ledger = createLedger();
  ledger.insertDelivery({ id: "d-throw" });
  let clock = AT;
  const now = () => clock;
  const adapter = createAdapter({
    name: "throw", configured: true,
    invoke: async () => { clock = EXPIRED; throw new Error("provider failed"); }
  });
  const outcome = await executeOnce({
    query: ledger.query, workerId: "w1", agentId: "agent-a",
    coordinator: createWakeCoordinator({ now }), checkpoints: createMemoryCheckpoints(),
    now, leaseNow: now, adapter, toolHandlers: {}
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, "recovering");
  assert.equal(outcome.code, "lease_expired");
  const row = (await readTask({ query: ledger.query, taskId: "d-throw" })).task;
  assert.equal(row.state, "running");
  ledger.db.close();
});

test("a lease that expires after start but before adapter invocation prevents the adapter call", async () => {
  const ledger = createLedger();
  ledger.insertDelivery({ id: "d-pre-adapter" });
  let expired = false;
  const query = async (sql, params = []) => {
    const rows = await ledger.query(sql, params);
    if (/SET state = 'running'/.test(sql) && Array.isArray(rows) && rows.length) expired = true;
    return rows;
  };
  const now = () => expired ? EXPIRED : AT;
  let adapterCalls = 0;
  const outcome = await executeOnce({
    query, workerId: "w1", agentId: "agent-a",
    coordinator: createWakeCoordinator({ now }), checkpoints: createMemoryCheckpoints(),
    now, leaseNow: now,
    adapter: createAdapter({
      name: "x", configured: true,
      invoke: async () => { adapterCalls += 1; return { action: { tool: "repo.read" }, evidence: "x" }; }
    }),
    toolHandlers: { "repo.read": async () => ({}) }
  });
  assert.equal(adapterCalls, 0);
  assert.equal(outcome.status, "recovering");
  assert.equal(outcome.code, "lease_expired");
  const row = (await readTask({ query: ledger.query, taskId: "d-pre-adapter" })).task;
  assert.equal(row.state, "running");
  ledger.db.close();
});

test("expired acknowledgement reconciliation refuses to run without the 0037 audit table and trigger", async () => {
  const ledger = createLedger({ withAudit: false });
  ledger.db.prepare("INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES ('m-active', 'habitat', 'working', 1, '{}', ?, ?)").run(AT, AT);
  ledger.insertDelivery({ id: "d-audit", state: "acknowledged", owner: "old", expires: "2026-12-15T11:59:00.000Z", missionId: "m-active", attempts: 1 });

  const missingTable = await sweepExpiredLeases({ query: ledger.query });
  assert.equal(missingTable.ok, false);
  assert.equal(missingTable.code, "reconciliation_audit_unavailable");
  assert.equal((await readTask({ query: ledger.query, taskId: "d-audit" })).task.state, "acknowledged");

  ledger.db.exec(migration("0037_ax_ack_reconciliations.sql"));
  ledger.db.exec("DROP TRIGGER habitat_ax_task_deliveries_ack_reconciled");
  const missingTrigger = await sweepExpiredLeases({ query: ledger.query });
  assert.equal(missingTrigger.ok, false);
  assert.equal(missingTrigger.code, "reconciliation_audit_unavailable");
  const row = (await readTask({ query: ledger.query, taskId: "d-audit" })).task;
  assert.equal(row.state, "acknowledged");
  assert.equal(row.lease_owner, "old");

  ledger.db.exec(migration("0037_ax_ack_reconciliations.sql"));
  const swept = await sweepExpiredLeases({ query: ledger.query });
  assert.equal(swept.ok, true);
  assert.deepEqual(swept.reconciledAcks, ["d-audit"]);
  const audit = await ledger.query("SELECT COUNT(*) AS n FROM habitat_ax_ack_reconciliations WHERE delivery_id = 'd-audit'");
  assert.equal(Number(audit[0].n), 1);
  ledger.db.close();
});

test("the gateway returns 503 when the lease-clock migration is missing", async () => {
  const ledger = createLedger({ withClock: false });
  const secret = "a".repeat(40);
  const client = { id: "gw-test", tokenHash: hashToken(secret), scopes: ["tasks:write"], revokedAt: null, expiresAt: null };
  const repository = {
    query: ledger.query,
    async getClient(id) { return id === client.id ? client : null; },
    async touchClient() {}, async useNonce() { return { ok: true }; }, async appendAudit() {},
    async consumeRateLimit() { return { shared: false, ok: true }; }
  };
  const app = express();
  app.use(express.json({ limit: "64kb" }));
  registerAxGateway(app, { enabled: true, repository, log: quiet });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  try {
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/ax/v1/tasks/claim-next", {
      method: "POST",
      headers: {
        authorization: "Bearer axg_gw-test_" + secret,
        "x-ax-nonce": "n".repeat(20),
        "x-ax-timestamp": String(Date.now()),
        "content-type": "application/json"
      },
      body: "{}"
    });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, "clock_high_water_missing");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    ledger.db.close();
  }
});

test("reconciliation treats a valid empty approval list as no gate, not as an owner approval", async () => {
  const ledger = createLedger();
  const record = { id: "m-empty", status: "planned", approvals: [] };
  ledger.db.prepare(
    "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES ('m-empty', 'habitat', 'planned', 1, ?, ?, ?)"
  ).run(JSON.stringify(record), AT, AT);
  ledger.insertDelivery({ id: "d-empty", state: "prepared", missionId: "m-empty" });
  const reconciled = await reconcilePreparedTasks({ query: ledger.query, now: () => AT });
  assert.equal(reconciled.ok, true);
  assert.deepEqual(reconciled.promoted, ["d-empty"]);
  const row = (await readTask({ query: ledger.query, taskId: "d-empty" })).task;
  assert.equal(row.state, "queued");
  ledger.db.close();
});

test("a mission approval change during reconciliation fences the task promotion", async () => {
  const ledger = createLedger();
  const record = { id: "m-race", status: "planned", approvals: [{ status: "approved" }] };
  ledger.db.prepare(
    "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES ('m-race', 'habitat', 'planned', 1, ?, ?, ?)"
  ).run(JSON.stringify(record), AT, AT);
  ledger.insertDelivery({ id: "d-race-prep", state: "prepared", missionId: "m-race" });
  let mutated = false;
  const racingQuery = async (sql, params = []) => {
    const rows = await ledger.query(sql, params);
    if (!mutated && /SELECT status, record_json FROM habitat_ax_missions/.test(sql)) {
      mutated = true;
      ledger.db.prepare("UPDATE habitat_ax_missions SET status = 'rejected', record_json = ? WHERE id = 'm-race'")
        .run(JSON.stringify({ ...record, status: "rejected", approvals: [{ status: "rejected" }] }));
    }
    return rows;
  };
  const reconciled = await reconcilePreparedTasks({ query: racingQuery, now: () => AT });
  assert.equal(reconciled.ok, true);
  assert.deepEqual(reconciled.promoted, []);
  assert.equal((await readTask({ query: ledger.query, taskId: "d-race-prep" })).task.state, "prepared");
  ledger.db.close();
});

test("expired acknowledgements for gated or blocked missions time out instead of requeueing", async () => {
  const ledger = createLedger();
  for (const [id, status] of [["m-approval", "approval_required"], ["m-blocked", "blocked"]]) {
    ledger.db.prepare(
      "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', ?, 1, '{}', ?, ?)"
    ).run(id, status, AT, AT);
  }
  ledger.insertDelivery({ id: "d-approval", state: "acknowledged", owner: "old", expires: "2026-12-15T11:59:00.000Z", missionId: "m-approval", attempts: 1 });
  ledger.insertDelivery({ id: "d-blocked", state: "acknowledged", owner: "old", expires: "2026-12-15T11:59:00.000Z", missionId: "m-blocked", attempts: 1 });
  const swept = await sweepExpiredLeases({ query: ledger.query });
  assert.equal(swept.ok, true);
  assert.deepEqual(swept.reconciledAcks, []);
  assert.deepEqual(swept.timedOutAcks.sort(), ["d-approval", "d-blocked"]);
  for (const id of ["d-approval", "d-blocked"]) {
    const row = (await readTask({ query: ledger.query, taskId: id })).task;
    assert.equal(row.state, "timed_out");
    assert.equal(row.last_error, "mission_not_active");
  }
  const audit = await ledger.query("SELECT delivery_id, outcome, reason FROM habitat_ax_ack_reconciliations ORDER BY delivery_id");
  assert.equal(audit.length, 2);
  assert.ok(audit.every((entry) => entry.outcome === "timed_out" && entry.reason === "mission_not_active"));
  ledger.db.close();
});

test("a mission cancelled during the sweep fences the requeue and closes on the next sweep", async () => {
  const ledger = createLedger();
  ledger.db.prepare(
    "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES ('m-active', 'habitat', 'working', 1, '{}', ?, ?)"
  ).run(AT, AT);
  ledger.insertDelivery({ id: "d-cancel-race", state: "acknowledged", owner: "old", expires: "2026-12-15T11:59:00.000Z", missionId: "m-active", attempts: 1 });
  let raced = false;
  const racingQuery = async (sql, params = []) => {
    const rows = await ledger.query(sql, params);
    if (!raced && /SELECT d\.delivery_id/.test(sql)) {
      raced = true;
      ledger.db.prepare("UPDATE habitat_ax_missions SET status = 'rejected' WHERE id = 'm-active'").run();
    }
    return rows;
  };
  const first = await sweepExpiredLeases({ query: racingQuery });
  assert.equal(first.ok, true);
  assert.deepEqual(first.reconciledAcks, []);
  assert.equal((await readTask({ query: ledger.query, taskId: "d-cancel-race" })).task.state, "acknowledged");
  const second = await sweepExpiredLeases({ query: ledger.query });
  assert.deepEqual(second.reconciledAcks, []);
  assert.deepEqual(second.timedOutAcks, ["d-cancel-race"]);
  const audit = await ledger.query("SELECT outcome, reason FROM habitat_ax_ack_reconciliations WHERE delivery_id = 'd-cancel-race'");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].outcome, "timed_out");
  assert.equal(audit[0].reason, "mission_not_active");
  ledger.db.close();
});

test("concurrent sweeps reconcile an expired acknowledgement once at the exact expiry boundary", async () => {
  const ledger = createLedger();
  ledger.db.prepare(
    "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES ('m-boundary', 'habitat', 'planned', 1, '{}', ?, ?)"
  ).run(AT, AT);
  ledger.insertDelivery({ id: "d-boundary", state: "acknowledged", owner: "old", expires: AT, missionId: "m-boundary", attempts: 1 });
  ledger.insertDelivery({ id: "d-future", state: "acknowledged", owner: "old", expires: "2026-12-15T12:00:00.001Z", missionId: "m-boundary", attempts: 1 });
  const results = await Promise.all([
    sweepExpiredLeases({ query: ledger.query }),
    sweepExpiredLeases({ query: ledger.query })
  ]);
  assert.deepEqual(results.flatMap((result) => result.reconciledAcks), ["d-boundary"]);
  assert.equal((await readTask({ query: ledger.query, taskId: "d-future" })).task.state, "acknowledged");
  const audit = await ledger.query("SELECT COUNT(*) AS n FROM habitat_ax_ack_reconciliations WHERE delivery_id = 'd-boundary'");
  assert.equal(Number(audit[0].n), 1);
  ledger.db.close();
});
