import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  applyStatement, approveStatement, attestationFields, createTaskRecoveryService,
  RECOVERY_COMMIT_SHA, RECOVERY_DIRECTIVE, RECOVERY_MISSION_ID, RECOVERY_TASK_ID
} from "../ax-task-recovery.mjs";
import { createOwnerAttestation } from "../ax-owner-attestation.mjs";

const SECRET = "z".repeat(48);
// Production now has one trusted system clock. Tests read the same clock; they never move it.
const NOW = Date.now();
const AT = new Date(NOW).toISOString();
const MIGRATIONS = ["0011_ax_missions.sql", "0012_ax_gateway.sql", "0014_ax_gateway_rate_limits.sql", "0025_ax_task_deliveries.sql", "0036_ax_lease_clock.sql", "0037_ax_ack_reconciliations.sql", "0038_ax_execution_bridge.sql", "0039_ax_execution_bridge_hardening.sql", "0040_ax_execution_bridge_escalation.sql", "0041_ax_task_recoveries.sql"];
process.env.HABITAT_OWNER_ATTESTATION_KEY = SECRET;
delete process.env.HABITAT_OWNER_ATTESTATION_KEYS;
delete process.env.HABITAT_OWNER_ATTESTATION_REVOKED_KEYS;

function db() {
  const value = new DatabaseSync(":memory:");
  for (const name of MIGRATIONS) value.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  return value;
}
function queryFor(value) {
  return async (sql, params = []) => value.prepare(String(sql)).all(...params);
}
function seed(value) {
  value.prepare(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) " +
    "VALUES (?, 'github', 'gh-111', '1', NULL, 'ci.status', ?, 'blocked', 1, 'gw-111', '2026-12-12T20:17:20.706Z', ?, NULL, ?, ?)"
  ).run(RECOVERY_TASK_ID, RECOVERY_DIRECTIVE, RECOVERY_MISSION_ID, AT, AT);
  value.prepare(
    "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', 'planned', 1, ?, ?, ?)"
  ).run(RECOVERY_MISSION_ID, JSON.stringify({ tasks: [{ id: "delivery", external: true, status: "pending" }], approvals: [] }), AT, AT);
}
function runs() {
  return [
    { id: 701, path: ".github/workflows/ax-pr-checks.yml", name: "AX PR checks", head_sha: RECOVERY_COMMIT_SHA, status: "completed", conclusion: "success", updated_at: "2026-12-13T00:05:00.000Z" },
    { id: 702, path: ".github/workflows/test_runner.yml", name: "Habitat Build", head_sha: RECOVERY_COMMIT_SHA, status: "completed", conclusion: "success", updated_at: "2026-12-13T00:06:00.000Z" }
  ];
}
function installFetch({ ok = true, workflowRuns = runs(), total = workflowRuns.length } = {}) {
  const previous = globalThis.fetch;
  globalThis.fetch = async () => ({ ok, status: 200, json: async () => ({ total_count: total, workflow_runs: workflowRuns }) });
  return () => { globalThis.fetch = previous; };
}
function installBrokenFetch() {
  const previous = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("network down"); };
  return () => { globalThis.fetch = previous; };
}
function signer({ secret = SECRET, now = () => NOW } = {}) {
  return createOwnerAttestation({ secret, keyId: "owner-1", now });
}
function signed(signerValue, { operation, taskId = RECOVERY_TASK_ID, missionId = RECOVERY_MISSION_ID, commit = RECOVERY_COMMIT_SHA, approvalId = null }) {
  const statement = operation === "approve"
    ? approveStatement({ taskId, missionId, commit })
    : applyStatement({ taskId, missionId, commit, approvalId });
  return signerValue.sign(attestationFields({ operation, taskId, missionId, commit, statement }));
}
function ledger(value) {
  return value.prepare("SELECT * FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID) || null;
}
function task(value) {
  return value.prepare("SELECT state, attempts FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
}

test("M111-01 direct service call with a fabricated owner id is refused before mutation", async () => {
  const value = db();
  seed(value);
  const service = createTaskRecoveryService({ query: queryFor(value) });
  const result = await service.approve({ keyId: "attacker", nonce: "fixed-nonce" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "owner_attestation_required");
  assert.equal(ledger(value), null);
  assert.deepEqual({ ...task(value) }, { state: "blocked", attempts: 1 });
  assert.equal(value.prepare("SELECT COUNT(*) AS n FROM habitat_ax_gateway_nonces").get().n, 0);
  value.close();
});

test("M111-01b a fabricated approval id cannot apply without owner authorization", async () => {
  const value = db();
  seed(value);
  const service = createTaskRecoveryService({ query: queryFor(value) });
  const result = await service.apply({ approvalId: "rcv_fabricated", keyId: "attacker", nonce: "fixed-nonce" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "owner_attestation_required");
  assert.equal(ledger(value), null);
  assert.deepEqual({ ...task(value) }, { state: "blocked", attempts: 1 });
  value.close();
});

test("M111-02 missing, malformed and unregistered owner attestations are refused without mutation", async () => {
  const value = db();
  seed(value);
  const service = createTaskRecoveryService({ query: queryFor(value) });
  const missing = await service.approve({});
  assert.equal(missing.code, "owner_attestation_required");
  const malformed = await service.approve({ attestation: { v: 1, keyId: "owner-1", issuedAt: AT, nonce: "a".repeat(24), mac: "bad" } });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.code, "owner_attestation_invalid");
  const unknown = signer({ secret: "y".repeat(48) }).sign(attestationFields({
    operation: "approve", taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA,
    statement: approveStatement({ taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA })
  }));
  const foreign = await service.approve({ attestation: unknown.attestation });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.code, "owner_attestation_invalid");
  assert.equal(ledger(value), null);
  value.close();
});

test("M111-03 expired and wrongly bound attestations are refused before mutation", async () => {
  const value = db();
  seed(value);
  const service = createTaskRecoveryService({ query: queryFor(value) });
  const old = signer({ now: () => NOW - 10 * 60 * 1000 }).sign(attestationFields({
    operation: "approve", taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA,
    statement: approveStatement({ taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA })
  }));
  const expired = await service.approve({ attestation: old.attestation });
  assert.equal(expired.code, "owner_attestation_expired");
  const wrongTask = signed(signer(), { operation: "approve", taskId: "tsk_wrong" });
  const taskResult = await service.approve({ attestation: wrongTask.attestation });
  assert.equal(taskResult.code, "owner_attestation_invalid");
  const wrongCommit = signed(signer(), { operation: "approve", commit: "f".repeat(40) });
  const commitResult = await service.approve({ attestation: wrongCommit.attestation });
  assert.equal(commitResult.code, "owner_attestation_invalid");
  const wrongMission = signed(signer(), { operation: "approve", missionId: "msn_wrong" });
  const missionResult = await service.approve({ attestation: wrongMission.attestation });
  assert.equal(missionResult.code, "owner_attestation_invalid");
  assert.equal(ledger(value), null);
  value.close();
});

test("M111-03b a valid owner attestation cannot turn forged CI evidence into an application", async () => {
  const value = db();
  seed(value);
  const failedRuns = runs().map((run) => ({ ...run, conclusion: "failure" }));
  const restore = installFetch({ workflowRuns: failedRuns });
  const service = createTaskRecoveryService({ query: queryFor(value) });
  const approved = await service.approve({ attestation: signed(signer(), { operation: "approve" }).attestation });
  assert.equal(approved.ok, true);
  const applied = await service.apply({
    approvalId: approved.approvalId,
    attestation: signed(signer(), { operation: "apply", approvalId: approved.approvalId }).attestation
  });
  assert.equal(applied.ok, false);
  assert.equal(applied.code, "ci_run_not_successful");
  assert.equal(ledger(value).status, "approved");
  assert.deepEqual({ ...task(value) }, { state: "blocked", attempts: 1 });
  restore();
  value.close();
});

test("M111-03c a CI verifier exception is fail-closed", async () => {
  const value = db();
  seed(value);
  const restore = installBrokenFetch();
  const service = createTaskRecoveryService({ query: queryFor(value) });
  const approved = await service.approve({ attestation: signed(signer(), { operation: "approve" }).attestation });
  assert.equal(approved.ok, true);
  const applied = await service.apply({
    approvalId: approved.approvalId,
    attestation: signed(signer(), { operation: "apply", approvalId: approved.approvalId }).attestation
  });
  assert.equal(applied.ok, false);
  assert.equal(applied.code, "ci_verifier_unavailable");
  assert.equal(ledger(value).status, "approved");
  assert.deepEqual({ ...task(value) }, { state: "blocked", attempts: 1 });
  restore();
  value.close();
});

test("M111-04 a replayed owner nonce is refused across requests", async () => {
  const value = db();
  seed(value);
  const restore = installFetch();
  const service = createTaskRecoveryService({ query: queryFor(value) });
  const attestation = signed(signer(), { operation: "approve" }).attestation;
  const first = await service.approve({ attestation });
  assert.equal(first.ok, true);
  const duplicate = await service.approve({ attestation: signed(signer(), { operation: "approve" }).attestation });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, "recovery_already_approved");
  const second = await service.approve({ attestation });
  assert.equal(second.ok, false);
  assert.equal(second.code, "owner_attestation_replayed");
  assert.equal(ledger(value).status, "approved");
  restore();
  value.close();
});

test("M111-04b a nonce remains consumed after the service restarts", async () => {
  const value = db();
  seed(value);
  const restore = installFetch();
  const attestation = signed(signer(), { operation: "approve" }).attestation;
  const first = createTaskRecoveryService({ query: queryFor(value) });
  assert.equal((await first.approve({ attestation })).ok, true);
  const restarted = createTaskRecoveryService({ query: queryFor(value) });
  const replay = await restarted.approve({ attestation });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, "owner_attestation_replayed");
  restore();
  value.close();
});

test("M111-04c a nonce persistence failure prevents approval", async () => {
  const value = db();
  seed(value);
  const base = queryFor(value);
  const failing = async (sql, params = []) => {
    if (/INSERT INTO habitat_ax_gateway_nonces/.test(String(sql))) throw new Error("nonce store unavailable");
    return base(sql, params);
  };
  const service = createTaskRecoveryService({ query: failing });
  const result = await service.approve({ attestation: signed(signer(), { operation: "approve" }).attestation });
  assert.equal(result.ok, false);
  assert.equal(result.code, "owner_attestation_replay_unavailable");
  assert.equal(ledger(value), null);
  assert.deepEqual({ ...task(value) }, { state: "blocked", attempts: 1 });
  value.close();
});

test("M111-05 concurrent use of one nonce allows exactly one approval", async () => {
  const value = db();
  seed(value);
  const restore = installFetch();
  const service = createTaskRecoveryService({ query: queryFor(value) });
  const attestation = signed(signer(), { operation: "approve" }).attestation;
  const results = await Promise.all([service.approve({ attestation }), service.approve({ attestation })]);
  assert.equal(results.filter((item) => item.ok).length, 1);
  assert.equal(results.filter((item) => item.code === "owner_attestation_replayed").length, 1);
  assert.equal(ledger(value).status, "approved");
  restore();
  value.close();
});

test("M111-06 a caller-supplied CI verifier is rejected by the production constructor", async () => {
  const value = db();
  seed(value);
  let forgedCalls = 0;
  assert.throws(
    () => createTaskRecoveryService({
      query: queryFor(value),
      ciVerifier: async () => { forgedCalls += 1; return { ok: true, evidence: {} }; }
    }),
    /does not accept a caller-provided CI verifier/
  );
  assert.equal(forgedCalls, 0);
  assert.equal(ledger(value), null);
  value.close();
});

test("M112-01 caller storage, owner verifier and nonce store are rejected by the production constructor", () => {
  const value = db();
  assert.throws(() => createTaskRecoveryService({ query: queryFor(value), storage: {} }), /does not accept caller-provided storage/);
  assert.throws(() => createTaskRecoveryService({ query: queryFor(value), ownerVerifier: {} }), /does not accept caller-provided authorization/);
  assert.throws(() => createTaskRecoveryService({ query: queryFor(value), nonceStore: {} }), /does not accept caller-provided authorization/);
  value.close();
});

test("M111-07 the valid owner-authorized recovery applies and a fresh approval replays", async () => {
  const value = db();
  seed(value);
  const restore = installFetch();
  const service = createTaskRecoveryService({ query: queryFor(value) });
  const approved = await service.approve({ attestation: signed(signer(), { operation: "approve" }).attestation });
  assert.equal(approved.ok, true);
  const applied = await service.apply({
    approvalId: approved.approvalId,
    attestation: signed(signer(), { operation: "apply", approvalId: approved.approvalId }).attestation
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.status, "applied");
  assert.equal(applied.evidence.runs.length, 2);
  const replay = await service.apply({
    approvalId: approved.approvalId,
    attestation: signed(signer(), { operation: "apply", approvalId: approved.approvalId }).attestation
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.replay, true);
  assert.equal(task(value).state, "completed");
  restore();
  value.close();
});

test("M111-08 missing trusted owner configuration is fail-closed", async () => {
  const value = db();
  seed(value);
  const prior = process.env.HABITAT_OWNER_ATTESTATION_KEY;
  delete process.env.HABITAT_OWNER_ATTESTATION_KEY;
  const service = createTaskRecoveryService({ query: queryFor(value) });
  const result = await service.approve({ attestation: signed(signer(), { operation: "approve" }).attestation });
  assert.equal(result.ok, false);
  assert.equal(result.code, "owner_attestation_unavailable");
  assert.equal(ledger(value), null);
  process.env.HABITAT_OWNER_ATTESTATION_KEY = prior;
  value.close();
});
