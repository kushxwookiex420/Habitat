import test from "node:test";
import assert from "node:assert/strict";

import {
  GATEWAY_SCOPES,
  SCOPE_DESCRIPTIONS,
  TASK_READ_SCOPES,
  issueClientToken,
  normalizeGatewayScopes,
  parseTaskListQuery,
  redactTaskReadback,
  resolveClientToken
} from "../ax-gateway.mjs";
import {
  acknowledgeExecutionStart,
  acknowledgeTask,
  deliverExpectedTask,
  reportProgress
} from "../ax-execution-bridge.mjs";
import { readTask } from "../ax-task-deliveries.mjs";
import {
  commitFor,
  createMission179Stack,
  request,
  submit
} from "./helpers/mission-181-stack.mjs";
import {
  MISSION_READBACK_PROVISION_CONFIRM,
  MISSION_READBACK_SCOPES,
  MISSION_SCOPES,
  READ_SCOPES,
  TASK_WORKER_SCOPES,
  provisionMissionReadbackClient,
  validateMissionReadbackScopes,
  validateReadScopes,
  validateTaskWorkerScopes
} from "../scripts/ax-gateway-client.mjs";

const PROBE_EVIDENCE_SECRETS = Object.freeze({
  provider: "provider-secret-ABC123",
  providerPayload: "provider-sensitive-payload-XYZ",
  bearer: "completionbearertoken12345",
  github: "ghp_" + "a".repeat(36),
  openai: "sk-live-secret1234567890abcdef",
  inline: "inline-evidence-secret-999",
  progressInline: "inline-progress-secret-123",
  progressBearer: "progressbearertoken12345"
});

function eventTypes(history) {
  return history.events.map((event) => event.event_type);
}

function parsedDetail(event) {
  try { return JSON.parse(event.detail); } catch { return null; }
}

test("mission 184: tasks:read authorizes status, history, receipts and redacted completion evidence", async () => {
  const stack = await createMission179Stack();
  try {
    const owner = await stack.issue(["missions:read", "missions:write", "tasks:read"]);
    const worker = await stack.issue(["tasks:write"]);
    const task = await submit(stack, owner.token, {
      key: "mission184_readback_0001", kind: "bridge.probe", commit: commitFor("m184-readback")
    });

    const initial = await request(stack, owner.token, "GET", "/ax/v1/tasks/" + task.taskId);
    assert.equal(initial.status, 200, JSON.stringify(initial.body));
    assert.equal(initial.body.task.delivery_id, task.taskId);
    assert.equal(initial.body.task.state, "queued");
    assert.equal(initial.body.task.mission_id, task.missionId);

    const delivered = await deliverExpectedTask({
      query: stack.query, taskId: task.taskId, owner: worker.clientId, leaseMs: 30000, now: stack.now()
    });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    const acknowledged = await acknowledgeTask({
      query: stack.query, taskId: task.taskId, owner: worker.clientId,
      receipt: delivered.receipt, leaseMs: 45000, leaseToken: delivered.leaseToken, now: stack.now()
    });
    assert.equal(acknowledged.ok, true, JSON.stringify(acknowledged));
    const started = await acknowledgeExecutionStart({
      query: stack.query, taskId: task.taskId, owner: worker.clientId,
      receipt: delivered.receipt, leaseToken: acknowledged.leaseToken, now: stack.now()
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    const activeLeaseToken = started.leaseToken || acknowledged.leaseToken || delivered.leaseToken;
    const activeFencingVersion = started.fencingVersion;
    const progressNote = "progress observation apiKey=" + PROBE_EVIDENCE_SECRETS.progressInline +
      " Bearer " + PROBE_EVIDENCE_SECRETS.progressBearer;
    const progressed = await reportProgress({
      query: stack.query, taskId: task.taskId, owner: worker.clientId,
      note: progressNote, leaseToken: activeLeaseToken, now: stack.now()
    });
    assert.equal(progressed.ok, true, JSON.stringify(progressed));

    const inProgress = await request(stack, owner.token, "GET", "/ax/v1/tasks/" + task.taskId + "/history");
    assert.equal(inProgress.status, 200, JSON.stringify(inProgress.body));
    assert.deepEqual(
      ["task.created", "delivery.receipt_recorded", "receipt.acknowledged", "execution.started", "progress.reported"]
        .every((type) => eventTypes(inProgress.body).includes(type)),
      true
    );
    assert.equal(inProgress.body.lifecycle.receipt_recorded, true);
    assert.equal("delivery_receipt" in inProgress.body.lifecycle, false, "raw receipt is not selected");
    assert.equal(JSON.stringify(inProgress.body).includes(delivered.receipt), false);
    const progressEvent = inProgress.body.events.find((event) => event.event_type === "progress.reported");
    assert.ok(progressEvent, "progress record is readable through history");
    assert.match(String(progressEvent.detail), /\[redacted\]/);
    assert.equal(String(progressEvent.detail).includes(PROBE_EVIDENCE_SECRETS.progressInline), false);
    assert.equal(String(progressEvent.detail).includes(PROBE_EVIDENCE_SECRETS.progressBearer), false);

    const evidence = {
      kind: "bridge.probe",
      status: "completed",
      sideEffects: [],
      simulated: true,
      apiKey: PROBE_EVIDENCE_SECRETS.provider,
      providerPayload: { secret: PROBE_EVIDENCE_SECRETS.providerPayload },
      authorization: "Bearer " + PROBE_EVIDENCE_SECRETS.bearer,
      githubToken: PROBE_EVIDENCE_SECRETS.github,
      openaiKey: PROBE_EVIDENCE_SECRETS.openai,
      leaseToken: activeLeaseToken,
      rawReceipt: delivered.receipt,
      note: "apiKey=" + PROBE_EVIDENCE_SECRETS.inline
    };
    assert.ok(JSON.stringify(evidence).length < 500, "probe evidence fits the real bounded column");
    const completed = await request(stack, worker.token, "POST", "/ax/v1/tasks/" + task.taskId + "/complete", {
      body: { outcome: "completed", evidence, leaseToken: activeLeaseToken, fencingVersion: activeFencingVersion }
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.state, "completed");

    const single = await request(stack, owner.token, "GET", "/ax/v1/tasks/" + task.taskId);
    assert.equal(single.status, 200, JSON.stringify(single.body));
    assert.equal(single.body.task.state, "completed");
    assert.equal(single.body.task.evidence.kind, "bridge.probe");
    assert.equal(single.body.task.evidence.status, "completed");
    assert.deepEqual(single.body.task.evidence.sideEffects, []);
    assert.equal(single.body.task.evidence.simulated, true, "safe completion semantics survive redaction");
    assert.equal(single.body.task.evidence.apiKey, "[redacted]");
    assert.equal(single.body.task.evidence.providerPayload, "[redacted]");
    assert.equal(single.body.task.evidence.authorization, "[redacted]");
    assert.equal(single.body.task.evidence.rawReceipt, "[redacted]");
    assert.equal(single.body.task.evidence.leaseToken, "[redacted]");
    assert.match(String(single.body.task.evidence.note), /\[redacted\]/);

    const history = await request(stack, owner.token, "GET", "/ax/v1/tasks/" + task.taskId + "/history");
    assert.equal(history.status, 200, JSON.stringify(history.body));
    assert.equal(history.body.task.state, "completed");
    assert.equal(history.body.task.evidence.kind, "bridge.probe");
    assert.equal(history.body.task.evidence.status, "completed");
    assert.deepEqual(history.body.task.evidence.sideEffects, []);
    assert.equal(history.body.lifecycle.receipt_recorded, true);
    assert.ok(eventTypes(history.body).includes("completion.recorded"));
    assert.equal(history.body.attempts.length, 1);
    assert.equal(history.body.attempts[0].status, "succeeded");
    const receiptEvent = history.body.events.find((event) => event.event_type === "receipt.acknowledged");
    assert.equal(parsedDetail(receiptEvent)?.receiptVerified, 1, "safe receipt audit metadata is preserved");

    // No secret, raw receipt, lease token, bearer token or provider payload survives in either view.
    const singleText = JSON.stringify(single.body);
    const historyText = JSON.stringify(history.body);
    for (const text of [singleText, historyText]) {
      for (const secret of [
        PROBE_EVIDENCE_SECRETS.provider,
        PROBE_EVIDENCE_SECRETS.providerPayload,
        PROBE_EVIDENCE_SECRETS.bearer,
        PROBE_EVIDENCE_SECRETS.github,
        PROBE_EVIDENCE_SECRETS.openai,
        PROBE_EVIDENCE_SECRETS.inline,
        PROBE_EVIDENCE_SECRETS.progressInline,
        PROBE_EVIDENCE_SECRETS.progressBearer,
        delivered.receipt,
        activeLeaseToken,
        acknowledged.leaseToken
      ]) {
        assert.equal(text.includes(secret), false, "readback leaked a secret: " + secret.slice(0, 12));
      }
      assert.doesNotMatch(text, /\brcpt_[0-9a-f]{32}\b/);
      assert.doesNotMatch(text, /\blease_[0-9a-f]{32}\b/);
      assert.doesNotMatch(text, /\bghp_[A-Za-z0-9]{20,}\b/);
      assert.doesNotMatch(text, /\bsk-live-[A-Za-z0-9_-]{8,}\b/);
    }
    assert.equal("delivery_receipt" in history.body.lifecycle, false);
  } finally {
    await stack.close();
  }
});

test("mission 184: a tasks:read-only lease owner can read and cannot create, claim, acknowledge, progress, complete, retry/recover or start", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read", "tasks:read"]);
    const reader = await stack.issue(["tasks:read"]);
    const task = await submit(stack, missions.token, {
      key: "mission184_readonly_0001", kind: "bridge.probe", commit: commitFor("m184-readonly")
    });
    const delivered = await deliverExpectedTask({
      query: stack.query, taskId: task.taskId, owner: reader.clientId, leaseMs: 30000, now: stack.now()
    });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));

    const statusRead = await request(stack, reader.token, "GET", "/ax/v1/tasks/" + task.taskId);
    assert.equal(statusRead.status, 200, JSON.stringify(statusRead.body));
    assert.equal(statusRead.body.task.delivery_id, task.taskId);
    assert.equal(statusRead.body.task.lease_owner, reader.clientId);
    const historyRead = await request(stack, reader.token, "GET", "/ax/v1/tasks/" + task.taskId + "/history");
    assert.equal(historyRead.status, 200, JSON.stringify(historyRead.body));
    assert.ok(eventTypes(historyRead.body).includes("delivery.receipt_recorded"));
    assert.equal(JSON.stringify(statusRead.body).includes(delivered.receipt), false);
    assert.equal(JSON.stringify(historyRead.body).includes(delivered.receipt), false);

    const before = await readTask({ query: stack.query, taskId: task.taskId });
    assert.equal(before.task.state, "delivered");
    assert.equal(Number(before.task.attempts), 0);

    const attempts = [
      ["POST", "/ax/v1/chatgpt/missions", { body: { idempotencyKey: "cannot_create", spec: {}, delivery: {} } }],
      ["POST", "/ax/v1/tasks/" + task.taskId + "/claim", { body: {} }],
      ["POST", "/ax/v1/tasks/claim-next", { body: {} }],
      ["POST", "/ax/v1/tasks/" + task.taskId + "/claim-expected", { body: {} }],
      ["POST", "/ax/v1/tasks/" + task.taskId + "/deliver", { body: {} }],
      ["POST", "/ax/v1/tasks/" + task.taskId + "/acknowledge", { body: { receipt: delivered.receipt, leaseToken: delivered.leaseToken } }],
      ["POST", "/ax/v1/tasks/" + task.taskId + "/acknowledge-start", { body: { receipt: delivered.receipt, leaseToken: delivered.leaseToken } }],
      ["POST", "/ax/v1/tasks/" + task.taskId + "/start", { body: { receipt: delivered.receipt, leaseToken: delivered.leaseToken } }],
      ["POST", "/ax/v1/tasks/" + task.taskId + "/progress", { body: { note: "read scope must not write", leaseToken: delivered.leaseToken } }],
      ["POST", "/ax/v1/tasks/" + task.taskId + "/renew", { body: { leaseToken: delivered.leaseToken } }],
      ["POST", "/ax/v1/tasks/" + task.taskId + "/complete", { body: { outcome: "completed", evidence: {}, leaseToken: delivered.leaseToken } }],
      ["POST", "/ax/v1/tasks/" + task.taskId + "/uncertain", { body: { reason: "read scope", leaseToken: delivered.leaseToken } }],
      ["POST", "/ax/v1/tasks/" + task.taskId + "/adapter-unavailable", { body: { reason: "read scope", leaseToken: delivered.leaseToken } }],
      ["POST", "/ax/v1/tasks/" + task.taskId + "/recover", { body: { confirm: "requeue", reason: "read scope" } }],
      ["POST", "/ax/v1/recover", { body: {} }]
    ];
    for (const [method, path, options] of attempts) {
      const refused = await request(stack, reader.token, method, path, options);
      assert.equal(refused.status, 403, method + " " + path + " => " + JSON.stringify(refused.body));
      assert.equal(refused.body.code, "gateway_scope_required", method + " " + path);
      assert.equal(JSON.stringify(refused.body).includes(reader.token), false);
    }

    const after = await readTask({ query: stack.query, taskId: task.taskId });
    assert.equal(after.task.state, "delivered", "no mutation endpoint changed the task");
    assert.equal(Number(after.task.attempts), 0);
    const missionRow = await stack.missionRuntime.mission(task.missionId);
    assert.notEqual(missionRow.mission.status, "completed", "no mutation endpoint advanced the mission");
    const tasks = await stack.query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries");
    assert.equal(Number(tasks[0].n), 1, "no task was created through the read-only token");
  } finally {
    await stack.close();
  }
});

test("mission 184: cross-tenant and cross-mission reads are rejected; list ownership filters before pagination and forged actor_id does not bypass mission ownership", async () => {
  const stack = await createMission179Stack();
  try {
    const ownerA = await stack.issue(["missions:read", "missions:write", "tasks:read"]);
    const ownerB = await stack.issue(["missions:read", "missions:write", "tasks:read"]);
    const readerWithoutMission = await stack.issue(["tasks:read"]);
    const a1 = await submit(stack, ownerA.token, {
      key: "mission184_isolation_a1", kind: "bridge.probe", commit: commitFor("m184-a1")
    });
    stack.advance(1000);
    const a2 = await submit(stack, ownerA.token, {
      key: "mission184_isolation_a2", kind: "bridge.probe", commit: commitFor("m184-a2")
    });
    stack.advance(1000);
    const b1 = await submit(stack, ownerB.token, {
      key: "mission184_isolation_b1", kind: "bridge.probe", commit: commitFor("m184-b1")
    });
    stack.advance(1000);
    const b2 = await submit(stack, ownerB.token, {
      key: "mission184_isolation_b2", kind: "bridge.probe", commit: commitFor("m184-b2")
    });

    const listA = await request(stack, ownerA.token, "GET", "/ax/v1/tasks?limit=100");
    assert.equal(listA.status, 200, JSON.stringify(listA.body));
    assert.deepEqual(listA.body.tasks.map((row) => row.delivery_id), [a2.taskId, a1.taskId]);
    assert.ok(listA.body.tasks.every((row) => row.mission_id === a1.missionId || row.mission_id === a2.missionId));

    const listB = await request(stack, ownerB.token, "GET", "/ax/v1/tasks?limit=100");
    assert.equal(listB.status, 200, JSON.stringify(listB.body));
    assert.deepEqual(listB.body.tasks.map((row) => row.delivery_id), [b2.taskId, b1.taskId]);

    // The newest task overall is B's, so a missing pre-LIMIT filter would expose it on A's first page.
    const aPage0 = await request(stack, ownerA.token, "GET", "/ax/v1/tasks?limit=1&offset=0");
    const aPage1 = await request(stack, ownerA.token, "GET", "/ax/v1/tasks?limit=1&offset=1");
    const aPage2 = await request(stack, ownerA.token, "GET", "/ax/v1/tasks?limit=1&offset=2");
    assert.deepEqual(aPage0.body.tasks.map((row) => row.delivery_id), [a2.taskId]);
    assert.deepEqual(aPage1.body.tasks.map((row) => row.delivery_id), [a1.taskId]);
    assert.deepEqual(aPage2.body.tasks, [], "pagination ends at the authorized set, not another client's rows");
    assert.equal(JSON.stringify([aPage0.body, aPage1.body, aPage2.body]).includes(b1.taskId), false);
    assert.equal(JSON.stringify([aPage0.body, aPage1.body, aPage2.body]).includes(b2.taskId), false);

    const statePage = await request(stack, ownerA.token, "GET", "/ax/v1/tasks?state=queued&limit=1&offset=0");
    assert.deepEqual(statePage.body.tasks.map((row) => row.delivery_id), [a2.taskId]);

    // Another client's task and history are indistinguishable from an unknown id.
    const crossSingle = await request(stack, ownerA.token, "GET", "/ax/v1/tasks/" + b1.taskId);
    assert.equal(crossSingle.status, 404);
    assert.equal(crossSingle.body.code, "task_not_found");
    assert.equal(JSON.stringify(crossSingle.body).includes(b1.missionId), false);
    const crossHistory = await request(stack, ownerA.token, "GET", "/ax/v1/tasks/" + b1.taskId + "/history");
    assert.equal(crossHistory.status, 404);
    assert.equal(crossHistory.body.code, "task_not_found");
    assert.equal(JSON.stringify(crossHistory.body).includes(b1.missionId), false);
    const unknown = await request(stack, ownerA.token, "GET", "/ax/v1/tasks/tsk_unknown_identifier");
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.code, crossSingle.body.code, "unknown and foreign ids share the same error code");

    const noMissionSingle = await request(stack, readerWithoutMission.token, "GET", "/ax/v1/tasks/" + a1.taskId);
    assert.equal(noMissionSingle.status, 404);
    const noMissionList = await request(stack, readerWithoutMission.token, "GET", "/ax/v1/tasks");
    assert.equal(noMissionList.status, 200);
    assert.deepEqual(noMissionList.body.tasks, []);

    // Forging actor_id on a task that belongs to another client's mission must not grant access.
    await stack.query("UPDATE habitat_ax_task_deliveries SET actor_id = ? WHERE delivery_id = ?", [ownerA.clientId, b1.taskId]);
    const forgedSingle = await request(stack, ownerA.token, "GET", "/ax/v1/tasks/" + b1.taskId);
    assert.equal(forgedSingle.status, 404, "cross-mission forged actor_id is rejected");
    const forgedHistory = await request(stack, ownerA.token, "GET", "/ax/v1/tasks/" + b1.taskId + "/history");
    assert.equal(forgedHistory.status, 404);
    const forgedList = await request(stack, ownerA.token, "GET", "/ax/v1/tasks?limit=100");
    assert.equal(forgedList.body.tasks.some((row) => row.delivery_id === b1.taskId), false);
    const ownerBStillReads = await request(stack, ownerB.token, "GET", "/ax/v1/tasks/" + b1.taskId);
    assert.equal(ownerBStillReads.status, 200, "the real mission owner still reads its task");

    // A standalone task (mission_id IS NULL) is readable by its actor_id, but never leaks across clients.
    const standaloneId = "tsk_standalone_mission184";
    await stack.query(
      "INSERT INTO habitat_ax_task_deliveries " +
        "(delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, mission_id, created_at, updated_at) " +
        "VALUES (?, 'chatgpt', ?, ?, NULL, 'bridge.probe', ?, 'queued', NULL, ?, ?)",
      [standaloneId, "chatgpt:" + ownerA.clientId + ":standalone184", ownerA.clientId,
        "/habitat-task bridge.probe " + commitFor("m184-standalone"), stack.iso(), stack.iso()]
    );
    const standaloneRead = await request(stack, ownerA.token, "GET", "/ax/v1/tasks/" + standaloneId);
    assert.equal(standaloneRead.status, 200, JSON.stringify(standaloneRead.body));
    assert.equal(standaloneRead.body.task.mission_id, null);
    const standaloneCross = await request(stack, ownerB.token, "GET", "/ax/v1/tasks/" + standaloneId);
    assert.equal(standaloneCross.status, 404);
    const standaloneList = await request(stack, ownerA.token, "GET", "/ax/v1/tasks?limit=100");
    assert.ok(standaloneList.body.tasks.some((row) => row.delivery_id === standaloneId));
    const standaloneBList = await request(stack, ownerB.token, "GET", "/ax/v1/tasks?limit=100");
    assert.equal(standaloneBList.body.tasks.some((row) => row.delivery_id === standaloneId), false);
  } finally {
    await stack.close();
  }
});

test("mission 184: legacy tasks:write retains task readback compatibility but no unrelated read access", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:read", "missions:write", "tasks:read"]);
    const worker = await stack.issue(["tasks:write"]);
    const task = await submit(stack, missions.token, {
      key: "mission184_legacy_0001", kind: "bridge.probe", commit: commitFor("m184-legacy")
    });

    const single = await request(stack, worker.token, "GET", "/ax/v1/tasks/" + task.taskId);
    assert.equal(single.status, 200, JSON.stringify(single.body));
    assert.equal(single.body.task.delivery_id, task.taskId);
    const history = await request(stack, worker.token, "GET", "/ax/v1/tasks/" + task.taskId + "/history");
    assert.equal(history.status, 200, JSON.stringify(history.body));
    const listed = await request(stack, worker.token, "GET", "/ax/v1/tasks?limit=100");
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.ok(listed.body.tasks.some((row) => row.delivery_id === task.taskId));

    const unrelated = [
      ["GET", "/ax/v1/missions", 403],
      ["GET", "/ax/v1/missions/" + task.missionId, 403],
      ["GET", "/ax/v1/escalations", 403],
      ["GET", "/ax/v1/status", 403]
    ];
    for (const [method, path, status] of unrelated) {
      const refused = await request(stack, worker.token, method, path);
      assert.equal(refused.status, status, method + " " + path + " => " + JSON.stringify(refused.body));
      assert.equal(refused.body.code, "gateway_scope_required");
      assert.equal(JSON.stringify(refused.body).includes(worker.token), false);
    }

    const readOnly = await stack.issue(["tasks:read"]);
    const missionReadRefused = await request(stack, readOnly.token, "GET", "/ax/v1/missions/" + task.missionId);
    assert.equal(missionReadRefused.status, 403);
    assert.equal(missionReadRefused.body.code, "gateway_scope_required");

    assert.match(SCOPE_DESCRIPTIONS["tasks:write"], /Legacy compatibility/i);
    assert.match(SCOPE_DESCRIPTIONS["tasks:write"], /readback/i);
    assert.deepEqual(TASK_READ_SCOPES, ["tasks:read", "tasks:write"]);
  } finally {
    await stack.close();
  }
});

test("mission 184: missing and malformed scope data fail closed", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:read", "missions:write", "tasks:read"]);
    const unrelated = await stack.issue(["missions:read"]);
    const task = await submit(stack, missions.token, {
      key: "mission184_missing_scope_0001", kind: "bridge.probe", commit: commitFor("m184-scope")
    });

    const anonymous = await request(stack, null, "GET", "/ax/v1/tasks/" + task.taskId, { authenticated: false });
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.code, "gateway_token_required");

    const missing = await request(stack, unrelated.token, "GET", "/ax/v1/tasks/" + task.taskId);
    assert.equal(missing.status, 403, JSON.stringify(missing.body));
    assert.equal(missing.body.code, "gateway_scope_required");
    assert.equal(missing.body.required, "tasks:read");
    assert.deepEqual(missing.body.accepted, ["tasks:read", "tasks:write"]);

    const missingList = await request(stack, unrelated.token, "GET", "/ax/v1/tasks");
    assert.equal(missingList.status, 403);
    assert.equal(missingList.body.code, "gateway_scope_required");
    const missingHistory = await request(stack, unrelated.token, "GET", "/ax/v1/tasks/" + task.taskId + "/history");
    assert.equal(missingHistory.status, 403);
    assert.equal(missingHistory.body.code, "gateway_scope_required");

    const malformedCases = [
      "tasks:read",
      "tasks:read tasks:write",
      ["tasks:read", "tasks:read"],
      ["tasks:read", "not:a:scope"],
      ["tasks:read", 7],
      null,
      undefined,
      { includes: () => true }
    ];
    for (const malformed of malformedCases) {
      assert.equal(normalizeGatewayScopes(malformed).code, "gateway_scopes_invalid");
    }
    assert.equal(normalizeGatewayScopes(["tasks:read"]).ok, true);
    assert.deepEqual(normalizeGatewayScopes([]), { ok: true, scopes: [] });

    const issued = await stack.issue(["tasks:read"]);
    const baseClient = await stack.gatewayRepo.getClient(issued.clientId);
    for (const malformed of malformedCases) {
      const fakeRepository = {
        getClient: async () => ({ ...baseClient, scopes: malformed }),
        touchClient: async () => {}
      };
      const resolved = await resolveClientToken({
        repository: fakeRepository, authorization: "Bearer " + issued.token, scope: "tasks:read"
      });
      assert.equal(resolved.ok, false, "malformed scope " + JSON.stringify(malformed) + " must fail closed");
      assert.equal(resolved.code, "gateway_scopes_invalid");
      assert.equal(resolved.status, 403);
      const unscoped = await resolveClientToken({
        repository: fakeRepository, authorization: "Bearer " + issued.token
      });
      assert.equal(unscoped.ok, false, "malformed scope fails closed even before a scope check");
      assert.equal(unscoped.code, "gateway_scopes_invalid");
    }

    // Stored duplicate/unknown scopes are rejected on the real HTTP path, not reinterpreted.
    const storedMalformed = await stack.issue(["tasks:read"]);
    for (const stored of ["tasks:read tasks:read", "tasks:read not:a:scope", "tasks:read\t tasks:write"]) {
      await stack.query("UPDATE habitat_ax_gateway_clients SET scopes = ? WHERE id = ?", [stored, storedMalformed.clientId]);
      const response = await request(stack, storedMalformed.token, "GET", "/ax/v1/tasks/" + task.taskId);
      assert.equal(response.status, 403, stored + " => " + JSON.stringify(response.body));
      assert.equal(response.body.code, "gateway_scopes_invalid");
      assert.equal(JSON.stringify(response.body).includes(storedMalformed.token), false);
    }

    const nonArrayIssue = await issueClientToken({ repository: stack.gatewayRepo, label: "invalid", scopes: "tasks:read" });
    assert.equal(nonArrayIssue.ok, false);
    assert.equal(nonArrayIssue.code, "scopes_required");
    const duplicateIssue = await issueClientToken({ repository: stack.gatewayRepo, label: "invalid", scopes: ["tasks:read", "tasks:read"] });
    assert.equal(duplicateIssue.ok, false);
    assert.equal(duplicateIssue.code, "scope_duplicate");
  } finally {
    await stack.close();
  }
});

test("mission 184: malformed query parameters and identifiers are rejected without leaking and pagination stays deterministic", async () => {
  const stack = await createMission179Stack();
  try {
    const owner = await stack.issue(["missions:read", "missions:write", "tasks:read"]);
    const first = await submit(stack, owner.token, {
      key: "mission184_query_0001", kind: "bridge.probe", commit: commitFor("m184-query-1")
    });
    stack.advance(1000);
    const second = await submit(stack, owner.token, {
      key: "mission184_query_0002", kind: "bridge.probe", commit: commitFor("m184-query-2")
    });

    const invalidQueries = [
      ["?state=nonsense", "task_state_invalid"],
      ["?state=", "task_state_invalid"],
      ["?limit=0", "task_limit_invalid"],
      ["?limit=101", "task_limit_invalid"],
      ["?limit=abc", "task_limit_invalid"],
      ["?limit=1.5", "task_limit_invalid"],
      ["?limit=-1", "task_limit_invalid"],
      ["?limit=+1", "task_limit_invalid"],
      ["?limit=1&limit=2", "task_query_invalid"],
      ["?offset=-1", "task_offset_invalid"],
      ["?offset=1000001", "task_offset_invalid"],
      ["?offset=abc", "task_offset_invalid"],
      ["?offset=1.5", "task_offset_invalid"],
      ["?offset=1&offset=2", "task_query_invalid"],
      ["?unknown=1", "task_query_invalid"],
      ["?limit[foo]=1", "task_query_invalid"]
    ];
    for (const [query, code] of invalidQueries) {
      const response = await request(stack, owner.token, "GET", "/ax/v1/tasks" + query);
      assert.equal(response.status, 400, query + " => " + JSON.stringify(response.body));
      assert.equal(response.body.code, code, query);
      assert.equal("tasks" in response.body, false, "invalid query never returns task rows");
    }

    const valid = await request(stack, owner.token, "GET", "/ax/v1/tasks?limit=2&offset=0&state=queued");
    assert.equal(valid.status, 200, JSON.stringify(valid.body));
    assert.deepEqual(valid.body.tasks.map((row) => row.delivery_id), [second.taskId, first.taskId], "created_at DESC then delivery_id DESC");
    assert.equal(valid.body.limit, 2);
    assert.equal(valid.body.offset, 0);

    const zeroLimitParsed = parseTaskListQuery({ limit: "0001", offset: "0", state: "queued" });
    assert.deepEqual(zeroLimitParsed, { ok: true, state: "queued", limit: 1, offset: 0 });

    for (const rawId of ["tsk_does_not_exist", "tsk_'%20OR%20'1'='1", "tsk_%2E%2E%2Fescape"]) {
      const response = await request(stack, owner.token, "GET", "/ax/v1/tasks/" + rawId);
      assert.equal(response.status, 404, rawId);
      assert.equal(response.body.code, "task_not_found");
      assert.equal("task" in response.body, false);
    }
    const historyUnknown = await request(stack, owner.token, "GET", "/ax/v1/tasks/tsk_does_not_exist/history");
    assert.equal(historyUnknown.status, 404);
    assert.equal(historyUnknown.body.code, "task_not_found");
    assert.equal("events" in historyUnknown.body, false);

    // A stale reference to a task id that never belonged to this client remains a 404 after writes.
    const delivered = await deliverExpectedTask({
      query: stack.query, taskId: first.taskId, owner: owner.clientId, leaseMs: 30000, now: stack.now()
    });
    assert.equal(delivered.ok, true);
    const unrelatedReader = await stack.issue(["tasks:read"]);
    const staleOther = await request(stack, unrelatedReader.token, "GET", "/ax/v1/tasks/" + first.taskId);
    assert.equal(staleOther.status, 404);
  } finally {
    await stack.close();
  }
});

test("mission 184: redaction preserves audit facts while removing secret-shaped values and parsed JSON payloads", () => {
  const redacted = redactTaskReadback({
    ok: true,
    lifecycle: { receipt_recorded: true, receiptVerified: 1, delivery_receipt: "rcpt_" + "b".repeat(32) },
    events: [{
      event_type: "completion.recorded",
      from_state: "running",
      to_state: "completed",
      detail: JSON.stringify({
        outcome: "completed",
        evidence: JSON.stringify({
          kind: "bridge.probe", status: "completed", sideEffects: [],
          providerPayload: { nested: "provider-sensitive" }, authorization: "Bearer abcdefghijklmnop",
          rawReceipt: "rcpt_" + "c".repeat(32)
        })
      })
    }],
    note: "api_key=plainsecretvalue and sk-proj-" + "z".repeat(24),
    urls: "https://user:password@example.test/path",
    attempts: [{ status: "completed", leaseToken: "lease_" + "d".repeat(32) }]
  });
  assert.equal(redacted.ok, true);
  assert.equal(redacted.lifecycle.receipt_recorded, true);
  assert.equal(redacted.lifecycle.receiptVerified, 1);
  assert.equal(redacted.lifecycle.delivery_receipt, "[redacted]");
  assert.equal(redacted.events[0].event_type, "completion.recorded");
  assert.equal(redacted.events[0].from_state, "running");
  assert.equal(redacted.events[0].to_state, "completed");
  const detail = JSON.parse(redacted.events[0].detail);
  assert.equal(detail.outcome, "completed");
  const evidence = JSON.parse(detail.evidence);
  assert.equal(evidence.kind, "bridge.probe");
  assert.equal(evidence.status, "completed");
  assert.deepEqual(evidence.sideEffects, []);
  assert.equal(evidence.providerPayload, "[redacted]");
  assert.equal(evidence.authorization, "[redacted]");
  assert.equal(evidence.rawReceipt, "[redacted]");
  const text = JSON.stringify(redacted);
  for (const secret of ["plainsecretvalue", "z".repeat(24), "abcdefghijklmnop", "c".repeat(32), "d".repeat(32), "provider-sensitive", "password"]) {
    assert.equal(text.includes(secret), false, "redaction left " + secret.slice(0, 10));
  }
});

test("mission 184: dedicated mission-readback provisioning is explicit, exact and does not widen existing clients", async () => {
  assert.ok(GATEWAY_SCOPES.includes("tasks:read"));
  assert.ok(SCOPE_DESCRIPTIONS["tasks:read"]);
  assert.deepEqual(MISSION_SCOPES, ["missions:read", "missions:write"]);
  assert.deepEqual(READ_SCOPES, ["status:read", "cockpit:read", "pipeline:read", "vision:read", "browser:read", "workforce:read"]);
  assert.deepEqual(TASK_WORKER_SCOPES, ["tasks:write"]);
  assert.deepEqual(MISSION_READBACK_SCOPES, ["missions:read", "missions:write", "tasks:read"]);

  assert.equal(validateReadScopes(["tasks:read"]).code, "scope_not_permitted", "the read-only control-center client is not widened");
  assert.equal(validateMissionScopesUnchanged(), true);
  assert.equal(validateTaskWorkerScopes(["tasks:write", "tasks:read"]).code, "task_worker_scope_must_be_exactly_tasks_write");
  assert.equal(validateMissionReadbackScopes().ok, true);
  assert.equal(validateMissionReadbackScopes(["missions:read", "missions:write", "tasks:write"]).ok, false);
  assert.equal(validateMissionReadbackScopes(["tasks:read"]).ok, false);

  const audits = [];
  const clients = [];
  const fakeRepository = {
    async createClient(client) { clients.push(client); return { ...client, createdAt: "2026-12-16T00:00:00.000Z" }; },
    async appendAudit(entry) { audits.push(entry); }
  };
  const env = { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), HABITAT_D1_API_TOKEN: "fake-token-not-used" };
  const wrongConfirm = await provisionMissionReadbackClient({ repository: fakeRepository, confirm: "wrong", env });
  assert.equal(wrongConfirm.ok, false);
  assert.equal(wrongConfirm.code, "owner_approval_required");
  const issued = await provisionMissionReadbackClient({
    repository: fakeRepository, confirm: MISSION_READBACK_PROVISION_CONFIRM, label: "mission-readback-test", env
  });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  assert.deepEqual(issued.scopes, ["missions:read", "missions:write", "tasks:read"]);
  assert.equal(issued.scopes.includes("tasks:write"), false, "readback credential never grants task mutation");
  assert.equal(clients.length, 1);
  assert.deepEqual(clients[0].scopes, ["missions:read", "missions:write", "tasks:read"]);
  assert.equal(audits[0].path, "client:provision-mission-readback");
  assert.deepEqual(audits[0].detail.scopes, ["missions:read", "missions:write", "tasks:read"]);
});

function validateMissionScopesUnchanged() {
  assert.equal(validateMissionReadbackScopes(["missions:read", "missions:write"]).ok, false);
  assert.equal(validateMissionReadbackScopes(["missions:read", "missions:write", "tasks:read", "tasks:write"]).ok, false);
  return true;
}
