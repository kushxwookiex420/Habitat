/**
 * Durable wake admission.
 *
 * Admission is one statement: an INSERT that lets the database's UNIQUE(agent_id, admission_key)
 * decide. There is no read-then-insert window, so two processes racing on the same key produce one
 * row and one task; the loser reuses the winner's row instead of inventing a second execution.
 *
 * SQLite (and therefore D1) serialises writers, so the single INSERT is the atomic unit. No
 * multi-statement transaction is assumed.
 */
export const ADMISSION_STATES = ["admitted", "claimed", "completed", "failed", "blocked", "cancelled"];

export function admissionKeyFor({ source, issue, directive }) {
  return [String(source || "unknown"), String(issue || ""), String(directive || "").trim().toLowerCase()].join(":");
}

export async function admitOnce({ query, agentId, admissionKey, taskId, now = new Date().toISOString() }) {
  if (!agentId || !admissionKey || !taskId) return { ok: false, code: "admission_arguments_required" };
  const admissionId = "adm_" + admissionKey.replace(/[^a-z0-9]+/gi, "-").slice(0, 40) + "_" + agentId;
  const inserted = await query(
    "INSERT INTO habitat_ax_wake_admissions (admission_id, agent_id, admission_key, task_id, state, attempts, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, 'admitted', 0, ?, ?) " +
    "ON CONFLICT (agent_id, admission_key) DO NOTHING RETURNING admission_id",
    [admissionId, String(agentId), String(admissionKey), String(taskId), now, now]
  );
  const rows = await query(
    "SELECT admission_id, agent_id, admission_key, task_id, state, attempts, created_at, updated_at " +
    "FROM habitat_ax_wake_admissions WHERE agent_id = ? AND admission_key = ?",
    [String(agentId), String(admissionKey)]
  );
  if (!rows.length) return { ok: false, code: "admission_not_recorded" };
  return { ok: true, created: Array.isArray(inserted) && inserted.length === 1, admission: rows[0] };
}

/** One active execution per agent: admitted or claimed rows count against the limit. */
export async function activeAdmissions({ query, agentId }) {
  const rows = await query(
    "SELECT COUNT(*) AS n FROM habitat_ax_wake_admissions WHERE agent_id = ? AND state IN ('admitted', 'claimed')",
    [String(agentId)]
  );
  return Number((rows[0] || {}).n || 0);
}

export async function markAdmission({ query, admissionId, state, now = new Date().toISOString() }) {
  if (!ADMISSION_STATES.includes(state)) return { ok: false, code: "admission_state_invalid" };
  const updated = await query(
    "UPDATE habitat_ax_wake_admissions SET state = ?, updated_at = ?, attempts = attempts + 1 WHERE admission_id = ? RETURNING admission_id",
    [state, now, String(admissionId)]
  );
  return { ok: Array.isArray(updated) && updated.length === 1 };
}
