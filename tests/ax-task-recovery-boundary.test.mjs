import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import * as productionRecovery from "../ax-task-recovery.mjs";
import {
  approveStatement,
  RECOVERY_COMMIT_SHA, RECOVERY_DIRECTIVE, RECOVERY_MISSION_ID, RECOVERY_TASK_ID
} from "../ax-task-recovery.mjs";
import { createTaskRecoveryService } from "./support/recovery-service.mjs";
import { createD1TaskRecoveryStorage } from "./support/recovery-storage.mjs";

const NOW = Date.parse("2026-12-13T01:00:00Z");
const AT = new Date(NOW).toISOString();
const MIGRATIONS = ["0011_ax_missions.sql", "0012_ax_gateway.sql", "0014_ax_gateway_rate_limits.sql", "0025_ax_task_deliveries.sql", "0036_ax_lease_clock.sql", "0037_ax_ack_reconciliations.sql", "0038_ax_execution_bridge.sql", "0039_ax_execution_bridge_hardening.sql", "0040_ax_execution_bridge_escalation.sql", "0041_ax_task_recoveries.sql"];

function migratedDb() {
  const db = new DatabaseSync(":memory:");
  for (const name of MIGRATIONS) db.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  return db;
}
function queryFor(db) {
  return async (sql, params = []) => db.prepare(String(sql)).all(...params);
}
function seedTask(db) {
  db.prepare(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) " +
    "VALUES (?, 'github', 'gh-108', '1', NULL, 'ci.status', ?, 'blocked', 1, 'gw-108', '2026-12-12T20:17:20.706Z', ?, NULL, ?, ?)"
  ).run(RECOVERY_TASK_ID, RECOVERY_DIRECTIVE, RECOVERY_MISSION_ID, AT, AT);
  db.prepare(
    "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', 'planned', 1, ?, ?, ?)"
  ).run(RECOVERY_MISSION_ID, JSON.stringify({ tasks: [{ id: "delivery", external: true, status: "pending" }], approvals: [] }), AT, AT);
}
function record(overrides = {}) {
  return {
    delivery_id: RECOVERY_TASK_ID,
    approval_id: "rcv_108000000000001",
    mission_id: RECOVERY_MISSION_ID,
    commit_sha: RECOVERY_COMMIT_SHA,
    task_kind: "ci.status",
    directive: RECOVERY_DIRECTIVE,
    status: "approved",
    approval_statement: approveStatement({ taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA }),
    approved_key_id: "owner-1",
    approved_nonce: "n1",
    approved_at: AT,
    approval_expires_at: new Date(NOW + 600_000).toISOString(),
    requested_by_client_id: null,
    created_at: AT,
    updated_at: AT,
    ...overrides
  };
}
function runs() {
  return [
    { id: 501, path: ".github/workflows/ax-pr-checks.yml", name: "AX PR checks", headSha: RECOVERY_COMMIT_SHA, status: "completed", conclusion: "success", updatedAt: "2026-12-13T00:05:00.000Z" },
    { id: 502, path: ".github/workflows/test_runner.yml", name: "Habitat Build", headSha: RECOVERY_COMMIT_SHA, status: "completed", conclusion: "success", updatedAt: "2026-12-13T00:06:00.000Z" }
  ];
}
function ci() {
  return async () => ({ ok: true, evidence: { commitSha: RECOVERY_COMMIT_SHA, verifiedAt: AT, runs: runs() } });
}
function serviceFor(db) {
  const storage = createD1TaskRecoveryStorage({ query: queryFor(db), now: () => NOW });
  return createTaskRecoveryService({ storage, ciVerifier: ci(), now: () => NOW });
}
function ledger(db) {
  return db.prepare("SELECT * FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID) || null;
}

test("M108-BOUNDARY-01 the public service module has no storage factory and the service exposes only operations", () => {
  assert.equal("createD1TaskRecoveryStorage" in productionRecovery, false);
  assert.deepEqual(Object.keys(productionRecovery).filter((key) => /Storage|Repository|storage|repository/.test(key)), []);
  const db = migratedDb();
  seedTask(db);
  const svc = serviceFor(db);
  assert.deepEqual(Object.keys(svc).sort(), ["apply", "approve"]);
  assert.equal(typeof svc.getRecovery, "undefined");
  assert.equal(typeof svc.finalize, "undefined");
  db.close();
});

test("M108-BOUNDARY-02 production gateway cannot import or construct storage directly", () => {
  const gateway = readFileSync(new URL("../ax-gateway.mjs", import.meta.url), "utf8");
  assert.equal(gateway.includes("d1-task-recovery-repository"), false);
  assert.equal(gateway.includes("createD1TaskRecoveryStorage"), false);
  assert.equal(gateway.includes("tests/support/recovery-storage"), false);
  const service = readFileSync(new URL("../ax-task-recovery.mjs", import.meta.url), "utf8");
  assert.equal(service.includes("createD1TaskRecoveryStorage"), true);
  assert.equal(service.includes("export function createD1TaskRecoveryStorage"), false);
  assert.equal(existsSync(new URL("../d1-task-recovery-repository.mjs", import.meta.url)), false, "deleted module must not remain");
});

test("M109-EXPORT-01 no production module exports an equivalent storage factory", () => {
  const root = new URL("../", import.meta.url);
  const files = readdirSync(root).filter((name) => name.endsWith(".mjs"));
  for (const name of files) {
    const source = readFileSync(new URL(name, root), "utf8");
    assert.equal(/export\s+(?:async\s+)?function\s+createD1TaskRecoveryStorage/.test(source), false, name);
    assert.equal(/export\s*\{[^}]*createD1TaskRecoveryStorage/.test(source), false, name);
    assert.equal(source.includes("tests/support/recovery-storage"), false, name);
  }
  const support = readFileSync(new URL("./support/recovery-storage.mjs", import.meta.url), "utf8");
  assert.equal(/export\s+function\s+createD1TaskRecoveryStorage/.test(support), true, "the test fixture is the only exported factory");
  assert.equal("createD1TaskRecoveryStorage" in productionRecovery, false);
});

test("M108-BOUNDARY-03 direct non-canonical approval statements are refused without a row", async () => {
  const db = migratedDb();
  seedTask(db);
  const store = createD1TaskRecoveryStorage({ query: queryFor(db), now: () => NOW });
  const result = await store.insertApproval(record({ approval_statement: "not-the-canonical-statement" }));
  assert.equal(result.ok, false);
  assert.equal(result.code, "recovery_approval_record_invalid");
  assert.equal(ledger(db), null);
  db.close();
});

test("M108-BOUNDARY-04 wrong kind, directive, commit, mission, owner, expiry and orphan rows are refused", async () => {
  const cases = [
    ["task_kind", { task_kind: "deploy" }],
    ["directive", { directive: "/habitat-task deploy " + RECOVERY_COMMIT_SHA }],
    ["commit", { commit_sha: "0".repeat(40) }],
    ["mission", { mission_id: "msn_foreign" }],
    ["owner", { approved_key_id: "" }],
    ["approval id", { approval_id: "" }],
    ["expiry", { approval_expires_at: new Date(NOW - 1).toISOString() }],
    ["malformed expiry", { approval_expires_at: "not-a-date" }],
    ["orphan delivery", { delivery_id: "tsk_foreign" }]
  ];
  for (const [name, overrides] of cases) {
    const db = migratedDb();
    seedTask(db);
    const store = createD1TaskRecoveryStorage({ query: queryFor(db), now: () => NOW });
    const result = await store.insertApproval(record(overrides));
    assert.equal(result.ok, false, name);
    assert.equal(ledger(db), null, name);
    db.close();
  }
});

test("M108-BOUNDARY-05 missing task and missing mission are refused", async () => {
  const db = migratedDb();
  const store = createD1TaskRecoveryStorage({ query: queryFor(db), now: () => NOW });
  const missingTask = await store.insertApproval(record());
  assert.equal(missingTask.ok, false);
  assert.equal(missingTask.code, "recovery_task_missing");
  seedTask(db);
  db.prepare("DELETE FROM habitat_ax_missions WHERE id = ?").run(RECOVERY_MISSION_ID);
  const missingMission = await store.insertApproval(record());
  assert.equal(missingMission.ok, false);
  assert.equal(missingMission.code, "recovery_mission_missing");
  assert.equal(ledger(db), null);
  db.close();
});

test("M108-BOUNDARY-06 an applied row with a changed statement is refused by both readers", async () => {
  const db = migratedDb();
  seedTask(db);
  const svc = serviceFor(db);
  const approved = await svc.approve({ keyId: "owner-1", nonce: "n1" });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  const applied = await svc.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  db.prepare("UPDATE habitat_ax_task_recoveries SET approval_statement = 'bad' WHERE delivery_id = ?").run(RECOVERY_TASK_ID);
  const approveReplay = await svc.approve({ keyId: "owner-1", nonce: "n3" });
  const applyReplay = await svc.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n4" });
  assert.equal(approveReplay.ok, false);
  assert.equal(applyReplay.ok, false);
  assert.equal(approveReplay.code, "recovery_applied_record_invalid");
  assert.equal(applyReplay.code, "recovery_applied_record_invalid");
  assert.equal(ledger(db).status, "applied", "never silently repaired or downgraded");
  db.close();
});

test("M108-BOUNDARY-07 an applied row with invalid evidence is refused by both readers", async () => {
  const db = migratedDb();
  seedTask(db);
  const svc = serviceFor(db);
  const approved = await svc.approve({ keyId: "owner-1", nonce: "n1" });
  const applied = await svc.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  db.prepare("UPDATE habitat_ax_task_recoveries SET ci_evidence_json = '{}' WHERE delivery_id = ?").run(RECOVERY_TASK_ID);
  const approveReplay = await svc.approve({ keyId: "owner-1", nonce: "n3" });
  const applyReplay = await svc.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n4" });
  assert.equal(approveReplay.ok, false);
  assert.equal(applyReplay.ok, false);
  assert.equal(approveReplay.code, applyReplay.code);
  assert.equal(ledger(db).status, "applied");
  db.close();
});

test("M108-BOUNDARY-08 a valid applied row replays identically and is not mutated", async () => {
  const db = migratedDb();
  seedTask(db);
  const svc = serviceFor(db);
  const approved = await svc.approve({ keyId: "owner-1", nonce: "n1" });
  const applied = await svc.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const before = ledger(db);
  const approveReplay = await svc.approve({ keyId: "owner-1", nonce: "n3" });
  const applyReplay = await svc.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n4" });
  assert.equal(approveReplay.ok, true);
  assert.equal(applyReplay.ok, true);
  assert.equal(applyReplay.replay, true);
  assert.deepEqual(ledger(db), before);
  assert.equal(db.prepare("SELECT state, attempts FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID).state, "completed");
  db.close();
});

test("M108-BOUNDARY-09 applied rows with a failure code or missing timestamps are refused", async () => {
  for (const [column, value] of [["failure_code", "recovery_failed"], ["ci_verified_at", null], ["applied_at", null]]) {
    const db = migratedDb();
    seedTask(db);
    const svc = serviceFor(db);
    const approved = await svc.approve({ keyId: "owner-1", nonce: "n1" });
    await svc.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
    db.prepare("UPDATE habitat_ax_task_recoveries SET " + column + " = ? WHERE delivery_id = ?").run(value, RECOVERY_TASK_ID);
    const replay = await svc.approve({ keyId: "owner-1", nonce: "n3" });
    assert.equal(replay.ok, false, column);
    assert.equal(replay.code, "recovery_applied_record_invalid", column);
    db.close();
  }
});

test("M108-BOUNDARY-10 a replacement with a non-canonical statement is refused and keeps the old row", async () => {
  const db = migratedDb();
  seedTask(db);
  const store = createD1TaskRecoveryStorage({ query: queryFor(db), now: () => NOW });
  const first = await store.insertApproval(record());
  assert.equal(first.ok, true, JSON.stringify(first));
  const before = ledger(db);
  db.prepare("UPDATE habitat_ax_task_recoveries SET approval_expires_at = ? WHERE delivery_id = ?").run(new Date(NOW - 1).toISOString(), RECOVERY_TASK_ID);
  const replaced = await store.replaceStale(record({ approval_statement: "bad", approval_expires_at: new Date(NOW + 600_000).toISOString() }));
  assert.equal(replaced.ok, false);
  assert.equal(replaced.code, "recovery_approval_record_invalid");
  assert.equal(ledger(db).approval_id, before.approval_id);
  db.close();
});

test("M108-LIMIT-01 a full canonical direct chain remains possible for trusted code", async () => {
  const db = migratedDb();
  seedTask(db);
  const store = createD1TaskRecoveryStorage({ query: queryFor(db), now: () => NOW });
  const rec = record();
  assert.equal((await store.insertApproval(rec)).ok, true);
  assert.equal((await store.claimExecution({ deliveryId: RECOVERY_TASK_ID, approvalId: rec.approval_id })).ok, true);
  const evidenceJson = JSON.stringify({
    source: "task-recovery",
    priorEvidenceText: null,
    priorEvidenceSha256: null,
    priorEvidenceBytes: null,
    runs: runs(),
    recovery: {
      approvalId: rec.approval_id, taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID,
      commit: RECOVERY_COMMIT_SHA, approvedBy: "owner-1", runIds: ["501", "502"], verifiedAt: AT
    }
  });
  assert.equal((await store.completeTask({ deliveryId: RECOVERY_TASK_ID, approvalId: rec.approval_id, evidenceJson })).ok, true);
  assert.equal((await store.finalize({ deliveryId: RECOVERY_TASK_ID, approvalId: rec.approval_id, evidenceJson })).ok, true);
  assert.equal(ledger(db).status, "applied");
  db.close();
});

test("M108-BOUNDARY-11 a canonical direct row cannot bypass task eligibility", async () => {
  const db = migratedDb();
  seedTask(db);
  // Move the task out of blocked through the allowed owner-requeue shape instead of the direct
  // blocked -> completed write that the 0041 guard now refuses.
  db.prepare("UPDATE habitat_ax_task_deliveries SET state = 'queued', lease_owner = NULL WHERE delivery_id = ?").run(RECOVERY_TASK_ID);
  const store = createD1TaskRecoveryStorage({ query: queryFor(db), now: () => NOW });
  const result = await store.insertApproval(record());
  assert.equal(result.ok, false);
  assert.equal(result.code, "recovery_task_not_blocked");
  assert.equal(ledger(db), null);
  db.close();
});
