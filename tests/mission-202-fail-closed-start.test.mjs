import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { registerAxGateway } from "../ax-gateway.mjs";
import {
  claimExpectedTask,
  claimNextTask,
  claimTask,
  DIRECTIVE_MARKER,
  intakeGithubEvent,
  readTask,
  startTask,
  sweepExpiredLeases,
  TASK_MIGRATION,
  taskBridgeAvailable,
  taskBridgeSchemaState
} from "../ax-task-deliveries.mjs";
import { acknowledgeExecutionStart } from "../ax-execution-bridge.mjs";
import { executeOnce } from "../ax-runtime.mjs";
import { createMission179Stack, request, submit } from "./helpers/mission-181-stack.mjs";

// Mission 202: schema-probe errors must be distinguishable from positive legacy-schema absence.
// Uncertain schema reads and mission-table read failures fail closed with structured uncertainty,
// no legacy fallback, and no durable mutation. Serial, concurrent, retry-after-commit and recovery
// paths use the real migration schema, repository, gateway and SQLite behavior locally.
const quiet = { log() {}, warn() {}, error() {} };

const SCHEMA_PROBE = /^\s*SELECT name FROM sqlite_master WHERE type = 'table' AND name IN \(\?, \?, \?, \?, \?\)/i;
const MISSION_READ = /^\s*SELECT 1 FROM habitat_ax_missions LIMIT 1/i;

function schemaOutage(stack) {
  return async (sql, params = []) => {
    if (SCHEMA_PROBE.test(String(sql))) throw new Error("m202_schema_probe_read_down");
    return stack.query(sql, params);
  };
}

function partialSchema(stack) {
  return async (sql, params = []) => {
    if (SCHEMA_PROBE.test(String(sql))) {
      return [{ name: "habitat_ax_task_lifecycle" }, { name: "habitat_ax_task_leases" }];
    }
    return stack.query(sql, params);
  };
}

function missionReadOutage(stack) {
  return async (sql, params = []) => {
    if (MISSION_READ.test(String(sql))) throw new Error("m202_mission_table_read_down");
    return stack.query(sql, params);
  };
}

function absentSchema(stack) {
  return async (sql, params = []) => {
    if (SCHEMA_PROBE.test(String(sql))) return [];
    return stack.query(sql, params);
  };
}

async function queuedMissionTask(stack, key) {
  const missions = await stack.issue(["missions:write", "missions:read"]);
  const task = await submit(stack, missions.token, { key, kind: "bridge.probe" });
  return { ...task, missions };
}

async function insertMissionlessTask(stack, id) {
  const at = new Date(stack.now()).toISOString();
  stack.db.prepare(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, created_at, updated_at) " +
      "VALUES (?, 'github', ?, '1', NULL, 'bridge.probe', '/habitat-task bridge.probe', 'queued', 0, NULL, NULL, NULL, ?, ?)"
  ).run(id, "gh-" + id, at, at);
}

async function prepareAcknowledged(stack, taskId, worker) {
  const delivered = await request(stack, worker.token, "POST", `/ax/v1/tasks/${taskId}/deliver`, {
    body: { leaseMs: 30_000 }, label: "m202-deliver"
  });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  const acknowledged = await request(stack, worker.token, "POST", `/ax/v1/tasks/${taskId}/acknowledge`, {
    body: { receipt: delivered.body.receipt, leaseToken: delivered.body.leaseToken, leaseMs: 45_000 },
    label: "m202-acknowledge"
  });
  assert.equal(acknowledged.status, 200, JSON.stringify(acknowledged.body));
  return { receipt: delivered.body.receipt, leaseToken: acknowledged.body.leaseToken };
}

async function withGateway(stack, query, fn) {
  const app = express();
  app.use(express.json({ limit: "64kb" }));
  registerAxGateway(app, {
    enabled: true,
    repository: { ...stack.gatewayRepo, query },
    missionRuntime: stack.missionRuntime,
    ownerVerifier: stack.ownerVerifier,
    now: stack.now,
    log: quiet
  });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  server.unref();
  try {
    return await fn("http://127.0.0.1:" + server.address().port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function durableCounts(stack, taskId) {
  const row = stack.db.prepare("SELECT state, attempts FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(taskId);
  const attempts = stack.db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_task_execution_attempts WHERE delivery_id = ?").get(taskId);
  const events = stack.db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_task_lifecycle_events WHERE delivery_id = ? AND event_type = 'execution.started'").get(taskId);
  return {
    state: row.state, taskAttempts: Number(row.attempts),
    executionAttemptRows: Number(attempts.n), executionStartedEvents: Number(events.n)
  };
}

function assertUncertainStart(result, detail = "schema_probe_unavailable") {
  assert.equal(result.ok, false);
  assert.equal(result.code, "start_outcome_uncertain");
  assert.equal(result.uncertain, true);
  assert.equal(result.retryable, true);
  assert.equal(result.committed, null);
  assert.equal(result.detail, detail);
}

async function legacyDb() {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("../migrations/" + TASK_MIGRATION + ".sql", import.meta.url), "utf8"));
  database.exec(readFileSync(new URL("../migrations/0036_ax_lease_clock.sql", import.meta.url), "utf8"));
  const query = async (sql, params = []) => {
    const statement = database.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
  return { database, query };
}

test("M202 schema outage 1: repeated and concurrent start requests fail closed without legacy fallback or mutation", async () => {
  const stack = await createMission179Stack();
  try {
    const task = await queuedMissionTask(stack, "m202_schema_outage");
    const worker = await stack.issue(["tasks:write"]);
    const auth = await prepareAcknowledged(stack, task.taskId, worker);
    const flaky = schemaOutage(stack);

    assert.deepEqual(await taskBridgeSchemaState(flaky), {
      ok: false, code: "bridge_schema_unavailable", uncertain: true, retryable: true,
      detail: "schema_probe_unavailable"
    });
    assert.equal(await taskBridgeAvailable(flaky), false);

    for (let i = 0; i < 3; i += 1) {
      assertUncertainStart(await startTask({ query: flaky, taskId: task.taskId, owner: worker.clientId, now: stack.now() }));
      assertUncertainStart(await acknowledgeExecutionStart({
        query: flaky, taskId: task.taskId, owner: worker.clientId,
        receipt: auth.receipt, leaseToken: auth.leaseToken, now: stack.now()
      }));
    }
    const legacyRefusals = await Promise.all([
      claimTask({ query: flaky, taskId: task.taskId, owner: worker.clientId, now: stack.now() }),
      claimExpectedTask({ query: flaky, taskId: task.taskId, owner: worker.clientId, now: stack.now() }),
      claimNextTask({ query: flaky, owner: worker.clientId, now: stack.now() }),
      sweepExpiredLeases({ query: flaky, now: stack.now() }),
      executeOnce({ query: flaky, coordinator: null, agentId: "a", adapter: null, checkpoints: null, wakeKey: "m202", workerId: "m202-worker" })
    ]);
    for (const result of legacyRefusals.slice(0, 3)) {
      assert.equal(result.ok, false);
      assert.equal(result.code, "claim_outcome_uncertain");
      assert.equal(result.uncertain, true);
      assert.equal(result.retryable, true);
    }
    assert.equal(legacyRefusals[3].code, "sweep_outcome_uncertain");
    assert.equal(legacyRefusals[3].retryable, true);
    assert.deepEqual(legacyRefusals[3].uncertain, [], "sweep keeps its uncertain-task list shape");
    assert.equal(legacyRefusals[4].code, "bridge_schema_unavailable");
    assert.equal(legacyRefusals[4].uncertain, true);
    assert.deepEqual(durableCounts(stack, task.taskId), {
      state: "acknowledged", taskAttempts: 0, executionAttemptRows: 0, executionStartedEvents: 0
    });

    await withGateway(stack, flaky, async (base) => {
      const responses = await Promise.all([
        request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/start`, { body: {} }),
        request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/start`, { body: {} }),
        request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/acknowledge-start`, { body: auth }),
        request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/acknowledge-start`, { body: auth })
      ]);
      for (const response of responses) {
        assert.equal(response.status, 503, JSON.stringify(response.body));
        assert.equal(response.body.code, "start_outcome_uncertain");
        assert.equal(response.body.uncertain, true);
        assert.equal(response.body.retryable, true);
        assert.equal(response.body.committed, null);
        assert.equal(response.body.detail, "schema_probe_unavailable");
        assert.equal(response.body.leaseToken ?? null, null);
        assert.equal(response.body.executionAttempt ?? null, null);
      }
    });
    assert.deepEqual(durableCounts(stack, task.taskId), {
      state: "acknowledged", taskAttempts: 0, executionAttemptRows: 0, executionStartedEvents: 0
    });

    // Recovery commits exactly once, then an interrupted schema probe during retry stays uncertain
    // and cannot create a second attempt. A later healthy retry reconciles to the same attempt.
    let started;
    await withGateway(stack, stack.query, async (base) => {
      const response = await request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/start`, { body: auth });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      started = response.body;
      assert.equal(started.attempts, 1);
      assert.equal(started.executionAttempt.attemptNo, 1);
    });
    assert.deepEqual(durableCounts(stack, task.taskId), {
      state: "running", taskAttempts: 1, executionAttemptRows: 1, executionStartedEvents: 1
    });

    await withGateway(stack, flaky, async (base) => {
      const interrupted = await request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/start`, { body: auth });
      assert.equal(interrupted.status, 503, JSON.stringify(interrupted.body));
      assert.equal(interrupted.body.code, "start_outcome_uncertain");
      assert.equal(interrupted.body.detail, "schema_probe_unavailable");
      assert.equal(interrupted.body.uncertain, true);
    });
    assert.deepEqual(durableCounts(stack, task.taskId), {
      state: "running", taskAttempts: 1, executionAttemptRows: 1, executionStartedEvents: 1
    });

    await withGateway(stack, stack.query, async (base) => {
      const replays = await Promise.all([
        request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/start`, { body: auth }),
        request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/start`, { body: auth }),
        request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/start`, { body: auth })
      ]);
      for (const replay of replays) {
        assert.equal(replay.status, 200, JSON.stringify(replay.body));
        assert.equal(replay.body.replay, true);
        assert.equal(replay.body.executionAttempt.attemptNo, 1);
        assert.equal(replay.body.leaseToken, started.leaseToken);
        assert.equal(replay.body.fencingVersion, started.fencingVersion);
        assert.equal(replay.body.idempotencyKey, started.idempotencyKey);
      }
    });
    assert.deepEqual(durableCounts(stack, task.taskId), {
      state: "running", taskAttempts: 1, executionAttemptRows: 1, executionStartedEvents: 1
    });
  } finally {
    await stack.close();
  }
});

test("M202 missionless read 2: mission-table read failures return structured uncertainty with no mutation, repeated and concurrent", async () => {
  const stack = await createMission179Stack();
  try {
    const taskId = "tsk_m202_missionless_read";
    await insertMissionlessTask(stack, taskId);
    const worker = await stack.issue(["tasks:write"]);
    const auth = await prepareAcknowledged(stack, taskId, worker);
    const flaky = missionReadOutage(stack);

    for (let i = 0; i < 3; i += 1) {
      const direct = await acknowledgeExecutionStart({
        query: flaky, taskId, owner: worker.clientId,
        receipt: auth.receipt, leaseToken: auth.leaseToken, now: stack.now()
      });
      assertUncertainStart(direct, "mission_read_unavailable");
      assert.deepEqual(await startTask({ query: flaky, taskId, owner: worker.clientId, leaseToken: auth.leaseToken, now: stack.now() }), direct);
    }
    assert.deepEqual(durableCounts(stack, taskId), {
      state: "acknowledged", taskAttempts: 0, executionAttemptRows: 0, executionStartedEvents: 0
    });

    await withGateway(stack, flaky, async (base) => {
      const responses = await Promise.all([
        request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${taskId}/start`, { body: auth }),
        request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${taskId}/start`, { body: auth }),
        request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${taskId}/acknowledge-start`, { body: auth }),
        request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${taskId}/acknowledge-start`, { body: auth })
      ]);
      for (const response of responses) {
        assert.equal(response.status, 503, JSON.stringify(response.body));
        assert.equal(response.body.code, "start_outcome_uncertain");
        assert.equal(response.body.uncertain, true);
        assert.equal(response.body.retryable, true);
        assert.equal(response.body.committed, null);
        assert.equal(response.body.detail, "mission_read_unavailable");
      }
      const repeated = await request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${taskId}/start`, { body: auth });
      assert.equal(repeated.status, 503, JSON.stringify(repeated.body));
      assert.equal(repeated.body.detail, "mission_read_unavailable");
    });
    assert.deepEqual(durableCounts(stack, taskId), {
      state: "acknowledged", taskAttempts: 0, executionAttemptRows: 0, executionStartedEvents: 0
    });

    let started;
    await withGateway(stack, stack.query, async (base) => {
      const response = await request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${taskId}/start`, { body: auth });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      started = response.body;
      const replay = await request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${taskId}/start`, { body: auth });
      assert.equal(replay.status, 200, JSON.stringify(replay.body));
      assert.equal(replay.body.replay, true);
      assert.equal(replay.body.executionAttempt.attemptNo, 1);
      assert.equal(replay.body.leaseToken, started.leaseToken);
      assert.equal(replay.body.fencingVersion, started.fencingVersion);
    });
    assert.deepEqual(durableCounts(stack, taskId), {
      state: "running", taskAttempts: 1, executionAttemptRows: 1, executionStartedEvents: 1
    });
  } finally {
    await stack.close();
  }
});

test("M202 partial schema 3: incomplete bridge tables fail closed and never use legacy start", async () => {
  const stack = await createMission179Stack();
  try {
    const task = await queuedMissionTask(stack, "m202_partial_schema");
    const worker = await stack.issue(["tasks:write"]);
    const auth = await prepareAcknowledged(stack, task.taskId, worker);
    const partial = partialSchema(stack);

    const state = await taskBridgeSchemaState(partial);
    assert.equal(state.ok, true);
    assert.equal(state.state, "incomplete");
    assert.equal(state.bridge, false);

    const directStart = await startTask({ query: partial, taskId: task.taskId, owner: worker.clientId, now: stack.now() });
    assert.equal(directStart.ok, false);
    assert.equal(directStart.code, "bridge_schema_incomplete");
    assert.equal(directStart.retryable, false);
    const directAckStart = await acknowledgeExecutionStart({
      query: partial, taskId: task.taskId, owner: worker.clientId,
      receipt: auth.receipt, leaseToken: auth.leaseToken, now: stack.now()
    });
    assert.equal(directAckStart.code, "bridge_schema_incomplete");

    await withGateway(stack, partial, async (base) => {
      const responses = await Promise.all([
        request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/start`, { body: {} }),
        request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/acknowledge-start`, { body: auth }),
        request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/start`, { body: auth })
      ]);
      for (const response of responses) {
        assert.equal(response.status, 503, JSON.stringify(response.body));
        assert.equal(response.body.code, "bridge_schema_incomplete");
        assert.equal(response.body.retryable, false);
        assert.equal(response.body.leaseToken ?? null, null);
        assert.equal(response.body.executionAttempt ?? null, null);
      }
    });
    assert.deepEqual(durableCounts(stack, task.taskId), {
      state: "acknowledged", taskAttempts: 0, executionAttemptRows: 0, executionStartedEvents: 0
    });
  } finally {
    await stack.close();
  }
});

test("M202 legacy compatibility 4: positive schema absence keeps legacy start working without bridge tables", async () => {
  const { database, query } = await legacyDb();
  try {
    const NOW = Date.parse("2026-12-17T12:00:00.000Z");
    const payload = {
      action: "created",
      repository: { full_name: "kushxwookiex420/Habitat" },
      sender: { id: 244590000, login: "kushxwookiex420" },
      issue: { number: 149 },
      comment: { body: DIRECTIVE_MARKER + " bridge.probe" }
    };
    const intake = await intakeGithubEvent({
      query, event: "issue_comment", deliveryId: "m202-legacy-delivery", payload,
      allowActorIds: [244590000], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149], now: () => NOW
    });
    assert.equal(intake.ok, true, JSON.stringify(intake));
    const schema = await taskBridgeSchemaState(query);
    assert.equal(schema.ok, true);
    assert.equal(schema.state, "absent");
    assert.equal(schema.bridge, false);
    assert.equal(await taskBridgeAvailable(query), false);

    const claimed = await claimNextTask({ query, owner: "legacy-worker", now: () => NOW });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    assert.equal(claimed.state, "acknowledged");
    const started = await startTask({ query, taskId: intake.taskId, owner: "legacy-worker", now: () => NOW });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.state, "running");
    assert.equal(started.attempts, 1);
    assert.equal(started.leaseToken, null);
    assert.equal(started.executionAttempt, null);
    const task = await readTask({ query, taskId: intake.taskId });
    assert.equal(task.task.state, "running");

    // The gateway legacy branch also stays reachable only when schema absence is positively known.
    const stack = await createMission179Stack();
    try {
      const missionTask = await queuedMissionTask(stack, "m202_positive_absence_route");
      const worker = await stack.issue(["tasks:write"]);
      await prepareAcknowledged(stack, missionTask.taskId, worker);
      await withGateway(stack, absentSchema(stack), async (base) => {
        const response = await request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${missionTask.taskId}/start`, { body: {} });
        assert.equal(response.status, 200, JSON.stringify(response.body));
        assert.equal(response.body.ok, true);
        assert.equal(response.body.state, "running");
        assert.equal(response.body.attempts, 1);
      });
    } finally {
      await stack.close();
    }
  } finally {
    database.close();
  }
});
