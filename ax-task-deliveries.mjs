import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

export const TASK_MIGRATION = "0025_ax_task_deliveries";
// `dispatched` is the durable handoff marker: the command lane reserved this delivery and owns it.
// Neither claim path selects it (claimNextTask only takes `queued`; claimTask takes `blocked` or
// `queued`/`acknowledged` with an expired lease), so the legacy worker cannot execute a delivery
// that was handed to the command executor.
export const TASK_STATES = Object.freeze([
  "prepared", "queued", "acknowledged", "dispatched", "running", "blocked", "completed", "failed", "timed_out"
]);
export const TERMINAL_STATES = Object.freeze(["completed", "failed", "timed_out"]);
export const ALLOWED_EVENTS = Object.freeze(["issue_comment", "pull_request_review_comment"]);
// A directive is an explicit marker, so ordinary discussion never becomes executable work.
export const DIRECTIVE_MARKER = "/habitat-task";
// The task table has one bounded free-text column for a terminal outcome. The largest legitimate
// proof is the verifier's compact CI record (about 230 characters), so 500 is enough for every real
// proof. Evidence that does not fit is refused, never cut: a truncated JSON proof is unreadable and
// recovery would report it as unverified while the caller believed it had stored a success.
export const DELIVERY_EVIDENCE_MAX = 500;

/**
 * A failed delivery is only permanent when the work itself is bad. A GitHub outage, a rate limit or
 * CI that has not produced a run yet is transient: it must not burn the mission into a failed state
 * that no recovery can rewrite. The worker sends these reasons as plain text.
 */
export function deliveryFailureClass(evidence) {
  const text = typeof evidence === "string"
    ? evidence
    : typeof evidence?.error === "string"
      ? evidence.error
      : String(evidence?.text || "");
  if (/no workflow runs matched|github api returned http (?:429|5\d\d)|rate limit|timed? ?out|network|econn/i.test(text)) return "retryable";
  return "permanent";
}

/**
 * Bound terminal evidence for the one free-text column. A JSON proof is stored in compact form, so
 * formatting can never consume the budget or make an otherwise valid proof look oversized. The
 * caller gets `ok:false` and the exact length when the value does not fit; this function never cuts.
 */
export function boundedDeliveryEvidence(evidence) {
  if (evidence === null || evidence === undefined || evidence === "") return { ok: true, text: null, length: 0, structured: false };
  let text;
  let structured = false;
  if (typeof evidence === "string") {
    text = evidence;
    if (evidence.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(evidence);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          text = JSON.stringify(parsed);
          structured = true;
        }
      } catch { /* a plain-text reason is stored as sent */ }
    }
  } else if (typeof evidence === "object") {
    text = JSON.stringify(evidence);
    structured = !Array.isArray(evidence);
  } else {
    text = String(evidence);
  }
  return { ok: text.length <= DELIVERY_EVIDENCE_MAX, text, length: text.length, structured };
}

/**
 * Read a failure reason, whether it is the bounded document this platform writes or legacy plain text.
 * One owner for the stored shape: the writer, the completion route and recovery all read it here, so a
 * retryable decision cannot drift between the immediate and the crash-recovery paths.
 */
export function deliveryFailure(evidence) {
  let doc = null;
  if (evidence && typeof evidence === "object" && !Array.isArray(evidence)) {
    doc = evidence;
  } else if (typeof evidence === "string" && evidence.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(evidence);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) doc = parsed;
    } catch { doc = null; }
  }
  const reason = typeof doc?.reason === "string"
    ? doc.reason
    : typeof doc?.text === "string"
      ? doc.text
      : typeof evidence === "string" ? evidence : "";
  const klass = doc?.class === "retryable" || doc?.class === "permanent"
    ? doc.class
    : deliveryFailureClass(reason || doc || evidence);
  const code = typeof doc?.error === "string" && doc.error.trim() ? doc.error.trim().slice(0, 60) : "delivery_failed";
  return {
    class: klass,
    code,
    reason,
    truncated: doc?.truncated === true,
    originalLength: Number.isFinite(Number(doc?.originalLength)) ? Number(doc.originalLength) : reason.length
  };
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * GitHub signs `X-Hub-Signature-256: sha256=<hex>` over the raw request body with the webhook
 * secret. The header carries no timestamp, so replay protection comes from the unique
 * (source, github_delivery_id) column, not from a clock window.
 */
export function verifyGithubSignature({ secret, body, signature } = {}) {
  const key = String(secret || "");
  if (!key) return { ok: false, code: "webhook_secret_unavailable" };
  const raw = typeof body === "string" ? body : String(body ?? "");
  const provided = String(signature || "").trim();
  if (!provided.startsWith("sha256=")) return { ok: false, code: "signature_missing" };
  const expected = "sha256=" + createHmac("sha256", key).update(raw).digest("hex");
  return safeEqual(provided, expected) ? { ok: true } : { ok: false, code: "signature_invalid" };
}

/** The directive body without the marker, trimmed; empty means malformed. */
export function directiveText(commentBody) {
  const text = String(commentBody || "");
  const index = text.indexOf(DIRECTIVE_MARKER);
  if (index === -1) return null;
  return text.slice(index + DIRECTIVE_MARKER.length).trim() || null;
}

/**
 * Authorization is decided from immutable identifiers only: the numeric sender id, the repository
 * full name, the event name, and the issue/PR number. A login rename cannot widen access.
 */
export function authorizeGithubEvent({ event, payload, allowActorIds = [], allowRepo, allowIssues = [] } = {}) {
  if (!ALLOWED_EVENTS.includes(String(event || ""))) return { ok: false, code: "event_not_allowed" };
  const repo = payload?.repository?.full_name;
  if (!allowRepo || String(repo) !== String(allowRepo)) return { ok: false, code: "repository_not_allowed" };
  const actorId = payload?.sender?.id;
  if (!Number.isInteger(actorId) || !allowActorIds.map(String).includes(String(actorId))) {
    return { ok: false, code: "actor_not_allowed" };
  }
  const issueNumber = payload?.issue?.number ?? payload?.pull_request?.number ?? null;
  if (!Number.isInteger(issueNumber) || !allowIssues.map(Number).includes(issueNumber)) {
    return { ok: false, code: "issue_not_allowed" };
  }
  const kind = payload?.action === "created" ? "directive" : "comment";
  const text = directiveText(payload?.comment?.body);
  if (!text) return { ok: false, code: "directive_marker_missing" };
  return { ok: true, actorId: String(actorId), issueNumber, kind, directive: text };
}

/**
 * Insert-if-absent on the GitHub delivery id. The event creates only a queued task: intake has no
 * authority to approve, deploy, migrate or spend, and never sets a terminal state itself.
 */
export async function intakeGithubEvent({
  query, event, deliveryId, payload, allowActorIds, allowRepo, allowIssues,
  now = () => new Date().toISOString(), id = () => randomUUID(), admit = null
} = {}) {
  if (!deliveryId) return { ok: false, code: "delivery_id_required" };
  const authorized = authorizeGithubEvent({ event, payload, allowActorIds, allowRepo, allowIssues });
  if (!authorized.ok) return authorized;
  const at = now();
  const taskId = "tsk_" + id();
  const inserted = await query(
    "INSERT INTO habitat_ax_task_deliveries " +
    "(delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, created_at, updated_at) " +
    "VALUES (?, 'github', ?, ?, ?, ?, ?, 'queued', ?, ?) " +
    "ON CONFLICT (source, github_delivery_id) DO NOTHING RETURNING delivery_id",
    [taskId, String(deliveryId), authorized.actorId, authorized.issueNumber, authorized.kind, authorized.directive, at, at]
  );
  if (!Array.isArray(inserted) || inserted.length !== 1) {
    const rows = await query(
      "SELECT delivery_id, state FROM habitat_ax_task_deliveries WHERE source = 'github' AND github_delivery_id = ? LIMIT 1",
      [String(deliveryId)]
    );
    const row = rows?.[0];
    if (!row) return { ok: false, code: "delivery_unavailable" };
    if (admit) await admit({ taskId: row.delivery_id, replay: true, directive: authorized.directive, issueNumber: authorized.issueNumber, deliveryId });
    return { ok: true, replay: true, taskId: row.delivery_id, state: row.state };
  }
  if (admit) {
    try {
      const admission = await admit({ taskId, replay: false, directive: authorized.directive, issueNumber: authorized.issueNumber, deliveryId });
      if (admission && admission.unavailable) {
        // The admissions table does not exist yet. Say so instead of pretending admission happened.
        return { ok: true, replay: false, taskId, state: "queued", admissionUnavailable: true };
      }
      if (admission && admission.ok === false) {
        // The admission was refused, so the task it would have owned is removed rather than orphaned.
        await query("DELETE FROM habitat_ax_task_deliveries WHERE delivery_id = ? AND state = 'queued'", [taskId]);
        return { ok: false, code: admission.code || "admission_refused" };
      }
    } catch (error) {
      await query("DELETE FROM habitat_ax_task_deliveries WHERE delivery_id = ? AND state = 'queued'", [taskId]);
      throw error;
    }
  }
  return { ok: true, replay: false, taskId, state: "queued" };
}

/**
 * Durable intent first: one `prepared` row exists before the mission is created, so a crash can
 * never leave an accepted mission with no task record. The external id is (client, key), so a
 * retry returns the same row. `prepared` is never claimable by the worker.
 */
export async function prepareMissionTask({
  query, clientId, idempotencyKey, commit, missionId = null, now = () => new Date().toISOString(), id = () => randomUUID()
} = {}) {
  const owner = String(clientId || "").trim();
  const key = String(idempotencyKey || "").trim();
  const sha = String(commit || "").trim().toLowerCase();
  if (!owner || !key || !sha) return { ok: false, code: "mission_task_arguments_required" };
  if (!/^[0-9a-f]{7,40}$/.test(sha)) return { ok: false, code: "delivery_commit_invalid" };

  const source = "chatgpt";
  const externalId = source + ":" + owner + ":" + key;
  const taskId = "tsk_" + id();
  const at = now();
  const inserted = await query(
    "INSERT INTO habitat_ax_task_deliveries " +
    "(delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, mission_id, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, NULL, 'ci.status', ?, 'prepared', ?, ?, ?) " +
    "ON CONFLICT (source, github_delivery_id) DO NOTHING RETURNING delivery_id",
    [taskId, source, externalId, owner, DIRECTIVE_MARKER + " ci.status " + sha, missionId ? String(missionId) : null, at, at]
  );
  if (Array.isArray(inserted) && inserted.length === 1) return { ok: true, taskId, state: "prepared", replay: false };
  const rows = await query(
    "SELECT delivery_id, state, mission_id FROM habitat_ax_task_deliveries WHERE source = ? AND github_delivery_id = ? LIMIT 1",
    [source, externalId]
  );
  const row = rows?.[0];
  if (!row) return { ok: false, code: "delivery_unavailable" };
  return { ok: true, taskId: row.delivery_id, state: row.state, missionId: row.mission_id || null, replay: true };
}

/** Mandatory fail-closed sweeper fence check for direct promotion and explicit claim paths. */
async function checkDeliveryFence(fenceCheck) {
  if (typeof fenceCheck !== "function") return { ok: false, code: "delivery_fence_unavailable" };
  let observation;
  try {
    observation = await fenceCheck();
  } catch {
    return { ok: false, code: "delivery_fence_unreadable" };
  }
  if (!observation || typeof observation !== "object" || observation.readable !== true) {
    return { ok: false, code: "delivery_fence_unreadable" };
  }
  if (observation.enabled !== true) return { ok: false, code: "delivery_fenced" };
  return { ok: true };
}

/** Promote prepared intent to a claimable queued task and bind its durable mission id. */
export async function promoteMissionTask({ query, taskId, missionId, fenceCheck = null, now = () => new Date().toISOString() } = {}) {
  if (!taskId || !missionId) return { ok: false, code: "mission_task_arguments_required" };
  const fence = await checkDeliveryFence(fenceCheck);
  if (!fence.ok) return fence;
  const updated = await query(
    "UPDATE habitat_ax_task_deliveries SET state = 'queued', mission_id = ?, updated_at = ?, last_error = NULL " +
    "WHERE delivery_id = ? AND state IN ('prepared', 'blocked') RETURNING delivery_id",
    [String(missionId), now(), String(taskId)]
  );
  if (Array.isArray(updated) && updated.length === 1) return { ok: true, taskId, missionId, state: "queued" };
  const rows = await query("SELECT state, mission_id FROM habitat_ax_task_deliveries WHERE delivery_id = ? LIMIT 1", [String(taskId)]);
  const row = rows?.[0];
  if (!row) return { ok: false, code: "task_not_found" };
  if (row.mission_id && String(row.mission_id) !== String(missionId)) return { ok: false, code: "delivery_mission_mismatch" };
  return { ok: true, taskId, missionId, state: row.state, promoted: false };
}

/** Keep a policy-blocked mission linked to its task, but never claimable. */
export async function blockMissionTask({ query, taskId, missionId, reason, now = () => new Date().toISOString() } = {}) {
  if (!taskId || !missionId) return { ok: false, code: "mission_task_arguments_required" };
  const updated = await query(
    "UPDATE habitat_ax_task_deliveries SET state = 'blocked', mission_id = ?, last_error = ?, updated_at = ? " +
    "WHERE delivery_id = ? AND state IN ('prepared', 'queued') RETURNING delivery_id",
    [String(missionId), String(reason || "approval_required").slice(0, 120), now(), String(taskId)]
  );
  if (Array.isArray(updated) && updated.length === 1) return { ok: true, taskId, missionId, state: "blocked" };
  const rows = await query("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = ? LIMIT 1", [String(taskId)]);
  return rows?.[0] ? { ok: true, taskId, missionId, state: rows[0].state, blocked: false } : { ok: false, code: "task_not_found" };
}

/**
 * Reconciliation for an interrupted submission. A prepared row whose mission was never promoted is
 * terminal after the grace window; it stays visible with evidence instead of being stranded or
 * executed later without its approval check.
 */
export async function reconcilePreparedTasks({ query, now = () => new Date().toISOString(), maxAgeMs = 15 * 60_000, fenceCheck = null } = {}) {
  const fence = await checkDeliveryFence(fenceCheck);
  if (!fence.ok) return fence;
  const at = Date.parse(now());
  const cutoff = new Date(at - Math.max(60_000, Number(maxAgeMs) || 900_000)).toISOString();
  const nowIso = now();
  // Repair: a mission that exists and has no open or rejected approval can be promoted, whether the
  // row is still prepared or was parked as blocked while its approval was open.
  const candidates = await query(
    "SELECT delivery_id, mission_id FROM habitat_ax_task_deliveries " +
    "WHERE state IN ('prepared', 'blocked') AND mission_id IS NOT NULL ORDER BY created_at LIMIT 50"
  );
  const promoted = [];
  for (const row of candidates || []) {
    const missions = await query("SELECT status, record_json FROM habitat_ax_missions WHERE id = ? LIMIT 1", [String(row.mission_id)]);
    const record = missions?.[0];
    if (!record) continue;
    let approvals = [];
    try { approvals = JSON.parse(record.record_json || "{}").approvals || []; } catch { approvals = null; }
    const ready = approvals !== null &&
      ["planned", "approved", "running"].includes(String(record.status)) &&
      approvals.every((item) => item.status === "approved");
    if (!ready) continue;
    const updated = await query(
      "UPDATE habitat_ax_task_deliveries SET state = 'queued', last_error = NULL, updated_at = ? " +
      "WHERE delivery_id = ? AND state IN ('prepared', 'blocked') AND mission_id = ? RETURNING delivery_id",
      [nowIso, String(row.delivery_id), String(row.mission_id)]
    );
    if ((updated || []).length) promoted.push(row.delivery_id);
  }
  const expired = await query(
    "UPDATE habitat_ax_task_deliveries SET state = 'timed_out', last_error = 'mission_not_promoted', updated_at = ? " +
    "WHERE state = 'prepared' AND created_at <= ? RETURNING delivery_id",
    [nowIso, cutoff]
  );
  return { ok: true, promoted, expired: (expired || []).map((row) => row.delivery_id) };
}

export async function readTask({ query, taskId } = {}) {
  if (!taskId) return { ok: false, code: "task_id_required" };
  const rows = await query(
    "SELECT delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, " +
    "lease_expires_at, mission_id, last_error, created_at, updated_at " +
    "FROM habitat_ax_task_deliveries WHERE delivery_id = ? LIMIT 1",
    [String(taskId)]
  );
  const row = rows?.[0];
  if (!row) return { ok: false, code: "task_not_found" };
  const task = { ...row };
  // Verified completion writes a JSON proof into the only free text column the task table has. A
  // completed task must not look like one carrying an error: surface the proof as `evidence` and
  // keep `last_error` for actual failures. Failed and timed-out rows are unchanged.
  if (task.state === "completed" && typeof task.last_error === "string" && task.last_error.startsWith("{")) {
    try {
      task.evidence = JSON.parse(task.last_error);
      task.last_error = null;
    } catch { /* not a proof document; leave it as text */ }
  }
  return { ok: true, task };
}

/**
 * Explicit claim-by-id is the legacy recovery path for blocked or expired tasks. It reacquires the
 * lease and starts the task atomically; the automatic claim-next worker uses the stricter
 * acknowledged → running two-phase lifecycle.
 */
export async function claimTask({
  query, taskId, owner, leaseMs = 120000, now = () => Date.now(), fenceCheck = null
} = {}) {
  if (!taskId || !owner) return { ok: false, code: "claim_arguments_required" };
  const fence = await checkDeliveryFence(fenceCheck);
  if (!fence.ok) return fence;
  const at = Number(now());
  const iso = new Date(at).toISOString();
  const lease = new Date(at + leaseMs).toISOString();
  const updated = await query(
    "UPDATE habitat_ax_task_deliveries SET state = 'running', lease_owner = ?, lease_expires_at = ?, " +
    "attempts = attempts + 1, updated_at = ? " +
    "WHERE delivery_id = ? AND (state = 'blocked' OR (state IN ('queued', 'acknowledged') " +
    "AND (lease_expires_at IS NULL OR lease_expires_at <= ?))) RETURNING delivery_id, attempts",
    [String(owner), lease, iso, String(taskId), iso]
  );
  if (!Array.isArray(updated) || updated.length !== 1) {
    const current = await readTask({ query, taskId });
    if (!current.ok) return current;
    return { ok: false, code: "task_not_claimable", state: current.task.state };
  }
  return { ok: true, taskId: String(taskId), state: "running", attempts: Number(updated[0].attempts || 1), leaseExpiresAt: lease };
}

/**
 * Claim one exact task atomically. The single UPDATE is the eligibility check and the claim, so two
 * workers racing for the same id cannot both succeed and no other row can be acknowledged as a side
 * effect. A queued task or an expired acknowledgement is claimable. A live lease owned by the same
 * worker is an idempotent replay; any other live lease is a conflict.
 */
export async function claimExpectedTask({
  query, taskId, owner, leaseMs = 120000, now = () => Date.now()
} = {}) {
  if (!taskId || !owner) return { ok: false, code: "claim_arguments_required" };
  const at = Number(now());
  const iso = new Date(at).toISOString();
  const lease = new Date(at + leaseMs).toISOString();
  const updated = await query(
    "UPDATE habitat_ax_task_deliveries SET state = 'acknowledged', lease_owner = ?, lease_expires_at = ?, updated_at = ? " +
    "WHERE delivery_id = ? AND (state = 'queued' OR (state = 'acknowledged' AND (lease_expires_at IS NULL OR lease_expires_at <= ?))) " +
    "RETURNING delivery_id, state, attempts, lease_owner, lease_expires_at",
    [String(owner), lease, iso, String(taskId), iso]
  );
  if (Array.isArray(updated) && updated.length === 1) {
    return { ok: true, taskId: String(taskId), state: "acknowledged", attempts: Number(updated[0].attempts || 0), leaseExpiresAt: lease, replay: false };
  }
  const current = await readTask({ query, taskId });
  if (!current.ok) return current;
  const task = current.task;
  if (task.state === "acknowledged" && String(task.lease_owner || "") === String(owner) &&
      task.lease_expires_at && String(task.lease_expires_at) > iso) {
    return { ok: true, taskId: String(taskId), state: "acknowledged", attempts: Number(task.attempts || 0), leaseExpiresAt: task.lease_expires_at, replay: true };
  }
  if (task.state === "acknowledged") return { ok: false, code: "task_already_claimed", state: task.state };
  return { ok: false, code: "task_not_claimable", state: task.state };
}

/**
 * Progress is a durable write while running; it can also park a task in `blocked`.
 * A `blocked` task is never resumed here: only the fenced explicit claim path may move it to
 * `running`. A blocked resume attempt still checks the durable fence first, so closed, unavailable,
 * malformed, or unreadable fence state returns the same fail-closed error as an explicit claim.
 */
export async function recordProgress({ query, taskId, owner, state = "running", note, missionId, now = () => new Date().toISOString(), fenceCheck = null } = {}) {
  if (!taskId || !owner) return { ok: false, code: "progress_arguments_required" };
  if (!["running", "blocked"].includes(state)) return { ok: false, code: "progress_state_invalid" };
  const at = now();
  const noteText = note ? String(note).slice(0, 500) : null;

  if (state === "running") {
    // Normal progress on an already-running task does not need the task-sweeper fence.
    const running = await query(
      "UPDATE habitat_ax_task_deliveries SET state = 'running', last_error = ?, mission_id = COALESCE(?, mission_id), updated_at = ? " +
      "WHERE delivery_id = ? AND lease_owner = ? AND state = 'running' AND lease_expires_at > ? RETURNING delivery_id",
      [noteText, missionId || null, at, String(taskId), String(owner), at]
    );
    if (Array.isArray(running) && running.length === 1) return { ok: true, taskId: String(taskId), state };
    const current = await readTask({ query, taskId });
    if (current.ok && current.task?.state === "blocked" && String(current.task.lease_owner || "") === String(owner)) {
      const fence = await checkDeliveryFence(fenceCheck);
      if (!fence.ok) return fence;
      // Even with an open fence, a worker must not resume its own blocked task through progress.
      // The fenced explicit claim path is the only blocked -> running transition.
    }
    return { ok: false, code: "task_not_running" };
  }

  const updated = await query(
    "UPDATE habitat_ax_task_deliveries SET state = 'blocked', last_error = ?, mission_id = COALESCE(?, mission_id), updated_at = ? " +
    "WHERE delivery_id = ? AND lease_owner = ? AND state IN ('running', 'blocked') AND lease_expires_at > ? RETURNING delivery_id",
    [noteText, missionId || null, at, String(taskId), String(owner), at]
  );
  if (!Array.isArray(updated) || updated.length !== 1) return { ok: false, code: "task_not_running" };
  return { ok: true, taskId: String(taskId), state };
}

/**
 * Completion is terminal and one-way: the WHERE clause requires a running task held by the same
 * owner, so a late or duplicated completion after failure cannot rewrite history.
 */
export async function completeTask({
  query, taskId, owner, state, evidence, missionId, now = () => new Date().toISOString()
} = {}) {
  if (!taskId || !owner) return { ok: false, code: "completion_arguments_required" };
  if (!TERMINAL_STATES.includes(state)) return { ok: false, code: "completion_state_invalid" };
  const bounded = boundedDeliveryEvidence(evidence);
  // A completed outcome is a proof: refuse rather than truncate, because a cut proof is not a proof.
  // A failed outcome is a diagnostic reason; the delivery path already sends a bounded, marked document
  // for it, so a generic caller keeps the previous bounded behavior instead of changing contract.
  if (!bounded.ok && state === "completed" && bounded.structured) {
    return { ok: false, code: "delivery_evidence_too_large", length: bounded.length, max: DELIVERY_EVIDENCE_MAX };
  }
  const storedEvidence = bounded.ok ? bounded.text : bounded.text.slice(0, DELIVERY_EVIDENCE_MAX);
  const updated = await query(
    "UPDATE habitat_ax_task_deliveries SET state = ?, last_error = ?, mission_id = COALESCE(?, mission_id), " +
    "lease_expires_at = NULL, updated_at = ? WHERE delivery_id = ? AND lease_owner = ? AND state = 'running' " +
    "AND lease_expires_at > ? RETURNING delivery_id",
    [state, storedEvidence, missionId || null, now(), String(taskId), String(owner), now()]
  );
  if (!Array.isArray(updated) || updated.length !== 1) {
    const current = await readTask({ query, taskId });
    if (!current.ok) return current;
    return { ok: false, code: "task_not_completable", state: current.task.state };
  }
  return { ok: true, taskId: String(taskId), state };
}

/**
 * Expired leases are recovered, not duplicated: a task under the retry limit returns to `queued`
 * and keeps its delivery id, and one at the limit becomes `timed_out` instead of retrying forever.
 */
export async function sweepExpiredLeases({ query, now = () => new Date().toISOString(), maxAttempts = 3 } = {}) {
  const at = now();
  const requeued = await query(
    "UPDATE habitat_ax_task_deliveries SET state = 'queued', lease_owner = NULL, lease_expires_at = NULL, " +
    "last_error = 'lease_expired', updated_at = ? WHERE state = 'running' AND lease_expires_at IS NOT NULL " +
    "AND lease_expires_at <= ? AND attempts < ? RETURNING delivery_id",
    [at, at, Number(maxAttempts)]
  );
  const timedOut = await query(
    "UPDATE habitat_ax_task_deliveries SET state = 'timed_out', lease_owner = NULL, lease_expires_at = NULL, " +
    "last_error = 'retry_limit_reached', updated_at = ? WHERE state = 'running' AND lease_expires_at IS NOT NULL " +
    "AND lease_expires_at <= ? AND attempts >= ? RETURNING delivery_id",
    [at, at, Number(maxAttempts)]
  );
  return {
    ok: true,
    requeued: (requeued || []).map((row) => row.delivery_id),
    timedOut: (timedOut || []).map((row) => row.delivery_id)
  };
}

/**
 * Staging intake configuration, read only from the environment so no identifier or secret is
 * committed. Every value is required: an unset or malformed value refuses intake (fail closed)
 * rather than falling back to a permissive default.
 *
 *   HABITAT_GITHUB_WEBHOOK_SECRET   webhook signing secret (never logged)
 *   HABITAT_GITHUB_ACTOR_IDS        comma-separated immutable numeric GitHub user ids
 *   HABITAT_GITHUB_REPO             exact "owner/name" repository
 *   HABITAT_GITHUB_ISSUES           comma-separated issue/PR numbers allowed to carry directives
 */
export const GITHUB_INTAKE_FLAG = "HABITAT_GITHUB_WEBHOOK_INTAKE_ENABLED";

export const INTAKE_ENV = Object.freeze({
  secret: "HABITAT_GITHUB_WEBHOOK_SECRET",
  actorIds: "HABITAT_GITHUB_ACTOR_IDS",
  repo: "HABITAT_GITHUB_REPO",
  issues: "HABITAT_GITHUB_ISSUES"
});

/** Exact-true flag; any other value keeps webhook intake closed. */
export function githubIntakeEnabled(env = process.env) {
  return String(env?.[GITHUB_INTAKE_FLAG] ?? "").trim().toLowerCase() === "true";
}

/**
 * Presence-only intake status. Names only: never a secret value, actor id, repo or issue number.
 * A value that is present but malformed is reported as missing so the route fails closed.
 */
export function githubIntakeStatus(env = process.env) {
  const missing = [];
  const secret = String(env?.[INTAKE_ENV.secret] || "").trim();
  const repo = String(env?.[INTAKE_ENV.repo] || "").trim();
  const actorIds = String(env?.[INTAKE_ENV.actorIds] || "").split(",").map(value => value.trim()).filter(Boolean);
  const issues = String(env?.[INTAKE_ENV.issues] || "").split(",").map(value => value.trim()).filter(Boolean);
  if (!secret) missing.push(INTAKE_ENV.secret);
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) missing.push(INTAKE_ENV.repo);
  if (!actorIds.length || actorIds.some(value => !/^\d+$/.test(value))) missing.push(INTAKE_ENV.actorIds);
  if (!issues.length || issues.some(value => !/^\d+$/.test(value))) missing.push(INTAKE_ENV.issues);
  return { flagEnabled: githubIntakeEnabled(env), configured: missing.length === 0, missing };
}

export function githubIntakeConfig(env = {}) {
  const secret = String(env[INTAKE_ENV.secret] || "").trim();
  const repo = String(env[INTAKE_ENV.repo] || "").trim();
  const actorIds = String(env[INTAKE_ENV.actorIds] || "").split(",").map((value) => value.trim()).filter(Boolean);
  const issues = String(env[INTAKE_ENV.issues] || "").split(",").map((value) => value.trim()).filter(Boolean);
  if (!secret) return { ok: false, code: "intake_secret_unavailable" };
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return { ok: false, code: "intake_repository_invalid" };
  if (!actorIds.length || actorIds.some((value) => !/^\d+$/.test(value))) return { ok: false, code: "intake_actor_ids_invalid" };
  if (!issues.length || issues.some((value) => !/^\d+$/.test(value))) return { ok: false, code: "intake_issue_numbers_invalid" };
  return {
    ok: true,
    secret,
    repo,
    actorIds: actorIds.map(String),
    issues: issues.map(Number)
  };
}

/**
 * Renewal extends a live lease. An expired lease is refused, because by then another worker may
 * already own the task: this is the guard that stops a stale worker writing after reclaim.
 */
export async function renewLease({ query, taskId, owner, leaseMs = 120000, now = () => Date.now() } = {}) {
  if (!taskId || !owner) return { ok: false, code: "renew_arguments_required" };
  const at = Number(now());
  const iso = new Date(at).toISOString();
  const lease = new Date(at + leaseMs).toISOString();
  const updated = await query(
    "UPDATE habitat_ax_task_deliveries SET lease_expires_at = ?, updated_at = ? " +
    "WHERE delivery_id = ? AND lease_owner = ? AND state = 'running' " +
    "AND lease_expires_at > ? RETURNING delivery_id",
    [lease, iso, String(taskId), String(owner), iso]
  );
  if (!Array.isArray(updated) || updated.length !== 1) return { ok: false, code: "lease_not_held" };
  return { ok: true, taskId: String(taskId), leaseExpiresAt: lease };
}

/**
 * Acknowledge the oldest queued task, or reclaim an expired acknowledgment, for this worker.
 * Selection and lease assignment happen in one statement, so competing workers cannot both receive
 * the same task. A separate startTask transition is required before execution. Blocked tasks are not
 * eligible: an owner-blocked task resumes only through an explicit claim by its id.
 */
export async function claimNextTask({ query, owner, leaseMs = 120000, now = () => Date.now() } = {}) {
  if (!owner) return { ok: false, code: "claim_arguments_required" };
  const at = Number(now());
  const iso = new Date(at).toISOString();
  const lease = new Date(at + leaseMs).toISOString();
  const updated = await query(
    "UPDATE habitat_ax_task_deliveries SET state = 'acknowledged', lease_owner = ?, lease_expires_at = ?, " +
    "updated_at = ? WHERE delivery_id = (" +
    "SELECT delivery_id FROM habitat_ax_task_deliveries WHERE state = 'queued' OR " +
    "(state = 'acknowledged' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)) " +
    "ORDER BY rowid LIMIT 1) AND (state = 'queued' OR " +
    "(state = 'acknowledged' AND (lease_expires_at IS NULL OR lease_expires_at <= ?))) RETURNING delivery_id",
    [String(owner), lease, iso, iso, iso]
  );
  if (!Array.isArray(updated) || updated.length !== 1) return { ok: false, code: "no_claimable_task" };
  return { ok: true, taskId: updated[0].delivery_id, state: "acknowledged", leaseExpiresAt: lease };
}

/**
 * Start is a separate, idempotency-safe transition after the worker has read back its acknowledgment.
 * Only the authenticated lease owner may start, and the lease must still be live.
 */
export async function startTask({ query, taskId, owner, now = () => Date.now() } = {}) {
  if (!taskId || !owner) return { ok: false, code: "start_arguments_required" };
  const iso = new Date(Number(now())).toISOString();
  const updated = await query(
    "UPDATE habitat_ax_task_deliveries SET state = 'running', attempts = attempts + 1, updated_at = ? " +
    "WHERE delivery_id = ? AND lease_owner = ? AND state = 'acknowledged' AND lease_expires_at > ? " +
    "RETURNING delivery_id, attempts",
    [iso, String(taskId), String(owner), iso]
  );
  if (!Array.isArray(updated) || updated.length !== 1) {
    const current = await readTask({ query, taskId });
    if (!current.ok) return current;
    return { ok: false, code: "task_not_startable", state: current.task.state };
  }
  return { ok: true, taskId: String(taskId), state: "running", attempts: Number(updated[0].attempts || 1) };
}

/** Bounded, filtered listing for worker and cockpit discovery. */
export async function listTasks({ query, state = null, limit = 20, offset = 0 } = {}) {
  const size = Math.min(100, Math.max(1, Number(limit) || 20));
  const skip = Math.max(0, Number(offset) || 0);
  if (state !== null && state !== undefined && !TASK_STATES.includes(String(state))) {
    return { ok: false, code: "task_state_invalid" };
  }
  const rows = state
    ? await query(
      "SELECT delivery_id, state, attempts, lease_owner, lease_expires_at, issue_number, kind, created_at, updated_at " +
      "FROM habitat_ax_task_deliveries WHERE state = ? ORDER BY created_at DESC LIMIT ? OFFSET ?",
      [String(state), size, skip]
    )
    : await query(
      "SELECT delivery_id, state, attempts, lease_owner, lease_expires_at, issue_number, kind, created_at, updated_at " +
      "FROM habitat_ax_task_deliveries ORDER BY created_at DESC LIMIT ? OFFSET ?",
      [size, skip]
    );
  return { ok: true, tasks: rows || [], limit: size, offset: skip };
}
