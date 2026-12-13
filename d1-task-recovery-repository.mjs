/**
 * D1 storage for the dedicated task-recovery ledger (migration 0036).
 *
 * All statements are parameterized. No token, token hash or secret is selected or stored.
 */

import { RECOVERY_MISSION_ID } from "./ax-task-recovery.mjs";

export function createD1TaskRecoveryStorage({ query } = {}) {
  if (typeof query !== "function") throw new Error("task recovery storage needs a query function");

  return Object.freeze({
    async getTask(deliveryId) {
      const rows = await query(
        "SELECT delivery_id, state, attempts, lease_owner, lease_expires_at, mission_id, kind, directive, evidence " +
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

    async claimExecution({ deliveryId, clientId = null, keyId = null, nonce = null, at }) {
      const rows = await query(
        "UPDATE habitat_ax_task_recoveries SET status = 'pending', requested_by_client_id = ?, applied_key_id = ?, applied_nonce = ?, updated_at = ? " +
        "WHERE delivery_id = ? AND status = 'approved' AND approval_expires_at > ? RETURNING delivery_id",
        [clientId ? String(clientId) : null, keyId ? String(keyId) : null, nonce ? String(nonce) : null, String(at), String(deliveryId), String(at)]
      );
      if (!Array.isArray(rows) || rows.length !== 1) return { ok: false, code: "recovery_already_in_progress" };
      return { ok: true };
    },

    async finalize({ deliveryId, evidenceJson, at }) {
      const rows = await query(
        "UPDATE habitat_ax_task_recoveries SET status = 'applied', ci_evidence_json = ?, ci_verified_at = ?, applied_at = ?, updated_at = ? " +
        "WHERE delivery_id = ? AND status = 'pending' RETURNING delivery_id",
        [evidenceJson || null, String(at), String(at), String(at), String(deliveryId)]
      );
      if (!Array.isArray(rows) || rows.length !== 1) return { ok: false, code: "recovery_ledger_update_failed" };
      return { ok: true };
    },

    async release({ deliveryId, code, at }) {
      await query(
        "UPDATE habitat_ax_task_recoveries SET status = 'approved', failure_code = ?, updated_at = ? " +
        "WHERE delivery_id = ? AND status = 'pending'",
        [String(code || "recovery_refused"), String(at), String(deliveryId)]
      );
      return { ok: true };
    },

    /** A failed or expired approval is terminal for that approval, not for the delivery: a fresh owner approval may replace it. */
    async replaceStale(record, at) {
      const rows = await query(
        "UPDATE habitat_ax_task_recoveries SET approval_id = ?, status = 'approved', approval_statement = ?, " +
        "approved_key_id = ?, approved_nonce = ?, approved_at = ?, approval_expires_at = ?, requested_by_client_id = ?, " +
        "applied_key_id = NULL, applied_nonce = NULL, ci_evidence_json = NULL, ci_verified_at = NULL, failure_code = NULL, updated_at = ? " +
        "WHERE delivery_id = ? AND (status = 'failed' OR (status = 'approved' AND approval_expires_at <= ?)) RETURNING delivery_id",
        [record.approval_id, record.approval_statement, record.approved_key_id, record.approved_nonce,
          record.approved_at, record.approval_expires_at, record.requested_by_client_id, record.updated_at, record.delivery_id, String(at)]
      );
      if (!Array.isArray(rows) || rows.length !== 1) return { ok: false, code: "recovery_approval_not_recorded" };
      return { ok: true };
    },

    async fail({ deliveryId, code, at }) {
      await query(
        "UPDATE habitat_ax_task_recoveries SET status = 'failed', failure_code = ?, updated_at = ? " +
        "WHERE delivery_id = ? AND status IN ('pending','approved')",
        [String(code || "recovery_failed"), String(at), String(deliveryId)]
      );
      return { ok: true };
    },

    /**
     * One final statement. The task move, mission eligibility, approval validity and single-active-work
     * checks are evaluated in the same UPDATE, so a mission cancelled during CI cannot be completed on
     * a stale read. D1 serializes writes; this is not a multi-statement transaction.
     */
    async completeTask({ deliveryId, evidenceJson, at }) {
      const rows = await query(
        "UPDATE habitat_ax_task_deliveries SET state = 'completed', evidence = ?, updated_at = ? " +
        "WHERE delivery_id = ? AND state = 'blocked' AND attempts = 1 " +
        "AND EXISTS (SELECT 1 FROM habitat_ax_missions WHERE id = ? AND status IN ('planned','approved','running')) " +
        "AND EXISTS (SELECT 1 FROM habitat_ax_task_recoveries WHERE delivery_id = ? AND status = 'pending' AND approval_expires_at > ?) " +
        "AND NOT EXISTS (SELECT 1 FROM habitat_ax_task_deliveries WHERE delivery_id <> ? AND state IN ('prepared','queued','acknowledged','dispatched','running','blocked')) " +
        "RETURNING delivery_id, state, attempts",
        [evidenceJson, String(at), String(deliveryId), String(RECOVERY_MISSION_ID), String(deliveryId), String(at), String(deliveryId)]
      );
      if (!Array.isArray(rows) || rows.length !== 1) return { ok: false, code: "cas_zero_rows" };
      return { ok: true, task: rows[0] };
    }
  });
}
