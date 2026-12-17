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
import { forceMissionStatus } from "./helpers/mission-transition-fixture.mjs";
import {
  MISSION_STATUSES, ACTIVE_MISSION_STATES, activeMissionStatusSqlList, isActiveMissionStatus,
  isCanonicalMissionStatus, validateExpectedVersion, validateMissionTransition, MAX_MISSION_VERSION
} from "../ax-mission-transition-policy.mjs";
import { reconcilePreparedTasks } from "../ax-task-deliveries.mjs";
import { RECOVERY_ALLOWED_MISSION_STATES } from "../ax-task-recovery.mjs";
import { MISSION_PASS_DEFAULTS } from "../ax-scheduler-missions.mjs";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const AT = new Date(NOW).toISOString();
const quiet = { log() {}, warn() {}, error() {} };
const OWNER_SECRET = "m193-owner-attestation-secret-0123456789";
const ALL_MIGRATIONS = readdirSync(new URL("../migrations/", import.meta.url))
  .filter((name) => name.endsWith(".sql")).sort();
const MIGRATION_0042 = readFileSync(new URL("../migrations/0042_ax_mission_transition_security.sql", import.meta.url), "utf8");
const MIGRATION_0043 = readFileSync(new URL("../migrations/0043_ax_approval_lifecycle_integrity.sql", import.meta.url), "utf8");
const MIGRATION_0044 = readFileSync(new URL("../migrations/0044_ax_approval_recovery_event_integrity.sql", import.meta.url), "utf8");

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

function fullDb() {
  return makeDb(ALL_MIGRATIONS);
}

function legacyDb() {
  return makeDb(ALL_MIGRATIONS.filter((name) => !name.startsWith("0042") && !name.startsWith("0043") && !name.startsWith("0044")));
}

function applyTransitionMigrations(db) {
  db.exec(MIGRATION_0042);
  db.exec(MIGRATION_0043);
  db.exec(MIGRATION_0044);
}

function missionRecord(id, status = "planned", {
  approvals = [], tasks = undefined, version = 1
} = {}) {
  return {
    id, project: "habitat", objective: "Mission 193 regression probe", status, version,
    createdAt: AT, updatedAt: AT, approvals,
    acceptanceCriteria: [{ statement: "The invariant holds." }],
    tasks: tasks || [{
      id: "delivery", title: "Delivery", external: true, status: "pending", criteria: [0],
      dependsOn: [], approvalRequired: false, evidence: [], verificationEvidence: []
    }]
  };
}

function taskRecord(id = "msn_m193", status = "running", version = 1) {
  return missionRecord(id, status, { version });
}

function approvalTask() {
  return {
    id: "delivery", title: "Deploy release 9.0.0", action: "deploy release 9.0.0", target: "production",
    params: { region: "iad", replicas: 2 }, status: "pending", criteria: [0], dependsOn: [],
    approvalRequired: true, external: false, evidence: [], verificationEvidence: []
  };
}

function approvalRecord(id = "apr_m193", taskId = "delivery") {
  return {
    id, taskId, status: "pending", action: "deploy release 9.0.0", target: "production",
    params: { region: "iad", replicas: 2 }, expiresAt: new Date(NOW + 10 * 60_000).toISOString()
  };
}

function snapshot(db, id) {
  const hasLedger = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'habitat_ax_mission_transitions'").get());
  return {
    row: db.prepare("SELECT status, version, record_json FROM habitat_ax_missions WHERE id = ?").get(id) || null,
    events: db.prepare("SELECT type, payload_json FROM habitat_ax_mission_events WHERE mission_id = ? ORDER BY seq").all(id),
    ledger: hasLedger
      ? db.prepare("SELECT transition_id, from_status, to_status, expected_version, transition_type, consumed_at FROM habitat_ax_mission_transitions WHERE mission_id = ? ORDER BY expected_version").all(id)
      : [],
    nonces: db.prepare("SELECT nonce, approval_id, status, decision FROM habitat_ax_approval_nonces WHERE mission_id = ? ORDER BY nonce").all(id)
  };
}

function rowOf(db, id) {
  return db.prepare("SELECT status, version FROM habitat_ax_missions WHERE id = ?").get(id) || null;
}

function countOf(db, table, where, params) {
  return Number(db.prepare("SELECT COUNT(*) AS n FROM " + table + " WHERE " + where).get(...params).n);
}

function setupEngine(db, owner = false) {
  const query = async (sql, params = []) => execQuery(db, sql, params);
  const store = createMissionRepository({ query, now: () => AT });
  const ownerVerifier = owner ? createOwnerAttestation({ secret: OWNER_SECRET, now: () => NOW }) : null;
  const workforce = { assign: async () => ({ ok: false }), agents: () => [], agent: () => null };
  const engine = createMissionEngine({
    controls: runningControls(), store, workforce, ...(ownerVerifier ? { ownerVerifier } : {}),
    now: () => AT, log: quiet
  });
  return { query, store, engine, ownerVerifier };
}

function runtimeFor(db, store, engine, query) {
  const workforce = { assign: async () => ({ ok: false }), agents: () => [], agent: () => null };
  return createMissionRuntime({
    env: { HABITAT_MISSIONS_ENABLED: "true", CLOUDFLARE_ACCOUNT_ID: "a", HABITAT_D1_DATABASE_ID: "d", HABITAT_D1_API_TOKEN: "t" },
    query, repository: store, service: { engine, store, workforce }, controls: runningControls(),
    now: () => AT, log: quiet
  });
}

test("M193-F01 legacy schema fails closed for runtime and transitions, and upgrade makes completion atomic", async () => {
  const db = legacyDb();
  try {
    assert.equal(ALL_MIGRATIONS.some((name) => name.startsWith("0042")), true);
    const query = async (sql, params = []) => execQuery(db, sql, params);
    const store = createMissionRepository({ query, now: () => AT });
    const schema = await store.verifySchema();
    assert.equal(schema.ok, false);
    assert.equal(schema.transitionReady, false);
    assert.equal(schema.transitionTriggersReady, false);
    assert.equal(schema.enforcementReady, false);
    assert.ok(schema.transitionMissing.some((item) => item === "table:habitat_ax_mission_transitions"));
    assert.ok(schema.transitionMissing.some((item) => item.startsWith("trigger:")));

    const record = missionRecord("msn_m193_legacy");
    assert.equal((await store.create(record)).created, true);
    const before = snapshot(db, record.id);
    const start = await store.transition({ ...record, status: "running" }, 1, {
      type: "execute", actor: "m193", reason: "legacy_start", evidence: { probe: true }
    });
    assert.equal(start.ok, false);
    assert.equal(start.code, "mission_transition_schema_unavailable");
    assert.deepEqual(snapshot(db, record.id), before);

    db.exec("CREATE TRIGGER m193_legacy_event_failure BEFORE INSERT ON habitat_ax_mission_events WHEN NEW.type = 'mission.completed' BEGIN SELECT RAISE(ABORT, 'm193_injected_event_failure'); END");
    const complete = await store.transition({ ...record, status: "completed" }, 1, {
      type: "external_outcome", actor: "m193", reason: "legacy_complete", evidence: { proof: true },
      event: { type: "mission.completed", payload: { probe: true } }
    });
    assert.equal(complete.ok, false);
    assert.equal(complete.code, "mission_transition_schema_unavailable");
    assert.equal(rowOf(db, record.id).status, "planned");
    assert.equal(rowOf(db, record.id).version, 1);
    assert.equal(countOf(db, "habitat_ax_mission_events", "mission_id = ?", [record.id]), 0);
    db.exec("DROP TRIGGER m193_legacy_event_failure");

    const engine = setupEngine(db).engine;
    const runtime = runtimeFor(db, store, engine, query);
    const initialized = await runtime.initialize();
    assert.notEqual(initialized.state, "initialized");
    assert.equal(initialized.state, "schema_incomplete");
    assert.equal(initialized.initialized, false);
    assert.equal(initialized.migration.ready, false);
    assert.match(initialized.lastError, /^transition_missing:/);
    const intake = await runtime.intake({ objective: "legacy blocked", acceptanceCriteria: ["x"] });
    assert.equal(intake.ok, false);
    assert.equal(intake.code, "missions_schema_incomplete");
    assert.equal(rowOf(db, record.id).status, "planned");

    // Upgrade from the 41-migration schema by applying the real 0042 and 0043 SQL, then verify atomic completion.
    applyTransitionMigrations(db);
    const upgraded = createMissionRepository({ query, now: () => AT });
    const upgradedSchema = await upgraded.verifySchema();
    assert.equal(upgradedSchema.ok, true);
    assert.equal(upgradedSchema.transitionReady, true);
    assert.equal(upgradedSchema.transitionTriggersReady, true);
    assert.equal(upgradedSchema.enforcementReady, true);
    assert.deepEqual(upgradedSchema.transitionMissing, []);
    const started = await upgraded.transition({ ...record, status: "running" }, 1, {
      type: "execute", actor: "m193", reason: "upgraded_start", evidence: { probe: true }
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(rowOf(db, record.id).version, 2);
    db.exec("CREATE TRIGGER m193_upgraded_event_failure BEFORE INSERT ON habitat_ax_mission_events WHEN NEW.type = 'mission.completed' BEGIN SELECT RAISE(ABORT, 'm193_completion_event_failure'); END");
    const blocked = await upgraded.transition({ ...started.record, status: "completed" }, 2, {
      type: "external_outcome", actor: "m193", reason: "upgraded_complete", evidence: { proof: true },
      event: { type: "mission.completed", payload: { probe: true } }
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "mission_completion_event_not_durable");
    assert.equal(rowOf(db, record.id).status, "running");
    assert.equal(rowOf(db, record.id).version, 2);
    assert.equal(countOf(db, "habitat_ax_mission_events", "mission_id = ?", [record.id]), 0);
    const pending = db.prepare("SELECT expected_version, consumed_at FROM habitat_ax_mission_transitions WHERE mission_id = ? AND expected_version = 2").get(record.id);
    assert.equal(pending.consumed_at, null);
    db.exec("DROP TRIGGER m193_upgraded_event_failure");
    const retried = await upgraded.transition({ ...started.record, status: "completed" }, 2, {
      type: "external_outcome", actor: "m193", reason: "upgraded_complete", evidence: { proof: true },
      event: { type: "mission.completed", payload: { probe: true } }
    });
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(rowOf(db, record.id).status, "completed");
    assert.equal(rowOf(db, record.id).version, 3);
    assert.equal(countOf(db, "habitat_ax_mission_events", "mission_id = ? AND type = 'mission.completed'", [record.id]), 1);
  } finally {
    db.close();
  }
});

test("M193-F01 partial migration, weak trigger capability, rollback and idempotency fail closed", async () => {
  const db = fullDb();
  try {
    const query = async (sql, params = []) => execQuery(db, sql, params);
    const store = createMissionRepository({ query, now: () => AT });
    const record = missionRecord("msn_m193_partial");
    await store.create(record);
    // Re-applying the real 0042, 0043 and 0044 migrations is idempotent and keeps all eleven hardened guards.
    assert.doesNotThrow(() => db.exec(MIGRATION_0042));
    assert.doesNotThrow(() => db.exec(MIGRATION_0043));
    assert.doesNotThrow(() => db.exec(MIGRATION_0044));
    assert.doesNotThrow(() => db.exec(MIGRATION_0042));
    assert.doesNotThrow(() => db.exec(MIGRATION_0043));
    assert.doesNotThrow(() => db.exec(MIGRATION_0044));
    const schema = await store.verifySchema();
    assert.equal(schema.ok, true);
    assert.equal(countOf(db, "sqlite_master", "type = 'trigger' AND tbl_name IN ('habitat_ax_missions','habitat_ax_mission_transitions')", []), 11);

    // Partially applied migration: one required trigger missing.
    db.exec("DROP TRIGGER habitat_ax_missions_transition_audit");
    const partialStore = createMissionRepository({ query, now: () => AT });
    const partialSchema = await partialStore.verifySchema();
    assert.equal(partialSchema.ok, false);
    assert.equal(partialSchema.transitionTriggersReady, false);
    assert.ok(partialSchema.transitionMissing.includes("trigger:habitat_ax_missions_transition_audit"));
    const before = snapshot(db, record.id);
    const refused = await partialStore.transition({ ...record, status: "running" }, 1, {
      type: "execute", actor: "m193", reason: "partial_schema"
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "mission_transition_schema_unavailable");
    assert.deepEqual(snapshot(db, record.id), before);

    // Same trigger name with weakened SQL cannot satisfy the capability check.
    applyTransitionMigrations(db);
    db.exec("DROP TRIGGER habitat_ax_missions_delete_guard");
    db.exec("CREATE TRIGGER habitat_ax_missions_delete_guard BEFORE DELETE ON habitat_ax_missions BEGIN SELECT RAISE(IGNORE); END");
    const weakStore = createMissionRepository({ query, now: () => AT });
    const weakSchema = await weakStore.verifySchema();
    assert.equal(weakSchema.ok, false);
    assert.equal(weakSchema.transitionTriggersReady, false);
    assert.ok(weakSchema.transitionMissing.includes("capability:habitat_ax_missions_delete_guard:mission_delete_forbidden"));
    const weakRefused = await weakStore.transition({ ...record, status: "running" }, 1, {
      type: "execute", actor: "m193", reason: "weak_trigger"
    });
    assert.equal(weakRefused.ok, false);
    assert.equal(weakRefused.code, "mission_transition_schema_unavailable");
    assert.deepEqual(snapshot(db, record.id), before);
  } finally {
    db.close();
  }

  const rollbackDb = fullDb();
  try {
    const query = async (sql, params = []) => execQuery(rollbackDb, sql, params);
    const store = createMissionRepository({ query, now: () => AT });
    const record = missionRecord("msn_m193_rollback");
    await store.create(record);
    const running = await store.transition({ ...record, status: "running" }, 1, {
      type: "execute", actor: "m193", reason: "before_rollback", event: { type: "m193.started", payload: { probe: true } }
    });
    assert.equal(running.ok, true);
    const kept = snapshot(rollbackDb, record.id);
    const rollbackStatements = [
      "DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_audit",
      "DROP TRIGGER IF EXISTS habitat_ax_missions_delete_guard",
      "DROP TRIGGER IF EXISTS habitat_ax_mission_transitions_insert_guard",
      "DROP TRIGGER IF EXISTS habitat_ax_missions_transition_audit",
      "DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_guard",
      "DROP TRIGGER IF EXISTS habitat_ax_missions_transition_guard",
      "DROP TRIGGER IF EXISTS habitat_ax_missions_insert_guard",
      "DROP TRIGGER IF EXISTS habitat_ax_mission_transitions_delete_guard",
      "DROP TRIGGER IF EXISTS habitat_ax_mission_transitions_update_guard",
      "DROP TRIGGER IF EXISTS habitat_ax_missions_approval_ids_insert",
      "DROP TRIGGER IF EXISTS habitat_ax_missions_approval_ids_update",
      "DROP TRIGGER IF EXISTS habitat_ax_mission_approval_ids_insert_guard",
      "DROP TRIGGER IF EXISTS habitat_ax_mission_intake_outbox_insert_guard",
      "DROP TRIGGER IF EXISTS habitat_ax_mission_intake_outbox_update_guard",
      "DROP TRIGGER IF EXISTS habitat_ax_mission_intake_outbox_delete_guard",
      "DROP TRIGGER IF EXISTS habitat_ax_mission_outbox_mirror_insert",
      "DROP TRIGGER IF EXISTS habitat_ax_mission_outbox_mirror_update",
      "DROP TRIGGER IF EXISTS habitat_ax_mission_outbox_mirror_delete",
      "DROP INDEX IF EXISTS habitat_ax_mission_intake_outbox_mission",
      "DROP TABLE IF EXISTS habitat_ax_mission_intake_outbox",
      "DROP TABLE IF EXISTS habitat_ax_mission_approval_ids",
      "DROP INDEX IF EXISTS habitat_ax_mission_outbox_mission",
      "DROP TABLE IF EXISTS habitat_ax_mission_outbox",
      "DROP INDEX IF EXISTS habitat_ax_mission_transitions_status",
      "DROP TABLE IF EXISTS habitat_ax_mission_transitions"
    ];
    for (const sql of rollbackStatements) rollbackDb.exec(sql);
    assert.equal(countOf(rollbackDb, "sqlite_master", "type = 'trigger' AND tbl_name IN ('habitat_ax_missions','habitat_ax_mission_transitions')", []), 0);
    assert.equal(rollbackDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'habitat_ax_mission_transitions'").get() || null, null);
    assert.equal(rowOf(rollbackDb, record.id).status, "running");
    assert.equal(kept.events.length, 1);
    assert.equal(countOf(rollbackDb, "habitat_ax_mission_events", "mission_id = ?", [record.id]), 1);
    const rolledStore = createMissionRepository({ query, now: () => AT });
    const rolledSchema = await rolledStore.verifySchema();
    assert.equal(rolledSchema.ok, false);
    assert.equal(rolledSchema.transitionReady, false);
    const afterRollback = await rolledStore.transition({ ...running.record, status: "completed" }, 2, {
      type: "external_outcome", actor: "m193", reason: "after_rollback",
      event: { type: "mission.completed", payload: { probe: true } }
    });
    assert.equal(afterRollback.ok, false);
    assert.equal(afterRollback.code, "mission_transition_schema_unavailable");
    assert.equal(rowOf(rollbackDb, record.id).status, "running");
    assert.equal(rowOf(rollbackDb, record.id).version, 2);

    applyTransitionMigrations(rollbackDb);
    const reapplied = createMissionRepository({ query, now: () => AT });
    const reappliedSchema = await reapplied.verifySchema();
    assert.equal(reappliedSchema.ok, true);
    assert.equal(reappliedSchema.transitionTriggersReady, true);
    assert.equal(rowOf(rollbackDb, record.id).status, "running");
    const completed = await reapplied.transition({ ...running.record, status: "completed" }, 2, {
      type: "external_outcome", actor: "m193", reason: "after_reapply",
      event: { type: "mission.completed", payload: { probe: true } }
    });
    assert.equal(completed.ok, true, JSON.stringify(completed));
    assert.equal(rowOf(rollbackDb, record.id).status, "completed");
    assert.equal(countOf(rollbackDb, "habitat_ax_mission_events", "mission_id = ? AND type = 'mission.completed'", [record.id]), 1);
  } finally {
    rollbackDb.close();
  }
});

test("M193-F02 REPLACE, DELETE, identity, orphan ledger and consumed audit rows are blocked", async () => {
  const db = fullDb();
  try {
    const query = async (sql, params = []) => execQuery(db, sql, params);
    const store = createMissionRepository({ query, now: () => AT });
    const record = missionRecord("msn_m193_sql");
    await store.create(record);
    const blocked = await store.transition({ ...record, status: "blocked" }, 1, {
      type: "execute", actor: "m193", reason: "block_fixture"
    });
    assert.equal(blocked.ok, true);
    const before = snapshot(db, record.id);
    const replacement = { ...record, status: "completed", version: 3 };

    assert.throws(() => db.prepare(
      "UPDATE habitat_ax_missions SET status = 'completed', version = 3, record_json = json_set(record_json, '$.status', 'completed', '$.version', 3) WHERE id = ?"
    ).run(record.id), /mission_transition_denied/);

    assert.throws(() => db.prepare(
      "INSERT OR REPLACE INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', 'completed', 3, ?, ?, ?)"
    ).run(record.id, JSON.stringify(replacement), AT, AT), /mission_identity_conflict/);

    assert.throws(() => db.prepare("DELETE FROM habitat_ax_missions WHERE id = ?").run(record.id), /mission_delete_forbidden/);
    assert.throws(() => {
      db.prepare("DELETE FROM habitat_ax_missions WHERE id = ?").run(record.id);
      db.prepare("INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', 'completed', 3, ?, ?, ?)")
        .run(record.id, JSON.stringify(replacement), AT, AT);
    }, /mission_delete_forbidden/);

    assert.throws(() => db.prepare(
      "UPDATE habitat_ax_missions SET id = 'msn_other', record_json = json_set(record_json, '$.id', 'msn_other') WHERE id = ?"
    ).run(record.id), /mission_identity_immutable/);
    assert.throws(() => db.prepare(
      "UPDATE habitat_ax_missions SET id = 'msn_other', status = 'completed', version = 3, record_json = json_set(record_json, '$.id', 'msn_other', '$.status', 'completed', '$.version', 3) WHERE id = ?"
    ).run(record.id), /mission_identity_immutable/);

    const ledgerInsert = "INSERT INTO habitat_ax_mission_transitions (transition_id, mission_id, from_status, to_status, expected_version, next_version, transition_type, actor, authority_json, reason, evidence_json, event_type, event_payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
    assert.throws(() => db.prepare(ledgerInsert).run(
      "orphan_m193", "msn_missing", "planned", "running", 1, 2, "execute", "sql", "{}", "orphan", "{}", null, null, AT
    ), /mission_transition_mission_mismatch/);
    assert.throws(() => db.prepare(ledgerInsert).run(
      "mismatch_m193", record.id, "planned", "running", 1, 2, "execute", "sql", "{}", "mismatch", "{}", null, null, AT
    ), /mission_transition_mission_mismatch/);
    assert.throws(() => db.prepare(ledgerInsert.replace(", created_at)", ", consumed_at, created_at)").replace("VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")).run(
      "consumed_m193", record.id, "blocked", "running", 2, 3, "execute", "sql", "{}", "preconsumed", "{}", null, null, AT, AT
    ), /mission_transition_must_be_pending/);

    assert.equal(countOf(db, "habitat_ax_mission_transitions", "mission_id = ?", [record.id]), before.ledger.length);
    assert.throws(() => db.prepare("UPDATE habitat_ax_mission_transitions SET reason = 'tampered' WHERE mission_id = ?").run(record.id), /mission_transition_immutable/);
    assert.throws(() => db.prepare("DELETE FROM habitat_ax_mission_transitions WHERE mission_id = ?").run(record.id), /mission_transition_audit_immutable/);
    assert.deepEqual(snapshot(db, record.id), before);

    const fks = db.prepare("PRAGMA foreign_key_list(habitat_ax_mission_transitions)").all();
    assert.ok(fks.some((fk) => fk.table === "habitat_ax_missions" && fk.on_delete === "RESTRICT"), JSON.stringify(fks));

    // Positive control: the normal repository path still writes one consumed ledger row and its event.
    const live = missionRecord("msn_m193_positive");
    await store.create(live);
    const moved = await store.transition({ ...live, status: "running" }, 1, {
      type: "execute", actor: "m193", reason: "positive_control", event: { type: "m193.started", payload: { ok: true } }
    });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.equal(countOf(db, "habitat_ax_mission_transitions", "mission_id = ? AND consumed_at IS NOT NULL", [live.id]), 1);
    assert.equal(countOf(db, "habitat_ax_mission_events", "mission_id = ? AND type = 'm193.started'", [live.id]), 1);
  } finally {
    db.close();
  }
});

test("M193-F03 approved is rejected by policy and every mission status list is canonical", async () => {
  assert.deepEqual([...MISSION_STATUSES].sort(), ["approval_required", "blocked", "completed", "failed", "planned", "rejected", "running", "verification_failed"]);
  assert.deepEqual([...ACTIVE_MISSION_STATES].sort(), ["planned", "running"]);
  assert.equal(isCanonicalMissionStatus("approved"), false);
  assert.equal(isActiveMissionStatus("approved"), false);
  assert.equal(activeMissionStatusSqlList(), "'planned', 'running'");
  assert.deepEqual([...RECOVERY_ALLOWED_MISSION_STATES], [...ACTIVE_MISSION_STATES]);
  assert.equal(RECOVERY_ALLOWED_MISSION_STATES.includes("approved"), false);
  assert.deepEqual([...MISSION_PASS_DEFAULTS.statuses], [...ACTIVE_MISSION_STATES]);

  const recoverySource = readFileSync(new URL("../ax-task-recovery.mjs", import.meta.url), "utf8");
  const gatewaySource = readFileSync(new URL("../ax-gateway.mjs", import.meta.url), "utf8");
  const schedulerSource = readFileSync(new URL("../ax-scheduler-missions.mjs", import.meta.url), "utf8");
  assert.equal(/status IN\s*\(\s*'planned'\s*,\s*'approved'/i.test(recoverySource), false);
  assert.equal(recoverySource.includes('["planned", "approved", "running"]'), false);
  assert.equal(gatewaySource.includes('["planned", "approved", "running"]'), false);
  assert.ok(gatewaySource.includes("isActiveMissionStatus(mission?.status)"));
  assert.ok(schedulerSource.includes("ACTIVE_MISSION_STATES"));

  const db = fullDb();
  try {
    const query = async (sql, params = []) => execQuery(db, sql, params);
    const store = createMissionRepository({ query, now: () => AT });
    const record = missionRecord("msn_m193_approved");
    await store.create(record);
    const before = snapshot(db, record.id);
    const moved = await store.transition({ ...record, status: "approved" }, 1, {
      type: "execute", actor: "m193", reason: "phantom_status"
    });
    assert.equal(moved.ok, false);
    assert.equal(moved.code, "mission_status_invalid");
    const saved = await store.save({ ...record, status: "approved" }, 1);
    assert.equal(saved.ok, false);
    assert.equal(saved.code, "mission_status_invalid");
    assert.deepEqual(snapshot(db, record.id), before);
    assert.throws(() => db.prepare(
      "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES ('msn_phantom', 'habitat', 'approved', 1, ?, ?, ?)"
    ).run(JSON.stringify({ id: "msn_phantom", status: "approved", version: 1 }), AT, AT), /mission_status_invalid/);

    // Delivery reconciliation must not promote a prepared task for a legacy approved row.
    const mission = missionRecord("msn_m193_delivery", "planned", { approvals: [] });
    await store.create(mission);
    db.prepare(
      "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, mission_id, last_error, created_at, updated_at) VALUES ('tsk_m193_prepared', 'github', 'gh-m193-prepared', '1', NULL, 'bridge.probe', 'bridge.probe', 'prepared', 0, ?, NULL, ?, ?)"
    ).run(mission.id, AT, AT);
    forceMissionStatus(db, mission.id, "approved", { at: AT });
    const blocked = await reconcilePreparedTasks({ query, now: () => AT });
    assert.equal(blocked.ok, true, JSON.stringify(blocked));
    assert.deepEqual(blocked.promoted, []);
    assert.equal(db.prepare("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = 'tsk_m193_prepared'").get().state, "prepared");
    forceMissionStatus(db, mission.id, "planned", { at: AT });
    const promoted = await reconcilePreparedTasks({ query, now: () => AT });
    assert.equal(promoted.ok, true, JSON.stringify(promoted));
    assert.deepEqual(promoted.promoted, ["tsk_m193_prepared"]);
    assert.equal(db.prepare("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = 'tsk_m193_prepared'").get().state, "queued");
  } finally {
    db.close();
  }
});

test("M193-F04 strict expected-version validation and database bounds agree", async () => {
  const accepted = [1, 2, 9007199254740990];
  for (const value of accepted) {
    assert.deepEqual(validateExpectedVersion(value), { ok: true, version: value }, "accepted " + String(value));
  }
  assert.equal(MAX_MISSION_VERSION, 9007199254740990);
  const rejected = [
    "", "1", "1.0", " 1 ", "1 ", " 1", "9007199254740992", "1e100", "0x10",
    true, false, null, undefined, 0, -0, -1, 1.5, -1.5, NaN, Infinity, -Infinity,
    Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, 2 ** 53, 1e21, 1e100,
    Number.MAX_VALUE, {}, [], [1]
  ];
  for (const value of rejected) {
    assert.deepEqual(validateExpectedVersion(value), { ok: false, code: "mission_version_invalid" }, "rejected " + String(value));
  }

  const db = fullDb();
  try {
    const query = async (sql, params = []) => execQuery(db, sql, params);
    const store = createMissionRepository({ query, now: () => AT });
    const record = missionRecord("msn_m193_versions");
    await store.create(record);
    const before = snapshot(db, record.id);
    for (const value of rejected) {
      const moved = await store.transition({ ...record, status: "running" }, value, {
        type: "execute", actor: "m193", reason: "strict_version"
      });
      assert.equal(moved.ok, false, "transition rejects " + String(value));
      assert.equal(moved.code, "mission_version_invalid", "transition code " + String(value));
      const saved = await store.save(record, value);
      assert.equal(saved.ok, false, "save rejects " + String(value));
      assert.equal(saved.code, "mission_version_invalid", "save code " + String(value));
    }
    assert.deepEqual(snapshot(db, record.id), before);

    for (const badVersion of [-1, 0, 1.5, 9007199254740992]) {
      assert.throws(() => db.prepare(
        "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', 'planned', ?, '{}', ?, ?)"
      ).run("msn_bad_version_" + String(badVersion), badVersion, AT, AT), /mission_version_invalid/);
    }
    // The persisted row bound is MAX_SAFE_INTEGER; a transition from that bound would overflow and is refused.
    const maxRecord = missionRecord("msn_max_version", "planned", { version: Number.MAX_SAFE_INTEGER });
    db.prepare(
      "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', 'planned', ?, ?, ?, ?)"
    ).run(maxRecord.id, Number.MAX_SAFE_INTEGER, JSON.stringify(maxRecord), AT, AT);
    assert.throws(() => db.prepare(
      "INSERT INTO habitat_ax_mission_transitions (transition_id, mission_id, from_status, to_status, expected_version, next_version, transition_type, actor, authority_json, reason, evidence_json, created_at) VALUES ('max_m193', ?, 'planned', 'running', ?, ?, 'execute', 'sql', '{}', 'bound', '{}', ?)"
    ).run(maxRecord.id, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, AT), /CHECK constraint failed|mission_transition_must_be_pending|mission_version_invalid|expected_version/i);
    assert.equal(countOf(db, "habitat_ax_mission_transitions", "mission_id = ?", [maxRecord.id]), 0);
  } finally {
    db.close();
  }
});

test("M193-F05 same-status transition is a no-op for repeated and concurrent requests", async () => {
  const db = fullDb();
  try {
    const query = async (sql, params = []) => execQuery(db, sql, params);
    const store = createMissionRepository({ query, now: () => AT });
    const record = missionRecord("msn_m193_noop");
    await store.create(record);
    const running = await store.transition({ ...record, status: "running" }, 1, {
      type: "execute", actor: "m193", reason: "start"
    });
    assert.equal(running.ok, true);
    const before = snapshot(db, record.id);
    assert.equal(before.ledger.length, 1);
    assert.equal(before.ledger[0].consumed_at, AT);
    const direct = validateMissionTransition({ type: "execute", from: "running", to: "running", actor: "m193", reason: "same" });
    assert.equal(direct.ok, false);
    assert.equal(direct.code, "mission_transition_noop");
    const options = {
      type: "execute", actor: "m193", reason: "same_status", evidence: { probe: true },
      event: { type: "m193.same_status_event", payload: { probe: true } }
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const same = await store.transition({ ...running.record, status: "running" }, 2, options);
      assert.equal(same.ok, false);
      assert.equal(same.code, "mission_transition_noop");
    }
    const concurrent = await Promise.all(Array.from({ length: 5 }, () =>
      store.transition({ ...running.record, status: "running" }, 2, options)
    ));
    for (const result of concurrent) {
      assert.equal(result.ok, false);
      assert.equal(result.code, "mission_transition_noop");
    }
    assert.deepEqual(snapshot(db, record.id), before);
    assert.equal(countOf(db, "habitat_ax_mission_transitions", "mission_id = ? AND consumed_at IS NULL", [record.id]), 0);
    assert.equal(countOf(db, "habitat_ax_mission_events", "mission_id = ? AND type = 'm193.same_status_event'", [record.id]), 0);
  } finally {
    db.close();
  }
});

test("M193-F06 owner approval event failure rolls back, releases the nonce, retries once and rejects replay", async () => {
  const db = fullDb();
  try {
    const { query, store, engine, ownerVerifier } = setupEngine(db, true);
    const setupApprovalMission = async (id, status, taskId = "delivery") => {
      const approval = approvalRecord("apr_" + id, taskId);
      const record = missionRecord(id, status, { approvals: [approval], tasks: [approvalTask()] });
      const created = await store.create(record);
      assert.equal(created.created, true, JSON.stringify(created));
      return { record, approval };
    };
    const sign = (mission, approval, decision) => ownerVerifier.sign(
      approvalSigningFields({ mission, approval, decision, owner: "owner" })
    ).attestation;

    // Status-changing approval: approval_required -> running.
    const first = await setupApprovalMission("msn_m193_owner", "approval_required");
    const sig = sign(first.record, first.approval, "approve");
    const triggerName = "m193_approval_event_failure";
    db.exec(`CREATE TRIGGER ${triggerName} BEFORE INSERT ON habitat_ax_mission_events WHEN NEW.type = 'mission.approved' BEGIN SELECT RAISE(ABORT, 'm193_injected_approval_event_failure'); END`);
    const failed = await engine.approve({
      missionId: first.record.id, decision: "approve", by: "owner", approvalId: first.approval.id,
      attestation: sig, reason: "owner approved"
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "mission_event_not_durable");
    const afterFailure = snapshot(db, first.record.id);
    assert.equal(afterFailure.row.status, "approval_required");
    assert.equal(JSON.parse(afterFailure.row.record_json).version, 1);
    assert.equal(afterFailure.events.length, 0);
    assert.equal(afterFailure.ledger.length, 0);
    assert.equal(afterFailure.nonces.length, 0);
    assert.equal(JSON.parse(afterFailure.row.record_json).approvals[0].status, "pending");
    db.exec(`DROP TRIGGER ${triggerName}`);
    // The verifier's in-process replay cache refuses the same signed token; a fresh signature
    // (same decision, new nonce) succeeds because the durable nonce row was released.
    const oldReplay = await engine.approve({
      missionId: first.record.id, decision: "approve", by: "owner", approvalId: first.approval.id,
      attestation: sig, reason: "owner approved"
    });
    assert.equal(oldReplay.ok, false);
    assert.equal(oldReplay.code, "owner_attestation_replayed");
    assert.deepEqual(snapshot(db, first.record.id), afterFailure);

    const retrySig = sign(first.record, first.approval, "approve");
    const retried = await engine.approve({
      missionId: first.record.id, decision: "approve", by: "owner", approvalId: first.approval.id,
      attestation: retrySig, reason: "owner approved"
    });
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.status, "running");
    const afterRetry = snapshot(db, first.record.id);
    assert.equal(afterRetry.row.status, "running");
    assert.equal(JSON.parse(afterRetry.row.record_json).version, 2);
    assert.equal(afterRetry.events.filter((event) => event.type === "mission.approved").length, 1);
    assert.equal(afterRetry.ledger.length, 1);
    assert.equal(afterRetry.ledger[0].transition_type, "owner_approval");
    assert.notEqual(afterRetry.ledger[0].consumed_at, null);
    assert.equal(afterRetry.nonces.length, 1);
    assert.equal(afterRetry.nonces[0].status, "consumed");
    assert.equal(JSON.parse(afterRetry.row.record_json).approvals[0].status, "approved");
    const replay = await engine.approve({
      missionId: first.record.id, decision: "approve", by: "owner", approvalId: first.approval.id,
      attestation: retrySig, reason: "owner approved"
    });
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replay, true);
    assert.equal(replay.recovered, true);
    assert.equal(replay.alreadyDecided, true);
    assert.equal(replay.status, "running");
    assert.deepEqual(snapshot(db, first.record.id), afterRetry);

    // Status-changing rejection: approval_required -> rejected with its required event.
    const second = await setupApprovalMission("msn_m193_reject", "approval_required");
    const rejectSig = sign(second.record, second.approval, "reject");
    db.exec("CREATE TRIGGER m193_reject_event_failure BEFORE INSERT ON habitat_ax_mission_events WHEN NEW.type = 'mission.rejected' BEGIN SELECT RAISE(ABORT, 'm193_injected_rejected_event_failure'); END");
    const rejectFailed = await engine.approve({
      missionId: second.record.id, decision: "reject", by: "owner", approvalId: second.approval.id,
      attestation: rejectSig, reason: "owner rejected"
    });
    assert.equal(rejectFailed.ok, false);
    assert.equal(rejectFailed.code, "mission_event_not_durable");
    const rejectBefore = snapshot(db, second.record.id);
    assert.equal(rejectBefore.row.status, "approval_required");
    assert.equal(rejectBefore.events.length, 0);
    assert.equal(rejectBefore.ledger.length, 0);
    assert.equal(rejectBefore.nonces.length, 0);
    db.exec("DROP TRIGGER m193_reject_event_failure");
    const rejectRetrySig = sign(second.record, second.approval, "reject");
    const rejectRetry = await engine.approve({
      missionId: second.record.id, decision: "reject", by: "owner", approvalId: second.approval.id,
      attestation: rejectRetrySig, reason: "owner rejected"
    });
    assert.equal(rejectRetry.ok, true, JSON.stringify(rejectRetry));
    assert.equal(rejectRetry.status, "rejected");
    const rejectAfter = snapshot(db, second.record.id);
    assert.equal(rejectAfter.events.filter((event) => event.type === "mission.rejected").length, 1);
    assert.equal(rejectAfter.ledger.length, 1);
    assert.notEqual(rejectAfter.ledger[0].consumed_at, null);
    assert.equal(rejectAfter.nonces.length, 1);
    assert.equal(rejectAfter.nonces[0].status, "consumed");
    const rejectReplay = await engine.approve({
      missionId: second.record.id, decision: "reject", by: "owner", approvalId: second.approval.id,
      attestation: rejectRetrySig, reason: "owner rejected"
    });
    assert.equal(rejectReplay.ok, true, JSON.stringify(rejectReplay));
    assert.equal(rejectReplay.replay, true);
    assert.equal(rejectReplay.recovered, true);
    assert.equal(rejectReplay.alreadyDecided, true);
    assert.equal(rejectReplay.status, "rejected");
    assert.deepEqual(snapshot(db, second.record.id), rejectAfter);

    // Status-preserving task approval on a running mission uses the atomic metadata+event path.
    const third = await setupApprovalMission("msn_m193_same_owner", "running");
    // A second pending approval keeps the mission running while the first task decision is applied.
    const thirdSig = sign(third.record, third.approval, "approve");
    db.exec("CREATE TRIGGER m193_same_owner_event_failure BEFORE INSERT ON habitat_ax_mission_events WHEN NEW.type = 'mission.approved' BEGIN SELECT RAISE(ABORT, 'm193_injected_same_owner_event_failure'); END");
    const sameFailed = await engine.approve({
      missionId: third.record.id, decision: "approve", by: "owner", approvalId: third.approval.id,
      attestation: thirdSig, reason: "owner approved task"
    });
    assert.equal(sameFailed.ok, false);
    assert.equal(sameFailed.code, "mission_event_not_durable");
    const sameBefore = snapshot(db, third.record.id);
    assert.equal(sameBefore.row.status, "running");
    assert.equal(JSON.parse(sameBefore.row.record_json).version, 1);
    assert.equal(sameBefore.events.length, 0);
    assert.equal(sameBefore.ledger.length, 0);
    assert.equal(sameBefore.nonces.length, 0);
    assert.equal(JSON.parse(sameBefore.row.record_json).approvals[0].status, "pending");
    db.exec("DROP TRIGGER m193_same_owner_event_failure");
    const sameRetrySig = sign(third.record, third.approval, "approve");
    const sameRetry = await engine.approve({
      missionId: third.record.id, decision: "approve", by: "owner", approvalId: third.approval.id,
      attestation: sameRetrySig, reason: "owner approved task"
    });
    assert.equal(sameRetry.ok, true, JSON.stringify(sameRetry));
    assert.equal(sameRetry.status, "running");
    const sameAfter = snapshot(db, third.record.id);
    assert.equal(sameAfter.row.status, "running");
    assert.equal(JSON.parse(sameAfter.row.record_json).version, 2);
    assert.equal(sameAfter.events.filter((event) => event.type === "mission.approved").length, 1);
    assert.equal(sameAfter.ledger.length, 0, "same-status metadata path has no transition ledger row");
    assert.equal(sameAfter.nonces.length, 1);
    assert.equal(sameAfter.nonces[0].status, "consumed");
    assert.equal(JSON.parse(sameAfter.row.record_json).approvals[0].status, "approved");
    const sameReplay = await engine.approve({
      missionId: third.record.id, decision: "approve", by: "owner", approvalId: third.approval.id,
      attestation: sameRetrySig, reason: "owner approved task"
    });
    assert.equal(sameReplay.ok, true, JSON.stringify(sameReplay));
    assert.equal(sameReplay.replay, true);
    assert.equal(sameReplay.recovered, true);
    assert.equal(sameReplay.alreadyDecided, true);
    assert.equal(sameReplay.status, "running");
    assert.deepEqual(snapshot(db, third.record.id), sameAfter);
  } finally {
    db.close();
  }
});

test("M193-F01/F06 ledger insert, mission update, statement failure and stale version leave consistent state", async () => {
  const db = fullDb();
  try {
    const query = async (sql, params = []) => execQuery(db, sql, params);
    const store = createMissionRepository({ query, now: () => AT });
    const record = missionRecord("msn_m193_failures");
    await store.create(record);

    // Ledger insert failure: nothing is written.
    db.exec("CREATE TRIGGER m193_ledger_insert_failure BEFORE INSERT ON habitat_ax_mission_transitions BEGIN SELECT RAISE(ABORT, 'm193_injected_ledger_failure'); END");
    const ledgerFailed = await store.transition({ ...record, status: "running" }, 1, {
      type: "execute", actor: "m193", reason: "ledger_failure"
    });
    assert.equal(ledgerFailed.ok, false);
    assert.equal(ledgerFailed.code, "mission_save_failed");
    assert.match(ledgerFailed.error, /m193_injected_ledger_failure/);
    let state = snapshot(db, record.id);
    assert.equal(state.row.status, "planned");
    assert.equal(JSON.parse(state.row.record_json).version, 1);
    assert.equal(state.events.length, 0);
    assert.equal(state.ledger.length, 0);
    db.exec("DROP TRIGGER m193_ledger_insert_failure");

    // Mission update failure: pending ledger remains for deterministic retry, state is unchanged.
    db.exec("CREATE TRIGGER m193_update_failure BEFORE UPDATE ON habitat_ax_missions BEGIN SELECT RAISE(ABORT, 'm193_injected_update_failure'); END");
    const updateFailed = await store.transition({ ...record, status: "running" }, 1, {
      type: "execute", actor: "m193", reason: "update_failure", event: { type: "m193.started", payload: { retry: true } }
    });
    assert.equal(updateFailed.ok, false);
    assert.equal(updateFailed.code, "mission_save_failed");
    assert.match(updateFailed.error, /m193_injected_update_failure/);
    state = snapshot(db, record.id);
    assert.equal(state.row.status, "planned");
    assert.equal(JSON.parse(state.row.record_json).version, 1);
    assert.equal(state.events.length, 0);
    assert.equal(state.ledger.length, 1);
    assert.equal(state.ledger[0].consumed_at, null);
    db.exec("DROP TRIGGER m193_update_failure");
    const updateRetry = await store.transition({ ...record, status: "running" }, 1, {
      type: "execute", actor: "m193", reason: "update_failure", event: { type: "m193.started", payload: { retry: true } }
    });
    assert.equal(updateRetry.ok, true, JSON.stringify(updateRetry));
    state = snapshot(db, record.id);
    assert.equal(state.row.status, "running");
    assert.equal(JSON.parse(state.row.record_json).version, 2);
    assert.equal(state.events.length, 1);
    assert.equal(state.ledger.length, 1);
    assert.notEqual(state.ledger[0].consumed_at, null);

    // Stale expected version is refused before any write.
    const stale = await store.transition({ ...updateRetry.record, status: "completed" }, 1, {
      type: "external_outcome", actor: "m193", reason: "stale", event: { type: "mission.completed", payload: {} }
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, "mission_conflict");
    assert.deepEqual(snapshot(db, record.id), state);

    // Statement/commit failure boundary: a thrown UPDATE leaves state and pending ledger for retry.
    let failCommit = true;
    const flakyQuery = async (sql, params = []) => {
      if (failCommit && /^\s*UPDATE\s+habitat_ax_missions/i.test(String(sql))) throw new Error("m193_injected_commit_failure");
      return execQuery(db, sql, params);
    };
    const flakyStore = createMissionRepository({ query: flakyQuery, now: () => AT });
    const commitRecord = missionRecord("msn_m193_commit");
    await flakyStore.create(commitRecord);
    const commitFailed = await flakyStore.transition({ ...commitRecord, status: "running" }, 1, {
      type: "execute", actor: "m193", reason: "commit_failure", event: { type: "m193.started", payload: { probe: true } }
    });
    assert.equal(commitFailed.ok, false);
    assert.equal(commitFailed.code, "mission_save_failed");
    assert.match(commitFailed.error, /m193_injected_commit_failure/);
    let commitState = snapshot(db, commitRecord.id);
    assert.equal(commitState.row.status, "planned");
    assert.equal(commitState.events.length, 0);
    assert.equal(commitState.ledger.length, 1);
    assert.equal(commitState.ledger[0].consumed_at, null);
    failCommit = false;
    const commitRetry = await flakyStore.transition({ ...commitRecord, status: "running" }, 1, {
      type: "execute", actor: "m193", reason: "commit_failure", event: { type: "m193.started", payload: { probe: true } }
    });
    assert.equal(commitRetry.ok, true, JSON.stringify(commitRetry));
    commitState = snapshot(db, commitRecord.id);
    assert.equal(commitState.row.status, "running");
    assert.equal(commitState.events.length, 1);
    assert.equal(commitState.ledger.length, 1);
    assert.notEqual(commitState.ledger[0].consumed_at, null);
  } finally {
    db.close();
  }
});

test("M193 terminal and inactive states remain protected through the canonical boundary", async () => {
  const db = fullDb();
  try {
    const query = async (sql, params = []) => execQuery(db, sql, params);
    const store = createMissionRepository({ query, now: () => AT });
    const blockedRecord = missionRecord("msn_m193_blocked");
    await store.create(blockedRecord);
    const blocked = await store.transition({ ...blockedRecord, status: "blocked" }, 1, {
      type: "execute", actor: "m193", reason: "blocked_fixture"
    });
    assert.equal(blocked.ok, true);
    const blockedBefore = snapshot(db, blockedRecord.id);
    const blockedToRunning = await store.transition({ ...blocked.record, status: "running" }, 2, {
      type: "execute", actor: "m193", reason: "blocked_escape"
    });
    assert.equal(blockedToRunning.ok, false);
    assert.equal(blockedToRunning.code, "mission_not_active");
    assert.deepEqual(snapshot(db, blockedRecord.id), blockedBefore);

    for (const status of ["completed", "rejected"]) {
      const id = "msn_m193_terminal_" + status;
      const terminal = missionRecord(id, status);
      const rejectedCreate = await store.create(terminal);
      assert.equal(rejectedCreate.created, false, "O-02 denies initial " + status + " creation");
      assert.equal(rejectedCreate.code, "mission_initial_status_not_allowed");
      assert.equal(rowOf(db, id), null);
      assert.throws(() => db.prepare(
        "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', ?, 1, ?, ?, ?)"
      ).run(id, status, JSON.stringify({ ...terminal, status, version: 1 }), AT, AT), /mission_initial_status_not_allowed/);
      // Reaching a terminal status through the canonical boundary still protects against escape.
      const base = missionRecord("msn_m193_terminal_base_" + status);
      assert.equal((await store.create(base)).created, true);
      forceMissionStatus(db, base.id, status, { bumpVersion: true });
      const before = snapshot(db, base.id);
      const escape = await store.transition({ ...base, status: "running" }, 2, {
        type: "execute", actor: "m193", reason: "terminal_escape"
      });
      assert.equal(escape.ok, false);
      assert.equal(escape.code, "mission_not_active", status + " " + JSON.stringify(escape));
      assert.deepEqual(snapshot(db, base.id), before);
    }
    for (const status of ["cancelled", "superseded", "approved"]) {
      assert.throws(() => db.prepare(
        "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', ?, 1, ?, ?, ?)"
      ).run("msn_m193_phantom_" + status, status, JSON.stringify({ id: "msn_m193_phantom_" + status, status, version: 1 }), AT, AT), /mission_status_invalid/);
    }
  } finally {
    db.close();
  }
});
