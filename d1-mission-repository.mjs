import { createHash } from "node:crypto";
import { createD1RowQuery } from "./nexus-runtime.mjs";
import {
  MISSION_STATUSES,
  MAX_MISSION_VERSION,
  isCanonicalMissionStatus,
  missionStatusSqlList,
  validateExpectedVersion,
  validateMissionTransition
} from "./ax-mission-transition-policy.mjs";

/**
 * Durable mission store.
 *
 * Mission 191: this repository is the single authoritative mission-transition boundary.
 *
 *  - `save(record, expectedVersion)` is a metadata update only. It never changes `status` and rejects
 *    caller-supplied `allowedStatuses`.
 *  - `transition(record, expectedVersion, options)` is the only status-changing operation. It applies
 *    the canonical policy, writes one one-time transition ledger row, performs the exact
 *    id/version/status compare-and-swap, consumes the ledger row and appends a transition's mission
 *    events in the same SQLite statement transaction (migration 0042 triggers).
 *  - Expected versions must be exact positive integers. No string, boolean or fractional coercion.
 *
 * Migration 0042 adds the database guards that enforce the same rules for direct SQL. A schema that
 * predates 0042 is not transition-ready: `transition()` fails closed with
 * `mission_transition_schema_unavailable` and never falls back to non-atomic legacy event writes.
 * `verifySchema()` verifies the ledger table, its columns and every required trigger capability.
 */

export const MISSION_TABLE_NAMES = Object.freeze([
  "habitat_ax_missions",
  "habitat_ax_mission_events",
  "habitat_ax_approval_nonces"
]);
export const MISSION_TRANSITION_TABLE = "habitat_ax_mission_transitions";
export const MISSION_TRANSITION_TRIGGERS = Object.freeze([
  "habitat_ax_missions_insert_guard",
  "habitat_ax_missions_metadata_guard",
  "habitat_ax_missions_metadata_audit",
  "habitat_ax_missions_transition_guard",
  "habitat_ax_missions_transition_audit",
  "habitat_ax_missions_delete_guard",
  "habitat_ax_mission_transitions_insert_guard",
  "habitat_ax_mission_transitions_update_guard",
  "habitat_ax_mission_transitions_delete_guard"
]);

const MISSION_TRANSITION_COLUMNS = Object.freeze([
  "transition_id", "mission_id", "from_status", "to_status", "expected_version", "next_version",
  "transition_type", "actor", "authority_json", "reason", "evidence_json", "event_type",
  "event_payload_json", "extra_event_type", "extra_event_payload_json", "created_at",
  "consumed_at", "consumed_version"
]);

// Each required capability is checked against the actual trigger SQL, not only its name. This
// prevents an older or partial migration with the same trigger names from being reported ready.
const MISSION_TRANSITION_CAPABILITIES = Object.freeze({
  "habitat_ax_missions_insert_guard": Object.freeze([
    "mission_identity_conflict", "mission_version_invalid", "9007199254740991", "mission_record_mismatch"
  ]),
  "habitat_ax_missions_metadata_guard": Object.freeze([
    "mission_identity_immutable", "mission_version_invalid", "9007199254740991", "mission_approval_event_authorization_required"
  ]),
  "habitat_ax_missions_metadata_audit": Object.freeze([
    "mission.approved", "habitat_ax_approval_nonces", "habitat_ax_mission_events"
  ]),
      "habitat_ax_missions_transition_guard": Object.freeze([
    "mission_identity_immutable", "mission_transition_denied", "mission_approval_event_required", "mission_completion_event_required", "9007199254740991"
  ]),
  "habitat_ax_missions_transition_audit": Object.freeze([
    "consumed_version", "habitat_ax_mission_events"
  ]),
  "habitat_ax_missions_delete_guard": Object.freeze([
    "mission_delete_forbidden"
  ]),
  "habitat_ax_mission_transitions_insert_guard": Object.freeze([
    "mission_transition_mission_mismatch", "mission_transition_must_be_pending"
  ]),
  "habitat_ax_mission_transitions_update_guard": Object.freeze([
    "mission_transition_immutable"
  ]),
  "habitat_ax_mission_transitions_delete_guard": Object.freeze([
    "mission_transition_audit_immutable"
  ])
});

export const NONCE_TABLE = "habitat_ax_approval_nonces";

const MISSION_TRANSITION_TABLE_DDL =
  "CREATE TABLE IF NOT EXISTS habitat_ax_mission_transitions (" +
  "transition_id TEXT PRIMARY KEY NOT NULL, " +
  "mission_id TEXT NOT NULL REFERENCES habitat_ax_missions(id) ON DELETE RESTRICT, " +
  "from_status TEXT NOT NULL CHECK (from_status IN (" + missionStatusSqlList() + ")), " +
  "to_status TEXT NOT NULL CHECK (to_status IN (" + missionStatusSqlList() + ")), " +
  "expected_version INTEGER NOT NULL CHECK (typeof(expected_version) = 'integer' AND expected_version BETWEEN 1 AND " + MAX_MISSION_VERSION + "), " +
  "next_version INTEGER NOT NULL CHECK (typeof(next_version) = 'integer' AND next_version = expected_version + 1 AND next_version <= 9007199254740991), " +
  "transition_type TEXT NOT NULL CHECK (transition_type IN ('execute','external_outcome','owner_approval','repair')), " +
  "actor TEXT NOT NULL CHECK (length(trim(actor)) > 0), " +
  "authority_json TEXT NOT NULL DEFAULT '{}', reason TEXT, evidence_json TEXT NOT NULL DEFAULT '{}', " +
  "event_type TEXT, event_payload_json TEXT, extra_event_type TEXT, extra_event_payload_json TEXT, " +
  "created_at TEXT NOT NULL, consumed_at TEXT, " +
  "consumed_version INTEGER CHECK (consumed_version IS NULL OR (typeof(consumed_version) = 'integer' AND consumed_version BETWEEN 2 AND 9007199254740991)), " +
  "UNIQUE (mission_id, expected_version))";

const CANONICAL_SQL = missionStatusSqlList();
const MISSION_TRANSITION_TRIGGER_DDL = Object.freeze([
  "CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_insert_guard BEFORE INSERT ON habitat_ax_missions BEGIN " +
    "SELECT CASE " +
    "WHEN EXISTS (SELECT 1 FROM habitat_ax_missions WHERE id = NEW.id) THEN RAISE(ABORT, 'mission_identity_conflict') " +
    "WHEN NEW.status NOT IN (" + CANONICAL_SQL + ") THEN RAISE(ABORT, 'mission_status_invalid') " +
    "WHEN typeof(NEW.version) <> 'integer' OR NEW.version < 1 OR NEW.version > 9007199254740991 THEN RAISE(ABORT, 'mission_version_invalid') " +
    "WHEN json_valid(NEW.record_json) = 0 OR json_extract(NEW.record_json, '$.status') IS NOT NEW.status " +
    "OR json_extract(NEW.record_json, '$.version') IS NOT NEW.version THEN RAISE(ABORT, 'mission_record_mismatch') END; END",
  "CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_metadata_guard BEFORE UPDATE ON habitat_ax_missions " +
    "WHEN OLD.status = NEW.status BEGIN SELECT CASE " +
    "WHEN NEW.id IS NOT OLD.id THEN RAISE(ABORT, 'mission_identity_immutable') " +
    "WHEN NEW.status NOT IN (" + CANONICAL_SQL + ") THEN RAISE(ABORT, 'mission_status_invalid') " +
    "WHEN typeof(NEW.version) <> 'integer' OR NEW.version < 1 OR NEW.version > 9007199254740991 OR NEW.version <> OLD.version + 1 THEN RAISE(ABORT, 'mission_version_invalid') " +
    "WHEN json_valid(NEW.record_json) = 0 OR json_extract(NEW.record_json, '$.status') IS NOT NEW.status " +
    "OR json_extract(NEW.record_json, '$.version') IS NOT NEW.version THEN RAISE(ABORT, 'mission_record_mismatch') " +
    "WHEN EXISTS (SELECT 1 FROM json_each(NEW.record_json, '$.approvals') n WHERE json_extract(n.value, '$.status') = 'approved' " +
    "AND NOT EXISTS (SELECT 1 FROM json_each(OLD.record_json, '$.approvals') o WHERE json_extract(o.value, '$.id') = json_extract(n.value, '$.id') " +
    "AND json_extract(o.value, '$.status') = 'approved') " +
    "AND NOT EXISTS (SELECT 1 FROM habitat_ax_approval_nonces x WHERE x.mission_id = NEW.id AND x.approval_id = json_extract(n.value, '$.id') " +
    "AND x.nonce = json_extract(n.value, '$.signed.nonce') AND x.status = 'consumed' AND x.decision = 'approve')) " +
    "THEN RAISE(ABORT, 'mission_approval_event_authorization_required') END; END",
  "CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_metadata_audit AFTER UPDATE OF status, record_json ON habitat_ax_missions " +
    "WHEN OLD.status = NEW.status BEGIN " +
    "INSERT INTO habitat_ax_mission_events (mission_id, at, type, payload_json) " +
    "SELECT NEW.id, NEW.updated_at, 'mission.approved', json_object('by', COALESCE(json_extract(a.value, '$.decidedBy'), 'owner'), 'approvalId', x.approval_id, 'nonce', x.nonce) " +
    "FROM habitat_ax_approval_nonces x JOIN json_each(NEW.record_json, '$.approvals') a " +
    "ON json_extract(a.value, '$.id') = x.approval_id AND json_extract(a.value, '$.signed.nonce') = x.nonce " +
    "WHERE x.mission_id = NEW.id AND x.status = 'consumed' AND x.decision = 'approve' " +
    "AND json_extract(a.value, '$.status') = 'approved' AND json_extract(a.value, '$.decision') = 'approved' " +
    "AND NOT EXISTS (SELECT 1 FROM json_each(OLD.record_json, '$.approvals') o WHERE json_extract(o.value, '$.id') = x.approval_id AND json_extract(o.value, '$.status') = 'approved') " +
    "AND NOT EXISTS (SELECT 1 FROM habitat_ax_mission_events e WHERE e.mission_id = NEW.id AND e.type = 'mission.approved' AND json_extract(e.payload_json, '$.nonce') = x.nonce); END",
  "CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_transition_guard BEFORE UPDATE ON habitat_ax_missions " +
    "WHEN OLD.status <> NEW.status BEGIN SELECT CASE " +
    "WHEN NEW.id IS NOT OLD.id THEN RAISE(ABORT, 'mission_identity_immutable') " +
    "WHEN OLD.status NOT IN (" + CANONICAL_SQL + ") THEN RAISE(ABORT, 'mission_status_invalid') " +
    "WHEN NEW.status NOT IN (" + CANONICAL_SQL + ") THEN RAISE(ABORT, 'mission_status_invalid') " +
    "WHEN typeof(NEW.version) <> 'integer' OR NEW.version < 1 OR NEW.version > 9007199254740991 OR NEW.version <> OLD.version + 1 THEN RAISE(ABORT, 'mission_version_invalid') " +
    "WHEN json_valid(NEW.record_json) = 0 OR json_extract(NEW.record_json, '$.status') IS NOT NEW.status " +
    "OR json_extract(NEW.record_json, '$.version') IS NOT NEW.version THEN RAISE(ABORT, 'mission_record_mismatch') " +
    "WHEN NOT EXISTS (SELECT 1 FROM habitat_ax_mission_transitions t WHERE t.mission_id = OLD.id " +
    "AND t.expected_version = OLD.version AND t.next_version = NEW.version AND t.from_status = OLD.status " +
    "AND t.to_status = NEW.status AND t.consumed_at IS NULL) THEN RAISE(ABORT, 'mission_transition_denied') " +
    "WHEN EXISTS (SELECT 1 FROM habitat_ax_mission_transitions t WHERE t.mission_id = OLD.id " +
    "AND t.expected_version = OLD.version AND t.next_version = NEW.version AND t.from_status = OLD.status " +
    "AND t.to_status = NEW.status AND t.consumed_at IS NULL AND t.transition_type = 'owner_approval') " +
    "AND NOT EXISTS (SELECT 1 FROM habitat_ax_mission_transitions t WHERE t.mission_id = OLD.id " +
    "AND t.expected_version = OLD.version AND t.next_version = NEW.version AND t.from_status = OLD.status " +
    "AND t.to_status = NEW.status AND t.consumed_at IS NULL AND t.transition_type = 'owner_approval' " +
    "AND ((NEW.status = 'running' AND (t.event_type = 'mission.approved' OR t.extra_event_type = 'mission.approved')) " +
    "OR (NEW.status = 'rejected' AND (t.event_type = 'mission.rejected' OR t.extra_event_type = 'mission.rejected')))) " +
    "THEN RAISE(ABORT, 'mission_approval_event_required') " +
    "WHEN NOT EXISTS (SELECT 1 FROM habitat_ax_mission_transitions t WHERE t.mission_id = OLD.id " +
    "AND t.expected_version = OLD.version AND t.next_version = NEW.version AND t.from_status = OLD.status " +
    "AND t.to_status = NEW.status AND t.consumed_at IS NULL " +
    "AND length(trim(COALESCE(t.reason, ''))) > 0 AND (" +
    "(t.transition_type IN ('execute','external_outcome') AND OLD.status IN ('planned','running') " +
    "AND NEW.status IN ('planned','running','blocked','verification_failed','approval_required','completed','failed')) " +
    "OR (t.transition_type = 'repair' AND OLD.status IN ('failed','verification_failed') AND NEW.status = 'running') " +
    "OR (t.transition_type = 'owner_approval' AND OLD.status IN ('approval_required','running') " +
    "AND NEW.status IN ('running','rejected') AND json_valid(t.authority_json) " +
    "AND json_extract(t.authority_json, '$.kind') = 'owner_attestation' " +
    "AND json_extract(t.authority_json, '$.verified') = 1 " +
    "AND length(trim(COALESCE(json_extract(t.authority_json, '$.actor'), ''))) > 0 " +
    "AND trim(COALESCE(json_extract(t.authority_json, '$.actor'), '')) = trim(t.actor)))) " +
    "THEN RAISE(ABORT, 'mission_transition_denied') " +
    "WHEN NEW.status = 'completed' AND NOT EXISTS (SELECT 1 FROM habitat_ax_mission_transitions t " +
    "WHERE t.mission_id = OLD.id AND t.expected_version = OLD.version AND t.to_status = 'completed' " +
    "AND t.consumed_at IS NULL AND (t.event_type = 'mission.completed' OR t.extra_event_type = 'mission.completed')) " +
    "THEN RAISE(ABORT, 'mission_completion_event_required') END; END",
  "CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_transition_audit AFTER UPDATE OF status ON habitat_ax_missions " +
    "WHEN OLD.status <> NEW.status BEGIN " +
    "UPDATE habitat_ax_mission_transitions SET consumed_at = NEW.updated_at, consumed_version = NEW.version " +
    "WHERE mission_id = OLD.id AND expected_version = OLD.version AND consumed_at IS NULL; " +
    "INSERT INTO habitat_ax_mission_events (mission_id, at, type, payload_json) SELECT NEW.id, NEW.updated_at, t.event_type, " +
    "COALESCE(t.event_payload_json, '{}') FROM habitat_ax_mission_transitions t WHERE t.mission_id = OLD.id " +
    "AND t.expected_version = OLD.version AND t.consumed_version = NEW.version AND t.event_type IS NOT NULL; " +
    "INSERT INTO habitat_ax_mission_events (mission_id, at, type, payload_json) SELECT NEW.id, NEW.updated_at, t.extra_event_type, " +
    "COALESCE(t.extra_event_payload_json, '{}') FROM habitat_ax_mission_transitions t WHERE t.mission_id = OLD.id " +
    "AND t.expected_version = OLD.version AND t.consumed_version = NEW.version AND t.extra_event_type IS NOT NULL; END",
  "CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_delete_guard BEFORE DELETE ON habitat_ax_missions " +
    "BEGIN SELECT RAISE(ABORT, 'mission_delete_forbidden'); END",
  "CREATE TRIGGER IF NOT EXISTS habitat_ax_mission_transitions_insert_guard BEFORE INSERT ON habitat_ax_mission_transitions " +
    "BEGIN SELECT CASE " +
    "WHEN NOT EXISTS (SELECT 1 FROM habitat_ax_missions m WHERE m.id = NEW.mission_id AND m.status = NEW.from_status AND m.version = NEW.expected_version) " +
    "THEN RAISE(ABORT, 'mission_transition_mission_mismatch') " +
    "WHEN NEW.consumed_at IS NOT NULL OR NEW.consumed_version IS NOT NULL THEN RAISE(ABORT, 'mission_transition_must_be_pending') END; END",
  "CREATE TRIGGER IF NOT EXISTS habitat_ax_mission_transitions_update_guard BEFORE UPDATE ON habitat_ax_mission_transitions " +
    "WHEN OLD.consumed_at IS NOT NULL OR NEW.transition_id IS NOT OLD.transition_id OR NEW.mission_id IS NOT OLD.mission_id " +
    "OR NEW.from_status IS NOT OLD.from_status OR NEW.to_status IS NOT OLD.to_status OR NEW.expected_version IS NOT OLD.expected_version " +
    "OR NEW.next_version IS NOT OLD.next_version OR NEW.transition_type IS NOT OLD.transition_type OR NEW.actor IS NOT OLD.actor " +
    "OR NEW.authority_json IS NOT OLD.authority_json OR NEW.evidence_json IS NOT OLD.evidence_json OR NEW.event_type IS NOT OLD.event_type " +
    "OR NEW.event_payload_json IS NOT OLD.event_payload_json OR NEW.extra_event_type IS NOT OLD.extra_event_type " +
    "OR NEW.extra_event_payload_json IS NOT OLD.extra_event_payload_json BEGIN SELECT RAISE(ABORT, 'mission_transition_immutable'); END",
  "CREATE TRIGGER IF NOT EXISTS habitat_ax_mission_transitions_delete_guard BEFORE DELETE ON habitat_ax_mission_transitions " +
    "WHEN OLD.consumed_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'mission_transition_audit_immutable'); END"
]);

export const MISSION_DDL = Object.freeze([
  "CREATE TABLE IF NOT EXISTS habitat_ax_missions (id TEXT PRIMARY KEY NOT NULL, project TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL, record_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS habitat_ax_missions_status ON habitat_ax_missions(status, updated_at DESC)",
  "CREATE TABLE IF NOT EXISTS habitat_ax_mission_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, mission_id TEXT NOT NULL, at TEXT NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS habitat_ax_mission_events_mission ON habitat_ax_mission_events(mission_id, seq)",
  "CREATE TABLE IF NOT EXISTS habitat_ax_approval_nonces (nonce TEXT PRIMARY KEY NOT NULL, key_id TEXT, mission_id TEXT NOT NULL, approval_id TEXT, task_id TEXT, decision TEXT NOT NULL CHECK (decision IN ('approve', 'reject')), issued_at TEXT, expires_at TEXT, consumed_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'consumed' CHECK (status IN ('consumed', 'revoked', 'expired', 'released')), revoked_at TEXT, revoke_reason TEXT)",
  "CREATE INDEX IF NOT EXISTS habitat_ax_approval_nonces_mission ON habitat_ax_approval_nonces(mission_id, consumed_at DESC)",
  "CREATE INDEX IF NOT EXISTS habitat_ax_approval_nonces_approval ON habitat_ax_approval_nonces(approval_id)",
  "CREATE INDEX IF NOT EXISTS habitat_ax_approval_nonces_expiry ON habitat_ax_approval_nonces(status, expires_at)"
]);

// Migration 0042 is the only authority that installs the transition ledger and database triggers.
// Fresh production and staging databases must apply the migration chain; the repository never
// marks a schema transition-ready on its own.
export const MISSION_TRANSITION_DDL = Object.freeze([
  MISSION_TRANSITION_TABLE_DDL,
  "CREATE INDEX IF NOT EXISTS habitat_ax_mission_transitions_status ON habitat_ax_mission_transitions (mission_id, consumed_at, expected_version)",
  ...MISSION_TRANSITION_TRIGGER_DDL
]);

function parse(json) {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function transitionErrorCode(error, targetStatus = null) {
  const message = String(error?.message || error || "");
  if (/mission_status_invalid/.test(message)) return "mission_status_invalid";
  if (/mission_version_invalid|mission_transition_must_be_pending|CHECK constraint failed: (typeof|expected_version|next_version|consumed_version)/.test(message)) return "mission_version_invalid";
  if (/mission_record_mismatch/.test(message)) return "mission_record_mismatch";
  if (/mission_identity_conflict|mission_identity_immutable/.test(message)) return "mission_identity_immutable";
  if (/mission_delete_forbidden/.test(message)) return "mission_delete_forbidden";
  if (/mission_completion_event_required/.test(message)) return "mission_completion_event_required";
  if (/mission_approval_event_authorization_required/.test(message)) return "mission_approval_event_authorization_required";
  if (/mission_approval_event_required/.test(message)) return "mission_approval_event_required";
  if (/mission_transition_mission_mismatch/.test(message)) return "mission_transition_conflict";
  if (/mission_transition_denied|mission_transition_immutable|mission_transition_audit_immutable/.test(message)) return "mission_transition_denied";
  if (/mission_event|event_failure|habitat_ax_mission_events/i.test(message)) {
    return targetStatus === "completed" ? "mission_completion_event_not_durable" : "mission_event_not_durable";
  }
  if (targetStatus === "completed") return "mission_completion_event_not_durable";
  return "mission_save_failed";
}

function normalizeSql(value) {
  return String(value || "").toLowerCase().replace(/\s+/g, " ").trim();
}

function eventSql(event) {
  if (!event) return { type: null, payload: null };
  if (typeof event !== "object" || Array.isArray(event) || typeof event.type !== "string" || !event.type.trim()) {
    return { invalid: true };
  }
  const payload = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload) ? event.payload : {};
  return { type: event.type.trim().slice(0, 120), payload: JSON.stringify(payload) };
}

function normalizeNewRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return { ok: false, code: "mission_record_invalid" };
  if (typeof record.id !== "string" || !record.id.trim()) return { ok: false, code: "mission_id_required" };
  if (typeof record.project !== "string" || !record.project.trim()) return { ok: false, code: "mission_project_required" };
  if (!isCanonicalMissionStatus(record.status)) return { ok: false, code: "mission_status_invalid" };
  const checkedVersion = record.version === undefined ? { ok: true, version: 1 } : validateExpectedVersion(record.version);
  if (!checkedVersion.ok) return checkedVersion;
  const stored = { ...record, status: record.status, version: checkedVersion.version };
  return { ok: true, record: stored, version: checkedVersion.version };
}

export function createMissionRepository({ query, now = () => new Date().toISOString() } = {}) {
  if (typeof query !== "function") throw new Error("The mission repository needs a query function.");
  let initializing = null;
  let transitionSchemaCache = null;

  async function transitionSchemaState() {
    if (transitionSchemaCache) return transitionSchemaCache;
    const missing = [];
    const tableRows = await query(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = ?",
      [MISSION_TRANSITION_TABLE]
    );
    const table = Array.isArray(tableRows) ? tableRows[0] : null;
    if (!table) {
      missing.push("table:" + MISSION_TRANSITION_TABLE);
    } else {
      const tableSql = normalizeSql(table.sql);
      if (!tableSql.includes("references habitat_ax_missions")) {
        missing.push("table:" + MISSION_TRANSITION_TABLE + ":mission_foreign_key");
      }
      if (!tableSql.includes("9007199254740990") || !tableSql.includes("9007199254740991")) {
        missing.push("table:" + MISSION_TRANSITION_TABLE + ":version_bounds");
      }
      try {
        await query("SELECT " + MISSION_TRANSITION_COLUMNS.join(", ") + " FROM " + MISSION_TRANSITION_TABLE + " LIMIT 0");
      } catch {
        missing.push("table:" + MISSION_TRANSITION_TABLE + ":columns");
      }
    }
    const triggerRows = await query(
      "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN (" + MISSION_TRANSITION_TRIGGERS.map(() => "?").join(", ") + ")",
      MISSION_TRANSITION_TRIGGERS
    );
    const triggerSql = new Map((triggerRows || []).map(row => [String(row.name), normalizeSql(row.sql)]));
    for (const name of MISSION_TRANSITION_TRIGGERS) {
      if (!triggerSql.has(name)) {
        missing.push("trigger:" + name);
        continue;
      }
      const sql = triggerSql.get(name);
      for (const clause of MISSION_TRANSITION_CAPABILITIES[name] || []) {
        if (!sql.includes(String(clause).toLowerCase())) {
          missing.push("capability:" + name + ":" + clause);
        }
      }
    }
    const tableReady = !missing.some(item => item.startsWith("table:"));
    const triggersReady = !missing.some(item => item.startsWith("trigger:") || item.startsWith("capability:"));
    const state = { ready: tableReady && triggersReady, tableReady, triggersReady, missing };
    if (state.ready) transitionSchemaCache = state;
    return state;
  }

  async function transitionSchemaReady() {
    return (await transitionSchemaState()).ready;
  }

  async function getStored(id) {
    const rows = await query("SELECT version, record_json FROM habitat_ax_missions WHERE id = ?", [String(id)]);
    const row = rows?.[0];
    const record = row ? parse(row.record_json) : null;
    return record ? { record, version: Number(row.version) } : null;
  }

  async function discardPendingTransition(missionId, expectedVersion, transitionId) {
    try {
      await query(
        "DELETE FROM " + MISSION_TRANSITION_TABLE + " WHERE mission_id = ? AND expected_version = ? AND transition_id = ? AND consumed_at IS NULL RETURNING transition_id",
        [String(missionId), expectedVersion, transitionId]
      );
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String(error?.message || error).slice(0, 200) };
    }
  }

  async function persistMetadata(record, expectedVersion, options = {}, withEvent = false) {
    if (options && Object.prototype.hasOwnProperty.call(options, "allowedStatuses")) {
      return { ok: false, code: "mission_transition_required", detail: "allowedStatuses_removed" };
    }
    const checkedVersion = validateExpectedVersion(expectedVersion);
    if (!checkedVersion.ok) return checkedVersion;
    if (!record || typeof record !== "object" || typeof record.id !== "string" || !record.id.trim()) {
      return { ok: false, code: "mission_record_invalid" };
    }
    if (!isCanonicalMissionStatus(record.status)) return { ok: false, code: "mission_status_invalid", status: record.status ?? null };
    const event = withEvent ? eventSql(options?.event) : null;
    if (withEvent) {
      if (!event || event.invalid || !["mission.approved", "mission.rejected"].includes(event.type)) {
        return { ok: false, code: "mission_approval_event_invalid" };
      }
      if (event.type === "mission.approved" && record.status !== "running") {
        return { ok: false, code: "mission_approval_event_invalid", status: record.status };
      }
      if (event.type === "mission.rejected" && record.status !== "rejected") {
        return { ok: false, code: "mission_approval_event_invalid", status: record.status };
      }
      const schema = await transitionSchemaState();
      if (!schema.ready) {
        return { ok: false, code: "mission_transition_schema_unavailable", missing: schema.missing };
      }
    }
    const version = checkedVersion.version;
    const current = await getStored(record.id);
    if (!current) return { ok: false, code: "mission_missing", current: null };
    const currentStatus = current.record?.status ?? null;
    if (!isCanonicalMissionStatus(currentStatus)) {
      return { ok: false, code: "mission_status_invalid", current, currentStatus };
    }
    if (currentStatus !== record.status) {
      return { ok: false, code: "mission_transition_required", current, currentStatus };
    }
    if (current.version !== version) {
      return { ok: false, code: "mission_conflict", current, currentStatus };
    }
    const at = now();
    const nextVersion = version + 1;
    const nextRecord = { ...record, status: currentStatus, version: nextVersion, updatedAt: at };
    const recordJson = JSON.stringify(nextRecord);
    let rows;
    try {
      rows = await query(
        "UPDATE habitat_ax_missions SET status = ?, version = ?, record_json = ?, updated_at = ? " +
          "WHERE id = ? AND version = ? AND status = ? RETURNING version",
        [currentStatus, nextVersion, recordJson, at, record.id, version, currentStatus]
      );
    } catch (error) {
      return { ok: false, code: transitionErrorCode(error, currentStatus), error: String(error?.message || error).slice(0, 200) };
    }
    if ((rows || []).length === 1) {
      return {
        ok: true, version: nextVersion, record: nextRecord,
        ...(withEvent ? { event: { type: event.type, payload: JSON.parse(event.payload) } } : {})
      };
    }
    const latest = await getStored(record.id);
    if (!latest) return { ok: false, code: "mission_missing", current: null };
    const latestStatus = latest.record?.status ?? null;
    if (!isCanonicalMissionStatus(latestStatus)) return { ok: false, code: "mission_status_invalid", current: latest, currentStatus: latestStatus };
    if (latestStatus !== currentStatus) return { ok: false, code: "mission_not_active", current: latest, currentStatus: latestStatus };
    return { ok: false, code: latest.version !== version ? "mission_conflict" : "mission_status_conflict", current: latest, currentStatus: latestStatus };
  }

  return Object.freeze({
    adapter: "sql",
    durable: true,

    initialize() {
      if (!initializing) {
        initializing = (async () => {
          for (const statement of MISSION_DDL) await query(statement);
          // Detect migration 0042 lazily so a migration applied afterward is recognized without
          // re-initializing the repository.
          transitionSchemaCache = null;
          return { ok: true, statements: MISSION_DDL.length };
        })().catch(error => {
          initializing = null;
          throw error;
        });
      }
      return initializing;
    },

    async verifySchema() {
      const rows = await query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (" + MISSION_TABLE_NAMES.map(() => "?").join(", ") + ")",
        MISSION_TABLE_NAMES
      );
      const present = new Set((rows || []).map(row => row.name));
      const missing = MISSION_TABLE_NAMES.filter(name => !present.has(name));
      const transition = await transitionSchemaState();
      const baseReady = missing.length === 0;
      return {
        ok: baseReady && transition.ready,
        missing,
        expected: MISSION_TABLE_NAMES.length,
        transitionReady: transition.tableReady,
        transitionTriggersReady: transition.triggersReady,
        enforcementReady: transition.ready,
        transitionMissing: transition.missing
      };
    },

    /** Insert once. Initial mission records must carry a canonical status and integer version. */
    async create(record) {
      const normalized = normalizeNewRecord(record);
      if (!normalized.ok) return { created: false, code: normalized.code, record: null, version: null };
      const storedRecord = normalized.record;
      const at = now();
      const existing = await this.get(storedRecord.id);
      if (existing) return { created: false, record: existing.record || null, version: existing.record?.version ?? null };
      let inserted = false;
      try {
        await query(
          "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          [storedRecord.id, storedRecord.project, storedRecord.status, normalized.version, JSON.stringify(storedRecord), storedRecord.createdAt || at, storedRecord.updatedAt || at]
        );
        inserted = true;
      } catch (error) {
        const stored = await this.get(storedRecord.id);
        if (!stored) throw error;
      }
      const stored = await this.get(storedRecord.id);
      return { created: inserted, record: stored?.record || null, version: stored?.record?.version ?? null };
    },

    async createWithClaim(record, claim = {}) {
      const normalized = normalizeNewRecord(record);
      if (!normalized.ok) return { created: false, code: normalized.code };
      const storedRecord = normalized.record;
      const claimKey = String(claim.claimKey || "");
      const claimToken = String(claim.claimToken || "");
      const generation = Number(claim.generation);
      const clientId = String(claim.clientId || "");
      const idempotencyKey = String(claim.idempotencyKey || "");
      if (!claimKey || !claimToken || !Number.isInteger(generation) || !clientId || !idempotencyKey) {
        return { created: false, code: "acceptance_claim_arguments_required" };
      }
      if (String(claim.missionId || "") !== String(storedRecord.id)) {
        return { created: false, code: "acceptance_claim_mismatch" };
      }
      const at = now();
      const params = [
        storedRecord.id, storedRecord.project, storedRecord.status, normalized.version, JSON.stringify(storedRecord),
        storedRecord.createdAt || at, storedRecord.updatedAt || at,
        claimKey, claimToken, generation, storedRecord.id, clientId, idempotencyKey
      ];
      let rows;
      try {
        rows = await query(
          "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) " +
            "SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (" +
            "SELECT 1 FROM habitat_ax_acceptance_claims WHERE claim_key = ? AND claim_token = ? AND generation = ? " +
            "AND mission_id = ? AND client_id = ? AND idempotency_key = ?) RETURNING id",
          params
        );
      } catch (error) {
        const lost = await this.claimLost(claimKey, claimToken, generation);
        if (lost) return { created: false, claimLost: true, code: "acceptance_claim_lost" };
        const stored = await this.get(storedRecord.id);
        if (stored) return { created: false, record: stored.record, version: stored.version };
        throw error;
      }
      if (Array.isArray(rows) && rows.length === 1) return { created: true, record: storedRecord };
      if (await this.claimLost(claimKey, claimToken, generation)) {
        return { created: false, claimLost: true, code: "acceptance_claim_lost" };
      }
      const stored = await this.get(storedRecord.id);
      if (stored) return { created: false, record: stored.record, version: stored.version };
      return { created: false, code: "mission_create_failed" };
    },

    async claimLost(claimKey, claimToken, generation) {
      const rows = await query(
        "SELECT claim_token, generation FROM habitat_ax_acceptance_claims WHERE claim_key = ? LIMIT 1",
        [claimKey]
      );
      const row = rows?.[0];
      return !row || String(row.claim_token) !== String(claimToken) || Number(row.generation) !== Number(generation);
    },

    async get(id) {
      return getStored(id);
    },

    /**
     * Metadata-only compare-and-swap save. A status change is refused; use transition().
     * `allowedStatuses` is not an authorization channel and is rejected when supplied.
     */
    async save(record, expectedVersion, options = {}) {
      return persistMetadata(record, expectedVersion, options, false);
    },

    /**
     * Same-status owner-decision metadata save whose required approval event is written by the
     * migration 0042 metadata trigger in the same SQLite statement transaction. Event failure rolls
     * back the metadata update; an approval change without its consumed owner nonce is refused.
     */
    async saveWithEvent(record, expectedVersion, options = {}) {
      return persistMetadata(record, expectedVersion, options, true);
    },

    /**
     * The only status-changing operation. Applies the canonical policy, records a one-time ledger
     * authorization, performs exact id/version/from-status CAS, consumes the ledger and writes the
     * transition's mission events in one database statement transaction.
     */
    async transition(record, expectedVersion, options = {}) {
      const checkedVersion = validateExpectedVersion(expectedVersion);
      if (!checkedVersion.ok) return checkedVersion;
      const version = checkedVersion.version;
      if (!record || typeof record !== "object" || typeof record.id !== "string" || !record.id.trim()) {
        return { ok: false, code: "mission_record_invalid" };
      }
      if (!isCanonicalMissionStatus(record.status)) return { ok: false, code: "mission_status_invalid", status: record.status ?? null };
      const type = options?.type;
      const actor = options?.actor === undefined ? "mission-repository" : options.actor;
      const reason = options?.reason === undefined ? null : options.reason;
      const authority = options?.authority === undefined ? {} : options.authority;
      const evidence = options?.evidence === undefined ? {} : options.evidence;
      const primaryEvent = eventSql(options?.event);
      const extraEvent = eventSql(options?.extraEvent);
      if (primaryEvent.invalid || extraEvent.invalid) return { ok: false, code: "mission_event_invalid" };
      if (record.status === "completed" &&
          primaryEvent.type !== "mission.completed" && extraEvent.type !== "mission.completed") {
        return { ok: false, code: "mission_completion_event_required" };
      }
      const current = await this.get(record.id);
      if (!current) return { ok: false, code: "mission_missing", current: null };
      const currentStatus = current.record?.status ?? null;
      if (!isCanonicalMissionStatus(currentStatus)) {
        return { ok: false, code: "mission_status_invalid", current, currentStatus };
      }
      // Policy is evaluated against the durable source status before version conflict handling, so
      // a mission that became blocked/terminal after the caller's read is reported inactive even
      // when its version also advanced.
      const policy = validateMissionTransition({
        type, from: currentStatus, to: record.status, actor, reason, authority, evidence
      });
      if (!policy.ok) return { ...policy, current, currentStatus };
      if (type === "owner_approval") {
        const requiredEvent = record.status === "running" ? "mission.approved" : "mission.rejected";
        if (primaryEvent.type !== requiredEvent && extraEvent.type !== requiredEvent) {
          return { ok: false, code: "mission_approval_event_required", current, currentStatus };
        }
      }
      const schema = await transitionSchemaState();
      if (!schema.ready) {
        return { ok: false, code: "mission_transition_schema_unavailable", missing: schema.missing, current, currentStatus };
      }
      if (current.version !== version) {
        return { ok: false, code: "mission_conflict", current, currentStatus };
      }

      const at = now();
      const nextVersion = version + 1;
      const nextRecord = { ...record, status: record.status, version: nextVersion, updatedAt: at };
      const recordJson = JSON.stringify(nextRecord);
      const transitionId = "mt_" + createHash("sha256")
        .update([record.id, version, currentStatus, record.status, type].join("|"))
        .digest("hex").slice(0, 32);
      const authorityJson = JSON.stringify(authority ?? {});
      const evidenceJson = JSON.stringify(evidence ?? {});

      {
        let inserted;
        try {
          inserted = await query(
            "INSERT INTO habitat_ax_mission_transitions " +
              "(transition_id, mission_id, from_status, to_status, expected_version, next_version, transition_type, " +
              "actor, authority_json, reason, evidence_json, event_type, event_payload_json, extra_event_type, extra_event_payload_json, created_at) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
              "ON CONFLICT(mission_id, expected_version) DO NOTHING RETURNING transition_id",
            [transitionId, record.id, currentStatus, record.status, version, nextVersion, type,
              policy.actor, authorityJson, policy.reason, evidenceJson,
              primaryEvent.type, primaryEvent.payload, extraEvent.type, extraEvent.payload, at]
          );
        } catch (error) {
          return { ok: false, code: transitionErrorCode(error, record.status), error: String(error?.message || error).slice(0, 200) };
        }
        if (!Array.isArray(inserted) || inserted.length !== 1) {
          const existingRows = await query(
            "SELECT transition_id, from_status, to_status, expected_version, next_version, transition_type, actor, " +
              "authority_json, evidence_json, event_type, event_payload_json, extra_event_type, extra_event_payload_json, consumed_at " +
              "FROM habitat_ax_mission_transitions WHERE mission_id = ? AND expected_version = ? LIMIT 1",
            [record.id, version]
          );
          const existing = existingRows?.[0];
          if (!existing) return { ok: false, code: "mission_transition_conflict", current, currentStatus };
          if (existing.consumed_at !== null && existing.consumed_at !== undefined) {
            return { ok: false, code: "mission_conflict", current, currentStatus };
          }
          const matches = existing.transition_id === transitionId &&
            existing.from_status === currentStatus && existing.to_status === record.status &&
            Number(existing.expected_version) === version && Number(existing.next_version) === nextVersion &&
            existing.transition_type === type && existing.actor === policy.actor &&
            existing.authority_json === authorityJson && existing.evidence_json === evidenceJson &&
            (existing.event_type ?? null) === (primaryEvent.type ?? null) &&
            (existing.event_payload_json ?? null) === (primaryEvent.payload ?? null) &&
            (existing.extra_event_type ?? null) === (extraEvent.type ?? null) &&
            (existing.extra_event_payload_json ?? null) === (extraEvent.payload ?? null);
          if (!matches) return { ok: false, code: "mission_transition_conflict", current, currentStatus };
        }
        let rows;
        try {
          rows = await query(
            "UPDATE habitat_ax_missions SET status = ?, version = ?, record_json = ?, updated_at = ? " +
              "WHERE id = ? AND version = ? AND status = ? RETURNING version",
            [record.status, nextVersion, recordJson, at, record.id, version, currentStatus]
          );
        } catch (error) {
          // Owner approvals retry with a fresh signed nonce, so a failed statement must not leave
          // its superseded pending authorization row behind. Other transitions keep their pending
          // row for the deterministic same-request retry covered by the Mission 191 suite.
          const cleanup = type === "owner_approval"
            ? await discardPendingTransition(record.id, version, transitionId)
            : { ok: true };
          return {
            ok: false, code: transitionErrorCode(error, record.status),
            error: String(error?.message || error).slice(0, 200),
            ...(cleanup.ok ? {} : { cleanupFailed: true })
          };
        }
        if ((rows || []).length === 1) {
          return { ok: true, version: nextVersion, record: nextRecord };
        }
        const cleanup = type === "owner_approval"
          ? await discardPendingTransition(record.id, version, transitionId)
          : { ok: true };
        const latest = await this.get(record.id);
        if (!latest) return { ok: false, code: "mission_missing", current: null };
        const latestStatus = latest.record?.status ?? null;
        if (!isCanonicalMissionStatus(latestStatus)) return { ok: false, code: "mission_status_invalid", current: latest, currentStatus: latestStatus };
        if (latestStatus !== currentStatus) return { ok: false, code: "mission_not_active", current: latest, currentStatus: latestStatus };
        return {
          ok: false, code: latest.version !== version ? "mission_conflict" : "mission_status_conflict",
          current: latest, currentStatus: latestStatus,
          ...(cleanup.ok ? {} : { cleanupFailed: true })
        };
      }
    },

    /** Indexed replay lookup. The registry is authoritative; a nonce is spent once its row exists. */
    async nonceUsed(nonce) {
      const rows = await query("SELECT 1 AS used FROM " + NONCE_TABLE + " WHERE nonce = ? LIMIT 1", [String(nonce)]);
      return (rows || []).length > 0;
    },

    async consumeNonce(entry = {}) {
      const nonce = String(entry.nonce || "");
      if (!nonce) return { ok: false, code: "owner_attestation_invalid" };
      const at = now();
      try {
        await query(
          "INSERT INTO " + NONCE_TABLE + " (nonce, key_id, mission_id, approval_id, task_id, decision, issued_at, expires_at, consumed_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'consumed')",
          [
            nonce,
            entry.keyId ? String(entry.keyId).slice(0, 64) : null,
            String(entry.missionId || ""),
            entry.approvalId ? String(entry.approvalId).slice(0, 200) : null,
            entry.taskId ? String(entry.taskId).slice(0, 120) : null,
            entry.decision === "reject" ? "reject" : "approve",
            entry.issuedAt ? String(entry.issuedAt) : null,
            entry.expiresAt ? String(entry.expiresAt) : null,
            at
          ]
        );
        return { ok: true, nonce, consumedAt: at };
      } catch (error) {
        let existing = null;
        try {
          const rows = await query("SELECT nonce FROM " + NONCE_TABLE + " WHERE nonce = ? LIMIT 1", [nonce]);
          existing = (rows || []).length > 0;
        } catch {
          throw error;
        }
        if (existing) return { ok: false, code: "owner_attestation_replayed" };
        throw error;
      }
    },

    async releaseNonce(nonce) {
      const rows = await query(
        "DELETE FROM " + NONCE_TABLE + " WHERE nonce = ? AND status = 'consumed' RETURNING nonce",
        [String(nonce)]
      );
      return { ok: true, released: (rows || []).length > 0 };
    },

    async revokeNonce({ missionId, approvalId = null, taskId = null, reason = null } = {}) {
      const at = now();
      const rows = await query(
        "UPDATE " + NONCE_TABLE + " SET status = 'revoked', revoked_at = ?, revoke_reason = ? WHERE mission_id = ? AND status = 'consumed' AND " +
          (approvalId ? "approval_id = ?" : "task_id = ?") + " RETURNING nonce",
        approvalId
          ? [at, reason ? String(reason).slice(0, 200) : null, String(missionId), String(approvalId)]
          : [at, reason ? String(reason).slice(0, 200) : null, String(missionId), String(taskId)]
      );
      return { ok: true, revoked: (rows || []).map((row) => row.nonce) };
    },

    async expireNonces(before) {
      const rows = await query(
        "UPDATE " + NONCE_TABLE + " SET status = 'expired' WHERE status = 'consumed' AND expires_at IS NOT NULL AND expires_at <= ? RETURNING nonce",
        [String(before)]
      );
      return { ok: true, expired: (rows || []).length };
    },

    async nonceRecord(nonce) {
      const rows = await query("SELECT * FROM " + NONCE_TABLE + " WHERE nonce = ?", [String(nonce)]);
      return rows?.[0] || null;
    },

    async list({ status = null, limit = 50 } = {}) {
      const bound = Math.max(1, Math.min(100, Number(limit) || 50));
      if (status !== null && status !== undefined && !isCanonicalMissionStatus(status)) return [];
      const rows = status
        ? await query("SELECT record_json FROM habitat_ax_missions WHERE status = ? ORDER BY updated_at DESC LIMIT ?", [String(status), bound])
        : await query("SELECT record_json FROM habitat_ax_missions ORDER BY updated_at DESC LIMIT ?", [bound]);
      return (rows || []).map(row => parse(row.record_json)).filter(Boolean);
    },

    async appendEvent(missionId, type, payload = {}) {
      await query(
        "INSERT INTO habitat_ax_mission_events (mission_id, at, type, payload_json) VALUES (?, ?, ?, ?)",
        [String(missionId), now(), String(type), JSON.stringify(payload)]
      );
      return { ok: true };
    },

    async events(missionId, { limit = 200 } = {}) {
      const rows = await query(
        "SELECT seq, at, type, payload_json FROM habitat_ax_mission_events WHERE mission_id = ? ORDER BY seq ASC LIMIT ?",
        [String(missionId), Math.max(1, Math.min(500, Number(limit) || 200))]
      );
      return (rows || []).map(row => ({ seq: Number(row.seq), at: row.at, type: row.type, ...(parse(row.payload_json) || {}) }));
    },

    async counts() {
      const rows = await query("SELECT status, COUNT(*) AS total FROM habitat_ax_missions GROUP BY status");
      const byStatus = {};
      for (const row of rows || []) byStatus[row.status] = Number(row.total);
      return { total: Object.values(byStatus).reduce((sum, count) => sum + count, 0), byStatus };
    },

    async transitionSchemaReady() {
      return transitionSchemaReady();
    },

    canonicalStatuses: MISSION_STATUSES
  });
}

export function createD1MissionRepository({ accountId, databaseId, apiToken, fetchImpl = fetch } = {}) {
  const query = createD1RowQuery({ accountId, databaseId, apiToken, fetchImpl });
  return Object.freeze({ ...createMissionRepository({ query }), adapter: "cloudflare-d1" });
}
