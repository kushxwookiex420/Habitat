import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { registerAxGateway } from "../ax-gateway.mjs";
import { createGatewayRepository } from "../d1-gateway-repository.mjs";
import { createOwnerAttestation } from "../ax-owner-attestation.mjs";
import {
  approveStatement, applyStatement, attestationFields,
  RECOVERY_TASK_ID, RECOVERY_MISSION_ID, RECOVERY_COMMIT_SHA, RECOVERY_DIRECTIVE
} from "../ax-task-recovery.mjs";

// Mission 185 security regression: the task-recovery path is exercised over the real migration
// schema 0011/0012/0014/0025 + 0036..0041, including the 0039 blocked-recovery guard, the narrowed
// 0041 guard and the 0041 recovery-completion trigger. No fake columns or tables are added.
const NOW = Date.now();
const AT = new Date(NOW).toISOString();
const EXPIRED_LEASE = "2026-12-12T20:17:20.706Z";
const REAL_FETCH = globalThis.fetch;
const OWNER_SECRET = "z".repeat(48);
const OTHER_SECRET = "y".repeat(48);
const LEASE_TOKEN = "lease_" + "a".repeat(32);
const MIGRATIONS = [
  "0011_ax_missions.sql",
  "0012_ax_gateway.sql",
  "0014_ax_gateway_rate_limits.sql",
  "0025_ax_task_deliveries.sql",
  "0036_ax_lease_clock.sql",
  "0037_ax_ack_reconciliations.sql",
  "0038_ax_execution_bridge.sql",
  "0039_ax_execution_bridge_hardening.sql",
  "0040_ax_execution_bridge_escalation.sql",
  "0041_ax_task_recoveries.sql"
];

process.env.HABITAT_OWNER_ATTESTATION_KEY = OWNER_SECRET;
delete process.env.HABITAT_OWNER_ATTESTATION_KEYS;
delete process.env.HABITAT_OWNER_ATTESTATION_REVOKED_KEYS;

function queryFor(db) {
  return async function query(sql, params = []) {
    const statement = db.prepare(String(sql));
    const text = String(sql).trim().toUpperCase();
    if (text.startsWith("SELECT") || text.includes("RETURNING")) return statement.all(...params);
    statement.run(...params);
    return [];
  };
}

function runs() {
  return [
    { id: 501, path: ".github/workflows/ax-pr-checks.yml", name: "AX PR checks", head_sha: RECOVERY_COMMIT_SHA, headSha: RECOVERY_COMMIT_SHA, status: "completed", conclusion: "success", updated_at: "2026-12-12T20:05:00Z", updatedAt: "2026-12-12T20:05:00Z" },
    { id: 502, path: ".github/workflows/test_runner.yml", name: "Habitat Build Test", head_sha: RECOVERY_COMMIT_SHA, headSha: RECOVERY_COMMIT_SHA, status: "completed", conclusion: "success", updated_at: "2026-12-12T20:06:00Z", updatedAt: "2026-12-12T20:06:00Z" }
  ];
}

function githubResponse(workflowRuns = runs()) {
  return { ok: true, status: 200, json: async () => ({ total_count: workflowRuns.length, workflow_runs: workflowRuns }) };
}

function seedAttempt(db) {
  db.prepare(
    "INSERT INTO habitat_ax_task_execution_attempts (delivery_id, attempt_no, lease_owner, idempotency_key, status, evidence, started_at, finished_at, updated_at) " +
    "VALUES (?, 1, 'legacy-worker', 'idem-m185-0001', 'uncertain', 'prior-attempt-proof', ?, ?, ?)"
  ).run(RECOVERY_TASK_ID, AT, AT, AT);
}

function seedEscalation(db) {
  db.prepare(
    "INSERT INTO habitat_ax_task_escalations (escalation_id, delivery_id, mission_id, reason, status, attempts, detail, created_at) " +
    "VALUES ('esc_m185_seed0001', ?, ?, 'execution_adapter_unavailable', 'open', 1, ?, ?)"
  ).run(RECOVERY_TASK_ID, RECOVERY_MISSION_ID, JSON.stringify({ reason: "execution_adapter_unavailable", note: "seeded open escalation" }), AT);
}

async function setup({ missionStatus = "planned", leaseOwner = "test-read", leaseExpiresAt = EXPIRED_LEASE, escalation = false, onCiFetch = null, workflowRuns = null } = {}) {
  const previousFetch = globalThis.fetch;
  let fetchCount = 0;
  const db = new DatabaseSync(":memory:");
  for (const name of MIGRATIONS) db.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  globalThis.fetch = async () => {
    fetchCount += 1;
    if (onCiFetch) onCiFetch(db, fetchCount);
    return githubResponse(workflowRuns || runs());
  };
  db.prepare(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) " +
    "VALUES (?, 'github', 'gh-m185-1', '1', NULL, 'ci.status', ?, 'blocked', 1, ?, ?, ?, NULL, ?, ?)"
  ).run(RECOVERY_TASK_ID, RECOVERY_DIRECTIVE, leaseOwner, leaseExpiresAt, RECOVERY_MISSION_ID, AT, AT);
  db.prepare(
    "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', ?, 1, ?, ?, ?)"
  ).run(RECOVERY_MISSION_ID, missionStatus, JSON.stringify({ tasks: [{ id: "delivery", external: true, status: "pending" }], approvals: [] }), AT, AT);
  // 0039 created the lease row at task insert. Pin a known token and a non-zero fencing generation
  // so recovery can be checked to leave the mandatory lease/fencing state untouched.
  db.prepare("UPDATE habitat_ax_task_leases SET lease_token = ?, fencing_version = 7, updated_at = ? WHERE delivery_id = ?")
    .run(LEASE_TOKEN, AT, RECOVERY_TASK_ID);
  seedAttempt(db);
  if (escalation) seedEscalation(db);

  const recoverySecret = randomBytes(24).toString("base64url");
  const recoveryToken = "axg_test-recovery_" + recoverySecret;
  const readSecret = randomBytes(24).toString("base64url");
  const readToken = "axg_test-read_" + readSecret;
  const writeSecret = randomBytes(24).toString("base64url");
  const writeToken = "axg_test-write_" + writeSecret;
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const insertClient = db.prepare("INSERT INTO habitat_ax_gateway_clients (id, label, token_hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)");
  insertClient.run("test-recovery", "test recovery", hash(recoverySecret), "tasks:recover", AT);
  insertClient.run("test-read", "test read", hash(readSecret), "tasks:read", AT);
  insertClient.run("test-write", "test write", hash(writeSecret), "tasks:write", AT);

  const repository = createGatewayRepository({ query: queryFor(db), now: () => new Date(NOW).toISOString() });
  const owner = createOwnerAttestation({ secret: OWNER_SECRET, now: () => NOW });
  const app = express();
  app.use(express.json());
  registerAxGateway(app, { enabled: true, repository, ownerVerifier: owner, now: () => NOW });
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const port = server.address().port;

  let requestCounter = 0;
  const request = async (token, method, path, body = undefined) => {
    requestCounter += 1;
    const headers = {
      "content-type": "application/json",
      "x-ax-timestamp": String(NOW),
      "x-ax-nonce": "m185-" + String(requestCounter).padStart(4, "0") + "-" + randomBytes(4).toString("hex")
    };
    if (token) headers.authorization = "Bearer " + token;
    const response = await REAL_FETCH(`http://127.0.0.1:${port}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    let parsed = null;
    try { parsed = await response.json(); } catch { parsed = null; }
    return { status: response.status, body: parsed };
  };

  return {
    db, owner, request,
    tokens: { recovery: recoveryToken, read: readToken, write: writeToken },
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      globalThis.fetch = previousFetch;
      db.close();
    }
  };
}

function attestationFor(owner, operation, { approvalId = null, taskId = RECOVERY_TASK_ID, missionId = RECOVERY_MISSION_ID, commit = RECOVERY_COMMIT_SHA, signer = owner } = {}) {
  const statement = operation === "approve"
    ? approveStatement({ taskId, missionId, commit })
    : applyStatement({ taskId, missionId, commit, approvalId });
  const fields = attestationFields({ operation, taskId, missionId, commit, statement });
  return signer.sign(fields).attestation;
}

function approveBody(owner, options = {}) {
  return {
    missionId: options.missionId || RECOVERY_MISSION_ID,
    commit: options.commit || RECOVERY_COMMIT_SHA,
    attestation: attestationFor(owner, "approve", options)
  };
}

function applyBody(owner, approvalId, options = {}) {
  return {
    missionId: options.missionId || RECOVERY_MISSION_ID,
    commit: options.commit || RECOVERY_COMMIT_SHA,
    approvalId,
    attestation: attestationFor(owner, "apply", { ...options, approvalId })
  };
}

function approve(h, options = {}) {
  return h.request(h.tokens.recovery, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery/approval`, approveBody(h.owner, options));
}

function apply(h, approvalId, options = {}) {
  return h.request(h.tokens.recovery, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery`, applyBody(h.owner, approvalId, options));
}

const taskRow = (db) => db.prepare("SELECT * FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
const ledgerRow = (db) => db.prepare("SELECT * FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID) || null;
const leaseRow = (db) => db.prepare("SELECT lease_token, fencing_version, updated_at FROM habitat_ax_task_leases WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
const attemptsRows = (db) => db.prepare("SELECT id, attempt_no, lease_owner, idempotency_key, status, evidence, started_at, finished_at, updated_at FROM habitat_ax_task_execution_attempts WHERE delivery_id = ? ORDER BY id").all(RECOVERY_TASK_ID);
const eventRows = (db) => db.prepare("SELECT id, event_type, from_state, to_state, actor, detail, created_at FROM habitat_ax_task_lifecycle_events WHERE delivery_id = ? ORDER BY id").all(RECOVERY_TASK_ID);

test("M185-01 an authorized owner with tasks:recover applies one eligible recovery and a replay changes nothing", async () => {
  const h = await setup({ escalation: true });
  try {
    const beforeTask = taskRow(h.db);
    const beforeLease = leaseRow(h.db);
    const beforeAttempts = attemptsRows(h.db);
    assert.equal(beforeTask.state, "blocked");
    assert.equal(beforeTask.attempts, 1);
    assert.equal(beforeLease.lease_token, LEASE_TOKEN);
    assert.equal(beforeLease.fencing_version, 7);
    assert.equal(beforeAttempts.length, 1);

    const approved = await approve(h);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    assert.equal(approved.body.ok, true);
    assert.equal(approved.body.status, "approved");
    assert.equal(approved.body.missionAdvanced, false);
    assert.match(String(approved.body.approvalId), /^rcv_[0-9a-f]{18}$/);
    const approvalId = approved.body.approvalId;

    const afterApprovalTask = taskRow(h.db);
    assert.equal(afterApprovalTask.state, "blocked");
    assert.equal(afterApprovalTask.attempts, 1);
    assert.equal(afterApprovalTask.last_error, null);
    assert.equal(ledgerRow(h.db).status, "approved");

    const applied = await apply(h, approvalId);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.ok, true);
    assert.equal(applied.body.status, "applied");
    assert.equal(applied.body.attemptsChanged, 0);
    assert.equal(applied.body.leaseChanged, true);
    assert.equal(applied.body.requeued, false);
    assert.equal(applied.body.missionAdvanced, false);

    const afterTask = taskRow(h.db);
    assert.equal(afterTask.state, "completed");
    assert.equal(afterTask.attempts, 1);
    assert.equal(afterTask.mission_id, RECOVERY_MISSION_ID);
    assert.equal(afterTask.lease_owner, beforeTask.lease_owner);
    assert.equal(afterTask.lease_expires_at, beforeTask.lease_expires_at);
    const evidence = JSON.parse(afterTask.last_error);
    assert.equal(evidence.source, "task-recovery");
    assert.equal(evidence.recovery.approvalId, approvalId);
    assert.equal(evidence.recovery.commit, RECOVERY_COMMIT_SHA);
    assert.deepEqual(evidence.recovery.runIds, ["501", "502"]);

    const afterLedger = ledgerRow(h.db);
    assert.equal(afterLedger.status, "applied");
    assert.equal(afterLedger.requested_by_client_id, "test-recovery");
    assert.equal(afterLedger.applied_key_id, "owner-1");
    assert.equal(afterLedger.failure_code, null);
    assert.equal(JSON.parse(afterLedger.ci_evidence_json).recovery.approvalId, approvalId);

    // Mission 187: recovery permanently fences the previous execution generation by rotating the
    // lease token and advancing fencing, while attempt history and mission state stay untouched.
    const afterLease = leaseRow(h.db);
    assert.notEqual(afterLease.lease_token, beforeLease.lease_token);
    assert.equal(afterLease.fencing_version, beforeLease.fencing_version + 1);
    assert.equal(afterLease.updated_at, afterTask.updated_at);
    assert.deepEqual(attemptsRows(h.db), beforeAttempts);
    assert.equal(h.db.prepare("SELECT status FROM habitat_ax_missions WHERE id = ?").get(RECOVERY_MISSION_ID).status, "planned");
    assert.equal(eventRows(h.db).filter((event) => event.event_type === "recovery.applied").length, 1);

    const replay = await apply(h, approvalId);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.ok, true);
    assert.equal(replay.body.replay, true);
    assert.equal(replay.body.status, "applied");
    assert.deepEqual(taskRow(h.db), afterTask, "a replay never rewrites the completed task or evidence");
    assert.deepEqual(leaseRow(h.db), afterLease);
    assert.deepEqual(attemptsRows(h.db), beforeAttempts);
    assert.equal(eventRows(h.db).filter((event) => event.event_type === "recovery.applied").length, 1);
  } finally { await h.close(); }
});

test("M185-02 unauthorized callers, missing scopes, read-only callers and legacy tasks:write stay inside their boundaries", async () => {
  const h = await setup();
  try {
    const taskPath = `/ax/v1/tasks/${RECOVERY_TASK_ID}`;
    const approvalPath = `${taskPath}/recovery/approval`;
    const recoveryPath = `${taskPath}/recovery`;
    const before = taskRow(h.db);
    const beforeLease = leaseRow(h.db);

    // Missing, malformed and unknown bearer tokens never reach a recovery handler.
    const anonymous = await h.request(null, "POST", approvalPath, approveBody(h.owner));
    assert.equal(anonymous.status, 401);
    const malformedToken = await h.request("not-a-token", "POST", approvalPath, approveBody(h.owner));
    assert.equal(malformedToken.status, 401);
    const unknownToken = await h.request("axg_test-missing_" + "b".repeat(32), "POST", approvalPath, approveBody(h.owner));
    assert.equal(unknownToken.status, 401);

    // Recovery requires tasks:recover: write and read credentials are refused on both routes.
    for (const [tokenName, path, body] of [
      ["write", approvalPath, approveBody(h.owner)],
      ["write", recoveryPath, applyBody(h.owner, "rcv_missing0000000001")],
      ["read", approvalPath, approveBody(h.owner)],
      ["read", recoveryPath, applyBody(h.owner, "rcv_missing0000000001")]
    ]) {
      const refused = await h.request(h.tokens[tokenName], "POST", path, body);
      assert.equal(refused.status, 403, tokenName + " " + path);
      assert.equal(refused.body.code, "gateway_scope_required", tokenName + " " + path);
    }

    // tasks:read is readback-only: it cannot claim, complete, recover or requeue.
    for (const [path, body] of [
      [`${taskPath}/claim`, {}],
      [`${taskPath}/claim-expected`, {}],
      ["/ax/v1/tasks/claim-next", {}],
      [`${taskPath}/deliver`, {}],
      [`${taskPath}/complete`, { outcome: "completed", evidence: {} }],
      [`${taskPath}/progress`, { note: "read-only must fail" }],
      [`${taskPath}/renew`, {}],
      [`${taskPath}/recover`, { confirm: "requeue", reason: "read-only must fail" }],
      ["/ax/v1/recover", {}]
    ]) {
      const refused = await h.request(h.tokens.read, "POST", path, body);
      assert.equal(refused.status, 403, path);
      assert.equal(refused.body.code, "gateway_scope_required", path);
    }

    // tasks:read can read status and history, but not with tasks:recover alone.
    const readSingle = await h.request(h.tokens.read, "GET", taskPath);
    assert.equal(readSingle.status, 200, JSON.stringify(readSingle.body));
    const readHistory = await h.request(h.tokens.read, "GET", `${taskPath}/history`);
    assert.equal(readHistory.status, 200, JSON.stringify(readHistory.body));
    const recoveryCannotRead = await h.request(h.tokens.recovery, "GET", `${taskPath}/history`);
    assert.equal(recoveryCannotRead.status, 403);
    assert.equal(recoveryCannotRead.body.code, "gateway_scope_required");

    // Legacy tasks:write keeps documented readback compatibility but cannot recover or bypass
    // mandatory lease tokens on completion.
    const legacyRead = await h.request(h.tokens.write, "GET", `${taskPath}/history`);
    assert.equal(legacyRead.status, 200, JSON.stringify(legacyRead.body));
    const legacyRecover = await h.request(h.tokens.write, "POST", approvalPath, approveBody(h.owner));
    assert.equal(legacyRecover.status, 403);
    assert.equal(legacyRecover.body.code, "gateway_scope_required");
    const legacyManualRecover = await h.request(h.tokens.write, "POST", `${taskPath}/recover`, { confirm: "requeue", reason: "owner only" });
    assert.equal(legacyManualRecover.status, 403);
    assert.equal(legacyManualRecover.body.code, "gateway_scope_required");
    const legacyComplete = await h.request(h.tokens.write, "POST", `${taskPath}/complete`, { outcome: "completed", evidence: {} });
    assert.equal(legacyComplete.status, 409, JSON.stringify(legacyComplete.body));
    assert.equal(legacyComplete.body.code, "lease_token_required");

    // tasks:recover is not a worker write scope either.
    const recoveryClaim = await h.request(h.tokens.recovery, "POST", `${taskPath}/claim`, {});
    assert.equal(recoveryClaim.status, 403);
    assert.equal(recoveryClaim.body.code, "gateway_scope_required");

    assert.equal(ledgerRow(h.db), null, "no refusal wrote a ledger row");
    assert.deepEqual(taskRow(h.db), before, "no refusal changed the blocked task");
    assert.deepEqual(leaseRow(h.db), beforeLease, "no refusal changed lease fencing");
  } finally { await h.close(); }
});

test("M185-03 owner attestations are validated and nonces cannot be replayed", async () => {
  const h = await setup();
  try {
    const approvalPath = `/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery/approval`;
    const recoveryPath = `/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery`;
    const before = taskRow(h.db);

    const missing = await h.request(h.tokens.recovery, "POST", approvalPath, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA
    });
    assert.equal(missing.status, 403);
    assert.equal(missing.body.code, "owner_attestation_required");

    const malformed = await h.request(h.tokens.recovery, "POST", approvalPath, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA,
      attestation: { v: 1, keyId: "owner-1", issuedAt: AT, nonce: "a".repeat(24), mac: "bad" }
    });
    assert.equal(malformed.status, 403);
    assert.equal(malformed.body.code, "owner_attestation_invalid");

    const validAttestation = attestationFor(h.owner, "approve");
    const tampered = await h.request(h.tokens.recovery, "POST", approvalPath, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA,
      attestation: { ...validAttestation, mac: "0".repeat(64) }
    });
    assert.equal(tampered.status, 403);
    assert.equal(tampered.body.code, "owner_attestation_invalid");

    const foreignSigner = createOwnerAttestation({ secret: OTHER_SECRET, keyId: "owner-1", now: () => NOW });
    const foreign = await h.request(h.tokens.recovery, "POST", approvalPath, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA,
      attestation: attestationFor(foreignSigner, "approve")
    });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.body.code, "owner_attestation_invalid");

    const wrongOperation = await h.request(h.tokens.recovery, "POST", approvalPath, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA,
      attestation: attestationFor(h.owner, "apply", { approvalId: "rcv_wrongop000000001" })
    });
    assert.equal(wrongOperation.status, 403);
    assert.equal(wrongOperation.body.code, "owner_attestation_invalid");

    const wrongCommit = await h.request(h.tokens.recovery, "POST", approvalPath, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA,
      attestation: attestationFor(h.owner, "approve", { commit: "0".repeat(40) })
    });
    assert.equal(wrongCommit.status, 403);
    assert.equal(wrongCommit.body.code, "owner_attestation_invalid");

    assert.equal(ledgerRow(h.db), null, "all invalid attestations fail before any ledger write");
    assert.deepEqual(taskRow(h.db), before);

    const approved = await h.request(h.tokens.recovery, "POST", approvalPath, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, attestation: validAttestation
    });
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const approvalId = approved.body.approvalId;

    const replayed = await h.request(h.tokens.recovery, "POST", approvalPath, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, attestation: validAttestation
    });
    assert.equal(replayed.status, 403);
    assert.equal(replayed.body.code, "owner_attestation_replayed");
    assert.equal(ledgerRow(h.db).status, "approved");
    assert.equal(ledgerRow(h.db).approval_id, approvalId);

    const tamperedApply = await h.request(h.tokens.recovery, "POST", recoveryPath, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, approvalId,
      attestation: { ...attestationFor(h.owner, "apply", { approvalId }), mac: "f".repeat(64) }
    });
    assert.equal(tamperedApply.status, 403);
    assert.equal(tamperedApply.body.code, "owner_attestation_invalid");
    assert.equal(ledgerRow(h.db).status, "approved", "an invalid apply signature cannot claim or apply the ledger");
    assert.equal(taskRow(h.db).state, "blocked");
    assert.equal(taskRow(h.db).attempts, 1);
  } finally { await h.close(); }
});

test("M185-04 concurrent recovery applies once through the CAS with one recovery history event", async () => {
  const h = await setup();
  try {
    const approved = await approve(h);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const approvalId = approved.body.approvalId;
    const beforeLease = leaseRow(h.db);
    const beforeAttempts = attemptsRows(h.db);
    const bodyA = applyBody(h.owner, approvalId);
    const bodyB = applyBody(h.owner, approvalId);
    assert.notEqual(bodyA.attestation.nonce, bodyB.attestation.nonce, "each concurrent caller presents its own fresh owner nonce");

    const [first, second] = await Promise.all([
      h.request(h.tokens.recovery, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery`, bodyA),
      h.request(h.tokens.recovery, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery`, bodyB)
    ]);
    const responses = [first, second];
    for (const response of responses) {
      assert.equal([200, 409].includes(response.status), true, JSON.stringify(response.body));
      if (response.status === 409) {
        assert.equal(response.body.ok, false);
        assert.equal(response.body.code, "recovery_already_in_progress", JSON.stringify(response.body));
      } else {
        assert.equal(response.body.status, "applied", JSON.stringify(response.body));
      }
    }
    assert.equal(responses.some((response) => response.status === 200 && response.body.replay !== true), true, "one caller applies the recovery");

    const task = taskRow(h.db);
    assert.equal(task.state, "completed");
    assert.equal(task.attempts, 1);
    const ledger = ledgerRow(h.db);
    assert.equal(ledger.status, "applied");
    assert.equal(ledger.applied_key_id, "owner-1");
    const afterLease = leaseRow(h.db);
    assert.notEqual(afterLease.lease_token, beforeLease.lease_token);
    assert.equal(afterLease.fencing_version, beforeLease.fencing_version + 1);
    assert.deepEqual(attemptsRows(h.db), beforeAttempts);
    assert.equal(eventRows(h.db).filter((event) => event.event_type === "recovery.applied").length, 1);
    assert.equal(h.db.prepare("SELECT status FROM habitat_ax_missions WHERE id = ?").get(RECOVERY_MISSION_ID).status, "planned");
  } finally { await h.close(); }
});

test("M185-05 a stale recovery request cannot overwrite a newer task state", async () => {
  const h = await setup();
  try {
    const approved = await approve(h);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const approvalId = approved.body.approvalId;

    // The task moved to a newer owner-requeued state after approval. The old recovery must refuse
    // and must not write over that state.
    const newerAt = new Date(NOW + 5_000).toISOString();
    h.db.prepare("UPDATE habitat_ax_task_deliveries SET state = 'queued', lease_owner = NULL, updated_at = ? WHERE delivery_id = ?")
      .run(newerAt, RECOVERY_TASK_ID);

    const refused = await apply(h, approvalId);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.ok, false);
    assert.equal(refused.body.code, "recovery_task_not_blocked");
    const task = taskRow(h.db);
    assert.equal(task.state, "queued");
    assert.equal(task.attempts, 1);
    assert.equal(task.last_error, null);
    assert.equal(task.updated_at, newerAt);
    assert.equal(ledgerRow(h.db).status, "approved");
    assert.equal(eventRows(h.db).filter((event) => event.event_type === "recovery.applied").length, 0);
  } finally { await h.close(); }
});

test("M185-06 immutable mission identity cannot be changed by a direct write or by recovery", async () => {
  const h = await setup();
  try {
    assert.throws(
      () => h.db.prepare("UPDATE habitat_ax_task_deliveries SET mission_id = 'msn_other' WHERE delivery_id = ?").run(RECOVERY_TASK_ID),
      /task_mission_identity_immutable/
    );
    const approved = await approve(h);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const approvalId = approved.body.approvalId;
    assert.throws(
      () => h.db.prepare("UPDATE habitat_ax_task_deliveries SET mission_id = 'msn_other', state = 'completed' WHERE delivery_id = ?").run(RECOVERY_TASK_ID),
      /task_mission_identity_immutable|blocker_requires_owner_recovery/
    );
    assert.equal(taskRow(h.db).mission_id, RECOVERY_MISSION_ID);

    const applied = await apply(h, approvalId);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    const task = taskRow(h.db);
    assert.equal(task.state, "completed");
    assert.equal(task.mission_id, RECOVERY_MISSION_ID);
    const marker = JSON.parse(task.last_error);
    assert.equal(marker.recovery.missionId, RECOVERY_MISSION_ID);
    assert.equal(ledgerRow(h.db).mission_id, RECOVERY_MISSION_ID);
    assert.equal(h.db.prepare("SELECT status FROM habitat_ax_missions WHERE id = ?").get(RECOVERY_MISSION_ID).status, "planned");
  } finally { await h.close(); }
});

test("M185-07 the 0041 guard admits only an exact pending-ledger recovery", async () => {
  const h = await setup();
  try {
    const marker = (approvalId, commit = RECOVERY_COMMIT_SHA) => JSON.stringify({ recovery: { approvalId, commit } });
    const direct = (lastError, extraSql = "", extraParams = []) =>
      h.db.prepare(
        "UPDATE habitat_ax_task_deliveries SET state = 'completed', last_error = ?, updated_at = ?" + extraSql + " WHERE delivery_id = ?"
      ).run(lastError, new Date(NOW + 1_000).toISOString(), ...extraParams, RECOVERY_TASK_ID);

    // No ledger row: a forged completion marker is refused by the schema guard.
    assert.throws(() => direct(marker("rcv_forged0000000001")), /blocker_requires_owner_recovery/);
    assert.equal(taskRow(h.db).state, "blocked");
    assert.equal(taskRow(h.db).attempts, 1);

    const approved = await approve(h);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const approvalId = approved.body.approvalId;

    // An approved row is not pending execution: a direct completion is still refused.
    assert.throws(() => direct(marker(approvalId)), /blocker_requires_owner_recovery/);
    assert.equal(taskRow(h.db).state, "blocked");

    // Put the ledger in its pending fence. Every identity, attempt and expiry mismatch is refused.
    h.db.prepare("UPDATE habitat_ax_task_recoveries SET status = 'pending', updated_at = ? WHERE delivery_id = ?")
      .run(new Date(NOW).toISOString(), RECOVERY_TASK_ID);
    assert.throws(() => direct(marker(approvalId, "0".repeat(40))), /blocker_requires_owner_recovery/, "wrong commit");
    assert.throws(() => direct(marker(approvalId), ", attempts = attempts + 1"), /blocker_requires_owner_recovery/, "attempts changed");
    assert.throws(() => direct(marker(approvalId), ", kind = 'deploy'"), /blocker_requires_owner_recovery/, "kind mismatch");
    h.db.prepare("UPDATE habitat_ax_task_recoveries SET approval_expires_at = ? WHERE delivery_id = ?")
      .run(new Date(NOW - 60_000).toISOString(), RECOVERY_TASK_ID);
    assert.throws(() => direct(marker(approvalId)), /blocker_requires_owner_recovery/, "expired approval");
    const task = taskRow(h.db);
    assert.equal(task.state, "blocked");
    assert.equal(task.attempts, 1);
    assert.equal(task.kind, "ci.status");
    assert.equal(task.last_error, null);
  } finally { await h.close(); }
});

test("M185-08 inactive missions cannot approve recovery or be revived when cancelled during CI", async () => {
  const cancelled = await setup({ missionStatus: "cancelled" });
  try {
    const refused = await approve(cancelled);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "recovery_mission_state_not_allowed");
    assert.equal(ledgerRow(cancelled.db), null);
    assert.equal(taskRow(cancelled.db).state, "blocked");
    assert.equal(taskRow(cancelled.db).mission_id, RECOVERY_MISSION_ID);
  } finally { await cancelled.close(); }

  const racing = await setup({
    onCiFetch: (db, count) => {
      if (count === 1) db.prepare("UPDATE habitat_ax_missions SET status = 'cancelled' WHERE id = ?").run(RECOVERY_MISSION_ID);
    }
  });
  try {
    const approved = await approve(racing);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const approvalId = approved.body.approvalId;
    const refused = await apply(racing, approvalId);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "recovery_cas_zero_rows");
    const task = taskRow(racing.db);
    assert.equal(task.state, "blocked");
    assert.equal(task.attempts, 1);
    assert.equal(task.mission_id, RECOVERY_MISSION_ID);
    assert.equal(racing.db.prepare("SELECT status FROM habitat_ax_missions WHERE id = ?").get(RECOVERY_MISSION_ID).status, "cancelled");
    assert.equal(ledgerRow(racing.db).status, "approved");
  } finally { await racing.close(); }
});

test("M185-09 recovery cannot bypass mandatory lease tokens, fencing generations or duplicate attempts", async () => {
  const h = await setup();
  try {
    const beforeLease = leaseRow(h.db);
    const beforeAttempts = attemptsRows(h.db);
    assert.equal(beforeLease.lease_token, LEASE_TOKEN);
    assert.equal(beforeLease.fencing_version, 7);

    const missingToken = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, {
      outcome: "completed", evidence: { forged: true }
    });
    assert.equal(missingToken.status, 409, JSON.stringify(missingToken.body));
    assert.equal(missingToken.body.code, "lease_token_required");

    const approved = await approve(h);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const approvalId = approved.body.approvalId;

    // Even after an owner approval, a worker call cannot satisfy the mandatory lease token or
    // fencing generation checks.
    const wrongToken = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/renew`, {
      leaseToken: "lease_" + "b".repeat(32), fencingVersion: beforeLease.fencing_version
    });
    assert.equal(wrongToken.status, 409, JSON.stringify(wrongToken.body));
    assert.equal(wrongToken.body.ok, false);
    assert.equal(["lease_not_held", "lease_token_invalid"].includes(wrongToken.body.code), true, JSON.stringify(wrongToken.body));
    const staleFencing = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/renew`, {
      leaseToken: beforeLease.lease_token, fencingVersion: beforeLease.fencing_version - 1
    });
    assert.equal(staleFencing.status, 409, JSON.stringify(staleFencing.body));
    assert.equal(staleFencing.body.ok, false);
    assert.equal(["lease_not_held", "lease_token_invalid"].includes(staleFencing.body.code), true, JSON.stringify(staleFencing.body));
    assert.equal(taskRow(h.db).state, "blocked");
    assert.equal(taskRow(h.db).attempts, 1);
    assert.deepEqual(leaseRow(h.db), beforeLease);
    assert.deepEqual(attemptsRows(h.db), beforeAttempts);

    const applied = await apply(h, approvalId);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    const task = taskRow(h.db);
    assert.equal(task.state, "completed");
    assert.equal(task.attempts, 1);
    assert.equal(task.lease_owner, "test-read");
    assert.equal(task.lease_expires_at, EXPIRED_LEASE);
    assert.notEqual(leaseRow(h.db).lease_token, beforeLease.lease_token, "recovery rotates the lease token");
    assert.equal(leaseRow(h.db).fencing_version, beforeLease.fencing_version + 1, "recovery advances the fencing generation");
    assert.deepEqual(attemptsRows(h.db), beforeAttempts, "recovery does not insert or duplicate an execution attempt");
    assert.equal(attemptsRows(h.db).length, 1);
    assert.equal(eventRows(h.db).filter((event) => event.event_type === "recovery.applied").length, 1);
  } finally { await h.close(); }
});

test("M185-10 recovery preserves escalation history and readback remains read-only and redacted", async () => {
  const h = await setup({ escalation: true });
  try {
    const escalationBefore = h.db.prepare("SELECT * FROM habitat_ax_task_escalations WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
    assert.equal(escalationBefore.status, "open");
    assert.equal(escalationBefore.attempts, 1);

    const approved = await approve(h);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const approvalId = approved.body.approvalId;
    const applied = await apply(h, approvalId);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));

    const escalation = h.db.prepare("SELECT * FROM habitat_ax_task_escalations WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
    assert.equal(escalation.escalation_id, escalationBefore.escalation_id, "the escalation row is retained, not replaced");
    assert.equal(escalation.reason, escalationBefore.reason);
    assert.equal(escalation.attempts, escalationBefore.attempts);
    assert.equal(escalation.detail, escalationBefore.detail);
    assert.equal(escalation.status, "resolved");
    assert.equal(escalation.resolution, "task_recovery");
    assert.equal(escalation.resolved_by, "owner-1");
    assert.ok(escalation.resolved_at);

    const historyResponse = await h.request(h.tokens.read, "GET", `/ax/v1/tasks/${RECOVERY_TASK_ID}/history`);
    assert.equal(historyResponse.status, 200, JSON.stringify(historyResponse.body));
    const history = historyResponse.body;
    assert.equal(history.task.state, "completed");
    assert.equal(history.task.attempts, 1);
    assert.ok(history.lifecycle);
    assert.ok(history.lifecycle.finished_at);
    assert.equal(history.lifecycle.timeout_reason, null);
    assert.equal(history.attempts.length, 1);
    assert.equal(history.attempts[0].status, "uncertain");
    const recoveryEvent = history.events.find((event) => event.event_type === "recovery.applied");
    assert.ok(recoveryEvent, "recovery.applied is in the append-only lifecycle history");
    assert.equal(recoveryEvent.from_state, "blocked");
    assert.equal(recoveryEvent.to_state, "completed");
    assert.equal(recoveryEvent.actor, "owner-1");
    const detail = JSON.parse(recoveryEvent.detail);
    assert.equal(detail.approvalId, approvalId);
    assert.equal(detail.commit, RECOVERY_COMMIT_SHA);
    assert.deepEqual(detail.runIds, ["501", "502"]);
    assert.equal(detail.missionAdvanced, 0);
    assert.equal(history.escalations.length, 1);
    assert.equal(history.escalations[0].escalation_id, escalationBefore.escalation_id);
    assert.equal(history.escalations[0].status, "resolved");
    assert.equal(history.escalations[0].resolution, "task_recovery");
    assert.equal(history.escalations[0].resolved_by, "owner-1");

    // Readback never leaks lease credentials, gateway bearer tokens or the owner secret.
    const text = JSON.stringify(historyResponse.body);
    for (const secret of [LEASE_TOKEN, h.tokens.recovery, h.tokens.read, h.tokens.write, OWNER_SECRET]) {
      assert.equal(text.includes(secret), false, "history readback leaked a credential");
    }

    const single = await h.request(h.tokens.read, "GET", `/ax/v1/tasks/${RECOVERY_TASK_ID}`);
    assert.equal(single.status, 200, JSON.stringify(single.body));
    assert.equal(single.body.task.state, "completed");
    assert.equal(single.body.task.attempts, 1);

    // Readback stays separate from write/recovery authorization.
    const readRecovery = await h.request(h.tokens.read, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery`, applyBody(h.owner, approvalId));
    assert.equal(readRecovery.status, 403);
    assert.equal(readRecovery.body.code, "gateway_scope_required");
    const readComplete = await h.request(h.tokens.read, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, {
      outcome: "completed", evidence: {}
    });
    assert.equal(readComplete.status, 403);
    assert.equal(readComplete.body.code, "gateway_scope_required");
    const recoverCannotRead = await h.request(h.tokens.recovery, "GET", `/ax/v1/tasks/${RECOVERY_TASK_ID}`);
    assert.equal(recoverCannotRead.status, 403);
    assert.equal(recoverCannotRead.body.code, "gateway_scope_required");

    // Legacy tasks:write still reads all task history, but cannot invoke recovery or change this
    // completed task through the recovery route.
    const legacy = await h.request(h.tokens.write, "GET", `/ax/v1/tasks/${RECOVERY_TASK_ID}/history`);
    assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
    const legacyRecovery = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery`, applyBody(h.owner, approvalId));
    assert.equal(legacyRecovery.status, 403);
    assert.equal(legacyRecovery.body.code, "gateway_scope_required");
  } finally { await h.close(); }
});
