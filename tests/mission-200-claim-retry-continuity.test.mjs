import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { registerAxGateway } from "../ax-gateway.mjs";
import {
  acknowledgeExecutionStart,
  acknowledgeTask,
  deliverExpectedTask,
  readTask
} from "../ax-execution-bridge.mjs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createMissionEngine } from "../ax-mission-engine.mjs";
import { approvalSigningFields } from "../ax-mission-policy.mjs";
import { runningControls } from "./helpers/running-controls.mjs";
import { createMission179Stack, request, submit } from "./helpers/mission-181-stack.mjs";
import { runD1AssuranceChecks } from "../scripts/mission-198-d1-assurance.mjs";

// Mission 200: committed start retry continuity, structured fail-closed envelopes for
// pre-reconciliation read failures, and restore payload-digest consistency. All checks use the
// real migration schema, repository, gateway, and SQLite transaction behavior locally.
const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const AT = new Date(NOW).toISOString();
const quiet = { log() {}, warn() {}, error() {} };

async function queuedTask(stack, key) {
  const missions = await stack.issue(["missions:write", "missions:read"]);
  const task = await submit(stack, missions.token, { key, kind: "bridge.probe" });
  return { ...task, missions };
}

function approvalMission(id) {
  const approval = {
    id: "apr_" + id, taskId: "delivery", status: "pending", action: "deploy release 9.8.0",
    target: "production", params: { region: "iad", replicas: 2 },
    expiresAt: new Date(NOW + 10 * 60_000).toISOString()
  };
  const record = {
    id, project: "habitat", objective: "M200 approval pre-read continuity", status: "approval_required",
    version: 1, createdAt: AT, updatedAt: AT, approvals: [approval],
    acceptanceCriteria: [{ statement: "The invariant holds." }],
    tasks: [{
      id: "delivery", title: "deploy release 9.8.0", action: "deploy release 9.8.0", target: "production",
      params: { region: "iad", replicas: 2 }, status: "pending", criteria: [0], dependsOn: [],
      approvalRequired: true, external: false, evidence: [], verificationEvidence: []
    }]
  };
  return { record, approval };
}

function missionSnapshot(db, id) {
  return {
    row: db.prepare("SELECT status, version, record_json FROM habitat_ax_missions WHERE id = ?").get(id) || null,
    events: db.prepare("SELECT type, payload_json FROM habitat_ax_mission_events WHERE mission_id = ? ORDER BY seq").all(id),
    nonces: db.prepare("SELECT nonce, status, decision FROM habitat_ax_approval_nonces WHERE mission_id = ? ORDER BY nonce").all(id),
    ledger: db.prepare("SELECT transition_id, consumed_at FROM habitat_ax_mission_transitions WHERE mission_id = ? ORDER BY expected_version").all(id)
  };
}

test("M200 start 1: gateway start and acknowledge-start replay the exact committed attempt without a second execution", async () => {
  const stack = await createMission179Stack();
  try {
    const task = await queuedTask(stack, "m200_start_gateway_replay");
    const worker = await stack.issue(["tasks:write"]);
    const delivered = await request(stack, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/deliver`, {
      body: { leaseMs: 30_000 }, label: "m200-deliver"
    });
    assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
    const acknowledged = await request(stack, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/acknowledge`, {
      body: {
        receipt: delivered.body.receipt, leaseToken: delivered.body.leaseToken, leaseMs: 45_000
      },
      label: "m200-acknowledge"
    });
    assert.equal(acknowledged.status, 200, JSON.stringify(acknowledged.body));

    const startBody = {
      receipt: delivered.body.receipt, leaseToken: acknowledged.body.leaseToken
    };
    const started = await request(stack, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/start`, {
      body: startBody, label: "m200-start"
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal(started.body.ok, true, JSON.stringify(started.body));
    assert.equal(started.body.state, "running");
    assert.equal(started.body.attempts, 1);
    assert.equal(started.body.receiptVerified, true);
    assert.equal(started.body.executionAttempt.attemptNo, 1);
    assert.equal(started.body.executionAttempt.status, "in_flight");
    assert.equal(started.body.idempotencyKey, "ax-task-" + task.taskId);

    const retryStart = await request(stack, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/start`, {
      body: startBody, label: "m200-start-retry"
    });
    assert.equal(retryStart.status, 200, JSON.stringify(retryStart.body));
    assert.equal(retryStart.body.ok, true, JSON.stringify(retryStart.body));
    assert.equal(retryStart.body.state, "running");
    assert.equal(retryStart.body.replay, true);
    assert.equal(retryStart.body.reconciled, true);
    assert.equal(retryStart.body.executionAttempt.attemptNo, started.body.executionAttempt.attemptNo);
    assert.equal(retryStart.body.executionAttempt.idempotencyKey, started.body.executionAttempt.idempotencyKey);
    assert.equal(retryStart.body.idempotencyKey, started.body.idempotencyKey);
    assert.equal(retryStart.body.leaseToken, started.body.leaseToken);
    assert.equal(retryStart.body.fencingVersion, started.body.fencingVersion);

    const retryAckStart = await request(stack, worker.token, "POST", `/ax/v1/tasks/${task.taskId}/acknowledge-start`, {
      body: startBody, label: "m200-ack-start-retry"
    });
    assert.equal(retryAckStart.status, 200, JSON.stringify(retryAckStart.body));
    assert.equal(retryAckStart.body.ok, true, JSON.stringify(retryAckStart.body));
    assert.equal(retryAckStart.body.replay, true);
    assert.equal(retryAckStart.body.reconciled, true);
    assert.equal(retryAckStart.body.idempotencyKey, started.body.idempotencyKey);

    const attempts = await stack.query(
      "SELECT COUNT(*) AS n FROM habitat_ax_task_execution_attempts WHERE delivery_id = ?",
      [task.taskId]
    );
    assert.equal(Number(attempts[0].n), 1);
    const startedEvents = await stack.query(
      "SELECT COUNT(*) AS n FROM habitat_ax_task_lifecycle_events WHERE delivery_id = ? AND event_type = 'execution.started'",
      [task.taskId]
    );
    assert.equal(Number(startedEvents[0].n), 1);
    const durable = await readTask({ query: stack.query, taskId: task.taskId });
    assert.equal(durable.task.state, "running");
    assert.equal(durable.task.attempts, 1);
  } finally {
    await stack.close();
  }
});

test("M200 start 2: a different owner or stale lease token cannot replay a committed start", async () => {
  const stack = await createMission179Stack();
  try {
    const task = await queuedTask(stack, "m200_start_wrong_owner_token");
    const delivered = await deliverExpectedTask({
      query: stack.query, taskId: task.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now()
    });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    const acknowledged = await acknowledgeTask({
      query: stack.query, taskId: task.taskId, owner: "worker.a", receipt: delivered.receipt,
      leaseToken: delivered.leaseToken, leaseMs: 45_000, now: stack.now()
    });
    assert.equal(acknowledged.ok, true, JSON.stringify(acknowledged));
    const started = await acknowledgeExecutionStart({
      query: stack.query, taskId: task.taskId, owner: "worker.a", receipt: delivered.receipt,
      leaseToken: acknowledged.leaseToken, now: stack.now()
    });
    assert.equal(started.ok, true, JSON.stringify(started));

    const wrongOwner = await acknowledgeExecutionStart({
      query: stack.query, taskId: task.taskId, owner: "worker.b", receipt: delivered.receipt,
      leaseToken: started.leaseToken, now: stack.now()
    });
    assert.equal(wrongOwner.ok, false, JSON.stringify(wrongOwner));
    assert.equal(wrongOwner.code, "task_not_startable");

    const staleToken = await acknowledgeExecutionStart({
      query: stack.query, taskId: task.taskId, owner: "worker.a", receipt: delivered.receipt,
      leaseToken: "lease_" + "b".repeat(32), now: stack.now()
    });
    assert.equal(staleToken.ok, false, JSON.stringify(staleToken));
    assert.equal(staleToken.code, "task_not_startable");

    const attempts = await stack.query(
      "SELECT COUNT(*) AS n FROM habitat_ax_task_execution_attempts WHERE delivery_id = ?",
      [task.taskId]
    );
    assert.equal(Number(attempts[0].n), 1);
  } finally {
    await stack.close();
  }
});

test("M200 read 1: approval mission-read failure returns a retry-safe uncertain envelope, not a raw throw or 500", async () => {
  const stack = await createMission179Stack();
  try {
    const { record, approval } = approvalMission("msn_m200_approval_preread");
    stack.db.prepare(
      "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)"
    ).run(record.id, record.project, record.status, JSON.stringify(record), AT, AT);
    const before = missionSnapshot(stack.db, record.id);
    const flaky = async (sql, params = []) => {
      if (/FROM\s+habitat_ax_missions/i.test(String(sql))) throw new Error("m200_mission_read_down");
      return stack.query(sql, params);
    };
    const store = createMissionRepository({ query: flaky, now: () => AT });
    const engine = createMissionEngine({
      controls: runningControls(), store,
      workforce: { assign: async () => ({ ok: false }), agents: () => [], agent: () => null },
      ownerVerifier: stack.ownerVerifier,
      verifyOwnerDevice: async () => true, ownerDeviceIds: ["owner-1"], now: () => AT, log: quiet
    });
    const attestation = { nonce: "m200_probe_nonce", keyId: "owner-1", mac: "0".repeat(64), issuedAt: AT };

    const direct = await engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id, attestation
    });
    assert.equal(direct.ok, false, JSON.stringify(direct));
    assert.equal(direct.code, "approval_outcome_uncertain");
    assert.equal(direct.uncertain, true);
    assert.equal(direct.retryable, true);
    assert.equal(direct.pending, true);
    assert.equal(direct.committed, null);
    assert.equal(direct.detail, "mission_read_unavailable");
    assert.match(String(direct.operationId || ""), /^ap_[0-9a-f]{32}$/);
    assert.deepEqual(missionSnapshot(stack.db, record.id), before);

    const runtime = {
      approve: (args) => engine.approve(args),
      mission: async () => ({ ok: false, code: "mission_read_down" })
    };
    const app = express();
    app.use(express.json({ limit: "64kb" }));
    registerAxGateway(app, {
      enabled: true, repository: stack.gatewayRepo, missionRuntime: runtime,
      ownerVerifier: stack.ownerVerifier, now: stack.now, log: quiet
    });
    const server = await new Promise((resolve) => {
      const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    });
    server.unref();
    try {
      const base = "http://127.0.0.1:" + server.address().port;
      const token = await stack.issue(["missions:approve", "missions:read"]);
      const response = await request({ base, now: stack.now }, token.token, "POST", `/ax/v1/missions/${record.id}/decision`, {
        body: { decision: "approve", approvalId: approval.id, attestation }, label: "m200-approval-preread"
      });
      assert.equal(response.status, 503, JSON.stringify(response.body));
      assert.equal(response.body.ok, false);
      assert.equal(response.body.code, "approval_outcome_uncertain");
      assert.notEqual(response.body.code, "gateway_handler_failed");
      assert.equal(response.body.uncertain, true);
      assert.equal(response.body.retryable, true);
      assert.equal(response.body.pending, true);
      assert.equal(response.body.committed, null);
      assert.equal(response.body.detail, "mission_read_unavailable");
      assert.equal(response.body.operationId, direct.operationId);
      assert.deepEqual(missionSnapshot(stack.db, record.id), before);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    // Once durable reads recover, the same exact owner-signed operation still commits once.
    const signing = approvalSigningFields({ mission: record, approval, decision: "approve", owner: "owner" });
    const sig = stack.ownerVerifier.sign(signing).attestation;
    const recovered = await createMissionEngine({
      controls: runningControls(), store: createMissionRepository({ query: stack.query, now: () => AT }),
      workforce: { assign: async () => ({ ok: false }), agents: () => [], agent: () => null },
      ownerVerifier: stack.ownerVerifier,
      verifyOwnerDevice: async () => true, ownerDeviceIds: ["owner-1"], now: () => AT, log: quiet
    }).approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id, attestation: sig
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.status, "running");
    const after = missionSnapshot(stack.db, record.id);
    assert.equal(after.row.status, "running");
    assert.equal(after.events.filter((event) => event.type === "mission.approved").length, 1);
  } finally {
    await stack.close();
  }
});

test("M200 read 2: task pre-read failures stay structured and gateway start returns 503 with recovery metadata", async () => {
  const stack = await createMission179Stack();
  try {
    const task = await queuedTask(stack, "m200_start_preread");
    const flaky = async (sql, params = []) => {
      if (/FROM\s+habitat_ax_task_deliveries\s+WHERE\s+delivery_id\s*=\s*\?/i.test(String(sql))) {
        throw new Error("m200_task_read_down");
      }
      return stack.query(sql, params);
    };
    const direct = await acknowledgeExecutionStart({
      query: flaky, taskId: task.taskId, owner: "worker.a", receipt: "rcpt_probe", now: stack.now()
    });
    assert.equal(direct.ok, false, JSON.stringify(direct));
    assert.equal(direct.code, "start_outcome_uncertain");
    assert.equal(direct.uncertain, true);
    assert.equal(direct.retryable, true);
    assert.equal(direct.detail, "task_read_unavailable");

    const receiptFlaky = async (sql, params = []) => {
      if (/SELECT\s+delivery_receipt\s+FROM\s+habitat_ax_task_lifecycle/i.test(String(sql))) {
        throw new Error("m200_receipt_read_down");
      }
      return stack.query(sql, params);
    };
    const receiptFailure = await acknowledgeExecutionStart({
      query: receiptFlaky, taskId: task.taskId, owner: "worker.a", receipt: "rcpt_probe", now: stack.now()
    });
    assert.equal(receiptFailure.ok, false, JSON.stringify(receiptFailure));
    assert.equal(receiptFailure.code, "start_outcome_uncertain");
    assert.equal(receiptFailure.uncertain, true);
    assert.equal(receiptFailure.retryable, true);
    assert.equal(receiptFailure.detail, "receipt_read_unavailable");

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
      const base = "http://127.0.0.1:" + server.address().port;
      const worker = await stack.issue(["tasks:write"]);
      const requestBody = { receipt: "rcpt_probe", leaseToken: "lease_" + "a".repeat(32) };
      for (const route of ["/acknowledge-start", "/start"]) {
        const response = await request({ base, now: stack.now }, worker.token, "POST", `/ax/v1/tasks/${task.taskId}${route}`, {
          body: requestBody, label: "m200-start-preread" + route
        });
        assert.equal(response.status, 503, JSON.stringify(response.body));
        assert.equal(response.body.ok, false);
        assert.equal(response.body.code, "start_outcome_uncertain");
        assert.notEqual(response.body.code, "gateway_handler_failed");
        assert.equal(response.body.uncertain, true);
        assert.equal(response.body.retryable, true);
        assert.equal(response.body.detail, "task_read_unavailable");
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    const durable = await stack.query("SELECT state, attempts FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [task.taskId]);
    assert.equal(durable[0].state, "queued");
    assert.equal(Number(durable[0].attempts), 0);
  } finally {
    await stack.close();
  }
});

test("M200 restore 1: D1 assurance rejects an export whose payload digest does not match canonical payload", async () => {
  const report = await runD1AssuranceChecks();
  assert.equal(report.ok, true, JSON.stringify(report.checks.filter((item) => !item.ok), null, 2));
  const check = report.checks.find((item) => item.name.includes("payload digest that does not match canonical payload"));
  assert.ok(check, "assurance runs the payload digest consistency check");
  assert.equal(check.ok, true, JSON.stringify(check));
  assert.equal(report.checks.filter((item) => !item.ok).length, 0);
});
