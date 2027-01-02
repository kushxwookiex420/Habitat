import {
  ACK_HEX64_RE,
  ACK_NONCE_RE,
  ACK_OPERATION,
  acknowledgementStatement,
  sha256Hex
} from "./ax-scheduler-overrun-ack.mjs";

/**
 * Durable acknowledgement registry (0036), confirmation state machine (0038) and single-claim
 * tracker (0037). State transitions are explicit and fail closed:
 *
 *   beginAcknowledgement                 durably records the single-use nonce row as pending; not claimable
 *   prepareAcknowledgementConfirmation   records one 'prepared' confirmation row with its exact audit
 *                                        payload; still NOT claimable
 *   confirmAcknowledgement               atomically moves 'prepared' -> 'confirmed' only when the exact
 *                                        prepared-confirmation audit row is already durable in
 *                                        control_events and the nonce is unexpired; only then is it
 *                                        executable
 *   claimAcknowledgement                 atomically claims one confirmed acknowledgement for exact fresh facts
 *
 * Durable confirmation and the audit service write are separate D1 HTTP calls, so they cannot be
 * one transaction. This is an honest recoverable state machine: a prepared row is never claimable,
 * finalization requires the durable audit row, retrying the same verified owner proof resumes the
 * same prepared confirmation (idempotent audit via dedupe key), and no path reopens a spent nonce.
 *
 * The nonce primary key is the replay boundary. There is deliberately no release/delete method:
 * once a proof is begun or claimed, every later failure requires a fresh signed proof, not a
 * reopened nonce. Query errors and malformed D1 envelopes fail closed as unavailable, never as
 * replay or success.
 */

export const SCHEDULER_ACK_TABLE = "habitat_ax_scheduler_overrun_ack_nonces";
export const SCHEDULER_ACK_MIGRATION = "0036_ax_scheduler_overrun_ack_nonces";
export const SCHEDULER_ACK_CLAIM_TABLE = "habitat_ax_scheduler_overrun_ack_claims";
export const SCHEDULER_ACK_CLAIM_MIGRATION = "0037_ax_scheduler_overrun_ack_claims";
export const SCHEDULER_ACK_CONFIRMATION_TABLE = "habitat_ax_scheduler_overrun_ack_confirmations";
export const SCHEDULER_ACK_CONFIRMATION_MIGRATION = "0038_ax_scheduler_overrun_ack_confirmations";
export const SCHEDULER_CONTROL_EVENTS_TABLE = "habitat_ax_control_events";
export const SCHEDULER_ACK_CONFIRMATION_COLUMNS = Object.freeze([
  "nonce", "ack_key", "statement_hash", "state",
  "audit_event_id", "audit_dedupe_key", "audit_event", "audit_actor",
  "audit_subject", "audit_detail", "audit_outcome",
  "prepared_at", "audited_at", "confirmed_at"
]);
export const SCHEDULER_ACK_CLAIM_INDEXES = Object.freeze([
  "habitat_ax_scheduler_overrun_ack_claims_token",
  "habitat_ax_scheduler_overrun_ack_claims_previous_run",
  "habitat_ax_scheduler_overrun_ack_claims_claimed_at"
]);
export const SCHEDULER_ACK_CONFIRMATION_INDEXES = Object.freeze([
  "habitat_ax_scheduler_overrun_ack_confirmations_confirmed_at"
]);

const ACK_COLUMNS =
  "ack_key, key_id, owner_device_id, operation, previous_run_id, previous_started_at, " +
  "previous_finished_at, max_tick_duration_ms, statement_hash, issued_at, expires_at";
const CLAIM_COLUMNS =
  "nonce, ack_key, key_id, owner_device_id, operation, previous_run_id, previous_started_at, " +
  "previous_finished_at, max_tick_duration_ms, statement_hash, issued_at, expires_at, " +
  "acknowledged_at, claim_token, claim_run_id, claimed_by, claimed_at";
const CONFIRMATION_COLUMNS =
  "nonce, ack_key, statement_hash, state, audit_event_id, audit_dedupe_key, audit_event, " +
  "audit_actor, audit_subject, audit_detail, audit_outcome, prepared_at, audited_at, confirmed_at";

// A confirmation is executable only when its state is 'confirmed' AND the exact audit row bound at
// preparation is durably present in the control-event log, including its subject and detail. The
// same predicate gates the atomic claim, finalization and every read-only diagnosis, so no
// partially confirmed or audit-failed row can be used.
function confirmedConfirmationPredicate(confirmationAlias, nonceAlias) {
  return confirmationAlias + ".nonce = " + nonceAlias + ".nonce " +
    "AND " + confirmationAlias + ".ack_key = " + nonceAlias + ".ack_key " +
    "AND " + confirmationAlias + ".statement_hash = " + nonceAlias + ".statement_hash " +
    "AND " + confirmationAlias + ".state = 'confirmed' " +
    "AND " + confirmationAlias + ".audited_at IS NOT NULL " +
    "AND " + confirmationAlias + ".confirmed_at IS NOT NULL " +
    "AND EXISTS (SELECT 1 FROM " + SCHEDULER_CONTROL_EVENTS_TABLE + " e " +
    "WHERE e.event_id = " + confirmationAlias + ".audit_event_id " +
    "AND e.dedupe_key = " + confirmationAlias + ".audit_dedupe_key " +
    "AND e.event = " + confirmationAlias + ".audit_event " +
    "AND e.actor = " + confirmationAlias + ".audit_actor " +
    "AND e.subject = " + confirmationAlias + ".audit_subject " +
    "AND e.detail = " + confirmationAlias + ".audit_detail " +
    "AND e.outcome = " + confirmationAlias + ".audit_outcome)";
}
const CONFIRMED_CONFIRMATION_PREDICATE = confirmedConfirmationPredicate("f", "n");
const CLAIM_CANDIDATE_PREDICATE = confirmedConfirmationPredicate("f2", "n2");

const INSERT_SQL =
  "INSERT INTO " + SCHEDULER_ACK_TABLE + " (" +
  "nonce, " + ACK_COLUMNS + ", consumed_at" +
  ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
  "ON CONFLICT(nonce) DO NOTHING RETURNING nonce";

// Atomic single-claim statement. The candidate is selected in one SQL statement, so two concurrent
// ticks can never claim the same nonce: the claim primary key and the NOT EXISTS both refuse it.
// Candidate selection AND the outer JOIN both require a confirmed row with its exact durable audit
// row, so a newer unconfirmed or audit-failed row can never shadow a confirmed eligible row.
const CLAIM_SQL =
  "INSERT INTO " + SCHEDULER_ACK_CLAIM_TABLE + " (" + CLAIM_COLUMNS + ") " +
  "SELECT n.nonce, n.ack_key, n.key_id, n.owner_device_id, n.operation, n.previous_run_id, " +
  "n.previous_started_at, n.previous_finished_at, n.max_tick_duration_ms, n.statement_hash, " +
  "n.issued_at, n.expires_at, n.consumed_at, ?, ?, ?, ? " +
  "FROM " + SCHEDULER_ACK_TABLE + " n " +
  "JOIN " + SCHEDULER_ACK_CONFIRMATION_TABLE + " f ON " + CONFIRMED_CONFIRMATION_PREDICATE + " " +
  "WHERE n.nonce = (SELECT n2.nonce FROM " + SCHEDULER_ACK_TABLE + " n2 " +
  "JOIN " + SCHEDULER_ACK_CONFIRMATION_TABLE + " f2 ON " + CLAIM_CANDIDATE_PREDICATE + " " +
  "WHERE n2.previous_run_id = ? AND n2.previous_started_at = ? AND n2.previous_finished_at = ? " +
  "AND n2.max_tick_duration_ms = ? AND n2.operation = ? AND n2.expires_at > ? " +
  "AND n2.owner_device_id IN (__OWNERS__) " +
  "AND NOT EXISTS (SELECT 1 FROM " + SCHEDULER_ACK_CLAIM_TABLE + " c WHERE c.nonce = n2.nonce OR (" +
  "c.previous_run_id = n2.previous_run_id AND c.previous_started_at = n2.previous_started_at AND " +
  "c.previous_finished_at = n2.previous_finished_at AND c.max_tick_duration_ms = n2.max_tick_duration_ms)) " +
  "ORDER BY n2.consumed_at DESC, n2.nonce ASC LIMIT 1) " +
  "ON CONFLICT(nonce) DO NOTHING RETURNING " + CLAIM_COLUMNS;

const CLAIMED_FOR_FACTS_SQL =
  "SELECT c.nonce FROM " + SCHEDULER_ACK_CLAIM_TABLE + " c JOIN " + SCHEDULER_ACK_TABLE + " n ON n.nonce = c.nonce " +
  "WHERE n.previous_run_id = ? AND n.previous_started_at = ? AND n.previous_finished_at = ? " +
  "AND n.max_tick_duration_ms = ? LIMIT 1";
const EXPIRED_FOR_FACTS_SQL =
  "SELECT n.nonce FROM " + SCHEDULER_ACK_TABLE + " n " +
  "WHERE n.previous_run_id = ? AND n.previous_started_at = ? AND n.previous_finished_at = ? " +
  "AND n.max_tick_duration_ms = ? AND n.expires_at <= ? LIMIT 1";
const ELIGIBLE_FOR_FACTS_SQL =
  "SELECT n.nonce FROM " + SCHEDULER_ACK_TABLE + " n " +
  "JOIN " + SCHEDULER_ACK_CONFIRMATION_TABLE + " f ON " + CONFIRMED_CONFIRMATION_PREDICATE + " " +
  "WHERE n.previous_run_id = ? AND n.previous_started_at = ? AND n.previous_finished_at = ? " +
  "AND n.max_tick_duration_ms = ? AND n.expires_at > ? LIMIT 1";
const PENDING_FOR_FACTS_SQL =
  "SELECT n.nonce FROM " + SCHEDULER_ACK_TABLE + " n " +
  "WHERE n.previous_run_id = ? AND n.previous_started_at = ? AND n.previous_finished_at = ? " +
  "AND n.max_tick_duration_ms = ? AND n.expires_at > ? " +
  "AND NOT EXISTS (SELECT 1 FROM " + SCHEDULER_ACK_CONFIRMATION_TABLE + " f WHERE " +
  CONFIRMED_CONFIRMATION_PREDICATE + ") LIMIT 1";
const STALE_FACTS_SQL =
  "SELECT n.nonce FROM " + SCHEDULER_ACK_TABLE + " n " +
  "WHERE NOT (n.previous_run_id = ? AND n.previous_started_at = ? AND n.previous_finished_at = ? " +
  "AND n.max_tick_duration_ms = ?) LIMIT 1";

function unavailable() {
  return { ok: false, code: "overrun_ack_replay_unavailable" };
}

function claimUnavailable() {
  return { ok: false, code: "overrun_ack_claim_unavailable" };
}

function confirmationUnavailable() {
  return { ok: false, code: "overrun_ack_confirmation_unavailable" };
}

// Prepare: durable 'prepared' intent row, exact nonce binding, unexpired nonce, not yet claimable.
const PREPARE_SQL =
  "INSERT INTO " + SCHEDULER_ACK_CONFIRMATION_TABLE + " (" + CONFIRMATION_COLUMNS + ") " +
  "SELECT n.nonce, n.ack_key, n.statement_hash, 'prepared', ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL " +
  "FROM " + SCHEDULER_ACK_TABLE + " n " +
  "WHERE n.nonce = ? AND n.ack_key = ? AND n.statement_hash = ? AND n.expires_at > ? " +
  "AND NOT EXISTS (SELECT 1 FROM " + SCHEDULER_ACK_CONFIRMATION_TABLE + " c WHERE c.nonce = n.nonce) " +
  "ON CONFLICT(nonce) DO NOTHING " +
  "RETURNING nonce, ack_key, statement_hash, state, prepared_at";

// Finalize: one atomic SQLite UPDATE. The state transition and the requirement that the exact
// prepared-confirmation audit row is durable are checked in the same statement. If the audit row
// is missing or differs, the row is expired, or another writer already confirmed, zero rows return
// and nothing changes.
const CONFIRM_SQL =
  "UPDATE " + SCHEDULER_ACK_CONFIRMATION_TABLE +
  " SET state = 'confirmed', audited_at = ?, confirmed_at = ? " +
  "WHERE nonce = ? AND ack_key = ? AND statement_hash = ? " +
  "AND state = 'prepared' AND audited_at IS NULL AND confirmed_at IS NULL " +
  "AND EXISTS (SELECT 1 FROM " + SCHEDULER_ACK_TABLE + " n " +
  "WHERE n.nonce = " + SCHEDULER_ACK_CONFIRMATION_TABLE + ".nonce " +
  "AND n.ack_key = " + SCHEDULER_ACK_CONFIRMATION_TABLE + ".ack_key " +
  "AND n.statement_hash = " + SCHEDULER_ACK_CONFIRMATION_TABLE + ".statement_hash " +
  "AND n.expires_at > ?) " +
  "AND EXISTS (SELECT 1 FROM " + SCHEDULER_CONTROL_EVENTS_TABLE + " e " +
  "WHERE e.event_id = " + SCHEDULER_ACK_CONFIRMATION_TABLE + ".audit_event_id " +
  "AND e.dedupe_key = " + SCHEDULER_ACK_CONFIRMATION_TABLE + ".audit_dedupe_key " +
  "AND e.event = " + SCHEDULER_ACK_CONFIRMATION_TABLE + ".audit_event " +
  "AND e.actor = " + SCHEDULER_ACK_CONFIRMATION_TABLE + ".audit_actor " +
  "AND e.subject = " + SCHEDULER_ACK_CONFIRMATION_TABLE + ".audit_subject " +
  "AND e.detail = " + SCHEDULER_ACK_CONFIRMATION_TABLE + ".audit_detail " +
  "AND e.outcome = " + SCHEDULER_ACK_CONFIRMATION_TABLE + ".audit_outcome) " +
  "RETURNING nonce, ack_key, statement_hash, state, audited_at, confirmed_at";

const CONFIRM_STATE_SQL =
  "SELECT n.nonce AS nonce_row, n.ack_key AS nonce_ack_key, n.statement_hash AS nonce_statement_hash, " +
  "n.expires_at, c.nonce AS confirmation_nonce, c.ack_key AS confirmation_ack_key, " +
  "c.statement_hash AS confirmation_statement_hash, c.state AS confirmation_state, c.confirmed_at " +
  "FROM " + SCHEDULER_ACK_TABLE + " n LEFT JOIN " + SCHEDULER_ACK_CONFIRMATION_TABLE + " c ON c.nonce = n.nonce " +
  "WHERE n.nonce = ? LIMIT 1";

const GET_CONFIRMATION_SQL =
  "SELECT " + CONFIRMATION_COLUMNS + " FROM " + SCHEDULER_ACK_CONFIRMATION_TABLE + " WHERE nonce = ? LIMIT 1";

function text(value, max = 200) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max ? value : null;
}

function cleanAuditText(value, max) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function time(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function validAuditPayload(audit) {
  if (!audit || typeof audit !== "object" || Array.isArray(audit)) return null;
  const eventId = text(audit.eventId, 40);
  const dedupeKey = text(audit.dedupeKey, 160);
  const event = text(audit.event, 80);
  const actor = text(audit.actor, 80);
  const subject = text(audit.subject, 160);
  const detail = text(audit.detail, 500);
  const outcome = text(audit.outcome, 60);
  if (!eventId || !dedupeKey || !event || !actor || !subject || !detail || !outcome) return null;
  return { eventId, dedupeKey, event, actor, subject, detail, outcome };
}

function confirmationRowToRecord(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  if (!ACK_NONCE_RE.test(String(row.nonce || ""))) return null;
  if (!ACK_HEX64_RE.test(String(row.ack_key || ""))) return null;
  if (!ACK_HEX64_RE.test(String(row.statement_hash || ""))) return null;
  if (row.state !== "prepared" && row.state !== "confirmed") return null;
  const audit = validAuditPayload({
    eventId: row.audit_event_id,
    dedupeKey: row.audit_dedupe_key,
    event: row.audit_event,
    actor: row.audit_actor,
    subject: row.audit_subject,
    detail: row.audit_detail,
    outcome: row.audit_outcome
  });
  if (!audit) return null;
  if (time(row.prepared_at) === null) return null;
  if (row.audited_at !== null && row.audited_at !== undefined && time(row.audited_at) === null) return null;
  if (row.confirmed_at !== null && row.confirmed_at !== undefined && time(row.confirmed_at) === null) return null;
  if (row.state === "confirmed" && (time(row.audited_at) === null || time(row.confirmed_at) === null)) return null;
  return {
    nonce: row.nonce,
    ackKey: row.ack_key,
    statementHash: row.statement_hash,
    state: row.state,
    audit,
    preparedAt: row.prepared_at,
    auditedAt: row.audited_at ?? null,
    confirmedAt: row.confirmed_at ?? null
  };
}

function validRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return false;
  if (!ACK_NONCE_RE.test(String(record.nonce || ""))) return false;
  if (!ACK_HEX64_RE.test(String(record.ackKey || ""))) return false;
  if (!ACK_HEX64_RE.test(String(record.statementHash || ""))) return false;
  if (!text(record.keyId, 120) || !text(record.ownerDeviceId, 120)) return false;
  if (record.operation !== ACK_OPERATION) return false;
  if (!text(record.previousRunId, 200)) return false;
  const started = time(record.previousStartedAt);
  const finished = time(record.previousFinishedAt);
  if (started === null || finished === null || finished < started) return false;
  if (!Number.isInteger(record.maxTickDurationMs) || record.maxTickDurationMs <= 0) return false;
  const issued = time(record.issuedAt);
  const expires = time(record.expiresAt);
  if (issued === null || expires === null || expires <= issued) return false;
  if (time(record.consumedAt) === null) return false;
  return true;
}

function claimedRowToAcknowledgement(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const facts = {
    previousRunId: text(row.previous_run_id, 200),
    previousStartedAt: text(row.previous_started_at, 80),
    previousFinishedAt: text(row.previous_finished_at, 80),
    maxTickDurationMs: Number(row.max_tick_duration_ms),
    ownerDeviceId: text(row.owner_device_id, 120)
  };
  if (!facts.previousRunId || !facts.previousStartedAt || !facts.previousFinishedAt ||
      !facts.ownerDeviceId || !Number.isInteger(facts.maxTickDurationMs) || facts.maxTickDurationMs <= 0) return null;
  const started = time(facts.previousStartedAt);
  const finished = time(facts.previousFinishedAt);
  if (started === null || finished === null || finished < started) return null;
  if (row.operation !== ACK_OPERATION) return null;
  if (!ACK_NONCE_RE.test(String(row.nonce || ""))) return null;
  if (!ACK_HEX64_RE.test(String(row.ack_key || ""))) return null;
  if (!ACK_HEX64_RE.test(String(row.statement_hash || ""))) return null;
  if (!text(row.key_id, 120) || !text(row.claim_token, 120) || !text(row.claim_run_id, 120) || !text(row.claimed_by, 120)) return null;
  const issued = time(row.issued_at);
  const expires = time(row.expires_at);
  const acknowledged = time(row.acknowledged_at);
  const claimed = time(row.claimed_at);
  if (issued === null || expires === null || expires <= issued || acknowledged === null || claimed === null) return null;
  let statement;
  try {
    statement = acknowledgementStatement(facts);
  } catch {
    return null;
  }
  if (sha256Hex(statement) !== row.statement_hash) return null;
  return {
    nonce: row.nonce,
    ackKey: row.ack_key,
    keyId: row.key_id,
    ownerDeviceId: facts.ownerDeviceId,
    operation: row.operation,
    previousRunId: facts.previousRunId,
    previousStartedAt: facts.previousStartedAt,
    previousFinishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    statement,
    statementHash: row.statement_hash,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    acknowledgedAt: row.acknowledged_at,
    claimToken: row.claim_token,
    claimRunId: row.claim_run_id,
    claimedBy: row.claimed_by,
    claimedAt: row.claimed_at
  };
}

export function createSchedulerOverrunAckRepository({ query = null, now = () => new Date().toISOString() } = {}) {
  async function beginAcknowledgement(record = {}) {
    if (typeof query !== "function") return unavailable();
    if (!validRecord(record)) return unavailable();
    let rows;
    try {
      rows = await query(INSERT_SQL, [
        record.nonce,
        record.ackKey,
        record.keyId,
        record.ownerDeviceId,
        record.operation,
        record.previousRunId,
        record.previousStartedAt,
        record.previousFinishedAt,
        record.maxTickDurationMs,
        record.statementHash,
        record.issuedAt,
        record.expiresAt,
        record.consumedAt
      ]);
    } catch {
      return unavailable();
    }
    if (!Array.isArray(rows)) return unavailable();
    if (rows.length === 0) return { ok: false, code: "overrun_ack_replayed" };
    if (rows.length !== 1) return unavailable();
    const row = rows[0];
    if (!row || typeof row !== "object" || Array.isArray(row) || row.nonce !== record.nonce) return unavailable();
    return { ok: true, nonce: record.nonce, ackKey: record.ackKey, state: "pending" };
  }

  /**
   * Record one durable 'prepared' confirmation bound to the exact pending nonce, ack key and
   * statement hash. It stores the exact audit payload that must become durable before the
   * confirmation can move to 'confirmed'. A prepared row is never claimable.
   */
  async function prepareAcknowledgementConfirmation(confirmation = {}) {
    if (typeof query !== "function") return confirmationUnavailable();
    const nonce = String(confirmation?.nonce || "");
    const ackKey = String(confirmation?.ackKey || "");
    const statementHash = String(confirmation?.statementHash || "");
    const preparedAt = text(confirmation?.preparedAt, 80);
    const audit = validAuditPayload(confirmation?.audit);
    if (!ACK_NONCE_RE.test(nonce) || !ACK_HEX64_RE.test(ackKey) || !ACK_HEX64_RE.test(statementHash) ||
        !preparedAt || time(preparedAt) === null || !audit) {
      return confirmationUnavailable();
    }
    let rows;
    try {
      rows = await query(PREPARE_SQL, [
        cleanAuditText(audit.eventId, 40),
        cleanAuditText(audit.dedupeKey, 160),
        cleanAuditText(audit.event, 80),
        cleanAuditText(audit.actor, 80),
        cleanAuditText(audit.subject, 160),
        cleanAuditText(audit.detail, 500),
        cleanAuditText(audit.outcome, 60),
        cleanAuditText(preparedAt, 80),
        nonce,
        ackKey,
        statementHash,
        cleanAuditText(preparedAt, 80)
      ]);
    } catch {
      return confirmationUnavailable();
    }
    if (!Array.isArray(rows)) return confirmationUnavailable();
    if (rows.length === 1) {
      const row = rows[0];
      if (!row || typeof row !== "object" || Array.isArray(row) || row.nonce !== nonce ||
          row.ack_key !== ackKey || row.statement_hash !== statementHash ||
          row.state !== "prepared" || time(row.prepared_at) === null) {
        return confirmationUnavailable();
      }
      return {
        ok: true, nonce, ackKey, statementHash, state: "prepared",
        preparedAt: row.prepared_at, audit: {
          eventId: cleanAuditText(audit.eventId, 40),
          dedupeKey: cleanAuditText(audit.dedupeKey, 160),
          event: cleanAuditText(audit.event, 80),
          actor: cleanAuditText(audit.actor, 80),
          subject: cleanAuditText(audit.subject, 160),
          detail: cleanAuditText(audit.detail, 500),
          outcome: cleanAuditText(audit.outcome, 60)
        }
      };
    }
    if (rows.length > 1) return confirmationUnavailable();
    // No prepared row: diagnose read-only and fail closed.
    try {
      const existing = await getAcknowledgementConfirmation({ nonce, ackKey, statementHash });
      if (existing.ok === true) return { ok: false, code: "overrun_ack_replayed" };
      const stateRows = await query(CONFIRM_STATE_SQL, [nonce]);
      if (Array.isArray(stateRows) && stateRows.length === 1) {
        const state = stateRows[0];
        if (state?.nonce_row === nonce &&
            state.nonce_ack_key === ackKey && state.nonce_statement_hash === statementHash) {
          const expires = time(state.expires_at);
          if (expires !== null && expires <= time(cleanAuditText(preparedAt, 80))) {
            return { ok: false, code: "overrun_ack_expired" };
          }
        }
      }
      return confirmationUnavailable();
    } catch {
      return confirmationUnavailable();
    }
  }

  /**
   * Read one confirmation row bound to the exact nonce, ack key and statement hash. Read-only.
   * Used by the route only to resume an incomplete 'prepared' state after a retry or interruption;
   * a 'confirmed' row is already spent and the route refuses it as a replay.
   */
  async function getAcknowledgementConfirmation(confirmation = {}) {
    if (typeof query !== "function") return confirmationUnavailable();
    const nonce = String(confirmation?.nonce || "");
    const ackKey = String(confirmation?.ackKey || "");
    const statementHash = String(confirmation?.statementHash || "");
    if (!ACK_NONCE_RE.test(nonce) || !ACK_HEX64_RE.test(ackKey) || !ACK_HEX64_RE.test(statementHash)) {
      return confirmationUnavailable();
    }
    let rows;
    try {
      rows = await query(GET_CONFIRMATION_SQL, [nonce]);
    } catch {
      return confirmationUnavailable();
    }
    if (!Array.isArray(rows)) return confirmationUnavailable();
    if (rows.length === 0) return { ok: false, code: "overrun_ack_confirmation_absent" };
    if (rows.length !== 1) return confirmationUnavailable();
    const record = confirmationRowToRecord(rows[0]);
    if (!record || record.nonce !== nonce || record.ackKey !== ackKey || record.statementHash !== statementHash) {
      return confirmationUnavailable();
    }
    return {
      ok: true,
      nonce: record.nonce,
      ackKey: record.ackKey,
      statementHash: record.statementHash,
      state: record.state,
      preparedAt: record.preparedAt,
      auditedAt: record.auditedAt,
      confirmedAt: record.confirmedAt,
      audit: record.audit
    };
  }

  /**
   * Atomically make one prepared acknowledgement executable. The UPDATE requires the exact durable
   * prepared-confirmation audit row, an unexpired nonce and the 'prepared' state in the same
   * statement; any missing condition changes nothing and fails closed.
   */
  async function confirmAcknowledgement(confirmation = {}) {
    if (typeof query !== "function") return confirmationUnavailable();
    const nonce = String(confirmation?.nonce || "");
    const ackKey = String(confirmation?.ackKey || "");
    const statementHash = String(confirmation?.statementHash || "");
    const confirmedAt = text(confirmation?.confirmedAt, 80);
    if (!ACK_NONCE_RE.test(nonce) || !ACK_HEX64_RE.test(ackKey) || !ACK_HEX64_RE.test(statementHash) || !confirmedAt || time(confirmedAt) === null) {
      return confirmationUnavailable();
    }
    const at = cleanAuditText(confirmedAt, 80);
    let rows;
    try {
      rows = await query(CONFIRM_SQL, [at, at, nonce, ackKey, statementHash, at]);
    } catch {
      return confirmationUnavailable();
    }
    if (!Array.isArray(rows)) return confirmationUnavailable();
    if (rows.length === 1) {
      const row = rows[0];
      if (!row || typeof row !== "object" || Array.isArray(row) || row.nonce !== nonce ||
          row.ack_key !== ackKey || row.statement_hash !== statementHash ||
          row.state !== "confirmed" || time(row.audited_at) === null || time(row.confirmed_at) === null) {
        return confirmationUnavailable();
      }
      return { ok: true, nonce, ackKey, statementHash, confirmedAt: row.confirmed_at, state: "confirmed" };
    }
    if (rows.length > 1) return confirmationUnavailable();
    // Zero rows updated: diagnose read-only and fail closed. Nothing is reopened.
    try {
      const stateRows = await query(CONFIRM_STATE_SQL, [nonce]);
      if (!Array.isArray(stateRows) || stateRows.length !== 1) return confirmationUnavailable();
      const state = stateRows[0];
      if (!state || state.nonce_row !== nonce) return confirmationUnavailable();
      if (state.nonce_ack_key !== ackKey || state.nonce_statement_hash !== statementHash) return confirmationUnavailable();
      if (state.confirmation_nonce) {
        if (state.confirmation_ack_key !== ackKey || state.confirmation_statement_hash !== statementHash) {
          return confirmationUnavailable();
        }
        if (state.confirmation_state === "confirmed") return { ok: false, code: "overrun_ack_replayed" };
      }
      const expires = time(state.expires_at);
      if (expires !== null && expires <= time(at)) return { ok: false, code: "overrun_ack_expired" };
      return confirmationUnavailable();
    } catch {
      return confirmationUnavailable();
    }
  }

  /**
   * Atomically claim one eligible confirmed acknowledgement for exactly these overrun facts.
   * Returns `{ ok: true, acknowledgement }` at most once for each persisted nonce. A refusal never
   * writes anything and is derived only after the atomic insert returned no row.
   */
  async function claimAcknowledgement(request = {}) {
    if (typeof query !== "function") return claimUnavailable();
    const facts = {
      previousRunId: text(request.previousRunId, 200),
      previousStartedAt: text(request.previousStartedAt, 80),
      previousFinishedAt: text(request.previousFinishedAt, 80),
      maxTickDurationMs: Number(request.maxTickDurationMs)
    };
    const owners = Array.isArray(request.allowedOwnerDeviceIds)
      ? request.allowedOwnerDeviceIds.map(value => text(value, 120)).filter(Boolean)
      : [];
    const claimToken = text(request.claimToken, 120);
    const claimRunId = text(request.claimRunId, 120);
    const claimedBy = text(request.claimedBy, 120);
    const nowMs = Number(request.nowMs);
    const claimedAt = typeof request.claimedAt === "string" && time(request.claimedAt) !== null
      ? request.claimedAt
      : (Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : null);
    if (!facts.previousRunId || !facts.previousStartedAt || !facts.previousFinishedAt) return claimUnavailable();
    const started = time(facts.previousStartedAt);
    const finished = time(facts.previousFinishedAt);
    if (started === null || finished === null || finished < started) return claimUnavailable();
    if (!Number.isInteger(facts.maxTickDurationMs) || facts.maxTickDurationMs <= 0) return claimUnavailable();
    if (!owners.length || !claimToken || !claimRunId || !claimedBy || !Number.isFinite(nowMs) || !claimedAt) {
      return claimUnavailable();
    }
    const nowIso = new Date(nowMs).toISOString();
    const placeholders = owners.map(() => "?").join(", ");
    const sql = CLAIM_SQL.replace("__OWNERS__", placeholders);
    let rows;
    try {
      rows = await query(sql, [
        claimToken,
        claimRunId,
        claimedBy,
        claimedAt,
        facts.previousRunId,
        facts.previousStartedAt,
        facts.previousFinishedAt,
        facts.maxTickDurationMs,
        ACK_OPERATION,
        nowIso,
        ...owners
      ]);
    } catch {
      return claimUnavailable();
    }
    if (!Array.isArray(rows)) return claimUnavailable();
    if (rows.length === 1) {
      const acknowledgement = claimedRowToAcknowledgement(rows[0]);
      if (!acknowledgement || acknowledgement.claimToken !== claimToken) return claimUnavailable();
      return { ok: true, acknowledgement };
    }
    if (rows.length > 1) return claimUnavailable();

    // No row was claimed: inspect read-only for the most precise refusal. Any diagnostic failure
    // still fails closed as unavailable; no refund or reopen path exists.
    try {
      const claimedRows = await query(CLAIMED_FOR_FACTS_SQL, [
        facts.previousRunId, facts.previousStartedAt, facts.previousFinishedAt, facts.maxTickDurationMs
      ]);
      if (!Array.isArray(claimedRows)) return claimUnavailable();
      if (claimedRows.length > 0) return { ok: false, code: "overrun_ack_replayed" };

      const expiredRows = await query(EXPIRED_FOR_FACTS_SQL, [
        facts.previousRunId, facts.previousStartedAt, facts.previousFinishedAt, facts.maxTickDurationMs, nowIso
      ]);
      if (!Array.isArray(expiredRows)) return claimUnavailable();

      const eligibleRows = await query(ELIGIBLE_FOR_FACTS_SQL, [
        facts.previousRunId, facts.previousStartedAt, facts.previousFinishedAt, facts.maxTickDurationMs, nowIso
      ]);
      if (!Array.isArray(eligibleRows)) return claimUnavailable();
      if (eligibleRows.length > 0) return { ok: false, code: "overrun_ack_owner_required" };

      const pendingRows = await query(PENDING_FOR_FACTS_SQL, [
        facts.previousRunId, facts.previousStartedAt, facts.previousFinishedAt, facts.maxTickDurationMs, nowIso
      ]);
      if (!Array.isArray(pendingRows)) return claimUnavailable();
      if (pendingRows.length > 0) return { ok: false, code: "overrun_ack_confirmation_required" };

      if (expiredRows.length > 0) return { ok: false, code: "overrun_ack_expired" };

      const staleRows = await query(STALE_FACTS_SQL, [
        facts.previousRunId, facts.previousStartedAt, facts.previousFinishedAt, facts.maxTickDurationMs
      ]);
      if (!Array.isArray(staleRows)) return claimUnavailable();
      if (staleRows.length > 0) return { ok: false, code: "overrun_ack_binding_mismatch" };
      return { ok: false, code: "overrun_ack_required" };
    } catch {
      return claimUnavailable();
    }
  }

  async function verifySchema() {
    if (typeof query !== "function") return { ok: false, code: "overrun_ack_replay_unavailable" };
    try {
      const rows = await query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [SCHEDULER_ACK_TABLE]);
      if (!Array.isArray(rows)) return { ok: false, code: "overrun_ack_replay_unavailable" };
      return rows.length === 1 && rows[0]?.name === SCHEDULER_ACK_TABLE
        ? { ok: true, table: SCHEDULER_ACK_TABLE }
        : { ok: false, code: "overrun_ack_replay_unavailable" };
    } catch {
      return { ok: false, code: "overrun_ack_replay_unavailable" };
    }
  }

  async function verifyClaimSchema() {
    if (typeof query !== "function") return { ok: false, code: "overrun_ack_claim_unavailable" };
    try {
      const rows = await query("SELECT type, name FROM sqlite_master WHERE name IN (?, ?, ?, ?)", [
        SCHEDULER_ACK_CLAIM_TABLE,
        ...SCHEDULER_ACK_CLAIM_INDEXES
      ]);
      if (!Array.isArray(rows)) return { ok: false, code: "overrun_ack_claim_unavailable" };
      const names = new Set(rows.map(row => row?.name));
      const table = rows.length > 0 && names.has(SCHEDULER_ACK_CLAIM_TABLE);
      const indexes = SCHEDULER_ACK_CLAIM_INDEXES.every(name => names.has(name));
      return table && indexes
        ? { ok: true, table: SCHEDULER_ACK_CLAIM_TABLE, indexes: [...SCHEDULER_ACK_CLAIM_INDEXES] }
        : { ok: false, code: "overrun_ack_claim_unavailable" };
    } catch {
      return { ok: false, code: "overrun_ack_claim_unavailable" };
    }
  }

  async function verifyConfirmationSchema() {
    if (typeof query !== "function") return { ok: false, code: "overrun_ack_confirmation_unavailable" };
    try {
      const rows = await query("SELECT type, name FROM sqlite_master WHERE name IN (?, ?)", [
        SCHEDULER_ACK_CONFIRMATION_TABLE,
        ...SCHEDULER_ACK_CONFIRMATION_INDEXES
      ]);
      if (!Array.isArray(rows)) return { ok: false, code: "overrun_ack_confirmation_unavailable" };
      const names = new Set(rows.map(row => row?.name));
      const table = names.has(SCHEDULER_ACK_CONFIRMATION_TABLE);
      const indexes = SCHEDULER_ACK_CONFIRMATION_INDEXES.every(name => names.has(name));
      if (!table || !indexes) return { ok: false, code: "overrun_ack_confirmation_unavailable" };
      const columnRows = await query("PRAGMA table_info(" + SCHEDULER_ACK_CONFIRMATION_TABLE + ")");
      if (!Array.isArray(columnRows)) return { ok: false, code: "overrun_ack_confirmation_unavailable" };
      const columns = new Set(columnRows.map(row => row?.name));
      if (!SCHEDULER_ACK_CONFIRMATION_COLUMNS.every(name => columns.has(name))) {
        return { ok: false, code: "overrun_ack_confirmation_unavailable" };
      }
      return {
        ok: true, table: SCHEDULER_ACK_CONFIRMATION_TABLE,
        indexes: [...SCHEDULER_ACK_CONFIRMATION_INDEXES]
      };
    } catch {
      return { ok: false, code: "overrun_ack_confirmation_unavailable" };
    }
  }

  return Object.freeze({
    beginAcknowledgement,
    prepareAcknowledgementConfirmation,
    getAcknowledgementConfirmation,
    confirmAcknowledgement,
    claimAcknowledgement,
    verifySchema,
    verifyClaimSchema,
    verifyConfirmationSchema
  });
}
