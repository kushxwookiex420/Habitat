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
import {
  APPROVAL_EVENT_TYPES,
  approvalDiff,
  canonicalApprovalJson,
  validateApprovalIdentitySet,
  validateApprovalMetadataChange,
  validateInitialMissionApprovals,
  validateInitialMissionStatus,
  validateOwnerApprovalTransition
} from "./ax-approval-lifecycle.mjs";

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
    "mission_identity_conflict", "mission_version_invalid", "9007199254740991", "mission_record_mismatch",
    "mission_initial_status_not_allowed", "mission_initial_approval_not_pending", "mission_planned_event_not_durable",
    "habitat_ax_mission_intake_outbox", "mission_approval_id_invalid", "mission_approval_id_duplicate", "mission_planned_event_payload_mismatch"
  ]),
  "habitat_ax_missions_metadata_guard": Object.freeze([
    "mission_identity_immutable", "mission_version_invalid", "9007199254740991", "mission_approval_event_authorization_required",
    "mission_approval_transition_denied", "mission_approval_metadata_immutable", "mission_approval_id_invalid", "mission_approval_id_duplicate",
    "mission_approval_revocation_ambiguous"
  ]),
  "habitat_ax_missions_metadata_audit": Object.freeze([
    "mission.approved", "mission.approval_revoked", "habitat_ax_approval_nonces", "habitat_ax_mission_events",
    "mission_approval_event_not_durable", "changes() = 0", "update habitat_ax_approval_nonces", "revoke_reason"
  ]),
  "habitat_ax_missions_transition_guard": Object.freeze([
    "mission_identity_immutable", "mission_transition_denied", "mission_approval_event_required", "mission_completion_event_required", "9007199254740991",
    "mission_approval_metadata_immutable", "mission_approval_transition_denied", "mission_approval_id_invalid", "mission_approval_id_duplicate"
  ]),
  "habitat_ax_missions_transition_audit": Object.freeze([
    "consumed_version", "habitat_ax_mission_events", "mission_transition_event_not_durable", "changes() = 0"
  ]),
  "habitat_ax_missions_delete_guard": Object.freeze([
    "mission_delete_forbidden"
  ]),
  "habitat_ax_mission_transitions_insert_guard": Object.freeze([
    "mission_transition_mission_mismatch", "mission_transition_must_be_pending", "mission_approval_event_authorization_required",
    "mission_transition_denied"
  ]),
  "habitat_ax_mission_transitions_update_guard": Object.freeze([
    "mission_transition_immutable"
  ]),
  "habitat_ax_mission_transitions_delete_guard": Object.freeze([
    "mission_transition_audit_immutable"
  ])
});
export const MISSION_OUTBOX_TABLE = "habitat_ax_mission_outbox";
export const MISSION_INTAKE_OUTBOX_TABLE = "habitat_ax_mission_intake_outbox";
export const MISSION_APPROVAL_IDS_TABLE = "habitat_ax_mission_approval_ids";
// A pending owner-approval ledger claim is only replaceable by a different operation after this
// stale window. The same operation can always resume its exact claim; the window fences a live
// concurrent caller from being displaced by a competing signature.
export const OWNER_TRANSITION_CLAIM_STALE_MS = 30_000;
export const MISSION_INTEGRITY_TRIGGERS = Object.freeze([
  "habitat_ax_mission_intake_outbox_insert_guard",
  "habitat_ax_mission_intake_outbox_update_guard",
  "habitat_ax_mission_intake_outbox_delete_guard",
  "habitat_ax_mission_outbox_mirror_insert",
  "habitat_ax_mission_outbox_mirror_update",
  "habitat_ax_mission_outbox_mirror_delete",
  "habitat_ax_mission_approval_ids_insert_guard",
  "habitat_ax_missions_approval_ids_insert",
  "habitat_ax_missions_approval_ids_update"
]);
const MISSION_INTEGRITY_CAPABILITIES = Object.freeze({
  "habitat_ax_mission_intake_outbox_insert_guard": Object.freeze([
    "mission_outbox_payload_digest_invalid", "mission_outbox_payload_invalid", "mission_outbox_operation_conflict"
  ]),
  "habitat_ax_mission_intake_outbox_update_guard": Object.freeze([
    "mission_outbox_immutable", "payload_digest"
  ]),
  "habitat_ax_mission_intake_outbox_delete_guard": Object.freeze([
    "mission_outbox_emitted_immutable"
  ]),
  "habitat_ax_mission_outbox_mirror_insert": Object.freeze([
    "habitat_ax_mission_outbox"
  ]),
  "habitat_ax_mission_outbox_mirror_update": Object.freeze([
    "habitat_ax_mission_outbox"
  ]),
  "habitat_ax_mission_outbox_mirror_delete": Object.freeze([
    "habitat_ax_mission_outbox"
  ]),
  "habitat_ax_mission_approval_ids_insert_guard": Object.freeze([
    "mission_approval_id_invalid", "mission_approval_id_duplicate"
  ]),
  "habitat_ax_missions_approval_ids_insert": Object.freeze([
    "habitat_ax_mission_approval_ids"
  ]),
  "habitat_ax_missions_approval_ids_update": Object.freeze([
    "habitat_ax_mission_approval_ids"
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
  if (/mission_initial_status_not_allowed/.test(message)) return "mission_initial_status_not_allowed";
  if (/mission_initial_approval_not_pending/.test(message)) return "mission_initial_approval_not_pending";
  if (/mission_identity_conflict|mission_identity_immutable/.test(message)) return "mission_identity_immutable";
  if (/mission_delete_forbidden/.test(message)) return "mission_delete_forbidden";
  if (/mission_completion_event_required/.test(message)) return "mission_completion_event_required";
  if (/mission_approval_event_authorization_required/.test(message)) return "mission_approval_event_authorization_required";
  if (/mission_approval_event_required/.test(message)) return "mission_approval_event_required";
  if (/mission_approval_transition_denied/.test(message)) return "mission_approval_transition_denied";
  if (/mission_approval_metadata_immutable/.test(message)) return "mission_approval_metadata_immutable";
  if (/mission_approval_id_invalid/.test(message)) return "mission_approval_id_invalid";
  if (/mission_approval_id_duplicate/.test(message)) return "mission_approval_id_duplicate";
  if (/mission_planned_event_payload_mismatch|mission_event_payload_mismatch/.test(message)) return "mission_event_payload_mismatch";
  if (/mission_transition_mission_mismatch/.test(message)) return "mission_transition_conflict";
  if (/mission_transition_denied|mission_transition_immutable|mission_transition_audit_immutable/.test(message)) return "mission_transition_denied";
  if (/mission_event|event_failure|habitat_ax_mission_events|mission_approval_event_not_durable|mission_planned_event_not_durable|mission_transition_event_not_durable/i.test(message)) {
    return targetStatus === "completed" ? "mission_completion_event_not_durable" : "mission_event_not_durable";
  }
  if (targetStatus === "completed") return "mission_completion_event_not_durable";
  return "mission_save_failed";
}

function normalizeSql(value) {
  return String(value || "").toLowerCase().replace(/\s+/g, " ").trim();
}

function approvalOperationRef(missionId, nonce) {
  return "ap_" + createHash("sha256").update([String(missionId || ""), String(nonce || "")].join("|")).digest("hex").slice(0, 32);
}

function eventSql(event) {
  if (!event) return { type: null, payload: null, payloadObject: null };
  if (typeof event !== "object" || Array.isArray(event) || typeof event.type !== "string" || !event.type.trim()) {
    return { invalid: true };
  }
  const payload = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload) ? event.payload : {};
  return { type: event.type.trim().slice(0, 120), payload: JSON.stringify(payload), payloadObject: payload };
}

function normalizeNewRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return { ok: false, code: "mission_record_invalid" };
  if (typeof record.id !== "string" || !record.id.trim()) return { ok: false, code: "mission_id_required" };
  if (typeof record.project !== "string" || !record.project.trim()) return { ok: false, code: "mission_project_required" };
  if (!isCanonicalMissionStatus(record.status)) return { ok: false, code: "mission_status_invalid" };
  const initialStatus = validateInitialMissionStatus(record.status);
  if (!initialStatus.ok) return initialStatus;
  const initialApprovals = validateInitialMissionApprovals(record);
  if (!initialApprovals.ok) return initialApprovals;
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
    const outboxRows = await query(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = ?",
      [MISSION_OUTBOX_TABLE]
    );
    if (!Array.isArray(outboxRows) || outboxRows.length === 0) {
      missing.push("table:" + MISSION_OUTBOX_TABLE);
    } else {
      try {
        await query("SELECT operation_id, mission_id, event_type, payload_json, state, created_at, emitted_at FROM " + MISSION_OUTBOX_TABLE + " LIMIT 0");
      } catch {
        missing.push("table:" + MISSION_OUTBOX_TABLE + ":columns");
      }
    }
    for (const [table, columns] of [
      [MISSION_INTAKE_OUTBOX_TABLE, "operation_id, mission_id, event_type, payload_json, payload_digest, state, created_at, emitted_at"],
      [MISSION_APPROVAL_IDS_TABLE, "mission_id, approval_id, created_at"]
    ]) {
      const rows = await query("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = ?", [table]);
      if (!Array.isArray(rows) || rows.length === 0) {
        missing.push("table:" + table);
      } else {
        try {
          await query("SELECT " + columns + " FROM " + table + " LIMIT 0");
        } catch {
          missing.push("table:" + table + ":columns");
        }
      }
    }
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
    const allTriggers = [...MISSION_TRANSITION_TRIGGERS, ...MISSION_INTEGRITY_TRIGGERS];
    const triggerRows = await query(
      "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN (" + allTriggers.map(() => "?").join(", ") + ")",
      allTriggers
    );
    const triggerSql = new Map((triggerRows || []).map(row => [String(row.name), normalizeSql(row.sql)]));
    for (const name of allTriggers) {
      if (!triggerSql.has(name)) {
        missing.push("trigger:" + name);
        continue;
      }
      const sql = triggerSql.get(name);
      const clauses = [...(MISSION_TRANSITION_CAPABILITIES[name] || []), ...(MISSION_INTEGRITY_CAPABILITIES[name] || [])];
      for (const clause of clauses) {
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
      const rows = await query(
        "DELETE FROM " + MISSION_TRANSITION_TABLE + " WHERE mission_id = ? AND expected_version = ? AND transition_id = ? AND consumed_at IS NULL RETURNING transition_id",
        [String(missionId), expectedVersion, transitionId]
      );
      return { ok: true, discarded: Array.isArray(rows) ? rows.length : 0 };
    } catch (error) {
      return { ok: false, discarded: 0, error: String(error?.message || error).slice(0, 200) };
    }
  }

  /**
   * Replace a provably uncommitted owner-approval ledger row left by a crash after nonce
   * reservation. The mission must still be at the exact expected status/version, the previous
   * operation's nonce must still be consumed for that mission/approval/decision, and no durable
   * event may reference that nonce. The old row is deleted with an exact pending predicate and the
   * new pending row is inserted; a crash between those statements is recoverable by another retry.
   */
  async function replaceStalePendingTransition({
    existing, transitionId, record, version, currentStatus, nextVersion,
    type, policy, authorityJson, evidenceJson, primaryEvent, extraEvent, at
  }) {
    try {
      if (type !== "owner_approval" || existing?.transition_type !== "owner_approval") return false;
      if (existing.to_status !== record.status || Number(existing.next_version) !== nextVersion) return false;
      const existingTransitionId = String(existing.transition_id || "");
      if (existingTransitionId !== String(transitionId)) {
        const existingAt = Date.parse(String(existing.created_at || ""));
        const currentAt = Date.parse(String(at || ""));
        if (!Number.isFinite(existingAt) || !Number.isFinite(currentAt) ||
            currentAt - existingAt < OWNER_TRANSITION_CLAIM_STALE_MS) return false;
      }
      const stored = await getStored(record.id);
      if (!stored || stored.version !== version || stored.record?.status !== currentStatus) return false;
      const payload = parse(existing.event_payload_json) || {};
      const oldNonce = String(payload.nonce || "");
      const oldApprovalId = String(payload.approvalId || "");
      if (!oldNonce || !oldApprovalId) return false;
      const expectedDecision = record.status === "running" ? "approve" : "reject";
      const nonceRows = await query(
        "SELECT status, mission_id, approval_id, decision FROM " + NONCE_TABLE + " WHERE nonce = ? LIMIT 1",
        [oldNonce]
      );
      const oldNonceRow = nonceRows?.[0] || null;
      if (!oldNonceRow || oldNonceRow.status !== "consumed" ||
          String(oldNonceRow.mission_id || "") !== String(record.id) ||
          String(oldNonceRow.approval_id || "") !== oldApprovalId ||
          String(oldNonceRow.decision || "") !== expectedDecision) return false;
      const evidenceRows = await query(
        "SELECT 1 AS found FROM habitat_ax_mission_events WHERE mission_id = ? AND json_extract(payload_json, '$.nonce') = ? LIMIT 1",
        [String(record.id), oldNonce]
      );
      if ((evidenceRows || []).length > 0) return false;
      const deleted = await query(
        "DELETE FROM " + MISSION_TRANSITION_TABLE +
          " WHERE transition_id = ? AND mission_id = ? AND expected_version = ? AND consumed_at IS NULL RETURNING transition_id",
        [String(existing.transition_id), String(record.id), version]
      );
      if (!Array.isArray(deleted) || deleted.length !== 1) return false;
      const inserted = await query(
        "INSERT INTO " + MISSION_TRANSITION_TABLE +
          " (transition_id, mission_id, from_status, to_status, expected_version, next_version, transition_type, " +
          "actor, authority_json, reason, evidence_json, event_type, event_payload_json, extra_event_type, extra_event_payload_json, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(mission_id, expected_version) DO NOTHING RETURNING transition_id",
        [transitionId, record.id, currentStatus, record.status, version, nextVersion, type,
          policy.actor, authorityJson, policy.reason, evidenceJson,
          primaryEvent.type, primaryEvent.payload, extraEvent.type, extraEvent.payload, at]
      );
      return Array.isArray(inserted) && inserted.length === 1;
    } catch {
      return false;
    }
  }

  async function maxEventSeq(missionId) {
    const rows = await query(
      "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM habitat_ax_mission_events WHERE mission_id = ?",
      [String(missionId)]
    );
    return Number(rows?.[0]?.max_seq || 0);
  }

  async function eventsAfter(missionId, seq) {
    const rows = await query(
      "SELECT seq, type, payload_json FROM habitat_ax_mission_events WHERE mission_id = ? AND seq > ? ORDER BY seq ASC",
      [String(missionId), Number(seq)]
    );
    return (rows || []).map(row => ({ seq: Number(row.seq), type: row.type, payload: parse(row.payload_json) || {} }));
  }

  function metadataEventDurable(events, event, lifecycle) {
    if (event.type === APPROVAL_EVENT_TYPES.approved || event.type === APPROVAL_EVENT_TYPES.rejected) {
      return events.some(item => item.type === event.type &&
        String(item.payload?.approvalId || "") === String(lifecycle.approvalId) &&
        String(item.payload?.nonce || "") === String(lifecycle.nonce));
    }
    if (event.type === APPROVAL_EVENT_TYPES.revoked) {
      return lifecycle.approvalIds.every(id => events.some(item => item.type === event.type &&
        String(item.payload?.approvalId || "") === String(id)));
    }
    return false;
  }

  function transitionEventsDurable(events, primaryEvent, extraEvent, targetStatus, ownerCheck) {
    const expected = [primaryEvent, extraEvent].filter(item => item && item.type);
    for (const item of expected) {
      if (ownerCheck && (item.type === APPROVAL_EVENT_TYPES.approved || item.type === APPROVAL_EVENT_TYPES.rejected)) {
        const found = events.some(event => event.type === item.type &&
          String(event.payload?.approvalId || "") === String(ownerCheck.approvalId) &&
          String(event.payload?.nonce || "") === String(ownerCheck.nonce));
        if (!found) return { ok: false, type: item.type };
      } else if (!events.some(event => event.type === item.type)) {
        return { ok: false, type: item.type };
      }
    }
    return { ok: true };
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
      if (!event || event.invalid || ![APPROVAL_EVENT_TYPES.approved, APPROVAL_EVENT_TYPES.rejected, APPROVAL_EVENT_TYPES.revoked].includes(event.type)) {
        return { ok: false, code: "mission_approval_event_invalid" };
      }
      if (event.type === APPROVAL_EVENT_TYPES.approved && record.status !== "running") {
        return { ok: false, code: "mission_approval_event_invalid", status: record.status };
      }
      if (event.type === APPROVAL_EVENT_TYPES.rejected && record.status !== "rejected") {
        return { ok: false, code: "mission_approval_event_invalid", status: record.status };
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
    const diff = approvalDiff(current.record, record);
    let lifecycle = null;
    if (withEvent || diff.hasChanges) {
      const schema = await transitionSchemaState();
      if (!schema.ready) {
        return { ok: false, code: "mission_transition_schema_unavailable", missing: schema.missing, committed: false, provenRollback: true };
      }
    }
    if (!withEvent && diff.hasChanges) {
      return {
        ok: false,
        code: "mission_approval_event_authorization_required",
        detail: "approval_mutation_requires_canonical_lifecycle",
        current,
        currentStatus,
        committed: false,
        provenRollback: true
      };
    }
    if (withEvent) {
      lifecycle = validateApprovalMetadataChange({
        currentRecord: current.record,
        nextRecord: record,
        event: { type: event.type, payload: event.payloadObject }
      });
      if (!lifecycle.ok) {
        return { ...lifecycle, current, currentStatus, committed: false, provenRollback: true };
      }
      if (event.type === APPROVAL_EVENT_TYPES.approved || event.type === APPROVAL_EVENT_TYPES.rejected) {
        const decision = event.type === APPROVAL_EVENT_TYPES.rejected ? "reject" : "approve";
        const nonceRows = await query(
          "SELECT nonce FROM habitat_ax_approval_nonces WHERE nonce = ? AND mission_id = ? AND approval_id = ? AND status = 'consumed' AND decision = ? LIMIT 1",
          [lifecycle.nonce, record.id, lifecycle.approvalId, decision]
        );
        if (!(nonceRows || []).length) {
          return {
            ok: false,
            code: "mission_approval_event_authorization_required",
            detail: "consumed_nonce_required",
            current,
            currentStatus,
            committed: false,
            provenRollback: true
          };
        }
      }
    }
    const at = now();
    const nextVersion = version + 1;
    const nextRecord = { ...record, status: currentStatus, version: nextVersion, updatedAt: at };
    const recordJson = JSON.stringify(nextRecord);
    let baselineSeq = 0;
    if (withEvent) {
      try {
        baselineSeq = await maxEventSeq(record.id);
      } catch (error) {
        return { ok: false, code: "mission_save_failed", error: String(error?.message || error).slice(0, 200), committed: false, provenRollback: true };
      }
    }
    let rows;
    try {
      rows = await query(
        "UPDATE habitat_ax_missions SET status = ?, version = ?, record_json = ?, updated_at = ? " +
          "WHERE id = ? AND version = ? AND status = ? RETURNING version",
        [currentStatus, nextVersion, recordJson, at, record.id, version, currentStatus]
      );
    } catch (error) {
      return await reconcileMetadataFailure({
        error, recordId: record.id, version, currentStatus, nextVersion, nextRecord, at,
        baselineSeq, withEvent, event, lifecycle, current, originalRecord: current.record
      });
    }
    if ((rows || []).length === 1) {
      if (!withEvent) return { ok: true, version: nextVersion, record: nextRecord };
      let verified;
      try {
        verified = metadataEventDurable(await eventsAfter(record.id, baselineSeq), event, lifecycle);
      } catch (error) {
        return {
          ok: false,
          code: "mission_commit_unknown",
          uncertain: true,
          pending: true,
          committed: true,
          operationId: lifecycle.nonce ? approvalOperationRef(record.id, lifecycle.nonce) : `metadata:${record.id}:${nextVersion}`,
          provenRollback: false,
          error: String(error?.message || error).slice(0, 200),
          version: nextVersion,
          currentStatus
        };
      }
      if (!verified) {
        return {
          ok: false,
          code: "mission_approval_event_not_durable",
          committed: true,
          uncertain: false,
          provenRollback: false,
          operationId: lifecycle.nonce ? approvalOperationRef(record.id, lifecycle.nonce) : `metadata:${record.id}:${nextVersion}`,
          current: { record: nextRecord, version: nextVersion },
          currentStatus
        };
      }
      return {
        ok: true,
        version: nextVersion,
        record: nextRecord,
        event: { type: event.type, payload: JSON.parse(event.payload) },
        operationId: lifecycle.nonce ? approvalOperationRef(record.id, lifecycle.nonce) : `metadata:${record.id}:${nextVersion}`
      };
    }
    const latest = await getStored(record.id);
    if (!latest) return { ok: false, code: "mission_missing", current: null };
    const latestStatus = latest.record?.status ?? null;
    if (!isCanonicalMissionStatus(latestStatus)) return { ok: false, code: "mission_status_invalid", current: latest, currentStatus: latestStatus };
    if (latestStatus !== currentStatus) return { ok: false, code: "mission_not_active", current: latest, currentStatus: latestStatus };
    return { ok: false, code: latest.version !== version ? "mission_conflict" : "mission_status_conflict", current: latest, currentStatus: latestStatus };
  }

  async function reconcileMetadataFailure({
    error, recordId, version, currentStatus, nextVersion, nextRecord, at,
    baselineSeq, withEvent, event, lifecycle, current
  }) {
    const operationId = lifecycle?.nonce ? approvalOperationRef(recordId, lifecycle.nonce) : `metadata:${recordId}:${nextVersion}`;
    let latest = null;
    try {
      latest = await getStored(recordId);
    } catch (readError) {
      return {
        ok: false,
        code: "mission_commit_unknown",
        uncertain: true,
        pending: true,
        committed: null,
        operationId,
        provenRollback: false,
        error: String(error?.message || error).slice(0, 200),
        readError: String(readError?.message || readError).slice(0, 120)
      };
    }
    if (!latest) {
      return {
        ok: false,
        code: "mission_commit_unknown",
        uncertain: true,
        pending: true,
        committed: null,
        operationId,
        provenRollback: false,
        error: String(error?.message || error).slice(0, 200)
      };
    }
    const matchesNext = latest.version === nextVersion &&
      latest.record?.status === currentStatus &&
      latest.record?.updatedAt === at &&
      canonicalApprovalJson(latest.record?.approvals) === canonicalApprovalJson(nextRecord.approvals);
    if (matchesNext) {
      if (!withEvent) return { ok: true, version: nextVersion, record: latest.record, recovered: true, reconciled: true, operationId };
      let verified;
      try {
        verified = metadataEventDurable(await eventsAfter(recordId, baselineSeq), event, lifecycle);
      } catch (verifyError) {
        return {
          ok: false,
          code: "mission_commit_unknown",
          uncertain: true,
          pending: true,
          committed: true,
          operationId,
          provenRollback: false,
          error: String(error?.message || error).slice(0, 200),
          readError: String(verifyError?.message || verifyError).slice(0, 120),
          version: nextVersion,
          currentStatus
        };
      }
      if (!verified) {
        return {
          ok: false,
          code: "mission_approval_event_not_durable",
          committed: true,
          uncertain: false,
          provenRollback: false,
          operationId,
          current: latest,
          currentStatus
        };
      }
      return {
        ok: true,
        version: nextVersion,
        record: latest.record,
        recovered: true,
        reconciled: true,
        operationId,
        event: { type: event.type, payload: JSON.parse(event.payload) }
      };
    }
    const matchesCurrent = latest.version === version &&
      latest.record?.status === currentStatus &&
      canonicalApprovalJson(latest.record?.approvals) === canonicalApprovalJson(current.record?.approvals);
    if (matchesCurrent) {
      return {
        ok: false,
        code: transitionErrorCode(error, currentStatus),
        error: String(error?.message || error).slice(0, 200),
        current: latest,
        currentStatus,
        committed: false,
        provenRollback: true,
        operationId
      };
    }
    return {
      ok: false,
      code: "mission_commit_unknown",
      uncertain: true,
      pending: true,
      committed: null,
      operationId,
      provenRollback: false,
      error: String(error?.message || error).slice(0, 200)
    };
  }

  async function reconcileTransitionFailure({
    error, record, version, currentStatus, nextVersion, at, transitionId,
    eventBaselineSeq, primaryEvent, extraEvent, ownerApprovalCheck, type
  }) {
    let stored = null;
    try {
      stored = await getStored(record.id);
    } catch (readError) {
      return {
        ok: false,
        code: "mission_commit_unknown",
        uncertain: true,
        pending: true,
        committed: null,
        operationId: transitionId,
        provenRollback: false,
        error: String(error?.message || error).slice(0, 200),
        readError: String(readError?.message || readError).slice(0, 120)
      };
    }
    if (!stored) {
      return {
        ok: false,
        code: "mission_commit_unknown",
        uncertain: true,
        pending: true,
        committed: null,
        operationId: transitionId,
        provenRollback: false,
        error: String(error?.message || error).slice(0, 200)
      };
    }
    const matchesNext = stored.version === nextVersion &&
      stored.record?.status === record.status &&
      stored.record?.updatedAt === at;
    if (matchesNext) {
      try {
        const ledgerRows = await query(
          "SELECT consumed_at, consumed_version FROM " + MISSION_TRANSITION_TABLE +
            " WHERE mission_id = ? AND expected_version = ? AND transition_id = ? LIMIT 1",
          [record.id, version, transitionId]
        );
        const ledger = ledgerRows?.[0];
        const ledgerOk = ledger && ledger.consumed_at !== null && ledger.consumed_at !== undefined &&
          Number(ledger.consumed_version) === nextVersion;
        const verified = transitionEventsDurable(
          await eventsAfter(record.id, eventBaselineSeq), primaryEvent, extraEvent, record.status, ownerApprovalCheck
        );
        if (ledgerOk && verified.ok) {
          return { ok: true, version: nextVersion, record: stored.record, recovered: true, reconciled: true, operationId: transitionId };
        }
        return {
          ok: false,
          code: record.status === "completed" ? "mission_completion_event_not_durable" : "mission_event_not_durable",
          committed: true,
          uncertain: false,
          provenRollback: false,
          operationId: transitionId,
          version: nextVersion,
          current: stored,
          currentStatus: stored.record?.status ?? null
        };
      } catch (verifyError) {
        return {
          ok: false,
          code: "mission_commit_unknown",
          uncertain: true,
          pending: true,
          committed: true,
          operationId: transitionId,
          provenRollback: false,
          error: String(error?.message || error).slice(0, 200),
          readError: String(verifyError?.message || verifyError).slice(0, 120),
          version: nextVersion
        };
      }
    }
    const matchesCurrent = stored.version === version && stored.record?.status === currentStatus;
    if (matchesCurrent) {
      const cleanup = type === "owner_approval"
        ? await discardPendingTransition(record.id, version, transitionId)
        : { ok: true, discarded: 0 };
      if (!cleanup.ok) {
        return {
          ok: false,
          code: "mission_commit_unknown",
          uncertain: true,
          pending: true,
          committed: null,
          provenRollback: false,
          operationId: transitionId,
          cleanupFailed: true,
          error: String(error?.message || error).slice(0, 200)
        };
      }
      if (type === "owner_approval" && cleanup.discarded === 0) {
        // Our pending claim was superseded or removed by another operation. The nonce stays spent
        // and the caller must not report rollback or release the authorization.
        return {
          ok: false,
          code: "mission_transition_conflict",
          error: String(error?.message || error).slice(0, 200),
          committed: false,
          provenRollback: false,
          operationId: transitionId
        };
      }
      return {
        ok: false,
        code: transitionErrorCode(error, record.status),
        error: String(error?.message || error).slice(0, 200),
        committed: false,
        provenRollback: true,
        operationId: transitionId,
        ...(cleanup.ok ? {} : { cleanupFailed: true })
      };
    }
    return {
      ok: false,
      code: "mission_commit_unknown",
      uncertain: true,
      pending: true,
      committed: null,
      operationId: transitionId,
      provenRollback: false,
      error: String(error?.message || error).slice(0, 200)
    };
  }

  async function removePendingOutbox(missionId, eventType) {
    try {
      await query(
        "DELETE FROM " + MISSION_INTAKE_OUTBOX_TABLE + " WHERE mission_id = ? AND event_type = ? AND state = 'pending'",
        [String(missionId), String(eventType)]
      );
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  function canonicalPayloadDigest(payload) {
    return createHash("sha256").update(canonicalApprovalJson(payload ?? {})).digest("hex");
  }

  function intakePayloadMatchesRecord(record, payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    for (const key of ["tasks", "milestones", "approvals"]) {
      if (!Array.isArray(record?.[key])) continue;
      if (!Number.isInteger(payload[key]) || payload[key] !== record[key].length) return false;
    }
    return true;
  }

  async function verifyDurableIntake({ missionId, operationId, requestedDigest, requireOutbox = true }) {
    let outboxRows;
    try {
      outboxRows = await query(
        "SELECT operation_id, mission_id, event_type, payload_json, payload_digest, state FROM " + MISSION_INTAKE_OUTBOX_TABLE +
          " WHERE mission_id = ? AND event_type = 'mission.planned' LIMIT 2",
        [String(missionId)]
      );
    } catch (error) {
      return { ok: false, code: "mission_commit_unknown", uncertain: true, committed: null, provenRollback: false, operationId, error: String(error?.message || error).slice(0, 200) };
    }
    if ((outboxRows || []).length > 1) return { ok: false, code: "mission_outbox_inconsistent", committed: true, provenRollback: false, operationId };
    const outbox = outboxRows?.[0] || null;
    if (!outbox && requireOutbox) {
      return { ok: false, code: "mission_outbox_inconsistent", committed: true, provenRollback: false, operationId };
    }
    if (outbox) {
      if (String(outbox.operation_id) !== String(operationId)) {
        return { ok: false, code: "mission_intake_operation_conflict", conflict: true, committed: true, provenRollback: false, operationId };
      }
      if (String(outbox.event_type) !== "mission.planned" || String(outbox.mission_id) !== String(missionId)) {
        return { ok: false, code: "mission_outbox_inconsistent", committed: true, provenRollback: false, operationId };
      }
      const storedOutboxDigest = canonicalPayloadDigest(parse(outbox.payload_json));
      if ((String(outbox.payload_digest) !== "legacy-unbound" && String(outbox.payload_digest) !== requestedDigest) ||
          storedOutboxDigest !== requestedDigest) {
        return { ok: false, code: "mission_intake_payload_conflict", conflict: true, committed: true, provenRollback: false, operationId };
      }
      if (outbox.state !== "emitted") {
        return { ok: false, code: "mission_outbox_inconsistent", committed: true, provenRollback: false, operationId };
      }
    }
    let stored;
    let events;
    try {
      stored = await getStored(missionId);
      events = stored ? await eventsAfter(missionId, 0) : [];
    } catch (error) {
      return { ok: false, code: "mission_commit_unknown", uncertain: true, committed: true, provenRollback: false, operationId, error: String(error?.message || error).slice(0, 200) };
    }
    if (!stored) return { ok: false, code: "mission_commit_unknown", uncertain: true, committed: null, provenRollback: false, operationId };
    const planned = events.filter(item => item.type === "mission.planned");
    if (planned.length === 0) {
      return { ok: false, code: "mission_event_not_durable", committed: true, uncertain: false, provenRollback: false, operationId, record: stored.record, version: stored.version };
    }
    if (planned.length !== 1) {
      return { ok: false, code: "mission_event_payload_mismatch", committed: true, uncertain: false, provenRollback: false, operationId, record: stored.record, version: stored.version };
    }
    const durablePayload = planned[0].payload;
    const durableDigest = canonicalPayloadDigest(durablePayload);
    if (durableDigest !== requestedDigest) {
      return { ok: false, code: "mission_intake_payload_conflict", conflict: true, committed: true, uncertain: false, provenRollback: false, operationId, record: stored.record, version: stored.version };
    }
    if (outbox && canonicalPayloadDigest(parse(outbox.payload_json)) !== durableDigest) {
      return { ok: false, code: "mission_event_payload_mismatch", committed: true, uncertain: false, provenRollback: false, operationId, record: stored.record, version: stored.version };
    }
    if (!intakePayloadMatchesRecord(stored.record, durablePayload)) {
      return { ok: false, code: "mission_event_payload_mismatch", committed: true, uncertain: false, provenRollback: false, operationId, record: stored.record, version: stored.version };
    }
    return {
      ok: true,
      record: stored.record,
      version: stored.version,
      event: { type: "mission.planned", payload: durablePayload },
      operationId
    };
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

    /**
     * Atomic mission intake with durable planned-event outbox. The outbox row is written before
     * the mission insert; the insert trigger emits mission.planned and marks the row emitted in
     * the same statement transaction. If the trigger fails, the mission insert rolls back and
     * the pending outbox row remains for a deterministic retry.
     */
    async createIntake(record, options = {}) {
      const normalized = normalizeNewRecord(record);
      if (!normalized.ok) return { created: false, code: normalized.code, record: null, version: null };
      const storedRecord = normalized.record;
      const event = options?.event && typeof options.event === "object"
        ? { type: String(options.event.type || ""), payload: options.event.payload && typeof options.event.payload === "object" && !Array.isArray(options.event.payload) ? options.event.payload : {} }
        : { type: "", payload: {} };
      if (event.type !== "mission.planned") {
        return { created: false, code: "mission_intake_event_invalid", record: null, version: null };
      }
      const schema = await transitionSchemaState();
      if (!schema.ready) {
        return { created: false, code: "mission_transition_schema_unavailable", missing: schema.missing, record: null, version: null };
      }
      const claim = options?.claim || null;
      let claimKey = "";
      let claimToken = "";
      let generation = NaN;
      if (claim) {
        claimKey = String(claim.claimKey || "");
        claimToken = String(claim.claimToken || "");
        generation = Number(claim.generation);
        const clientId = String(claim.clientId || "");
        const idempotencyKey = String(claim.idempotencyKey || "");
        if (!claimKey || !claimToken || !Number.isInteger(generation) || !clientId || !idempotencyKey) {
          return { created: false, code: "acceptance_claim_arguments_required", record: null, version: null };
        }
        if (String(claim.missionId || "") !== String(storedRecord.id)) {
          return { created: false, code: "acceptance_claim_mismatch", record: null, version: null };
        }
      }
      const operationId = String(options.operationId || `intake:${storedRecord.id}:${event.type}`);
      const payloadJson = canonicalApprovalJson(event.payload);
      const payloadDigest = canonicalPayloadDigest(event.payload);
      const existing = await getStored(storedRecord.id);
      if (existing) {
        const prior = await verifyDurableIntake({ missionId: storedRecord.id, operationId, requestedDigest: payloadDigest, requireOutbox: false });
        if (!prior.ok) {
          return { created: false, ...prior, record: prior.record || existing.record, version: prior.version ?? existing.version, operationId };
        }
        return { created: false, replay: true, record: prior.record, version: prior.version, event: prior.event, operationId };
      }
      const at = now();
      let ownsOutbox = false;
      let outbox = null;
      try {
        const insertedOutbox = await query(
          "INSERT INTO " + MISSION_INTAKE_OUTBOX_TABLE +
            " (operation_id, mission_id, event_type, payload_json, payload_digest, state, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?) RETURNING operation_id",
          [operationId, storedRecord.id, event.type, payloadJson, payloadDigest, at]
        );
        ownsOutbox = Array.isArray(insertedOutbox) && insertedOutbox.length === 1;
      } catch (insertError) {
        let rows;
        try {
          rows = await query(
            "SELECT operation_id, mission_id, event_type, payload_json, payload_digest, state FROM " + MISSION_INTAKE_OUTBOX_TABLE +
              " WHERE operation_id = ? OR (mission_id = ? AND event_type = ?) LIMIT 2",
            [operationId, storedRecord.id, event.type]
          );
        } catch (readError) {
          return {
            created: false, code: "mission_commit_unknown", uncertain: true, pending: true, committed: null,
            operationId, provenRollback: false, record: null, version: null,
            error: String(insertError?.message || insertError).slice(0, 200),
            readError: String(readError?.message || readError).slice(0, 120)
          };
        }
        if (!rows || rows.length === 0) {
          return { created: false, code: transitionErrorCode(insertError, null), error: String(insertError?.message || insertError).slice(0, 200), record: null, version: null, operationId };
        }
        if (rows.length > 1) {
          return { created: false, code: "mission_outbox_inconsistent", conflict: true, record: null, version: null, operationId };
        }
        outbox = rows[0];
      }
      if (!outbox) {
        try {
          const rows = await query(
            "SELECT operation_id, mission_id, event_type, payload_json, payload_digest, state FROM " + MISSION_INTAKE_OUTBOX_TABLE +
              " WHERE operation_id = ? LIMIT 1",
            [operationId]
          );
          outbox = rows?.[0] || null;
        } catch (error) {
          return {
            created: false, code: "mission_commit_unknown", uncertain: true, pending: true, committed: null,
            operationId, provenRollback: false, record: null, version: null,
            error: String(error?.message || error).slice(0, 200)
          };
        }
      }
      if (!outbox) return { created: false, code: "mission_outbox_inconsistent", provenRollback: true, record: null, version: null, operationId };
      if (String(outbox.operation_id) !== operationId || String(outbox.mission_id) !== storedRecord.id || String(outbox.event_type) !== event.type) {
        return { created: false, code: "mission_intake_operation_conflict", conflict: true, record: null, version: null, operationId };
      }
      if ((outbox.payload_digest !== "legacy-unbound" && String(outbox.payload_digest) !== payloadDigest) ||
          canonicalPayloadDigest(parse(outbox.payload_json)) !== payloadDigest ||
          canonicalApprovalJson(parse(outbox.payload_json)) !== payloadJson) {
        return { created: false, code: "mission_intake_payload_conflict", conflict: true, record: null, version: null, operationId };
      }
      if (!["pending", "emitted"].includes(outbox.state)) {
        return { created: false, code: "mission_outbox_inconsistent", record: null, version: null, operationId };
      }
      if (outbox.state === "emitted") {
        const prior = await verifyDurableIntake({ missionId: storedRecord.id, operationId, requestedDigest: payloadDigest, requireOutbox: true });
        if (!prior.ok) return { created: false, ...prior, operationId };
        return { created: false, replay: true, record: prior.record, version: prior.version, event: prior.event, operationId };
      }
      const insertParams = [
        storedRecord.id, storedRecord.project, storedRecord.status, normalized.version, JSON.stringify(storedRecord),
        storedRecord.createdAt || at, storedRecord.updatedAt || at
      ];
      try {
        if (claim) {
          insertParams.push(claimKey, claimToken, generation, storedRecord.id, String(claim.clientId || ""), String(claim.idempotencyKey || ""));
          const rows = await query(
            "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) " +
              "SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (" +
              "SELECT 1 FROM habitat_ax_acceptance_claims WHERE claim_key = ? AND claim_token = ? AND generation = ? " +
              "AND mission_id = ? AND client_id = ? AND idempotency_key = ?) RETURNING id",
            insertParams
          );
          if (!Array.isArray(rows) || rows.length !== 1) {
            let stored = null;
            try { stored = await getStored(storedRecord.id); } catch { stored = null; }
            if (ownsOutbox && !stored) await removePendingOutbox(storedRecord.id, event.type);
            if (await this.claimLost(claimKey, claimToken, generation)) {
              return { created: false, claimLost: true, code: "acceptance_claim_lost", record: null, version: null };
            }
            if (stored) {
              const prior = await verifyDurableIntake({ missionId: storedRecord.id, operationId, requestedDigest: payloadDigest, requireOutbox: true });
              if (!prior.ok) return { created: false, ...prior, record: prior.record || stored.record, version: prior.version ?? stored.version, operationId };
              return { created: false, replay: true, record: prior.record, version: prior.version, event: prior.event, operationId };
            }
            return { created: false, code: "mission_create_failed", record: null, version: null, operationId };
          }
        } else {
          await query(
            "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            insertParams
          );
        }
      } catch (error) {
        let stored = null;
        try {
          stored = await getStored(storedRecord.id);
        } catch (readError) {
          return {
            created: false, code: "mission_commit_unknown", uncertain: true, pending: true, committed: null,
            operationId, provenRollback: false, record: null, version: null,
            error: String(error?.message || error).slice(0, 200),
            readError: String(readError?.message || readError).slice(0, 120)
          };
        }
        if (stored) {
          if (claim) {
            const lost = await this.claimLost(claimKey, claimToken, generation);
            if (lost) {
              return { created: false, claimLost: true, code: "acceptance_claim_lost", record: null, version: null };
            }
          }
          const prior = await verifyDurableIntake({ missionId: storedRecord.id, operationId, requestedDigest: payloadDigest, requireOutbox: true });
          if (prior.ok) {
            if (/UNIQUE|PRIMARY|mission_identity_conflict/i.test(String(error?.message || error))) {
              return { created: false, replay: true, record: prior.record, version: prior.version, event: prior.event, operationId };
            }
            return { created: true, recovered: true, reconciled: true, record: prior.record, version: prior.version, event: prior.event, operationId };
          }
          return { created: false, ...prior, record: prior.record || stored.record, version: prior.version ?? stored.version, operationId };
        }
        return {
          created: false,
          code: transitionErrorCode(error, null),
          error: String(error?.message || error).slice(0, 200),
          operationId,
          committed: false,
          provenRollback: true,
          record: null,
          version: null
        };
      }
      const verified = await verifyDurableIntake({ missionId: storedRecord.id, operationId, requestedDigest: payloadDigest, requireOutbox: true });
      if (!verified.ok) {
        return { created: false, ...verified, operationId };
      }
      return { created: true, record: verified.record, version: verified.version, event: verified.event, operationId };
    },

    /** Read-only reconciliation for approval/nonce/event state after an ambiguous outcome. */
    async reconcileApproval({ missionId, approvalId = null, nonce = null, decision = null } = {}) {
      if (!missionId) return { ok: false, code: "mission_record_invalid" };
      let loaded = null;
      try {
        loaded = await getStored(missionId);
      } catch (error) {
        return { ok: false, code: "mission_commit_unknown", uncertain: true, error: String(error?.message || error).slice(0, 200) };
      }
      if (!loaded) return { ok: false, code: "mission_missing" };
      let nonceRecord = null;
      if (nonce) {
        try {
          const rows = await query(
            "SELECT nonce, mission_id, approval_id, task_id, status, decision FROM habitat_ax_approval_nonces WHERE nonce = ? LIMIT 1",
            [String(nonce)]
          );
          nonceRecord = rows?.[0] || null;
        } catch (error) {
          return { ok: false, code: "mission_commit_unknown", uncertain: true, error: String(error?.message || error).slice(0, 200) };
        }
      }
      const approvals = Array.isArray(loaded.record?.approvals) ? loaded.record.approvals : [];
      let approval = approvalId ? approvals.find(item => item.id === approvalId) : null;
      if (!approval && nonceRecord?.approval_id) approval = approvals.find(item => item.id === nonceRecord.approval_id) || null;
      const targetApprovalId = approval?.id || approvalId || nonceRecord?.approval_id || null;
      const expectedStatus = decision === "approve" ? "approved" : decision === "reject" ? "rejected" : decision === "revoke" ? "revoked" : null;
      const expectedEventType = decision === "approve" ? APPROVAL_EVENT_TYPES.approved : decision === "reject" ? APPROVAL_EVENT_TYPES.rejected : decision === "revoke" ? APPROVAL_EVENT_TYPES.revoked : null;
      let events = [];
      try {
        events = await eventsAfter(missionId, 0);
      } catch (error) {
        return { ok: false, code: "mission_commit_unknown", uncertain: true, error: String(error?.message || error).slice(0, 200) };
      }
      const approvalEvents = events.filter(item =>
        [APPROVAL_EVENT_TYPES.approved, APPROVAL_EVENT_TYPES.rejected, APPROVAL_EVENT_TYPES.revoked].includes(item.type) &&
        (!targetApprovalId || String(item.payload?.approvalId || "") === String(targetApprovalId))
      );
      const expectedNonceDecision = decision === "approve" ? "approve" : decision === "reject" ? "reject" : null;
      const expectedNonceStatus = decision === "revoke" ? "revoked" : "consumed";
      const nonceBound = nonceRecord
        ? String(nonceRecord.status || "") === expectedNonceStatus &&
          String(nonceRecord.mission_id) === String(missionId) &&
          (!targetApprovalId || String(nonceRecord.approval_id || "") === String(targetApprovalId)) &&
          (!expectedNonceDecision || String(nonceRecord.decision || "") === expectedNonceDecision)
        : false;
      const eventDurable = expectedEventType
        ? events.some(item => item.type === expectedEventType &&
            String(item.payload?.approvalId || "") === String(targetApprovalId) &&
            (decision === "revoke" || !nonce || String(item.payload?.nonce || "") === String(nonce)))
        : true;
      let ledgerRow = null;
      if (decision === "approve" || decision === "reject") {
        if (!nonce) return { ok: false, code: "mission_commit_unknown", uncertain: true, error: "approval_nonce_required_for_reconciliation" };
        try {
          const rows = await query(
            "SELECT transition_id, consumed_at, consumed_version FROM habitat_ax_mission_transitions " +
              "WHERE mission_id = ? AND transition_type = 'owner_approval' " +
              "AND json_extract(event_payload_json, '$.nonce') = ? " +
              "AND json_extract(event_payload_json, '$.approvalId') = ? LIMIT 1",
            [String(missionId), String(nonce), String(targetApprovalId || "")]
          );
          ledgerRow = rows?.[0] || null;
        } catch (error) {
          return { ok: false, code: "mission_commit_unknown", uncertain: true, error: String(error?.message || error).slice(0, 200) };
        }
      }
      const status = approval?.status || null;
      const ledgerPresent = Boolean(ledgerRow);
      const ledgerCommitted = ledgerRow
        ? ledgerRow.consumed_at !== null && ledgerRow.consumed_at !== undefined && Number(ledgerRow.consumed_version) >= 2
        : null;
      const revocationNonceConsistent = decision === "revoke" ? (!nonce || nonceRecord?.status === "revoked") : true;
      const ledgerOkay = ledgerPresent ? ledgerCommitted === true : decision !== "reject" && decision !== "approve" ? true : decision === "approve";
      const committed = expectedStatus ? status === expectedStatus : null;
      const resolved = expectedStatus
        ? Boolean(committed && eventDurable && nonceBound && revocationNonceConsistent && ledgerOkay)
        : true;
      return {
        ok: true,
        missionId,
        approvalId: targetApprovalId,
        status,
        missionStatus: loaded.record?.status ?? null,
        version: loaded.version,
        nonceStatus: nonceRecord?.status || null,
        nonceBound,
        eventTypes: approvalEvents.map(item => item.type),
        expectedEventType,
        eventDurable,
        transitionLedgerPresent: ledgerPresent,
        transitionLedgerCommitted: ledgerCommitted,
        operationId: ledgerRow?.transition_id || (nonce ? approvalOperationRef(missionId, nonce) : null),
        committed,
        resolved
      };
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
      const currentIdentities = validateApprovalIdentitySet(current.record?.approvals);
      if (!currentIdentities.ok) {
        return { ...currentIdentities, current, currentStatus, committed: false, provenRollback: true };
      }
      const nextIdentities = validateApprovalIdentitySet(record.approvals);
      if (!nextIdentities.ok) {
        return { ...nextIdentities, current, currentStatus, committed: false, provenRollback: true };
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
      let ownerApprovalCheck = null;
      if (type === "owner_approval") {
        ownerApprovalCheck = validateOwnerApprovalTransition({
          currentRecord: current.record,
          nextRecord,
          events: [{ type: primaryEvent.type, payloadObject: primaryEvent.payloadObject }, { type: extraEvent.type, payloadObject: extraEvent.payloadObject }],
          authority
        });
        if (!ownerApprovalCheck.ok) {
          return { ...ownerApprovalCheck, current, currentStatus, committed: false, provenRollback: true };
        }
        const decision = ownerApprovalCheck.decision === "reject" ? "reject" : "approve";
        const nonceRows = await query(
          "SELECT nonce FROM habitat_ax_approval_nonces WHERE nonce = ? AND mission_id = ? AND approval_id = ? AND status = 'consumed' AND decision = ? LIMIT 1",
          [ownerApprovalCheck.nonce, record.id, ownerApprovalCheck.approvalId, decision]
        );
        if (!(nonceRows || []).length) {
          return {
            ok: false,
            code: "mission_approval_event_authorization_required",
            detail: "consumed_nonce_required",
            current,
            currentStatus,
            committed: false,
            provenRollback: true
          };
        }
      } else {
        const approvalChange = approvalDiff(current.record, record);
        if (approvalChange.hasChanges) {
          return {
            ok: false,
            code: "mission_approval_metadata_immutable",
            current,
            currentStatus,
            committed: false,
            provenRollback: true
          };
        }
      }
      const recordJson = JSON.stringify(nextRecord);
      // Operation identity covers every field the pending ledger row will contain, so two distinct
      // owner signatures for the same mission/version cannot alias one pending claim. Retrying the
      // exact same operation derives the same id; a competing operation has a different id and is
      // fenced out of the conditional mission update below.
      const transitionId = "mt_" + createHash("sha256")
        .update(canonicalApprovalJson({
          missionId: record.id, version, fromStatus: currentStatus, toStatus: record.status, type,
          actor: policy.actor ?? null,
          authority: authority ?? {}, evidence: evidence ?? {},
          event: primaryEvent.type ? { type: primaryEvent.type, payload: primaryEvent.payloadObject ?? {} } : null,
          extraEvent: extraEvent.type ? { type: extraEvent.type, payload: extraEvent.payloadObject ?? {} } : null
        }))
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
          // The insert may have committed before the transport failed. Keep the nonce spent and
          // report an uncertain pending outcome; the same operation can resume from durable state.
          return {
            ok: false, code: transitionErrorCode(error, record.status), uncertain: true, pending: true,
            committed: null, provenRollback: false, operationId: transitionId,
            error: String(error?.message || error).slice(0, 200)
          };
        }
        if (!Array.isArray(inserted) || inserted.length !== 1) {
          const existingRows = await query(
            "SELECT transition_id, from_status, to_status, expected_version, next_version, transition_type, actor, " +
              "authority_json, evidence_json, event_type, event_payload_json, extra_event_type, extra_event_payload_json, created_at, consumed_at " +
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
          if (!matches) {
            const replaced = await replaceStalePendingTransition({
              existing, transitionId, record, version, currentStatus, nextVersion,
              type, policy, authorityJson, evidenceJson, primaryEvent, extraEvent, at
            });
            if (!replaced) return { ok: false, code: "mission_transition_conflict", current, currentStatus };
          }
        }
        let eventBaselineSeq = 0;
        if (primaryEvent.type || extraEvent.type) {
          try {
            eventBaselineSeq = await maxEventSeq(record.id);
          } catch (error) {
            return { ok: false, code: "mission_save_failed", error: String(error?.message || error).slice(0, 200), committed: false, provenRollback: true };
          }
        }
        let rows;
        try {
          rows = await query(
            "UPDATE habitat_ax_missions SET status = ?, version = ?, record_json = ?, updated_at = ? " +
              "WHERE id = ? AND version = ? AND status = ? " +
              "AND EXISTS (SELECT 1 FROM habitat_ax_mission_transitions t WHERE t.mission_id = ? " +
              "AND t.expected_version = ? AND t.transition_id = ? AND t.consumed_at IS NULL) RETURNING version",
            [record.status, nextVersion, recordJson, at, record.id, version, currentStatus, record.id, version, transitionId]
          );
        } catch (error) {
          return await reconcileTransitionFailure({
            error, record, version, currentStatus, nextVersion, at, transitionId,
            eventBaselineSeq, primaryEvent, extraEvent, ownerApprovalCheck, type
          });
        }
        if ((rows || []).length === 1) {
          if (primaryEvent.type || extraEvent.type) {
            let verified;
            try {
              verified = transitionEventsDurable(await eventsAfter(record.id, eventBaselineSeq), primaryEvent, extraEvent, record.status, ownerApprovalCheck);
            } catch (error) {
              return {
                ok: false,
                code: "mission_commit_unknown",
                uncertain: true,
                pending: true,
                committed: true,
                operationId: transitionId,
                provenRollback: false,
                error: String(error?.message || error).slice(0, 200),
                version: nextVersion
              };
            }
            if (!verified.ok) {
              return {
                ok: false,
                code: record.status === "completed" ? "mission_completion_event_not_durable" : "mission_event_not_durable",
                committed: true,
                uncertain: false,
                provenRollback: false,
                operationId: transitionId,
                version: nextVersion
              };
            }
          }
          return { ok: true, version: nextVersion, record: nextRecord };
        }
                const cleanup = type === "owner_approval"
          ? await discardPendingTransition(record.id, version, transitionId)
          : { ok: true, discarded: 0 };
        const latest = await this.get(record.id);
        if (!latest) return { ok: false, code: "mission_missing", current: null };
        const latestStatus = latest.record?.status ?? null;
        if (!isCanonicalMissionStatus(latestStatus)) return { ok: false, code: "mission_status_invalid", current: latest, currentStatus: latestStatus };
        if (latestStatus !== currentStatus) return { ok: false, code: "mission_not_active", current: latest, currentStatus: latestStatus };
        const claimSuperseded = type === "owner_approval" && cleanup.ok && cleanup.discarded === 0;
        return {
          ok: false,
          code: claimSuperseded ? "mission_transition_conflict" : (latest.version !== version ? "mission_conflict" : "mission_status_conflict"),
          current: latest, currentStatus: latestStatus,
          committed: false,
          ...(type === "owner_approval" ? { provenRollback: false } : {}),
          ...(cleanup.ok ? {} : { cleanupFailed: true, cleanupUncertain: true })
        };
      }
    },

    /** Indexed replay lookup. The registry is authoritative; a nonce is spent once its row exists. */
    async nonceUsed(nonce) {
      const rows = await query("SELECT 1 AS used FROM " + NONCE_TABLE + " WHERE nonce = ? LIMIT 1", [String(nonce)]);
      return (rows || []).length > 0;
    },

    async consumeNonce(entry = {}, options = {}) {
      const nonce = String(entry.nonce || "");
      if (!nonce) return { ok: false, code: "owner_attestation_invalid" };
      const at = now();
      const normalized = {
        nonce,
        keyId: entry.keyId ? String(entry.keyId).slice(0, 64) : null,
        missionId: String(entry.missionId || ""),
        approvalId: entry.approvalId ? String(entry.approvalId).slice(0, 200) : null,
        taskId: entry.taskId ? String(entry.taskId).slice(0, 120) : null,
        decision: entry.decision === "reject" ? "reject" : "approve",
        issuedAt: entry.issuedAt ? String(entry.issuedAt) : null,
        expiresAt: entry.expiresAt ? String(entry.expiresAt) : null
      };
      try {
        await query(
          "INSERT INTO " + NONCE_TABLE + " (nonce, key_id, mission_id, approval_id, task_id, decision, issued_at, expires_at, consumed_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'consumed')",
          [
            normalized.nonce, normalized.keyId, normalized.missionId, normalized.approvalId, normalized.taskId,
            normalized.decision, normalized.issuedAt, normalized.expiresAt, at
          ]
        );
        return { ok: true, nonce, consumedAt: at };
      } catch (error) {
        let existing = null;
        try {
          const rows = await query(
            "SELECT nonce, key_id, mission_id, approval_id, task_id, decision, issued_at, expires_at, status, consumed_at FROM " + NONCE_TABLE + " WHERE nonce = ? LIMIT 1",
            [nonce]
          );
          existing = rows?.[0] || null;
        } catch {
          throw error;
        }
        if (existing) {
          const sameOperation = options?.allowSameOperation === true &&
            existing.status === "consumed" &&
            String(existing.mission_id || "") === normalized.missionId &&
            (existing.approval_id ?? null) === normalized.approvalId &&
            (existing.task_id ?? null) === normalized.taskId &&
            String(existing.decision || "") === normalized.decision &&
            (existing.key_id ?? null) === normalized.keyId &&
            (existing.issued_at ?? null) === normalized.issuedAt &&
            (existing.expires_at ?? null) === normalized.expiresAt;
          if (sameOperation) {
            return { ok: true, nonce, consumedAt: existing.consumed_at || at, resumed: true };
          }
          return { ok: false, code: "owner_attestation_replayed" };
        }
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
