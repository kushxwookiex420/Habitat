import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createMissionEngine } from "../ax-mission-engine.mjs";
import { createOwnerAttestation } from "../ax-owner-attestation.mjs";
import { approvalSigningFields } from "../ax-mission-policy.mjs";
import { runningControls } from "./helpers/running-controls.mjs";
import { createMission179Stack, submit } from "./helpers/mission-181-stack.mjs";
import {
  acknowledgeExecutionStart,
  acknowledgeTask,
  completeTask,
  deliverExpectedTask,
  manualRecoverTask,
  readTask,
  readTaskHistory,
  reportBlocker,
  reportProgress,
  sweepExpiredLeases,
  verifyTaskLease
} from "../ax-execution-bridge.mjs";

// Mission 197 durability, recovery and execution-integrity coverage. Every test uses the real
// migration chain (including 0044), the real mission repository/engine, and the real task delivery
// bridge. No column, table or trigger is invented in a fixture.
const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const AT = new Date(NOW).toISOString();
const quiet = { log() {}, warn() {}, error() {} };
const OWNER_SECRET = "m197-durability-owner-secret-0123456789";
const OWNER_DEVICE = { deviceId: "owner-1", token: "m197-durability-owner-device" };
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

function approvalTask(id = "delivery", action = "deploy release 9.7.0") {
  return {
    id, title: action, action, target: "production", params: { region: "iad", replicas: 2 },
    status: "pending", criteria: [0], dependsOn: [], approvalRequired: true, external: false,
    evidence: [], verificationEvidence: []
  };
}

function approvalRecord(id = "apr_m197_d", taskId = "delivery") {
  return {
    id, taskId, status: "pending", action: "deploy release 9.7.0", target: "production",
    params: { region: "iad", replicas: 2 }, expiresAt: new Date(NOW + 10 * 60_000).toISOString()
  };
}

function missionRecord(id, status = "approval_required", approval = approvalRecord("apr_" + id)) {
  return {
    id, project: "habitat", objective: "Mission 197 durability probe", status, version: 1,
    createdAt: AT, updatedAt: AT, approvals: approval ? [approval] : [],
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

function setupEngine(db, { query = null, now = () => AT } = {}) {
  const q = query || (async (sql, params = []) => execQuery(db, sql, params));
  const store = createMissionRepository({ query: q, now });
  const verifier = createOwnerAttestation({ secret: OWNER_SECRET, now: () => NOW });
  const workforce = { assign: async () => ({ ok: false }), agents: () => [], agent: () => null };
  const engine = createMissionEngine({
    controls: runningControls(), store, workforce, ownerVerifier: verifier,
    verifyOwnerDevice: async (deviceId, token) => deviceId === OWNER_DEVICE.deviceId && token === OWNER_DEVICE.token,
    ownerDeviceIds: [OWNER_DEVICE.deviceId], now, log: quiet
  });
  return { query: q, store, engine, ownerVerifier: verifier };
}

const sign = (ownerVerifier, mission, approval, decision) => ownerVerifier.sign(
  approvalSigningFields({ mission, approval, decision, owner: "owner" })
).attestation;

async function createWithApproval(store, id) {
  const approval = approvalRecord("apr_" + id);
  const record = missionRecord(id, "approval_required", approval);
  const created = await store.create(record);
  assert.equal(created.created, true, JSON.stringify(created));
  return { record, approval };
}

async function hardCrashPendingClaim(db, id) {
  let armed = true;
  const query = async (sql, params = []) => {
    const text = String(sql);
    if (armed && /^\s*UPDATE\s+habitat_ax_missions/i.test(text)) throw new Error("m197_hard_crash_update");
    if (armed && /^\s*DELETE\s+FROM\s+habitat_ax_mission_transitions/i.test(text)) throw new Error("m197_hard_crash_cleanup");
    return execQuery(db, sql, params);
  };
  const first = setupEngine(db, { query });
  const { record, approval } = await createWithApproval(first.store, id);
  const sig = sign(first.ownerVerifier, record, approval, "approve");
  const failed = await first.engine.approve({
    missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
    attestation: sig, reason: "hard crash before mission update"
  });
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.equal(failed.code, "approval_outcome_uncertain");
  assert.equal(failed.uncertain, true);
  armed = false;
  const state = snapshot(db, record.id);
  assert.equal(state.row.status, "approval_required");
  assert.equal(state.row.version, 1);
  assert.equal(state.events.length, 0);
  assert.equal(state.ledger.length, 1);
  assert.equal(state.ledger[0].consumed_at, null);
  assert.equal(state.nonces.length, 1);
  assert.equal(state.nonces[0].status, "consumed");
  return { record, approval, sig, state };
}

async function runningTask(stack, { key, owner = "worker.one" } = {}) {
  const missions = await stack.issue(["missions:write", "missions:read"]);
  const submitted = await submit(stack, missions.token, { key, kind: "bridge.probe" });
  const delivered = await deliverExpectedTask({
    query: stack.query, taskId: submitted.taskId, owner, leaseMs: 30_000, now: stack.now()
  });
  assert.equal(delivered.ok, true, JSON.stringify(delivered));
  const acknowledged = await acknowledgeTask({
    query: stack.query, taskId: submitted.taskId, owner, receipt: delivered.receipt,
    leaseToken: delivered.leaseToken, leaseMs: 45_000, now: stack.now()
  });
  assert.equal(acknowledged.ok, true, JSON.stringify(acknowledged));
  const started = await acknowledgeExecutionStart({
    query: stack.query, taskId: submitted.taskId, owner, receipt: delivered.receipt,
    leaseToken: acknowledged.leaseToken, now: stack.now()
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  return {
    ...submitted, missions, owner, receipt: delivered.receipt,
    leaseToken: started.leaseToken, fencingVersion: started.fencingVersion
  };
}

// ---------------------------------------------------------------------------------------------
// Required scenario 1: process restart during recovery.
// ---------------------------------------------------------------------------------------------

test("M197 durability 1: a fresh process resumes exact operation after restart mid-recovery", async () => {
  const db = makeDb();
  try {
    const { record, sig } = await hardCrashPendingClaim(db, "msn_m197d_restart");
    // A new repository, engine and verifier stand in for a restarted process. There is no
    // process-local state to rely on; only the durable ledger, nonce and mission evidence.
    const restarted = setupEngine(db);
    const resumed = await restarted.engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: "apr_" + record.id,
      attestation: sig, reason: "same operation after process restart"
    });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    const final = snapshot(db, record.id);
    assert.equal(final.row.status, "running");
    assert.equal(final.row.version, 2);
    assert.equal(final.events.filter((event) => event.type === "mission.approved").length, 1);
    assert.equal(final.ledger.length, 1);
    assert.notEqual(final.ledger[0].consumed_at, null);
    assert.equal(final.nonces.length, 1);
    assert.equal(final.nonces[0].status, "consumed");
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Required scenario 2: duplicate recovery requests.
// ---------------------------------------------------------------------------------------------

test("M197 durability 2: duplicate recovery requests are read-only, deterministic, and never duplicate effects", async () => {
  const db = makeDb();
  try {
    const { record, approval, sig } = await hardCrashPendingClaim(db, "msn_m197d_duplicate");
    const before = snapshot(db, record.id);
    const [first, second] = await Promise.all([
      setupEngine(db).store.reconcileApproval({
        missionId: record.id, approvalId: approval.id, nonce: sig.nonce, decision: "approve"
      }),
      setupEngine(db).store.reconcileApproval({
        missionId: record.id, approvalId: approval.id, nonce: sig.nonce, decision: "approve"
      })
    ]);
    for (const result of [first, second]) {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.committed, false);
      assert.equal(result.resolved, false);
      assert.equal(result.nonceBound, true);
      assert.equal(result.transitionLedgerPresent, true);
      assert.equal(result.transitionLedgerCommitted, false);
    }
    assert.deepEqual(snapshot(db, record.id), before, "reconciliation does not mutate recovery evidence");

    const resumed = await setupEngine(db).engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "resolve once"
    });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    const committed = snapshot(db, record.id);

    // Duplicate requests after the outcome are read-only reconciled replays, not new mutations.
    const duplicateRequests = await Promise.all([
      setupEngine(db).engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
        attestation: sig, reason: "duplicate request A"
      }),
      setupEngine(db).engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
        attestation: sig, reason: "duplicate request B"
      })
    ]);
    for (const result of duplicateRequests) {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.replay, true, JSON.stringify(result));
      assert.equal(result.recovered, true, JSON.stringify(result));
      assert.equal(result.alreadyDecided, true, JSON.stringify(result));
      assert.equal(result.status, "running", JSON.stringify(result));
    }
    const after = snapshot(db, record.id);
    assert.deepEqual(after, committed);
    assert.equal(after.events.filter((event) => event.type === "mission.approved").length, 1);
    assert.equal(after.ledger.length, 1);
    assert.equal(after.nonces.length, 1);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Required scenario 3: expired worker leases.
// ---------------------------------------------------------------------------------------------

test("M197 durability 3: expired worker lease fences work, parks uncertain execution, and needs owner recovery", async () => {
  const stack = await createMission179Stack();
  try {
    const running = await runningTask(stack, { key: "m197d_expired_lease", owner: "worker.lease" });
    stack.advance(120_000);

    const verified = await verifyTaskLease({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(verified.ok, false);
    assert.equal(verified.code, "lease_expired");

    const lateProgress = await reportProgress({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "late progress", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(lateProgress.ok, false);
    assert.equal(lateProgress.code, "lease_expired");

    const lateCompletion = await completeTask({
      query: stack.query, taskId: running.taskId, owner: running.owner, state: "completed",
      evidence: JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: [] }),
      leaseToken: running.leaseToken, receipt: running.receipt, now: stack.now()
    });
    assert.equal(lateCompletion.ok, false);
    assert.equal(lateCompletion.code, "lease_expired");

    const swept = await sweepExpiredLeases({ query: stack.query, now: stack.now() });
    assert.equal(swept.ok, true, JSON.stringify(swept));
    assert.ok((swept.uncertain || []).some((row) => String(row.delivery_id || row) === running.taskId),
      JSON.stringify(swept));
    const parked = await readTask({ query: stack.query, taskId: running.taskId });
    assert.equal(parked.task.state, "blocked");
    assert.equal(parked.task.last_error, "execution_outcome_uncertain");
    assert.equal(parked.task.lease_owner, null);

    const recovered = await manualRecoverTask({
      query: stack.query, taskId: running.taskId, actor: "owner.one",
      reason: "recover expired lease once", confirm: "requeue", now: stack.now()
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    const queued = await readTask({ query: stack.query, taskId: running.taskId });
    assert.equal(queued.task.state, "queued");
  } finally {
    await stack.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Required scenario 4: stale execution generations.
// ---------------------------------------------------------------------------------------------

test("M197 durability 4: owner recovery advances fencing generation and permanently fences the old worker", async () => {
  const stack = await createMission179Stack();
  try {
    const running = await runningTask(stack, { key: "m197d_stale_generation", owner: "worker.same" });
    const blocked = await reportBlocker({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "blocker before recovery", leaseToken: running.leaseToken, now: stack.now()
    });
    assert.equal(blocked.ok, true, JSON.stringify(blocked));
    const recovered = await manualRecoverTask({
      query: stack.query, taskId: running.taskId, actor: "owner.one",
      reason: "rotate stale execution generation", confirm: "requeue", now: stack.now()
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));

    const delivered = await deliverExpectedTask({
      query: stack.query, taskId: running.taskId, owner: running.owner, leaseMs: 30_000, now: stack.now()
    });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    assert.notEqual(delivered.leaseToken, running.leaseToken, "recovery rotates the token");
    const acknowledged = await acknowledgeTask({
      query: stack.query, taskId: running.taskId, owner: running.owner, receipt: delivered.receipt,
      leaseToken: delivered.leaseToken, leaseMs: 45_000, now: stack.now()
    });
    assert.equal(acknowledged.ok, true, JSON.stringify(acknowledged));
    const started = await acknowledgeExecutionStart({
      query: stack.query, taskId: running.taskId, owner: running.owner, receipt: delivered.receipt,
      leaseToken: acknowledged.leaseToken, now: stack.now()
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.ok(Number(started.fencingVersion) > Number(running.fencingVersion), "fencing generation advances");

    const staleAttempts = await Promise.all([
      reportProgress({
        query: stack.query, taskId: running.taskId, owner: running.owner,
        note: "stale progress", leaseToken: running.leaseToken, now: stack.now()
      }),
      completeTask({
        query: stack.query, taskId: running.taskId, owner: running.owner, state: "completed",
        evidence: JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: [] }),
        leaseToken: running.leaseToken, fencingVersion: running.fencingVersion,
        receipt: running.receipt, now: stack.now()
      }),
      reportProgress({
        query: stack.query, taskId: running.taskId, owner: running.owner,
        note: "stale fencing", leaseToken: started.leaseToken,
        fencingVersion: running.fencingVersion, now: stack.now()
      })
    ]);
    assert.equal(staleAttempts[0].ok, false);
    assert.equal(staleAttempts[0].code, "lease_token_invalid");
    assert.equal(staleAttempts[1].ok, false);
    assert.ok(["lease_token_invalid", "completion_receipt_stale"].includes(staleAttempts[1].code), JSON.stringify(staleAttempts[1]));
    assert.equal(staleAttempts[2].ok, false);
    assert.equal(staleAttempts[2].code, "lease_token_invalid");
    const current = await reportProgress({
      query: stack.query, taskId: running.taskId, owner: running.owner,
      note: "current generation progress", leaseToken: started.leaseToken,
      fencingVersion: started.fencingVersion, now: stack.now()
    });
    assert.equal(current.ok, true, JSON.stringify(current));
    const history = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    assert.equal(history.task.state, "running");
  } finally {
    await stack.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Required scenario 5: concurrent claim attempts.
// ---------------------------------------------------------------------------------------------

test("M197 durability 5: concurrent claim attempts allow exactly one owner and never create two lanes", async () => {
  const stack = await createMission179Stack();
  try {
    const missions = await stack.issue(["missions:write", "missions:read"]);
    const submitted = await submit(stack, missions.token, { key: "m197d_concurrent_claims", kind: "bridge.probe" });
    const claims = await Promise.all([
      deliverExpectedTask({ query: stack.query, taskId: submitted.taskId, owner: "worker.a", leaseMs: 30_000, now: stack.now() }),
      deliverExpectedTask({ query: stack.query, taskId: submitted.taskId, owner: "worker.b", leaseMs: 30_000, now: stack.now() })
    ]);
    const winners = claims.filter((claim) => claim.ok === true);
    const losers = claims.filter((claim) => claim.ok === false);
    assert.equal(winners.length, 1, JSON.stringify(claims));
    assert.equal(losers.length, 1, JSON.stringify(claims));
    assert.ok(["task_already_delivered", "task_not_deliverable"].includes(losers[0].code), JSON.stringify(losers[0]));
    const task = (await readTask({ query: stack.query, taskId: submitted.taskId })).task;
    assert.equal(task.state, "delivered");
    assert.equal(task.lease_owner, winners[0].leaseOwner || (claims[0].ok ? "worker.a" : "worker.b"));
    const receipts = await stack.query(
      "SELECT delivery_receipt FROM habitat_ax_task_lifecycle WHERE delivery_id = ? LIMIT 1",
      [submitted.taskId]
    );
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].delivery_receipt, winners[0].receipt);
  } finally {
    await stack.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Required scenario 6: interrupted completion.
// ---------------------------------------------------------------------------------------------

test("M197 durability 6: interrupted completion stays durably terminal and a duplicate request cannot rewrite it", async () => {
  const stack = await createMission179Stack();
  try {
    const running = await runningTask(stack, { key: "m197d_interrupted_completion", owner: "worker.complete" });
    let armed = true;
    const flakyQuery = async (sql, params = []) => {
      const rows = await stack.query(sql, params);
      if (armed && /^\s*UPDATE\s+habitat_ax_task_deliveries\s+SET\s+state\s*=\s*\?/i.test(String(sql))) {
        armed = false;
        throw new Error("m197_injected_completion_transport_loss");
      }
      return rows;
    };
    const interrupted = await completeTask({
      query: flakyQuery, taskId: running.taskId, owner: running.owner, state: "completed",
      evidence: JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: [] }),
      leaseToken: running.leaseToken, fencingVersion: running.fencingVersion,
      receipt: running.receipt, now: stack.now()
    });
    assert.equal(interrupted.ok, false, JSON.stringify(interrupted));
    assert.equal(interrupted.code, "completion_transition_failed");
    const afterCrash = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    assert.equal(afterCrash.task.state, "completed", "the committed task completion survived transport loss");
    assert.equal(afterCrash.events.filter((event) => event.event_type === "completion.recorded").length, 1);

    const duplicate = await completeTask({
      query: stack.query, taskId: running.taskId, owner: running.owner, state: "completed",
      evidence: JSON.stringify({ kind: "bridge.probe", status: "completed", sideEffects: [] }),
      leaseToken: running.leaseToken, fencingVersion: running.fencingVersion,
      receipt: running.receipt, now: stack.now()
    });
    assert.equal(duplicate.ok, false, JSON.stringify(duplicate));
    const afterDuplicate = await readTaskHistory({ query: stack.query, taskId: running.taskId });
    assert.equal(afterDuplicate.task.state, "completed");
    assert.equal(afterDuplicate.events.filter((event) => event.event_type === "completion.recorded").length, 1,
      "duplicate completion adds no second completion event");
    assert.deepEqual(afterDuplicate.task, afterCrash.task);
  } finally {
    await stack.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Required scenario 7: inconsistent or missing recovery evidence.
// ---------------------------------------------------------------------------------------------

test("M197 durability 7: missing or inconsistent recovery evidence fails closed without success", async () => {
  const db = makeDb();
  try {
    const { record, approval, sig } = await hardCrashPendingClaim(db, "msn_m197d_evidence");
    const pending = setupEngine(db).store.reconcileApproval({
      missionId: record.id, approvalId: approval.id, nonce: sig.nonce, decision: "approve"
    });
    const pendingResult = await pending;
    assert.equal(pendingResult.ok, true, JSON.stringify(pendingResult));
    assert.equal(pendingResult.committed, false);
    assert.equal(pendingResult.resolved, false);
    assert.equal(pendingResult.eventDurable, false);
    assert.equal(pendingResult.transitionLedgerCommitted, false);

    // A request with evidence that belongs to no durable nonce cannot be resolved.
    const missingNonce = await setupEngine(db).store.reconcileApproval({
      missionId: record.id, approvalId: approval.id, nonce: "absent-nonce-value", decision: "approve"
    });
    assert.equal(missingNonce.ok, true, JSON.stringify(missingNonce));
    assert.equal(missingNonce.nonceBound, false);
    assert.equal(missingNonce.eventDurable, false);
    assert.equal(missingNonce.resolved, false);

    const resumed = await setupEngine(db).engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "commit approval evidence"
    });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    const committed = snapshot(db, record.id);
    const wrongNonce = await setupEngine(db).store.reconcileApproval({
      missionId: record.id, approvalId: approval.id, nonce: "wrong-nonce-value", decision: "approve"
    });
    assert.equal(wrongNonce.ok, true, JSON.stringify(wrongNonce));
    assert.equal(wrongNonce.committed, true);
    assert.equal(wrongNonce.eventDurable, false);
    assert.equal(wrongNonce.nonceBound, false);
    assert.equal(wrongNonce.resolved, false, "durable mission status alone is not complete recovery evidence");

    const missingMission = await setupEngine(db).store.reconcileApproval({
      missionId: "msn_missing_evidence", approvalId: approval.id, nonce: sig.nonce, decision: "approve"
    });
    assert.equal(missingMission.ok, false);
    assert.equal(missingMission.code, "mission_missing");
    assert.deepEqual(snapshot(db, record.id), committed);
  } finally {
    db.close();
  }
});
