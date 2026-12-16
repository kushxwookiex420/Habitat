import { createHash } from "node:crypto";
import { createD1RowQuery } from "./nexus-runtime.mjs";
import {
  MISSION_STATUSES,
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
 * Migration 0042 adds the database guards that enforce the same rules for direct SQL. When the
 * schema predates 0042 (legacy isolated test schemas), the repository still applies the identical
 * policy and compare-and-swap but cannot use the database trigger. Runtime/deployment must have 0042
 * applied; `verifySchema()` reports `transitionReady` separately.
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
  "habitat_ax_missions_transition_guard",
  "habitat_ax_missions_transition_audit",
  "habitat_ax_mission_transitions_update_guard",
  "habitat_ax_mission_transitions_delete_guard"
]);

export const NONCE_TABLE = "habitat_ax_approval_nonces";

const MISSION_TRANSITION_TABLE_DDL =
  "CREATE TABLE IF NOT EXISTS habitat_ax_mission_transitions (" +
  "transition_id TEXT PRIMARY KEY NOT NULL, mission_id TEXT NOT NULL, " +
  "from_status TEXT NOT NULL CHECK (from_status IN (" + missionStatusSqlList() + ")), " +
  "to_status TEXT NOT NULL CHECK (to_status IN (" + missionStatusSqlList() + ")), " +
  "expected_version INTEGER NOT NULL CHECK (typeof(expected_version) = 'integer' AND expected_version >= 1), " +
  "next_version INTEGER NOT NULL CHECK (typeof(next_version) = 'integer' AND next_version = expected_version + 1), " +
  "transition_type TEXT NOT NULL CHECK (transition_type IN ('execute','external_outcome','owner_approval','repair')), " +
  "actor TEXT NOT NULL CHECK (length(trim(actor)) > 0), " +
  "authority_json TEXT NOT NULL DEFAULT '{}', reason TEXT, evidence_json TEXT NOT NULL DEFAULT '{}', " +
  "event_type TEXT, event_payload_json TEXT, extra_event_type TEXT, extra_event_payload_json TEXT, " +
  "created_at TEXT NOT NULL, consumed_at TEXT, consumed_version INTEGER, UNIQUE (mission_id, expected_version))";

const CANONICAL_SQL = missionStatusSqlList();
const MISSION_TRANSITION_TRIGGER_DDL = Object.freeze([
  "CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_insert_guard BEFORE INSERT ON habitat_ax_missions BEGIN " +
    "SELECT CASE " +
    "WHEN NEW.status NOT IN (" + CANONICAL_SQL + ") THEN RAISE(ABORT, 'mission_status_invalid') " +
    "WHEN typeof(NEW.version) <> 'integer' OR NEW.version < 1 THEN RAISE(ABORT, 'mission_version_invalid') " +
    "WHEN json_valid(NEW.record_json) = 0 OR json_extract(NEW.record_json, '$.status') IS NOT NEW.status " +
    "OR json_extract(NEW.record_json, '$.version') IS NOT NEW.version THEN RAISE(ABORT, 'mission_record_mismatch') END; END",
  "CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_metadata_guard BEFORE UPDATE ON habitat_ax_missions " +
    "WHEN OLD.status = NEW.status BEGIN SELECT CASE " +
    "WHEN NEW.status NOT IN (" + CANONICAL_SQL + ") THEN RAISE(ABORT, 'mission_status_invalid') " +
    "WHEN typeof(NEW.version) <> 'integer' OR NEW.version <> OLD.version + 1 THEN RAISE(ABORT, 'mission_version_invalid') " +
    "WHEN json_valid(NEW.record_json) = 0 OR json_extract(NEW.record_json, '$.status') IS NOT NEW.status " +
    "OR json_extract(NEW.record_json, '$.version') IS NOT NEW.version THEN RAISE(ABORT, 'mission_record_mismatch') END; END",
  "CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_transition_guard BEFORE UPDATE ON habitat_ax_missions " +
    "WHEN OLD.status <> NEW.status BEGIN SELECT CASE " +
    "WHEN OLD.status NOT IN (" + CANONICAL_SQL + ") THEN RAISE(ABORT, 'mission_status_invalid') " +
    "WHEN NEW.status NOT IN (" + CANONICAL_SQL + ") THEN RAISE(ABORT, 'mission_status_invalid') " +
    "WHEN typeof(NEW.version) <> 'integer' OR NEW.version <> OLD.version + 1 THEN RAISE(ABORT, 'mission_version_invalid') " +
    "WHEN json_valid(NEW.record_json) = 0 OR json_extract(NEW.record_json, '$.status') IS NOT NEW.status " +
    "OR json_extract(NEW.record_json, '$.version') IS NOT NEW.version THEN RAISE(ABORT, 'mission_record_mismatch') " +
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
  if (/mission_version_invalid|CHECK constraint failed: (typeof|expected_version|next_version)/.test(message)) return "mission_version_invalid";
  if (/mission_record_mismatch/.test(message)) return "mission_record_mismatch";
  if (/mission_completion_event_required/.test(message)) return "mission_completion_event_required";
  if (/mission_transition_denied|mission_transition_immutable|mission_transition_audit_immutable/.test(message)) return "mission_transition_denied";
  if (/mission_event|habitat_ax_mission_events/i.test(message) || targetStatus === "completed") return "mission_completion_event_not_durable";
  return "mission_save_failed";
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
  let transitionTableCache = null;

  async function transitionSchemaReady() {
    if (transitionTableCache !== null) return transitionTableCache;
    try {
      await query("SELECT 1 AS ready FROM " + MISSION_TRANSITION_TABLE + " LIMIT 1");
      transitionTableCache = true;
    } catch (error) {
      if (/no such table/i.test(String(error?.message || ""))) transitionTableCache = false;
      else throw error;
    }
    return transitionTableCache;
  }

  async function getStored(id) {
    const rows = await query("SELECT version, record_json FROM habitat_ax_missions WHERE id = ?", [String(id)]);
    const row = rows?.[0];
    const record = row ? parse(row.record_json) : null;
    return record ? { record, version: Number(row.version) } : null;
  }

  async function legacyTransition({ id, recordJson, nextVersion, at, fromStatus, version, targetStatus, events }) {
    // Only reachable on a schema that predates migration 0042 (isolated legacy tests). The same
    // policy and exact status/version compare-and-swap are enforced. Atomic event coupling requires
    // migration 0042 triggers; on this legacy path events are appended after the accepted UPDATE.
    try {
      const rows = await query(
        "UPDATE habitat_ax_missions SET status = ?, version = ?, record_json = ?, updated_at = ? " +
          "WHERE id = ? AND version = ? AND status = ? RETURNING version",
        [targetStatus, nextVersion, recordJson, at, id, version, fromStatus]
      );
      if ((rows || []).length !== 1) {
        const current = await getStored(id);
        if (!current) return { ok: false, code: "mission_missing", current: null };
        const currentStatus = current.record?.status ?? null;
        if (!isCanonicalMissionStatus(currentStatus)) return { ok: false, code: "mission_status_invalid", current, currentStatus };
        if (currentStatus !== fromStatus) return { ok: false, code: "mission_not_active", current, currentStatus };
        if (current.version !== version) return { ok: false, code: "mission_conflict", current, currentStatus };
        return { ok: false, code: "mission_status_conflict", current, currentStatus };
      }
      for (const item of events) {
        await query(
          "INSERT INTO habitat_ax_mission_events (mission_id, at, type, payload_json) VALUES (?, ?, ?, ?)",
          [id, at, item.type, item.payload]
        );
      }
      return { ok: true, version: nextVersion };
    } catch (error) {
      return { ok: false, code: transitionErrorCode(error, targetStatus), error: String(error?.message || error).slice(0, 200) };
    }
  }

  return Object.freeze({
    adapter: "sql",
    durable: true,

    initialize() {
      if (!initializing) {
        initializing = (async () => {
          for (const statement of MISSION_DDL) await query(statement);
          // The legacy schema has no transition ledger; detect it lazily so migration 0042 applied
          // afterward is recognized without re-initializing the repository.
          transitionTableCache = null;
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
      const transitionReady = missing.length === 0 ? await transitionSchemaReady() : false;
      const triggerRows = transitionReady
        ? await query(
            "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN (" + MISSION_TRANSITION_TRIGGERS.map(() => "?").join(", ") + ")",
            MISSION_TRANSITION_TRIGGERS
          )
        : [];
      const triggerNames = new Set((triggerRows || []).map(row => row.name));
      const triggersReady = MISSION_TRANSITION_TRIGGERS.every(name => triggerNames.has(name));
      return {
        ok: MISSION_TABLE_NAMES.every(name => present.has(name)),
        missing,
        expected: MISSION_TABLE_NAMES.length,
        transitionReady,
        transitionTriggersReady: triggersReady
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
      if (options && Object.prototype.hasOwnProperty.call(options, "allowedStatuses")) {
        return { ok: false, code: "mission_transition_required", detail: "allowedStatuses_removed" };
      }
      const checkedVersion = validateExpectedVersion(expectedVersion);
      if (!checkedVersion.ok) return checkedVersion;
      if (!record || typeof record !== "object" || typeof record.id !== "string" || !record.id.trim()) {
        return { ok: false, code: "mission_record_invalid" };
      }
      if (!isCanonicalMissionStatus(record.status)) return { ok: false, code: "mission_status_invalid", status: record.status ?? null };
      const version = checkedVersion.version;
      const current = await this.get(record.id);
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
        return { ok: true, version: nextVersion, record: nextRecord };
      }
      const latest = await this.get(record.id);
      if (!latest) return { ok: false, code: "mission_missing", current: null };
      const latestStatus = latest.record?.status ?? null;
      if (!isCanonicalMissionStatus(latestStatus)) return { ok: false, code: "mission_status_invalid", current: latest, currentStatus: latestStatus };
      if (latestStatus !== currentStatus) return { ok: false, code: "mission_not_active", current: latest, currentStatus: latestStatus };
      return { ok: false, code: latest.version !== version ? "mission_conflict" : "mission_status_conflict", current: latest, currentStatus: latestStatus };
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
      const events = [primaryEvent, extraEvent].filter(item => item && item.type);

      if (await transitionSchemaReady()) {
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
          return { ok: false, code: transitionErrorCode(error, record.status), error: String(error?.message || error).slice(0, 200) };
        }
        if ((rows || []).length === 1) {
          return { ok: true, version: nextVersion, record: nextRecord };
        }
        const latest = await this.get(record.id);
        if (!latest) return { ok: false, code: "mission_missing", current: null };
        const latestStatus = latest.record?.status ?? null;
        if (!isCanonicalMissionStatus(latestStatus)) return { ok: false, code: "mission_status_invalid", current: latest, currentStatus: latestStatus };
        if (latestStatus !== currentStatus) return { ok: false, code: "mission_not_active", current: latest, currentStatus: latestStatus };
        return { ok: false, code: latest.version !== version ? "mission_conflict" : "mission_status_conflict", current: latest, currentStatus: latestStatus };
      }

      // Legacy schema without migration 0042: same policy + exact CAS, transaction for events when
      // the driver supports explicit SQLite transactions. Not used once 0042 is applied.
      const legacy = await legacyTransition({
        id: record.id, recordJson, nextVersion, at, fromStatus: currentStatus, version,
        targetStatus: record.status, events
      });
      if (!legacy.ok) return { ...legacy, current, currentStatus };
      return { ok: true, version: nextVersion, record: nextRecord, legacySchema: true };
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
