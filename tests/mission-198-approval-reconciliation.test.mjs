import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import express from "express";
import { registerAxGateway } from "../ax-gateway.mjs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createMissionEngine } from "../ax-mission-engine.mjs";
import { createOwnerAttestation } from "../ax-owner-attestation.mjs";
import { approvalSigningFields } from "../ax-mission-policy.mjs";
import { runningControls } from "./helpers/running-controls.mjs";
import {
  createMission179Stack,
  request
} from "./helpers/mission-181-stack.mjs";
import {
  restoreMissionTransitionGuards
} from "./helpers/mission-transition-fixture.mjs";

// Mission 198 approval reconciliation coverage against the real migration chain, repository,
// engine, owner attestation verifier, and gateway/policy runtime. Every fault is injected at the
// SQL query boundary; no repository method or trigger is replaced with a mock.
const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const AT = new Date(NOW).toISOString();
const quiet = { log() {}, warn() {}, error() {} };
const OWNER_SECRET = "m198-approval-owner-secret-0123456789";
const OWNER_DEVICE = { deviceId: "owner-1", token: "m198-owner-device-token" };
const ALL_MIGRATIONS = readdirSync(new URL("../migrations/", import.meta.url))
  .filter((name) => name.endsWith(".sql")).sort();

function execQuery(db, sql, params = []) {
  const statement = db.prepare(String(sql));
  const text = String(sql).trim().toUpperCase();
  if (text.startsWith("SELECT") || text.includes("RETURNING")) return statement.all(...params);
  statement.run(...params);
  return [];
}

function makeDb() {
  const db = new DatabaseSync(":memory:");
  for (const name of ALL_MIGRATIONS) {
    db.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  }
  return db;
}

function approvalTask(id = "delivery", action = "deploy release 9.8.0") {
  return {
    id, title: action, action, target: "production", params: { region: "iad", replicas: 2 },
    status: "pending", criteria: [0], dependsOn: [], approvalRequired: true, external: false,
    evidence: [], verificationEvidence: []
  };
}

function approvalRecord(id = "apr_m198", taskId = "delivery") {
  return {
    id, taskId, status: "pending", action: "deploy release 9.8.0", target: "production",
    params: { region: "iad", replicas: 2 }, expiresAt: new Date(NOW + 10 * 60_000).toISOString()
  };
}

function missionRecord(id, status = "approval_required", approval = approvalRecord("apr_" + id)) {
  return {
    id, project: "habitat", objective: "Mission 198 approval reconciliation", status, version: 1,
    createdAt: AT, updatedAt: AT, approvals: [approval],
    acceptanceCriteria: [{ statement: "The invariant holds." }],
    tasks: [approvalTask()]
  };
}

function snapshot(db, id) {
  const row = db.prepare("SELECT status, version, record_json FROM habitat_ax_missions WHERE id = ?").get(id) || null;
  return {
    row,
    events: db.prepare("SELECT type, payload_json FROM habitat_ax_mission_events WHERE mission_id = ? ORDER BY seq").all(id)
      .map((event) => ({ type: event.type, payload: JSON.parse(event.payload_json) })),
    ledger: db.prepare("SELECT transition_id, transition_type, expected_version, consumed_at, consumed_version FROM habitat_ax_mission_transitions WHERE mission_id = ? ORDER BY expected_version").all(id),
    nonces: db.prepare("SELECT nonce, approval_id, status, decision FROM habitat_ax_approval_nonces WHERE mission_id = ? ORDER BY nonce").all(id)
  };
}

function setupEngine(db, {
  query = null, nowIso = () => AT, verifierNow = () => NOW
} = {}) {
  const q = query || (async (sql, params = []) => execQuery(db, sql, params));
  const store = createMissionRepository({ query: q, now: nowIso });
  const ownerVerifier = createOwnerAttestation({ secret: OWNER_SECRET, now: verifierNow });
  const workforce = { assign: async () => ({ ok: false }), agents: () => [], agent: () => null };
  const engine = createMissionEngine({
    controls: runningControls(), store, workforce, ownerVerifier,
    verifyOwnerDevice: async (deviceId, token) => deviceId === OWNER_DEVICE.deviceId && token === OWNER_DEVICE.token,
    ownerDeviceIds: [OWNER_DEVICE.deviceId], now: nowIso, log: quiet
  });
  return { query: q, store, engine, ownerVerifier };
}

function sign(ownerVerifier, mission, approval, decision = "approve") {
  return ownerVerifier.sign(approvalSigningFields({ mission, approval, decision, owner: "owner" })).attestation;
}

async function createWithApproval(store, id) {
  const approval = approvalRecord("apr_" + id);
  const record = missionRecord(id, "approval_required", approval);
  const created = await store.create(record);
  assert.equal(created.created, true, JSON.stringify(created));
  return { record, approval };
}

function commitThenReadbackLostQuery(db, { decisionStatus = "running" } = {}) {
  let armed = true;
  const query = async (sql, params = []) => {
    const text = String(sql);
    if (armed && /^\s*UPDATE\s+habitat_ax_missions/i.test(text)) {
      execQuery(db, sql, params);
      throw new Error("m198_commit_then_transport_lost_" + decisionStatus);
    }
    if (armed && /^\s*SELECT\s+seq,\s*type,\s*payload_json\s+FROM\s+habitat_ax_mission_events/i.test(text)) {
      throw new Error("m198_readback_unavailable");
    }
    return execQuery(db, sql, params);
  };
  return { query, disarm() { armed = false; } };
}

// ---------------------------------------------------------------------------------------------
// Scenario 1/2/4: committed approval retry after uncertain same-process response.
// ---------------------------------------------------------------------------------------------
test("M198 approval 1: same-process and fresh-process retries return the committed outcome without duplicate side effects", async () => {
  const db = makeDb();
  try {
    const fault = commitThenReadbackLostQuery(db);
    const { store, engine, ownerVerifier } = setupEngine(db, { query: fault.query });
    const { record, approval } = await createWithApproval(store, "msn_m198_approval_committed");
    const sig = sign(ownerVerifier, record, approval, "approve");

    const first = await engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "commit then lost response"
    });
    assert.equal(first.ok, false, JSON.stringify(first));
    assert.equal(first.code, "approval_outcome_uncertain");
    assert.equal(first.uncertain, true);
    assert.equal(first.retryable, true);
    assert.ok(first.operationId);

    const committed = snapshot(db, record.id);
    assert.equal(committed.row.status, "running");
    assert.equal(committed.row.version, 2);
    assert.equal(committed.events.filter((event) => event.type === "mission.approved").length, 1);
    assert.equal(committed.ledger.length, 1);
    assert.notEqual(committed.ledger[0].consumed_at, null);
    assert.equal(committed.nonces.length, 1);
    assert.equal(committed.nonces[0].status, "consumed");

    fault.disarm();
    // The exact same engine and verifier instance: the local replay cache already saw this nonce.
    const sameProcess = await engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "same-process retry after lost response"
    });
    assert.equal(sameProcess.ok, true, JSON.stringify(sameProcess));
    assert.equal(sameProcess.status, "running");
    assert.equal(sameProcess.replay, true);
    assert.equal(sameProcess.recovered, true);
    assert.equal(sameProcess.alreadyDecided, true);
    assert.equal(sameProcess.approvalId, approval.id);
    assert.equal(sameProcess.operationId, first.operationId);
    assert.deepEqual(snapshot(db, record.id), committed, "retry does not add events, nonces or ledger rows");

    // Fresh process: new repository, engine and verifier with empty in-process replay cache.
    const fresh = setupEngine(db);
    const freshRetry = await fresh.engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "fresh-process retry"
    });
    assert.equal(freshRetry.ok, true, JSON.stringify(freshRetry));
    assert.equal(freshRetry.replay, true);
    assert.equal(freshRetry.recovered, true);
    assert.equal(freshRetry.status, "running");
    assert.deepEqual(snapshot(db, record.id), committed);

    // Concurrent duplicate requests after the uncertain commit all reconcile to the same outcome.
    const concurrent = await Promise.all([
      setupEngine(db).engine.approve({ missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id, attestation: sig, reason: "dup A" }),
      setupEngine(db).engine.approve({ missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id, attestation: sig, reason: "dup B" }),
      setupEngine(db).engine.approve({ missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id, attestation: sig, reason: "dup C" })
    ]);
    for (const result of concurrent) {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.replay, true);
      assert.equal(result.alreadyDecided, true);
      assert.equal(result.status, "running");
    }
    assert.deepEqual(snapshot(db, record.id), committed);
  } finally {
    db.close();
  }
});

test("M198 approval 2: committed rejection retry returns the original rejected outcome", async () => {
  const db = makeDb();
  try {
    const fault = commitThenReadbackLostQuery(db, { decisionStatus: "rejected" });
    const { store, engine, ownerVerifier } = setupEngine(db, { query: fault.query });
    const { record, approval } = await createWithApproval(store, "msn_m198_approval_rejected");
    const sig = sign(ownerVerifier, record, approval, "reject");
    const first = await engine.approve({
      missionId: record.id, decision: "reject", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "rejection commit then lost response"
    });
    assert.equal(first.ok, false, JSON.stringify(first));
    assert.equal(first.code, "approval_outcome_uncertain");
    const committed = snapshot(db, record.id);
    assert.equal(committed.row.status, "rejected");
    assert.equal(committed.events.filter((event) => event.type === "mission.rejected").length, 1);
    fault.disarm();
    const retry = await engine.approve({
      missionId: record.id, decision: "reject", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "same-process rejection retry"
    });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.status, "rejected");
    assert.equal(retry.replay, true);
    assert.equal(retry.recovered, true);
    assert.equal(retry.alreadyDecided, true);
    assert.deepEqual(snapshot(db, record.id), committed);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Scenario 3/6/7: same-process retry of an incomplete pending claim / partial recovery record.
// ---------------------------------------------------------------------------------------------
test("M198 approval 3: same-process exact retry resumes a pending claim while competing or cross-owner retries fail closed", async () => {
  const db = makeDb();
  try {
    let armed = true;
    const query = async (sql, params = []) => {
      const text = String(sql);
      if (armed && /^\s*UPDATE\s+habitat_ax_missions/i.test(text)) throw new Error("m198_pending_update_failure");
      if (armed && /^\s*DELETE\s+FROM\s+habitat_ax_mission_transitions/i.test(text)) throw new Error("m198_pending_cleanup_failure");
      return execQuery(db, sql, params);
    };
    const { store, engine, ownerVerifier } = setupEngine(db, { query });
    const { record, approval } = await createWithApproval(store, "msn_m198_pending_claim");
    const sig = sign(ownerVerifier, record, approval, "approve");
    const first = await engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "crash after nonce and pending ledger"
    });
    assert.equal(first.ok, false, JSON.stringify(first));
    assert.equal(first.code, "approval_outcome_uncertain");
    assert.equal(first.uncertain, true);
    assert.equal(first.pending, true);

    const pending = snapshot(db, record.id);
    assert.equal(pending.row.status, "approval_required");
    assert.equal(pending.events.length, 0);
    assert.equal(pending.ledger.length, 1);
    assert.equal(pending.ledger[0].consumed_at, null);
    assert.equal(pending.nonces.length, 1);
    assert.equal(pending.nonces[0].status, "consumed");
    armed = false;

    // Competing signature (new nonce) is fenced out while the exact pending claim exists.
    const competingSig = sign(ownerVerifier, record, approval, "approve");
    const competing = await engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: competingSig, reason: "competing operation"
    });
    assert.equal(competing.ok, false, JSON.stringify(competing));
    assert.equal(competing.code, "mission_transition_conflict");
    assert.deepEqual(snapshot(db, record.id), pending, "competing operation does not change pending state");

    // Wrong owner identity with the exact nonce is rejected before resuming.
    const wrongOwner = await engine.approve({
      missionId: record.id, decision: "approve", by: "intruder", approvalId: approval.id,
      attestation: sig, reason: "cross-owner attempt"
    });
    assert.equal(wrongOwner.ok, false, JSON.stringify(wrongOwner));
    assert.equal(wrongOwner.code, "owner_attestation_invalid");
    assert.deepEqual(snapshot(db, record.id), pending);

    // Same nonce with a different decision is a replay refusal, not a resume.
    const wrongDecision = await engine.approve({
      missionId: record.id, decision: "reject", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "nonce bound to another decision"
    });
    assert.equal(wrongDecision.ok, false, JSON.stringify(wrongDecision));
    assert.equal(wrongDecision.code, "owner_attestation_replayed");
    assert.deepEqual(snapshot(db, record.id), pending);

    // Exact same operation in the SAME process resumes the pending transition.
    const resumed = await engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "same-process exact resume"
    });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.status, "running");
    const final = snapshot(db, record.id);
    assert.equal(final.row.status, "running");
    assert.equal(final.row.version, 2);
    assert.equal(final.events.filter((event) => event.type === "mission.approved").length, 1);
    assert.equal(final.ledger.length, 1);
    assert.notEqual(final.ledger[0].consumed_at, null);
    assert.equal(final.ledger[0].consumed_version, 2);
    assert.equal(final.nonces.length, 1);
    assert.equal(final.nonces[0].status, "consumed");
    // A consumed competing nonce may have been inserted/rolled back by the conflict path; it must
    // never become a second approval or event. The committed event uses the original nonce.
    assert.equal(final.events[0].payload.nonce, sig.nonce);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Scenario 7/9: ambiguous / inconsistent approval ledger and authorization failure.
// ---------------------------------------------------------------------------------------------
test("M198 approval 4: expired attestation, tampered signature and inconsistent ledger fail closed without success", async () => {
  const db = makeDb();
  try {
    const clock = { ms: NOW };
    const setup = setupEngine(db, {
      nowIso: () => new Date(clock.ms).toISOString(),
      verifierNow: () => clock.ms
    });
    const { store, engine, ownerVerifier } = setup;
    const { record, approval } = await createWithApproval(store, "msn_m198_approval_authz");
    const sig = sign(ownerVerifier, record, approval, "approve");
    const first = await engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "commit approval"
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    const committed = snapshot(db, record.id);

    const tampered = await engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: { ...sig, mac: "0".repeat(64) }, reason: "tampered retry"
    });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.code, "owner_attestation_invalid");
    assert.deepEqual(snapshot(db, record.id), committed);

    const wrongOwner = await engine.approve({
      missionId: record.id, decision: "approve", by: "intruder", approvalId: approval.id,
      attestation: sig, reason: "wrong owner"
    });
    assert.equal(wrongOwner.ok, false);
    assert.equal(wrongOwner.code, "owner_attestation_invalid");
    assert.deepEqual(snapshot(db, record.id), committed);

    clock.ms = NOW + 6 * 60_000; // Past the owner attestation TTL even though approval expires later.
    const expired = await engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "expired retry"
    });
    assert.equal(expired.ok, false, JSON.stringify(expired));
    assert.equal(expired.code, "owner_attestation_expired");
    assert.deepEqual(snapshot(db, record.id), committed);
  } finally {
    db.close();
  }

  // Inconsistent approval ledger: mission/approval/event/nonce committed but the transition row is
  // still pending. Reconciliation must not claim success; owner intervention is required.
  const ledgerDb = makeDb();
  try {
    let armed = true;
    const query = async (sql, params = []) => {
      const text = String(sql);
      if (armed && /^\s*UPDATE\s+habitat_ax_missions/i.test(text)) throw new Error("m198_inconsistent_crash_update");
      if (armed && /^\s*DELETE\s+FROM\s+habitat_ax_mission_transitions/i.test(text)) throw new Error("m198_inconsistent_crash_cleanup");
      return execQuery(ledgerDb, sql, params);
    };
    const { store, engine, ownerVerifier, query: boundQuery } = setupEngine(ledgerDb, { query });
    const { record, approval } = await createWithApproval(store, "msn_m198_inconsistent_ledger");
    const sig = sign(ownerVerifier, record, approval, "approve");
    const crashed = await engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "leave pending ledger"
    });
    assert.equal(crashed.ok, false);
    assert.equal(crashed.code, "approval_outcome_uncertain");
    armed = false;
    assert.equal(boundQuery, query);

    const signing = approvalSigningFields({ mission: record, approval, decision: "approve", owner: "owner" });
    const approvedApproval = {
      ...approval, status: "approved", decision: "approved",
      signed: { ...sig, statement: signing.statement },
      decidedAt: AT, decidedBy: "owner", grantedAt: AT
    };
    const committedRecord = {
      ...record, status: "running", version: 2, updatedAt: AT, approvals: [approvedApproval]
    };
    ledgerDb.exec(
      "DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_guard;\n" +
      "DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_audit;\n" +
      "DROP TRIGGER IF EXISTS habitat_ax_missions_transition_guard;\n" +
      "DROP TRIGGER IF EXISTS habitat_ax_missions_transition_audit;\n" +
      "DROP TRIGGER IF EXISTS habitat_ax_missions_approval_ids_update;"
    );
    ledgerDb.prepare("UPDATE habitat_ax_missions SET status = 'running', version = 2, record_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(committedRecord), AT, record.id);
    restoreMissionTransitionGuards(ledgerDb);
    ledgerDb.prepare("INSERT INTO habitat_ax_mission_events (mission_id, at, type, payload_json) VALUES (?, ?, 'mission.approved', ?)")
      .run(record.id, AT, JSON.stringify({ by: "owner", approvalId: approval.id, nonce: sig.nonce }));

    const beforeRetry = snapshot(ledgerDb, record.id);
    assert.equal(beforeRetry.ledger.length, 1);
    assert.equal(beforeRetry.ledger[0].consumed_at, null);
    const retry = await engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "reconcile inconsistent ledger"
    });
    assert.equal(retry.ok, false, JSON.stringify(retry));
    assert.equal(retry.code, "approval_outcome_uncertain");
    assert.equal(retry.uncertain, true);
    assert.equal(retry.pending, true);
    assert.equal(retry.committed, true);
    assert.equal(retry.retryable, true);
    assert.equal(retry.detail, "durable_outcome_not_resolved");
    assert.deepEqual(snapshot(ledgerDb, record.id), beforeRetry, "inconsistent ledger is not mutated into success");
  } finally {
    ledgerDb.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Scenario 10: database temporarily unavailable during reconciliation.
// ---------------------------------------------------------------------------------------------
test("M198 approval 5: database unavailable during reconciliation fails closed and a later retry succeeds", async () => {
  const db = makeDb();
  try {
    const { store, engine, ownerVerifier } = setupEngine(db);
    const { record, approval } = await createWithApproval(store, "msn_m198_db_unavailable");
    const sig = sign(ownerVerifier, record, approval, "approve");
    const first = await engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "initial commit"
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    const committed = snapshot(db, record.id);

    let unavailable = true;
    const flaky = async (sql, params = []) => {
      if (unavailable && /^\s*SELECT\s+seq,\s*type,\s*payload_json\s+FROM\s+habitat_ax_mission_events/i.test(String(sql))) {
        throw new Error("m198_events_unavailable_during_reconciliation");
      }
      if (unavailable && /^\s*SELECT\s+.*FROM\s+habitat_ax_approval_nonces/i.test(String(sql))) {
        throw new Error("m198_nonce_lookup_unavailable_during_reconciliation");
      }
      return execQuery(db, sql, params);
    };
    const unavailableEngine = setupEngine(db, { query: flaky });
    const retryWhileDown = await unavailableEngine.engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "retry while events table unavailable"
    });
    assert.equal(retryWhileDown.ok, false, JSON.stringify(retryWhileDown));
    assert.equal(retryWhileDown.code, "approval_outcome_uncertain");
    assert.equal(retryWhileDown.uncertain, true);
    assert.equal(retryWhileDown.retryable, true);
    assert.deepEqual(snapshot(db, record.id), committed);

    unavailable = false;
    const recovered = await unavailableEngine.engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "retry after database recovers"
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.replay, true);
    assert.equal(recovered.alreadyDecided, true);
    assert.deepEqual(snapshot(db, record.id), committed);
  } finally {
    db.close();
  }

  // Pending same-process retry when the durable nonce lookup is unavailable: fail closed, then resume.
  const pendingDb = makeDb();
  try {
    let armed = true;
    const crashQuery = async (sql, params = []) => {
      const text = String(sql);
      if (armed && /^\s*UPDATE\s+habitat_ax_missions/i.test(text)) throw new Error("m198_pending_db_update");
      if (armed && /^\s*DELETE\s+FROM\s+habitat_ax_mission_transitions/i.test(text)) throw new Error("m198_pending_db_cleanup");
      return execQuery(pendingDb, sql, params);
    };
    const crashedEngine = setupEngine(pendingDb, { query: crashQuery });
    const { record, approval } = await createWithApproval(crashedEngine.store, "msn_m198_pending_db_unavailable");
    const sig = sign(crashedEngine.ownerVerifier, record, approval, "approve");
    assert.equal((await crashedEngine.engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "create pending claim"
    })).code, "approval_outcome_uncertain");
    armed = false;
    const before = snapshot(pendingDb, record.id);

    let nonceLookupDown = true;
    const flaky = async (sql, params = []) => {
      if (nonceLookupDown && /^\s*SELECT\s+.*FROM\s+habitat_ax_approval_nonces/i.test(String(sql))) {
        throw new Error("m198_nonce_lookup_unavailable");
      }
      return execQuery(pendingDb, sql, params);
    };
    const retryEngine = setupEngine(pendingDb, { query: flaky });
    const unavailable = await retryEngine.engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "same-process retry with nonce lookup down"
    });
    assert.equal(unavailable.ok, false, JSON.stringify(unavailable));
    assert.equal(unavailable.code, "owner_attestation_replay_unavailable");
    assert.deepEqual(snapshot(pendingDb, record.id), before);

    nonceLookupDown = false;
    const resumed = await retryEngine.engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "same-process retry after nonce lookup recovers"
    });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.status, "running");
    const final = snapshot(pendingDb, record.id);
    assert.equal(final.row.status, "running");
    assert.equal(final.events.filter((event) => event.type === "mission.approved").length, 1);
    assert.equal(final.ledger.length, 1);
    assert.notEqual(final.ledger[0].consumed_at, null);
    assert.equal(final.nonces.length, 1);
  } finally {
    pendingDb.close();
  }
});

// ---------------------------------------------------------------------------------------------
// API boundary: gateway retry response, evidence redaction and authorization.
// ---------------------------------------------------------------------------------------------
test("M198 approval 6: gateway same-process decision retry is idempotent, redacted and scope-protected", async () => {
  const stack = await createMission179Stack();
  try {
    const missionId = "msn_m198_gateway_retry";
    const approval = approvalRecord("apr_m198_gateway_retry");
    const record = missionRecord(missionId, "approval_required", approval);
    stack.db.prepare("INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)")
      .run(missionId, record.project, record.status, JSON.stringify(record), AT, AT);
    const signing = approvalSigningFields({ mission: record, approval, decision: "approve", owner: "owner" });
    const sig = stack.ownerVerifier.sign(signing).attestation;
    const fullToken = await stack.issue(["missions:read", "missions:approve", "missions:write"]);
    const readOnlyToken = await stack.issue(["missions:read"]);

    const unauthenticated = await request(stack, null, "POST", `/ax/v1/missions/${missionId}/decision`, {
      body: { decision: "approve", approvalId: approval.id, attestation: sig }, authenticated: false
    });
    assert.equal(unauthenticated.status, 401, JSON.stringify(unauthenticated.body));

    const unauthorized = await request(stack, readOnlyToken.token, "POST", `/ax/v1/missions/${missionId}/decision`, {
      body: { decision: "approve", approvalId: approval.id, attestation: sig }, label: "unauthorized"
    });
    assert.equal(unauthorized.status, 403, JSON.stringify(unauthorized.body));
    assert.equal(stack.db.prepare("SELECT status FROM habitat_ax_missions WHERE id = ?").get(missionId).status, "approval_required");

    const first = await request(stack, fullToken.token, "POST", `/ax/v1/missions/${missionId}/decision`, {
      body: { decision: "approve", approvalId: approval.id, attestation: sig }, label: "approve"
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.status, "running");
    assert.equal(first.body.approvalId, approval.id);
    const durable = snapshot(stack.db, missionId);
    assert.equal(durable.row.status, "running");
    assert.equal(durable.events.filter((event) => event.type === "mission.approved").length, 1);
    assert.equal(durable.ledger.length, 1);
    assert.equal(durable.nonces.length, 1);
    assert.equal(durable.nonces[0].status, "consumed");

    const retry = await request(stack, fullToken.token, "POST", `/ax/v1/missions/${missionId}/decision`, {
      body: { decision: "approve", approvalId: approval.id, attestation: sig }, label: "retry"
    });
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.status, "running");
    assert.equal(retry.body.replay, true);
    assert.equal(retry.body.approvalId, approval.id);
    assert.deepEqual(snapshot(stack.db, missionId), durable);

    const tampered = await request(stack, fullToken.token, "POST", `/ax/v1/missions/${missionId}/decision`, {
      body: { decision: "approve", approvalId: approval.id, attestation: { ...sig, mac: "0".repeat(64) } }, label: "tampered"
    });
    assert.equal(tampered.status, 403, JSON.stringify(tampered.body));
    assert.equal(tampered.body.code, "owner_attestation_invalid");
    assert.deepEqual(snapshot(stack.db, missionId), durable);

    for (const response of [first.body, retry.body]) {
      const text = JSON.stringify(response);
      for (const secret of [sig.mac, sig.nonce, signing.statement, "statement", "signed", "mac"]) {
        assert.equal(text.includes(secret), false, "gateway decision response leaked " + secret + ": " + text);
      }
    }
  } finally {
    await stack.close();
  }
});

// ---------------------------------------------------------------------------------------------
// API boundary: uncertain approval recovery must keep its retry-safe envelope.
// ---------------------------------------------------------------------------------------------
test("M198 approval 7: gateway approval uncertainty returns 503 with recovery metadata and no authorization internals", async () => {
  const stack = await createMission179Stack();
  try {
    const missionId = "msn_m198_gateway_uncertain";
    const approval = approvalRecord("apr_m198_gateway_uncertain");
    const record = missionRecord(missionId, "approval_required", approval);
    const setup = setupEngine(stack.db);
    const created = await setup.store.create(record);
    assert.equal(created.created, true, JSON.stringify(created));
    const sig = sign(setup.ownerVerifier, record, approval, "approve");
    const signing = approvalSigningFields({ mission: record, approval, decision: "approve", owner: "owner" });
    const committed = await setup.engine.approve({
      missionId, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "commit before unavailable retry"
    });
    assert.equal(committed.ok, true, JSON.stringify(committed));

    let unavailable = true;
    const flaky = async (sql, params = []) => {
      const text = String(sql);
      if (unavailable && /^\s*SELECT\s+seq,\s*type,\s*payload_json\s+FROM\s+habitat_ax_mission_events/i.test(text)) {
        throw new Error("m198_gateway_events_unavailable_during_reconciliation");
      }
      if (unavailable && /^\s*SELECT\s+.*FROM\s+habitat_ax_approval_nonces/i.test(text)) {
        throw new Error("m198_gateway_nonce_lookup_unavailable_during_reconciliation");
      }
      return execQuery(stack.db, sql, params);
    };
    const retrySetup = setupEngine(stack.db, { query: flaky });
    const runtime = {
      approve: (args) => retrySetup.engine.approve(args),
      mission: async (id) => {
        const loaded = await retrySetup.store.get(id);
        return loaded ? { ok: true, mission: loaded.record } : { ok: false, code: "mission_not_found" };
      }
    };
    const app = express();
    app.use(express.json({ limit: "64kb" }));
    registerAxGateway(app, {
      enabled: true, repository: stack.gatewayRepo, missionRuntime: runtime,
      ownerVerifier: retrySetup.ownerVerifier, now: stack.now, log: quiet
    });
    const server = await new Promise((resolve) => {
      const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    });
    server.unref();
    try {
      const base = "http://127.0.0.1:" + server.address().port;
      const token = await stack.issue(["missions:approve", "missions:read"]);
      const response = await request({ base, now: stack.now }, token.token, "POST", `/ax/v1/missions/${missionId}/decision`, {
        body: { decision: "approve", approvalId: approval.id, attestation: sig }, label: "uncertain-gateway"
      });
      assert.equal(response.status, 503, JSON.stringify(response.body));
      assert.equal(response.body.code, "approval_outcome_uncertain");
      assert.equal(response.body.uncertain, true);
      assert.equal(response.body.retryable, true);
      assert.equal(response.body.pending, true);
      assert.ok("committed" in response.body, "uncertain envelope names committed state");
      assert.ok(String(response.body.operationId || "").startsWith("ap_"));
      const text = JSON.stringify(response.body);
      for (const secret of [sig.mac, sig.nonce, signing.statement, "statement", "signed", "mac"]) {
        assert.equal(text.includes(secret), false, "uncertain gateway response leaked " + secret + ": " + text);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await stack.close();
  }
});
