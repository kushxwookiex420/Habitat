/**
 * TEST-ONLY MIRROR of the private recovery storage. Production code has no exported storage
 * factory; this fixture keeps the repository-level statement and fault-injection tests. It imports
 * the production validators so the rules do not drift. It is not imported by any production module.
 *
 * D1 storage for the dedicated task-recovery ledger (migration 0041).
 *
 * All statements are parameterized. No token, token hash or secret is selected or stored.
 *
 * Expiry is decided from this storage's own clock, never from a caller-supplied `at` value. The
 * `at` arguments remain in the signatures for callers that still pass them, but they are ignored.
 * Tests inject a fixed `now`; production uses the system clock.
 */

import {
  RECOVERY_DIRECTIVE, RECOVERY_EVIDENCE_MAX_BYTES, RECOVERY_MISSION_ID, RECOVERY_TASK_KIND,
  recoveryEvidenceBytes, recoveryTimestampMs, validateApprovalIdentity, validateCanonicalApproval,
  validatePersistedRecoveryEvidence
} from "../../ax-task-recovery.mjs";
import { activeMissionStatusSqlList } from "../../ax-mission-transition-policy.mjs";

const ACTIVE_MISSION_SQL = activeMissionStatusSqlList();

// The SQL half of the timestamp contract: a canonical UTC ISO-8601 instant with three fractional
// digits, explicit calendar and clock ranges, and a round-trip through SQLite's parser. `now`,
// numeric Julian values, padded text, offsets, date-only values, sub-millisecond fractions,
// impossible dates and hour 24 all fail this predicate. D1 support for GLOB/strftime is not
// verified; see docs/MISSION-103-RECOVERY-CONTRACT-CLOSURE.md.
const CANONICAL_TIMESTAMP_GLOB = "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z";
const canonicalTimestamp = (column) =>
  "(length(" + column + ") = 24 AND " + column + " GLOB '" + CANONICAL_TIMESTAMP_GLOB + "' " +
  "AND substr(" + column + ", 6, 2) BETWEEN '01' AND '12' " +
  "AND substr(" + column + ", 9, 2) BETWEEN '01' AND '31' " +
  // Hour 24 is a special case: SQLite echoes it from strftime and reads it as the next day,
  // while JavaScript rejects it. The explicit range closes that gap.
  "AND substr(" + column + ", 12, 2) BETWEEN '00' AND '23' " +
  "AND substr(" + column + ", 15, 2) BETWEEN '00' AND '59' " +
  "AND substr(" + column + ", 18, 2) BETWEEN '00' AND '59' " +
  "AND strftime('%Y-%m-%dT%H:%M:%fZ', " + column + ") = " + column + ")";
const unexpiredTimestamp = (column, atParam = "?") =>
  canonicalTimestamp(column) + " AND julianday(" + column + ") > julianday(" + atParam + ")";
const staleTimestamp = (column, atParam = "?") =>
  canonicalTimestamp(column) + " AND julianday(" + column + ") <= julianday(" + atParam + ")";

export function createD1TaskRecoveryStorage({ query, now = () => Date.now() } = {}) {
  if (typeof query !== "function") throw new Error("task recovery storage needs a query function");
  if (typeof now !== "function") throw new Error("task recovery storage needs a clock");

  // One authoritative clock for every expiry decision and every persisted timestamp.
  const trustedAt = () => {
    const ms = Number(now());
    if (!Number.isFinite(ms)) throw new Error("task recovery storage clock is invalid");
    return new Date(ms).toISOString();
  };

  // Write boundaries validate the canonical contract themselves. A direct caller cannot install a
  // timestamp the read paths would later refuse.
  const validRecordTimes = (record) =>
    recoveryTimestampMs(record?.approval_expires_at) !== null &&
    recoveryTimestampMs(record?.approved_at) !== null;

  const approvalContext = async (record) => {
    const task = (await query(
      "SELECT delivery_id, state, attempts, lease_owner, lease_expires_at, mission_id, kind, directive, last_error " +
      "FROM habitat_ax_task_deliveries WHERE delivery_id = ? LIMIT 1",
      [String(record?.delivery_id)]
    ))?.[0] || null;
    const mission = (await query(
      "SELECT id, status, record_json FROM habitat_ax_missions WHERE id = ? LIMIT 1",
      [String(record?.mission_id)]
    ))?.[0] || null;
    const active = await query(
      "SELECT delivery_id, state FROM habitat_ax_task_deliveries " +
      "WHERE state IN ('prepared','queued','acknowledged','dispatched','running','blocked')"
    ) || [];
    return { task, mission, active };
  };

  // Defense in depth: every durable evidence write passes the same byte boundary as the service.
  // This is a refusal, never a truncation.
  const evidenceRefusal = (evidenceJson) => {
    const bytes = recoveryEvidenceBytes(evidenceJson);
    if (!Number.isFinite(bytes)) return "recovery_evidence_unserializable";
    if (bytes > RECOVERY_EVIDENCE_MAX_BYTES) return "recovery_evidence_too_large";
    return null;
  };

  return Object.freeze({
    async getTask(deliveryId) {
      const rows = await query(
        "SELECT delivery_id, state, attempts, lease_owner, lease_expires_at, mission_id, kind, directive, last_error " +
        "FROM habitat_ax_task_deliveries WHERE delivery_id = ? LIMIT 1",
        [String(deliveryId)]
      );
      return rows?.[0] || null;
    },

    async getMission(missionId) {
      const rows = await query(
        "SELECT id, status, record_json FROM habitat_ax_missions WHERE id = ? LIMIT 1",
        [String(missionId)]
      );
      return rows?.[0] || null;
    },

    async listActiveDeliveries() {
      return await query(
        "SELECT delivery_id, state FROM habitat_ax_task_deliveries " +
        "WHERE state IN ('prepared','queued','acknowledged','dispatched','running','blocked')"
      ) || [];
    },

    async getRecovery(deliveryId) {
      const rows = await query(
        "SELECT delivery_id, approval_id, mission_id, commit_sha, task_kind, directive, status, " +
        "approval_statement, approved_key_id, approved_nonce, approved_at, approval_expires_at, " +
        "requested_by_client_id, applied_key_id, applied_nonce, ci_evidence_json, ci_verified_at, failure_code, created_at, applied_at, updated_at " +
        "FROM habitat_ax_task_recoveries WHERE delivery_id = ? LIMIT 1",
        [String(deliveryId)]
      );
      return rows?.[0] || null;
    },

    async insertApproval(record) {
      if (!record || typeof record !== "object") return { ok: false, code: "recovery_approval_record_invalid" };
      if (!validRecordTimes(record)) return { ok: false, code: "recovery_approval_timestamp_invalid" };
      const context = await approvalContext(record);
      const canonical = validateCanonicalApproval({ record, ...context, nowMs: Number(now()) });
      if (!canonical.ok) return canonical;
      try {
        await query(
          "INSERT INTO habitat_ax_task_recoveries (" +
          "delivery_id, approval_id, mission_id, commit_sha, task_kind, directive, status, " +
          "approval_statement, approved_key_id, approved_nonce, approved_at, approval_expires_at, " +
          "requested_by_client_id, created_at, updated_at" +
          ") VALUES (?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            record.delivery_id, record.approval_id, record.mission_id, record.commit_sha,
            record.task_kind, record.directive, record.approval_statement, record.approved_key_id,
            record.approved_nonce, record.approved_at, record.approval_expires_at,
            record.requested_by_client_id, record.created_at, record.updated_at
          ]
        );
        return { ok: true };
      } catch (error) {
        const text = String(error?.message || error);
        if (/UNIQUE|constraint/i.test(text)) return { ok: false, code: "recovery_already_approved" };
        return { ok: false, code: "recovery_approval_not_recorded" };
      }
    },

    async claimExecution({ deliveryId, approvalId, clientId = null, keyId = null, nonce = null }) {
      if (!approvalId) return { ok: false, code: "recovery_approval_id_required" };
      const at = trustedAt();
      const rows = await query(
        "UPDATE habitat_ax_task_recoveries SET status = 'pending', requested_by_client_id = ?, applied_key_id = ?, applied_nonce = ?, updated_at = ? " +
        "WHERE delivery_id = ? AND approval_id = ? AND status = 'approved' AND " + unexpiredTimestamp("approval_expires_at") + " RETURNING delivery_id",
        [clientId ? String(clientId) : null, keyId ? String(keyId) : null, nonce ? String(nonce) : null, at, String(deliveryId), String(approvalId), at]
      );
      if (!Array.isArray(rows) || rows.length !== 1) return { ok: false, code: "recovery_already_in_progress" };
      return { ok: true };
    },

    async finalize({ deliveryId, approvalId, evidenceJson }) {
      const refused = evidenceRefusal(evidenceJson);
      if (refused) return { ok: false, code: refused };
      if (!approvalId) return { ok: false, code: "recovery_approval_id_required" };
      // The repository validates the complete document itself. Service validation is not trusted,
      // so a direct caller cannot install arbitrary JSON as applied proof.
      const rows = await query(
        "SELECT delivery_id, approval_id, mission_id, commit_sha, task_kind, directive, approval_statement, " +
        "approved_key_id, approved_nonce, approved_at, approval_expires_at, created_at, updated_at, status " +
        "FROM habitat_ax_task_recoveries WHERE delivery_id = ? AND approval_id = ? LIMIT 1",
        [String(deliveryId), String(approvalId)]
      );
      const row = rows?.[0];
      if (!row || String(row.status) !== "pending") return { ok: false, code: "recovery_ledger_update_failed" };
      const identity = validateApprovalIdentity(row);
      if (!identity.ok) return { ok: false, code: "recovery_approval_record_invalid" };
      const proof = validatePersistedRecoveryEvidence(evidenceJson, { row });
      if (!proof.ok) return { ok: false, code: proof.code };
      const at = trustedAt();
      // One conditional statement binds the evidence to the exact pending row, owner, mission,
      // commit, live expiry and the completed task's identical durable proof. A direct caller
      // cannot manufacture an applied record without that task completion.
      const updated = await query(
        "UPDATE habitat_ax_task_recoveries SET status = 'applied', ci_evidence_json = ?, ci_verified_at = ?, applied_at = ?, updated_at = ?, failure_code = NULL " +
        "WHERE delivery_id = ? AND approval_id = ? AND status = 'pending' " +
        "AND mission_id = ? AND commit_sha = ? AND approved_key_id = ? AND " + unexpiredTimestamp("approval_expires_at") + " " +
        "AND EXISTS (SELECT 1 FROM habitat_ax_task_deliveries WHERE delivery_id = ? AND state = 'completed' AND last_error = ?) " +
        "RETURNING delivery_id",
        [evidenceJson, at, at, at, String(deliveryId), String(approvalId), row.mission_id, row.commit_sha,
          row.approved_key_id, at, String(deliveryId), evidenceJson]
      );
      if (!Array.isArray(updated) || updated.length !== 1) return { ok: false, code: "recovery_ledger_update_failed" };
      return { ok: true };
    },

    /**
     * Reconciliation only. Same evidence and identity binding as `finalize`, but it does not require
     * a live approval: the task compare-and-set already committed while the approval was unexpired,
     * and this statement only records that fact. It still requires the identical durable proof on
     * the completed task, so it can never authorize or manufacture a completion.
     */
    async finalizeReconciled({ deliveryId, approvalId, evidenceJson }) {
      const refused = evidenceRefusal(evidenceJson);
      if (refused) return { ok: false, code: refused };
      if (!approvalId) return { ok: false, code: "recovery_approval_id_required" };
      const rows = await query(
        "SELECT delivery_id, approval_id, mission_id, commit_sha, task_kind, directive, approval_statement, " +
        "approved_key_id, approved_nonce, approved_at, approval_expires_at, created_at, updated_at, status " +
        "FROM habitat_ax_task_recoveries WHERE delivery_id = ? AND approval_id = ? LIMIT 1",
        [String(deliveryId), String(approvalId)]
      );
      const row = rows?.[0];
      if (!row || String(row.status) !== "pending") return { ok: false, code: "recovery_ledger_update_failed" };
      const identity = validateApprovalIdentity(row);
      if (!identity.ok) return { ok: false, code: "recovery_approval_record_invalid" };
      const proof = validatePersistedRecoveryEvidence(evidenceJson, { row });
      if (!proof.ok) return { ok: false, code: proof.code };
      const at = trustedAt();
      const updated = await query(
        "UPDATE habitat_ax_task_recoveries SET status = 'applied', ci_evidence_json = ?, ci_verified_at = ?, applied_at = ?, updated_at = ?, failure_code = NULL " +
        "WHERE delivery_id = ? AND approval_id = ? AND status = 'pending' " +
        "AND mission_id = ? AND commit_sha = ? AND approved_key_id = ? " +
        "AND EXISTS (SELECT 1 FROM habitat_ax_task_deliveries WHERE delivery_id = ? AND state = 'completed' AND last_error = ?) " +
        "RETURNING delivery_id",
        [evidenceJson, at, at, at, String(deliveryId), String(approvalId), row.mission_id, row.commit_sha,
          row.approved_key_id, String(deliveryId), evidenceJson]
      );
      if (!Array.isArray(updated) || updated.length !== 1) return { ok: false, code: "recovery_ledger_update_failed" };
      return { ok: true };
    },

    async release({ deliveryId, approvalId, code }) {
      if (!approvalId) return { ok: false, code: "recovery_approval_id_required" };
      const at = trustedAt();
      const rows = await query(
        "UPDATE habitat_ax_task_recoveries SET status = 'approved', failure_code = ?, updated_at = ? " +
        "WHERE delivery_id = ? AND approval_id = ? AND status = 'pending' RETURNING delivery_id",
        [String(code || "recovery_refused"), at, String(deliveryId), String(approvalId)]
      );
      if (!Array.isArray(rows) || rows.length !== 1) return { ok: false, code: "recovery_approval_mismatch" };
      return { ok: true };
    },

    /** A failed or expired approval is terminal for that approval, not for the delivery: a fresh owner approval may replace it. */
    async replaceStale(record) {
      if (!record || typeof record !== "object") return { ok: false, code: "recovery_approval_record_invalid" };
      if (!validRecordTimes(record)) return { ok: false, code: "recovery_approval_timestamp_invalid" };
      const context = await approvalContext(record);
      const canonical = validateCanonicalApproval({ record, ...context, nowMs: Number(now()) });
      if (!canonical.ok) return canonical;
      const at = trustedAt();
      const rows = await query(
        "UPDATE habitat_ax_task_recoveries SET approval_id = ?, status = 'approved', approval_statement = ?, " +
        "approved_key_id = ?, approved_nonce = ?, approved_at = ?, approval_expires_at = ?, requested_by_client_id = ?, " +
        "applied_key_id = NULL, applied_nonce = NULL, ci_evidence_json = NULL, ci_verified_at = NULL, failure_code = NULL, updated_at = ? " +
        "WHERE delivery_id = ? AND (status = 'failed' OR (status = 'approved' AND " + staleTimestamp("approval_expires_at") + ")) RETURNING delivery_id",
        [record.approval_id, record.approval_statement, record.approved_key_id, record.approved_nonce,
          record.approved_at, record.approval_expires_at, record.requested_by_client_id, at, record.delivery_id, at]
      );
      if (!Array.isArray(rows) || rows.length !== 1) return { ok: false, code: "recovery_approval_not_recorded" };
      return { ok: true };
    },

    async fail({ deliveryId, approvalId, code }) {
      if (!approvalId) return { ok: false, code: "recovery_approval_id_required" };
      const at = trustedAt();
      const rows = await query(
        "UPDATE habitat_ax_task_recoveries SET status = 'failed', failure_code = ?, updated_at = ? " +
        "WHERE delivery_id = ? AND approval_id = ? AND status IN ('pending','approved') RETURNING delivery_id",
        [String(code || "recovery_failed"), at, String(deliveryId), String(approvalId)]
      );
      if (!Array.isArray(rows) || rows.length !== 1) return { ok: false, code: "recovery_approval_mismatch" };
      return { ok: true };
    },

    /**
     * One final statement. The task move, mission eligibility, approval validity and single-active-work
     * checks are evaluated in the same UPDATE, so a mission cancelled during CI cannot be completed on
     * a stale read. D1 serializes writes; this is not a multi-statement transaction.
     */
    async completeTask({ deliveryId, approvalId, evidenceJson }) {
      // `last_error` is the only free-text task column (migration 0025). The existing completion
      // path stores its proof there and `readTask` exposes it as `task.evidence`. Never reference a
      // physical `evidence` column: no migration creates one.
      const refused = evidenceRefusal(evidenceJson);
      if (refused) return { ok: false, code: refused };
      if (!approvalId) return { ok: false, code: "recovery_approval_id_required" };
      const at = trustedAt();
      const rows = await query(
        "UPDATE habitat_ax_task_deliveries SET state = 'completed', last_error = ?, updated_at = ? " +
        "WHERE delivery_id = ? AND state = 'blocked' AND attempts = 1 " +
        "AND mission_id = ? AND kind = ? AND directive = ? " +
        "AND EXISTS (SELECT 1 FROM habitat_ax_missions WHERE id = ? AND status IN (" + ACTIVE_MISSION_SQL + ")) " +
        "AND EXISTS (SELECT 1 FROM habitat_ax_task_recoveries WHERE delivery_id = ? AND approval_id = ? AND status = 'pending' AND " + unexpiredTimestamp("approval_expires_at") + ") " +
        "AND NOT EXISTS (SELECT 1 FROM habitat_ax_task_deliveries WHERE delivery_id <> ? AND state IN ('prepared','queued','acknowledged','dispatched','running','blocked')) " +
        "RETURNING delivery_id, state, attempts",
        [
          evidenceJson, at, String(deliveryId),
          String(RECOVERY_MISSION_ID), RECOVERY_TASK_KIND, RECOVERY_DIRECTIVE,
          String(RECOVERY_MISSION_ID), String(deliveryId), String(approvalId), at, String(deliveryId)
        ]
      );
      if (!Array.isArray(rows) || rows.length !== 1) return { ok: false, code: "cas_zero_rows" };
      return { ok: true, task: rows[0] };
    }
  });
}
