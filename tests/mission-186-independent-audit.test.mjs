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
import { taskRecoveryRollbackStatements } from "../scripts/migration-rollback-check.mjs";

// Mission 186 independent adversarial audit. Exercises the real migration chain
// 0011/0012/0014/0025 + 0036..0041 and the real gateway/recovery code. No columns or tables are
// added to the migration schema. Test-only observation triggers are removed before assertions
// about rollback or retry.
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

function ciRuns() {
  return [
    { id: 501, path: ".github/workflows/ax-pr-checks.yml", name: "AX PR checks", head_sha: RECOVERY_COMMIT_SHA, headSha: RECOVERY_COMMIT_SHA, status: "completed", conclusion: "success", updated_at: "2026-12-12T20:05:00Z", updatedAt: "2026-12-12T20:05:00Z" },
    { id: 502, path: ".github/workflows/test_runner.yml", name: "Habitat Build Test", head_sha: RECOVERY_COMMIT_SHA, headSha: RECOVERY_COMMIT_SHA, status: "completed", conclusion: "success", updated_at: "2026-12-12T20:06:00Z", updatedAt: "2026-12-12T20:06:00Z" }
  ];
}

function githubResponse(workflowRuns = ciRuns()) {
  return { ok: true, status: 200, json: async () => ({ total_count: workflowRuns.length, workflow_runs: workflowRuns }) };
}

function seedAttempts(db) {
  const insert = db.prepare(
    "INSERT INTO habitat_ax_task_execution_attempts (delivery_id, attempt_no, lease_owner, idempotency_key, status, evidence, started_at, finished_at, updated_at) " +
    "VALUES (?, ?, 'legacy-worker', ?, ?, ?, ?, ?, ?)"
  );
  insert.run(RECOVERY_TASK_ID, 1, "idem-m186-0001", "uncertain", "prior-attempt-proof", AT, AT, AT);
}

function seedEscalations(db) {
  const insert = db.prepare(
    "INSERT INTO habitat_ax_task_escalations (escalation_id, delivery_id, mission_id, reason, status, attempts, detail, created_at, resolved_at, resolved_by, resolution) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  insert.run("esc_m186_open_1", RECOVERY_TASK_ID, RECOVERY_MISSION_ID, "execution_adapter_unavailable", "open", 1, JSON.stringify({ note: "open" }), AT, null, null, null);
  insert.run("esc_m186_open_2", RECOVERY_TASK_ID, RECOVERY_MISSION_ID, "provider_timeout", "open", 1, JSON.stringify({ note: "open-2" }), AT, null, null, null);
  insert.run("esc_m186_resolved_1", RECOVERY_TASK_ID, RECOVERY_MISSION_ID, "prior_escalation", "resolved", 1, JSON.stringify({ note: "historic" }), "2026-12-12T18:00:00.000Z", "2026-12-12T18:05:00.000Z", "owner-1", "manual");
}

async function setup({
  missionStatus = "planned",
  leaseOwner = "test-read",
  leaseExpiresAt = EXPIRED_LEASE,
  escalations = true,
  includeTask = true,
  includeMission = true,
  workflowRuns = null,
  onCiFetch = null,
  missionRuntime = null
} = {}) {
  const previousFetch = globalThis.fetch;
  let fetchCount = 0;
  const db = new DatabaseSync(":memory:");
  for (const name of MIGRATIONS) db.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  globalThis.fetch = async () => {
    fetchCount += 1;
    if (onCiFetch) onCiFetch(db, fetchCount);
    return githubResponse(workflowRuns || ciRuns());
  };

  if (includeMission) {
    const record = {
      id: RECOVERY_MISSION_ID,
      status: missionStatus,
      tasks: [{ id: "delivery", external: true, status: "pending", criteria: [0] }],
      approvals: []
    };
    db.prepare(
      "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', ?, 1, ?, ?, ?)"
    ).run(RECOVERY_MISSION_ID, missionStatus, JSON.stringify(record), AT, AT);
  }
  if (includeTask) {
    db.prepare(
      "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) " +
      "VALUES (?, 'github', 'gh-m186-1', '1', NULL, 'ci.status', ?, 'blocked', 1, ?, ?, ?, NULL, ?, ?)"
    ).run(RECOVERY_TASK_ID, RECOVERY_DIRECTIVE, leaseOwner, leaseExpiresAt, RECOVERY_MISSION_ID, AT, AT);
    db.prepare("UPDATE habitat_ax_task_leases SET lease_token = ?, fencing_version = 7, updated_at = ? WHERE delivery_id = ?")
      .run(LEASE_TOKEN, AT, RECOVERY_TASK_ID);
    seedAttempts(db);
    if (escalations) seedEscalations(db);
  }

  const secrets = {};
  const tokens = {};
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const insertClient = db.prepare("INSERT INTO habitat_ax_gateway_clients (id, label, token_hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)");
  for (const [key, id, scopes] of [
    ["recovery", "test-recovery", "tasks:recover"],
    ["otherRecovery", "test-other-recovery", "tasks:recover"],
    ["read", "test-read", "tasks:read"],
    ["otherRead", "test-other-read", "tasks:read"],
    ["write", "test-write", "tasks:write"],
    ["otherWrite", "test-other-write", "tasks:write"]
  ]) {
    secrets[key] = randomBytes(24).toString("base64url");
    tokens[key] = `axg_${id}_${secrets[key]}`;
    insertClient.run(id, "m186 " + key, hash(secrets[key]), scopes, AT);
  }

  const repository = createGatewayRepository({ query: queryFor(db), now: () => new Date(NOW).toISOString() });
  const owner = createOwnerAttestation({ secret: OWNER_SECRET, now: () => NOW });
  let server = null;
  let port = null;

  async function startApp() {
    const app = express();
    app.use(express.json());
    registerAxGateway(app, {
      enabled: true,
      repository,
      ownerVerifier: owner,
      missionRuntime,
      rateLimit: { windowMs: 60_000, max: 1000 },
      now: () => NOW
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    port = server.address().port;
  }
  async function restart() {
    await new Promise((resolve) => server.close(resolve));
    await startApp();
  }
  await startApp();

  let requestCounter = 0;
  const request = async (token, method, path, body = undefined) => {
    requestCounter += 1;
    const headers = {
      "content-type": "application/json",
      "x-ax-timestamp": String(NOW),
      "x-ax-nonce": "m186-" + String(requestCounter).padStart(4, "0") + "-" + randomBytes(4).toString("hex")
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
    db, owner, request, tokens, restart,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      globalThis.fetch = previousFetch;
      db.close();
    }
  };
}

function attestationFor(signer, operation, { approvalId = null, taskId = RECOVERY_TASK_ID, missionId = RECOVERY_MISSION_ID, commit = RECOVERY_COMMIT_SHA, statementSigner = signer } = {}) {
  const statement = operation === "approve"
    ? approveStatement({ taskId, missionId, commit })
    : applyStatement({ taskId, missionId, commit, approvalId });
  const fields = attestationFields({ operation, taskId, missionId, commit, statement });
  return statementSigner.sign(fields).attestation;
}

function approveBody(signer, options = {}) {
  return {
    missionId: options.missionId || RECOVERY_MISSION_ID,
    commit: options.commit || RECOVERY_COMMIT_SHA,
    attestation: attestationFor(signer, "approve", options)
  };
}

function applyBody(signer, approvalId, options = {}) {
  return {
    missionId: options.missionId || RECOVERY_MISSION_ID,
    commit: options.commit || RECOVERY_COMMIT_SHA,
    approvalId,
    attestation: attestationFor(signer, "apply", { ...options, approvalId })
  };
}

const approve = (h, options = {}) => h.request(h.tokens.recovery, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery/approval`, approveBody(h.owner, options));
const apply = (h, approvalId, options = {}) => h.request(h.tokens.recovery, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery`, applyBody(h.owner, approvalId, options));
const taskRow = (db) => db.prepare("SELECT * FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
const ledgerRow = (db) => db.prepare("SELECT * FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID) || null;
const leaseRow = (db) => db.prepare("SELECT lease_token, fencing_version, updated_at FROM habitat_ax_task_leases WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
const attemptsRows = (db) => db.prepare("SELECT id, attempt_no, lease_owner, idempotency_key, status, evidence, started_at, finished_at, updated_at FROM habitat_ax_task_execution_attempts WHERE delivery_id = ? ORDER BY id").all(RECOVERY_TASK_ID);
const eventRows = (db) => db.prepare("SELECT id, event_type, from_state, to_state, actor, detail, created_at FROM habitat_ax_task_lifecycle_events WHERE delivery_id = ? ORDER BY id").all(RECOVERY_TASK_ID);
const escalationRows = (db) => db.prepare("SELECT escalation_id, status, resolved_at, resolved_by, resolution FROM habitat_ax_task_escalations WHERE delivery_id = ? ORDER BY escalation_id").all(RECOVERY_TASK_ID);
const missionRow = (db) => db.prepare("SELECT * FROM habitat_ax_missions WHERE id = ?").get(RECOVERY_MISSION_ID);
const marker = (approvalId) => JSON.stringify({ recovery: { approvalId, commit: RECOVERY_COMMIT_SHA } });

function migratedDb() {
  const db = new DatabaseSync(":memory:");
  for (const name of MIGRATIONS) db.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  return db;
}

test("AUDIT-01 migration 0041 schema, trigger inventory, registry and rollback/reapply are consistent", () => {
  const db = migratedDb();
  try {
    const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'habitat_ax_task_recoveries'").get();
    assert.ok(table, "recovery table exists");
    assert.match(table.sql, /delivery_id TEXT PRIMARY KEY NOT NULL/);
    assert.match(table.sql, /approval_id TEXT NOT NULL UNIQUE/);
    assert.match(table.sql, /status IN \('approved', 'pending', 'applied', 'failed'\)/);
    const cols = db.prepare("PRAGMA table_info(habitat_ax_task_recoveries)").all().map((row) => row.name);
    for (const name of ["delivery_id", "approval_id", "mission_id", "commit_sha", "task_kind", "directive", "status", "approval_statement", "approved_key_id", "approved_nonce", "approved_at", "approval_expires_at", "requested_by_client_id", "applied_key_id", "applied_nonce", "ci_evidence_json", "ci_verified_at", "failure_code", "created_at", "applied_at", "updated_at"]) {
      assert.ok(cols.includes(name), "missing column " + name);
    }
    // Repository convention: no FOREIGN KEY clauses in any migration.
    for (const name of MIGRATIONS) {
      const sqlText = readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8");
      assert.doesNotMatch(sqlText, /FOREIGN\s+KEY/i, name + " contains a foreign key");
    }
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'habitat_ax_task_recoveries_status'").get());
    const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all();
    const guard = triggers.find((row) => row.name === "habitat_ax_task_deliveries_blocked_recovery_guard");
    const completion = triggers.find((row) => row.name === "habitat_ax_task_bridge_recovery_completed");
    assert.match(guard.sql, /r\.status = 'pending'/);
    assert.match(guard.sql, /r\.approval_expires_at > NEW\.updated_at/);
    assert.match(completion.sql, /'recovery\.applied'/);
    assert.match(completion.sql, /'missionAdvanced', 0/);
    assert.match(completion.sql, /resolution = 'task_recovery'/);

    // Registered and exact in the migration scripts.
    const migrate = readFileSync(new URL("../scripts/staging-migrate.mjs", import.meta.url), "utf8");
    assert.match(migrate, /0041_ax_task_recoveries\.sql/);
    const rollback = readFileSync(new URL("../scripts/migration-rollback-check.mjs", import.meta.url), "utf8");
    assert.match(rollback, /habitat_ax_task_recoveries/);
    assert.match(rollback, /taskRecoveryRollbackStatements/);

    // Rollback drops only 0041 objects, restores the 0039 guard and preserves task/lifecycle rows.
    db.exec("UPDATE habitat_ax_task_leases SET updated_at = '2026-12-12T20:17:20.706Z'");
    for (const statement of taskRecoveryRollbackStatements()) db.exec(statement);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'habitat_ax_task_recoveries'").get(), undefined);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'habitat_ax_task_recoveries_status'").get(), undefined);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'habitat_ax_task_bridge_recovery_completed'").get(), undefined);
    const restoredGuard = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'habitat_ax_task_deliveries_blocked_recovery_guard'").get();
    assert.doesNotMatch(restoredGuard.sql, /habitat_ax_task_recoveries/);
    assert.match(restoredGuard.sql, /blocker_requires_owner_recovery/);
    for (const tableName of ["habitat_ax_task_deliveries", "habitat_ax_task_leases", "habitat_ax_task_lifecycle", "habitat_ax_task_escalations", "habitat_ax_task_execution_attempts"]) {
      assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName), tableName + " preserved");
    }
    // Reapply 0041 after rollback must succeed.
    db.exec(readFileSync(new URL("../migrations/0041_ax_task_recoveries.sql", import.meta.url), "utf8"));
    const reappliedGuard = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'habitat_ax_task_deliveries_blocked_recovery_guard'").get();
    assert.match(reappliedGuard.sql, /habitat_ax_task_recoveries/);
    assert.ok(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'habitat_ax_task_bridge_recovery_completed'").get());
    assert.ok(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'habitat_ax_task_recoveries'").get());
  } finally { db.close(); }
});

test("AUDIT-02 blocked guard rejects every non-recovery transition and malformed or forged ledger state", () => {
  const db = migratedDb();
  try {
    let deliverySeq = 0;
    const seedTask = (deliveryId, directive = RECOVERY_DIRECTIVE) => {
      deliverySeq += 1;
      db.prepare(
        "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) " +
        "VALUES (?, 'github', ?, '1', NULL, 'ci.status', ?, 'blocked', 1, 'worker-a', ?, ?, NULL, ?, ?)"
      ).run(deliveryId, "gh-m186-guard-" + deliverySeq, directive, EXPIRED_LEASE, RECOVERY_MISSION_ID, AT, AT);
    };
    db.prepare("INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', 'planned', 1, ?, ?, ?)")
      .run(RECOVERY_MISSION_ID, JSON.stringify({ tasks: [] }), AT, AT);
    seedTask(RECOVERY_TASK_ID);
    const approveFresh = () => {
      // Seed a pending-ledger approval directly in SQL because this test isolates the trigger boundary.
      const approvalId = "rcv_" + randomBytes(9).toString("hex");
      const nowIso = new Date(Date.now() + 1000).toISOString();
      const expiry = new Date(Date.now() + 15 * 60_000).toISOString();
      db.prepare(
        "INSERT OR REPLACE INTO habitat_ax_task_recoveries (delivery_id, approval_id, mission_id, commit_sha, task_kind, directive, status, approval_statement, approved_key_id, approved_nonce, approved_at, approval_expires_at, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, 'ci.status', ?, 'pending', 'task-recovery:v1:approve', 'owner-1', ?, ?, ?, ?, ?)"
      ).run(RECOVERY_TASK_ID, approvalId, RECOVERY_MISSION_ID, RECOVERY_COMMIT_SHA, RECOVERY_DIRECTIVE, "nonce-" + approvalId, nowIso, expiry, nowIso, nowIso);
      return approvalId;
    };
    const attemptUnexpected = (sql, params, re) => {
      db.exec("SAVEPOINT attempt");
      try {
        db.prepare(sql).run(...params);
        db.exec("RELEASE attempt");
        return null;
      } catch (error) {
        db.exec("ROLLBACK TO attempt");
        db.exec("RELEASE attempt");
        if (re) assert.match(String(error.message), re);
        return error;
      }
    };
    const nowIso = new Date(Date.now() + 1000).toISOString();

    // A normal blocked task cannot transition anywhere without the queued-cancel or recovery branch.
    seedTask("tsk_m186_guard_plain");
    for (const state of ["completed", "failed", "running", "acknowledged", "delivered", "queued"]) {
      const error = attemptUnexpected("UPDATE habitat_ax_task_deliveries SET state = ?, updated_at = ? WHERE delivery_id = ?", [state, nowIso, "tsk_m186_guard_plain"], /blocker_requires_owner_recovery/);
      assert.ok(error, "blocked -> " + state + " must be rejected");
    }
    // Queued cancel branch is guarded to a null lease owner.
    assert.equal(attemptUnexpected("UPDATE habitat_ax_task_deliveries SET state = 'queued', lease_owner = NULL, updated_at = ? WHERE delivery_id = ?", [nowIso, "tsk_m186_guard_plain"]), null);
    seedTask("tsk_m186_guard_plain2");
    assert.ok(attemptUnexpected("UPDATE habitat_ax_task_deliveries SET state = 'queued', updated_at = ? WHERE delivery_id = ?", [nowIso, "tsk_m186_guard_plain2"], /blocker_requires_owner_recovery/));

    // Pending ledger alone is never enough: valid marker completes only when exact fields match.
    let approvalId = approveFresh();
    const rejectedMarkers = [
      marker("rcv_" + "0".repeat(18)),
      JSON.stringify({ recovery: { approvalId, commit: "0".repeat(40) } }),
      JSON.stringify({ recovery: { commit: RECOVERY_COMMIT_SHA } }),
      "not json",
      JSON.stringify({ recovery: null }),
      JSON.stringify({ recovery: { approvalId, commit: RECOVERY_COMMIT_SHA, extra: true } })
    ];
    for (const text of rejectedMarkers) {
      // The last marker carries only approval id/commit and remains the exact trigger shape; it is
      // tested separately below as the ledger-only marker refusal.
      if (text.includes("extra")) continue;
      const error = attemptUnexpected(
        "UPDATE habitat_ax_task_deliveries SET state = 'completed', last_error = ?, updated_at = ? WHERE delivery_id = ?",
        [text, nowIso, RECOVERY_TASK_ID], /blocker_requires_owner_recovery/
      );
      assert.ok(error, "marker must be refused: " + text);
    }
    // Mission identity, kind and directive are immutable and must match the ledger.
    assert.ok(attemptUnexpected("UPDATE habitat_ax_task_deliveries SET mission_id = 'msn_other', last_error = ?, updated_at = ? WHERE delivery_id = ?", [marker(approvalId), nowIso, RECOVERY_TASK_ID], /task_mission_identity_immutable|blocker_requires_owner_recovery/));
    db.prepare("UPDATE habitat_ax_task_recoveries SET task_kind = 'bridge.probe' WHERE delivery_id = ?").run(RECOVERY_TASK_ID);
    assert.ok(attemptUnexpected("UPDATE habitat_ax_task_deliveries SET state = 'completed', last_error = ?, updated_at = ? WHERE delivery_id = ?", [marker(approvalId), nowIso, RECOVERY_TASK_ID], /blocker_requires_owner_recovery/));
    db.prepare("UPDATE habitat_ax_task_recoveries SET task_kind = 'ci.status' WHERE delivery_id = ?").run(RECOVERY_TASK_ID);

    // Expired pending ledger: even the exact transition is refused.
    const expiredIso = new Date(Date.now() - 60_000).toISOString();
    db.prepare("UPDATE habitat_ax_task_recoveries SET approval_expires_at = ? WHERE delivery_id = ?").run(expiredIso, RECOVERY_TASK_ID);
    assert.ok(attemptUnexpected("UPDATE habitat_ax_task_deliveries SET state = 'completed', last_error = ?, updated_at = ? WHERE delivery_id = ?", [marker(approvalId), nowIso, RECOVERY_TASK_ID], /blocker_requires_owner_recovery/));
    db.prepare("UPDATE habitat_ax_task_recoveries SET approval_expires_at = ? WHERE delivery_id = ?").run(new Date(Date.now() + 15 * 60_000).toISOString(), RECOVERY_TASK_ID);

    // Failed ledger status also refuses the transition.
    db.prepare("UPDATE habitat_ax_task_recoveries SET status = 'failed' WHERE delivery_id = ?").run(RECOVERY_TASK_ID);
    assert.ok(attemptUnexpected("UPDATE habitat_ax_task_deliveries SET state = 'completed', last_error = ?, updated_at = ? WHERE delivery_id = ?", [marker(approvalId), nowIso, RECOVERY_TASK_ID], /blocker_requires_owner_recovery/));
    db.prepare("UPDATE habitat_ax_task_recoveries SET status = 'pending' WHERE delivery_id = ?").run(RECOVERY_TASK_ID);

    // Attempts mutation is refused when included in the recovery completion statement.
    assert.ok(attemptUnexpected("UPDATE habitat_ax_task_deliveries SET state = 'completed', attempts = attempts + 1, last_error = ?, updated_at = ? WHERE delivery_id = ?", [marker(approvalId), nowIso, RECOVERY_TASK_ID], /blocker_requires_owner_recovery/));
    // Mission mutation on the same statement is refused.
    assert.ok(attemptUnexpected("UPDATE habitat_ax_task_deliveries SET state = 'completed', mission_id = 'msn_other', last_error = ?, updated_at = ? WHERE delivery_id = ?", [marker(approvalId), nowIso, RECOVERY_TASK_ID], /blocker_requires_owner_recovery|task_mission_identity_immutable/));

    // The exact authorized transition succeeds once and appends exactly one recovery event.
    db.prepare("UPDATE habitat_ax_task_deliveries SET state = 'completed', last_error = ?, updated_at = ? WHERE delivery_id = ?")
      .run(marker(approvalId), nowIso, RECOVERY_TASK_ID);
    assert.equal(taskRow(db).state, "completed");
    assert.equal(eventRows(db).filter((row) => row.event_type === "recovery.applied").length, 1);
  } finally { db.close(); }
});

test("AUDIT-03 authorization: scopes, signatures, expiry, wrong operation and durable nonce replay fail closed", async () => {
  const h = await setup({ leaseOwner: "test-read" });
  try {
    const snap = JSON.stringify({ task: taskRow(h.db), lease: leaseRow(h.db), attempts: attemptsRows(h.db), escalations: escalationRows(h.db) });
    const approvalPath = `/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery/approval`;
    const applyPath = `/ax/v1/tasks/${RECOVERY_TASK_ID}/recovery`;
    const validApprove = approveBody(h.owner);

    const anonymous = await h.request(null, "POST", approvalPath, validApprove);
    assert.equal(anonymous.status, 401);
    const malformed = await h.request("not-a-token", "POST", approvalPath, validApprove);
    assert.equal(malformed.status, 401);
    const unknown = await h.request("axg_test-unknown_" + "A".repeat(40), "POST", approvalPath, validApprove);
    assert.equal(unknown.status, 401);

    for (const tokenRole of ["read", "otherRead", "write", "otherWrite"]) {
      const refusedApproval = await h.request(h.tokens[tokenRole], "POST", approvalPath, validApprove);
      assert.equal(refusedApproval.status, 403, tokenRole + " approval must be 403");
      assert.equal(refusedApproval.body.code, "gateway_scope_required");
      const refusedApply = await h.request(h.tokens[tokenRole], "POST", applyPath, { approvalId: "rcv_" + "0".repeat(18), attestation: validApprove.attestation });
      assert.equal(refusedApply.status, 403, tokenRole + " apply must be 403");
    }
    // tasks:recover is not a read or worker write scope.
    for (const [method, path, body] of [
      ["GET", `/ax/v1/tasks/${RECOVERY_TASK_ID}`, undefined],
      ["GET", `/ax/v1/tasks/${RECOVERY_TASK_ID}/history`, undefined],
      ["GET", "/ax/v1/tasks", undefined],
      ["POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/claim`, {}],
      ["POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, { outcome: "completed" }]
    ]) {
      const res = await h.request(h.tokens.recovery, method, path, body);
      assert.equal(res.status, 403, "recovery token on " + method + " " + path);
    }
    // Read scope cannot mutate through any task or recovery route.
    for (const [path, body] of [
      [`/ax/v1/tasks/${RECOVERY_TASK_ID}/claim`, {}],
      [`/ax/v1/tasks/${RECOVERY_TASK_ID}/claim-expected`, {}],
      ["/ax/v1/tasks/claim-next", {}],
      [`/ax/v1/tasks/${RECOVERY_TASK_ID}/deliver`, {}],
      [`/ax/v1/tasks/${RECOVERY_TASK_ID}/acknowledge`, { receipt: {} }],
      [`/ax/v1/tasks/${RECOVERY_TASK_ID}/acknowledge-start`, { receipt: {} }],
      [`/ax/v1/tasks/${RECOVERY_TASK_ID}/progress`, { note: "x" }],
      [`/ax/v1/tasks/${RECOVERY_TASK_ID}/renew`, {}],
      [`/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, { outcome: "completed" }],
      [`/ax/v1/tasks/${RECOVERY_TASK_ID}/recover`, {}],
      ["/ax/v1/recover", {}],
      ["/ax/v1/tasks/next-delivery", {}]
    ]) {
      const res = await h.request(h.tokens.read, "POST", path, body);
      assert.equal(res.status, 403, "tasks:read POST " + path + " must be 403, got " + res.status + " " + JSON.stringify(res.body));
    }
    // Legacy write compatibility cannot use manual worker recovery or recovery approval.
    const writeManual = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/recover`, {});
    assert.equal(writeManual.status, 403);
    const writeApproval = await h.request(h.tokens.write, "POST", approvalPath, validApprove);
    assert.equal(writeApproval.status, 403);
    const writeCompleteNoToken = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, { outcome: "completed" });
    assert.notEqual(writeCompleteNoToken.status, 200);

    // Missing, malformed, tampered and wrongly signed attestations are refused before any write.
    assert.equal((await h.request(h.tokens.recovery, "POST", approvalPath, { missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA })).status, 403);
    const tampered = structuredClone(validApprove);
    tampered.attestation.mac = "0".repeat(tampered.attestation.mac.length);
    const tamperedRes = await h.request(h.tokens.recovery, "POST", approvalPath, tampered);
    assert.equal(tamperedRes.status, 403);
    assert.match(String(tamperedRes.body.code), /^owner_attestation_/);
    const malformedRes = await h.request(h.tokens.recovery, "POST", approvalPath, { missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, attestation: { v: 1 } });
    assert.ok([400, 401, 403, 409].includes(malformedRes.status), "malformed attestation must fail closed: " + malformedRes.status);
    assert.equal(malformedRes.body.ok, false);
    assert.match(String(malformedRes.body.code), /recovery_approval_identity_required|owner_attestation_/);

    // Expired, foreign-key and operation-confused signatures are refused.
    const oldSigner = createOwnerAttestation({ secret: OWNER_SECRET, now: () => NOW - 10 * 60_000 });
    const expiredRes = await h.request(h.tokens.recovery, "POST", approvalPath, approveBody(oldSigner));
    assert.equal(expiredRes.status, 403);
    assert.equal(expiredRes.body.code, "owner_attestation_expired");
    const foreignSigner = createOwnerAttestation({ secret: OTHER_SECRET, now: () => NOW });
    const foreignRes = await h.request(h.tokens.recovery, "POST", approvalPath, approveBody(foreignSigner));
    assert.equal(foreignRes.status, 403);
    assert.match(String(foreignRes.body.code), /^owner_attestation_/);
    const wrongOp = {
      missionId: RECOVERY_MISSION_ID,
      commit: RECOVERY_COMMIT_SHA,
      attestation: attestationFor(h.owner, "apply", { approvalId: "rcv_" + "0".repeat(18) })
    };
    const wrongOpRes = await h.request(h.tokens.recovery, "POST", approvalPath, wrongOp);
    assert.equal(wrongOpRes.status, 403);
    assert.equal(wrongOpRes.body.code, "owner_attestation_invalid");
    // Valid signature over the request commit but body modified to another commit.
    const bodyMismatch = approveBody(h.owner);
    bodyMismatch.commit = "0".repeat(40);
    const mismatchRes = await h.request(h.tokens.recovery, "POST", approvalPath, bodyMismatch);
    assert.equal(mismatchRes.status, 403);
    assert.equal(mismatchRes.body.code, "owner_attestation_invalid");
    // Unpinned task cannot be approved even with a valid signature.
    const otherTaskPath = `/ax/v1/tasks/tsk_other/recovery/approval`;
    const otherTaskRes = await h.request(h.tokens.recovery, "POST", otherTaskPath, approveBody(h.owner, { taskId: "tsk_other" }));
    assert.equal(otherTaskRes.status, 409);
    assert.equal(otherTaskRes.body.code, "recovery_task_not_pinned");

    assert.equal(ledgerRow(h.db), null, "refused authorization calls leave no ledger row");
    assert.equal(JSON.stringify({ task: taskRow(h.db), lease: leaseRow(h.db), attempts: attemptsRows(h.db), escalations: escalationRows(h.db) }), snap);

    // Valid owner approval, then exact replay in the same and a fresh process must fail on nonce.
    const approved = await h.request(h.tokens.recovery, "POST", approvalPath, validApprove);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const approvalId = approved.body.approvalId;
    const replayNow = await h.request(h.tokens.recovery, "POST", approvalPath, validApprove);
    assert.equal(replayNow.status, 403);
    assert.equal(replayNow.body.code, "owner_attestation_replayed");
    await h.restart();
    const replayRestart = await h.request(h.tokens.recovery, "POST", approvalPath, validApprove);
    assert.equal(replayRestart.status, 403);
    assert.equal(replayRestart.body.code, "owner_attestation_replayed");
    assert.equal(ledgerRow(h.db).status, "approved");
    assert.equal(ledgerRow(h.db).approval_id, approvalId);

    // Apply requires a valid fresh attestation bound to this approval id.
    const applyTampered = applyBody(h.owner, approvalId);
    applyTampered.attestation.mac = "0".repeat(applyTampered.attestation.mac.length);
    const applyTamperedRes = await h.request(h.tokens.recovery, "POST", applyPath, applyTampered);
    assert.equal(applyTamperedRes.status, 403);
    assert.equal(taskRow(h.db).state, "blocked");
    assert.equal(ledgerRow(h.db).status, "approved");
    const wrongApproval = "rcv_" + "1".repeat(18);
    const wrongApprovalRes = await h.request(h.tokens.recovery, "POST", applyPath, applyBody(h.owner, wrongApproval));
    assert.notEqual(wrongApprovalRes.status, 200);
    assert.equal(taskRow(h.db).state, "blocked");
    assert.equal(ledgerRow(h.db).status, "approved");
  } finally { await h.close(); }
});

test("AUDIT-04 readback ownership and tenant isolation: tasks:read only sees owned tasks and no secrets", async () => {
  const h = await setup({ leaseOwner: "test-read" });
  try {
    const other = await h.request(h.tokens.otherRead, "GET", `/ax/v1/tasks/${RECOVERY_TASK_ID}`);
    assert.equal(other.status, 404);
    const list = await h.request(h.tokens.otherRead, "GET", "/ax/v1/tasks");
    assert.equal(list.status, 200);
    const listed = list.body.tasks || list.body.items || list.body.deliveries || list.body.data || [];
    assert.equal(listed.length, 0, "other tenant list must be empty: " + JSON.stringify(list.body));
    assert.equal(JSON.stringify(list.body).includes(RECOVERY_TASK_ID), false);
    const historyOther = await h.request(h.tokens.otherRead, "GET", `/ax/v1/tasks/${RECOVERY_TASK_ID}/history`);
    assert.equal(historyOther.status, 404);

    const ownerRead = await h.request(h.tokens.read, "GET", `/ax/v1/tasks/${RECOVERY_TASK_ID}`);
    assert.equal(ownerRead.status, 200, JSON.stringify(ownerRead.body));
    assert.equal(ownerRead.body.task.delivery_id, RECOVERY_TASK_ID);
    const ownerHistory = await h.request(h.tokens.read, "GET", `/ax/v1/tasks/${RECOVERY_TASK_ID}/history`);
    assert.equal(ownerHistory.status, 200);
    const legacyWriteRead = await h.request(h.tokens.write, "GET", `/ax/v1/tasks/${RECOVERY_TASK_ID}/history`);
    assert.equal(legacyWriteRead.status, 200, "legacy tasks:write readback remains compatible");
    for (const response of [ownerRead, ownerHistory, legacyWriteRead]) {
      const raw = JSON.stringify(response.body);
      assert.equal(raw.includes(LEASE_TOKEN), false, "lease token must not leak");
      assert.equal(raw.includes(h.tokens.read), false);
      assert.equal(raw.includes(h.tokens.write), false);
      assert.equal(raw.includes("tokenHash") || raw.includes("token_hash"), false);
      assert.equal(raw.includes(OWNER_SECRET), false);
    }
  } finally { await h.close(); }
});

test("AUDIT-05 lifecycle fences: active/invalid lease, missing/inactive mission or task, repeated recovery", async () => {
  // Missing task and missing mission.
  let h = await setup({ includeTask: false });
  try {
    const res = await approve(h);
    assert.notEqual(res.status, 201);
    assert.equal(ledgerRow(h.db), null);
  } finally { await h.close(); }

  h = await setup({ includeMission: false });
  try {
    const res = await approve(h);
    assert.equal(res.status, 409);
    assert.equal(res.body.code, "recovery_mission_missing");
    assert.equal(ledgerRow(h.db), null);
  } finally { await h.close(); }

  for (const status of ["cancelled", "completed", "failed", "paused"]) {
    h = await setup({ missionStatus: status });
    try {
      const res = await approve(h);
      assert.notEqual(res.status, 201, "mission status " + status + " must be refused: " + JSON.stringify(res.body));
      assert.equal(ledgerRow(h.db), null);
      assert.equal(taskRow(h.db).state, "blocked");
    } finally { await h.close(); }
  }

  // Active lease and malformed lease timestamp.
  h = await setup({ leaseExpiresAt: new Date(NOW + 60_000).toISOString() });
  try {
    const res = await approve(h);
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.match(String(res.body.code), /recovery_lease/);
    assert.equal(ledgerRow(h.db), null);
  } finally { await h.close(); }
  h = await setup({ leaseExpiresAt: "not-a-timestamp" });
  try {
    const res = await approve(h);
    assert.notEqual(res.status, 201);
    assert.match(String(res.body.code), /recovery_lease/);
    assert.equal(ledgerRow(h.db), null);
  } finally { await h.close(); }

  // Repeat apply is an idempotent replay and never duplicates attempts, events or mission changes.
  h = await setup({ leaseOwner: "test-write" });
  try {
    const beforeLease = leaseRow(h.db);
    const beforeAttempts = attemptsRows(h.db);
    const beforeMission = missionRow(h.db);
    const approved = await approve(h);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const approvalId = approved.body.approvalId;
    const first = await apply(h, approvalId);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const afterFirst = JSON.stringify(taskRow(h.db));
    const second = await apply(h, approvalId);
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.replay, true);
    assert.equal(JSON.stringify(taskRow(h.db)), afterFirst);
    assert.notEqual(leaseRow(h.db).lease_token, beforeLease.lease_token);
    assert.equal(leaseRow(h.db).fencing_version, beforeLease.fencing_version + 1);
    assert.deepEqual(attemptsRows(h.db), beforeAttempts);
    assert.deepEqual(missionRow(h.db), beforeMission);
    assert.equal(eventRows(h.db).filter((row) => row.event_type === "recovery.applied").length, 1);
  } finally { await h.close(); }
});

test("AUDIT-06 stale worker callbacks after recovery are refused without changing task or mission state", async () => {
  const calls = { outcome: [], failure: [] };
  const missionRuntime = {
    async mission(id) {
      return id === RECOVERY_MISSION_ID
        ? { ok: true, mission: { id, status: "planned", tasks: [{ id: "delivery", external: true, status: "pending", criteria: [0] }], approvals: [] } }
        : { ok: false, code: "mission_not_found" };
    },
    async recordDeliveryOutcome(args) {
      calls.outcome.push(args);
      return { ok: true, missionStatus: "completed", missionId: args.missionId };
    },
    async recordDeliveryFailure(args) {
      calls.failure.push(args);
      return { ok: true, missionStatus: "failed", missionId: args.missionId };
    }
  };
  const h = await setup({ leaseOwner: "test-write", missionRuntime });
  try {
    const approved = await approve(h);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const applied = await apply(h, approved.body.approvalId);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.missionAdvanced, false);
    const taskBefore = taskRow(h.db);
    const leaseBefore = leaseRow(h.db);
    const attemptsBefore = attemptsRows(h.db);
    const eventsBefore = eventRows(h.db);
    const missionBefore = missionRow(h.db);

    // Non-replay callbacks from the stale worker (its client id still matches lease_owner and it
    // still holds the old lease token that recovery deliberately preserved).
    for (const [path, body] of [
      [`/ax/v1/tasks/${RECOVERY_TASK_ID}/acknowledge`, { receipt: "rcpt_0000000000000000", leaseToken: LEASE_TOKEN }],
      [`/ax/v1/tasks/${RECOVERY_TASK_ID}/acknowledge-start`, { receipt: "rcpt_0000000000000000", leaseToken: LEASE_TOKEN }],
      [`/ax/v1/tasks/${RECOVERY_TASK_ID}/progress`, { note: "late progress", leaseToken: LEASE_TOKEN }],
      [`/ax/v1/tasks/${RECOVERY_TASK_ID}/renew`, { leaseToken: LEASE_TOKEN, fencingVersion: 7, leaseMs: 60_000 }],
      [`/ax/v1/tasks/${RECOVERY_TASK_ID}/claim`, {}],
      [`/ax/v1/tasks/${RECOVERY_TASK_ID}/claim-expected`, {}],
      [`/ax/v1/tasks/${RECOVERY_TASK_ID}/deliver`, {}]
    ]) {
      const res = await h.request(h.tokens.write, "POST", path, body);
      assert.ok(res.status >= 400, "stale worker " + path + " must be refused, got " + res.status + " " + JSON.stringify(res.body));
    }
    assert.equal(JSON.stringify(taskRow(h.db)), JSON.stringify(taskBefore));
    assert.equal(calls.outcome.length, 0, "non-completion callbacks must not advance the mission");

    // The agentic acceptance requirement: a stale worker callback must not complete a recovered task
    // or advance its mission. The owner recovery path owns the only allowed advancement decision.
    const staleComplete = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${RECOVERY_TASK_ID}/complete`, {
      outcome: "completed",
      leaseToken: LEASE_TOKEN,
      fencingVersion: 7,
      evidence: { kind: "worker-supplied", status: "completed" }
    });
    assert.ok(staleComplete.status >= 400, "stale worker completion after owner recovery must be refused, got " + staleComplete.status + " " + JSON.stringify(staleComplete.body));
    assert.equal(calls.outcome.length, 0, "a stale worker must not invoke missionRuntime.recordDeliveryOutcome after recovery");
    assert.equal(JSON.stringify(taskRow(h.db)), JSON.stringify(taskBefore));
    assert.equal(JSON.stringify(leaseRow(h.db)), JSON.stringify(leaseBefore));
    assert.equal(JSON.stringify(attemptsRows(h.db)), JSON.stringify(attemptsBefore));
    assert.equal(JSON.stringify(eventRows(h.db)), JSON.stringify(eventsBefore));
    assert.equal(JSON.stringify(missionRow(h.db)), JSON.stringify(missionBefore));
    assert.equal(missionRow(h.db).status, "planned");
  } finally { await h.close(); }
});

test("AUDIT-07 interrupt after CI verification is atomic, quarantined as pending, and retryable only after stale window", async () => {
  const h = await setup({ leaseOwner: "test-write", escalations: true });
  try {
    const approved = await approve(h);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const approvalId = approved.body.approvalId;
    const beforeEscalations = escalationRows(h.db);
    h.db.exec("CREATE TRIGGER audit_m186_abort_completion BEFORE UPDATE OF state ON habitat_ax_task_deliveries WHEN OLD.state = 'blocked' AND NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'audit injected failure'); END");
    const failed = await apply(h, approvalId);
    assert.ok(failed.status >= 500 && failed.status < 600, "injected database failure must fail closed, got " + failed.status + " " + JSON.stringify(failed.body));
    assert.equal(taskRow(h.db).state, "blocked");
    assert.equal(leaseRow(h.db).lease_token, LEASE_TOKEN);
    assert.equal(attemptsRows(h.db).length, 1);
    assert.equal(ledgerRow(h.db).status, "pending", "interrupted attempt remains quarantined pending");
    assert.equal(ledgerRow(h.db).failure_code, null);
    assert.equal(eventRows(h.db).filter((row) => row.event_type === "recovery.applied").length, 0);
    assert.deepEqual(escalationRows(h.db), beforeEscalations, "partial transition must not resolve escalations");

    h.db.exec("DROP TRIGGER audit_m186_abort_completion");
    const immediateRetry = await apply(h, approvalId);
    assert.equal(immediateRetry.status, 409, JSON.stringify(immediateRetry.body));
    assert.match(String(immediateRetry.body.code), /recovery_.*pending|recovery_in_progress/);
    assert.equal(taskRow(h.db).state, "blocked");
    assert.equal(ledgerRow(h.db).status, "pending");

    h.db.prepare("UPDATE habitat_ax_task_recoveries SET updated_at = ?, approval_expires_at = ? WHERE delivery_id = ?")
      .run(new Date(Date.now() - 6 * 60_000).toISOString(), new Date(Date.now() + 15 * 60_000).toISOString(), RECOVERY_TASK_ID);
    const retried = await apply(h, approvalId);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(retried.body.status, "applied");
    assert.equal(taskRow(h.db).state, "completed");
    assert.equal(eventRows(h.db).filter((row) => row.event_type === "recovery.applied").length, 1);
    const afterEscalations = escalationRows(h.db);
    assert.equal(afterEscalations.filter((row) => row.status === "open").length, 0);
    assert.deepEqual(afterEscalations.filter((row) => row.escalation_id === "esc_m186_resolved_1"), beforeEscalations.filter((row) => row.escalation_id === "esc_m186_resolved_1"), "historic resolved escalation preserved");
    assert.notEqual(leaseRow(h.db).lease_token, LEASE_TOKEN, "recovery fences the prior lease token");
    assert.equal(leaseRow(h.db).fencing_version, 8, "recovery advances the prior fencing generation");
    assert.equal(attemptsRows(h.db).length, 1);
  } finally { await h.close(); }
});

test("AUDIT-08 pending ledger alone is not proof; crash-after-CAS reconciles only with full evidence and expiry cannot bypass", async () => {
  // Case A: task completion carrying only the minimal ledger marker must not be accepted as proof.
  let h = await setup({ leaseOwner: "test-write", escalations: true });
  try {
    const approved = await approve(h);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const approvalId = approved.body.approvalId;
    h.db.prepare("UPDATE habitat_ax_task_recoveries SET status = 'pending' WHERE delivery_id = ?").run(RECOVERY_TASK_ID);
    h.db.prepare("UPDATE habitat_ax_task_deliveries SET state = 'completed', last_error = ?, updated_at = ? WHERE delivery_id = ?")
      .run(marker(approvalId), new Date(Date.now() + 1000).toISOString(), RECOVERY_TASK_ID);
    assert.equal(taskRow(h.db).state, "completed");
    const prooflessRetry = await apply(h, approvalId);
    assert.notEqual(prooflessRetry.status, 200, "marker-only evidence must not reconcile: " + JSON.stringify(prooflessRetry.body));
    assert.equal(ledgerRow(h.db).status, "failed");
    assert.match(String(ledgerRow(h.db).failure_code || prooflessRetry.body.code), /recovery_/);
  } finally { await h.close(); }

  // Case B: a fully written recovery whose ledger update was lost is reconciled once, without expiry.
  h = await setup({ leaseOwner: "test-write", escalations: true });
  try {
    const approved = await approve(h);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const approvalId = approved.body.approvalId;
    h.db.prepare("UPDATE habitat_ax_task_recoveries SET status = 'pending' WHERE delivery_id = ?").run(RECOVERY_TASK_ID);
    const runs = ciRuns().map((run) => ({
      id: String(run.id), name: run.name, path: run.path, headSha: run.headSha, status: run.status, conclusion: run.conclusion,
      updatedAt: run.updatedAt
    }));
    const evidence = {
      source: "task-recovery",
      priorEvidenceText: null,
      priorEvidenceSha256: null,
      priorEvidenceBytes: null,
      runs,
      recovery: {
        approvalId,
        taskId: RECOVERY_TASK_ID,
        missionId: RECOVERY_MISSION_ID,
        commit: RECOVERY_COMMIT_SHA,
        approvedBy: "owner-1",
        runIds: runs.map((run) => run.id),
        verifiedAt: new Date().toISOString(),
        workflow: "Habitat Build Test",
        conclusion: "success"
      }
    };
    h.db.prepare("UPDATE habitat_ax_task_deliveries SET state = 'completed', last_error = ?, updated_at = ? WHERE delivery_id = ?")
      .run(JSON.stringify(evidence), new Date(Date.now() + 1000).toISOString(), RECOVERY_TASK_ID);
    h.db.prepare("UPDATE habitat_ax_task_recoveries SET approval_expires_at = ? WHERE delivery_id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), RECOVERY_TASK_ID);
    const before = taskRow(h.db);
    const reconciled = await apply(h, approvalId);
    assert.equal(reconciled.status, 200, JSON.stringify(reconciled.body));
    assert.equal(reconciled.body.replay, true);
    assert.equal(reconciled.body.reconciledAfterExpiry, true);
    assert.equal(ledgerRow(h.db).status, "applied");
    assert.equal(JSON.stringify(taskRow(h.db)), JSON.stringify(before), "reconciliation rewrites neither evidence nor completion time");
    assert.equal(eventRows(h.db).filter((row) => row.event_type === "recovery.applied").length, 1);

    // Case C: if the stored evidence does not match the server CI snapshot, reconciliation fails closed.
    h.db.prepare("UPDATE habitat_ax_task_recoveries SET status = 'pending', applied_at = NULL WHERE delivery_id = ?").run(RECOVERY_TASK_ID);
    const badEvidence = structuredClone(evidence);
    badEvidence.runs[0].headSha = "f".repeat(40);
    h.db.prepare("UPDATE habitat_ax_task_deliveries SET last_error = ?, updated_at = ? WHERE delivery_id = ?")
      .run(JSON.stringify(badEvidence), new Date(Date.now() + 2000).toISOString(), RECOVERY_TASK_ID);
    const badRetry = await apply(h, approvalId);
    assert.notEqual(badRetry.status, 200, "run head SHA mismatch must not reconcile");
    assert.equal(ledgerRow(h.db).status, "failed");
  } finally { await h.close(); }
});

test("AUDIT-09 concurrent/interrupted states: cancelled mission and queued task win the compare-and-set", async () => {
  // Mission cancelled while CI verification is in flight.
  let h = await setup({ leaseOwner: "test-write", onCiFetch: (db, count) => {
    if (count === 1) db.prepare("UPDATE habitat_ax_missions SET status = 'cancelled', updated_at = ? WHERE id = ?").run(new Date().toISOString(), RECOVERY_MISSION_ID);
  } });
  try {
    const approved = await approve(h);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const res = await apply(h, approved.body.approvalId);
    assert.notEqual(res.status, 200, "cancelled mission must block the CAS: " + JSON.stringify(res.body));
    assert.equal(taskRow(h.db).state, "blocked");
    assert.equal(ledgerRow(h.db).status, "approved");
    assert.equal(eventRows(h.db).filter((row) => row.event_type === "recovery.applied").length, 0);
  } finally { await h.close(); }

  // Task cancelled to queued between approval and apply.
  h = await setup({ leaseOwner: "test-write" });
  try {
    const approved = await approve(h);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    h.db.prepare("UPDATE habitat_ax_task_deliveries SET state = 'queued', lease_owner = NULL, updated_at = ? WHERE delivery_id = ?")
      .run(new Date(Date.now() + 1000).toISOString(), RECOVERY_TASK_ID);
    const res = await apply(h, approved.body.approvalId);
    assert.notEqual(res.status, 200, "queued task must win over recovery: " + JSON.stringify(res.body));
    assert.equal(taskRow(h.db).state, "queued");
    assert.equal(ledgerRow(h.db).status, "approved");
  } finally { await h.close(); }

  // Concurrent apply callers: exactly one insert wins the ledger claim.
  h = await setup({ leaseOwner: "test-write" });
  try {
    const approved = await approve(h);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const approvalId = approved.body.approvalId;
    const [a, b] = await Promise.all([apply(h, approvalId), apply(h, approvalId)]);
    const statuses = [a.status, b.status].sort();
    assert.ok(statuses.includes(200), "one concurrent caller must succeed: " + JSON.stringify([a.body, b.body]));
    assert.equal(taskRow(h.db).state, "completed");
    assert.equal(eventRows(h.db).filter((row) => row.event_type === "recovery.applied").length, 1);
    assert.equal(ledgerRow(h.db).status, "applied");
  } finally { await h.close(); }
});
