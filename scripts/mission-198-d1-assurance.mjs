import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import {
  MISSION_INTEGRITY_INDEXES,
  MISSION_INTEGRITY_TABLES,
  MISSION_INTEGRITY_TRIGGERS,
  MISSION_TRANSITION_TRIGGERS,
  missionIntegrityRollbackStatements
} from "./migration-rollback-check.mjs";

/**
 * Repeatable, isolated D1-compatible assurance for migration 0044.
 *
 * This runs against an in-memory SQLite database (the same SQLite SQL surface used by D1) and never
 * opens a network connection, reads a credential, or touches staging or production. It deliberately
 * does not claim remote D1 runtime/transaction/concurrency parity; that requires the owner-gated
 * staging validation plan.
 */

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const MIGRATION_0044 = "0044_ax_approval_recovery_event_integrity.sql";
const MIGRATION_0043 = "0043_ax_approval_lifecycle_integrity.sql";
const STAMP = "2026-12-17T12:00:00.000Z";

export const RECOVERY_TABLE_EXPORT_QUERIES = Object.freeze({
  approvalIds: "SELECT mission_id, approval_id, created_at FROM habitat_ax_mission_approval_ids ORDER BY mission_id, approval_id",
  intakeOutbox: "SELECT operation_id, mission_id, event_type, payload_json, payload_digest, state, created_at, emitted_at FROM habitat_ax_mission_intake_outbox ORDER BY operation_id"
});

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(String(sql));
    if (/^\s*select/i.test(String(sql)) || /\breturning\b/i.test(String(sql))) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function tables(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => row.name);
}

function objects(db) {
  return db.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
}

function triggerSqlMap(db, names) {
  const result = {};
  for (const name of names) {
    result[name] = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name)?.sql || null;
  }
  return result;
}

async function migrationFiles() {
  const names = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
  return names.map((name) => ({ name, path: path.join(MIGRATIONS_DIR, name), version: Number(name.slice(0, 4)) }));
}

async function applyFiles(db, files) {
  for (const file of files) db.exec(await readFile(file.path, "utf8"));
}

/** Export both 0044 recovery tables. Call this before ANY 0044 rollback. */
export function exportRecoveryRecords(db) {
  const has = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  if (!has("habitat_ax_mission_approval_ids") || !has("habitat_ax_mission_intake_outbox")) {
    throw new Error("recovery_tables_missing_for_export");
  }
  const approvalIds = db.prepare(RECOVERY_TABLE_EXPORT_QUERIES.approvalIds).all();
  const intakeOutbox = db.prepare(RECOVERY_TABLE_EXPORT_QUERIES.intakeOutbox).all();
  const payload = canonicalJson({ approvalIds, intakeOutbox });
  return {
    schema: "mission198-recovery-export/v1",
    exportedAt: STAMP,
    counts: { approvalIds: approvalIds.length, intakeOutbox: intakeOutbox.length },
    approvalIds,
    intakeOutbox,
    checksum: sha256(payload)
  };
}

/**
 * Restore an exported snapshot after 0044 rollback and re-application. Only the 0044 guard triggers
 * are suspended for the controlled maintenance import; the migration is reapplied immediately after
 * the restore so every guard and mirror trigger is active again and the restored rows remain exact.
 */
function validateRecoveryExport(exported) {
  if (!exported || typeof exported !== "object" || exported.schema !== "mission198-recovery-export/v1" ||
      !Array.isArray(exported.approvalIds) || !Array.isArray(exported.intakeOutbox)) {
    throw new Error("recovery_export_invalid");
  }
  const counts = exported.counts;
  if (!counts || typeof counts !== "object" || Number(counts.approvalIds) !== exported.approvalIds.length ||
      Number(counts.intakeOutbox) !== exported.intakeOutbox.length) {
    throw new Error("recovery_export_counts_mismatch");
  }
  if (typeof exported.checksum !== "string" || !/^[0-9a-f]{64}$/.test(exported.checksum)) {
    throw new Error("recovery_export_checksum_invalid");
  }
  const expected = sha256(canonicalJson({ approvalIds: exported.approvalIds, intakeOutbox: exported.intakeOutbox }));
  if (expected !== exported.checksum) throw new Error("recovery_export_checksum_mismatch");
}

function validateRecoveryRows(db, exported) {
  const missionIds = new Set(db.prepare("SELECT id FROM habitat_ax_missions").all().map((row) => String(row.id)));
  const approvalKeys = new Set();
  for (const row of exported.approvalIds) {
    if (!row || typeof row !== "object" || typeof row.mission_id !== "string" || !row.mission_id ||
        typeof row.approval_id !== "string" || row.approval_id.trim().length === 0 ||
        typeof row.created_at !== "string" || !row.created_at) {
      throw new Error("recovery_export_row_invalid");
    }
    if (!missionIds.has(row.mission_id)) throw new Error("recovery_export_foreign_key_missing");
    const key = row.mission_id + "|" + row.approval_id;
    if (approvalKeys.has(key)) throw new Error("recovery_export_duplicate_row");
    approvalKeys.add(key);
  }
  const operations = new Set();
  const missionEvents = new Set();
  for (const row of exported.intakeOutbox) {
    if (!row || typeof row !== "object" ||
        typeof row.operation_id !== "string" || !row.operation_id ||
        typeof row.mission_id !== "string" || !row.mission_id ||
        row.event_type !== "mission.planned" ||
        typeof row.payload_json !== "string" || !row.payload_json ||
        typeof row.payload_digest !== "string" || !row.payload_digest ||
        typeof row.state !== "string" || !["pending", "emitted"].includes(row.state) ||
        typeof row.created_at !== "string" || !row.created_at ||
        (row.emitted_at !== null && row.emitted_at !== undefined && typeof row.emitted_at !== "string")) {
      throw new Error("recovery_export_row_invalid");
    }
    if (!missionIds.has(row.mission_id)) throw new Error("recovery_export_foreign_key_missing");
    if (row.payload_digest !== "legacy-unbound" && !/^[0-9a-f]{64}$/.test(row.payload_digest)) {
      throw new Error("recovery_export_row_invalid");
    }
    let payload;
    try { payload = JSON.parse(row.payload_json); } catch { throw new Error("recovery_export_row_invalid"); }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("recovery_export_row_invalid");
    if (row.payload_digest !== "legacy-unbound" && sha256(canonicalJson(payload)) !== row.payload_digest) {
      throw new Error("recovery_export_payload_digest_mismatch");
    }
    const missionEvent = row.mission_id + "|" + row.event_type;
    if (operations.has(row.operation_id) || missionEvents.has(missionEvent)) throw new Error("recovery_export_duplicate_row");
    operations.add(row.operation_id);
    missionEvents.add(missionEvent);
  }
}

export async function restoreRecoveryRecords(db, exported) {
  validateRecoveryExport(exported);
  validateRecoveryRows(db, exported);
  const guardNames = [
    "habitat_ax_mission_approval_ids_insert_guard",
    "habitat_ax_mission_intake_outbox_insert_guard",
    "habitat_ax_mission_intake_outbox_update_guard",
    "habitat_ax_mission_intake_outbox_delete_guard",
    "habitat_ax_mission_outbox_mirror_insert",
    "habitat_ax_mission_outbox_mirror_update",
    "habitat_ax_mission_outbox_mirror_delete"
  ];
  const migration = await readFile(path.join(MIGRATIONS_DIR, MIGRATION_0044), "utf8");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const name of guardNames) db.exec("DROP TRIGGER IF EXISTS " + name);
    db.exec("DELETE FROM habitat_ax_mission_intake_outbox");
    db.prepare("DELETE FROM habitat_ax_mission_approval_ids").run();
    const insertApproval = db.prepare("INSERT INTO habitat_ax_mission_approval_ids (mission_id, approval_id, created_at) VALUES (?, ?, ?)");
    for (const row of exported.approvalIds) insertApproval.run(row.mission_id, row.approval_id, row.created_at);
    const insertOutbox = db.prepare(
      "INSERT INTO habitat_ax_mission_intake_outbox (operation_id, mission_id, event_type, payload_json, payload_digest, state, created_at, emitted_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    );
    for (const row of exported.intakeOutbox) {
      insertOutbox.run(row.operation_id, row.mission_id, row.event_type, row.payload_json, row.payload_digest, row.state, row.created_at, row.emitted_at ?? null);
    }
    db.exec(migration);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve the original restore error */ }
    throw error;
  }
  return exportRecoveryRecords(db);
}

function coreSnapshot(db, missionIds) {
  const placeholders = missionIds.map(() => "?").join(", ");
  return {
    missions: db.prepare(`SELECT id, project, status, version, record_json, created_at, updated_at FROM habitat_ax_missions WHERE id IN (${placeholders}) ORDER BY id`).all(...missionIds),
    events: db.prepare(`SELECT mission_id, seq, at, type, payload_json FROM habitat_ax_mission_events WHERE mission_id IN (${placeholders}) ORDER BY mission_id, seq`).all(...missionIds),
    nonces: db.prepare(`SELECT nonce, key_id, mission_id, approval_id, task_id, decision, issued_at, expires_at, consumed_at, status FROM habitat_ax_approval_nonces WHERE mission_id IN (${placeholders}) ORDER BY nonce`).all(...missionIds),
    transitions: db.prepare(`SELECT transition_id, mission_id, from_status, to_status, expected_version, next_version, transition_type, actor, authority_json, reason, evidence_json, event_type, event_payload_json, extra_event_type, extra_event_payload_json, created_at, consumed_at, consumed_version FROM habitat_ax_mission_transitions WHERE mission_id IN (${placeholders}) ORDER BY transition_id`).all(...missionIds),
    legacyOutbox: db.prepare("SELECT operation_id, mission_id, event_type, payload_json, state, created_at, emitted_at FROM habitat_ax_mission_outbox ORDER BY operation_id").all()
  };
}

function missionRecord(id, status, approvals, tasks = []) {
  return {
    id, project: "habitat", objective: "Mission 198 isolated D1 assurance", status, version: 1,
    createdAt: STAMP, updatedAt: STAMP, approvals, tasks,
    acceptanceCriteria: [{ statement: "The invariant holds." }]
  };
}

function approval(id) {
  return {
    id, taskId: "delivery", status: "pending", action: "deploy release 1.0.0", target: "staging",
    params: { replicas: 2 }, expiresAt: "2026-12-17T12:10:00.000Z"
  };
}

function insertMission(db, record) {
  db.prepare("INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(record.id, record.project, record.status, 1, JSON.stringify(record), STAMP, STAMP);
}

function checkThrows(db, sql, params, pattern) {
  try {
    db.prepare(sql).run(...params);
    return { ok: false, detail: "statement unexpectedly succeeded" };
  } catch (error) {
    return { ok: pattern.test(String(error?.message || error)), detail: String(error?.message || error) };
  }
}

export async function runD1AssuranceChecks() {
  const files = await migrationFiles();
  const through0043 = files.filter((file) => file.version <= 43);
  const migration0043 = await readFile(path.join(MIGRATIONS_DIR, MIGRATION_0043), "utf8");
  const migration0044 = await readFile(path.join(MIGRATIONS_DIR, MIGRATION_0044), "utf8");
  const report = {
    ok: true,
    mode: "isolated-local-sqlite-d1-compatible",
    environment: "node:sqlite in-memory; no remote D1, staging, production, credentials, or network",
    checks: []
  };
  const check = (name, condition, detail = null) => {
    report.checks.push({ name, ok: Boolean(condition), detail });
    if (!condition) report.ok = false;
  };

  // Fresh installation.
  const fresh = new DatabaseSync(":memory:");
  try {
    await applyFiles(fresh, files);
    const freshTables = tables(fresh);
    const freshObjects = objects(fresh);
    check("fresh install creates both 0044 tables",
      MISSION_INTEGRITY_TABLES.every((name) => freshTables.includes(name)), MISSION_INTEGRITY_TABLES);
    check("fresh install creates the intake outbox index",
      MISSION_INTEGRITY_INDEXES.every((name) => freshObjects.some((item) => item.type === "index" && item.name === name)), MISSION_INTEGRITY_INDEXES);
    check("fresh install creates every 0044 trigger",
      [...MISSION_INTEGRITY_TRIGGERS, ...MISSION_TRANSITION_TRIGGERS].every((name) =>
        freshObjects.some((item) => item.type === "trigger" && item.name === name)));
    fresh.exec(migration0044);
    check("re-applying 0044 on a fresh install is idempotent",
      MISSION_INTEGRITY_TABLES.every((name) => tables(fresh).includes(name)));
  } finally {
    fresh.close();
  }

  const db = new DatabaseSync(":memory:");
  try {
    // Upgrade from 0043 with representative existing records and a pending recovery transition.
    await applyFiles(db, through0043);
    const preObjects = objects(db);
    const pre0043TriggerSql = triggerSqlMap(db, MISSION_TRANSITION_TRIGGERS);
    const missionOne = "msn_m198_upgrade_one";
    const missionTwo = "msn_m198_upgrade_two";
    const missionOneRecord = missionRecord(missionOne, "approval_required", [approval("apr_m198_pending")], [
      { id: "delivery", status: "pending", approvalRequired: true, evidence: [], verificationEvidence: [] }
    ]);
    const missionTwoRecord = missionRecord(missionTwo, "planned", [approval("apr_m198_a"), approval("apr_m198_b")], []);
    insertMission(db, missionOneRecord);
    insertMission(db, missionTwoRecord);
    db.prepare("INSERT INTO habitat_ax_mission_outbox (operation_id, mission_id, event_type, payload_json, state, created_at) VALUES (?, ?, ?, ?, 'pending', ?)")
      .run(`intake:${missionOne}:mission.planned`, missionOne, "mission.planned", JSON.stringify({ tasks: 1, milestones: 0, approvals: 1 }), STAMP);
    db.prepare("INSERT INTO habitat_ax_mission_events (mission_id, at, type, payload_json) VALUES (?, ?, ?, ?)")
      .run(missionOne, STAMP, "mission.planned", JSON.stringify({ tasks: 1, milestones: 0, approvals: 1 }));
    db.prepare("INSERT INTO habitat_ax_approval_nonces (nonce, key_id, mission_id, approval_id, task_id, decision, issued_at, expires_at, consumed_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("m198_nonce_upgrade_000000000001", "owner-1", missionOne, "apr_m198_pending", "delivery", "approve", STAMP, "2026-12-17T12:10:00.000Z", STAMP, "consumed");
    db.prepare(
      "INSERT INTO habitat_ax_mission_transitions (transition_id, mission_id, from_status, to_status, expected_version, next_version, transition_type, actor, authority_json, reason, evidence_json, event_type, event_payload_json, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      "mt_m198_pending_recovery", missionOne, "approval_required", "running", 1, 2, "owner_approval", "owner",
      JSON.stringify({ kind: "owner_attestation", verified: true, actor: "owner" }), "owner_approve",
      JSON.stringify({ approvalId: "apr_m198_pending", decision: "approve", nonce: "m198_nonce_upgrade_000000000001" }),
      "mission.approved", JSON.stringify({ by: "owner", approvalId: "apr_m198_pending", nonce: "m198_nonce_upgrade_000000000001" }), STAMP
    );
    const beforeUpgrade = coreSnapshot(db, [missionOne, missionTwo]);
    const preMissionCount = beforeUpgrade.missions.length;
    const preEventCount = beforeUpgrade.events.length;
    const preNonceCount = beforeUpgrade.nonces.length;
    const preTransitionCount = beforeUpgrade.transitions.length;
    const preOutboxCount = beforeUpgrade.legacyOutbox.length;

    check("0043 seed has no 0044 tables",
      MISSION_INTEGRITY_TABLES.every((name) => !tables(db).includes(name)));
    check("migration 0044 has no explicit transaction or PRAGMA statements to conflict with the D1 migration runner",
      !/(^|;)\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA|ATTACH|DETACH|VACUUM)\b/i.test(
        migration0044.replace(/--[^\n]*/g, "")
      ));
    check("migration 0044 declares only D1-supported additivity patterns",
      /CREATE TABLE IF NOT EXISTS habitat_ax_mission_intake_outbox/.test(migration0044) &&
      /CREATE TABLE IF NOT EXISTS habitat_ax_mission_approval_ids/.test(migration0044) &&
      /INSERT OR IGNORE/.test(migration0044) &&
      !/\b(BEGIN|COMMIT|ROLLBACK)\s+TRANSACTION\b/i.test(migration0044.replace(/--[^\n]*/g, "")));

    db.exec(migration0044);
    const afterUpgrade = coreSnapshot(db, [missionOne, missionTwo]);
    check("upgrade preserves existing missions, events, nonces, transitions and legacy outbox rows",
      canonicalJson(afterUpgrade) === canonicalJson(beforeUpgrade),
      { missions: [preMissionCount, afterUpgrade.missions.length], events: [preEventCount, afterUpgrade.events.length], nonces: [preNonceCount, afterUpgrade.nonces.length], transitions: [preTransitionCount, afterUpgrade.transitions.length], legacyOutbox: [preOutboxCount, afterUpgrade.legacyOutbox.length] });
    check("pending recovery transition survives 0044 upgrade",
      db.prepare("SELECT consumed_at FROM habitat_ax_mission_transitions WHERE transition_id = 'mt_m198_pending_recovery'").get()?.consumed_at === null);
    check("0044 backfills mission-scoped approval ids",
      db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_mission_approval_ids").get().n === 3);
    const legacyBackfill = db.prepare("SELECT payload_digest, state FROM habitat_ax_mission_intake_outbox WHERE operation_id = ?").get(`intake:${missionOne}:mission.planned`);
    check("0044 backfills legacy outbox as pending legacy-unbound",
      legacyBackfill?.payload_digest === "legacy-unbound" && legacyBackfill?.state === "pending", legacyBackfill);
    check("0044 adds the expected indexes and triggers",
      MISSION_INTEGRITY_INDEXES.every((name) => objects(db).some((item) => item.type === "index" && item.name === name)) &&
      [...MISSION_INTEGRITY_TRIGGERS, ...MISSION_TRANSITION_TRIGGERS].every((name) =>
        objects(db).some((item) => item.type === "trigger" && item.name === name)));

    const duplicateApproval = checkThrows(db,
      "INSERT INTO habitat_ax_mission_approval_ids (mission_id, approval_id, created_at) VALUES (?, ?, ?)",
      [missionOne, "apr_m198_pending", STAMP], /mission_approval_id_duplicate/);
    check("approval identity trigger rejects duplicates", duplicateApproval.ok, duplicateApproval.detail);
    const foreignKey = checkThrows(db,
      "INSERT INTO habitat_ax_mission_approval_ids (mission_id, approval_id, created_at) VALUES (?, ?, ?)",
      ["msn_missing", "apr_orphan", STAMP], /FOREIGN KEY/i);
    check("approval identity foreign key rejects a missing mission", foreignKey.ok, foreignKey.detail);
    check("foreign_key_check is clean after upgrade", db.prepare("PRAGMA foreign_key_check").all().length === 0);
    const badDigest = checkThrows(db,
      "INSERT INTO habitat_ax_mission_intake_outbox (operation_id, mission_id, event_type, payload_json, payload_digest, state, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
      ["intake:bad", "msn_bad", "mission.planned", "{}", "legacy-unbound", STAMP], /mission_outbox_payload_digest_invalid/);
    check("intake outbox guard rejects invalid digest writes", badDigest.ok, badDigest.detail);
    const mutateOutbox = checkThrows(db,
      "UPDATE habitat_ax_mission_intake_outbox SET payload_json = '{}' WHERE operation_id = ?",
      [`intake:${missionOne}:mission.planned`], /mission_outbox_immutable/);
    check("intake outbox guard rejects payload mutation", mutateOutbox.ok, mutateOutbox.detail);

    // Canonical application-path intake: creates a mission/outbox pair with a real payload digest.
    const store = createMissionRepository({ query: queryFrom(db), now: () => STAMP });
    const missionThree = "msn_m198_canonical_intake";
    const missionThreeRecord = missionRecord(missionThree, "planned", [approval("apr_m198_intake")], [
      { id: "delivery", status: "pending", approvalRequired: true, evidence: [], verificationEvidence: [] }
    ]);
    const created = await store.createIntake(missionThreeRecord, {
      operationId: `intake:${missionThree}:mission.planned`,
      event: { type: "mission.planned", payload: { tasks: 1, milestones: 0, approvals: 1 } }
    });
    check("application intake commits mission and canonical outbox through 0044 triggers",
      created.created === true, created);
    const canonicalRow = db.prepare("SELECT payload_digest, state FROM habitat_ax_mission_intake_outbox WHERE operation_id = ?")
      .get(`intake:${missionThree}:mission.planned`);
    check("canonical intake row has a real digest and emitted state",
      /^[0-9a-f]{64}$/.test(String(canonicalRow?.payload_digest || "")) && canonicalRow.payload_digest !== "legacy-unbound" && canonicalRow.state === "emitted",
      canonicalRow);
    const mirroredLegacy = db.prepare("SELECT state FROM habitat_ax_mission_outbox WHERE operation_id = ?")
      .get(`intake:${missionThree}:mission.planned`);
    check("legacy outbox mirror receives the canonical intake row state", mirroredLegacy?.state === "emitted", mirroredLegacy);
    const deleteEmitted = checkThrows(db,
      "DELETE FROM habitat_ax_mission_intake_outbox WHERE operation_id = ?",
      [`intake:${missionThree}:mission.planned`], /mission_outbox_emitted_immutable/);
    check("emitted intake outbox rows are immutable to delete", deleteEmitted.ok, deleteEmitted.detail);

    const exported = exportRecoveryRecords(db);
    check("0044 recovery export captures all approval ids and intake outbox rows",
      exported.counts.approvalIds === 4 && exported.counts.intakeOutbox === 2 &&
      exported.intakeOutbox.some((row) => row.operation_id === `intake:${missionThree}:mission.planned` && row.payload_digest !== "legacy-unbound"),
      { counts: exported.counts, checksum: exported.checksum });

    db.exec(migration0044);
    const afterReapply = exportRecoveryRecords(db);
    check("re-applying 0044 preserves exact 0044 rows and export checksum",
      afterReapply.checksum === exported.checksum, { before: exported.checksum, after: afterReapply.checksum });

    const coreBeforeRollback = coreSnapshot(db, [missionOne, missionTwo, missionThree]);
    check("core snapshots include all three missions before rollback",
      coreBeforeRollback.missions.length === 3 && coreBeforeRollback.transitions.length === 1);

    // 0044-only rollback to 0043, with export already captured.
    for (const statement of missionIntegrityRollbackStatements()) db.exec(statement);
    db.exec(migration0043);
    const postRollbackObjects = objects(db);
    const postRollbackTriggerSql = triggerSqlMap(db, MISSION_TRANSITION_TRIGGERS);
    check("0044 rollback removes only 0044 tables, index and 0044-added triggers",
      MISSION_INTEGRITY_TABLES.every((name) => !tables(db).includes(name)) &&
      MISSION_INTEGRITY_INDEXES.every((name) => !postRollbackObjects.some((item) => item.type === "index" && item.name === name)) &&
      MISSION_INTEGRITY_TRIGGERS.every((name) => !postRollbackObjects.some((item) => item.type === "trigger" && item.name === name)));
    check("0043 re-application restores the exact pre-0044 transition trigger definitions",
      canonicalJson(postRollbackTriggerSql) === canonicalJson(pre0043TriggerSql));
    const coreAfterRollback = coreSnapshot(db, [missionOne, missionTwo, missionThree]);
    check("0044 rollback preserves missions, events, nonces, transitions and legacy outbox rows",
      canonicalJson(coreAfterRollback) === canonicalJson(coreBeforeRollback));
    check("0044 rollback leaves pre-existing tables and indexes untouched",
      postRollbackObjects.filter((item) => !item.name.startsWith("habitat_ax_mission_approval_ids") && !item.name.startsWith("habitat_ax_mission_intake_outbox") && !item.name.startsWith("habitat_ax_missions_approval_ids"))
        .every((item) => preObjects.some((prior) => prior.type === item.type && prior.name === item.name)));

    // Re-apply without the export: proves why export is necessary.
    db.exec(migration0044);
    const withoutExport = exportRecoveryRecords(db);
    const canonicalExport = exported.intakeOutbox.find((row) => row.operation_id === `intake:${missionThree}:mission.planned`);
    const downgraded = withoutExport.intakeOutbox.find((row) => row.operation_id === `intake:${missionThree}:mission.planned`);
    check("re-applying 0044 without export rebuilds approval ids but downgrades canonical outbox provenance",
      withoutExport.counts.approvalIds === exported.counts.approvalIds &&
      downgraded?.payload_digest === "legacy-unbound" &&
      canonicalExport?.payload_digest !== "legacy-unbound",
      { canonicalDigest: canonicalExport?.payload_digest || null, afterReapplyWithoutExport: downgraded?.payload_digest || null });

    const restored = await restoreRecoveryRecords(db, exported);
    check("export restore recovers exact 0044 rows and checksum in controlled maintenance mode",
      restored.checksum === exported.checksum, { expected: exported.checksum, restored: restored.checksum });
    check("all 0044 guards and mirror triggers are active again after export restore",
      [...MISSION_INTEGRITY_TRIGGERS, ...MISSION_TRANSITION_TRIGGERS].every((name) =>
        objects(db).some((item) => item.type === "trigger" && item.name === name)));
    let tamperRejected = false;
    try {
      await restoreRecoveryRecords(db, {
        ...exported,
        intakeOutbox: exported.intakeOutbox.map((row, index) => index === 0 ? { ...row, payload_digest: "f".repeat(64) } : row)
      });
    } catch (error) {
      tamperRejected = /recovery_export_checksum_mismatch/.test(String(error?.message || error));
    }
    check("export restore rejects a tampered checksum before any destructive import",
      tamperRejected && exportRecoveryRecords(db).checksum === restored.checksum,
      { tamperRejected });
    let countRejected = false;
    try {
      await restoreRecoveryRecords(db, { ...exported, counts: { ...exported.counts, approvalIds: exported.counts.approvalIds + 1 } });
    } catch (error) {
      countRejected = /recovery_export_counts_mismatch/.test(String(error?.message || error));
    }
    check("export restore rejects mismatched row counts before any destructive import",
      countRejected && exportRecoveryRecords(db).checksum === restored.checksum,
      { countRejected });
    const duplicateRows = [...exported.approvalIds, exported.approvalIds[0]];
    const duplicatePayload = { approvalIds: duplicateRows, intakeOutbox: exported.intakeOutbox };
    const duplicateExport = {
      schema: exported.schema, exportedAt: exported.exportedAt,
      counts: { approvalIds: duplicateRows.length, intakeOutbox: exported.intakeOutbox.length },
      ...duplicatePayload, checksum: sha256(canonicalJson(duplicatePayload))
    };
    let duplicateRejected = false;
    try {
      await restoreRecoveryRecords(db, duplicateExport);
    } catch (error) {
      duplicateRejected = /recovery_export_duplicate_row/.test(String(error?.message || error));
    }
    check("export restore rejects duplicate rows with a valid checksum before any destructive import",
      duplicateRejected && exportRecoveryRecords(db).checksum === restored.checksum,
      { duplicateRejected });
    const malformedRows = exported.intakeOutbox.map((row, index) =>
      index === 0 ? { ...row, event_type: "mission.started" } : row);
    const malformedPayload = { approvalIds: exported.approvalIds, intakeOutbox: malformedRows };
    const malformedExport = {
      schema: exported.schema, exportedAt: exported.exportedAt,
      counts: { approvalIds: exported.approvalIds.length, intakeOutbox: malformedRows.length },
      ...malformedPayload, checksum: sha256(canonicalJson(malformedPayload))
    };
    let malformedRejected = false;
    try {
      await restoreRecoveryRecords(db, malformedExport);
    } catch (error) {
      malformedRejected = /recovery_export_row_invalid/.test(String(error?.message || error));
    }
    check("export restore rejects schema-invalid rows with a valid checksum before any destructive import",
      malformedRejected && exportRecoveryRecords(db).checksum === restored.checksum,
      { malformedRejected });
    const digestMismatchRows = exported.intakeOutbox.map((row) =>
      row.payload_digest === "legacy-unbound" ? row : { ...row, payload_digest: "a".repeat(64) });
    const digestMismatchPayload = { approvalIds: exported.approvalIds, intakeOutbox: digestMismatchRows };
    const digestMismatchExport = {
      schema: exported.schema, exportedAt: exported.exportedAt,
      counts: { approvalIds: exported.approvalIds.length, intakeOutbox: digestMismatchRows.length },
      ...digestMismatchPayload, checksum: sha256(canonicalJson(digestMismatchPayload))
    };
    let digestMismatchRejected = false;
    try {
      await restoreRecoveryRecords(db, digestMismatchExport);
    } catch (error) {
      digestMismatchRejected = /recovery_export_payload_digest_mismatch/.test(String(error?.message || error));
    }
    check("export restore rejects payload digest that does not match canonical payload before any destructive import",
      digestMismatchRejected && exportRecoveryRecords(db).checksum === restored.checksum,
      { digestMismatchRejected });
    check("core records remain preserved after rollback, re-apply and export restore",
      canonicalJson(coreSnapshot(db, [missionOne, missionTwo, missionThree])) === canonicalJson(coreBeforeRollback));

    report.summary = {
      checks: report.checks.length,
      passed: report.checks.filter((item) => item.ok).length,
      failed: report.checks.filter((item) => !item.ok).length,
      exportChecksum: exported.checksum,
      exportedCounts: exported.counts,
      rollbackTables: MISSION_INTEGRITY_TABLES,
      remoteValidation: "NOT EXECUTED; requires separate explicit owner approval"
    };
  } finally {
    db.close();
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await runD1AssuranceChecks();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
