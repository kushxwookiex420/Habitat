import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { resolveLeaseClock } from "./ax-lease-clock.mjs";
import { ACTIVE_MISSION_STATES, activeMissionStatusSqlList, isActiveMissionStatus, isCanonicalMissionStatus } from "./ax-mission-transition-policy.mjs";
export { ACTIVE_MISSION_STATES, isActiveMissionStatus };

export const TASK_MIGRATION = "0025_ax_task_deliveries";
export const TASK_BRIDGE_MIGRATION = "0038_ax_execution_bridge";
// `dispatched` is the durable handoff marker: the command lane reserved this delivery and owns it.
// Neither claim path selects it (claimNextTask only takes `queued`; claimTask takes `blocked` or
// `queued`/`acknowledged` with an expired lease), so the legacy worker cannot execute a delivery
// that was handed to the command executor. `delivered` is the distinct bridge handoff state: a
// task is delivered with a verifiable receipt before a worker can acknowledge it, and it is
// acknowledged before execution can start.
export const TASK_STATES = Object.freeze([
  "prepared", "queued", "delivered", "acknowledged", "dispatched", "running", "blocked", "completed", "failed", "timed_out"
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

// Mission 176: lease decisions use the storage clock with a persisted high-water mark. The
// active-mission set for acknowledgement reconciliation is limited to executable mission states:
// a mission parked at an approval or policy gate (`approval_required`, `blocked`) must not have its
// task requeued, because the worker would then execute without the owner gate. A missing or
// inactive mission closes an expired acknowledgement instead of requeueing it.
const ACTIVE_MISSION_SQL = activeMissionStatusSqlList();
export async function missionTableAvailable(query) {
  try {
    await query("SELECT 1 FROM habitat_ax_missions LIMIT 1");
    return true;
  } catch (error) {
    if (/no such table/i.test(String(error?.message || ""))) return false;
    throw error;
  }
}

/** Distinguish positive absence of the mission table from an unreadable mission table. */
export async function missionTableState(query) {
  try {
    return { ok: true, available: await missionTableAvailable(query) };
  } catch {
    return { ok: false, code: "mission_read_unavailable", uncertain: true, retryable: true };
  }
}

export function missionGateSql(missionsAvailable, column = "mission_id") {
  const expression = String(column);
  if (!missionsAvailable) return " AND " + expression + " IS NULL";
  // A non-null mission must exist AND be executable. A missing mission row fails closed; it is not
  // treated as "no gate". Missionless legacy rows remain governed by their explicit NULL link.
  return " AND (" + expression + " IS NULL OR EXISTS (SELECT 1 FROM habitat_ax_missions m WHERE m.id = " + expression +
    " AND m.status IN (" + ACTIVE_MISSION_SQL + ")))";
}

/** Resolve whether a task's linked mission is currently authorized to execute. */
export async function taskMissionActive({ query, missionId } = {}) {
  if (missionId === null || missionId === undefined) {
    return { ok: true, active: true, found: false, missionId: null, status: null };
  }
  if (!(await missionTableAvailable(query))) {
    return { ok: false, active: false, code: "mission_not_active", missionId: String(missionId), status: null };
  }
  const rows = await query("SELECT status FROM habitat_ax_missions WHERE id = ? LIMIT 1", [String(missionId)]);
  if (!rows || rows.length === 0) {
    return { ok: false, active: false, found: false, code: "mission_not_found", missionId: String(missionId), status: null };
  }
  const status = rows[0].status ?? null;
  if (!isActiveMissionStatus(status)) {
    return { ok: false, active: false, found: true, code: "mission_not_active", missionId: String(missionId), status };
  }
  return { ok: true, active: true, found: true, missionId: String(missionId), status };
}

export async function missionGateRefusal(query, task, states) {
  if (!task || task.mission_id === null || task.mission_id === undefined) return null;
  if (Array.isArray(states) && !states.includes(String(task.state))) return null;
  const active = await taskMissionActive({ query, missionId: task.mission_id });
  return active.ok ? null : { ok: false, code: active.code || "mission_not_active", state: task.state };
}

/**
 * Migration 0038 activates the strict bridge lifecycle. Once its tables exist, legacy claim paths
 * fail closed instead of inferring delivery or execution from a single claim. Old-schema callers
 * (including the pre-0038 migration tests) keep the legacy behavior only while the bridge tables are
 * absent; production must apply 0038 before deploying bridge code.
 */
/**
 * Mission 202: distinguish positive legacy-schema absence from an unreadable or partial bridge
 * schema. Only `state: "absent"` (zero bridge tables) may take the legacy path. A thrown probe
 * returns `ok: false` with uncertainty; a partial schema returns `state: "incomplete"`. Both must
 * fail closed instead of being treated as legacy.
 */
export async function taskBridgeSchemaState(query) {
  if (typeof query !== "function") {
    return { ok: false, code: "bridge_schema_unavailable", uncertain: true, retryable: true, detail: "schema_probe_unavailable" };
  }
  try {
    const rows = await query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?, ?, ?, ?)",
      ["habitat_ax_task_lifecycle", "habitat_ax_task_lifecycle_events", "habitat_ax_task_escalations",
        "habitat_ax_task_leases", "habitat_ax_task_execution_attempts"]
    );
    const present = [...new Set((rows || []).map((row) => String(row.name)))].sort();
    if (present.length === 0) return { ok: true, state: "absent", bridge: false, present };
    if (present.length === 5) return { ok: true, state: "present", bridge: true, present };
    // 0039 is required with 0038: without lease fencing and the execution-attempt ledger the bridge
    // must fail closed rather than run a transition with incomplete durability guarantees.
    return { ok: true, state: "incomplete", bridge: false, present };
  } catch {
    return { ok: false, code: "bridge_schema_unavailable", uncertain: true, retryable: true, detail: "schema_probe_unavailable" };
  }
}

export async function taskBridgeAvailable(query) {
  const schema = await taskBridgeSchemaState(query);
  return schema.ok === true && schema.bridge === true;
}

async function ensureTaskLifecycleRow(query, taskId, iso = new Date().toISOString()) {
  await query(
    "INSERT INTO habitat_ax_task_lifecycle (delivery_id, updated_at) VALUES (?, ?) " +
      "ON CONFLICT(delivery_id) DO NOTHING",
    [String(taskId), iso]
  );
}

/** Internal lease grant used by the worker and gateway; never logs or exposes credentials. */
export async function readLeaseGrant({ query, taskId } = {}) {
  if (!taskId) return { ok: false, code: "task_id_required" };
  try {
    const rows = await query(
      "SELECT lease_token, fencing_version, updated_at FROM habitat_ax_task_leases WHERE delivery_id = ? LIMIT 1",
      [String(taskId)]
    );
    const row = rows?.[0];
    if (!row) return { ok: false, code: "lease_grant_missing" };
    return {
      ok: true,
      leaseToken: String(row.lease_token),
      fencingVersion: Number(row.fencing_version || 0),
      updatedAt: row.updated_at || null
    };
  } catch {
    return { ok: false, code: "lease_grant_unavailable" };
  }
}

// Mission 183: every lease-bound mutation under the bridge requires a well-formed current token.
// A missing, empty or malformed token is never allowed to become a wildcard predicate.
const LEASE_TOKEN_PATTERN = /^lease_[0-9a-f]{32}$/;
function strictFencingVersion(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return { ok: false, code: "fencing_version_invalid" };
  }
  return { ok: true, version: value };
}

export function validateLeaseToken(value) {
  if (value === null || value === undefined) return { ok: false, code: "lease_token_required" };
  if (typeof value !== "string") return { ok: false, code: "lease_token_invalid" };
  if (!value.trim()) return { ok: false, code: "lease_token_required" };
  if (!LEASE_TOKEN_PATTERN.test(value)) return { ok: false, code: "lease_token_invalid" };
  return { ok: true, leaseToken: value };
}

/** Compare a caller token with the persisted current lease row without mutating state. */
export async function verifyBridgeLeaseToken({ query, taskId, leaseToken = null } = {}) {
  const schema = await taskBridgeSchemaState(query);
  if (!schema.ok) return { ...schema };
  if (schema.state === "incomplete") return { ok: false, code: "bridge_schema_incomplete", retryable: false };
  if (schema.state !== "present") return { ok: true, bridge: false };
  const checked = validateLeaseToken(leaseToken);
  if (!checked.ok) return { ...checked, bridge: true };
  const grant = await readLeaseGrant({ query, taskId });
  if (!grant.ok || grant.leaseToken !== checked.leaseToken) {
    return { ok: false, code: "lease_token_invalid", bridge: true };
  }
  return { ok: true, bridge: true, leaseToken: checked.leaseToken, fencingVersion: grant.fencingVersion };
}

/**
 * Mission 187: authorize a completion or completion replay against the current persisted execution
 * generation. The completed task row alone is never proof: the caller must still own the current
 * lease token, the current latest attempt must be the terminal outcome of that same owner with the
 * stored evidence, and an optional attempt number, idempotency key, fencing version or receipt
 * must match the current generation. Recovery rotates the token, advances fencing and leaves the
 * latest attempt uncertain, so a stale worker cannot obtain replay success or advance the mission.
 */
export async function verifyCompletionReplay({
  query, taskId, owner, state = "completed", leaseToken = null, fencingVersion = null,
  idempotencyKey = null, receipt = null, attemptNo = null
} = {}) {
  if (!taskId || !owner) return { ok: false, code: "completion_arguments_required" };
  if (!["completed", "failed"].includes(state)) return { ok: false, code: "completion_state_invalid" };
  const schema = await taskBridgeSchemaState(query);
  if (!schema.ok) return { ok: false, code: "completion_replay_unavailable", uncertain: true, retryable: true, detail: "schema_probe_unavailable" };
  if (schema.state === "incomplete") return { ok: false, code: "bridge_schema_incomplete", retryable: false };
  if (schema.state !== "present") return { ok: true, bridge: false };
  const token = validateLeaseToken(leaseToken);
  if (!token.ok) return { ...token, bridge: true };
  let row = null;
  try {
    const rows = await query(
      "SELECT d.delivery_id, d.state, d.lease_owner, d.mission_id, d.last_error, " +
        "l.lease_token, l.fencing_version, lc.delivery_receipt, " +
        "a.id AS attempt_id, a.attempt_no, a.lease_owner AS attempt_owner, a.idempotency_key, " +
        "a.status AS attempt_status, a.evidence AS attempt_evidence, a.finished_at AS attempt_finished_at " +
        "FROM habitat_ax_task_deliveries d " +
        "LEFT JOIN habitat_ax_task_leases l ON l.delivery_id = d.delivery_id " +
        "LEFT JOIN habitat_ax_task_lifecycle lc ON lc.delivery_id = d.delivery_id " +
        "LEFT JOIN habitat_ax_task_execution_attempts a ON a.delivery_id = d.delivery_id " +
        "AND a.attempt_no = (SELECT MAX(a2.attempt_no) FROM habitat_ax_task_execution_attempts a2 " +
        "WHERE a2.delivery_id = d.delivery_id) " +
        "WHERE d.delivery_id = ? LIMIT 1",
      [String(taskId)]
    );
    row = rows?.[0] || null;
  } catch {
    return { ok: false, code: "completion_replay_unavailable", bridge: true };
  }
  if (!row) return { ok: false, code: "task_not_found", bridge: true };
  if (String(row.state) !== String(state)) {
    return { ok: false, code: "task_not_completable", state: row.state, bridge: true };
  }
  if (String(row.lease_owner ?? "") !== String(owner)) {
    return { ok: false, code: "lease_not_held", state: row.state, bridge: true };
  }
  if (!row.lease_token || String(row.lease_token) !== token.leaseToken) {
    return { ok: false, code: "lease_token_invalid", state: row.state, bridge: true };
  }
  if (fencingVersion !== null && fencingVersion !== undefined) {
    const strict = strictFencingVersion(fencingVersion);
    if (!strict.ok) return { ok: false, code: strict.code, state: row.state, bridge: true };
    if (Number(row.fencing_version) !== strict.version) {
      return { ok: false, code: "fencing_generation_stale", state: row.state, bridge: true };
    }
  }
  const expectedAttemptStatus = state === "completed" ? "succeeded" : "failed";
  if (!row.attempt_id || String(row.attempt_status || "") !== expectedAttemptStatus ||
      String(row.attempt_owner ?? "") !== String(owner) || !row.attempt_finished_at ||
      String(row.attempt_evidence ?? "") !== String(row.last_error ?? "")) {
    return {
      ok: false, code: "completion_generation_stale", state: row.state, bridge: true,
      attemptNo: row.attempt_no ?? null
    };
  }
  if (idempotencyKey !== null && idempotencyKey !== undefined) {
    if (typeof idempotencyKey !== "string" || !idempotencyKey.trim() ||
        String(row.idempotency_key) !== idempotencyKey) {
      return { ok: false, code: "idempotency_key_stale", state: row.state, bridge: true };
    }
  }
  if (attemptNo !== null && attemptNo !== undefined) {
    if (!Number.isInteger(Number(attemptNo)) || Number(row.attempt_no) !== Number(attemptNo)) {
      return { ok: false, code: "attempt_generation_stale", state: row.state, bridge: true };
    }
  }
  if (receipt !== null && receipt !== undefined) {
    if (typeof receipt !== "string" || !receipt || String(row.delivery_receipt ?? "") !== receipt) {
      return { ok: false, code: "completion_receipt_stale", state: row.state, bridge: true };
    }
  }
  if (row.mission_id !== null && row.mission_id !== undefined) {
    const missions = await query("SELECT status FROM habitat_ax_missions WHERE id = ? LIMIT 1", [String(row.mission_id)]);
    const mission = missions?.[0];
    if (!mission) return { ok: false, code: "mission_not_found", state: row.state, bridge: true };
    const status = String(mission.status || "");
    const allowed = isActiveMissionStatus(status) ||
      (state === "completed" ? status === "completed" : ["failed", "completed"].includes(status));
    if (!allowed) return { ok: false, code: "mission_not_active", state: row.state, missionStatus: status, bridge: true };
  }
  return {
    ok: true, bridge: true, taskId: String(row.delivery_id), state, owner: String(row.lease_owner),
    attemptId: row.attempt_id, attemptNo: Number(row.attempt_no),
    fencingVersion: Number(row.fencing_version), idempotencyKey: String(row.idempotency_key)
  };
}

/** Controlled transition errors: a rollback returns a stable code, never an uncaught SQL exception. */
function transitionFailure(error, fallbackCode = "atomic_transition_failed") {
  const message = String(error?.message || error || "");
  if (/task_mission_identity_immutable/.test(message)) return { ok: false, code: "mission_identity_mismatch" };
  if (/blocker_requires_owner_recovery/.test(message)) return { ok: false, code: "blocker_requires_owner_recovery", state: "blocked" };
  if (/execution_receipt_exists/.test(message)) return { ok: false, code: "execution_receipt_exists" };
  if (/execution_adapter_unavailable/.test(message)) return { ok: false, code: "execution_adapter_unavailable" };
  return { ok: false, code: fallbackCode, retryable: false };
}

function leaseGrantWhere(alias, { leaseToken = null, fencingVersion = null, requireToken = false, requireAttempt = false } = {}) {
  const filters = [];
  const params = [];
  let token = leaseToken;
  if (requireToken) {
    const checked = validateLeaseToken(leaseToken);
    if (!checked.ok) return { ok: false, code: checked.code, sql: "", params: [] };
    token = checked.leaseToken;
  }
  if (token !== null && token !== undefined) {
    let tokenSql = "EXISTS (SELECT 1 FROM habitat_ax_task_leases l WHERE l.delivery_id = " + alias + ".delivery_id AND l.lease_token = ?";
    params.push(String(token));
    if (fencingVersion !== null && fencingVersion !== undefined) {
      const strict = strictFencingVersion(fencingVersion);
      if (!strict.ok) return { ok: false, code: strict.code, sql: "", params: [] };
      tokenSql += " AND l.fencing_version = ?";
      params.push(strict.version);
    }
    tokenSql += ")";
    filters.push(tokenSql);
  }
  if (requireAttempt) {
    // Bind the token to the current in-flight execution attempt owned by the same worker.
    filters.push(
      "EXISTS (SELECT 1 FROM habitat_ax_task_execution_attempts a WHERE a.delivery_id = " + alias + ".delivery_id " +
      "AND a.status = 'in_flight' AND a.lease_owner = " + alias + ".lease_owner " +
      "AND a.attempt_no = (SELECT MAX(a2.attempt_no) FROM habitat_ax_task_execution_attempts a2 WHERE a2.delivery_id = " + alias + ".delivery_id))"
    );
  }
  return { ok: true, leaseToken: token, fencingVersion, sql: filters.length ? " AND " + filters.join(" AND ") : "", params };
}

export async function bridgeLeaseGrant(query, { leaseToken = null, fencingVersion = null, requireAttempt = false } = {}) {
  const schema = await taskBridgeSchemaState(query);
  if (!schema.ok) return { ...schema };
  if (schema.state === "incomplete") return { ok: false, code: "bridge_schema_incomplete", retryable: false };
  const bridge = schema.state === "present";
  const grant = leaseGrantWhere("habitat_ax_task_deliveries", {
    leaseToken, fencingVersion,
    requireToken: bridge,
    requireAttempt: bridge && requireAttempt
  });
  return { ...grant, bridge };
}

async function classifyLeaseFailure({ query, taskId, owner, grant, nowIso, task, expectAttempt = false }) {
  if (!grant.bridge || String(task.state) !== "running") return null;
  if (String(task.lease_owner || "") !== String(owner)) {
    return { ok: false, code: "lease_not_held", state: task.state };
  }
  const currentGrant = await readLeaseGrant({ query, taskId });
  const fencingMismatch = grant.fencingVersion !== null && grant.fencingVersion !== undefined &&
    Number(currentGrant.fencingVersion) !== Number(grant.fencingVersion);
  if (!currentGrant.ok || currentGrant.leaseToken !== grant.leaseToken || fencingMismatch) {
    return { ok: false, code: "lease_token_invalid", state: task.state };
  }
  if (!task.lease_expires_at || String(task.lease_expires_at) <= String(nowIso)) {
    return { ok: false, code: "lease_expired", state: task.state };
  }
  if (expectAttempt) {
    const attempts = await query(
      "SELECT 1 FROM habitat_ax_task_execution_attempts WHERE delivery_id = ? AND status = 'in_flight' " +
        "AND lease_owner = ? ORDER BY attempt_no DESC LIMIT 1",
      [String(taskId), String(owner)]
    );
    if (!(attempts || []).length) return { ok: false, code: "lease_not_held", state: task.state };
  }
  return null;
}

function requestedMissionMismatch(requestedMissionId, persistedMissionId) {
  if (requestedMissionId === null || requestedMissionId === undefined) return false;
  return String(persistedMissionId ?? "") !== String(requestedMissionId);
}

export async function appendTaskLifecycleEvent({
  query, taskId, type, from = null, to = null, actor = "system", detail = null,
  now = new Date().toISOString()
} = {}) {
  if (!taskId || !type) return { ok: false, code: "lifecycle_event_arguments_required" };
  const schema = await taskBridgeSchemaState(query);
  if (!schema.ok) return { ...schema };
  if (schema.state === "incomplete") return { ok: false, code: "bridge_schema_incomplete", retryable: false };
  if (schema.state !== "present") return { ok: false, code: "bridge_migration_missing" };
  let stored = null;
  if (detail !== null && detail !== undefined) {
    stored = typeof detail === "string" ? detail : JSON.stringify(detail);
    if (stored.length > 500) stored = stored.slice(0, 500);
  }
  await query(
    "INSERT INTO habitat_ax_task_lifecycle_events " +
      "(delivery_id, event_type, from_state, to_state, actor, detail, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?)",
    [String(taskId), String(type).slice(0, 80), from, to, actor ? String(actor).slice(0, 80) : null, stored, String(now)]
  );
  return { ok: true };
}

async function persistTaskEscalation({ query, taskId, missionId = null, reason, attempts = 0, detail = null, nowIso } = {}) {
  const schema = await taskBridgeSchemaState(query);
  if (!schema.ok || schema.state !== "present") return null;
  const count = Math.max(0, Number(attempts) || 0);
  const escalationId = "esc_" + createHash("sha256")
    .update(String(taskId) + "|" + String(reason) + "|" + String(count))
    .digest("hex").slice(0, 24);
  const inserted = await query(
    "INSERT INTO habitat_ax_task_escalations " +
      "(escalation_id, delivery_id, mission_id, reason, status, attempts, detail, created_at) " +
      "VALUES (?, ?, ?, ?, 'open', ?, ?, ?) " +
      "ON CONFLICT (delivery_id, reason, attempts) DO NOTHING RETURNING escalation_id",
    [escalationId, String(taskId), missionId ? String(missionId) : null, String(reason).slice(0, 80), count,
      detail ? String(detail).slice(0, 500) : null, nowIso]
  );
  if (!Array.isArray(inserted) || inserted.length !== 1) return null;
  await appendTaskLifecycleEvent({
    query, taskId, type: "escalation.created", actor: "system",
    detail: { escalationId, reason: String(reason), attempts: count }, now: nowIso
  });
  return escalationId;
}

function bridgeBackoffMs(attempts, baseMs = 30000) {
  const exponent = Math.max(0, Math.min(8, (Number(attempts) || 1) - 1));
  return Math.min(300000, Math.max(1, Number(baseMs) || 30000) * (2 ** exponent));
}

/**
 * Lease decisions use the storage clock by default. Tests may inject `now`; production callers omit
 * it, so no process-local wall clock can extend a lease or authorize a stale owner.
 */
export async function taskLeaseClock(query, now) {
  return resolveLeaseClock({ run: (sql, params = []) => query(sql, params), now });
}

function clockFailure(clock) {
  return { ok: false, code: clock.code || "clock_unavailable" };
}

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
export const SUPPORTED_DELIVERY_KINDS = Object.freeze(["ci.status", "bridge.probe"]);

export async function prepareMissionTask({
  query, clientId, idempotencyKey, commit, kind = "ci.status", missionId = null,
  now = () => new Date().toISOString(), id = () => randomUUID()
} = {}) {
  const owner = String(clientId || "").trim();
  const key = String(idempotencyKey || "").trim();
  const sha = String(commit || "").trim().toLowerCase();
  const taskKind = String(kind || "ci.status").trim();
  const parentMissionId = String(missionId || "").trim();
  if (!owner || !key || !sha || !parentMissionId) return { ok: false, code: "mission_task_arguments_required" };
  if (!/^[0-9a-f]{7,40}$/.test(sha)) return { ok: false, code: "delivery_commit_invalid" };
  if (!SUPPORTED_DELIVERY_KINDS.includes(taskKind)) return { ok: false, code: "delivery_kind_unsupported" };

  const source = "chatgpt";
  const externalId = source + ":" + owner + ":" + key;
  const taskId = "tsk_" + id();
  const at = now();
  const inserted = await query(
    "INSERT INTO habitat_ax_task_deliveries " +
      "(delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, mission_id, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, NULL, ?, ?, 'prepared', ?, ?, ?) " +
      "ON CONFLICT (source, github_delivery_id) DO NOTHING RETURNING delivery_id",
    [taskId, source, externalId, owner, taskKind, DIRECTIVE_MARKER + " " + taskKind + " " + sha, parentMissionId, at, at]
  );
  if (Array.isArray(inserted) && inserted.length === 1) return { ok: true, taskId, state: "prepared", replay: false, missionId: parentMissionId };
  const rows = await query(
    "SELECT delivery_id, state, mission_id FROM habitat_ax_task_deliveries WHERE source = ? AND github_delivery_id = ? LIMIT 1",
    [source, externalId]
  );
  const row = rows?.[0];
  if (!row) return { ok: false, code: "delivery_unavailable" };
  if (row.mission_id && String(row.mission_id) !== parentMissionId) return { ok: false, code: "delivery_mission_mismatch" };
  return { ok: true, taskId: row.delivery_id, state: row.state, missionId: row.mission_id || parentMissionId, replay: true };
}

/** Promote prepared intent to a claimable queued task and bind its durable mission id. */
export async function promoteMissionTask({ query, taskId, missionId, now = () => new Date().toISOString() } = {}) {
  if (!taskId || !missionId) return { ok: false, code: "mission_task_arguments_required" };
  const parentMissionId = String(missionId);
  try {
    const updated = await query(
      "UPDATE habitat_ax_task_deliveries SET state = 'queued', mission_id = COALESCE(mission_id, ?), updated_at = ?, last_error = NULL " +
      "WHERE delivery_id = ? AND state IN ('prepared', 'blocked') AND (mission_id IS NULL OR mission_id = ?) RETURNING delivery_id",
      [parentMissionId, now(), String(taskId), parentMissionId]
    );
    if (Array.isArray(updated) && updated.length === 1) return { ok: true, taskId, missionId: parentMissionId, state: "queued" };
  } catch (error) {
    const failure = transitionFailure(error);
    if (failure.code === "mission_identity_mismatch") return { ok: false, code: "delivery_mission_mismatch" };
    return failure;
  }
  const rows = await query("SELECT state, mission_id FROM habitat_ax_task_deliveries WHERE delivery_id = ? LIMIT 1", [String(taskId)]);
  const row = rows?.[0];
  if (!row) return { ok: false, code: "task_not_found" };
  if (row.mission_id && String(row.mission_id) !== parentMissionId) return { ok: false, code: "delivery_mission_mismatch" };
  return { ok: true, taskId, missionId: parentMissionId, state: row.state, promoted: false };
}

/** Keep a policy-blocked mission linked to its task, but never claimable. */
export async function blockMissionTask({ query, taskId, missionId, reason, now = () => new Date().toISOString() } = {}) {
  if (!taskId || !missionId) return { ok: false, code: "mission_task_arguments_required" };
  const parentMissionId = String(missionId);
  try {
    const updated = await query(
      "UPDATE habitat_ax_task_deliveries SET state = 'blocked', mission_id = COALESCE(mission_id, ?), last_error = ?, updated_at = ? " +
      "WHERE delivery_id = ? AND state IN ('prepared', 'queued') AND (mission_id IS NULL OR mission_id = ?) RETURNING delivery_id",
      [parentMissionId, String(reason || "approval_required").slice(0, 120), now(), String(taskId), parentMissionId]
    );
    if (Array.isArray(updated) && updated.length === 1) return { ok: true, taskId, missionId: parentMissionId, state: "blocked" };
  } catch (error) {
    const failure = transitionFailure(error);
    if (failure.code === "mission_identity_mismatch") return { ok: false, code: "delivery_mission_mismatch" };
    return failure;
  }
  const rows = await query("SELECT state, mission_id FROM habitat_ax_task_deliveries WHERE delivery_id = ? LIMIT 1", [String(taskId)]);
  const row = rows?.[0];
  if (!row) return { ok: false, code: "task_not_found" };
  if (row.mission_id && String(row.mission_id) !== parentMissionId) return { ok: false, code: "delivery_mission_mismatch" };
  return { ok: true, taskId, missionId: parentMissionId, state: row.state, blocked: false };
}

/**
 * Reconciliation for an interrupted submission. A prepared row whose mission was never promoted is
 * terminal after the grace window; it stays visible with evidence instead of being stranded or
 * executed later without its approval check.
 */
export async function reconcilePreparedTasks({ query, now = null, maxAgeMs = 15 * 60_000 } = {}) {
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return { ...clockFailure(clock), promoted: [], expired: [] };
  const cutoff = new Date(clock.ms - Math.max(60_000, Number(maxAgeMs) || 900_000)).toISOString();
  const nowIso = clock.iso;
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
    let approvals = null;
    try {
      const stored = JSON.parse(record.record_json || "{}");
      if (stored && typeof stored === "object" && Array.isArray(stored.approvals)) approvals = stored.approvals;
    } catch { approvals = null; }
    // A valid mission record with an empty approvals array has no approval gate: that is the normal
    // state for a non-consequential mission, and the gateway promotes it immediately. A missing or
    // malformed approvals field is not equivalent to "no gate" and stays unclaimable.
    const ready = approvals !== null &&
      isActiveMissionStatus(record.status) &&
      approvals.every((item) => item && item.status === "approved");
    if (!ready) continue;
    const updated = await query(
      "UPDATE habitat_ax_task_deliveries SET state = 'queued', last_error = NULL, updated_at = ? " +
      "WHERE delivery_id = ? AND state IN ('prepared', 'blocked') AND mission_id = ? " +
      "AND EXISTS (SELECT 1 FROM habitat_ax_missions m WHERE m.id = ? AND m.status = ? AND m.record_json = ?) " +
      "RETURNING delivery_id",
      [nowIso, String(row.delivery_id), String(row.mission_id), String(row.mission_id), String(record.status), record.record_json]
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
  query, taskId, owner, leaseMs = 120000, now = null
} = {}) {
  if (!taskId || !owner) return { ok: false, code: "claim_arguments_required" };
  const schema = await taskBridgeSchemaState(query);
  if (!schema.ok) return { ok: false, code: "claim_outcome_uncertain", uncertain: true, retryable: true, detail: "schema_probe_unavailable" };
  if (schema.state === "incomplete") return { ok: false, code: "bridge_schema_incomplete", retryable: false };
  if (schema.state === "present") return { ok: false, code: "delivery_lifecycle_required" };
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  const mission = await missionTableState(query);
  if (!mission.ok) return { ok: false, code: "claim_outcome_uncertain", uncertain: true, retryable: true, detail: mission.code };
  const missionsAvailable = mission.available;
  const at = clock.ms;
  const iso = clock.iso;
  const lease = new Date(at + leaseMs).toISOString();
  const updated = await query(
    "UPDATE habitat_ax_task_deliveries SET state = 'running', lease_owner = ?, lease_expires_at = ?, " +
    "attempts = attempts + 1, updated_at = ? " +
    "WHERE delivery_id = ? AND (state = 'blocked' OR (state IN ('queued', 'acknowledged') " +
    "AND (lease_expires_at IS NULL OR lease_expires_at <= ?)))" +
    missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id") + " RETURNING delivery_id, attempts",
    [String(owner), lease, iso, String(taskId), iso]
  );
  if (!Array.isArray(updated) || updated.length !== 1) {
    const current = await readTask({ query, taskId });
    if (!current.ok) return current;
    const refused = await missionGateRefusal(query, current.task, ["blocked", "queued", "acknowledged"]);
    if (refused) return refused;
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
  query, taskId, owner, leaseMs = 120000, now = null
} = {}) {
  if (!taskId || !owner) return { ok: false, code: "claim_arguments_required" };
  const schema = await taskBridgeSchemaState(query);
  if (!schema.ok) return { ok: false, code: "claim_outcome_uncertain", uncertain: true, retryable: true, detail: "schema_probe_unavailable" };
  if (schema.state === "incomplete") return { ok: false, code: "bridge_schema_incomplete", retryable: false };
  if (schema.state === "present") return { ok: false, code: "delivery_lifecycle_required" };
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  const mission = await missionTableState(query);
  if (!mission.ok) return { ok: false, code: "claim_outcome_uncertain", uncertain: true, retryable: true, detail: mission.code };
  const missionsAvailable = mission.available;
  const at = clock.ms;
  const iso = clock.iso;
  const lease = new Date(at + leaseMs).toISOString();
  const updated = await query(
    "UPDATE habitat_ax_task_deliveries SET state = 'acknowledged', lease_owner = ?, lease_expires_at = ?, updated_at = ? " +
    "WHERE delivery_id = ? AND (state = 'queued' OR (state = 'acknowledged' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)))" +
    missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id") +
    " RETURNING delivery_id, state, attempts, lease_owner, lease_expires_at",
    [String(owner), lease, iso, String(taskId), iso]
  );
  if (Array.isArray(updated) && updated.length === 1) {
    return { ok: true, taskId: String(taskId), state: "acknowledged", attempts: Number(updated[0].attempts || 0), leaseExpiresAt: lease, replay: false };
  }
  const current = await readTask({ query, taskId });
  if (!current.ok) return current;
  const task = current.task;
  const refused = await missionGateRefusal(query, task, ["queued", "acknowledged"]);
  if (refused) return refused;
  if (task.state === "acknowledged" && String(task.lease_owner || "") === String(owner) &&
      task.lease_expires_at && String(task.lease_expires_at) > iso) {
    return { ok: true, taskId: String(taskId), state: "acknowledged", attempts: Number(task.attempts || 0), leaseExpiresAt: task.lease_expires_at, replay: true };
  }
  if (task.state === "acknowledged") return { ok: false, code: "task_already_claimed", state: task.state };
  return { ok: false, code: "task_not_claimable", state: task.state };
}

/**
 * Progress is a durable write while running; it can park a running task in `blocked`. A blocked task
 * never resumes through progress: only an explicit owner-authorized recovery requeues it.
 */
export async function recordProgress({
  query, taskId, owner, state = "running", note, missionId, leaseToken = null, fencingVersion = null, now = null
} = {}) {
  if (!taskId || !owner) return { ok: false, code: "progress_arguments_required" };
  if (!["running", "blocked"].includes(state)) return { ok: false, code: "progress_state_invalid" };
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  const nowIso = clock.iso;
  const mission = await missionTableState(query);
  if (!mission.ok) {
    return { ok: false, code: "progress_outcome_uncertain", uncertain: true, retryable: true, detail: mission.code };
  }
  const missionsAvailable = mission.available;
  const requestedMission = missionId === undefined || missionId === null ? null : String(missionId);
  const storedNote = note ? String(note).slice(0, 500) : null;
  const grant = await bridgeLeaseGrant(query, { leaseToken, fencingVersion, requireAttempt: true });
  if (!grant.ok) {
    const current = await readTask({ query, taskId });
    if (current.ok) {
      if (requestedMissionMismatch(requestedMission, current.task.mission_id)) {
        return { ok: false, code: "mission_identity_mismatch", state: current.task.state };
      }
      const refused = await missionGateRefusal(query, current.task);
      if (refused) return refused;
    }
    return { ...grant, ...(current.ok ? { state: current.task.state } : {}) };
  }
  let updated;
  try {
    updated = await query(
      "UPDATE habitat_ax_task_deliveries SET state = ?, last_error = ?, updated_at = ? " +
      "WHERE delivery_id = ? AND lease_owner = ? AND state = 'running' " +
      "AND lease_expires_at > ?" + missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id") +
      (requestedMission !== null ? " AND mission_id IS ?" : "") + grant.sql + " RETURNING delivery_id",
      [state, storedNote, nowIso, String(taskId), String(owner), nowIso,
        ...(requestedMission !== null ? [requestedMission] : []), ...grant.params]
    );
  } catch (error) {
    return transitionFailure(error, "progress_transition_failed");
  }
  if (!Array.isArray(updated) || updated.length !== 1) {
    const current = await readTask({ query, taskId });
    if (!current.ok) return { ok: false, code: "task_not_running", state: null };
    if (requestedMissionMismatch(requestedMission, current.task.mission_id)) {
      return { ok: false, code: "mission_identity_mismatch", state: current.task.state };
    }
    const refused = await missionGateRefusal(query, current.task);
    if (refused) return refused;
    if (current.task.state === "blocked") {
      return { ok: false, code: "blocker_requires_owner_recovery", state: "blocked" };
    }
    const leaseFailure = await classifyLeaseFailure({ query, taskId, owner, grant, nowIso, task: current.task, expectAttempt: true });
    if (leaseFailure) return leaseFailure;
    return { ok: false, code: "task_not_running", state: current.task.state };
  }
  return { ok: true, taskId: String(taskId), state };
}

async function completionMetadataFailure({ query, taskId, owner, idempotencyKey = null, receipt = null, attemptNo = null } = {}) {
  if (idempotencyKey === null || idempotencyKey === undefined) {
    if ((receipt === null || receipt === undefined) && (attemptNo === null || attemptNo === undefined)) return null;
  }
  if (idempotencyKey !== null && idempotencyKey !== undefined &&
      (typeof idempotencyKey !== "string" || !idempotencyKey.trim())) return { ok: false, code: "idempotency_key_stale" };
  if (receipt !== null && receipt !== undefined && (typeof receipt !== "string" || !receipt)) {
    return { ok: false, code: "completion_receipt_stale" };
  }
  if (attemptNo !== null && attemptNo !== undefined &&
      (!Number.isInteger(Number(attemptNo)) || Number(attemptNo) < 1)) return { ok: false, code: "attempt_generation_stale" };
  const rows = await query(
    "SELECT " +
      "(SELECT idempotency_key FROM habitat_ax_task_execution_attempts WHERE delivery_id = ? AND status = 'in_flight' AND lease_owner = ? ORDER BY attempt_no DESC LIMIT 1) AS idempotency_key, " +
      "(SELECT attempt_no FROM habitat_ax_task_execution_attempts WHERE delivery_id = ? AND status = 'in_flight' AND lease_owner = ? ORDER BY attempt_no DESC LIMIT 1) AS attempt_no, " +
      "(SELECT delivery_receipt FROM habitat_ax_task_lifecycle WHERE delivery_id = ? LIMIT 1) AS delivery_receipt",
    [String(taskId), String(owner), String(taskId), String(owner), String(taskId)]
  );
  const row = rows?.[0] || {};
  if (idempotencyKey !== null && idempotencyKey !== undefined &&
      String(row.idempotency_key ?? "") !== String(idempotencyKey)) return { ok: false, code: "idempotency_key_stale" };
  if (attemptNo !== null && attemptNo !== undefined &&
      (row.attempt_no === null || row.attempt_no === undefined || Number(row.attempt_no) !== Number(attemptNo))) {
    return { ok: false, code: "attempt_generation_stale" };
  }
  if (receipt !== null && receipt !== undefined && String(row.delivery_receipt ?? "") !== String(receipt)) {
    return { ok: false, code: "completion_receipt_stale" };
  }
  return null;
}

/**
 * Completion is terminal and one-way: the WHERE clause requires a running task held by the same
 * owner, so a late or duplicated completion after failure cannot rewrite history. The persisted
 * task mission is the only mission authority; a caller-supplied mission id is only compared.
 */
export async function completeTask({
  query, taskId, owner, state, evidence, missionId, leaseToken = null, fencingVersion = null,
  idempotencyKey = null, receipt = null, attemptNo = null, now = null
} = {}) {
  if (!taskId || !owner) return { ok: false, code: "completion_arguments_required" };
  if (!TERMINAL_STATES.includes(state)) return { ok: false, code: "completion_state_invalid" };
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  const nowIso = clock.iso;
  const bounded = boundedDeliveryEvidence(evidence);
  // A completed outcome is a proof: refuse rather than truncate, because a cut proof is not a proof.
  // A failed outcome is a diagnostic reason; the delivery path already sends a bounded, marked document
  // for it, so a generic caller keeps the previous bounded behavior instead of changing contract.
  if (!bounded.ok && state === "completed" && bounded.structured) {
    return { ok: false, code: "delivery_evidence_too_large", length: bounded.length, max: DELIVERY_EVIDENCE_MAX };
  }
  const storedEvidence = bounded.ok ? bounded.text : bounded.text.slice(0, DELIVERY_EVIDENCE_MAX);
  const mission = await missionTableState(query);
  if (!mission.ok) {
    return { ok: false, code: "completion_outcome_uncertain", uncertain: true, retryable: true, detail: mission.code };
  }
  const missionsAvailable = mission.available;
  const requestedMission = missionId === undefined || missionId === null ? null : String(missionId);
  const missionGate = missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id");
  const grant = await bridgeLeaseGrant(query, { leaseToken, fencingVersion, requireAttempt: true });
  if (!grant.ok) {
    const current = await readTask({ query, taskId });
    if (current.ok) {
      if (requestedMissionMismatch(requestedMission, current.task.mission_id)) {
        return { ok: false, code: "mission_identity_mismatch", state: current.task.state };
      }
      const refused = await missionGateRefusal(query, current.task);
      if (refused) return refused;
    }
    return { ...grant, ...(current.ok ? { state: current.task.state } : {}) };
  }
  if (grant.bridge) {
    const metadataFailure = await completionMetadataFailure({ query, taskId, owner, idempotencyKey, receipt, attemptNo });
    if (metadataFailure) return { ...metadataFailure, state: "running" };
  }
  let metadataSql = "";
  const metadataParams = [];
  if (grant.bridge && idempotencyKey !== null && idempotencyKey !== undefined) {
    metadataSql += " AND EXISTS (SELECT 1 FROM habitat_ax_task_execution_attempts km WHERE km.delivery_id = habitat_ax_task_deliveries.delivery_id " +
      "AND km.status = 'in_flight' AND km.lease_owner = habitat_ax_task_deliveries.lease_owner AND km.idempotency_key = ? " +
      "AND km.attempt_no = (SELECT MAX(km2.attempt_no) FROM habitat_ax_task_execution_attempts km2 WHERE km2.delivery_id = habitat_ax_task_deliveries.delivery_id))";
    metadataParams.push(idempotencyKey);
  }
  if (grant.bridge && attemptNo !== null && attemptNo !== undefined) {
    metadataSql += " AND EXISTS (SELECT 1 FROM habitat_ax_task_execution_attempts kn WHERE kn.delivery_id = habitat_ax_task_deliveries.delivery_id " +
      "AND kn.status = 'in_flight' AND kn.lease_owner = habitat_ax_task_deliveries.lease_owner AND kn.attempt_no = ? " +
      "AND kn.attempt_no = (SELECT MAX(kn2.attempt_no) FROM habitat_ax_task_execution_attempts kn2 WHERE kn2.delivery_id = habitat_ax_task_deliveries.delivery_id))";
    metadataParams.push(Number(attemptNo));
  }
  if (grant.bridge && receipt !== null && receipt !== undefined) {
    metadataSql += " AND EXISTS (SELECT 1 FROM habitat_ax_task_lifecycle kl WHERE kl.delivery_id = habitat_ax_task_deliveries.delivery_id AND kl.delivery_receipt = ?)";
    metadataParams.push(receipt);
  }
  let updated;
  try {
    updated = await query(
      "UPDATE habitat_ax_task_deliveries SET state = ?, last_error = ?, lease_expires_at = NULL, updated_at = ? " +
      "WHERE delivery_id = ? AND lease_owner = ? AND state = 'running' AND lease_expires_at > ?" +
      missionGate + (requestedMission !== null ? " AND mission_id IS ?" : "") + grant.sql + metadataSql +
      " RETURNING delivery_id",
      [state, storedEvidence, nowIso, String(taskId), String(owner), nowIso,
        ...(requestedMission !== null ? [requestedMission] : []), ...grant.params, ...metadataParams]
    );
  } catch (error) {
    return transitionFailure(error, "completion_transition_failed");
  }
  if (!Array.isArray(updated) || updated.length !== 1) {
    const current = await readTask({ query, taskId });
    if (!current.ok) return current;
    if (requestedMissionMismatch(requestedMission, current.task.mission_id)) {
      return { ok: false, code: "mission_identity_mismatch", state: current.task.state };
    }
    if (current.task.state === "blocked") {
      return { ok: false, code: "blocker_requires_owner_recovery", state: "blocked" };
    }
    if (current.task.mission_id !== null && current.task.mission_id !== undefined) {
      const active = await taskMissionActive({ query, missionId: current.task.mission_id });
      if (!active.ok) return { ok: false, code: active.code || "mission_not_active", state: current.task.state };
    }
    if (grant.bridge) {
      const metadataFailure = await completionMetadataFailure({ query, taskId, owner, idempotencyKey, receipt, attemptNo });
      if (metadataFailure) return { ...metadataFailure, state: current.task.state };
    }
    const leaseFailure = await classifyLeaseFailure({ query, taskId, owner, grant, nowIso, task: current.task, expectAttempt: true });
    if (leaseFailure) return leaseFailure;
    return { ok: false, code: "task_not_completable", state: current.task.state };
  }
  return { ok: true, taskId: String(taskId), state };
}

/**
 * Expired leases are recovered, not duplicated: a task under the retry limit returns to `queued`
 * and keeps its delivery id, and one at the limit becomes `timed_out` instead of retrying forever.
 */
export async function sweepExpiredLeases({ query, now = null, maxAttempts = 3, limit = 50, backoffMs = 30000 } = {}) {
  const emptySweep = { requeued: [], timedOut: [], timedOutInactive: [], uncertain: [], reconciledAcks: [], timedOutAcks: [], deliveryRequeued: [], deliveryTimedOut: [], escalated: [] };
  const schema = await taskBridgeSchemaState(query);
  if (!schema.ok) {
    return { ...emptySweep, ok: false, code: "sweep_outcome_uncertain", retryable: true, detail: "schema_probe_unavailable" };
  }
  if (schema.state === "incomplete") {
    return { ...emptySweep, ok: false, code: "bridge_schema_incomplete", retryable: false };
  }
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) {
    return { ...clockFailure(clock), ...emptySweep };
  }
  const mission = await missionTableState(query);
  if (!mission.ok) {
    return { ...emptySweep, ok: false, code: "sweep_outcome_uncertain", retryable: true, detail: mission.code };
  }
  const at = clock.iso;
  const maxTries = Math.max(1, Number(maxAttempts) || 3);
  const batchLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const missionsAvailable = mission.available;
  const bridge = schema.bridge;
  const runningMissionGate = missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id");
  const deliveryRequeued = [];
  const deliveryTimedOut = [];
  const escalated = [];
  const escalationLookup = async (taskId, reason) => {
    if (!bridge) return null;
    try {
      const rows = await query(
        "SELECT escalation_id FROM habitat_ax_task_escalations WHERE delivery_id = ? AND reason = ? AND status = 'open' " +
          "ORDER BY created_at DESC, escalation_id DESC LIMIT 1",
        [String(taskId), String(reason)]
      );
      return rows?.[0]?.escalation_id || null;
    } catch {
      return null;
    }
  };

  // Legacy pre-0038 behavior stays intact for old schemas. With 0038+0039 present, expired running
  // work is never auto-requeued: execution may already have produced a side effect.
  let requeued = [];
  let timedOut = [];
  let timedOutInactive = [];
  let uncertain = [];
  if (!bridge) {
    requeued = await query(
      "UPDATE habitat_ax_task_deliveries SET state = 'queued', lease_owner = NULL, lease_expires_at = NULL, " +
      "last_error = 'lease_expired', updated_at = ? WHERE state = 'running' AND lease_expires_at IS NOT NULL " +
      "AND lease_expires_at <= ? AND attempts < ?" + runningMissionGate + " RETURNING delivery_id, mission_id, attempts",
      [at, at, maxTries]
    );
    timedOut = await query(
      "UPDATE habitat_ax_task_deliveries SET state = 'timed_out', lease_owner = NULL, lease_expires_at = NULL, " +
      "last_error = 'retry_limit_reached', updated_at = ? WHERE state = 'running' AND lease_expires_at IS NOT NULL " +
      "AND lease_expires_at <= ? AND attempts >= ?" + runningMissionGate + " RETURNING delivery_id, mission_id, attempts",
      [at, at, maxTries]
    );
    timedOutInactive = missionsAvailable
      ? await query(
        "UPDATE habitat_ax_task_deliveries SET state = 'timed_out', lease_owner = NULL, lease_expires_at = NULL, " +
          "last_error = 'mission_not_active', updated_at = ? " +
          "WHERE state = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? " +
          "AND mission_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM habitat_ax_missions m WHERE m.id = habitat_ax_task_deliveries.mission_id " +
          "AND m.status IN (" + ACTIVE_MISSION_SQL + ")) RETURNING delivery_id, mission_id, attempts",
        [at, at]
      )
      : await query(
        "UPDATE habitat_ax_task_deliveries SET state = 'timed_out', lease_owner = NULL, lease_expires_at = NULL, " +
          "last_error = 'mission_not_active', updated_at = ? " +
          "WHERE state = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? AND mission_id IS NOT NULL " +
          "RETURNING delivery_id, mission_id, attempts",
        [at, at]
      );
  } else {
    timedOutInactive = missionsAvailable
      ? await query(
        "UPDATE habitat_ax_task_deliveries SET state = 'timed_out', lease_owner = NULL, lease_expires_at = NULL, " +
          "last_error = 'mission_not_active', updated_at = ? " +
          "WHERE state = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? " +
          "AND mission_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM habitat_ax_missions m WHERE m.id = habitat_ax_task_deliveries.mission_id " +
          "AND m.status IN (" + ACTIVE_MISSION_SQL + ")) RETURNING delivery_id, mission_id, attempts",
        [at, at]
      )
      : await query(
        "UPDATE habitat_ax_task_deliveries SET state = 'timed_out', lease_owner = NULL, lease_expires_at = NULL, " +
          "last_error = 'mission_not_active', updated_at = ? " +
          "WHERE state = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? AND mission_id IS NOT NULL " +
          "RETURNING delivery_id, mission_id, attempts",
        [at, at]
      );
    // A started execution has an uncertain outcome. Park it for owner recovery instead of retrying.
    try {
      uncertain = await query(
        "UPDATE habitat_ax_task_deliveries SET state = 'blocked', lease_owner = NULL, lease_expires_at = NULL, " +
          "last_error = 'execution_outcome_uncertain', updated_at = ? " +
          "WHERE state = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?" +
          runningMissionGate + " RETURNING delivery_id, mission_id, attempts",
        [at, at]
      );
    } catch {
      uncertain = [];
    }
    for (const row of timedOutInactive || []) {
      const id = await escalationLookup(row.delivery_id, "mission_not_active");
      if (id) escalated.push(id);
    }
    for (const row of uncertain || []) {
      const id = await escalationLookup(row.delivery_id, "execution_outcome_uncertain");
      if (id) escalated.push(id);
    }
  }

  // Bridge delivery timeout: a worker received a delivery and its verifiable receipt, but never
  // acknowledged it. Requeue with bounded backoff while attempts remain, then time out and persist
  // an owner-visible escalation. No lease is ever renewed and no duplicate delivery is created.
  if (bridge) {
    const deliveredCandidates = missionsAvailable
      ? await query(
        "SELECT d.delivery_id, d.lease_owner, d.lease_expires_at, d.mission_id, COALESCE(l.delivery_attempts, 0) AS delivery_attempts, m.status AS mission_status " +
          "FROM habitat_ax_task_deliveries d LEFT JOIN habitat_ax_task_lifecycle l ON l.delivery_id = d.delivery_id " +
          "LEFT JOIN habitat_ax_missions m ON m.id = d.mission_id " +
          "WHERE d.state = 'delivered' AND d.lease_expires_at IS NOT NULL AND d.lease_expires_at <= ? " +
          "ORDER BY d.lease_expires_at, d.delivery_id LIMIT ?",
        [at, batchLimit]
      )
      : await query(
        "SELECT d.delivery_id, d.lease_owner, d.lease_expires_at, d.mission_id, COALESCE(l.delivery_attempts, 0) AS delivery_attempts, NULL AS mission_status " +
          "FROM habitat_ax_task_deliveries d LEFT JOIN habitat_ax_task_lifecycle l ON l.delivery_id = d.delivery_id " +
          "WHERE d.state = 'delivered' AND d.lease_expires_at IS NOT NULL AND d.lease_expires_at <= ? " +
          "ORDER BY d.lease_expires_at, d.delivery_id LIMIT ?",
        [at, batchLimit]
      );
    for (const candidate of deliveredCandidates || []) {
      const active = candidate.mission_id === null || candidate.mission_id === undefined
        ? true
        : (missionsAvailable && isActiveMissionStatus(candidate.mission_status));
      const attempts = Math.max(1, Number(candidate.delivery_attempts || 0));
      if (active && attempts < maxTries) {
        const updated = await query(
          "UPDATE habitat_ax_task_deliveries SET state = 'queued', lease_owner = NULL, lease_expires_at = NULL, " +
            "last_error = 'delivery_ack_timeout', updated_at = ? " +
            "WHERE delivery_id = ? AND state = 'delivered' AND lease_owner IS ? AND lease_expires_at = ? " +
            "AND lease_expires_at <= ? AND mission_id IS ?" +
            missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id") + " RETURNING delivery_id",
          [at, candidate.delivery_id, candidate.lease_owner, candidate.lease_expires_at, at, candidate.mission_id]
        );
        if (Array.isArray(updated) && updated.length === 1) deliveryRequeued.push(updated[0].delivery_id);
      } else {
        const reason = active ? "delivery_ack_timeout" : "mission_not_active";
        const updated = await query(
          "UPDATE habitat_ax_task_deliveries SET state = 'timed_out', lease_owner = NULL, lease_expires_at = NULL, " +
            "last_error = ?, updated_at = ? " +
            "WHERE delivery_id = ? AND state = 'delivered' AND lease_owner IS ? AND lease_expires_at = ? " +
            "AND lease_expires_at <= ? AND mission_id IS ?" +
            (active ? missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id") :
              (missionsAvailable ?
                " AND NOT EXISTS (SELECT 1 FROM habitat_ax_missions m WHERE m.id = habitat_ax_task_deliveries.mission_id AND m.status IN (" + ACTIVE_MISSION_SQL + "))" :
                " AND 0")) +
            " RETURNING delivery_id",
          [active ? "delivery_ack_timeout_exhausted" : "mission_not_active", at, candidate.delivery_id, candidate.lease_owner, candidate.lease_expires_at, at, candidate.mission_id]
        );
        if (Array.isArray(updated) && updated.length === 1) {
          deliveryTimedOut.push(updated[0].delivery_id);
          const id = await escalationLookup(updated[0].delivery_id, reason);
          if (id) escalated.push(id);
        }
      }
    }
  }
  // Expired acknowledgements are reconciled, never executed. A bounded candidate read is
  // followed by one compare-and-set UPDATE per row that binds delivery, prior owner, prior expiry,
  // mission identity and the still-expired condition. A newer owner, renewal or re-acknowledgement
  // changes the predicate and wins; a repeated or concurrent sweep is idempotent. The migration 0037
  // trigger writes the audit row in the same statement.
  const reconciledAcks = [];
  const timedOutAcks = [];
  let acknowledgementCandidates;
  if (bridge && missionsAvailable) {
    acknowledgementCandidates = await query(
      "SELECT d.delivery_id, d.lease_owner, d.lease_expires_at, d.mission_id, COALESCE(l.delivery_attempts, 0) AS delivery_attempts, m.status AS mission_status " +
        "FROM habitat_ax_task_deliveries d LEFT JOIN habitat_ax_task_lifecycle l ON l.delivery_id = d.delivery_id " +
        "LEFT JOIN habitat_ax_missions m ON m.id = d.mission_id " +
        "WHERE d.state = 'acknowledged' AND d.lease_expires_at IS NOT NULL AND d.lease_expires_at <= ? " +
        "ORDER BY d.lease_expires_at, d.delivery_id LIMIT ?",
      [at, batchLimit]
    );
  } else if (bridge) {
    acknowledgementCandidates = await query(
      "SELECT d.delivery_id, d.lease_owner, d.lease_expires_at, d.mission_id, COALESCE(l.delivery_attempts, 0) AS delivery_attempts, NULL AS mission_status " +
        "FROM habitat_ax_task_deliveries d LEFT JOIN habitat_ax_task_lifecycle l ON l.delivery_id = d.delivery_id " +
        "WHERE d.state = 'acknowledged' AND d.lease_expires_at IS NOT NULL AND d.lease_expires_at <= ? " +
        "ORDER BY d.lease_expires_at, d.delivery_id LIMIT ?",
      [at, batchLimit]
    );
  } else if (missionsAvailable) {
    acknowledgementCandidates = await query(
      "SELECT d.delivery_id, d.lease_owner, d.lease_expires_at, d.mission_id, m.status AS mission_status " +
        "FROM habitat_ax_task_deliveries d LEFT JOIN habitat_ax_missions m ON m.id = d.mission_id " +
        "WHERE d.state = 'acknowledged' AND d.lease_expires_at IS NOT NULL AND d.lease_expires_at <= ? " +
        "ORDER BY d.lease_expires_at, d.delivery_id LIMIT ?",
      [at, batchLimit]
    );
  } else {
    acknowledgementCandidates = await query(
      "SELECT delivery_id, lease_owner, lease_expires_at, mission_id, NULL AS mission_status " +
        "FROM habitat_ax_task_deliveries WHERE state = 'acknowledged' AND lease_expires_at IS NOT NULL " +
        "AND lease_expires_at <= ? AND mission_id IS NULL ORDER BY lease_expires_at, delivery_id LIMIT ?",
      [at, batchLimit]
    );
  }
  // The audit row is written by the 0037 trigger in the same statement as the transition. If the
  // partial migration state lacks the audit table or trigger, refuse to reconcile instead of
  // changing a delivery with no durable evidence.
  if ((acknowledgementCandidates || []).length) {
    let auditReady = false;
    try {
      const objects = await query(
        "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'trigger') " +
          "AND name IN ('habitat_ax_ack_reconciliations', 'habitat_ax_task_deliveries_ack_reconciled')"
      );
      const found = new Set((objects || []).map((row) => String(row.type) + ":" + String(row.name)));
      auditReady = found.has("table:habitat_ax_ack_reconciliations") && found.has("trigger:habitat_ax_task_deliveries_ack_reconciled");
    } catch {
      auditReady = false;
    }
    if (!auditReady) {
      return {
        ok: false, code: "reconciliation_audit_unavailable",
        requeued: (requeued || []).map((row) => row.delivery_id),
        timedOut: (timedOut || []).map((row) => row.delivery_id),
        timedOutInactive: (timedOutInactive || []).map((row) => row.delivery_id),
        uncertain: (uncertain || []).map((row) => row.delivery_id),
        reconciledAcks: [], timedOutAcks: [], deliveryRequeued, deliveryTimedOut, escalated
      };
    }
  }
  for (const candidate of acknowledgementCandidates || []) {
    const active = candidate.mission_id === null || candidate.mission_id === undefined
      ? true
      : (missionsAvailable && isActiveMissionStatus(candidate.mission_status));
    const attempts = Number(candidate.delivery_attempts || 0);
    if (active) {
      const missionGate = missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id");
      if (bridge && attempts > 0 && attempts >= maxTries) {
        const updated = await query(
          "UPDATE habitat_ax_task_deliveries SET state = 'timed_out', lease_owner = NULL, lease_expires_at = NULL, " +
            "last_error = 'acknowledgement_retry_exhausted', updated_at = ? " +
            "WHERE delivery_id = ? AND state = 'acknowledged' AND lease_owner IS ? AND lease_expires_at = ? " +
            "AND lease_expires_at <= ? AND mission_id IS ?" + missionGate + " RETURNING delivery_id",
          [at, candidate.delivery_id, candidate.lease_owner, candidate.lease_expires_at, at, candidate.mission_id]
        );
        if (Array.isArray(updated) && updated.length === 1) {
          timedOutAcks.push(updated[0].delivery_id);
          const id = await escalationLookup(updated[0].delivery_id, "acknowledgement_retry_exhausted");
          if (id) escalated.push(id);
        }
      } else {
        const updated = await query(
          "UPDATE habitat_ax_task_deliveries SET state = 'queued', lease_owner = NULL, lease_expires_at = NULL, " +
            "last_error = 'acknowledgement_expired', updated_at = ? " +
            "WHERE delivery_id = ? AND state = 'acknowledged' AND lease_owner IS ? AND lease_expires_at = ? " +
            "AND lease_expires_at <= ? AND mission_id IS ?" + missionGate + " RETURNING delivery_id",
          [at, candidate.delivery_id, candidate.lease_owner, candidate.lease_expires_at, at, candidate.mission_id]
        );
        if (Array.isArray(updated) && updated.length === 1) {
          reconciledAcks.push(updated[0].delivery_id);
        }
      }
    } else {
      const updated = await query(
        "UPDATE habitat_ax_task_deliveries SET state = 'timed_out', lease_owner = NULL, lease_expires_at = NULL, " +
          "last_error = 'mission_not_active', updated_at = ? " +
          "WHERE delivery_id = ? AND state = 'acknowledged' AND lease_owner IS ? AND lease_expires_at = ? " +
          "AND lease_expires_at <= ? AND mission_id IS ? " +
          "AND NOT EXISTS (SELECT 1 FROM habitat_ax_missions m WHERE m.id = habitat_ax_task_deliveries.mission_id AND m.status IN (" + ACTIVE_MISSION_SQL + ")) " +
          "RETURNING delivery_id",
        [at, candidate.delivery_id, candidate.lease_owner, candidate.lease_expires_at, at, candidate.mission_id]
      );
      if (Array.isArray(updated) && updated.length === 1) {
        timedOutAcks.push(updated[0].delivery_id);
        const id = await escalationLookup(updated[0].delivery_id, "mission_not_active");
        if (id) escalated.push(id);
      }
    }
  }
  return {
    ok: true,
    requeued: (requeued || []).map((row) => row.delivery_id),
    timedOut: (timedOut || []).map((row) => row.delivery_id),
    timedOutInactive: (timedOutInactive || []).map((row) => row.delivery_id),
    uncertain: (uncertain || []).map((row) => row.delivery_id),
    reconciledAcks,
    timedOutAcks,
    deliveryRequeued,
    deliveryTimedOut,
    escalated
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
export const INTAKE_ENV = Object.freeze({
  secret: "HABITAT_GITHUB_WEBHOOK_SECRET",
  actorIds: "HABITAT_GITHUB_ACTOR_IDS",
  repo: "HABITAT_GITHUB_REPO",
  issues: "HABITAT_GITHUB_ISSUES"
});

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
export async function renewLease({
  query, taskId, owner, leaseToken = null, fencingVersion = null, leaseMs = 120000, now = null
} = {}) {
  if (!taskId || !owner) return { ok: false, code: "renew_arguments_required" };
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  const at = clock.ms;
  const iso = clock.iso;
  const lease = new Date(at + leaseMs).toISOString();
  const mission = await missionTableState(query);
  if (!mission.ok) {
    return { ok: false, code: "lease_renewal_outcome_uncertain", uncertain: true, retryable: true, detail: mission.code };
  }
  const missionsAvailable = mission.available;
  const grant = await bridgeLeaseGrant(query, { leaseToken, fencingVersion, requireAttempt: true });
  if (!grant.ok) return { ...grant };
  const missionGate = missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id");
  let updated;
  try {
    updated = await query(
      "UPDATE habitat_ax_task_deliveries SET lease_expires_at = ?, updated_at = ? " +
      "WHERE delivery_id = ? AND lease_owner = ? AND state = 'running' " +
      "AND lease_expires_at > ?" + missionGate + grant.sql + " RETURNING delivery_id",
      [lease, iso, String(taskId), String(owner), iso, ...grant.params]
    );
  } catch (error) {
    return transitionFailure(error, "lease_renewal_failed");
  }
  if (!Array.isArray(updated) || updated.length !== 1) {
    const current = await readTask({ query, taskId });
    if (!current.ok) return current;
    const refused = await missionGateRefusal(query, current.task);
    if (refused) return refused;
    if (current.task.state !== "running") return { ok: false, code: "lease_not_held", state: current.task.state };
    if (String(current.task.lease_owner || "") !== String(owner)) return { ok: false, code: "lease_not_held", state: current.task.state };
    const leaseFailure = await classifyLeaseFailure({ query, taskId, owner, grant, nowIso: iso, task: current.task, expectAttempt: true });
    if (leaseFailure) return leaseFailure;
    return { ok: false, code: "lease_not_held", state: current.task.state };
  }
  const nextGrant = await readLeaseGrant({ query, taskId });
  return {
    ok: true, taskId: String(taskId), leaseExpiresAt: lease,
    leaseToken: nextGrant.ok ? nextGrant.leaseToken : (leaseToken ? String(leaseToken) : null),
    fencingVersion: nextGrant.ok ? nextGrant.fencingVersion : null,
    serverTime: iso
  };
}

/**
 * Acknowledge the oldest queued task, or reclaim an expired acknowledgment, for this worker.
 * Selection and lease assignment happen in one statement, so competing workers cannot both receive
 * the same task. A separate startTask transition is required before execution. Blocked tasks are not
 * eligible: an owner-blocked task resumes only through an explicit claim by its id.
 */
export async function claimNextTask({ query, owner, leaseMs = 120000, now = null } = {}) {
  if (!owner) return { ok: false, code: "claim_arguments_required" };
  const schema = await taskBridgeSchemaState(query);
  if (!schema.ok) return { ok: false, code: "claim_outcome_uncertain", uncertain: true, retryable: true, detail: "schema_probe_unavailable" };
  if (schema.state === "incomplete") return { ok: false, code: "bridge_schema_incomplete", retryable: false };
  if (schema.state === "present") return { ok: false, code: "delivery_lifecycle_required" };
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  const mission = await missionTableState(query);
  if (!mission.ok) return { ok: false, code: "claim_outcome_uncertain", uncertain: true, retryable: true, detail: mission.code };
  const missionsAvailable = mission.available;
  const missionGate = missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id");
  const at = clock.ms;
  const iso = clock.iso;
  const lease = new Date(at + leaseMs).toISOString();
  const updated = await query(
    "UPDATE habitat_ax_task_deliveries SET state = 'acknowledged', lease_owner = ?, lease_expires_at = ?, " +
    "updated_at = ? WHERE delivery_id = (" +
    "SELECT delivery_id FROM habitat_ax_task_deliveries WHERE (state = 'queued' OR " +
    "(state = 'acknowledged' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)))" + missionGate +
    " ORDER BY rowid LIMIT 1) AND (state = 'queued' OR " +
    "(state = 'acknowledged' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)))" + missionGate + " RETURNING delivery_id",
    [String(owner), lease, iso, iso, iso]
  );
  if (!Array.isArray(updated) || updated.length !== 1) return { ok: false, code: "no_claimable_task" };
  return { ok: true, taskId: updated[0].delivery_id, state: "acknowledged", leaseExpiresAt: lease };
}

async function startRunningReplay({ query, taskId, owner, iso, currentTask, grant, recovered = false } = {}) {
  if (!currentTask || currentTask.state !== "running" || String(currentTask.lease_owner || "") !== String(owner)) return null;
  if (!currentTask.lease_expires_at || String(currentTask.lease_expires_at) <= iso) return null;
  const currentGrant = await readLeaseGrant({ query, taskId });
  if (!currentGrant.ok) {
    return {
      ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, committed: true,
      detail: currentGrant.code || "lease_grant_unavailable"
    };
  }
  if (grant?.leaseToken && currentGrant.leaseToken !== grant.leaseToken) return null;
  let attempts;
  try {
    attempts = await query(
      "SELECT id, attempt_no, lease_owner, idempotency_key, status FROM habitat_ax_task_execution_attempts " +
        "WHERE delivery_id = ? ORDER BY attempt_no DESC, id DESC LIMIT 1",
      [String(taskId)]
    );
  } catch {
    return {
      ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, committed: true,
      detail: "attempt_readback_unavailable"
    };
  }
  const row = attempts?.[0];
  if (!row || String(row.lease_owner || "") !== String(owner) || String(row.status || "") !== "in_flight") return null;
  const attempt = {
    id: Number(row.id), attemptNo: Number(row.attempt_no), leaseOwner: row.lease_owner,
    idempotencyKey: String(row.idempotency_key), status: String(row.status)
  };
  return {
    ok: true, taskId: String(taskId), state: "running", attempts: Number(currentTask.attempts || 1),
    replay: true, ...(recovered ? { recovered: true, reconciled: true } : {}),
    leaseToken: currentGrant.leaseToken, fencingVersion: currentGrant.fencingVersion,
    executionAttempt: attempt, idempotencyKey: attempt.idempotencyKey, serverTime: iso
  };
}

/**
 * Start is a separate, idempotency-safe transition after the worker has read back its acknowledgment.
 * Only the authenticated lease owner may start, and the lease must still be live.
 */
export async function startTask({ query, taskId, owner, leaseToken = null, now = null } = {}) {
  if (!taskId || !owner) return { ok: false, code: "start_arguments_required" };
  const schema = await taskBridgeSchemaState(query);
  if (!schema.ok) {
    return { ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, committed: null, detail: "schema_probe_unavailable" };
  }
  if (schema.state === "incomplete") {
    return { ok: false, code: "bridge_schema_incomplete", retryable: false, committed: null };
  }
  const bridge = schema.state === "present";
  const clock = await taskLeaseClock(query, now);
  if (!clock.ok) return clockFailure(clock);
  const mission = await missionTableState(query);
  if (!mission.ok) {
    return { ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, committed: null, detail: mission.code };
  }
  const missionsAvailable = mission.available;
  const iso = clock.iso;
  const grant = await bridgeLeaseGrant(query, { leaseToken, requireAttempt: false });
  if (!grant.ok) {
    if (grant.code === "bridge_schema_unavailable") {
      return { ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, committed: null, detail: "schema_probe_unavailable" };
    }
    if (grant.code === "bridge_schema_incomplete") {
      return { ok: false, code: "bridge_schema_incomplete", retryable: false, committed: null };
    }
    let current;
    try { current = await readTask({ query, taskId }); } catch {
      return { ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, detail: "task_read_unavailable" };
    }
    if (current.ok) {
      let refused = null;
      try { refused = await missionGateRefusal(query, current.task); } catch {
        return { ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, state: current.task.state, detail: "mission_read_unavailable" };
      }
      if (refused) return refused;
    }
    return { ...grant, ...(current.ok ? { state: current.task.state } : {}) };
  }
  const receiptGuard = bridge
    ? " AND NOT EXISTS (SELECT 1 FROM habitat_ax_task_execution_attempts a WHERE a.delivery_id = habitat_ax_task_deliveries.delivery_id AND a.status = 'succeeded')"
    : "";
  let updated;
  try {
    updated = await query(
      "UPDATE habitat_ax_task_deliveries SET state = 'running', attempts = attempts + 1, updated_at = ? " +
      "WHERE delivery_id = ? AND lease_owner = ? AND state = 'acknowledged' AND lease_expires_at > ?" +
      missionGateSql(missionsAvailable, "habitat_ax_task_deliveries.mission_id") + grant.sql + receiptGuard +
      " RETURNING delivery_id, attempts",
      [iso, String(taskId), String(owner), iso, ...grant.params]
    );
  } catch (error) {
    let current;
    try { current = await readTask({ query, taskId }); } catch {
      return { ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true };
    }
    if (current.ok) {
      let refused = null;
      try { refused = await missionGateRefusal(query, current.task); } catch {
        return { ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, state: current.task.state };
      }
      if (refused) return refused;
      if (bridge) {
        let replay = null;
        try {
          replay = await startRunningReplay({ query, taskId, owner, iso, currentTask: current.task, grant, recovered: true });
        } catch {
          return { ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, state: current.task.state };
        }
        if (replay) return replay;
      }
    }
    return transitionFailure(error, "start_transition_failed");
  }
  if (!Array.isArray(updated) || updated.length !== 1) {
    let current;
    try { current = await readTask({ query, taskId }); } catch {
      return { ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, detail: "task_read_unavailable" };
    }
    if (!current.ok) return current;
    let refused = null;
    try { refused = await missionGateRefusal(query, current.task); } catch {
      return { ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, state: current.task.state, detail: "mission_read_unavailable" };
    }
    if (refused) return refused;
    if (current.task.state === "blocked") return { ok: false, code: "blocker_requires_owner_recovery", state: "blocked" };
    if (bridge) {
      let prior;
      try {
        prior = await query(
          "SELECT 1 FROM habitat_ax_task_execution_attempts WHERE delivery_id = ? AND status = 'succeeded' LIMIT 1",
          [String(taskId)]
        );
      } catch {
        return { ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, state: current.task.state, detail: "execution_receipt_unavailable" };
      }
      if ((prior || []).length) return { ok: false, code: "execution_receipt_exists", state: current.task.state };
      if (current.task.state === "acknowledged") {
        if (String(current.task.lease_owner || "") !== String(owner)) return { ok: false, code: "lease_not_held", state: current.task.state };
        const currentGrant = await readLeaseGrant({ query, taskId });
        if (!currentGrant.ok || currentGrant.leaseToken !== grant.leaseToken) return { ok: false, code: "lease_token_invalid", state: current.task.state };
        if (!current.task.lease_expires_at || String(current.task.lease_expires_at) <= iso) return { ok: false, code: "lease_expired", state: current.task.state };
      }
      if (current.task.state === "running") {
        let replay = null;
        try {
          replay = await startRunningReplay({ query, taskId, owner, iso, currentTask: current.task, grant, recovered: true });
        } catch {
          return { ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, state: current.task.state, detail: "attempt_readback_unavailable" };
        }
        if (replay) return replay;
      }
    }
    return { ok: false, code: "task_not_startable", state: current.task.state };
  }
  let attempt = null;
  let leaseTokenOut = leaseToken ? String(leaseToken) : null;
  let fencingVersion = null;
  if (bridge) {
    let attempts;
    try {
      attempts = await query(
        "SELECT id, attempt_no, lease_owner, idempotency_key, status FROM habitat_ax_task_execution_attempts " +
          "WHERE delivery_id = ? ORDER BY attempt_no DESC, id DESC LIMIT 1",
        [String(taskId)]
      );
    } catch {
      return {
        ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, committed: true,
        detail: "attempt_readback_unavailable"
      };
    }
    const row = attempts?.[0];
    if (!row) {
      return {
        ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, committed: true,
        detail: "execution_attempt_missing"
      };
    }
    attempt = {
      id: Number(row.id), attemptNo: Number(row.attempt_no), leaseOwner: row.lease_owner,
      idempotencyKey: String(row.idempotency_key), status: String(row.status)
    };
    const nextGrant = await readLeaseGrant({ query, taskId });
    if (!nextGrant.ok) {
      return {
        ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, committed: true,
        detail: nextGrant.code || "lease_grant_unavailable"
      };
    }
    leaseTokenOut = nextGrant.leaseToken;
    fencingVersion = nextGrant.fencingVersion;
  }
  return {
    ok: true, taskId: String(taskId), state: "running", attempts: Number(updated[0].attempts || 1),
    leaseToken: leaseTokenOut, fencingVersion, executionAttempt: attempt,
    idempotencyKey: attempt?.idempotencyKey || null, serverTime: iso
  };
}

/**
 * Bounded, filtered listing for worker and cockpit discovery.
 *
 * Without `authorizedClientId` the historical all-task view is returned (used by internal
 * callers and by the documented legacy tasks:write readback compatibility). A read-only
 * client supplies `authorizedClientId`; its ownership predicate is part of the SQL WHERE clause
 * before LIMIT/OFFSET, so pagination can never include a foreign task or shift a page based on
 * rows the caller is not allowed to see.
 */
export async function listTasks({ query, state = null, limit = 20, offset = 0, authorizedClientId = null } = {}) {
  const size = Math.min(100, Math.max(1, Number(limit) || 20));
  const skip = Math.max(0, Number(offset) || 0);
  if (state !== null && state !== undefined && !TASK_STATES.includes(String(state))) {
    return { ok: false, code: "task_state_invalid" };
  }
  const where = [];
  const params = [];
  if (state) {
    where.push("state = ?");
    params.push(String(state));
  }
  const clientId = String(authorizedClientId || "").trim();
  if (clientId) {
    const missionsAvailable = await missionTableAvailable(query);
    const own = [
      "lease_owner = ?",
      "(mission_id IS NULL AND actor_id = ?)"
    ];
    params.push(clientId, clientId);
    if (missionsAvailable) {
      // A mission task is readable only by the gateway client that submitted its mission. A
      // forged actor_id cannot bypass this: mission_id is immutable and the mission record is the
      // authority for submittedBy. Malformed mission JSON never matches.
      own.push("(mission_id IS NOT NULL AND EXISTS (SELECT 1 FROM habitat_ax_missions m WHERE m.id = habitat_ax_task_deliveries.mission_id AND json_valid(m.record_json) = 1 AND json_extract(m.record_json, '$.submittedBy') = ?))");
      params.push("gateway:" + clientId);
    }
    where.push("(" + own.join(" OR ") + ")");
  }
  const sql = "SELECT delivery_id, state, attempts, lease_owner, lease_expires_at, issue_number, kind, mission_id, created_at, updated_at " +
    "FROM habitat_ax_task_deliveries" +
    (where.length ? " WHERE " + where.join(" AND ") : "") +
    " ORDER BY created_at DESC, delivery_id DESC LIMIT ? OFFSET ?";
  const rows = await query(sql, [...params, size, skip]);
  return { ok: true, tasks: rows || [], limit: size, offset: skip };
}
