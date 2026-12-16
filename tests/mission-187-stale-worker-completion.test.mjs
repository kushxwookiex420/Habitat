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

// Mission 187 stale-worker completion remediation regression suite. Every test runs against the real
// migration chain 0011/0012/0014/0025 + 0036..0041 and the real gateway, repository and recovery
// routes. No schema columns or tables are added. missionRuntime is attached on every test so an
// unauthorized replay that tries to advance the parent mission is observable.
const NOW = Date.now();
const AT = new Date(NOW).toISOString();
const FUTURE = new Date(NOW + 120_000).toISOString();
const EXPIRED_LEASE = "2026-12-12T20:17:20.706Z";
const REAL_FETCH = globalThis.fetch;
const OWNER_SECRET = "z".repeat(48);
const LEASE_TOKEN = "lease_" + "a".repeat(32);
const OTHER_TOKEN = "lease_" + "b".repeat(32);
const OLD_RECEIPT = "rcpt_" + "c".repeat(32);
const PROBE_EVIDENCE = { kind: "bridge.probe", status: "completed", sideEffects: [] };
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

function ciRuns() {
  return [
    { id: 501, path: ".github/workflows/ax-pr-checks.yml", name: "AX PR checks", head_sha: RECOVERY_COMMIT_SHA, headSha: RECOVERY_COMMIT_SHA, status: "completed", conclusion: "success", updated_at: "2026-12-12T20:05:00Z", updatedAt: "2026-12-12T20:05:00Z" },
    { id: 502, path: ".github/workflows/test_runner.yml", name: "Habitat Build Test", head_sha: RECOVERY_COMMIT_SHA, headSha: RECOVERY_COMMIT_SHA, status: "completed", conclusion: "success", updated_at: "2026-12-12T20:06:00Z", updatedAt: "2026-12-12T20:06:00Z" }
  ];
}

function githubResponse(workflowRuns = ciRuns()) {
  return { ok: true, status: 200, json: async () => ({ total_count: workflowRuns.length, workflow_runs: workflowRuns }) };
}

function seedMission(db, { id = RECOVERY_MISSION_ID, status = "planned" } = {}) {
  const record = {
    id, status,
    tasks: [{ id: "delivery", external: true, status: "pending", criteria: [0] }],
    approvals: []
  };
  db.prepare("INSERT OR REPLACE INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', ?, 1, ?, ?, ?)")
    .run(id, status, JSON.stringify(record), AT, AT);
}

function seedTask(db, {
  deliveryId = RECOVERY_TASK_ID, missionId = RECOVERY_MISSION_ID, kind = "bridge.probe",
  directive = "bridge.probe", state = "queued", attempts = 0, leaseOwner = null,
  leaseExpiresAt = null, token = LEASE_TOKEN, fencing = 7, attempt = null, receipt = null
} = {}) {
  db.prepare(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) " +
      "VALUES (?, 'github', ?, '1', NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)"
  ).run(deliveryId, "gh-m187-" + deliveryId.slice(-8), kind, directive, state, attempts, leaseOwner, leaseExpiresAt, missionId, AT, AT);
  db.prepare("UPDATE habitat_ax_task_leases SET lease_token = ?, fencing_version = ?, updated_at = ? WHERE delivery_id = ?")
    .run(token, fencing, AT, deliveryId);
  if (receipt) {
    db.prepare("INSERT OR IGNORE INTO habitat_ax_task_lifecycle (delivery_id, delivery_receipt, delivery_attempts, manual_recoveries, updated_at) VALUES (?, ?, ?, 0, ?)")
      .run(deliveryId, receipt, Math.max(1, attempts), AT);
    db.prepare("UPDATE habitat_ax_task_lifecycle SET delivery_receipt = ?, updated_at = ? WHERE delivery_id = ?")
      .run(receipt, AT, deliveryId);
  } else {
    db.prepare("INSERT OR IGNORE INTO habitat_ax_task_lifecycle (delivery_id, delivery_attempts, manual_recoveries, updated_at) VALUES (?, ?, 0, ?)")
      .run(deliveryId, Math.max(0, attempts), AT);
  }
  if (attempt) {
    db.prepare(
      "INSERT INTO habitat_ax_task_execution_attempts (delivery_id, attempt_no, lease_owner, idempotency_key, status, evidence, started_at, finished_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(deliveryId, attempt.attemptNo, attempt.leaseOwner, attempt.idempotencyKey, attempt.status,
      attempt.evidence ?? null, attempt.startedAt || AT, attempt.finishedAt ?? null, AT);
  }
}

function seedRecoveryEscalations(db) {
  const insert = db.prepare(
    "INSERT INTO habitat_ax_task_escalations (escalation_id, delivery_id, mission_id, reason, status, attempts, detail, created_at, resolved_at, resolved_by, resolution) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  insert.run("esc_m187_open_1", RECOVERY_TASK_ID, RECOVERY_MISSION_ID, "execution_adapter_unavailable", "open", 1, JSON.stringify({ note: "open" }), AT, null, null, null);
  insert.run("esc_m187_open_2", RECOVERY_TASK_ID, RECOVERY_MISSION_ID, "provider_timeout", "open", 1, JSON.stringify({ note: "open-2" }), AT, null, null, null);
  insert.run("esc_m187_resolved_1", RECOVERY_TASK_ID, RECOVERY_MISSION_ID, "prior_escalation", "resolved", 1, JSON.stringify({ note: "historic" }), "2026-12-12T18:00:00.000Z", "2026-12-12T18:05:00.000Z", "owner-1", "manual");
}

function createMissionRuntimeStub(db) {
  const calls = { reads: 0, outcome: 0, failure: 0, applied: 0, events: [] };
  const load = (missionId) => {
    const row = db.prepare("SELECT id, status, version, record_json, updated_at FROM habitat_ax_missions WHERE id = ? LIMIT 1").get(missionId);
    if (!row) return null;
    let record = {};
    try { record = JSON.parse(row.record_json || "{}"); } catch { record = {}; }
    record.id = row.id;
    record.status = row.status;
    return { row, record };
  };
  const persist = (record) => {
    const next = load(record.id);
    const version = Number(next?.row?.version || 1) + 1;
    const updatedAt = new Date(NOW + 1000).toISOString();
    db.prepare("UPDATE habitat_ax_missions SET status = ?, version = ?, record_json = ?, updated_at = ? WHERE id = ?")
      .run(record.status, version, JSON.stringify(record), updatedAt, record.id);
    const after = load(record.id);
    return after.record;
  };
  return {
    calls,
    async mission(missionId) {
      calls.reads += 1;
      const loaded = load(missionId);
      if (!loaded) return { ok: false, code: "mission_not_found" };
      return { ok: true, mission: loaded.record };
    },
    async recordDeliveryOutcome({ missionId, taskId, deliveryId, evidence = [] } = {}) {
      calls.outcome += 1;
      calls.events.push({ type: "outcome", missionId, taskId, deliveryId });
      const loaded = load(missionId);
      if (!loaded) return { ok: false, code: "mission_not_found" };
      const record = loaded.record;
      const task = (record.tasks || []).find((item) => item.id === taskId);
      if (!task) return { ok: false, code: "task_not_found" };
      if (task.status === "completed") {
        return { ok: true, replay: true, mission: record, missionStatus: record.status };
      }
      task.status = "completed";
      task.evidence = [...(task.evidence || []), ...(Array.isArray(evidence) ? evidence : [evidence])];
      record.status = (record.tasks || []).every((item) => item.status === "completed") ? "completed" : "running";
      calls.applied += 1;
      const saved = persist(record);
      return { ok: true, replay: false, mission: saved, missionStatus: saved.status };
    },
    async recordDeliveryFailure({ missionId, taskId, deliveryId, code = "failed", evidence = [] } = {}) {
      calls.failure += 1;
      calls.events.push({ type: "failure", missionId, taskId, deliveryId });
      const loaded = load(missionId);
      if (!loaded) return { ok: false, code: "mission_not_found" };
      const record = loaded.record;
      const task = (record.tasks || []).find((item) => item.id === taskId);
      if (!task) return { ok: false, code: "task_not_found" };
      if (task.status === "failed") return { ok: true, replay: true, mission: record, missionStatus: record.status };
      task.status = "failed";
      task.error = code;
      task.evidence = [...(task.evidence || []), ...(Array.isArray(evidence) ? evidence : [evidence])];
      record.status = "failed";
      calls.applied += 1;
      const saved = persist(record);
      return { ok: true, replay: false, mission: saved, missionStatus: saved.status };
    }
  };
}

async function setup({
  missionStatus = "planned",
  leaseOwner = "test-read",
  leaseExpiresAt = EXPIRED_LEASE,
  escalations = false,
  includeTask = true,
  includeMission = true,
  receipt = null,
  onCiFetch = null,
  missionRuntime = null
} = {}) {
  const previousFetch = globalThis.fetch;
  let fetchCount = 0;
  const db = new DatabaseSync(":memory:");
  for (const name of MIGRATIONS) db.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  globalThis.fetch = async () => {
    fetchCount += 1;
    if (onCiFetch) await onCiFetch(db, fetchCount);
    return githubResponse(ciRuns());
  };
  if (includeMission) seedMission(db, { status: missionStatus });
  if (includeTask) {
    seedTask(db, {
      kind: "ci.status", directive: RECOVERY_DIRECTIVE,
      state: "blocked", attempts: 1, leaseOwner, leaseExpiresAt, token: LEASE_TOKEN, fencing: 7, receipt,
      attempt: {
        attemptNo: 1, leaseOwner: "legacy-worker", idempotencyKey: "ax-task-" + RECOVERY_TASK_ID,
        status: "uncertain", evidence: "prior-attempt-proof", finishedAt: AT
      }
    });
    if (escalations) seedRecoveryEscalations(db);
  }
  const runtime = missionRuntime || createMissionRuntimeStub(db);

  const tokens = {};
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const insertClient = db.prepare("INSERT INTO habitat_ax_gateway_clients (id, label, token_hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)");
  for (const [key, id, scopes] of [
    ["recovery", "test-recovery", "tasks:recover"],
    ["read", "test-read", "tasks:read"],
    ["write", "test-write", "tasks:write"],
    ["otherWrite", "test-other-write", "tasks:write"],
    ["approve", "test-owner", "missions:approve"]
  ]) {
    const secret = randomBytes(24).toString("base64url");
    tokens[key] = `axg_${id}_${secret}`;
    insertClient.run(id, "m187 " + key, hash(secret), scopes, AT);
  }

  const repository = createGatewayRepository({ query: queryFor(db), now: () => new Date(NOW).toISOString() });
  const owner = createOwnerAttestation({ secret: OWNER_SECRET, now: () => NOW });
  const app = express();
  app.use(express.json());
  registerAxGateway(app, {
    enabled: true,
    repository,
    ownerVerifier: owner,
    missionRuntime: runtime,
    ciVerifier: async ({ commit }) => ({
      ok: true,
      evidence: {
        repository: "kushxwookiex420/Habitat",
        commitSha: commit,
        runId: 990001,
        workflow: ".github/workflows/ax-pr-checks.yml",
        conclusion: "success"
      }
    }),
    rateLimit: { windowMs: 60_000, max: 2000 },
    now: () => NOW,
    log: { log() {}, warn() {}, error() {} }
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = server.address().port;

  let requestCounter = 0;
  const request = async (token, method, path, body = undefined) => {
    requestCounter += 1;
    const headers = {
      "content-type": "application/json",
      "x-ax-timestamp": String(NOW),
      "x-ax-nonce": "m187-" + String(requestCounter).padStart(4, "0") + "-" + randomBytes(4).toString("hex")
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
    db, owner, request, tokens, runtime, fetchCount: () => fetchCount,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      globalThis.fetch = previousFetch;
      db.close();
    }
  };
}

function attestationFor(signer, operation, { approvalId = null, taskId = RECOVERY_TASK_ID, missionId = RECOVERY_MISSION_ID, commit = RECOVERY_COMMIT_SHA } = {}) {
  const statement = operation === "approve"
    ? approveStatement({ taskId, missionId, commit })
    : applyStatement({ taskId, missionId, commit, approvalId });
  const fields = attestationFields({ operation, taskId, missionId, commit, statement });
  return signer.sign(fields).attestation;
}
const approveBody = (signer) => ({
  missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA,
  attestation: attestationFor(signer, "approve")
});
const applyBody = (signer, approvalId) => ({
  missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, approvalId,
  attestation: attestationFor(signer, "apply", { approvalId })
});
const approve = (h) => h.request(h.tokens.recovery, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery/approval`, approveBody(h.owner));
const apply = (h, approvalId) => h.request(h.tokens.recovery, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery`, applyBody(h.owner, approvalId));

const taskRow = (db, taskId = RECOVERY_TASK_ID) => db.prepare("SELECT * FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(taskId);
const ledgerRow = (db, taskId = RECOVERY_TASK_ID) => db.prepare("SELECT * FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(taskId) || null;
const leaseRow = (db, taskId = RECOVERY_TASK_ID) => db.prepare("SELECT lease_token, fencing_version, updated_at FROM habitat_ax_task_leases WHERE delivery_id = ?").get(taskId);
const attemptsRows = (db, taskId = RECOVERY_TASK_ID) => db.prepare("SELECT id, attempt_no, lease_owner, idempotency_key, status, evidence, started_at, finished_at, updated_at FROM habitat_ax_task_execution_attempts WHERE delivery_id = ? ORDER BY attempt_no, id").all(taskId);
const eventRows = (db, taskId = RECOVERY_TASK_ID) => db.prepare("SELECT id, event_type, from_state, to_state, actor, detail, created_at FROM habitat_ax_task_lifecycle_events WHERE delivery_id = ? ORDER BY id").all(taskId);
const escalationRows = (db, taskId = RECOVERY_TASK_ID) => db.prepare("SELECT * FROM habitat_ax_task_escalations WHERE delivery_id = ? ORDER BY escalation_id").all(taskId);
const missionRow = (db, missionId = RECOVERY_MISSION_ID) => db.prepare("SELECT * FROM habitat_ax_missions WHERE id = ?").get(missionId) || null;
const lifecycleRow = (db, taskId = RECOVERY_TASK_ID) => db.prepare("SELECT * FROM habitat_ax_task_lifecycle WHERE delivery_id = ?").get(taskId) || null;

function snapshot(db, taskId = RECOVERY_TASK_ID, missionId = RECOVERY_MISSION_ID) {
  return JSON.stringify({
    task: taskRow(db, taskId),
    lease: leaseRow(db, taskId),
    attempts: attemptsRows(db, taskId),
    events: eventRows(db, taskId),
    escalations: escalationRows(db, taskId),
    ledger: ledgerRow(db, taskId),
    lifecycle: lifecycleRow(db, taskId),
    mission: missionRow(db, missionId)
  });
}

async function recoverCurrent(h) {
  const approved = await approve(h);
  assert.equal(approved.status, 201, JSON.stringify(approved.body));
  const applied = await apply(h, approved.body.approvalId);
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.missionAdvanced, false);
  return { approvalId: approved.body.approvalId, applied: applied.body };
}

async function startWorkerTask(h, {
  taskId, kind = "bridge.probe", directive = "bridge.probe", missionId = RECOVERY_MISSION_ID, seed = true
} = {}) {
  if (seed) seedTask(h.db, { deliveryId: taskId, missionId, kind, directive, state: "queued", attempts: 0, leaseOwner: null, leaseExpiresAt: null, token: LEASE_TOKEN, fencing: 0 });
  const delivered = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${taskId}/deliver`, { leaseMs: 60_000 });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  const acknowledged = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${taskId}/acknowledge`, {
    receipt: delivered.body.receipt, leaseToken: delivered.body.leaseToken, leaseMs: 60_000
  });
  assert.equal(acknowledged.status, 200, JSON.stringify(acknowledged.body));
  const started = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${taskId}/acknowledge-start`, {
    receipt: delivered.body.receipt, leaseToken: acknowledged.body.leaseToken
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const lease = leaseRow(h.db, taskId);
  const attempt = h.db.prepare("SELECT attempt_no, idempotency_key FROM habitat_ax_task_execution_attempts WHERE delivery_id = ? ORDER BY attempt_no DESC LIMIT 1").get(taskId);
  return {
    taskId, receipt: delivered.body.receipt, leaseToken: lease.lease_token,
    fencingVersion: lease.fencing_version, attemptNo: Number(attempt.attempt_no),
    idempotencyKey: attempt.idempotency_key
  };
}

async function completeProbe(h, run, extra = {}) {
  return h.request(h.tokens.write, "POST", `/ax/v1/tasks/${run.taskId}/complete`, {
    outcome: "completed",
    evidence: PROBE_EVIDENCE,
    leaseToken: run.leaseToken,
    fencingVersion: run.fencingVersion,
    receipt: run.receipt,
    idempotencyKey: run.idempotencyKey,
    attemptNo: run.attemptNo,
    ...extra
  });
}

test("M187-01 original AUDIT-06: stale worker completion after owner recovery is refused and does not advance missionRuntime", async () => {
  const h = await setup({ leaseOwner: "test-write" });
  try {
    const approved = await approve(h);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const applied = await apply(h, approved.body.approvalId);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(taskRow(h.db).state, "completed");
    assert.equal(taskRow(h.db).lease_owner, "test-write", "worker client id still matches lease_owner");
    const before = snapshot(h.db);

    const stale = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, {
      outcome: "completed",
      leaseToken: LEASE_TOKEN,
      fencingVersion: 7,
      evidence: { kind: "worker-supplied", status: "completed" }
    });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body.ok, false);
    assert.notEqual(stale.body.replay, true);
    assert.equal(stale.body.code, "lease_token_invalid");
    assert.equal(h.runtime.calls.outcome, 0, "stale worker must not invoke missionRuntime.recordDeliveryOutcome");
    assert.equal(h.runtime.calls.applied, 0);
    assert.equal(snapshot(h.db), before, "rejected stale completion leaves task, lease, attempts, events, ledger and mission unchanged");
  } finally { await h.close(); }
});

test("M187-02 owner recovery followed by stale worker completion: old generation is permanently fenced", async () => {
  const h = await setup({ leaseOwner: "test-write" });
  try {
    const beforeLease = leaseRow(h.db);
    const receipt = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, {
      outcome: "completed", leaseToken: LEASE_TOKEN, fencingVersion: 7, evidence: PROBE_EVIDENCE
    });
    assert.equal(receipt.status, 409, JSON.stringify(receipt.body));
    await recoverCurrent(h);
    const afterLease = leaseRow(h.db);
    assert.notEqual(afterLease.lease_token, beforeLease.lease_token);
    assert.equal(afterLease.fencing_version, beforeLease.fencing_version + 1);

    const stale = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, {
      outcome: "completed", leaseToken: beforeLease.lease_token, fencingVersion: beforeLease.fencing_version,
      evidence: { kind: "worker-supplied", status: "completed" }
    });
    assert.ok(stale.status >= 400, JSON.stringify(stale.body));
    assert.notEqual(stale.body.replay, true);
    assert.equal(stale.body.ok, false);
    assert.equal(taskRow(h.db).state, "completed");
    assert.equal(h.runtime.calls.outcome, 0);
    assert.equal(h.runtime.calls.applied, 0);
  } finally { await h.close(); }
});

test("M187-03 stale worker with matching lease_owner is refused, even when presenting the current rotated token", async () => {
  const h = await setup({ leaseOwner: "test-write" });
  try {
    await recoverCurrent(h);
    assert.equal(taskRow(h.db).lease_owner, "test-write");
    const currentLease = leaseRow(h.db);
    const before = snapshot(h.db);

    const staleOld = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, {
      outcome: "completed", leaseToken: LEASE_TOKEN, fencingVersion: 7, evidence: PROBE_EVIDENCE
    });
    assert.ok(staleOld.status >= 400, JSON.stringify(staleOld.body));
    const staleCurrent = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, {
      outcome: "completed", leaseToken: currentLease.lease_token, fencingVersion: currentLease.fencing_version, evidence: PROBE_EVIDENCE
    });
    assert.ok(staleCurrent.status >= 400, JSON.stringify(staleCurrent.body));
    assert.notEqual(staleCurrent.body.replay, true);
    assert.equal(staleCurrent.body.code, "completion_generation_stale");
    const staleFencing = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, {
      outcome: "completed", leaseToken: currentLease.lease_token, fencingVersion: 7, evidence: PROBE_EVIDENCE
    });
    assert.equal(staleFencing.status, 409, JSON.stringify(staleFencing.body));
    assert.equal(staleFencing.body.code, "fencing_generation_stale");
    assert.equal(h.runtime.calls.outcome, 0);
    assert.equal(snapshot(h.db), before);
  } finally { await h.close(); }
});

test("M187-04 stale worker with preserved lease token: the old token never authorizes completion or replay", async () => {
  const h = await setup({ leaseOwner: "test-write", receipt: OLD_RECEIPT });
  try {
    assert.equal(leaseRow(h.db).lease_token, LEASE_TOKEN);
    await recoverCurrent(h);
    assert.notEqual(leaseRow(h.db).lease_token, LEASE_TOKEN, "recovery rotates the preserved token");
    assert.equal(lifecycleRow(h.db).delivery_receipt, null, "recovery clears the prior delivery receipt");

    for (const body of [
      { outcome: "completed", leaseToken: LEASE_TOKEN, evidence: PROBE_EVIDENCE },
      { outcome: "completed", leaseToken: LEASE_TOKEN, fencingVersion: 7, receipt: OLD_RECEIPT, evidence: PROBE_EVIDENCE },
      { outcome: "failed", leaseToken: LEASE_TOKEN, evidence: "late failure" }
    ]) {
      const res = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, body);
      assert.ok(res.status >= 400, JSON.stringify(res.body));
      assert.notEqual(res.body.replay, true);
      assert.equal(res.body.ok, false);
    }
    assert.equal(h.runtime.calls.outcome, 0);
    assert.equal(h.runtime.calls.failure, 0);
  } finally { await h.close(); }
});

test("M187-05 stale worker with an old idempotency key cannot obtain replay success", async () => {
  const h = await setup({ leaseOwner: "test-write", includeTask: false, includeMission: false });
  try {
    seedMission(h.db);
    const taskId = "tsk_m187_idem_0001";
    const run = await startWorkerTask(h, { taskId });
    const first = await completeProbe(h, run, { idempotencyKey: "ax-task-old-generation" });
    assert.equal(first.status, 409, JSON.stringify(first.body));
    assert.equal(first.body.code, "idempotency_key_stale");
    assert.equal(h.runtime.calls.outcome, 0);
    assert.equal(taskRow(h.db, taskId).state, "running");

    const completed = await completeProbe(h, run);
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(h.runtime.calls.outcome, 1);
    const before = snapshot(h.db, taskId, RECOVERY_MISSION_ID);
    const stale = await completeProbe(h, run, { idempotencyKey: "ax-task-old-generation" });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body.code, "idempotency_key_stale");
    assert.equal(h.runtime.calls.outcome, 1, "old idempotency key must not reach missionRuntime");
    assert.equal(snapshot(h.db, taskId, RECOVERY_MISSION_ID), before);
  } finally { await h.close(); }
});

test("M187-06 stale worker with a prior completion receipt cannot revive authority", async () => {
  const h = await setup({ leaseOwner: "test-write", receipt: OLD_RECEIPT });
  try {
    await recoverCurrent(h);
    const currentLease = leaseRow(h.db);
    const stale = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, {
      outcome: "completed", leaseToken: currentLease.lease_token, fencingVersion: currentLease.fencing_version,
      receipt: OLD_RECEIPT, evidence: PROBE_EVIDENCE
    });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body.code, "completion_generation_stale");
    assert.equal(h.runtime.calls.outcome, 0);
    assert.equal(lifecycleRow(h.db).delivery_receipt, null);
    assert.equal(taskRow(h.db).state, "completed");

    // A normal completed task also refuses a replay that presents a prior/foreign receipt.
    const h2 = await setup({ includeTask: false, includeMission: false });
    try {
      seedMission(h2.db);
      const taskId = "tsk_m187_receipt_0001";
      const run = await startWorkerTask(h2, { taskId });
      const first = await completeProbe(h2, run);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      const staleReceipt = await completeProbe(h2, run, { receipt: OLD_RECEIPT });
      assert.equal(staleReceipt.status, 409, JSON.stringify(staleReceipt.body));
      assert.equal(staleReceipt.body.code, "completion_receipt_stale");
      assert.notEqual(staleReceipt.body.replay, true);
      assert.equal(h2.runtime.calls.applied, 1);
    } finally { await h2.close(); }
  } finally { await h.close(); }
});

test("M187-07 current worker completion after owner recovery: old generation refused, new generation succeeds and advances mission", async () => {
  const h = await setup({ leaseOwner: "test-write", includeTask: false, includeMission: false });
  try {
    seedMission(h.db);
    const taskId = "tsk_m187_manual_0001";
    seedTask(h.db, {
      deliveryId: taskId, state: "blocked", attempts: 1, leaseOwner: "legacy-worker",
      leaseExpiresAt: EXPIRED_LEASE, token: LEASE_TOKEN, fencing: 7,
      attempt: {
        attemptNo: 1, leaseOwner: "legacy-worker", idempotencyKey: "ax-task-" + taskId,
        status: "uncertain", evidence: "prior-attempt-proof", finishedAt: AT
      }
    });
    const manually = await h.request(h.tokens.approve, "POST", `/ax/v1/tasks/${taskId}/recover`, {
      confirm: "requeue", reason: "owner recovery for new execution generation"
    });
    assert.equal(manually.status, 200, JSON.stringify(manually.body));
    assert.equal(taskRow(h.db, taskId).state, "queued");
    assert.notEqual(leaseRow(h.db, taskId).lease_token, LEASE_TOKEN);

    const run = await startWorkerTask(h, { taskId, seed: false });
    assert.equal(run.attemptNo, 2, "new generation uses a new attempt number");
    assert.equal(taskRow(h.db, taskId).state, "running");
    assert.equal(taskRow(h.db, taskId).lease_owner, "test-write");

    // Dedicated owner recovery is terminal: the old owner cannot complete it with the new token either.
    const dedicated = await setup({ leaseOwner: "test-write" });
    try {
      await recoverCurrent(dedicated);
      const currentLease = leaseRow(dedicated.db);
      const refused = await dedicated.request(dedicated.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, {
        outcome: "completed", leaseToken: currentLease.lease_token, fencingVersion: currentLease.fencing_version, evidence: PROBE_EVIDENCE
      });
      assert.ok(refused.status >= 400, JSON.stringify(refused.body));
      assert.equal(dedicated.runtime.calls.outcome, 0);
    } finally { await dedicated.close(); }

    // The new generation completes normally and advances the mission.
    const completed = await completeProbe(h, run);
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.replay, undefined);
    assert.equal(completed.body.missionStatus, "completed");
    assert.equal(taskRow(h.db, taskId).state, "completed");
    assert.equal(h.runtime.calls.applied, 1);

    // The previous generation token is still stale after the new completion.
    const stale = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${taskId}/complete`, {
      outcome: "completed", leaseToken: LEASE_TOKEN, fencingVersion: 7, evidence: PROBE_EVIDENCE
    });
    assert.ok(stale.status >= 400, JSON.stringify(stale.body));
    assert.notEqual(stale.body.replay, true);
    assert.equal(h.runtime.calls.outcome, 1);
  } finally { await h.close(); }
});

test("M187-08 current worker legitimate idempotent replay remains authorized and side effects stay single", async () => {
  const h = await setup({ includeTask: false, includeMission: false });
  try {
    seedMission(h.db);
    const taskId = "tsk_m187_replay_0001";
    const run = await startWorkerTask(h, { taskId });
    const first = await completeProbe(h, run);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.missionStatus, "completed");
    assert.equal(h.runtime.calls.applied, 1);
    const afterFirst = snapshot(h.db, taskId, RECOVERY_MISSION_ID);

    for (const extra of [
      { leaseToken: run.leaseToken },
      { leaseToken: run.leaseToken, fencingVersion: run.fencingVersion, receipt: run.receipt, idempotencyKey: run.idempotencyKey, attemptNo: run.attemptNo }
    ]) {
      const replay = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${taskId}/complete`, {
        outcome: "completed", evidence: PROBE_EVIDENCE, ...extra
      });
      assert.equal(replay.status, 200, JSON.stringify(replay.body));
      assert.equal(replay.body.replay, true);
      assert.equal(replay.body.missionStatus, "completed");
      assert.equal(h.runtime.calls.applied, 1, "replay must not double-apply mission advancement");
      assert.equal(snapshot(h.db, taskId, RECOVERY_MISSION_ID), afterFirst);
    }
  } finally { await h.close(); }
});

test("M187-09 stale worker cannot advance missionRuntime through completion or failure paths", async () => {
  const h = await setup({ leaseOwner: "test-write" });
  try {
    await recoverCurrent(h);
    const currentLease = leaseRow(h.db);
    const before = snapshot(h.db);
    for (const body of [
      { outcome: "completed", leaseToken: LEASE_TOKEN, fencingVersion: 7, evidence: PROBE_EVIDENCE },
      { outcome: "completed", leaseToken: currentLease.lease_token, fencingVersion: currentLease.fencing_version, evidence: PROBE_EVIDENCE },
      { outcome: "failed", leaseToken: LEASE_TOKEN, evidence: "stale failure" },
      { outcome: "failed", leaseToken: currentLease.lease_token, fencingVersion: currentLease.fencing_version, evidence: "stale failure" }
    ]) {
      const res = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, body);
      assert.ok(res.status >= 400, JSON.stringify(res.body));
      assert.notEqual(res.body.replay, true);
    }
    assert.equal(h.runtime.calls.outcome, 0);
    assert.equal(h.runtime.calls.failure, 0);
    assert.equal(h.runtime.calls.applied, 0);
    assert.equal(h.runtime.calls.reads, 0, "refusal happens before missionRuntime is read or called");
    assert.equal(snapshot(h.db), before);
  } finally { await h.close(); }
});

test("M187-10 mission status remains unchanged after rejected stale completion", async () => {
  const h = await setup({ leaseOwner: "test-write", missionStatus: "planned" });
  try {
    await recoverCurrent(h);
    const missionBefore = JSON.stringify(missionRow(h.db));
    assert.equal(missionRow(h.db).status, "planned");
    const stale = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, {
      outcome: "completed", leaseToken: LEASE_TOKEN, fencingVersion: 7, evidence: PROBE_EVIDENCE
    });
    assert.ok(stale.status >= 400, JSON.stringify(stale.body));
    assert.equal(JSON.stringify(missionRow(h.db)), missionBefore);
    assert.equal(missionRow(h.db).status, "planned");
    assert.equal(h.runtime.calls.outcome, 0);
    assert.equal(h.runtime.calls.applied, 0);
  } finally { await h.close(); }
});

test("M187-11 concurrent recovery and completion: stale completion never wins or advances the mission", async () => {
  let releaseCi;
  let enteredResolve;
  const gate = new Promise((resolve) => { releaseCi = resolve; });
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  const h = await setup({
    leaseOwner: "test-write",
    onCiFetch: async (_db, count) => {
      if (count === 1) {
        enteredResolve();
        await gate;
      }
    }
  });
  try {
    const approved = await approve(h);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const applying = apply(h, approved.body.approvalId);
    await entered;
    assert.equal(taskRow(h.db).state, "blocked", "recovery has not committed while CI verification is pending");

    const staleDuring = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, {
      outcome: "completed", leaseToken: LEASE_TOKEN, fencingVersion: 7, evidence: PROBE_EVIDENCE
    });
    assert.ok(staleDuring.status >= 400, JSON.stringify(staleDuring.body));
    assert.equal(h.runtime.calls.outcome, 0);
    assert.equal(taskRow(h.db).state, "blocked");

    releaseCi();
    const applied = await applying;
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(taskRow(h.db).state, "completed");
    assert.equal(h.runtime.calls.outcome, 0);
    assert.equal(missionRow(h.db).status, "planned");

    const staleAfter = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, {
      outcome: "completed", leaseToken: LEASE_TOKEN, fencingVersion: 7, evidence: PROBE_EVIDENCE
    });
    assert.ok(staleAfter.status >= 400, JSON.stringify(staleAfter.body));
    assert.notEqual(staleAfter.body.replay, true);
    assert.equal(h.runtime.calls.outcome, 0);
    assert.equal(missionRow(h.db).status, "planned");
  } finally {
    releaseCi();
    await h.close();
  }
});

test("M187-12 attempt-generation substitution is rejected even with a valid current lease token", async () => {
  const h = await setup({ leaseOwner: "test-write", includeTask: false, includeMission: false });
  try {
    seedMission(h.db);
    const taskId = "tsk_m187_attempt_0001";
    const run = await startWorkerTask(h, { taskId });
    const first = await completeProbe(h, run);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const before = snapshot(h.db, taskId, RECOVERY_MISSION_ID);

    for (const substituted of [0, run.attemptNo + 1, "2"]) {
      const res = await completeProbe(h, run, { attemptNo: substituted });
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body.code, "attempt_generation_stale");
      assert.notEqual(res.body.replay, true);
    }
    const current = await completeProbe(h, run, { attemptNo: run.attemptNo });
    assert.equal(current.status, 200, JSON.stringify(current.body));
    assert.equal(current.body.replay, true);
    assert.equal(h.runtime.calls.applied, 1);
    assert.equal(snapshot(h.db, taskId, RECOVERY_MISSION_ID), before);

    // Recovery leaves a prior attempt row; old attempt number plus rotated token cannot replay.
    const h2 = await setup({ leaseOwner: "test-write" });
    try {
      await recoverCurrent(h2);
      const currentLease = leaseRow(h2.db);
      const staleAttempt = await h2.request(h2.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, {
        outcome: "completed", leaseToken: currentLease.lease_token, fencingVersion: currentLease.fencing_version,
        attemptNo: 1, evidence: PROBE_EVIDENCE
      });
      assert.equal(staleAttempt.status, 409, JSON.stringify(staleAttempt.body));
      assert.equal(staleAttempt.body.code, "completion_generation_stale");
      assert.equal(h2.runtime.calls.outcome, 0);
    } finally { await h2.close(); }
  } finally { await h.close(); }
});

test("M187-13 lease-token substitution: old tokens and tokens from another task are rejected", async () => {
  const h = await setup({ includeTask: false, includeMission: false });
  try {
    seedMission(h.db);
    const taskId = "tsk_m187_token_0001";
    const run = await startWorkerTask(h, { taskId });
    const completed = await completeProbe(h, run);
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    const before = snapshot(h.db, taskId, RECOVERY_MISSION_ID);

    const wrong = await completeProbe(h, run, { leaseToken: OTHER_TOKEN, fencingVersion: run.fencingVersion });
    assert.equal(wrong.status, 409, JSON.stringify(wrong.body));
    assert.equal(wrong.body.code, "lease_token_invalid");
    assert.notEqual(wrong.body.replay, true);
    assert.equal(h.runtime.calls.applied, 1);
    assert.equal(snapshot(h.db, taskId, RECOVERY_MISSION_ID), before);

    // A generic completion replay (post-completeTask branch) also requires the exact current token.
    const genericMission = "msn_m187_generic_0001";
    seedMission(h.db, { id: genericMission });
    const genericId = "tsk_m187_generic_0001";
    const generic = await startWorkerTask(h, { taskId: genericId, missionId: genericMission, kind: "task", directive: "generic work item" });
    const firstGeneric = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${genericId}/complete`, {
      outcome: "completed", evidence: { note: "done" }, leaseToken: generic.leaseToken, fencingVersion: generic.fencingVersion
    });
    assert.equal(firstGeneric.status, 200, JSON.stringify(firstGeneric.body));
    const beforeGeneric = snapshot(h.db, genericId, genericMission);
    const genericWrong = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${genericId}/complete`, {
      outcome: "completed", evidence: { note: "done" }, leaseToken: OTHER_TOKEN
    });
    assert.equal(genericWrong.status, 409, JSON.stringify(genericWrong.body));
    assert.equal(genericWrong.body.code, "lease_token_invalid");
    assert.notEqual(genericWrong.body.replay, true);
    assert.equal(snapshot(h.db, genericId, genericMission), beforeGeneric);
  } finally { await h.close(); }
});

test("M187-14 missing mission fail-closed for fresh completion and replay", async () => {
  const h = await setup({ includeTask: false, includeMission: false });
  try {
    seedMission(h.db);
    const taskId = "tsk_m187_nomission_0001";
    const run = await startWorkerTask(h, { taskId });
    h.db.exec(`DELETE FROM habitat_ax_missions WHERE id = '${RECOVERY_MISSION_ID}'`);
    const refused = await completeProbe(h, run);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "mission_not_found");
    assert.equal(taskRow(h.db, taskId).state, "running", "atomic refusal leaves task running");
    assert.equal(h.runtime.calls.outcome, 0);

    // Replay on a completed task whose mission disappeared also fails closed.
    const h2 = await setup({ includeTask: false, includeMission: false });
    try {
      seedMission(h2.db);
      const replayTask = "tsk_m187_nomission_0002";
      const replayRun = await startWorkerTask(h2, { taskId: replayTask });
      const done = await completeProbe(h2, replayRun);
      assert.equal(done.status, 200, JSON.stringify(done.body));
      const before = JSON.stringify(taskRow(h2.db, replayTask));
      h2.db.exec(`DELETE FROM habitat_ax_missions WHERE id = '${RECOVERY_MISSION_ID}'`);
      const replay = await completeProbe(h2, replayRun);
      assert.ok(replay.status >= 400, JSON.stringify(replay.body));
      assert.equal(replay.body.code, "mission_not_found");
      assert.notEqual(replay.body.replay, true);
      assert.equal(JSON.stringify(taskRow(h2.db, replayTask)), before);
      assert.equal(h2.runtime.calls.outcome, 1, "missing mission blocks replay advancement");
    } finally { await h2.close(); }
  } finally { await h.close(); }
});

test("M187-15 inactive mission fail-closed for fresh completion and replay", async () => {
  const h = await setup({ includeTask: false, includeMission: false });
  try {
    seedMission(h.db);
    const taskId = "tsk_m187_inactive_0001";
    const run = await startWorkerTask(h, { taskId });
    h.db.prepare("UPDATE habitat_ax_missions SET status = 'cancelled' WHERE id = ?").run(RECOVERY_MISSION_ID);
    const refused = await completeProbe(h, run);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "mission_not_active");
    assert.equal(taskRow(h.db, taskId).state, "running");
    assert.equal(h.runtime.calls.outcome, 0);

    const h2 = await setup({ includeTask: false, includeMission: false });
    try {
      seedMission(h2.db);
      const replayTask = "tsk_m187_inactive_0002";
      const replayRun = await startWorkerTask(h2, { taskId: replayTask });
      const done = await completeProbe(h2, replayRun);
      assert.equal(done.status, 200, JSON.stringify(done.body));
      const beforeTask = JSON.stringify(taskRow(h2.db, replayTask));
      const beforeMission = JSON.stringify(missionRow(h2.db));
      h2.db.prepare("UPDATE habitat_ax_missions SET status = 'cancelled' WHERE id = ?").run(RECOVERY_MISSION_ID);
      const cancelledMission = JSON.stringify(missionRow(h2.db));
      const replay = await completeProbe(h2, replayRun);
      assert.equal(replay.status, 409, JSON.stringify(replay.body));
      assert.equal(replay.body.code, "mission_not_active");
      assert.notEqual(replay.body.replay, true);
      assert.equal(JSON.stringify(taskRow(h2.db, replayTask)), beforeTask);
      assert.equal(JSON.stringify(missionRow(h2.db)), cancelledMission);
      assert.notEqual(beforeMission, cancelledMission);
      assert.equal(h2.runtime.calls.outcome, 1, "cancelled mission blocks replay advancement");
    } finally { await h2.close(); }
  } finally { await h.close(); }
});

test("M187-16 progress, acknowledgment, renewal, claim and retry cannot revive stale authority", async () => {
  const h = await setup({ leaseOwner: "test-write", receipt: OLD_RECEIPT });
  try {
    await recoverCurrent(h);
    const currentLease = leaseRow(h.db);
    const before = snapshot(h.db);
    const callsBefore = JSON.stringify(h.runtime.calls);

    const attempts = [
      ["/ax/v1/tasks/" + RECOVERY_TASK_ID + "/progress", { note: "late progress", leaseToken: LEASE_TOKEN, fencingVersion: 7 }],
      ["/ax/v1/tasks/" + RECOVERY_TASK_ID + "/progress", { note: "late progress", leaseToken: currentLease.lease_token, fencingVersion: currentLease.fencing_version }],
      ["/ax/v1/tasks/" + RECOVERY_TASK_ID + "/acknowledge", { receipt: OLD_RECEIPT, leaseToken: LEASE_TOKEN }],
      ["/ax/v1/tasks/" + RECOVERY_TASK_ID + "/acknowledge", { receipt: OLD_RECEIPT, leaseToken: currentLease.lease_token }],
      ["/ax/v1/tasks/" + RECOVERY_TASK_ID + "/acknowledge-start", { receipt: OLD_RECEIPT, leaseToken: currentLease.lease_token }],
      ["/ax/v1/tasks/" + RECOVERY_TASK_ID + "/renew", { leaseToken: LEASE_TOKEN, fencingVersion: 7, leaseMs: 60_000 }],
      ["/ax/v1/tasks/" + RECOVERY_TASK_ID + "/renew", { leaseToken: currentLease.lease_token, fencingVersion: currentLease.fencing_version, leaseMs: 60_000 }],
      ["/ax/v1/tasks/" + RECOVERY_TASK_ID + "/claim", {}],
      ["/ax/v1/tasks/" + RECOVERY_TASK_ID + "/claim-expected", {}],
      ["/ax/v1/tasks/" + RECOVERY_TASK_ID + "/deliver", {}],
      ["/ax/v1/tasks/" + RECOVERY_TASK_ID + "/start", { receipt: OLD_RECEIPT, leaseToken: currentLease.lease_token }],
      ["/ax/v1/tasks/" + RECOVERY_TASK_ID + "/uncertain", { reason: "late uncertainty", leaseToken: currentLease.lease_token }],
      ["/ax/v1/tasks/" + RECOVERY_TASK_ID + "/adapter-unavailable", { reason: "late unavailable", receipt: OLD_RECEIPT, leaseToken: currentLease.lease_token }]
    ];
    for (const [path, body] of attempts) {
      const res = await h.request(h.tokens.write, "POST", path, body);
      assert.ok(res.status >= 400, path + " must be refused, got " + res.status + " " + JSON.stringify(res.body));
    }
    const manual = await h.request(h.tokens.approve, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/recover`, {
      confirm: "requeue", reason: "stale worker cannot requeue recovered task"
    });
    assert.ok(manual.status >= 400, JSON.stringify(manual.body));
    assert.equal(snapshot(h.db), before, "no stale progress/ack/retry call changed durable task state");
    assert.equal(JSON.stringify(h.runtime.calls), callsBefore, "stale progress/ack/retry calls never touched missionRuntime");
  } finally { await h.close(); }
});

test("M187-17 escalation and recovery history remain intact after recovery and stale-worker attempts", async () => {
  const h = await setup({ leaseOwner: "test-write", escalations: true, receipt: OLD_RECEIPT });
  try {
    const beforeEscalations = escalationRows(h.db);
    const historicBefore = JSON.stringify(beforeEscalations.find((row) => row.escalation_id === "esc_m187_resolved_1"));
    const attemptsBefore = attemptsRows(h.db);
    const { approvalId, applied } = await recoverCurrent(h);
    assert.equal(applied.missionAdvanced, false);

    const afterEscalations = escalationRows(h.db);
    assert.equal(afterEscalations.length, beforeEscalations.length, "recovery never deletes escalation rows");
    assert.deepEqual(afterEscalations.filter((row) => row.status === "open"), [], "open escalations resolved");
    assert.equal(JSON.stringify(afterEscalations.find((row) => row.escalation_id === "esc_m187_resolved_1")), historicBefore, "historic resolution preserved");
    for (const row of afterEscalations.filter((item) => item.escalation_id !== "esc_m187_resolved_1")) {
      assert.equal(row.resolution, "task_recovery");
      assert.ok(row.resolved_at);
      assert.ok(row.resolved_by);
    }
    assert.deepEqual(attemptsRows(h.db), attemptsBefore, "recovery does not erase or duplicate attempt history");
    assert.equal(taskRow(h.db).attempts, 1);
    const recoveryEvents = eventRows(h.db).filter((row) => row.event_type === "recovery.applied");
    assert.equal(recoveryEvents.length, 1);
    const detail = JSON.parse(recoveryEvents[0].detail);
    assert.deepEqual(detail.runIds, ["501", "502"]);
    assert.equal(detail.missionAdvanced, 0);
    assert.equal(detail.leaseFenced, 1);
    assert.equal(detail.fencingVersion, 8);
    assert.equal(detail.approvalId, approvalId);

    const before = snapshot(h.db);
    const stale = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, {
      outcome: "completed", leaseToken: LEASE_TOKEN, fencingVersion: 7, receipt: OLD_RECEIPT, evidence: PROBE_EVIDENCE
    });
    assert.ok(stale.status >= 400, JSON.stringify(stale.body));
    assert.notEqual(stale.body.replay, true);
    assert.equal(snapshot(h.db), before);
    assert.equal(eventRows(h.db).filter((row) => row.event_type === "recovery.applied").length, 1);
    assert.equal(ledgerRow(h.db).status, "applied");
    assert.equal(h.runtime.calls.outcome, 0);
  } finally { await h.close(); }
});
