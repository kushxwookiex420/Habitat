import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createMissionEngine } from "../ax-mission-engine.mjs";
import { createOwnerAttestation } from "../ax-owner-attestation.mjs";
import { approvalSigningFields } from "../ax-mission-policy.mjs";
import { runningControls } from "./helpers/running-controls.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = readdirSync(path.join(ROOT, "migrations")).filter((name) => name.endsWith(".sql")).sort();
const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const AT = new Date(NOW).toISOString();
const SECRET = "m198-fresh-process-owner-secret-0123456789";
const DEVICE = { deviceId: "owner-1", token: "m198-device-token" };
const quiet = { log() {}, warn() {}, error() {} };

function makeFileDb() {
  const dir = mkdtempSync(path.join(tmpdir(), "habitat-m198-process-"));
  const dbPath = path.join(dir, "state.sqlite");
  const db = new DatabaseSync(dbPath);
  for (const name of MIGRATIONS) db.exec(readFileSync(path.join(ROOT, "migrations", name), "utf8"));
  return { dir, dbPath, db };
}

function queryFrom(db) {
  return async (sql, params = []) => {
    const text = String(sql);
    if (/^\s*select/i.test(text) || /\breturning\b/i.test(text)) return db.prepare(text).all(...params);
    const info = db.prepare(text).run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
}

function runChild(fixture, payload) {
  const output = execFileSync(process.execPath, [path.join(ROOT, "tests", "fixtures", fixture), JSON.stringify(payload)], {
    cwd: ROOT, encoding: "utf8"
  });
  return JSON.parse(output);
}

test("M198 fresh process 1: a separate process retries a committed approval with one durable outcome", async () => {
  const { dir, dbPath, db } = makeFileDb();
  try {
    const missionId = "msn_m198_process_approval";
    const approval = {
      id: "apr_m198_process_approval", taskId: "delivery", status: "pending",
      action: "deploy release 9.8.0", target: "production", params: { replicas: 2 },
      expiresAt: new Date(NOW + 10 * 60_000).toISOString()
    };
    const record = {
      id: missionId, project: "habitat", objective: "Mission 198 fresh process approval",
      status: "approval_required", version: 1, createdAt: AT, updatedAt: AT, approvals: [approval],
      acceptanceCriteria: [{ statement: "The invariant holds." }],
      tasks: [{
        id: "delivery", title: approval.action, action: approval.action, target: "production",
        params: approval.params, status: "pending", criteria: [0], dependsOn: [],
        approvalRequired: true, external: false, evidence: [], verificationEvidence: []
      }]
    };
    const query = queryFrom(db);
    const store = createMissionRepository({ query, now: () => AT });
    const ownerVerifier = createOwnerAttestation({ secret: SECRET, now: () => NOW });
    const engine = createMissionEngine({
      controls: runningControls(), store,
      workforce: { assign: async () => ({ ok: false }), agents: () => [], agent: () => null },
      ownerVerifier,
      verifyOwnerDevice: async (deviceId, token) => deviceId === DEVICE.deviceId && token === DEVICE.token,
      ownerDeviceIds: [DEVICE.deviceId], now: () => AT, log: quiet
    });
    const created = await store.create(record);
    assert.equal(created.created, true, JSON.stringify(created));
    const signing = approvalSigningFields({ mission: record, approval, decision: "approve", owner: "owner" });
    const sig = ownerVerifier.sign(signing).attestation;
    const committed = await engine.approve({
      missionId, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "parent commits before fresh process retry"
    });
    assert.equal(committed.ok, true, JSON.stringify(committed));
    db.close();

    const retried = runChild("mission-198-fresh-approval.mjs", {
      dbPath, at: AT, missionId, approvalId: approval.id, attestation: sig,
      secret: SECRET, deviceId: DEVICE.deviceId, deviceToken: DEVICE.token
    });
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.replay, true);
    assert.equal(retried.recovered, true);
    assert.equal(retried.alreadyDecided, true);
    assert.equal(retried.approvalId, approval.id);
    assert.equal(retried.status, "running");

    const verifyDb = new DatabaseSync(dbPath);
    try {
      assert.equal(verifyDb.prepare("SELECT status, version FROM habitat_ax_missions WHERE id = ?").get(missionId).status, "running");
      assert.equal(verifyDb.prepare("SELECT COUNT(*) AS n FROM habitat_ax_mission_events WHERE mission_id = ? AND type = 'mission.approved'").get(missionId).n, 1);
      assert.equal(verifyDb.prepare("SELECT COUNT(*) AS n FROM habitat_ax_mission_transitions WHERE mission_id = ?").get(missionId).n, 1);
      assert.equal(verifyDb.prepare("SELECT status FROM habitat_ax_approval_nonces WHERE mission_id = ?").get(missionId).status, "consumed");
    } finally {
      verifyDb.close();
    }
  } finally {
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M198 fresh process 2: claim survives process restart and replays the exact lane from another process", async () => {
  const { dir, dbPath, db } = makeFileDb();
  try {
    const taskId = "dlv_m198_process_claim";
    db.prepare(
      "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, kind, directive, state, attempts, created_at, updated_at) " +
        "VALUES (?, 'mission198', 'gh_m198_process', 'actor.one', 'bridge.probe', 'process restart claim', 'queued', 0, ?, ?)"
    ).run(taskId, AT, AT);
    db.close();

    const first = runChild("mission-198-fresh-claim.mjs", {
      dbPath, taskId, owner: "worker.process.one", leaseMs: 30_000, now: NOW
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.state, "delivered");
    assert.equal(first.leaseOwner, "worker.process.one");
    assert.ok(first.receipt);
    assert.ok(first.leaseToken);
    assert.equal(typeof first.fencingVersion, "number");

    const second = runChild("mission-198-fresh-claim.mjs", {
      dbPath, taskId, owner: "worker.process.one", leaseMs: 30_000, now: NOW
    });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.replay, true);
    assert.equal(second.reconciled, true);
    assert.equal(second.receipt, first.receipt);
    assert.equal(second.leaseToken, first.leaseToken);
    assert.equal(second.fencingVersion, first.fencingVersion);
    assert.equal(second.leaseExpiresAt, first.leaseExpiresAt);

    const competing = runChild("mission-198-fresh-claim.mjs", {
      dbPath, taskId, owner: "worker.process.two", leaseMs: 30_000, now: NOW
    });
    assert.equal(competing.ok, false, JSON.stringify(competing));
    assert.equal(competing.code, "task_already_delivered");

    const verifyDb = new DatabaseSync(dbPath);
    try {
      assert.equal(verifyDb.prepare("SELECT state, lease_owner, attempts FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(taskId).state, "delivered");
      assert.equal(verifyDb.prepare("SELECT COUNT(*) AS n FROM habitat_ax_task_lifecycle WHERE delivery_id = ?").get(taskId).n, 1);
      assert.equal(verifyDb.prepare("SELECT COUNT(*) AS n FROM habitat_ax_task_lifecycle_events WHERE delivery_id = ? AND event_type = 'state.changed' AND to_state = 'delivered'").get(taskId).n, 1);
      assert.equal(verifyDb.prepare("SELECT COUNT(*) AS n FROM habitat_ax_task_leases WHERE delivery_id = ?").get(taskId).n, 1);
    } finally {
      verifyDb.close();
    }
  } finally {
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});
