/**
 * Durable reconciliation for the window between task insertion and admission insertion.
 *
 * If a process dies inside intake, the task row exists without an admission. This scans for those
 * orphans and admits them using the same key derivation the route uses, so a restart repairs the
 * relationship instead of leaving a task nobody admits. It is idempotent: a task that already has an
 * admission is skipped, and a second run finds nothing.
 */
import { admitOnce, admissionKeyFor } from "./ax-admission.mjs";

export async function reconcileAdmissions({ query, agentId = "habitat-worker", limit = 100 } = {}) {
  const orphans = await query(
    "SELECT t.delivery_id, t.issue_number, t.directive FROM habitat_ax_task_deliveries t " +
    "LEFT JOIN habitat_ax_wake_admissions a ON a.task_id = t.delivery_id " +
    "WHERE a.admission_id IS NULL AND t.state IN ('queued', 'running') LIMIT ?",
    [Number(limit) || 100]
  );
  const repaired = [];
  const failed = [];
  for (const task of orphans) {
    try {
      const result = await admitOnce({
        query, agentId, taskId: task.delivery_id,
        admissionKey: admissionKeyFor({ source: "github", issue: task.issue_number, directive: task.directive })
      });
      if (result.ok) repaired.push(task.delivery_id);
      else failed.push({ taskId: task.delivery_id, code: result.code });
    } catch (error) {
      failed.push({ taskId: task.delivery_id, code: String((error && error.message) || error) });
    }
  }
  return { ok: failed.length === 0, scanned: orphans.length, repaired, failed };
}
