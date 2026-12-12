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

/**
 * Task state -> admission state. The two ledgers record different facts, so the mapping is explicit:
 * a task that is still executable maps to `claimed`, and a terminal task maps to its terminal word.
 */
export const ADMISSION_STATE_FOR_TASK = Object.freeze({
  completed: "completed",
  failed: "failed",
  timed_out: "failed",
  approval_required: "blocked",
  blocked: "blocked",
  cancelled: "cancelled",
  claimed: "claimed",
  running: "claimed",
  dispatched: "claimed",
  acknowledged: "admitted",
  queued: "admitted"
});

const TERMINAL_ADMISSION_STATES = Object.freeze(["completed", "failed", "blocked", "cancelled"]);

/**
 * Bring the wake-admission ledger back in line with the task ledger.
 *
 * An admission is written once, at intake. Nothing in the deployed execution path moves it afterwards
 * unless the (unmounted) legacy task worker runs, so a completed task can leave its admission sitting
 * at `admitted` forever. That is not cosmetic: `activeAdmissions` and the one-claim unique index both
 * read that column, so a stale row silently blocks the agent it belongs to.
 *
 * The sweep is bounded, guarded and idempotent:
 *   - a terminal task closes its admission in one conditional UPDATE;
 *   - an executable task marks its admission `claimed` (one claim per agent stays database-enforced);
 *   - a task row that no longer exists, or an admission that has not moved for `abandonedAfterMs`, is
 *     recorded as `failed` rather than deleted. A lost admission becomes a durable, reportable fact.
 *
 * A missing ledger (older schema) is reported, never thrown at the caller.
 */
export async function sweepAdmissions({
  query,
  limit = 100,
  abandonedAfterMs = 24 * 60 * 60 * 1000,
  now = () => new Date().toISOString()
} = {}) {
  const at = now();
  const atMs = Date.parse(at);
  const size = Math.max(1, Math.min(500, Math.floor(Number(limit)) || 100));
  const ttl = Math.max(60_000, Number(abandonedAfterMs) || 0);

  let rows;
  try {
    rows = await query(
      "SELECT a.admission_id, a.task_id, a.state, a.updated_at, d.state AS task_state " +
      "FROM habitat_ax_wake_admissions a " +
      "LEFT JOIN habitat_ax_task_deliveries d ON d.delivery_id = a.task_id " +
      "WHERE a.state IN ('admitted', 'claimed') " +
      "ORDER BY a.updated_at ASC LIMIT ?",
      [size]
    );
  } catch (error) {
    return {
      ok: false,
      code: /no such table/i.test(String(error && error.message)) ? "admission_ledger_unavailable" : "admission_sweep_failed",
      error: String(error && error.message || error).slice(0, 200)
    };
  }

  const report = { ok: true, scanned: 0, completed: 0, failed: 0, claimed: 0, abandoned: 0, skipped: 0 };
  for (const row of Array.isArray(rows) ? rows : []) {
    report.scanned += 1;
    const admissionId = String(row.admission_id || "");
    const taskState = row.task_state == null ? null : String(row.task_state);
    const mapped = taskState ? ADMISSION_STATE_FOR_TASK[taskState] : null;

    let target = null;
    let reason = null;
    if (mapped && TERMINAL_ADMISSION_STATES.includes(mapped)) {
      target = mapped;
    } else if (mapped === "admitted" && row.state !== "admitted") {
      // A task can be re-queued after a retryable failure or lease expiry. Reflect that it is
      // eligible again instead of leaving its admission falsely marked as actively claimed.
      target = "admitted";
    } else if (mapped === "claimed" && row.state !== "claimed") {
      target = "claimed";
    } else if (mapped === null) {
      // No task row, or a task state this map does not know. Only time makes that a failure.
      const updatedMs = Date.parse(String(row.updated_at || ""));
      const stale = Number.isFinite(updatedMs) && Number.isFinite(atMs) ? atMs - updatedMs >= ttl : false;
      if (stale) { target = "failed"; reason = taskState === null ? "task_missing" : "task_state_unknown"; }
    }

    if (!target) { report.skipped += 1; continue; }

    const updated = await query(
      "UPDATE habitat_ax_wake_admissions SET state = ?, updated_at = ?, attempts = attempts + 1 " +
      "WHERE admission_id = ? AND state IN ('admitted', 'claimed') RETURNING admission_id",
      [target, at, admissionId]
    );
    if (!Array.isArray(updated) || updated.length !== 1) { report.skipped += 1; continue; }
    if (target === "claimed") report.claimed += 1;
    else if (target === "completed") report.completed += 1;
    else if (target === "cancelled" || target === "blocked") report.failed += 1;
    else if (target === "failed") {
      if (reason) { report.abandoned += 1; report.abandonReasons = { ...(report.abandonReasons || {}), [reason]: (report.abandonReasons?.[reason] || 0) + 1 }; }
      else report.failed += 1;
    }
  }
  return report;
}

export async function markAdmission({ query, admissionId, state, now = new Date().toISOString() }) {
  if (!ADMISSION_STATES.includes(state)) return { ok: false, code: "admission_state_invalid" };
  const updated = await query(
    "UPDATE habitat_ax_wake_admissions SET state = ?, updated_at = ?, attempts = attempts + 1 WHERE admission_id = ? RETURNING admission_id",
    [state, now, String(admissionId)]
  );
  return { ok: Array.isArray(updated) && updated.length === 1 };
}
