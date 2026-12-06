/**
 * Atomic intake: admission + task are accepted together or not at all.
 *
 * The `query` interface runs one statement at a time, so the unit here is an explicit
 * BEGIN/COMMIT around the delivery insert and the admission insert. SQLite (and D1's SQLite
 * engine) serialise writers, and the partial unique index from proposal 0027 makes a second
 * active admission for the same agent fail inside that transaction, which rolls back the task too.
 * A failure therefore leaves neither an orphan task nor an orphan admission.
 */
import { intakeGithubEvent } from "./ax-task-deliveries.mjs";
import { admitOnce, admissionKeyFor } from "./ax-admission.mjs";

const ACTIVE = ["admitted", "claimed"];

// One connection cannot hold nested transactions, so transactions are serialised per process.
// Cross-process safety comes from the database constraints, not from this queue.
let chain = Promise.resolve();
async function inTransaction(query, work) {
  const run = chain.then(() => transaction(query, work));
  chain = run.then(() => undefined, () => undefined);
  return run;
}

async function transaction(query, work) {
  await query("BEGIN");
  try {
    const result = await work();
    await query("COMMIT");
    return result;
  } catch (error) {
    try { await query("ROLLBACK"); } catch { /* the rollback is best effort; the caller sees the original error */ }
    throw error;
  }
}

/**
 * Accept one authorized delivery. Returns the original task id for a duplicate delivery.
 * `busy` means another active admission already holds this agent; nothing was written.
 */
export async function acceptDelivery({ query, event, payload, deliveryId, allowActorIds, allowRepo, allowIssues, agentId = "habitat-worker" }) {
  const directive = (payload && payload.comment && payload.comment.body) || "";
  const admissionKey = admissionKeyFor({ source: event || "issue_comment", issue: payload && payload.issue && payload.issue.number, directive });

  try {
    return await inTransaction(query, async () => {
      const intake = await intakeGithubEvent({ query, event, payload, deliveryId, allowActorIds, allowRepo, allowIssues });
      if (!intake.ok) return intake;
      const admission = await admitOnce({ query, agentId, admissionKey, taskId: intake.taskId });
      if (!admission.ok) throw Object.assign(new Error("admission refused"), { code: admission.code });
      if (!admission.created) {
        // Duplicate work: the original task wins. If this delivery created a second task, roll the
        // whole transaction back so no orphan task survives.
        if (admission.admission.task_id !== intake.taskId) {
          throw Object.assign(new Error("duplicate admission"), { code: "adm_duplicate", taskId: admission.admission.task_id, admissionId: admission.admission.admission_id });
        }
        return { ...intake, replay: true, admissionId: admission.admission.admission_id, admissionState: admission.admission.state };
      }
      return { ...intake, replay: Boolean(intake.replay), admissionId: admission.admission.admission_id, admissionState: "admitted" };
    });
  } catch (error) {
    if (error && error.code === "adm_active_limit") return { ok: false, code: "busy", admissionKey };
    if (error && error.code === "adm_duplicate") return { ok: true, taskId: error.taskId, replay: true, admissionId: error.admissionId, admissionState: "admitted" };
    throw error;
  }
}

const STATE_FOR_TASK = { completed: "completed", failed: "failed", timed_out: "failed", blocked: "blocked", approval_required: "blocked", cancelled: "cancelled", running: "claimed", recovering: "admitted" };

/**
 * Move the admission that owns this task, guarded by the task id so a stale worker cannot move
 * another worker's admission.
 */
export async function transitionAdmission({ query, taskId, state, now = new Date().toISOString() }) {
  const target = STATE_FOR_TASK[state] || state;
  if (!["admitted", "claimed", "completed", "failed", "blocked", "cancelled"].includes(target)) return { ok: false, code: "admission_state_invalid" };
  const updated = await query(
    "UPDATE habitat_ax_wake_admissions SET state = ?, updated_at = ?, attempts = attempts + 1 " +
    "WHERE task_id = ? AND state IN ('admitted', 'claimed') RETURNING admission_id",
    [target, now, String(taskId)]
  );
  return { ok: Array.isArray(updated) && updated.length === 1, state: target };
}

export async function admissionForTask({ query, taskId }) {
  const rows = await query("SELECT admission_id, agent_id, admission_key, task_id, state, attempts FROM habitat_ax_wake_admissions WHERE task_id = ?", [String(taskId)]);
  return rows[0] || null;
}
