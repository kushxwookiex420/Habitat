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
  RECOVERY_TASK_ID, RECOVERY_MISSION_ID, RECOVERY_COMMIT_SHA
} from "../ax-task-recovery.mjs";

const NOW = Date.parse("2026-12-13T01:00:00Z");
const DIR = "/habitat-task ci.status " + RECOVERY_COMMIT_SHA;
const OWNER_SECRET = "z".repeat(48);

const SCHEMA = [
  "CREATE TABLE habitat_ax_task_deliveries (delivery_id TEXT PRIMARY KEY, actor_id TEXT, issue_number INTEGER, kind TEXT, directive TEXT, state TEXT, attempts INTEGER, lease_owner TEXT, lease_expires_at TEXT, mission_id TEXT, last_error TEXT, evidence TEXT, created_at TEXT, updated_at TEXT)",
  "CREATE TABLE habitat_ax_missions (id TEXT PRIMARY KEY, status TEXT, record_json TEXT, updated_at TEXT)",
  "CREATE TABLE habitat_ax_gateway_clients (id TEXT PRIMARY KEY, label TEXT, token_hash TEXT, scopes TEXT, created_at TEXT, expires_at TEXT, revoked_at TEXT, last_used_at TEXT)",
  "CREATE TABLE habitat_ax_gateway_nonces (client_id TEXT, nonce TEXT, expires_at TEXT, PRIMARY KEY (client_id, nonce))",
  "CREATE TABLE habitat_ax_gateway_audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, client_id TEXT, at TEXT, method TEXT, path TEXT, status INTEGER, outcome TEXT, detail_json TEXT)",
  "CREATE TABLE habitat_ax_gateway_rate_limits (client_id TEXT, window_start INTEGER, count INTEGER, PRIMARY KEY (client_id, window_start))"
];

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
    { id: 501, path: ".github/workflows/ax-pr-checks.yml", name: "AX PR checks", headSha: RECOVERY_COMMIT_SHA, status: "completed", conclusion: "success", updatedAt: "2026-12-12T20:05:00Z" },
    { id: 502, path: ".github/workflows/test_runner.yml", name: "Habitat Build Test", headSha: RECOVERY_COMMIT_SHA, status: "completed", conclusion: "success", updatedAt: "2026-12-12T20:06:00Z" }
  ];
}

function ciVerifier() {
  return async () => ({
    ok: true,
    evidence: { repository: "kushxwookiex420/Habitat", commitSha: RECOVERY_COMMIT_SHA, runId: 501, workflow: ".github/workflows/ax-pr-checks.yml", conclusion: "success", verifiedAt: new Date(NOW).toISOString(), runs: runs() }
  });
}

async function setup({ migrate = true, ci = null } = {}) {
  const db = new DatabaseSync(":memory:");
  for (const sql of SCHEMA) db.exec(sql);
  if (migrate) db.exec(readFileSync(new URL("../migrations/0036_ax_task_recoveries.sql", import.meta.url), "utf8"));
  db.prepare("INSERT INTO habitat_ax_task_deliveries (delivery_id, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, evidence, updated_at) VALUES (?, ?, ?, 'blocked', 1, 'gw-eb767b2460c3', '2026-12-12T20:17:20.706Z', ?, NULL, '2026-12-12T20:15:30.192Z')")
    .run(RECOVERY_TASK_ID, "ci.status", DIR, RECOVERY_MISSION_ID);
  db.prepare("INSERT INTO habitat_ax_missions (id, status, record_json, updated_at) VALUES (?, 'planned', ?, '2026-12-12T20:15:02.778Z')")
    .run(RECOVERY_MISSION_ID, JSON.stringify({ tasks: [{ id: "delivery", external: true, status: "pending" }], approvals: [] }));

  const recoverySecret = randomBytes(24).toString("base64url");
  const recoveryToken = "axg_test-recovery_" + recoverySecret;
  const writeSecret = randomBytes(24).toString("base64url");
  const writeToken = "axg_test-write_" + writeSecret;
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  db.prepare("INSERT INTO habitat_ax_gateway_clients (id, label, token_hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)")
    .run("test-recovery", "test recovery", hash(recoverySecret), "tasks:recover", new Date(NOW).toISOString());
  db.prepare("INSERT INTO habitat_ax_gateway_clients (id, label, token_hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)")
    .run("test-write", "test write", hash(writeSecret), "tasks:write", new Date(NOW).toISOString());

  const repository = createGatewayRepository({ query: queryFor(db), now: () => new Date(NOW).toISOString() });
  const owner = createOwnerAttestation({ secret: OWNER_SECRET, now: () => NOW });
  const app = express();
  app.use(express.json());
  registerAxGateway(app, { enabled: true, repository, ownerVerifier: owner, ciVerifier: ci || ciVerifier(), now: () => NOW });
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const port = server.address().port;

  let requestCounter = 0;
  const post = async (path, token, body) => {
    requestCounter += 1;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
        "x-ax-timestamp": String(NOW),
        "x-ax-nonce": "route-test-" + String(requestCounter).padStart(4, "0") + "-" + randomBytes(4).toString("hex")
      },
      body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  };

  return {
    db, post, owner, recoveryToken, writeToken,
    close: async () => { await new Promise((resolve) => server.close(resolve)); db.close(); }
  };
}

function approveAttestation(owner) {
  const statement = approveStatement({ taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA });
  const fields = attestationFields({ operation: "approve", taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, statement });
  return owner.sign(fields).attestation;
}

function applyAttestation(owner, approvalId) {
  const statement = applyStatement({ taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, approvalId });
  const fields = attestationFields({ operation: "apply", taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, statement });
  return owner.sign(fields).attestation;
}

test("ROUTE-01 a tasks:write client cannot use the recovery approval route", async () => {
  const h = await setup();
  try {
    const refused = await h.post(`/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery/approval`, h.writeToken, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, attestation: approveAttestation(h.owner)
    });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, "gateway_scope_required");
  } finally { await h.close(); }
});

test("ROUTE-02 a tampered owner attestation is refused on the approval route", async () => {
  const h = await setup();
  try {
    const attestation = approveAttestation(h.owner);
    const refused = await h.post(`/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery/approval`, h.recoveryToken, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, attestation: { ...attestation, mac: "0".repeat(64) }
    });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, "owner_attestation_invalid");
  } finally { await h.close(); }
});

test("ROUTE-03 a replayed owner attestation is refused with 403, not a wiring error", async () => {
  const h = await setup();
  try {
    const attestation = approveAttestation(h.owner);
    const first = await h.post(`/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery/approval`, h.recoveryToken, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, attestation
    });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const second = await h.post(`/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery/approval`, h.recoveryToken, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, attestation
    });
    assert.equal(second.status, 403);
    assert.equal(second.body.code, "owner_attestation_replayed");
  } finally { await h.close(); }
});

test("ROUTE-04 approve then apply completes the task, records identities and replays safely", async () => {
  const h = await setup();
  try {
    const approved = await h.post(`/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery/approval`, h.recoveryToken, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, attestation: approveAttestation(h.owner)
    });
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    assert.equal(approved.body.missionAdvanced, false);
    const approvalId = approved.body.approvalId;
    assert.match(approvalId, /^rcv_[0-9a-f]{18}$/);

    const applied = await h.post(`/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery`, h.recoveryToken, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, approvalId, attestation: applyAttestation(h.owner, approvalId)
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.status, "applied");
    assert.equal(applied.body.missionAdvanced, false);

    const task = h.db.prepare("SELECT state, attempts, lease_owner, lease_expires_at, evidence FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
    assert.equal(task.state, "completed");
    assert.equal(task.attempts, 1);
    assert.equal(task.lease_owner, "gw-eb767b2460c3");
    assert.equal(task.lease_expires_at, "2026-12-12T20:17:20.706Z");
    const marker = JSON.parse(task.evidence);
    assert.equal(marker.recovery.approvalId, approvalId);
    assert.deepEqual(marker.recovery.runIds, ["501", "502"]);

    const ledger = h.db.prepare("SELECT status, applied_key_id, requested_by_client_id FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
    assert.equal(ledger.status, "applied");
    assert.equal(ledger.applied_key_id, "owner-1");
    assert.equal(ledger.requested_by_client_id, "test-recovery");

    const replay = await h.post(`/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery`, h.recoveryToken, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, approvalId, attestation: applyAttestation(h.owner, approvalId)
    });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.replay, true);

    const audits = h.db.prepare("SELECT outcome FROM habitat_ax_gateway_audit WHERE path LIKE '%recovery%'").all();
    assert.equal(audits.some((row) => row.outcome === "task_recovery_applied"), true);
    assert.equal(audits.some((row) => row.outcome === "task_recovery_approval_replay" || row.outcome === "task_recovery_replay"), true);
  } finally { await h.close(); }
});

test("ROUTE-05 apply before approval is refused and the task is unchanged", async () => {
  const h = await setup();
  try {
    const refused = await h.post(`/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery`, h.recoveryToken, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, approvalId: "rcv_missing", attestation: applyAttestation(h.owner, "rcv_missing")
    });
    assert.equal(refused.status, 409);
    const task = h.db.prepare("SELECT state, attempts FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
    assert.equal(task.state, "blocked");
    assert.equal(task.attempts, 1);
  } finally { await h.close(); }
});

test("ROUTE-07 a different task id is refused before any write", async () => {
  const h = await setup();
  try {
    const otherTask = "tsk_other-0000-0000-0000-000000000000";
    const statement = approveStatement({ taskId: otherTask, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA });
    const fields = attestationFields({ operation: "approve", taskId: otherTask, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, statement });
    const refused = await h.post(`/ax/v1/tasks/${otherTask}/recovery/approval`, h.recoveryToken, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, attestation: h.owner.sign(fields).attestation
    });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "recovery_task_not_pinned");
  } finally { await h.close(); }
});

test("ROUTE-08 a different mission id is refused before any write", async () => {
  const h = await setup();
  try {
    const otherMission = "msn_other";
    const statement = approveStatement({ taskId: RECOVERY_TASK_ID, missionId: otherMission, commit: RECOVERY_COMMIT_SHA });
    const fields = attestationFields({ operation: "approve", taskId: RECOVERY_TASK_ID, missionId: otherMission, commit: RECOVERY_COMMIT_SHA, statement });
    const refused = await h.post(`/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery/approval`, h.recoveryToken, {
      missionId: otherMission, commit: RECOVERY_COMMIT_SHA, attestation: h.owner.sign(fields).attestation
    });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "recovery_mission_not_pinned");
  } finally { await h.close(); }
});

test("ROUTE-09 a task of the wrong kind is refused", async () => {
  const h = await setup();
  try {
    h.db.prepare("UPDATE habitat_ax_task_deliveries SET kind = 'deploy' WHERE delivery_id = ?").run(RECOVERY_TASK_ID);
    const refused = await h.post(`/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery/approval`, h.recoveryToken, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, attestation: approveAttestation(h.owner)
    });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "recovery_kind_mismatch");
  } finally { await h.close(); }
});

test("ROUTE-10 a mission cancelled during CI verification fails closed at the CAS", async () => {
  let h;
  const racingCi = async () => {
    h.db.prepare("UPDATE habitat_ax_missions SET status = 'cancelled' WHERE id = ?").run(RECOVERY_MISSION_ID);
    return { ok: true, evidence: { commitSha: RECOVERY_COMMIT_SHA, verifiedAt: new Date(NOW).toISOString(), runs: runs() } };
  };
  h = await setup({ ci: racingCi });
  try {
    const approved = await h.post(`/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery/approval`, h.recoveryToken, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, attestation: approveAttestation(h.owner)
    });
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const approvalId = approved.body.approvalId;
    const refused = await h.post(`/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery`, h.recoveryToken, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, approvalId, attestation: applyAttestation(h.owner, approvalId)
    });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "recovery_cas_zero_rows");
    const task = h.db.prepare("SELECT state, attempts FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
    assert.equal(task.state, "blocked");
    assert.equal(task.attempts, 1);
  } finally { await h.close(); }
});

test("ROUTE-11 an empty CI snapshot cannot authorize recovery", async () => {
  const emptyCi = async () => ({ ok: true, evidence: { commitSha: RECOVERY_COMMIT_SHA, verifiedAt: new Date(NOW).toISOString(), runs: [] } });
  const h = await setup({ ci: emptyCi });
  try {
    const approved = await h.post(`/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery/approval`, h.recoveryToken, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, attestation: approveAttestation(h.owner)
    });
    const approvalId = approved.body.approvalId;
    const refused = await h.post(`/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery`, h.recoveryToken, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, approvalId, attestation: applyAttestation(h.owner, approvalId)
    });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "ci_evidence_empty");
    const task = h.db.prepare("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
    assert.equal(task.state, "blocked");
  } finally { await h.close(); }
});

test("ROUTE-06 a deployment without migration 0036 refuses cleanly", async () => {
  const h = await setup({ migrate: false });
  try {
    const refused = await h.post(`/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery/approval`, h.recoveryToken, {
      missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, attestation: approveAttestation(h.owner)
    });
    assert.equal(refused.status, 503);
    assert.equal(refused.body.code, "recovery_ledger_unavailable");
  } finally { await h.close(); }
});
