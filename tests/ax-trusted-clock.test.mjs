import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import * as production from "../ax-task-recovery.mjs";
import * as adapter from "./support/recovery-service.mjs";
import {
  applyStatement, approveStatement, attestationFields, createTaskRecoveryService,
  RECOVERY_COMMIT_SHA, RECOVERY_DIRECTIVE, RECOVERY_MISSION_ID, RECOVERY_TASK_ID
} from "../ax-task-recovery.mjs";
import { createOwnerAttestation } from "../ax-owner-attestation.mjs";

const SECRET = "z".repeat(48);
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
  const at = new Date().toISOString();
  value.prepare(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) " +
    "VALUES (?, 'github', 'gh-113', '1', NULL, 'ci.status', ?, 'blocked', 1, 'gw-113', '2026-12-12T20:17:20.706Z', ?, NULL, ?, ?)"
  ).run(RECOVERY_TASK_ID, RECOVERY_DIRECTIVE, RECOVERY_MISSION_ID, at, at);
  value.prepare(
    "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', 'planned', 1, ?, ?, ?)"
  ).run(RECOVERY_MISSION_ID, JSON.stringify({ tasks: [{ id: "delivery", external: true, status: "pending" }], approvals: [] }), at, at);
}
function runs() {
  return [
    { id: 701, path: ".github/workflows/ax-pr-checks.yml", name: "AX PR checks", head_sha: RECOVERY_COMMIT_SHA, status: "completed", conclusion: "success", updated_at: "2026-12-13T00:05:00.000Z" },
    { id: 702, path: ".github/workflows/test_runner.yml", name: "Habitat Build", head_sha: RECOVERY_COMMIT_SHA, status: "completed", conclusion: "success", updated_at: "2026-12-13T00:06:00.000Z" }
  ];
}
function installFetch() {
  const previous = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ total_count: 2, workflow_runs: runs() }) });
  return () => { globalThis.fetch = previous; };
}
function signer({ now = () => Date.now() } = {}) {
  return createOwnerAttestation({ secret: SECRET, keyId: "owner-1", now });
}
function signed(signerValue, { operation, taskId = RECOVERY_TASK_ID, missionId = RECOVERY_MISSION_ID, commit = RECOVERY_COMMIT_SHA, approvalId = null }) {
  const statement = operation === "approve"
    ? approveStatement({ taskId, missionId, commit })
    : applyStatement({ taskId, missionId, commit, approvalId });
  return signerValue.sign(attestationFields({ operation, taskId, missionId, commit, statement })).attestation;
}
function ledger(value) {
  return value.prepare("SELECT * FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID) || null;
}
function task(value) {
  return { ...value.prepare("SELECT state, attempts FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID) };
}
function nonceCount(value) {
  return value.prepare("SELECT COUNT(*) AS n FROM habitat_ax_gateway_nonces").get().n;
}
const tenMinutesAgo = () => Date.now() - 10 * 60 * 1000;

test("M113-01 the production constructor rejects every caller-supplied time input", () => {
  const value = db();
  seed(value);
  const query = queryFor(value);
  const attempts = [
    { now: () => Date.now() },
    { now: undefined },
    { approvalTtlMs: 24 * 60 * 60 * 1000 },
    { now: tenMinutesAgo, approvalTtlMs: 1 }
  ];
  for (const extra of attempts) {
    assert.throws(() => createTaskRecoveryService({ query, ...extra }), /does not accept caller-provided time/);
  }
  // The other dependency injections stay rejected, and no rejected construction writes a row.
  assert.throws(() => createTaskRecoveryService({ query, storage: {} }), /caller-provided storage/);
  assert.throws(() => createTaskRecoveryService({ query, ciVerifier: async () => ({ ok: true }) }), /caller-provided CI verifier/);
  assert.throws(() => createTaskRecoveryService({ query, ownerVerifier: {} }), /caller-provided authorization/);
  assert.throws(() => createTaskRecoveryService({ query, nonceStore: {} }), /caller-provided authorization/);
  assert.equal(ledger(value), null);
  assert.deepEqual(task(value), { state: "blocked", attempts: 1 });
  assert.equal(nonceCount(value), 0);
  value.close();
});

test("M113-02 an expired approval attestation is refused on the trusted clock", async () => {
  const value = db();
  seed(value);
  const service = createTaskRecoveryService({ query: queryFor(value) });
  const old = signed(signer({ now: tenMinutesAgo }), { operation: "approve" });
  const result = await service.approve({ attestation: old });
  assert.equal(result.ok, false);
  assert.equal(result.code, "owner_attestation_expired");
  assert.equal(ledger(value), null);
  assert.deepEqual(task(value), { state: "blocked", attempts: 1 });
  assert.equal(nonceCount(value), 0);
  value.close();
});

test("M113-03 an expired applied attestation is refused after a valid approval", async () => {
  const value = db();
  seed(value);
  const restore = installFetch();
  try {
    const service = createTaskRecoveryService({ query: queryFor(value) });
    const approved = await service.approve({ attestation: signed(signer(), { operation: "approve" }) });
    assert.equal(approved.ok, true);
    const oldApply = signed(signer({ now: tenMinutesAgo }), { operation: "apply", approvalId: approved.approvalId });
    const applied = await service.apply({ approvalId: approved.approvalId, attestation: oldApply });
    assert.equal(applied.ok, false);
    assert.equal(applied.code, "owner_attestation_expired");
    assert.equal(ledger(value).status, "approved");
    assert.deepEqual(task(value), { state: "blocked", attempts: 1 });
    assert.equal(nonceCount(value), 1);
  } finally {
    restore();
    value.close();
  }
});

test("M113-04 approval and apply attestations are verified independently", async () => {
  const value = db();
  seed(value);
  const service = createTaskRecoveryService({ query: queryFor(value) });
  const approvalAttestation = signed(signer(), { operation: "approve" });
  const approved = await service.approve({ attestation: approvalAttestation });
  assert.equal(approved.ok, true);
  // The approval attestation names the approve statement. It is not an apply attestation.
  const reused = await service.apply({ approvalId: approved.approvalId, attestation: approvalAttestation });
  assert.equal(reused.ok, false);
  assert.equal(reused.code, "owner_attestation_invalid");
  assert.equal(ledger(value).status, "approved");
  assert.deepEqual(task(value), { state: "blocked", attempts: 1 });
  value.close();
});

test("M113-05 a valid unexpired attestation still applies once, and replay is idempotent", async () => {
  const value = db();
  seed(value);
  const restore = installFetch();
  try {
    const service = createTaskRecoveryService({ query: queryFor(value) });
    const approved = await service.approve({ attestation: signed(signer(), { operation: "approve" }) });
    assert.equal(approved.ok, true);
    const applied = await service.apply({
      approvalId: approved.approvalId,
      attestation: signed(signer(), { operation: "apply", approvalId: approved.approvalId })
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.status, "applied");
    assert.deepEqual(task(value), { state: "completed", attempts: 1 });
    assert.equal(ledger(value).status, "applied");
    const replay = await service.apply({
      approvalId: approved.approvalId,
      attestation: signed(signer(), { operation: "apply", approvalId: approved.approvalId })
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.replay, true);
    assert.deepEqual(task(value), { state: "completed", attempts: 1 });
    assert.equal(value.prepare("SELECT COUNT(*) AS n FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID).n, 1);
  } finally {
    restore();
    value.close();
  }
});

test("M113-06 the original Mission 112 exploit is not reachable through production", async () => {
  const value = db();
  seed(value);
  const query = queryFor(value);
  const old = signed(signer({ now: tenMinutesAgo }), { operation: "approve" });
  // The exact Mission 112 attack: move the constructor clock back ten minutes.
  assert.throws(() => createTaskRecoveryService({ query, now: tenMinutesAgo }), /does not accept caller-provided time/);
  // No service can be built with the moved clock, so the old attestation has no route to approval.
  assert.equal(ledger(value), null);
  assert.deepEqual(task(value), { state: "blocked", attempts: 1 });
  assert.equal(nonceCount(value), 0);

  const source = readFileSync(new URL("../ax-task-recovery.mjs", import.meta.url), "utf8");
  assert.match(source, /const systemDateNow = Date\.now;/);
  assert.match(source, /const systemDateParse = Date\.parse;/);
  assert.match(source, /const trustedNow = \(\) => systemDateNow\(\);/);
  const start = source.indexOf("export function createTaskRecoveryService(");
  assert.notEqual(start, -1);
  const open = source.indexOf(") {", start) + 2;
  let depth = 0;
  let end = open;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) { end = index + 1; break; }
    }
  }
  const body = source.slice(start, end);
  assert.doesNotMatch(body, /options\s*\.\s*(?:now|approvalTtlMs)/);
  assert.doesNotMatch(body, /const\s*\{[^}]*\bnow\b[^}]*\}\s*=\s*options/);
  assert.match(body, /caller-provided time/);
  value.close();
});

test("M113-09 replacing Date.now after import cannot revive an expired attestation", async () => {
  const value = db();
  seed(value);
  const original = Date.now;
  const old = signed(signer({ now: tenMinutesAgo }), { operation: "approve" });
  // Patch the mutable global property after the production module was imported. Its captured clock
  // must keep reading the real system time.
  Date.now = () => NOW - 10 * 60 * 1000;
  try {
    const service = createTaskRecoveryService({ query: queryFor(value) });
    const result = await service.approve({ attestation: old });
    assert.equal(result.ok, false);
    assert.equal(result.code, "owner_attestation_expired");
    assert.equal(ledger(value), null);
    assert.deepEqual(task(value), { state: "blocked", attempts: 1 });
    assert.equal(nonceCount(value), 0);
  } finally {
    Date.now = original;
    value.close();
  }
});

test("M113-10 replacing Date.parse after import cannot revive an expired attestation", async () => {
  const value = db();
  seed(value);
  const original = Date.parse;
  const old = signed(signer({ now: tenMinutesAgo }), { operation: "approve" });
  // Patch the mutable global parser after the production and verifier modules were imported. The
  // captured parse must still read the signed instant as ten minutes old.
  Date.parse = () => NOW;
  try {
    const service = createTaskRecoveryService({ query: queryFor(value) });
    const result = await service.approve({ attestation: old });
    assert.equal(result.ok, false);
    assert.equal(result.code, "owner_attestation_expired");
    assert.equal(ledger(value), null);
    assert.deepEqual(task(value), { state: "blocked", attempts: 1 });
    assert.equal(nonceCount(value), 0);
  } finally {
    Date.parse = original;
    value.close();
  }
});

test("M113-11 patching Math.abs after import cannot revive an expired attestation", async () => {
  const value = db();
  seed(value);
  const original = Math.abs;
  const old = signed(signer({ now: tenMinutesAgo }), { operation: "approve" });
  Math.abs = () => 0;
  try {
    const service = createTaskRecoveryService({ query: queryFor(value) });
    const result = await service.approve({ attestation: old });
    assert.equal(result.ok, false);
    assert.equal(result.code, "owner_attestation_expired");
    assert.equal(ledger(value), null);
    assert.deepEqual(task(value), { state: "blocked", attempts: 1 });
  } finally {
    Math.abs = original;
    value.close();
  }
});

test("M113-07 database failures and state changes fail closed", async () => {
  const value = db();
  seed(value);
  const base = queryFor(value);
  const failingNonce = async (sql, params = []) => {
    if (/INSERT INTO habitat_ax_gateway_nonces/.test(String(sql))) throw new Error("nonce store unavailable");
    return base(sql, params);
  };
  const nonceService = createTaskRecoveryService({ query: failingNonce });
  const nonceFailure = await nonceService.approve({ attestation: signed(signer(), { operation: "approve" }) });
  assert.equal(nonceFailure.ok, false);
  assert.equal(nonceFailure.code, "owner_attestation_replay_unavailable");
  assert.equal(ledger(value), null);
  assert.deepEqual(task(value), { state: "blocked", attempts: 1 });

  const failingInsert = async (sql, params = []) => {
    if (/INSERT INTO habitat_ax_task_recoveries/.test(String(sql))) throw new Error("ledger unavailable");
    return base(sql, params);
  };
  const insertService = createTaskRecoveryService({ query: failingInsert });
  const insertFailure = await insertService.approve({ attestation: signed(signer(), { operation: "approve" }) });
  assert.equal(insertFailure.ok, false);
  assert.equal(insertFailure.code, "recovery_approval_not_recorded");
  assert.equal(ledger(value), null);
  assert.deepEqual(task(value), { state: "blocked", attempts: 1 });

  const restore = installFetch();
  try {
    const completing = createTaskRecoveryService({ query: base });
    const approved = await completing.approve({ attestation: signed(signer(), { operation: "approve" }) });
    assert.equal(approved.ok, true);
    // A write failure at task completion must not complete the task or finalize the ledger.
    const failingComplete = async (sql, params = []) => {
      if (/UPDATE habitat_ax_task_deliveries SET state = 'completed'/.test(String(sql))) throw new Error("task write unavailable");
      return base(sql, params);
    };
    const broken = createTaskRecoveryService({ query: failingComplete });
    await assert.rejects(
      broken.apply({ approvalId: approved.approvalId, attestation: signed(signer(), { operation: "apply", approvalId: approved.approvalId }) }),
      /task write unavailable/
    );
    assert.deepEqual(task(value), { state: "blocked", attempts: 1 });
    assert.equal(ledger(value).status, "pending");
  } finally {
    restore();
    value.close();
  }
});

test("M113-08 the test adapter cannot construct production composition", () => {
  assert.equal(typeof production.createTaskRecoveryService, "function");
  assert.equal(typeof production.createD1TaskRecoveryStorage, "undefined");
  assert.deepEqual(Object.keys(production).filter((key) => /storage|adapter/i.test(key)), []);
  assert.equal(typeof adapter.createTaskRecoveryService, "function");
  assert.throws(() => adapter.createTaskRecoveryService({ query: async () => [] }), /requires storage/);
  assert.throws(() => adapter.createTaskRecoveryService({}), /requires storage/);
});
