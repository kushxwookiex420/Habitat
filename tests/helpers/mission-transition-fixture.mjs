import { readFileSync } from "node:fs";

// Real migration 0042 SQL. Tests that inject a legacy corrupt row or a missing mission use these
// helpers only to reproduce pre-0042 corruption states; the migration's real triggers are restored
// immediately after the fixture mutation. No schema object is invented.
const MIGRATION_0042 = readFileSync(
  new URL("../../migrations/0042_ax_mission_transition_security.sql", import.meta.url),
  "utf8"
);
const MIGRATION_0043 = readFileSync(
  new URL("../../migrations/0043_ax_approval_lifecycle_integrity.sql", import.meta.url),
  "utf8"
);
const MIGRATION_0044 = readFileSync(
  new URL("../../migrations/0044_ax_approval_recovery_event_integrity.sql", import.meta.url),
  "utf8"
);

export function applyMissionTransitionMigration(db) {
  db.exec(MIGRATION_0042);
  db.exec(MIGRATION_0043);
  db.exec(MIGRATION_0044);
}

export function restoreMissionTransitionGuards(db) {
  db.exec(MIGRATION_0042);
  db.exec(MIGRATION_0043);
  db.exec(MIGRATION_0044);
}

/** Run a fixture write with the approval metadata guard suspended to simulate legacy/hostile tampering. */
export async function withMissionMetadataGuardSuspended(db, fn) {
  db.exec(
    "DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_guard;\n" +
    "DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_audit;\n" +
    "DROP TRIGGER IF EXISTS habitat_ax_missions_approval_ids_update;"
  );
  try {
    return await fn();
  } finally {
    restoreMissionTransitionGuards(db);
  }
}

/**
 * Simulate a concurrent raw-SQL status write or a corrupt historical row for regression tests that
 * exercise fail-closed reads. The real 0042 guards are dropped only around the fixture write and
 * then recreated from the migration file before application code runs.
 */
export function forceMissionStatus(db, id, status, { bumpVersion = false, at = new Date().toISOString() } = {}) {
  db.exec(
    "DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_guard;\n" +
    "DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_audit;\n" +
    "DROP TRIGGER IF EXISTS habitat_ax_missions_transition_guard;\n" +
    "DROP TRIGGER IF EXISTS habitat_ax_missions_transition_audit;"
  );
  try {
    if (bumpVersion) {
      db.prepare(
        "UPDATE habitat_ax_missions SET status = ?, version = version + 1, " +
          "record_json = json_set(record_json, '$.status', ?, '$.version', version + 1, '$.updatedAt', ?), updated_at = ? WHERE id = ?"
      ).run(status, status, at, at, String(id));
    } else {
      db.prepare(
        "UPDATE habitat_ax_missions SET status = ?, record_json = json_set(record_json, '$.status', ?, '$.updatedAt', ?), updated_at = ? WHERE id = ?"
      ).run(status, status, at, at, String(id));
    }
  } finally {
    restoreMissionTransitionGuards(db);
  }
}

/**
 * Simulate a mission row that disappeared before 0042's delete/referential guards existed. The
 * real delete guard is restored immediately after the fixture mutation.
 */
export function forceMissionRecord(db, id, record) {
  const row = db.prepare("SELECT version FROM habitat_ax_missions WHERE id = ?").get(String(id));
  if (!row) throw new Error("fixture mission is missing: " + String(id));
  const normalized = { ...record, version: Number(row.version) };
  db.exec(
    "DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_guard;\n" +
    "DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_audit;\n" +
    "DROP TRIGGER IF EXISTS habitat_ax_missions_transition_guard;\n" +
    "DROP TRIGGER IF EXISTS habitat_ax_missions_transition_audit;"
  );
  try {
    db.prepare("UPDATE habitat_ax_missions SET status = ?, record_json = ? WHERE id = ?")
      .run(normalized.status, JSON.stringify(normalized), String(id));
  } finally {
    restoreMissionTransitionGuards(db);
  }
}

export function forceMissionRecordJson(db, id, recordJson) {
  db.exec(
    "DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_guard;\n" +
    "DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_audit;\n" +
    "DROP TRIGGER IF EXISTS habitat_ax_missions_approval_ids_update;"
  );
  try {
    db.prepare("UPDATE habitat_ax_missions SET record_json = ? WHERE id = ?").run(String(recordJson), String(id));
  } finally {
    restoreMissionTransitionGuards(db);
  }
}

export function forceDeleteMission(db, id) {
  db.exec(
    "DROP TRIGGER IF EXISTS habitat_ax_missions_delete_guard;\n" +
    "DROP TRIGGER IF EXISTS habitat_ax_mission_transitions_delete_guard;\n" +
    "DROP TRIGGER IF EXISTS habitat_ax_mission_transitions_insert_guard;"
  );
  try {
    db.prepare("DELETE FROM habitat_ax_mission_transitions WHERE mission_id = ?").run(String(id));
    db.prepare("DELETE FROM habitat_ax_missions WHERE id = ?").run(String(id));
  } finally {
    restoreMissionTransitionGuards(db);
  }
}
