import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createMissionEngine } from "../ax-mission-engine.mjs";
import { createMissionRuntime } from "../ax-mission-runtime.mjs";
import { createOwnerAttestation } from "../ax-owner-attestation.mjs";
import { approvalSigningFields } from "../ax-mission-policy.mjs";
import { runningControls } from "./helpers/running-controls.mjs";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const AT = new Date(NOW).toISOString();
const quiet = { log() {}, warn() {}, error() {} };
const OWNER_SECRET = "m195-owner-attestation-secret-0123456789";
const OWNER_DEVICE = { deviceId: "owner-1", token: "m195-owner-device-token" };
const ALL_MIGRATIONS = readdirSync(new URL("../migrations/", import.meta.url))
  .filter((name) => name.endsWith(".sql")).sort();
const MIGRATION_0042 = readFileSync(new URL("../migrations/0042_ax_mission_transition_security.sql", import.meta.url), "utf8");
const MIGRATION_0043 = readFileSync(new URL("../migrations/0043_ax_approval_lifecycle_integrity.sql", import.meta.url), "utf8");

function execQuery(db, sql, params = []) {
  const statement = db.prepare(String(sql));
  const text = String(sql).trim().toUpperCase();
  if (text.startsWith("SELECT") || text.includes("RETURNING")) return statement.all(...params);
  statement.run(...params);
  return [];
}

function makeDb(names = ALL_MIGRATIONS) {
  const db = new DatabaseSync(":memory:");
  for (const name of names) db.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  return db;
}
const fullDb = () => makeDb(ALL_MIGRATIONS);
const legacyDb = () => makeDb(ALL_MIGRATIONS.filter((name) => !name.startsWith("0042") && !name.startsWith("0043") && !name.startsWith("0044")));

function approvalTask() {
  return {
    id: "delivery", title: "Deploy release 9.5.0", action: "deploy release 9.5.0", target: "production",
    params: { region: "iad", replicas: 2 }, status: "pending", criteria: [0], dependsOn: [],
    approvalRequired: true, external: false, evidence: [], verificationEvidence: []
  };
}

function approvalRecord(id = "apr_m195", taskId = "delivery") {
  return {
    id, taskId, status: "pending", action: "deploy release 9.5.0", target: "production",
    params: { region: "iad", replicas: 2 }, expiresAt: new Date(NOW + 10 * 60_000).toISOString()
  };
}

function missionRecord(id, status = "planned", { approvals = [], tasks = undefined } = {}) {
  return {
    id, project: "habitat", objective: "Mission 195 approval lifecycle probe", status, version: 1,
    createdAt: AT, updatedAt: AT, approvals,
    acceptanceCriteria: [{ statement: "The invariant holds." }],
    tasks: tasks || [approvalTask()]
  };
}

function snapshot(db, id) {
  const hasLedger = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'habitat_ax_mission_transitions'").get());
  return {
    row: db.prepare("SELECT status, version, record_json FROM habitat_ax_missions WHERE id = ?").get(id) || null,
    events: db.prepare("SELECT type, payload_json FROM habitat_ax_mission_events WHERE mission_id = ? ORDER BY seq").all(id),
    ledger: hasLedger
      ? db.prepare("SELECT transition_type, expected_version, consumed_at FROM habitat_ax_mission_transitions WHERE mission_id = ? ORDER BY expected_version").all(id)
      : [],
    nonces: db.prepare("SELECT nonce, approval_id, status, decision FROM habitat_ax_approval_nonces WHERE mission_id = ? ORDER BY nonce").all(id)
  };
}

function count(db, table, where, params) {
  return Number(db.prepare("SELECT COUNT(*) AS n FROM " + table + " WHERE " + where).get(...params).n);
}

function setupEngine(db, { query = null, owner = true } = {}) {
  const q = query || (async (sql, params = []) => execQuery(db, sql, params));
  const store = createMissionRepository({ query: q, now: () => AT });
  const ownerVerifier = owner ? createOwnerAttestation({ secret: OWNER_SECRET, now: () => NOW }) : null;
  const workforce = { assign: async () => ({ ok: false }), agents: () => [], agent: () => null };
  const engine = createMissionEngine({
    controls: runningControls(), store, workforce,
    verifyOwnerDevice: async (deviceId, token) => deviceId === OWNER_DEVICE.deviceId && token === OWNER_DEVICE.token,
    ownerDeviceIds: [OWNER_DEVICE.deviceId],
    ...(ownerVerifier ? { ownerVerifier } : {}),
    now: () => AT, log: quiet
  });
  return { query: q, store, engine, ownerVerifier };
}

const sign = (ownerVerifier, mission, approval, decision) => ownerVerifier.sign(
  approvalSigningFields({ mission, approval, decision, owner: "owner" })
).attestation;

async function createWithApproval(store, id, status, approval = approvalRecord("apr_" + id)) {
  const record = missionRecord(id, status, { approvals: [approval] });
  const created = await store.create(record);
  assert.equal(created.created, true, JSON.stringify(created));
  return { record, approval };
}

test("M195-NEW-01 duplicate approval decision conflicts before nonce/event and concurrent duplicates emit once", async () => {
  const db = fullDb();
  try {
    const { store, engine, ownerVerifier } = setupEngine(db);
    const other = approvalRecord("apr_second", "other");
    const record = missionRecord("msn_m195_dup", "approval_required", {
      approvals: [approvalRecord(), other],
      tasks: [approvalTask(), { ...approvalTask(), id: "other", title: "Other", action: "other" }]
    });
    assert.equal((await store.create(record)).created, true);
    const loaded = await store.get(record.id);
    const first = await engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: "apr_m195",
      attestation: sign(ownerVerifier, loaded.record, loaded.record.approvals[0], "approve"), reason: "owner approved"
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    const afterFirst = snapshot(db, record.id);
    const fresh = sign(ownerVerifier, { ...loaded.record, ...afterFirst.row ? JSON.parse(afterFirst.row.record_json) : {} },
      JSON.parse(afterFirst.row.record_json).approvals[0], "approve");
    const duplicate = await engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: "apr_m195",
      attestation: fresh, reason: "duplicate approval"
    });
    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.code, "approval_not_pending");
    assert.deepEqual(snapshot(db, record.id), afterFirst, "duplicate conflict changed no state, nonce or event");
    assert.equal(afterFirst.events.filter((event) => event.type === "mission.approved").length, 1);
    assert.equal(afterFirst.nonces.length, 1);
    assert.equal(afterFirst.nonces[0].status, "consumed");
    assert.equal(JSON.parse(afterFirst.row.record_json).approvals[1].status, "pending", "other pending approval untouched");

    // Concurrent duplicate attempts on one pending approval: exactly one durable decision/event/nonce.
    const concurrent = await createWithApproval(store, "msn_m195_concurrent", "approval_required");
    const concurrentLoaded = await store.get(concurrent.record.id);
    const attestations = [0, 1].map(() => sign(ownerVerifier, concurrentLoaded.record, concurrent.approval, "approve"));
    const results = await Promise.all(attestations.map((attestation) => engine.approve({
      missionId: concurrent.record.id, decision: "approve", by: "owner", approvalId: concurrent.approval.id,
      attestation, reason: "concurrent approval"
    })));
    assert.equal(results.filter((result) => result.ok).length, 1, JSON.stringify(results));
    const state = snapshot(db, concurrent.record.id);
    assert.equal(state.row.status, "running");
    assert.equal(state.row.version, 2);
    assert.equal(state.events.filter((event) => event.type === "mission.approved").length, 1);
    assert.equal(state.ledger.length, 1);
    assert.equal(state.nonces.filter((nonce) => nonce.status === "consumed").length, 1);
    assert.equal(state.nonces.length, 1, "the losing concurrent nonce is not left extra");
  } finally {
    db.close();
  }
});

test("M195-NEW-02 saveWithEvent commits the approval decision and its durable event together", async () => {
  const db = fullDb();
  try {
    const { store, engine, ownerVerifier } = setupEngine(db);
    const running = await createWithApproval(store, "msn_m195_same", "running");
    const attestation = sign(ownerVerifier, running.record, running.approval, "approve");
    const approved = await engine.approve({
      missionId: running.record.id, decision: "approve", by: "owner", approvalId: running.approval.id,
      attestation, reason: "same-status approval"
    });
    assert.equal(approved.ok, true, JSON.stringify(approved));
    assert.equal(approved.status, "running");
    const state = snapshot(db, running.record.id);
    assert.equal(state.row.version, 2);
    assert.equal(state.events.length, 1);
    assert.equal(state.events[0].type, "mission.approved");
    const payload = JSON.parse(state.events[0].payload_json);
    assert.equal(payload.approvalId, running.approval.id);
    assert.equal(payload.nonce, attestation.nonce);
    assert.equal(count(db, "habitat_ax_approval_nonces", "mission_id = ? AND status = 'consumed'", [running.record.id]), 1);

    // A second saveWithEvent on the already-approved loaded record must not report success without a
    // newly durable event, and must not advance the version.
    const loadedApproved = await store.get(running.record.id);
    const spurious = await store.saveWithEvent(loadedApproved.record, loadedApproved.version, {
      type: "owner_approval", actor: "owner", reason: "spurious event",
      event: { type: "mission.approved", payload: { by: "owner", approvalId: running.approval.id, nonce: attestation.nonce } }
    });
    assert.equal(spurious.ok, false);
    assert.equal(spurious.event, undefined);
    assert.deepEqual(snapshot(db, running.record.id), state);

    // Event insert failure rolls the metadata update back; no version or approval leak survives.
    const fail = await createWithApproval(store, "msn_m195_same_fail", "running");
    const failSig = sign(ownerVerifier, fail.record, fail.approval, "approve");
    db.exec("CREATE TRIGGER m195_same_event_failure BEFORE INSERT ON habitat_ax_mission_events WHEN NEW.type = 'mission.approved' BEGIN SELECT RAISE(ABORT, 'm195_same_event_failure'); END");
    const refused = await engine.approve({
      missionId: fail.record.id, decision: "approve", by: "owner", approvalId: fail.approval.id,
      attestation: failSig, reason: "injected event failure"
    });
    db.exec("DROP TRIGGER m195_same_event_failure");
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "mission_event_not_durable");
    const unchanged = snapshot(db, fail.record.id);
    assert.equal(unchanged.row.version, 1);
    assert.equal(unchanged.events.length, 0);
    assert.equal(unchanged.nonces.length, 0);
    assert.equal(JSON.parse(unchanged.row.record_json).approvals[0].status, "pending");
  } finally {
    db.close();
  }
});

test("M195-NEW-03 legacy schema generic save cannot mutate approval metadata and runtime fails closed", async () => {
  const db = legacyDb();
  try {
    const query = async (sql, params = []) => execQuery(db, sql, params);
    const store = createMissionRepository({ query, now: () => AT });
    const schema = await store.verifySchema();
    assert.equal(schema.transitionReady, false);
    assert.equal(schema.enforcementReady, false);

    const { record, approval } = await createWithApproval(store, "msn_m195_legacy", "planned");
    const before = snapshot(db, record.id);
    const tampered = { ...record, approvals: [{ ...approval, status: "approved", decision: "approved" }] };
    const saved = await store.save(tampered, 1);
    assert.equal(saved.ok, false);
    assert.equal(saved.code, "mission_transition_schema_unavailable");
    assert.deepEqual(snapshot(db, record.id), before);
    assert.equal(count(db, "habitat_ax_mission_events", "mission_id = ?", [record.id]), 0);

    const engine = setupEngine(db, { query }).engine;
    const workforce = { assign: async () => ({ ok: false }), agents: () => [], agent: () => null };
    const runtime = createMissionRuntime({
      env: { HABITAT_MISSIONS_ENABLED: "true", CLOUDFLARE_ACCOUNT_ID: "a", HABITAT_D1_DATABASE_ID: "d", HABITAT_D1_API_TOKEN: "t" },
      query, repository: store, service: { engine, store, workforce }, controls: runningControls(),
      now: () => AT, log: quiet
    });
    const initialized = await runtime.initialize();
    assert.equal(initialized.state, "schema_incomplete");
    assert.equal(initialized.initialized, false);
    const intake = await runtime.intake({ objective: "legacy schema blocked", acceptanceCriteria: ["x"] });
    assert.equal(intake.ok, false);
    assert.equal(intake.code, "missions_schema_incomplete");
    assert.deepEqual(snapshot(db, record.id), before);
  } finally {
    db.close();
  }
});

test("M195-NEW-04 revocation event is atomic, replay is a no-op, and concurrent revocation mutates once", async () => {
  const db = fullDb();
  try {
    const { store, engine } = setupEngine(db);
    const { record, approval } = await createWithApproval(store, "msn_m195_revoke", "approval_required");
    db.exec("CREATE TRIGGER m195_revoke_event_failure BEFORE INSERT ON habitat_ax_mission_events WHEN NEW.type = 'mission.approval_revoked' BEGIN SELECT RAISE(ABORT, 'm195_revoke_event_failure'); END");
    const failed = await engine.revoke({
      missionId: record.id, approvalId: approval.id, reason: "owner revoked", ownerDevice: OWNER_DEVICE
    });
    db.exec("DROP TRIGGER m195_revoke_event_failure");
    assert.equal(failed.ok, false);
    const unchanged = snapshot(db, record.id);
    assert.equal(unchanged.row.version, 1);
    assert.equal(unchanged.events.length, 0);
    assert.equal(JSON.parse(unchanged.row.record_json).approvals[0].status, "pending");

    const revoked = await engine.revoke({
      missionId: record.id, approvalId: approval.id, reason: "owner revoked", ownerDevice: OWNER_DEVICE
    });
    assert.equal(revoked.ok, true, JSON.stringify(revoked));
    const after = snapshot(db, record.id);
    assert.equal(after.row.version, 2);
    assert.equal(after.events.filter((event) => event.type === "mission.approval_revoked").length, 1);
    const savedApproval = JSON.parse(after.row.record_json).approvals[0];
    assert.equal(savedApproval.status, "revoked");
    assert.equal(savedApproval.decision, "revoked");
    assert.equal(savedApproval.revokedBy, "owner:owner-1");

    const replay = await engine.revoke({
      missionId: record.id, approvalId: approval.id, reason: "owner revoked again", ownerDevice: OWNER_DEVICE
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.replay, true);
    assert.equal(replay.alreadyRevoked[0], approval.id);
    assert.deepEqual(snapshot(db, record.id), after, "replayed revocation did not revive or emit");

    const concurrent = await createWithApproval(store, "msn_m195_revoke_race", "approval_required");
    const results = await Promise.all([0, 1].map(() => engine.revoke({
      missionId: concurrent.record.id, approvalId: concurrent.approval.id,
      reason: "concurrent revoke", ownerDevice: OWNER_DEVICE
    })));
    assert.equal(results.filter((result) => result.ok && !result.replay).length, 1, JSON.stringify(results));
    const raceState = snapshot(db, concurrent.record.id);
    assert.equal(raceState.row.version, 2);
    assert.equal(raceState.events.filter((event) => event.type === "mission.approval_revoked").length, 1);
    assert.equal(JSON.parse(raceState.row.record_json).approvals[0].status, "revoked");

    // Revoked approval cannot be approved, downgraded or re-upgraded later.
    const laterSig = sign(setupEngine(db).ownerVerifier, JSON.parse(after.row.record_json),
      JSON.parse(after.row.record_json).approvals[0], "approve");
    const afterRevoke = await setupEngine(db).engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: laterSig, reason: "revival attempt"
    });
    assert.equal(afterRevoke.ok, false);
    assert.deepEqual(snapshot(db, record.id), after);
  } finally {
    db.close();
  }
});

test("M195-NEW-05 uncertain commit keeps the nonce spent, reconciles explicitly, and never duplicates retries", async () => {
  const db = fullDb();
  // Case A: the UPDATE commits, then transport fails and read-back is unavailable.
  {
    let committed = false;
    const query = async (sql, params = []) => {
      const text = String(sql).trim().toUpperCase();
      if (committed && text.startsWith("SELECT")) throw new Error("m195_read_unavailable");
      if (text.startsWith("UPDATE HABITAT_AX_MISSIONS")) {
        const result = execQuery(db, sql, params);
        committed = true;
        throw new Error("m195_transport_lost_after_commit");
      }
      return execQuery(db, sql, params);
    };
    try {
      const store = createMissionRepository({ query, now: () => AT });
      const ownerVerifier = createOwnerAttestation({ secret: OWNER_SECRET, now: () => NOW });
      const workforce = { assign: async () => ({ ok: false }), agents: () => [], agent: () => null };
      const engine = createMissionEngine({
        controls: runningControls(), store, workforce, ownerVerifier,
        verifyOwnerDevice: async () => true, ownerDeviceIds: [OWNER_DEVICE.deviceId], now: () => AT, log: quiet
      });
      const record = missionRecord("msn_m195_uncertain", "approval_required", { approvals: [approvalRecord()] });
      assert.equal((await store.create(record)).created, true);
      const sig = sign(ownerVerifier, record, record.approvals[0], "approve");
      const result = await engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: record.approvals[0].id,
        attestation: sig, reason: "ambiguous commit"
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, "approval_outcome_uncertain");
      assert.equal(result.uncertain, true);
      assert.equal(result.pending, true);
      assert.ok(result.operationId, "an explicit operation identity is returned for reconciliation");

      const persisted = snapshot(db, record.id);
      assert.equal(persisted.row.status, "running", "the committed write is real");
      assert.equal(persisted.row.version, 2);
      assert.equal(persisted.events.filter((event) => event.type === "mission.approved").length, 1);
      assert.equal(persisted.ledger.length, 1);
      assert.equal(persisted.nonces.length, 1);
      assert.equal(persisted.nonces[0].status, "consumed", "nonce is never released when commit is uncertain");

      const cleanStore = createMissionRepository({ query: async (sql, params = []) => execQuery(db, sql, params), now: () => AT });
      const reconciled = await cleanStore.reconcileApproval({
        missionId: record.id, approvalId: record.approvals[0].id, nonce: sig.nonce, decision: "approve"
      });
      assert.equal(reconciled.ok, true);
      assert.equal(reconciled.committed, true);
      assert.equal(reconciled.status, "approved");
      assert.equal(reconciled.nonceStatus, "consumed");
      assert.deepEqual(reconciled.eventTypes, ["mission.approved"]);

      const clean = setupEngine(db);
      for (const decision of ["approve", "reject"]) {
        const retry = await clean.engine.approve({
          missionId: record.id, decision, by: "owner", approvalId: record.approvals[0].id,
          attestation: sign(clean.ownerVerifier, record, record.approvals[0], decision), reason: "retry after uncertainty"
        });
        assert.equal(retry.ok, false);
        assert.equal(retry.code, "approval_not_required");
      }
      assert.deepEqual(snapshot(db, record.id), persisted, "retry did not duplicate mission, event, ledger or nonce");
    } finally {
      db.close();
    }
  }

  // Case B: UPDATE throws before applying - proven rollback releases the nonce and a fresh retry succeeds once.
  {
    const db2 = fullDb();
    try {
      let failUpdate = true;
      const query = async (sql, params = []) => {
        if (failUpdate && /^\s*UPDATE\s+habitat_ax_missions/i.test(String(sql))) throw new Error("m195_update_never_applied");
        return execQuery(db2, sql, params);
      };
      const { store, engine, ownerVerifier } = setupEngine(db2, { query });
      const { record, approval } = await createWithApproval(store, "msn_m195_rollback", "approval_required");
      const sig = sign(ownerVerifier, record, approval, "approve");
      const failed = await engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
        attestation: sig, reason: "proven rollback"
      });
      assert.equal(failed.ok, false);
      assert.notEqual(failed.code, "approval_outcome_uncertain");
      assert.equal(failed.provenRollback === true || failed.code === "mission_save_failed", true, JSON.stringify(failed));
      const rolled = snapshot(db2, record.id);
      assert.equal(rolled.row.status, "approval_required");
      assert.equal(rolled.row.version, 1);
      assert.equal(rolled.events.length, 0);
      assert.equal(rolled.ledger.length, 0);
      assert.equal(rolled.nonces.filter((nonce) => nonce.status === "consumed").length, 0);
      failUpdate = false;
      const retry = await engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
        attestation: sign(ownerVerifier, record, approval, "approve"), reason: "retry after proven rollback"
      });
      assert.equal(retry.ok, true, JSON.stringify(retry));
      const finalState = snapshot(db2, record.id);
      assert.equal(finalState.row.status, "running");
      assert.equal(finalState.row.version, 2);
      assert.equal(finalState.events.filter((event) => event.type === "mission.approved").length, 1);
      assert.equal(finalState.nonces.filter((nonce) => nonce.status === "consumed").length, 1);
    } finally {
      db2.close();
    }
  }
});

test("M195-NEW-06 generic saves and SQL cannot alter approval metadata; stale nonces cannot authorize transitions", async () => {
  const db = fullDb();
  try {
    const { store, engine, ownerVerifier } = setupEngine(db);
    const { record, approval } = await createWithApproval(store, "msn_m195_generic", "approval_required");
    const loaded = await store.get(record.id);
    const before = snapshot(db, record.id);
    for (const mutation of [
      { ...approval, status: "approved", decision: "approved" },
      { ...approval, status: "rejected", decision: "rejected" },
      { ...approval, status: "revoked", decision: "revoked" },
      { ...approval, signed: { nonce: "forged-generic-save", mac: "x" } }
    ]) {
      const saved = await store.save({ ...loaded.record, approvals: [mutation] }, loaded.version);
      assert.equal(saved.ok, false);
      assert.equal(saved.code, "mission_approval_event_authorization_required");
      assert.deepEqual(snapshot(db, record.id), before);
    }
    assert.throws(() => db.prepare(
      "UPDATE habitat_ax_missions SET version = version + 1, record_json = json_set(record_json, '$.version', version + 1, '$.approvals[0].status', 'approved') WHERE id = ?"
    ).run(record.id), /mission_approval_transition_denied|mission_approval_event_authorization_required/);
    assert.deepEqual(snapshot(db, record.id), before);

    // O-02: no initial completed/rejected mission or pre-decided approval can be created.
    for (const status of ["completed", "rejected"]) {
      const denied = await store.create(missionRecord("msn_m195_terminal_" + status, status));
      assert.equal(denied.created, false);
      assert.equal(denied.code, "mission_initial_status_not_allowed");
    }
    const preDecided = missionRecord("msn_m195_predecided", "planned", {
      approvals: [{ ...approvalRecord(), status: "approved", decision: "approved" }]
    });
    const deniedApproval = await store.create(preDecided);
    assert.equal(deniedApproval.created, false);
    assert.equal(deniedApproval.code, "mission_initial_approval_not_pending");

    // Approve once, then attempt downgrade/re-upgrade.
    const sig = sign(ownerVerifier, loaded.record, loaded.record.approvals[0], "approve");
    const approved = await engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "owner approved"
    });
    assert.equal(approved.ok, true, JSON.stringify(approved));
    const approvedLoaded = await store.get(record.id);
    const approvedSnapshot = snapshot(db, record.id);
    const downgrade = await store.saveWithEvent({
      ...approvedLoaded.record,
      approvals: [{ ...approvedLoaded.record.approvals[0], status: "pending", decision: null }]
    }, approvedLoaded.version, { event: { type: "mission.approved", payload: { approvalId: approval.id, nonce: sig.nonce } } });
    assert.equal(downgrade.ok, false);
    assert.match(downgrade.code, /mission_approval_transition_denied|mission_approval_event_invalid/);
    assert.deepEqual(snapshot(db, record.id), approvedSnapshot);

    // The consumed nonce belongs to this mission+approval and cannot authorize another mission.
    const second = await createWithApproval(store, "msn_m195_nonce_reuse", "approval_required");
    const forgedApproval = {
      ...second.approval, status: "approved", decision: "approved", decidedAt: AT, decidedBy: "owner", grantedAt: AT,
      signed: { v: 1, keyId: "k", issuedAt: AT, nonce: sig.nonce, mac: "x", statement: "reused" }
    };
    const reuse = await store.transition({ ...second.record, status: "running", approvals: [forgedApproval] }, 1, {
      type: "owner_approval", actor: "owner", reason: "reuse consumed nonce",
      authority: { kind: "owner_attestation", verified: true, actor: "owner", nonce: sig.nonce, approvalId: second.approval.id },
      evidence: { approvalId: second.approval.id, decision: "approve", nonce: sig.nonce },
      event: { type: "mission.approved", payload: { by: "owner", approvalId: second.approval.id, nonce: sig.nonce } }
    });
    assert.equal(reuse.ok, false);
    assert.equal(reuse.code, "mission_approval_event_authorization_required");
    assert.equal(reuse.detail, "consumed_nonce_required");
    assert.equal(snapshot(db, second.record.id).row.status, "approval_required");
    assert.equal(snapshot(db, second.record.id).events.length, 0);

    const runningReuse = await createWithApproval(store, "msn_m195_nonce_reuse_meta", "running");
    const metaReuse = await store.saveWithEvent({
      ...runningReuse.record,
      approvals: [{ ...forgedApproval, id: runningReuse.approval.id }]
    }, 1, {
      event: { type: "mission.approved", payload: { by: "owner", approvalId: runningReuse.approval.id, nonce: sig.nonce } }
    });
    assert.equal(metaReuse.ok, false);
    assert.equal(metaReuse.code, "mission_approval_event_authorization_required");
    assert.equal(metaReuse.detail, "consumed_nonce_required");
    assert.equal(snapshot(db, runningReuse.record.id).events.length, 0);
  } finally {
    db.close();
  }
});

test("M195-NEW-07 intake and planned event are atomic through a durable outbox with idempotent retries", async () => {
  const db = fullDb();
  try {
    const query = async (sql, params = []) => execQuery(db, sql, params);
    const store = createMissionRepository({ query, now: () => AT });
    const record = missionRecord("msn_m195_intake", "planned", { approvals: [] });
    const event = { type: "mission.planned", payload: { tasks: 1, milestones: 1, approvals: 0 } };

    db.exec("CREATE TRIGGER m195_planned_event_failure BEFORE INSERT ON habitat_ax_mission_events WHEN NEW.type = 'mission.planned' BEGIN SELECT RAISE(ABORT, 'm195_planned_event_failure'); END");
    const failed = await store.createIntake(record, { event });
    db.exec("DROP TRIGGER m195_planned_event_failure");
    assert.equal(failed.created, false);
    assert.equal(failed.provenRollback, true, JSON.stringify(failed));
    assert.equal(count(db, "habitat_ax_missions", "id = ?", [record.id]), 0, "mission insert rolled back with the event failure");
    assert.equal(count(db, "habitat_ax_mission_events", "mission_id = ?", [record.id]), 0);
    const outbox = db.prepare("SELECT state FROM habitat_ax_mission_outbox WHERE mission_id = ? AND event_type = 'mission.planned'").get(record.id);
    assert.equal(outbox.state, "pending", "durable outbox row remains for deterministic retry");

    const retried = await store.createIntake(record, { event });
    assert.equal(retried.created, true, JSON.stringify(retried));
    assert.equal(count(db, "habitat_ax_missions", "id = ?", [record.id]), 1);
    assert.equal(count(db, "habitat_ax_mission_events", "mission_id = ? AND type = 'mission.planned'", [record.id]), 1);
    assert.equal(db.prepare("SELECT state FROM habitat_ax_mission_outbox WHERE mission_id = ? AND event_type = 'mission.planned'").get(record.id).state, "emitted");

    const replay = await store.createIntake(record, { event });
    assert.equal(replay.created, false);
    assert.equal(replay.replay, true);
    assert.equal(count(db, "habitat_ax_missions", "id = ?", [record.id]), 1);
    assert.equal(count(db, "habitat_ax_mission_events", "mission_id = ? AND type = 'mission.planned'", [record.id]), 1);

    const { engine } = setupEngine(db, { query });
    const spec = {
      project: "habitat", objective: "Verify durable intake idempotency", acceptanceCriteria: ["One mission and one planned event"],
      tasks: [{ id: "t1", title: "Inspect", requires: ["engineering"], criteria: [0] }]
    };
    const first = await engine.intake(spec, { idempotencyKey: "m195-intake-idem" });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.replay, false);
    const second = await engine.intake(spec, { idempotencyKey: "m195-intake-idem" });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.replay, true);
    assert.equal(second.missionId, first.missionId);
    assert.equal(count(db, "habitat_ax_missions", "id = ?", [first.missionId]), 1);
    assert.equal(count(db, "habitat_ax_mission_events", "mission_id = ? AND type = 'mission.planned'", [first.missionId]), 1);
  } finally {
    db.close();
  }
});
