import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { AUTH_LEVELS, markAuth } from "./ax-route-policy.mjs";
import { capabilitiesFingerprint, workforceOwnerStatement } from "./ax-worker-auth.mjs";
import {
  validateSubmission, reserveSubmission, attachMission, chatgptOpenApi, CHATGPT_SUBMIT_PATH, CHATGPT_SPEC_PATH,
  acceptanceClaimKey, claimAcceptance, takeoverAcceptanceClaim, ACCEPTANCE_CLAIM_TTL_MS
} from "./ax-chatgpt-contract.mjs";
import { admitOnce, admissionKeyFor } from "./ax-admission.mjs";
import { DELIVERY_EVIDENCE_MAX, TASK_STATES, blockMissionTask, boundedDeliveryEvidence, claimExpectedTask, claimNextTask, claimTask, completeTask, deliveryFailure, githubIntakeConfig, intakeGithubEvent, listTasks, prepareMissionTask, promoteMissionTask, readTask, recordProgress, renewLease, startTask, taskBridgeSchemaState, validateLeaseToken, verifyCompletionReplay, taskMissionActive, verifyGithubSignature, isActiveMissionStatus } from "./ax-task-deliveries.mjs";
import { acknowledgeExecutionStart, acknowledgeTask, deliverExpectedTask, deliverNextTask, listEscalations, manualRecoverTask, parkUndeliverableTask, readTaskHistory, reportExecutionUncertain } from "./ax-execution-bridge.mjs";
import { bridgeDeliveryToCommand } from "./ax-command-intake.mjs";
import { createTaskRecoveryService, RECOVERY_COMMIT_SHA, RECOVERY_MISSION_ID, RECOVERY_TASK_ID } from "./ax-task-recovery.mjs";
import { isProviderAgentDirective } from "./ax-agent-task-worker.mjs";

/** Stable failure detail for the recovery routes. Bounded counters are included when present. */
export function recoveryFailureDetail(result) {
  const detail = {
    approvalId: result?.approvalId ?? null,
    taskChanged: result?.taskChanged === true
  };
  if (Number.isFinite(result?.limitBytes)) detail.limitBytes = result.limitBytes;
  if (Number.isFinite(result?.priorEvidenceBytes)) detail.priorEvidenceBytes = result.priorEvidenceBytes;
  return detail;
}

/**
 * Bound a failure reason for the one free-text column without losing its meaning. The document keeps the
 * permanent/retryable class the gateway decided from the full text, so a crash-window reconciliation
 * cannot mistake a long transient reason for a permanent failure. A cut reason is marked `truncated`
 * with its `originalLength`; nothing is cut silently.
 */
function boundedFailureEvidence(evidence) {
  const reason = typeof evidence === "string" ? evidence : JSON.stringify(evidence ?? {});
  const failure = deliveryFailure(evidence);
  const doc = {
    error: failure.code,
    class: failure.class,
    reason,
    originalLength: reason.length,
    truncated: false
  };
  const full = JSON.stringify(doc);
  if (full.length <= DELIVERY_EVIDENCE_MAX) return full;
  const base = JSON.stringify({ ...doc, reason: "", truncated: true });
  const keep = Math.max(0, DELIVERY_EVIDENCE_MAX - base.length);
  return JSON.stringify({ ...doc, reason: reason.slice(0, keep), truncated: true });
}

/** A stored delivery proof is JSON text; keep an unreadable value as inert text, never as a crash. */
function parseStoredEvidence(value) {
  if (!value) return {};
  if (typeof value === "object") return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return { text: String(value).slice(0, 500) };
  }
}

/**
 * Codes that mean "try again later": a read that failed, a persistence or version conflict, or an
 * advancement that was interrupted. Everything else is permanent, because retrying a missing, terminal
 * or mismatched mission can never succeed and a worker told to retry would spin forever.
 */
const RETRYABLE_ADVANCE_CODES = new Set([
  "mission_read_failed",
  "mission_advance_failed",
  "mission_not_completed",
  "mission_failure_not_recorded",
  "delivery_read_failed",
  "mission_state_persist_failed",
  "mission_completion_event_not_durable",
  "mission_event_not_durable",
  "mission_conflict",
  "mission_version_conflict"
]);

/**
 * Classify an advancement error for the caller. A retryable error keeps the 502 the worker already treats
 * as transient; a permanent one is a 409 with `retryable: false`, so the worker stops instead of retrying a
 * mission that can never accept the outcome. Neither is ever reported as a success.
 */
export function advanceFailureResponse(code, persistenceCode = null) {
  const primary = String(code || "mission_advance_failed");
  const retryable = RETRYABLE_ADVANCE_CODES.has(primary) ||
    (persistenceCode ? RETRYABLE_ADVANCE_CODES.has(String(persistenceCode)) : false);
  if (retryable) return { code: primary, retryable: true, status: 502 };
  // The capability is absent or switched off: not retryable as written, but a 503 tells the client the
  // service, not the request, is the reason, and the same `retryable` flag stays consistent with it.
  if (["mission_lifecycle_unavailable", "missions_disabled"].includes(primary)) {
    return { code: primary, retryable: true, status: 503 };
  }
  return { code: primary, retryable: false, status: 409 };
}

/**
 * Authenticated Ax ↔ Habitat gateway.
 *
 * This is the interface ChatGPT (or any integration) uses to read Habitat and submit missions. It is
 * not a chat screen and not a second orchestrator: reads are projections of the runtime, writes call
 * the existing mission runtime, and approvals still require an owner attestation.
 *
 * Security model, deliberately simple and testable:
 *  - a dedicated integration identity per client, token shown once and stored as a SHA-256 hash;
 *  - least-privilege scopes checked per route;
 *  - expiry and revocation checked on every request;
 *  - POST requests need a timestamp and a single-use nonce (database-level replay guard);
 *  - per-client rate limiting in memory (documented as single-instance only);
 *  - every request is audited with its outcome;
 *  - no anonymous fallback and no credential in a response.
 *
 * Disabled by default: with `HABITAT_GATEWAY_ENABLED` unset every route answers 503 and no token is
 * checked, so attaching it changes no existing behavior.
 */

export const GATEWAY_FLAG = "HABITAT_GATEWAY_ENABLED";
export const GATEWAY_MIGRATION = "0012_ax_gateway";

export const GATEWAY_SCOPES = Object.freeze([
  "status:read",
  "missions:read",
  "missions:create",
  "missions:write",
  "missions:approve",
  "workforce:read",
  "workforce:admin",
  "workforce:write",
  "recovery:write",
  "events:write",
  "mcp:events",
  "vision:read",
  "browser:read",
  "browser:operate",
  "browser:action",
  "cockpit:read",
  "cockpit:write",
  "cockpit:operate",
  "pipeline:read",
  "pipeline:write",
  "pipeline:approve",
  "tasks:read",
  "tasks:write",
  "tasks:recover"
]);

export const SCOPE_DESCRIPTIONS = Object.freeze({
  "status:read": "Read system status, worker counts, mission list and the request audit.",
  "missions:read": "Read mission detail, tasks, evidence and approvals.",
  "missions:create": "Create a mission through the general intake. Integration clients submit through their own fenced path and must not hold this scope.",
  "missions:write": "Submit missions through the ChatGPT acceptance path and run bounded mission advancement/recovery; cannot approve.",
  "missions:approve": "Decide a pending approval; still requires a valid owner attestation.",
  "workforce:read": "Read workforce status, workers, leases, health, recovery history and mission-to-worker links.",
  "workforce:admin": "Owner-attested workforce administration: register or revoke a worker, issue, rotate or revoke a credential, and reconcile an uncertain attempt. Every call also needs an owner attestation.",
  "workforce:write": "Legacy workforce write scope. Worker heartbeats and leases are signed by worker credentials, not by this scope.",
  "recovery:write": "Deprecated: does not authorize mission advancement or the /ax/v1/recover tick; missions:write is required for that operation.",
  "events:write": "Acknowledge delivered heartbeat events; cannot submit or approve work.",
  "mcp:events": "Use the MCP Events endpoint: list events, subscribe and unsubscribe.",
  "tasks:read": "Read task status, lifecycle history, delivery receipts, progress, completion evidence, attempts and escalations for tasks this client owns. Read-only: never authorizes mutation.",
  "tasks:write": "Claim, deliver, acknowledge, progress, renew and complete durable task deliveries. Legacy compatibility: also authorizes the task readback endpoints (GET /ax/v1/tasks, /ax/v1/tasks/:id and /ax/v1/tasks/:id/history) for existing worker clients; grants no unrelated read access.",
  "tasks:recover": "Apply one owner-approved, CI-verified recovery to one exact blocked task. Never claims, requeues or changes attempts.",
  "vision:read": "Read the Shared Vision projections: demo screenshots and page snapshots, browser console and network failures, staging health, and (when the owner configures a private data directory) the lead registry and proposals. Read-only.",
  "browser:read": "Read Ax Browser status, sessions, navigation history and stored screenshots.",
  "browser:operate": "Open, navigate, inspect and close Ax Browser sessions. Read-only by default: consequential actions are parked, not executed.",
  "browser:action": "Approve one parked consequential browser action. Requires a signed owner attestation for that exact action.",
  "cockpit:read": "Read the cockpit: AI consultations, durable work-session context and supervision incidents.",
  "cockpit:write": "Submit a consultation, write a checkpoint, decision or fact to the working session. Never executes a consequential action.",
  "cockpit:operate": "Run a supervision scan or activate the emergency stop. Requires an owner-held token; the stop halts supervision and new consultations, it does not kill the process.",
  "pipeline:read": "Read the opportunity pipeline: prospects and products with their evidence, economics and status.",
  "pipeline:write": "Record research and move an opportunity along the non-owner edges of the pipeline. Cannot approve, contact or close.",
  "pipeline:approve": "Owner-only: approve an opportunity, mark it contacted or close it won/lost. Without this scope a request is attributed to `ax`, so a claimed owner actor cannot self-approve."
});

/** Task readback accepts the dedicated read scope or the documented legacy write compatibility. */
export const TASK_READ_SCOPES = Object.freeze(["tasks:read", "tasks:write"]);
export const TASK_LIST_MAX_LIMIT = 100;
export const TASK_LIST_MAX_OFFSET = 1_000_000;

/**
 * Validate stored or caller-supplied scopes before any authorization decision. A string, an object,
 * an unknown scope, a duplicate or a non-string entry is malformed and fails closed; JavaScript's
 * String.prototype.includes would otherwise treat a string as a wildcard list.
 */
export function normalizeGatewayScopes(rawScopes) {
  if (!Array.isArray(rawScopes)) return { ok: false, code: "gateway_scopes_invalid" };
  const scopes = [];
  const seen = new Set();
  for (const raw of rawScopes) {
    if (typeof raw !== "string") return { ok: false, code: "gateway_scopes_invalid" };
    if (!raw || raw !== raw.trim() || !GATEWAY_SCOPES.includes(raw)) return { ok: false, code: "gateway_scopes_invalid" };
    if (seen.has(raw)) return { ok: false, code: "gateway_scopes_invalid" };
    seen.add(raw);
    scopes.push(raw);
  }
  return { ok: true, scopes };
}

function scopeRequirement(scope) {
  if (scope === null || scope === undefined) return [];
  return Array.isArray(scope) ? scope : [scope];
}

function scopeGranted(granted, required) {
  return required.some(scope => granted.includes(scope));
}

function scopeFailureExtra(required, granted) {
  const extra = { required: required[0], granted };
  if (required.length > 1) extra.accepted = required;
  return extra;
}

/** Strict query parser for GET /ax/v1/tasks; malformed or repeated parameters fail closed. */
export function parseTaskListQuery(rawQuery = {}) {
  if (!rawQuery || typeof rawQuery !== "object" || Array.isArray(rawQuery)) {
    return { ok: false, code: "task_query_invalid" };
  }
  const allowedKeys = new Set(["state", "limit", "offset"]);
  for (const key of Object.keys(rawQuery)) {
    if (!allowedKeys.has(key)) return { ok: false, code: "task_query_invalid" };
  }
  for (const key of allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(rawQuery, key) && typeof rawQuery[key] !== "string") {
      return { ok: false, code: "task_query_invalid" };
    }
  }
  let state = null;
  if (Object.prototype.hasOwnProperty.call(rawQuery, "state")) {
    if (!TASK_STATES.includes(rawQuery.state)) return { ok: false, code: "task_state_invalid" };
    state = rawQuery.state;
  }
  let limit = 20;
  if (Object.prototype.hasOwnProperty.call(rawQuery, "limit")) {
    if (!/^[0-9]+$/.test(rawQuery.limit)) return { ok: false, code: "task_limit_invalid" };
    limit = Number(rawQuery.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > TASK_LIST_MAX_LIMIT) {
      return { ok: false, code: "task_limit_invalid" };
    }
  }
  let offset = 0;
  if (Object.prototype.hasOwnProperty.call(rawQuery, "offset")) {
    if (!/^[0-9]+$/.test(rawQuery.offset)) return { ok: false, code: "task_offset_invalid" };
    offset = Number(rawQuery.offset);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > TASK_LIST_MAX_OFFSET) {
      return { ok: false, code: "task_offset_invalid" };
    }
  }
  return { ok: true, state, limit, offset };
}

const SAFE_RECEIPT_KEYS = new Set([
  "receiptrecorded", "receiptverified", "deliveryreceiptrecorded", "receiptpresent"
]);

function isSensitiveReadbackKey(key) {
  const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
  if (SAFE_RECEIPT_KEYS.has(normalized)) return false;
  if (["receipt", "deliveryreceipt", "rawreceipt", "receipttoken", "deliveryreceipttoken", "providerpayload", "rawproviderpayload", "providerdata", "providerresponse", "upstreampayload", "payload", "requestbody", "responsebody", "auth"].includes(normalized)) return true;
  if (/(token|secret|password|passwd|apikey|authorization|cookie|credential|privatekey|signingkey|encryptionkey|sessionkey|clientkey)/.test(normalized)) return true;
  if (/(provider|upstream|external)(payload|body|response|request|data)/.test(normalized)) return true;
  return false;
}

function redactReadbackString(value) {
  const text = String(value);
  const trimmed = text.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = JSON.parse(text);
      const redacted = redactReadbackValue(parsed);
      return JSON.stringify(redacted) === JSON.stringify(parsed) ? text : JSON.stringify(redacted);
    } catch { /* not JSON; redact as plain text below */ }
  }
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted-private-key]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\baxg_[a-z0-9-]+_[A-Za-z0-9_-]{8,}/gi, "axg_[redacted]")
    .replace(/\baxw_[A-Za-z0-9_-]{8,}/gi, "axw_[redacted]")
    .replace(/\blease_[0-9a-f]{32}\b/gi, "lease_[redacted]")
    .replace(/\brcpt_[0-9a-f]{16,}\b/gi, "rcpt_[redacted]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[redacted-github-token]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[redacted-github-token]")
    .replace(/\bsk-(?:live-|test-|proj-)?[A-Za-z0-9_-]{8,}\b/g, "[redacted-secret-key]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted-jwt]")
    .replace(/\b(password|passwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|credential|private[_-]?key)\b(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;]+)/gi, "$1$2[redacted]")
    .replace(/\b(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[redacted]@");
}

function redactReadbackValue(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactReadbackString(value);
  if (Array.isArray(value)) return value.map(redactReadbackValue);
  if (typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = isSensitiveReadbackKey(key) ? "[redacted]" : redactReadbackValue(entry);
    }
    return out;
  }
  return value;
}

/** Redact secrets, credentials and raw receipts from task readback without removing audit facts. */
export function redactTaskReadback(payload) {
  return redactReadbackValue(payload);
}

const NONCE_WINDOW_MS = 5 * 60 * 1000;
const TOKEN_PATTERN = /^axg_([a-z0-9][a-z0-9-]{2,31})_([A-Za-z0-9_-]{32,120})$/;

export function gatewayEnabled(env = process.env) {
  return String(env?.[GATEWAY_FLAG] ?? "").trim().toLowerCase() === "true";
}

export function hashToken(secret) {
  return createHash("sha256").update(String(secret)).digest("hex");
}

function safeEqualHex(left, right) {
  const a = Buffer.from(String(left || ""), "utf8");
  const b = Buffer.from(String(right || ""), "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function safeGatewayApproval(approval) {
  return {
    id: approval?.id ?? null,
    taskId: approval?.taskId ?? null,
    scope: approval?.scope ?? null,
    kind: approval?.kind ?? null,
    status: approval?.status ?? null,
    decision: approval?.decision ?? null,
    reason: approval?.reason ?? null,
    action: approval?.action ?? null,
    target: approval?.target ?? null,
    expiresAt: approval?.expiresAt ?? null,
    requestedAt: approval?.requestedAt ?? null,
    decidedAt: approval?.decidedAt ?? null,
    decidedBy: approval?.decidedBy ?? null,
    revokedAt: approval?.revokedAt ?? null,
    revokedBy: approval?.revokedBy ?? null,
    revokeReason: approval?.revokeReason ?? null
  };
}

function missionReadProjection(mission) {
  if (!mission || typeof mission !== "object") return mission;
  return {
    ...mission,
    approvals: (Array.isArray(mission.approvals) ? mission.approvals : []).map(safeGatewayApproval)
  };
}

function deliveryLifecycle(mission) {
  const tasks = Array.isArray(mission?.tasks) ? mission.tasks : [];
  const approvals = Array.isArray(mission?.approvals) ? mission.approvals : [];
  const approvalAccepted = approvals.some((item) =>
    item && (item.status === "approved" || item.status === "rejected" || item.decision === "approved" || item.decision === "rejected"));
  const deliveryPrepared = Boolean(mission?.id) && tasks.length > 0;
  const deliveryDispatched = tasks.some((task) =>
    Boolean(task?.assignmentId) || (Number(task?.attempts) || 0) > 0 || ["running", "completed", "failed"].includes(task?.status));
  const executionStarted = tasks.some((task) => {
    if (["running", "completed", "failed"].includes(task?.status)) return true;
    if (Array.isArray(task?.verificationEvidence) && task.verificationEvidence.length > 0) return true;
    return Array.isArray(task?.evidence) && task.evidence.some((entry) => {
      const value = String(entry || "");
      return !value.startsWith("paused-before-execution:") && !value.startsWith("signature:");
    });
  });
  const executionCompleted = mission?.status === "completed";
  return {
    received: true,
    approvalAccepted,
    deliveryPrepared,
    deliveryDispatched,
    executionStarted,
    executionCompleted,
    executed: executionStarted,
    verified: executionCompleted && !mission?.completionEventPending
  };
}

function summarizeMission(mission) {
  const tasks = Array.isArray(mission.tasks) ? mission.tasks : [];
  return {
    id: mission.id,
    status: mission.status,
    objective: String(mission.objective || "").slice(0, 200),
    createdAt: mission.createdAt || null,
    updatedAt: mission.updatedAt || null,
    tasks: {
      total: tasks.length,
      completed: tasks.filter(task => task.status === "completed").length,
      failed: tasks.filter(task => task.status === "failed").length,
      blocked: tasks.filter(task => task.status === "blocked").length
    },
    approvals: (mission.approvals || []).map(item => ({ reason: item.reason, status: item.status }))
  };
}

/**
 * Create one integration client. The plaintext token is returned once and never stored.
 * Admin action by design: there is no HTTP route that mints credentials.
 */
function ciTaskCommit(directive) {
  const match = /(?:^|\s)(?:\/habitat-task\s+)?ci\.status\s+([0-9a-f]{7,40})(?:\s|$)/i.exec(String(directive || ""));
  return match ? match[1].toLowerCase() : null;
}

function isBridgeProbeDirective(directive) {
  return /(?:^|\s)(?:\/habitat-task\s+)?bridge\.probe(?:\s|$)/i.test(String(directive || ""));
}

function validBridgeProbeEvidence(evidence) {
  const parsed = parseStoredEvidence(evidence);
  const ok = Boolean(parsed) && typeof parsed === "object" && !Array.isArray(parsed) &&
    parsed.kind === "bridge.probe" && parsed.status === "completed" &&
    Array.isArray(parsed.sideEffects) && parsed.sideEffects.length === 0;
  return ok ? { ok: true, evidence: parsed } : { ok: false, code: "bridge_probe_evidence_invalid" };
}

export async function resolveClientToken({ repository, authorization, scope = null, now = () => Date.now() } = {}) {
  if (!repository) return { ok: false, code: "gateway_not_configured", status: 503 };
  const header = String(authorization || "");
  if (!header.startsWith("Bearer ")) return { ok: false, code: "gateway_token_required", status: 401 };
  const match = TOKEN_PATTERN.exec(header.slice(7).trim());
  if (!match) return { ok: false, code: "gateway_token_invalid", status: 401 };
  const client = await repository.getClient(match[1]).catch(() => null);
  if (!client) return { ok: false, code: "gateway_client_unknown", status: 401 };
  if (!safeEqualHex(client.tokenHash, hashToken(match[2]))) return { ok: false, code: "gateway_token_invalid", status: 401 };
  if (client.revokedAt) return { ok: false, code: "gateway_client_revoked", status: 401 };
  if (client.expiresAt && Date.parse(client.expiresAt) <= now()) return { ok: false, code: "gateway_client_expired", status: 401 };
  const normalized = normalizeGatewayScopes(client.scopes);
  if (!normalized.ok) return { ok: false, code: normalized.code, status: 403 };
  const required = scopeRequirement(scope);
  if (required.length && !scopeGranted(normalized.scopes, required)) {
    return { ok: false, code: "gateway_scope_required", status: 403, ...scopeFailureExtra(required, normalized.scopes) };
  }
  try { await repository.touchClient(client.id); } catch { /* best effort */ }
  return { ok: true, client: { ...client, scopes: normalized.scopes } };
}

export async function issueClientToken({ repository, label, scopes, expiresAt = null, now = () => new Date().toISOString() } = {}) {
  if (!repository || typeof repository.createClient !== "function") return { ok: false, code: "gateway_repository_required" };
  if (!Array.isArray(scopes)) return { ok: false, code: "scopes_required" };
  const wanted = scopes.map(scope => typeof scope === "string" ? scope.trim() : "");
  const invalid = wanted.filter(scope => !GATEWAY_SCOPES.includes(scope));
  if (wanted.length === 0) return { ok: false, code: "scopes_required" };
  if (invalid.length) return { ok: false, code: "scope_unknown", invalid };
  if (new Set(wanted).size !== wanted.length) return { ok: false, code: "scope_duplicate" };
  const id = "gw-" + randomBytes(6).toString("hex");
  const secret = randomBytes(24).toString("base64url");
  const tokenHash = hashToken(secret);
  const client = await repository.createClient({ id, label: String(label || id).slice(0, 80), tokenHash, scopes: wanted, expiresAt });
  return { ok: true, clientId: id, token: "axg_" + id + "_" + secret, scopes: wanted, createdAt: client?.createdAt || now() };
}

export function registerAxGateway(app, {
  enabled = gatewayEnabled(),
  repository = null,
  missionRuntime = null,
  // Durable provider ledger reconciliation. A provider-backed task may not complete through the
  // generic route unless this is attached and the ledger proves a terminal, durable execution.
  providerReconcile = null,
  // Independent CI verification for `ci.status` tasks. Completion requires a terminal successful
  // workflow run for the exact commit. Absent means those tasks cannot complete, never that any
  // worker text is accepted.
  ciVerifier = null,
  heartbeat = null,
  // Workforce v1 lease layer: an object, or a provider called per request so a lazily-initialised runtime
  // does not leave the routes permanently detached.
  workforceV1 = null,
  statusProvider = null,
  // Shared Vision: a read-only projection provider (see shared-vision.mjs). Never a write path.
  vision = null,
  // Ax Browser: independent server-side browser (see ax-browser.mjs). Absent means every browser
  // route answers 503; it never falls back to something weaker.
  browser = null,
  // The cockpit bundle: consult provider, durable sessions and supervision. Absent means every
  // cockpit route answers 503; nothing here starts on its own.
  cockpit = null,
  // Durable opportunity pipeline. Absent means every pipeline route answers 503.
  pipeline = null,
  // Optional universal-command engine (or a provider for one). When present, an accepted GitHub
  // delivery whose directive is the explicit `command adapter=… -- objective` form is queued as a
  // typed command task. Absent keeps intake exactly as before: a delivery row and nothing else.
  commandEngine = null,
  ownerVerifier = null,
  rateLimit = { windowMs: 60_000, max: 60 },
  now = null,
  log = console
} = {}) {
  const suppliedNow = now;
  const wallNow = typeof suppliedNow === "function"
    ? suppliedNow
    : (typeof suppliedNow === "number" ? () => suppliedNow : () => Date.now());
  const leaseNowMs = typeof suppliedNow === "function"
    ? suppliedNow
    : (typeof suppliedNow === "number" ? () => suppliedNow : undefined);
  const leaseNowIso = leaseNowMs ? () => new Date(leaseNowMs()).toISOString() : undefined;
  const windows = new Map();
  const requestId = () => "gw_" + wallNow().toString(36) + "_" + randomBytes(4).toString("hex");
  const leases = () => (typeof workforceV1 === "function" ? workforceV1() : workforceV1);

  async function audit(req, { clientId = null, status = 0, outcome = "unknown", detail = {} } = {}) {
    if (!repository || typeof repository.appendAudit !== "function") return;
    try {
      await repository.appendAudit({ clientId, method: req.method, path: req.path, status, outcome, detail });
    } catch (error) {
      log.error?.("AX_GATEWAY_AUDIT_FAILED", String(error?.message || error).slice(0, 160));
    }
  }

  function fail(res, req, status, code, extra = {}, outcome = code) {
    const payload = { ok: false, code, requestId: req.axRequestId || null, ...extra };
    audit(req, { clientId: req.axClient?.id || null, status, outcome, detail: { code, ...(extra.missionId ? { missionId: extra.missionId } : {}) } });
    return res.status(status).json(payload);
  }

  async function rateLimited(clientId) {
    // Prefer the shared counter: with more than one gateway instance, a process-local window lets each
    // instance spend the full budget. Fall back to memory only when 0014 is absent.
    if (repository && typeof repository.consumeRateLimit === "function") {
      try {
        const shared = await repository.consumeRateLimit({ clientId, windowMs: rateLimit.windowMs, max: rateLimit.max, at: wallNow() });
        if (shared.shared) return !shared.ok;
      } catch { /* fall through to the in-process window */ }
    }
    const at = wallNow();
    const current = windows.get(clientId);
    if (!current || current.resetAt <= at) {
      windows.set(clientId, { count: 1, resetAt: at + rateLimit.windowMs });
      return false;
    }
    current.count += 1;
    return current.count > rateLimit.max;
  }

  async function authenticate(req, res, scope, { nonceRequired = true } = {}) {
    if (!enabled) return { ok: false, response: fail(res, req, 503, "gateway_disabled") };
    if (!repository) return { ok: false, response: fail(res, req, 503, "gateway_not_configured") };
    const header = String(req.headers.authorization || "");
    if (!header.startsWith("Bearer ")) return { ok: false, response: fail(res, req, 401, "gateway_token_required") };
    const match = TOKEN_PATTERN.exec(header.slice(7).trim());
    if (!match) return { ok: false, response: fail(res, req, 401, "gateway_token_invalid") };

    const client = await repository.getClient(match[1]).catch(() => null);
    if (!client) return { ok: false, response: fail(res, req, 401, "gateway_client_unknown") };
    if (!safeEqualHex(client.tokenHash, hashToken(match[2]))) return { ok: false, response: fail(res, req, 401, "gateway_token_invalid") };
    if (client.revokedAt) return { ok: false, response: fail(res, req, 401, "gateway_client_revoked") };
    if (client.expiresAt && Date.parse(client.expiresAt) <= wallNow()) return { ok: false, response: fail(res, req, 401, "gateway_client_expired") };
    if (await rateLimited(client.id)) return { ok: false, response: fail(res, req, 429, "gateway_rate_limited") };
    const normalized = normalizeGatewayScopes(client.scopes);
    if (!normalized.ok) return { ok: false, response: fail(res, req, 403, normalized.code || "gateway_scopes_invalid") };
    const required = scopeRequirement(scope);
    if (required.length && !scopeGranted(normalized.scopes, required)) {
      return { ok: false, response: fail(res, req, 403, "gateway_scope_required", scopeFailureExtra(required, normalized.scopes)) };
    }

    const authenticatedClient = { ...client, scopes: normalized.scopes };
    req.axClient = authenticatedClient;
    if (nonceRequired && String(req.method).toUpperCase() !== "GET") {
      const nonce = String(req.headers["x-ax-nonce"] || "").trim();
      const timestamp = Number(req.headers["x-ax-timestamp"]);
      if (!nonce || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) return { ok: false, response: fail(res, req, 400, "gateway_nonce_required") };
      if (!Number.isFinite(timestamp) || Math.abs(wallNow() - timestamp) > NONCE_WINDOW_MS) return { ok: false, response: fail(res, req, 400, "gateway_timestamp_invalid") };
      const nonceResult = await repository.useNonce(client.id, nonce, new Date(wallNow() + NONCE_WINDOW_MS).toISOString());
      if (!nonceResult.ok) return { ok: false, response: fail(res, req, 409, "gateway_nonce_replayed") };
    }
    try { await repository.touchClient(client.id); } catch { /* best effort */ }
    return { ok: true, client: authenticatedClient };
  }

  function route(method, path, scope, handler, authOptions = {}) {
    const secured = async function gatewayClientRoute(req, res) {
      req.axRequestId = requestId();
      res.setHeader("X-Ax-Request-Id", req.axRequestId);
      const auth = await authenticate(req, res, scope, authOptions);
      if (!auth.ok) return;
      try {
        await handler(req, res, auth.client);
      } catch (error) {
        log.error?.("AX_GATEWAY_HANDLER_FAILED", String(error?.message || error).slice(0, 160));
        return fail(res, req, 500, "gateway_handler_failed");
      }
    };
    markAuth(secured, AUTH_LEVELS.AUTHENTICATED, "gatewayClientToken");
    app[method](path, secured);
  }

  const ok = (res, req, body, status = 200, outcome = "ok") => {
    audit(req, {
      clientId: req.axClient?.id || null,
      status,
      outcome,
      detail: {
        missionId: body?.missionId || null,
        workerId: body?.workerId || req.axWorker?.workerId || null,
        credentialId: req.axWorker?.credentialId || null
      }
    });
    return res.status(status).json({ ok: true, requestId: req.axRequestId, ...body });
  };

  /**
   * Owner attestation for a workforce mutation. The gateway verifies the signature and hands the engine the
   * exact statement it covers, so the engine can refuse a signature that was issued for something else.
   */
  async function ownerAuthorize(req, layer, { operation, workerId = null, credentialId = null, detail = "" }) {
    if (!ownerVerifier) return { ok: false, status: 503, code: "owner_attestation_unavailable" };
    const statement = workforceOwnerStatement({ operation, workerId, credentialId, detail });
    const verified = ownerVerifier.verify(
      {
        operation: "workforce." + operation,
        project: "habitat",
        key: workerId || credentialId || "",
        kind: "workforce",
        statement,
        tags: [],
        confidence: null
      },
      req.body?.attestation
    );
    if (!verified.ok) return { ok: false, status: 403, code: verified.code || "owner_attestation_invalid" };
    if (typeof layer?.consumeOwnerAuthorizationNonce !== "function") {
      return { ok: false, status: 503, code: "owner_attestation_replay_unavailable" };
    }
    const signed = req.body?.attestation;
    const consumed = await layer.consumeOwnerAuthorizationNonce({
      keyId: verified.keyId || signed?.keyId || "owner-1",
      nonce: signed?.nonce,
      operation,
      issuedAt: signed?.issuedAt,
      ttlMs: ownerVerifier.ttlMs
    });
    if (!consumed.ok) {
      return {
        ok: false,
        status: consumed.code === "owner_attestation_replayed" || consumed.code === "owner_attestation_expired" ? 403 : 503,
        code: consumed.code || "owner_attestation_replay_unavailable"
      };
    }
    return { ok: true, by: "owner:" + (verified.keyId || "owner-1"), statement, keyId: verified.keyId || null };
  }

  const WORKER_UNAUTHENTICATED = [
    "worker_credential_invalid",
    "worker_credential_unknown",
    "worker_credential_revoked",
    "worker_credential_rotated",
    "worker_credential_expired",
    "worker_signature_invalid",
    "worker_deregistered",
    "worker_unknown"
  ];

  function workerHeaders(req) {
    const header = String(req.headers.authorization || "");
    return {
      presented: header.startsWith("Worker ")
        ? header.slice(7).trim()
        : String(req.headers["x-ax-worker-credential"] || "").trim(),
      signature: String(req.headers["x-ax-signature"] || "").trim(),
      nonce: String(req.headers["x-ax-nonce"] || "").trim(),
      timestamp: Number(req.headers["x-ax-timestamp"])
    };
  }

  /**
   * A worker route is authenticated by the worker's own signed request, not by a gateway client token. The
   * identity used by the handler is always the one the credential proves; the URL never supplies it.
   */
  function workerRoute(method, path, operation, handler) {
    const secured = async function workerSignedRoute(req, res) {
      req.axRequestId = requestId();
      res.setHeader("X-Ax-Request-Id", req.axRequestId);
      if (!enabled) return fail(res, req, 503, "gateway_disabled");
      const layer = leases();
      if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
      if (typeof layer.authenticateWorkerRequest !== "function") return fail(res, req, 503, "workforce_identity_not_attached");
      const headers = workerHeaders(req);
      const identity = await layer.authenticateWorkerRequest({
        presented: headers.presented,
        operation,
        nonce: headers.nonce,
        timestamp: headers.timestamp,
        signature: headers.signature,
        body: req.body || {}
      });
      if (!identity.ok) {
        const status = identity.code === "workforce_identity_schema_missing" ? 503
          : identity.code === "worker_request_replayed" ? 409
          : ["worker_request_timestamp_invalid", "worker_request_nonce_invalid", "worker_operation_invalid", "worker_replay_store_unavailable"].includes(identity.code) ? 400
          : WORKER_UNAUTHENTICATED.includes(identity.code) ? 401
          : 400;
        return fail(res, req, status, identity.code || "worker_request_refused", { workerId: identity.workerId || null });
      }
      if (await rateLimited("worker:" + identity.credentialId)) return fail(res, req, 429, "gateway_rate_limited");
      req.axWorker = { workerId: identity.workerId, credentialId: identity.credentialId };
      try {
        await handler(req, res, identity);
      } catch (error) {
        log.error?.("AX_GATEWAY_WORKER_HANDLER_FAILED", String(error?.message || error).slice(0, 160));
        return fail(res, req, 500, "gateway_handler_failed");
      }
    };
    markAuth(secured, AUTH_LEVELS.AUTHENTICATED, "workerCredential");
    app[method](path, secured);
  }

  function leaseRefusal(code, fallback) {
    if (code === "lease_not_owned") return 403;
    if (["lease_expired", "worker_at_capacity", "worker_executing", "lease_held"].includes(code)) return 409;
    return fallback;
  }

  route("get", "/ax/v1/status", "status:read", async (req, res) => {
    const status = statusProvider ? await statusProvider() : null;
    const components = status?.components || {};
    return ok(res, req, {
      habitat: { version: status?.version || null, commit: status?.commit || null, uptimeSeconds: status?.uptimeSeconds ?? null },
      identity: components.identity || null,
      workforce: components.workforce || null,
      missions: components.missions || null,
      storage: components.storage || null,
      execution: components.workers?.execution || null,
      delivery: {
        received: true, approvalAccepted: false, deliveryPrepared: false, deliveryDispatched: false,
        executionStarted: false, executionCompleted: false, executed: false,
        verified: components.identity?.persisted === true
      }
    });
  });

  route("get", "/ax/v1/heartbeat", "status:read", async (req, res) => {
    if (!heartbeat) return fail(res, req, 503, "heartbeat_not_attached");
    const reconnected = await heartbeat.reconnect({ clientId: req.axClient.id });
    return ok(res, req, reconnected);
  });

  route("post", "/ax/v1/heartbeat/ack", "events:write", async (req, res) => {
    if (!heartbeat) return fail(res, req, 503, "heartbeat_not_attached");
    const ids = Array.isArray(req.body?.eventIds) ? req.body.eventIds.map(String).filter(Boolean).slice(0, 100) : [];
    if (ids.length === 0) return fail(res, req, 400, "event_ids_required");
    const acknowledged = await heartbeat.acknowledge(ids);
    return ok(res, req, { acknowledged: acknowledged.acknowledged, duplicate: acknowledged.duplicate, requested: acknowledged.requested });
  });

  route("get", "/ax/v1/missions", "status:read", async (req, res) => {
    if (!missionRuntime) return fail(res, req, 503, "missions_not_attached");
    const listed = await missionRuntime.missions({ status: req.query.status || null, limit: Math.min(50, Number(req.query.limit) || 20) });
    if (!listed.ok) return fail(res, req, 503, listed.code || "missions_unavailable");
    return ok(res, req, { missions: listed.missions.map(summarizeMission), count: listed.missions.length });
  });

  route("get", "/ax/v1/missions/:id", "missions:read", async (req, res) => {
    if (!missionRuntime) return fail(res, req, 503, "missions_not_attached");
    const found = await missionRuntime.mission(req.params.id);
    if (!found.ok) return fail(res, req, found.code === "mission_not_found" ? 404 : 503, found.code || "mission_unavailable");
    const mission = found.mission;
    return ok(res, req, {
      mission: missionReadProjection(mission),
      summary: summarizeMission(mission),
      delivery: deliveryLifecycle(mission)
    });
  });

  route("post", "/ax/v1/missions", "missions:create", async (req, res) => {
    if (!missionRuntime) return fail(res, req, 503, "missions_not_attached");
    const body = req.body || {};
    const spec = {
      project: body.project,
      objective: body.objective,
      acceptanceCriteria: body.acceptanceCriteria,
      requirements: body.requirements,
      constraints: body.constraints,
      risks: body.risks,
      tasks: body.tasks
    };
    if (!String(spec.objective || "").trim()) return fail(res, req, 400, "objective_required");
    if (!Array.isArray(spec.acceptanceCriteria) || spec.acceptanceCriteria.length === 0) return fail(res, req, 400, "acceptance_criteria_required");
    const submitted = await missionRuntime.intake(spec, {
      submittedBy: "gateway:" + req.axClient.id,
      idempotencyKey: String(req.headers["idempotency-key"] || "").trim() || null
    });
    if (!submitted.ok) return fail(res, req, 503, submitted.code || "mission_not_accepted", { details: submitted });
    return ok(res, req, {
      missionId: submitted.missionId,
      status: submitted.mission?.status || "planned",
      duplicate: submitted.replay === true,
      approvals: (submitted.approvals || []).map(safeGatewayApproval),
      delivery: deliveryLifecycle(submitted.mission)
    }, 202, submitted.replay ? "duplicate" : "accepted");
  });

  // GitHub webhook intake is authenticated by the delivery signature, not a bearer token, and it
  // only ever creates a queued task. The signature is verified over req.rawBody, the exact bytes
  // the parser received, so no re-serialised body can ever satisfy the check.
  app.post("/ax/v1/github/events", async (req, res) => {
    try {
      const config = githubIntakeConfig(process.env);
      if (!config.ok) return res.status(503).json({ ok: false, error: config.code });
      if (typeof req.rawBody !== "string") return res.status(400).json({ ok: false, error: "raw_body_unavailable" });
      const verified = verifyGithubSignature({ secret: config.secret, body: req.rawBody, signature: req.get("x-hub-signature-256") });
      if (!verified.ok) return res.status(verified.code === "signature_missing" ? 400 : 401).json({ ok: false, error: verified.code });
      const deliveryId = String(req.get("x-github-delivery") || "").trim();
      if (!deliveryId) return res.status(400).json({ ok: false, error: "delivery_id_required" });
      const accepted = await intakeGithubEvent({
        query: repository.query,
        event: req.get("x-github-event"),
        deliveryId,
        payload: req.body,
        allowActorIds: config.actorIds,
        allowRepo: config.repo,
        allowIssues: config.issues,
        now: () => new Date(wallNow()).toISOString(),
        // Every accepted delivery gets exactly one admission; a missing admissions table is a
        // deployment state, not a reason to reject an otherwise valid delivery.
        admit: async ({ taskId, directive, issueNumber }) => {
          try {
            return await admitOnce({
              query: repository.query, agentId: "habitat-worker", taskId,
              admissionKey: admissionKeyFor({ source: "github", issue: issueNumber, directive })
            });
          } catch (error) {
            if (/no such table/i.test(String(error && error.message))) return { ok: true, admitted: false, unavailable: true };
            throw error;
          }
        }
      });
      if (!accepted.ok) return res.status(403).json({ ok: false, error: accepted.code });
      const engine = typeof commandEngine === "function" ? commandEngine() : commandEngine;
      let command = null;
      if (engine) {
        try {
          const bridged = await bridgeDeliveryToCommand({
            query: repository.query,
            engine,
            taskId: accepted.taskId,
            deliveryId,
            now: leaseNowIso
          });
          command = bridged.commandTaskId
            ? { ok: true, taskId: bridged.commandTaskId, state: bridged.state, replayed: bridged.replayed === true }
            : { ok: false, code: bridged.code || "command_not_bridged" };
        } catch (error) {
          // Intake already succeeded and is durable; a bridge failure is reported, not converted into
          // a lost delivery. A redelivery replays the same idempotency key.
          log.error?.("AX_COMMAND_BRIDGE_FAILED", String(error?.message || error).slice(0, 160));
          command = { ok: false, code: "command_bridge_failed" };
        }
      }
      return res.status(202).json({
        ok: true,
        taskId: accepted.taskId,
        state: accepted.state,
        duplicate: accepted.replay === true,
        ...(accepted.admissionUnavailable ? { admission: "unavailable" } : {}),
        ...(command ? { command } : {})
      });
    } catch (error) {
      log.error?.("AX_GITHUB_INTAKE_FAILED", String(error?.message || error).slice(0, 160));
      return res.status(500).json({ ok: false, error: "intake_failed" });
    }
  });

  const taskOwner = (req) => String(req.axClient?.id || "");
  const hasLegacyTaskWrite = (req) => Array.isArray(req.axClient?.scopes) && req.axClient.scopes.includes("tasks:write");

  /**
   * A tasks:read-only client may read a task only when it owns the live/terminal lease, when it is
   * the actor of a standalone task (mission_id IS NULL), or when its own gateway mission submitted
   * the task. Mission ownership comes from the stored mission record, so a forged actor_id on a
   * task that names another client's mission never grants access. Missing mission data is denied.
   * Legacy tasks:write clients keep the documented all-task readback compatibility.
   */
  const canReadTask = async (req, task) => {
    if (hasLegacyTaskWrite(req)) return true;
    const clientId = taskOwner(req);
    if (!clientId) return false;
    if (String(task?.lease_owner || "") === clientId) return true;
    const missionId = task?.mission_id;
    if (missionId === null || missionId === undefined || missionId === "") {
      return String(task?.actor_id || "") === clientId;
    }
    if (!missionRuntime || typeof missionRuntime.mission !== "function") return false;
    try {
      const found = await missionRuntime.mission(String(missionId));
      if (!found?.ok || !found.mission) return false;
      return String(found.mission.submittedBy || "") === "gateway:" + clientId;
    } catch {
      return false;
    }
  };

  // Dedicated task recovery. It is mounted only when the gateway repository is present; the service
  // builds its own storage, owner verifier, nonce store and CI verifier. No route or unrelated module
  // receives a mutation-capable repository instance or a verifier injection point.
  const recoveryService = repository
    ? createTaskRecoveryService({ query: repository.query })
    : null;

  const recoveryFailStatus = (code) => {
    if (["owner_attestation_unavailable", "owner_attestation_replay_unavailable"].includes(String(code))) return 503;
    return ["owner_attestation_invalid", "owner_attestation_required", "owner_attestation_expired", "owner_attestation_replayed", "owner_attestation_key_revoked", "recovery_lease_active"].includes(String(code)) ? 403 : 409;
  };

  // The one mission task a delivery outcome may close. The gateway plans it at intake and records its
  // verified outcome here; no other task id is accepted.
  const DELIVERY_MISSION_TASK_ID = "delivery";

  // A completed delivery owns exactly one mission: the one named on the durable delivery row. The
  // mission is only advanced through the canonical engine, and only when it carries the external
  // delivery task. A mission created before this contract has no such task and is left alone.
  // One response shape for every refused advancement, so the three completion paths cannot drift.
  const refuseAdvance = (req, res, advanced, taskId) => {
    const failure = advanceFailureResponse(advanced.code, advanced.persistenceCode);
    return fail(res, req, failure.status, failure.code, { taskId, retryable: failure.retryable });
  };

  const advanceParentMission = async ({ task, evidence, outcome = "completed", failureClass = null }) => {
    const missionId = String(task?.mission_id || "").trim();
    // A standalone delivery owns no mission. This is the signed GitHub intake path: the task is the whole
    // result, so its completion is a success with nothing to advance. The durable row and its evidence
    // are untouched, and no mission read is attempted. A row that names a mission is still advanced,
    // and a bad or foreign id still fails closed below.
    if (!missionId) return { ok: true, skipped: true, reason: "delivery_mission_missing", missionId: null };
    if (!missionRuntime || typeof missionRuntime.recordDeliveryOutcome !== "function") {
      return { ok: false, code: "mission_lifecycle_unavailable" };
    }
    let mission = null;
    try {
      const found = await missionRuntime.mission(missionId);
      mission = found?.ok ? found.mission : null;
    } catch {
      return { ok: false, code: "mission_read_failed", missionId };
    }
    if (!mission) return { ok: false, code: "mission_not_found", missionId };
    const external = (mission.tasks || []).find((item) => item.id === DELIVERY_MISSION_TASK_ID && item.external === true);
    if (!external) return { ok: true, skipped: true, reason: "mission_has_no_external_delivery_task", missionId };
    // Mission 189: refuse before calling the runtime when the fresh mission read is already inactive.
    // The runtime/repository performs the authoritative atomic status+version guard at persistence; this
    // early refusal avoids a runtime call and keeps already-inactive missions fail-closed.
    const terminalReplay = task?.state === outcome && (
      (outcome === "completed" && mission.status === "completed") ||
      (outcome === "failed" && mission.status === "failed")
    );
    if (!isActiveMissionStatus(mission.status) && !terminalReplay) {
      const code = ["completed", "rejected"].includes(mission.status) ? "mission_terminal" : "mission_not_active";
      return { ok: false, code, missionId, missionStatus: mission.status };
    }
    if (outcome === "failed") {
      // A fresh outcome carries the class of its full reason; a replay carries it in the stored row.
      const klass = failureClass || (task?.last_error ? deliveryFailure(task.last_error).class : null) || deliveryFailure(evidence).class;
      if (klass === "retryable") return { ok: true, skipped: true, reason: "delivery_failure_retryable", missionId };
    }
    let applied = null;
    try {
      applied = outcome === "failed"
        ? await missionRuntime.recordDeliveryFailure({
            missionId,
            taskId: DELIVERY_MISSION_TASK_ID,
            deliveryId: String(task?.delivery_id || ""),
            evidence: [JSON.stringify(evidence || {})],
            code: deliveryFailure(evidence).code,
            by: "delivery"
          })
        : await missionRuntime.recordDeliveryOutcome({
            missionId,
            taskId: DELIVERY_MISSION_TASK_ID,
            deliveryId: String(task?.delivery_id || ""),
            evidence: [JSON.stringify(evidence || {})],
            by: "delivery"
          });
    } catch {
      return { ok: false, code: "mission_advance_failed", missionId };
    }
    if (!applied || applied.ok !== true) {
      return { ok: false, code: applied?.code || "mission_advance_failed", persistenceCode: applied?.persistenceCode || null, missionId };
    }
    if (outcome === "failed") {
      if (applied.missionStatus === "completed") return { ok: false, code: "mission_failure_not_recorded", missionId };
      return { ok: true, missionId, missionStatus: applied.missionStatus };
    }
    if (applied.missionStatus !== "completed") return { ok: false, code: "mission_not_completed", missionId };
    return { ok: true, missionId, missionStatus: applied.missionStatus };
  };

  const clockFailureStatus = (code) => ["clock_unavailable", "clock_invalid", "clock_rollback", "clock_high_water_missing"].includes(code) ? 503 : null;

  route("post", "/ax/v1/tasks/claim-next", "tasks:write", async (req, res) => {
    const claimed = await claimNextTask({ query: repository.query, owner: taskOwner(req), now: leaseNowMs });
    if (!claimed.ok) return fail(res, req, (clockFailureStatus(claimed.code) || recoveryUnavailable(claimed)) ? 503 : 404, claimed.code || "no_claimable_task", recoveryFields(claimed));
    return ok(res, req, claimed, 200, "claimed_next");
  });

  // Atomic by-id claim for a worker that already knows its exact task. It never selects another
  // row: the path id is the only candidate, and the state change and eligibility test are one SQL
  // statement. A missing or ineligible task is a clean 404/409 with no side effect on other work.
  route("post", "/ax/v1/tasks/:id/claim-expected", "tasks:write", async (req, res) => {
    const claimed = await claimExpectedTask({ query: repository.query, taskId: req.params.id, owner: taskOwner(req), now: leaseNowMs });
    if (!claimed.ok) return fail(res, req, (clockFailureStatus(claimed.code) || recoveryUnavailable(claimed)) ? 503 : (claimed.code === "task_not_found" ? 404 : 409), claimed.code || "task_not_claimable", { state: claimed.state || null, ...recoveryFields(claimed) });
    return ok(res, req, claimed, 200, claimed.replay ? "claimed_expected_replay" : "claimed_expected");
  });

  const recoveryFields = (result) => {
    const extra = {};
    for (const key of ["uncertain", "retryable", "pending", "committed", "operationId", "detail", "approvalId"]) {
      if (result && Object.prototype.hasOwnProperty.call(result, key) && result[key] !== undefined) extra[key] = result[key];
    }
    return extra;
  };
  const recoveryUnavailable = (result) => {
    const code = String(typeof result === "string" ? result : (result?.code || ""));
    return (typeof result === "object" && result?.uncertain === true) || [
      "owner_attestation_replay_unavailable", "owner_attestation_unavailable",
      "approval_outcome_uncertain", "delivery_outcome_uncertain", "acknowledgement_outcome_uncertain",
      "start_outcome_uncertain", "delivery_receipt_unavailable",
      "claim_outcome_uncertain", "progress_outcome_uncertain", "completion_outcome_uncertain",
      "lease_renewal_outcome_uncertain", "sweep_outcome_uncertain", "manual_recovery_outcome_uncertain",
      "execution_outcome_uncertain", "bridge_schema_unavailable"
    ].includes(code);
  };
  const bridgeFailureStatus = (code) => clockFailureStatus(code) ||
    (recoveryUnavailable(code) ? 503 : null) ||
    (["bridge_migration_missing", "bridge_unavailable", "bridge_schema_incomplete"].includes(code) ? 503 : null) ||
    (["task_not_found", "mission_not_found"].includes(code) ? 404 : null) ||
    (["receipt_invalid", "lease_not_held"].includes(code) ? 403 : 409);

  route("post", "/ax/v1/tasks/next-delivery", "tasks:write", async (req, res) => {
    const body = req.body || {};
    const delivered = await deliverNextTask({ query: repository.query, owner: taskOwner(req), leaseMs: body.leaseMs, now: leaseNowMs });
    if (!delivered.ok) return fail(res, req, clockFailureStatus(delivered.code) || (delivered.code === "bridge_migration_missing" ? 503 : recoveryUnavailable(delivered) ? 503 : 404), delivered.code || "no_deliverable_task", recoveryFields(delivered));
    return ok(res, req, delivered, 200, "task_delivered");
  });

  route("post", "/ax/v1/tasks/:id/deliver", "tasks:write", async (req, res) => {
    const body = req.body || {};
    const delivered = await deliverExpectedTask({ query: repository.query, taskId: req.params.id, owner: taskOwner(req), leaseMs: body.leaseMs, now: leaseNowMs });
    if (!delivered.ok) return fail(res, req, bridgeFailureStatus(delivered.code), delivered.code || "task_not_deliverable", { state: delivered.state || null, retryAt: delivered.retryAt || null, ...recoveryFields(delivered) });
    return ok(res, req, delivered, 200, "task_delivered");
  });

  route("post", "/ax/v1/tasks/:id/acknowledge", "tasks:write", async (req, res) => {
    const body = req.body || {};
    const acknowledged = await acknowledgeTask({
      query: repository.query, taskId: req.params.id, owner: taskOwner(req),
      receipt: body.receipt, leaseToken: body.leaseToken, fencingVersion: body.fencingVersion,
      leaseMs: body.leaseMs, now: leaseNowMs
    });
    if (!acknowledged.ok) return fail(res, req, bridgeFailureStatus(acknowledged.code), acknowledged.code || "acknowledgement_refused", { state: acknowledged.state || null, ...recoveryFields(acknowledged) });
    return ok(res, req, acknowledged, 200, acknowledged.replay ? "receipt_acknowledged_replay" : "receipt_acknowledged");
  });

  route("post", "/ax/v1/tasks/:id/acknowledge-start", "tasks:write", async (req, res) => {
    const body = req.body || {};
    const started = await acknowledgeExecutionStart({
      query: repository.query, taskId: req.params.id, owner: taskOwner(req),
      receipt: body.receipt, leaseToken: body.leaseToken, now: leaseNowMs
    });
    if (!started.ok) return fail(res, req, bridgeFailureStatus(started.code), started.code || "start_refused", { state: started.state || null, ...recoveryFields(started) });
    return ok(res, req, started, 200, "execution_started");
  });

  route("post", "/ax/v1/tasks/:id/uncertain", "tasks:write", async (req, res) => {
    const body = req.body || {};
    const parked = await reportExecutionUncertain({
      query: repository.query, taskId: req.params.id, owner: taskOwner(req),
      note: body.reason || body.note, leaseToken: body.leaseToken, now: leaseNowMs
    });
    if (!parked.ok) return fail(res, req, bridgeFailureStatus(parked.code), parked.code || "execution_outcome_uncertain", { state: parked.state || null, ...recoveryFields(parked) });
    return ok(res, req, parked, 200, "execution_outcome_uncertain");
  });

  route("post", "/ax/v1/tasks/:id/adapter-unavailable", "tasks:write", async (req, res) => {
    const body = req.body || {};
    const parked = await parkUndeliverableTask({
      query: repository.query, taskId: req.params.id, owner: taskOwner(req),
      receipt: body.receipt, reason: body.reason, leaseToken: body.leaseToken, now: leaseNowMs
    });
    if (!parked.ok) return fail(res, req, bridgeFailureStatus(parked.code), parked.code || "execution_adapter_unavailable", { state: parked.state || null, ...recoveryFields(parked) });
    return ok(res, req, parked, 200, "execution_adapter_unavailable");
  });

  route("get", "/ax/v1/tasks/:id/history", TASK_READ_SCOPES, async (req, res) => {
    if (!hasLegacyTaskWrite(req)) {
      const current = await readTask({ query: repository.query, taskId: req.params.id });
      if (!current.ok || !(await canReadTask(req, current.task))) {
        return fail(res, req, 404, current.code || "task_not_found");
      }
    }
    const history = await readTaskHistory({ query: repository.query, taskId: req.params.id, owner: taskOwner(req), now: leaseNowMs });
    if (!history.ok) return fail(res, req, bridgeFailureStatus(history.code) || 404, history.code || "task_not_found", recoveryFields(history));
    return ok(res, req, redactTaskReadback(history), 200, "task_history");
  });

  // Manual recovery is owner-level. It requires the owner scope, an explicit confirm value, a
  // reason, a live-mission gate and the bounded manual-recovery budget in migration 0038.
  route("post", "/ax/v1/tasks/:id/recover", "missions:approve", async (req, res) => {
    const body = req.body || {};
    const recovered = await manualRecoverTask({
      query: repository.query, taskId: req.params.id, actor: taskOwner(req),
      reason: body.reason, confirm: body.confirm, now: leaseNowMs
    });
    if (!recovered.ok) return fail(res, req, bridgeFailureStatus(recovered.code), recovered.code || "task_not_recoverable", { state: recovered.state || null });
    return ok(res, req, recovered, 200, "task_recovered");
  });

  route("get", "/ax/v1/escalations", "missions:approve", async (req, res) => {
    const listed = await listEscalations({
      query: repository.query, status: req.query.status || "open", limit: req.query.limit
    });
    if (!listed.ok) return fail(res, req, bridgeFailureStatus(listed.code) || 400, listed.code || "escalation_list_invalid", recoveryFields(listed));
    return ok(res, req, listed, 200, "escalation_list");
  });

  route("post", "/ax/v1/tasks/:id/start", "tasks:write", async (req, res) => {
    const body = req.body || {};
    // Mission 202: only positively established legacy-schema absence may use the legacy path.
    // An unreadable or partial schema fails closed with structured uncertainty.
    const schema = await taskBridgeSchemaState(repository.query);
    let started;
    if (!schema.ok) {
      started = { ok: false, code: "start_outcome_uncertain", uncertain: true, retryable: true, committed: null, detail: "schema_probe_unavailable" };
    } else if (schema.state === "incomplete") {
      started = { ok: false, code: "bridge_schema_incomplete", retryable: false, committed: null };
    } else if (schema.state === "present") {
      started = await acknowledgeExecutionStart({
        query: repository.query, taskId: req.params.id, owner: taskOwner(req),
        receipt: body.receipt, leaseToken: body.leaseToken, now: leaseNowMs
      });
    } else {
      started = await startTask({ query: repository.query, taskId: req.params.id, owner: taskOwner(req), now: leaseNowMs });
    }
    if (!started.ok) return fail(res, req, clockFailureStatus(started.code) || bridgeFailureStatus(started.code) || 409, started.code || "task_not_startable", { state: started.state || null, ...recoveryFields(started) });
    return ok(res, req, started, 200, "task_started");
  });

  route("get", "/ax/v1/tasks", TASK_READ_SCOPES, async (req, res) => {
    const parsed = parseTaskListQuery(req.query || {});
    if (!parsed.ok) return fail(res, req, 400, parsed.code || "task_list_invalid");
    const legacyRead = hasLegacyTaskWrite(req);
    const listed = await listTasks({
      query: repository.query,
      state: parsed.state,
      limit: parsed.limit,
      offset: parsed.offset,
      authorizedClientId: legacyRead ? null : taskOwner(req)
    });
    if (!listed.ok) return fail(res, req, 400, listed.code || "task_list_invalid");
    return ok(res, req, redactTaskReadback(listed), 200, "task_list");
  });

  route("post", "/ax/v1/tasks/:id/claim", "tasks:write", async (req, res) => {
    const claimed = await claimTask({ query: repository.query, taskId: req.params.id, owner: taskOwner(req), now: leaseNowMs });
    if (!claimed.ok) return fail(res, req, (clockFailureStatus(claimed.code) || recoveryUnavailable(claimed)) ? 503 : (claimed.code === "task_not_found" ? 404 : 409), claimed.code || "task_not_claimable", { state: claimed.state || null, ...recoveryFields(claimed) });
    return ok(res, req, claimed, 200, "claimed");
  });

  // Dedicated recovery: owner approval first, then one CI-verified compare-and-set. Never a claim.
  route("post", "/ax/v1/tasks/:id/recovery/approval", "tasks:recover", async (req, res) => {
    if (!recoveryService) return fail(res, req, 503, "recovery_not_configured");
    const body = req.body || {};
    const taskId = String(req.params.id || "");
    const missionId = String(body.missionId || RECOVERY_MISSION_ID);
    const commit = String(body.commit || RECOVERY_COMMIT_SHA).toLowerCase();
    let approved;
    try {
      // The service verifies the owner signature and consumes the nonce itself. Passing a key id or
      // nonce from the route would make the route, not the service, the security boundary.
      approved = await recoveryService.approve({ taskId, missionId, commit, attestation: body.attestation, clientId: taskOwner(req) });
    } catch {
      // A missing table or an unavailable database is a deployment state. Fail closed without
      // exposing driver text or secrets; never let a recovery route crash the handler.
      return fail(res, req, 503, "recovery_ledger_unavailable");
    }
    if (!approved.ok) return fail(res, req, recoveryFailStatus(approved.code), approved.code, { approvalId: approved.approvalId || null, status: approved.status || null });
    audit(req, { clientId: req.axClient?.id || null, status: approved.replay ? 200 : 201, outcome: approved.replay ? "task_recovery_approval_replay" : "task_recovery_approved", detail: { taskId, missionId, commit, approvalId: approved.approvalId } });
    return ok(res, req, approved, approved.replay ? 200 : 201, approved.replay ? "task_recovery_approval_replay" : "task_recovery_approved");
  });

  route("post", "/ax/v1/tasks/:id/recovery", "tasks:recover", async (req, res) => {
    if (!recoveryService) return fail(res, req, 503, "recovery_not_configured");
    const body = req.body || {};
    const taskId = String(req.params.id || "");
    const missionId = String(body.missionId || RECOVERY_MISSION_ID);
    const commit = String(body.commit || RECOVERY_COMMIT_SHA).toLowerCase();
    const approvalId = String(body.approvalId || "");
    if (!approvalId) return fail(res, req, 400, "recovery_approval_id_required");
    let applied;
    try {
      applied = await recoveryService.apply({ taskId, missionId, commit, approvalId, attestation: body.attestation, clientId: taskOwner(req) });
    } catch {
      return fail(res, req, 503, "recovery_ledger_unavailable");
    }
    if (!applied.ok) return fail(res, req, recoveryFailStatus(applied.code), applied.code, recoveryFailureDetail({ ...applied, approvalId }));
    audit(req, { clientId: req.axClient?.id || null, status: 200, outcome: applied.replay ? "task_recovery_replay" : "task_recovery_applied", detail: { taskId, missionId, commit, approvalId, runIds: (applied.evidence?.runs || []).map((run) => run.id ?? null) } });
    return ok(res, req, applied, 200, applied.replay ? "task_recovery_replay" : "task_recovery_applied");
  });

  route("post", "/ax/v1/tasks/:id/progress", "tasks:write", async (req, res) => {
    const body = req.body || {};
    const recorded = await recordProgress({
      query: repository.query,
      taskId: req.params.id,
      owner: taskOwner(req),
      state: body.blocked === true ? "blocked" : "running",
      note: body.note,
      missionId: body.missionId,
      leaseToken: body.leaseToken,
      fencingVersion: body.fencingVersion,
      now: leaseNowIso
    });
    if (!recorded.ok) return fail(res, req, clockFailureStatus(recorded.code) || bridgeFailureStatus(recorded.code) || 409, recorded.code || "task_not_running", { state: recorded.state || null, ...recoveryFields(recorded) });
    return ok(res, req, recorded, 202, "progress_recorded");
  });

  route("post", "/ax/v1/tasks/:id/renew", "tasks:write", async (req, res) => {
    const body = req.body || {};
    const renewed = await renewLease({
      query: repository.query, taskId: req.params.id, owner: taskOwner(req),
      leaseToken: body.leaseToken, fencingVersion: body.fencingVersion, leaseMs: body.leaseMs, now: leaseNowMs
    });
    if (!renewed.ok) return fail(res, req, clockFailureStatus(renewed.code) || (recoveryUnavailable(renewed) ? 503 : (renewed.code === "mission_not_found" ? 404 : 409)), renewed.code || "lease_not_held", recoveryFields(renewed));
    return ok(res, req, renewed, 200, "lease_renewed");
  });

  route("post", "/ax/v1/tasks/:id/complete", "tasks:write", async (req, res) => {
    const body = req.body || {};
    const outcome = body.outcome === "failed" ? "failed" : "completed";
    const evidence = typeof body.evidence === "string" ? body.evidence : JSON.stringify(body.evidence || {});
    // A provider-backed task has a second durable ledger. Enforce the same fail-closed contract here
    // as in the worker, so no caller reaches completion without a terminal, durable execution.
    const existing = await readTask({ query: repository.query, taskId: req.params.id });
    if (!existing.ok) return fail(res, req, 404, existing.code || "task_not_found");
    // Mission 183: completion is always token-bound under the bridge, including replay paths and
    // before any CI verifier or mission advancement runs. Missing, empty and malformed tokens fail
    // here; stale tokens are checked atomically by completeTask and again on every replay path.
    const schema = await taskBridgeSchemaState(repository.query);
    if (!schema.ok) {
      return fail(res, req, 503, "completion_outcome_uncertain", {
        state: existing.task?.state || null, uncertain: true, retryable: true, committed: null, detail: "schema_probe_unavailable"
      });
    }
    if (schema.state === "incomplete") {
      return fail(res, req, 503, "bridge_schema_incomplete", { state: existing.task?.state || null, retryable: false });
    }
    if (schema.state === "present") {
      const tokenGate = validateLeaseToken(body.leaseToken);
      // Mission 191: an explicitly supplied fencing generation must be a strict integer. Null,
      // strings, booleans, fractions and negatives are refused before any task write.
      if (Object.prototype.hasOwnProperty.call(body, "fencingVersion") &&
          (typeof body.fencingVersion !== "number" || !Number.isInteger(body.fencingVersion) || body.fencingVersion < 0)) {
        return fail(res, req, 409, "fencing_version_invalid", { state: existing.task?.state || null, retryable: false });
      }
      if (!tokenGate.ok) {
        if (existing.task.mission_id !== null && existing.task.mission_id !== undefined) {
          const mission = await taskMissionActive({ query: repository.query, missionId: existing.task.mission_id });
          if (!mission.ok && mission.code === "mission_not_found") {
            return fail(res, req, 409, "mission_not_found", { state: existing.task.state || null, retryable: false });
          }
        }
        return fail(res, req, 409, tokenGate.code, { retryable: false });
      }
    }
    // A deterministic CI task completes only on independently verified CI evidence. The worker's
    // text is ignored for this kind; only the verifier's record is stored. A bridge.probe task is
    // harmless and completes only with explicit probe evidence that reports no side effects.
    const ciCommit = ciTaskCommit(existing.task?.directive);
    const probeTask = isBridgeProbeDirective(existing.task?.directive);
    let verified = null;
    // A completed task answers a replay from its stored proof without a network call, so an outage
    // can never turn a real success into an error. The mission step still runs: a crash after the
    // delivery write leaves it behind, and a replay is the repair path.
    if ((ciCommit || probeTask) && outcome === "completed" && existing.task?.state === "completed" && existing.task?.lease_owner === taskOwner(req)) {
      // Mission 187: replay is authorized against the current execution generation, not merely a
      // completed row, matching lease owner or preserved token. Recovery fences the old generation.
      const replayProof = await verifyCompletionReplay({
        query: repository.query, taskId: req.params.id, owner: taskOwner(req), state: "completed",
        leaseToken: body.leaseToken, fencingVersion: body.fencingVersion,
        idempotencyKey: body.idempotencyKey, receipt: body.receipt, attemptNo: body.attemptNo
      });
      if (!replayProof.ok) return fail(res, req, replayProof.code === "mission_not_found" ? 409 : (bridgeFailureStatus(replayProof.code) || 409), replayProof.code, { state: existing.task?.state || null });
      if (probeTask) {
        const storedProbe = validBridgeProbeEvidence(existing.task?.evidence);
        if (!storedProbe.ok) return fail(res, req, 409, storedProbe.code, { taskId: req.params.id, retryable: false });
      }
      const advanced = await advanceParentMission({ task: existing.task, evidence: parseStoredEvidence(existing.task?.evidence), outcome: "completed" });
      if (!advanced.ok) return refuseAdvance(req, res, advanced, req.params.id);
      return ok(res, req, {
        taskId: req.params.id,
        state: "completed",
        replay: true,
        missionId: advanced.missionId || null,
        missionStatus: advanced.missionStatus || null,
        missionSkipped: advanced.skipped === true
      }, 200, "task_completed");
    }
    if (ciCommit && outcome === "completed") {
      if (typeof ciVerifier !== "function") return fail(res, req, 503, "ci_verification_unavailable");
      try {
        verified = await ciVerifier({ commit: ciCommit, taskId: req.params.id });
      } catch {
        verified = { ok: false, code: "ci_verifier_unavailable" };
      }
      if (!verified || verified.ok !== true) {
        const code = verified?.code || "ci_verification_unavailable";
        // An outage or an unfinished run is retryable. A missing, foreign, or failed run is not.
        const retryable = ["ci_verifier_unavailable", "ci_verifier_invalid_response", "ci_run_not_terminal"].includes(code);
        return fail(res, req, retryable ? 503 : 409, code, { taskId: req.params.id, retryable });
      }
      body.evidence = verified.evidence;
    }
    if (probeTask && outcome === "completed") {
      const probe = validBridgeProbeEvidence(body.evidence);
      if (!probe.ok) return fail(res, req, 409, probe.code, { taskId: req.params.id, retryable: false });
      const boundedProbe = boundedDeliveryEvidence(probe.evidence);
      if (!boundedProbe.ok) {
        return fail(res, req, 413, "delivery_evidence_too_large", {
          taskId: req.params.id, max: DELIVERY_EVIDENCE_MAX, length: boundedProbe.length, retryable: false
        });
      }
      body.evidence = boundedProbe.text;
    }
    // A delivery proof shares one bounded column with the failure reason. Normalize it to compact JSON
    // and refuse an oversized value with a clear 413, so no caller is told a proof is stored when it
    // was cut. A completed generic task is refused for the same reason; a failed reason keeps the
    // previous bounded behavior and the delivery path always sends a marked document.
    if (ciCommit) {
      const supplied = typeof body.evidence === "string" ? body.evidence : body.evidence ?? null;
      if (outcome === "failed") {
        // A failure reason is a diagnostic, not a proof. It is stored as a bounded, explicitly marked
        // document that keeps the class the gateway decided from the full reason.
        body.evidence = boundedFailureEvidence(supplied);
      } else {
        const boundedEvidence = boundedDeliveryEvidence(supplied);
        if (!boundedEvidence.ok) {
          return fail(res, req, 413, "delivery_evidence_too_large", {
            taskId: req.params.id, max: DELIVERY_EVIDENCE_MAX, length: boundedEvidence.length, retryable: false
          });
        }
        body.evidence = boundedEvidence.text;
      }
    }
    // Accept the kind with or without the `/habitat-task` prefix, because the worker parses both.
    if (isProviderAgentDirective(existing.task?.directive)) {
      if (typeof providerReconcile !== "function") {
        return fail(res, req, 409, "provider_completion_requires_worker_reconciliation");
      }
      let parsed = {};
      try { parsed = typeof body.evidence === "string" ? JSON.parse(body.evidence) : (body.evidence || {}); } catch { parsed = {}; }
      const executionId = body.executionId || parsed.executionId || null;
      let closed;
      try {
        closed = await providerReconcile({ taskId: req.params.id, outcome, executionId });
      } catch {
        closed = { ok: false, code: "execution_store_unavailable" };
      }
      if (!closed || closed.ok !== true || closed.durable !== true || closed.terminal !== true) {
        return fail(res, req, 409, closed?.code || "provider_execution_not_terminal");
      }
    }
    const completed = await completeTask({
      query: repository.query,
      taskId: req.params.id,
      owner: taskOwner(req),
      state: outcome,
      evidence: typeof body.evidence === "string" ? body.evidence : JSON.stringify(body.evidence || {}),
      missionId: body.missionId,
      leaseToken: body.leaseToken,
      fencingVersion: body.fencingVersion,
      idempotencyKey: body.idempotencyKey,
      receipt: body.receipt,
      attemptNo: body.attemptNo,
      now: leaseNowIso
    });
    if (!completed.ok) {
      if (clockFailureStatus(completed.code)) return fail(res, req, 503, completed.code);
      // Idempotent close-out: the same owner repeating the same terminal state is a replay, not an
      // error, and it never rewrites evidence or the completion time.
      const current = await readTask({ query: repository.query, taskId: req.params.id });
      if (current.ok && current.task?.state === outcome && current.task?.lease_owner === taskOwner(req)) {
        const replayProof = await verifyCompletionReplay({
          query: repository.query, taskId: req.params.id, owner: taskOwner(req), state: outcome,
          leaseToken: body.leaseToken, fencingVersion: body.fencingVersion,
          idempotencyKey: body.idempotencyKey, receipt: body.receipt, attemptNo: body.attemptNo
        });
        if (!replayProof.ok) return fail(res, req, replayProof.code === "mission_not_found" ? 409 : (bridgeFailureStatus(replayProof.code) || 409), replayProof.code, { state: current.task?.state || null });
        const advanced = (ciCommit || probeTask)
          ? await advanceParentMission({
              task: current.task,
              evidence: outcome === "failed" ? parseStoredEvidence(current.task?.last_error) : parseStoredEvidence(current.task?.evidence),
              outcome,
              failureClass: outcome === "failed" && current.task?.last_error ? deliveryFailure(current.task.last_error).class : null
            })
          : { ok: true, skipped: true };
        if (!advanced.ok) return refuseAdvance(req, res, advanced, req.params.id);
        return ok(res, req, {
          taskId: req.params.id,
          state: outcome,
          replay: true,
          missionId: advanced.missionId || null,
          missionStatus: advanced.missionStatus || null,
          missionSkipped: advanced.skipped === true
        }, 200, "task_completed");
      }
      if (completed.code === "mission_not_found") {
        return fail(res, req, 409, "mission_not_found", { state: completed.state || null, retryable: false });
      }
      return fail(res, req, bridgeFailureStatus(completed.code) || 409, completed.code || "task_not_completable", { state: completed.state || null, ...recoveryFields(completed) });
    }
    // Mission 187: mission advancement is allowed only after the authoritative repository confirms
    // the terminal transition belongs to the caller's current execution generation.
    const completionProof = await verifyCompletionReplay({
      query: repository.query, taskId: req.params.id, owner: taskOwner(req), state: outcome,
      leaseToken: body.leaseToken, fencingVersion: body.fencingVersion,
      idempotencyKey: body.idempotencyKey, receipt: body.receipt, attemptNo: body.attemptNo
    });
    if (!completionProof.ok) {
      return fail(res, req, completionProof.code === "mission_not_found" ? 409 : (bridgeFailureStatus(completionProof.code) || 409), completionProof.code, { state: completed.state || null, retryable: false });
    }
    // A completed delivery is not finished until its own mission has advanced. The advanced state is
    // part of the response, and a failure is a retryable 502: the delivery stays durable and a repeat
    // repairs the mission instead of reporting a success the mission cannot prove.
    // The class is computed from the full failure reason, not its bounded stored document. The mission
    // record keeps the reason as an object when the reason is JSON, matching the recovery path.
    const missionEvidence = outcome === "failed"
      ? parseStoredEvidence(evidence)
      : verified?.evidence || (probeTask ? parseStoredEvidence(body.evidence) : parseStoredEvidence(existing.task?.evidence));
    const advanced = (ciCommit || probeTask)
      ? await advanceParentMission({
          task: existing.task,
          evidence: missionEvidence,
          outcome,
          failureClass: outcome === "failed" ? deliveryFailure(evidence).class : null
        })
      : { ok: true, skipped: true };
    if (!advanced.ok) return refuseAdvance(req, res, advanced, req.params.id);
    return ok(res, req, {
      ...completed,
      missionId: advanced.missionId || null,
      missionStatus: advanced.missionStatus || null,
      missionSkipped: advanced.skipped === true
    }, 200, "task_completed");
  });

  route("get", "/ax/v1/tasks/:id", TASK_READ_SCOPES, async (req, res) => {
    const found = await readTask({ query: repository.query, taskId: req.params.id });
    if (!found.ok) return fail(res, req, 404, found.code || "task_not_found");
    if (!(await canReadTask(req, found.task))) return fail(res, req, 404, found.code || "task_not_found");
    return ok(res, req, redactTaskReadback(found), 200, "task_read");
  });

  // ChatGPT Actions cannot generate the gateway's timestamp/nonce headers. This dedicated
  // adapter uses the durable body idempotency claim instead; all other POST routes retain nonce checks.
  route("post", CHATGPT_SUBMIT_PATH, "missions:write", async (req, res, authenticatedClient) => {
    if (!missionRuntime) return fail(res, req, 503, "missions_not_attached");
    if (!repository || typeof repository.query !== "function") return fail(res, req, 503, "chatgpt_submission_storage_unavailable");

    const validated = validateSubmission(req.body);
    if (!validated.ok) return fail(res, req, 400, validated.code);

    const clientId = String(authenticatedClient.id);
    const { idempotencyKey, payloadHash, spec, delivery } = validated;
    // A delivery mission is completed by its delivery, not by the default agent plan: the plan is one
    // external task covering every acceptance criterion. The advancement loop never executes an
    // external task; only a verified delivery outcome closes it.
    const missionSpec = {
      ...spec,
      tasks: [{
        id: DELIVERY_MISSION_TASK_ID,
        title: "Complete the verified " + String(delivery?.kind || "external") + " delivery",
        external: true,
        criteria: (spec.acceptanceCriteria || []).map((_, index) => index)
      }]
    };
    const missionKey = "chatgpt:" + clientId + ":" + idempotencyKey;
    // The mission id is deterministic, so the task can name its mission before the mission exists.
    const predictedMissionId = typeof missionRuntime.predictedMissionId === "function"
      ? missionRuntime.predictedMissionId(missionSpec, missionKey)
      : null;
    if (!predictedMissionId) return fail(res, req, 503, "mission_id_unavailable");

    // One commit, one acceptance, across every client. The client-scoped reservation below cannot
    // prove this: two clients with different keys derive different mission ids. The claim is
    // inserted before the mission exists and never discloses another client's mission or task.
    const claimKey = acceptanceClaimKey(delivery);
    if (!claimKey) return fail(res, req, 400, "acceptance_claim_key_invalid");
    let claim;
    try {
      claim = await claimAcceptance({
        query: repository.query,
        claimKey,
        missionId: predictedMissionId,
        clientId,
        idempotencyKey,
        now: () => new Date(wallNow()).toISOString()
      });
    } catch {
      return fail(res, req, 503, "acceptance_claim_storage_unavailable");
    }
    if (!claim.ok) return fail(res, req, 503, claim.code || "acceptance_claim_unavailable");
    if (!claim.claimed && !claim.retry) {
      const existingMission = await missionRuntime.mission(claim.missionId);
      if (existingMission.ok) return fail(res, req, 409, "acceptance_claim_conflict");
      const claimedAt = Date.parse(claim.createdAt);
      const age = Number.isFinite(claimedAt) ? new Date(wallNow()).getTime() - claimedAt : 0;
      if (age < ACCEPTANCE_CLAIM_TTL_MS) {
        return fail(res, req, 409, "acceptance_claim_pending", {
          retryAfterMs: Math.max(0, ACCEPTANCE_CLAIM_TTL_MS - age)
        });
      }
      // A crash left a claim with no mission. One compare-and-set winner may recover it; the
      // previous owner's later request is refused rather than allowed to create a second mission.
      let taken;
      try {
        taken = await takeoverAcceptanceClaim({
          query: repository.query,
          claimKey,
          previousMissionId: claim.missionId,
          previousClientId: claim.clientId,
          previousCreatedAt: claim.createdAt,
          previousToken: claim.token,
          previousGeneration: claim.generation,
          missionId: predictedMissionId,
          clientId,
          idempotencyKey,
          now: () => new Date(wallNow()).toISOString()
        });
      } catch {
        return fail(res, req, 503, "acceptance_claim_storage_unavailable");
      }
      if (!taken.ok) return fail(res, req, 409, "acceptance_claim_conflict");
      // The takeover issued a new fence. Every later write in this request must present it.
      claim = { ...claim, claimed: true, retry: false, missionId: predictedMissionId, clientId, idempotencyKey, token: taken.token, generation: taken.generation };
    }

    let reservation;
    try {
      reservation = await reserveSubmission({
        query: repository.query,
        clientId,
        idempotencyKey,
        payloadHash,
        now: () => new Date(wallNow()).toISOString()
      });
    } catch {
      return fail(res, req, 503, "chatgpt_submission_storage_unavailable");
    }
    if (!reservation.ok) {
      const status = reservation.code === "idempotency_conflict" ? 409 : 503;
      return fail(res, req, status, reservation.code || "chatgpt_submission_unavailable");
    }
    if (reservation.missionId && String(reservation.missionId) !== String(predictedMissionId)) {
      return fail(res, req, 409, "mission_id_mismatch", { missionId: reservation.missionId });
    }
    // Durable intent before the mission exists. A prepared row is not claimable, so a crash cannot
    // leave accepted work with no task record, and no worker can run it before promotion.
    let prepared;
    try {
      prepared = await prepareMissionTask({
        query: repository.query,
        clientId,
        idempotencyKey,
        commit: delivery.commit,
        kind: delivery.kind,
        missionId: predictedMissionId,
        now: () => new Date(wallNow()).toISOString()
      });
    } catch {
      return fail(res, req, 503, "chatgpt_task_storage_unavailable");
    }
    if (!prepared.ok) return fail(res, req, 503, prepared.code || "chatgpt_task_not_prepared");

    let submitted = null;
    if (reservation.replay && reservation.missionId) {
      const existing = await missionRuntime.mission(reservation.missionId);
      if (existing.ok) {
        submitted = {
          ok: true,
          replay: true,
          missionId: reservation.missionId,
          mission: missionReadProjection(existing.mission),
          approvals: (existing.mission?.approvals || []).map(safeGatewayApproval)
        };
      }
    }
    // A null reservation mission id is a recoverable interruption. Intake is deterministic and
    // insert-if-absent, so concurrent/retried requests converge on the same persisted mission.
    if (!submitted) {
      submitted = await missionRuntime.intake(missionSpec, {
        submittedBy: "gateway:" + clientId,
        idempotencyKey: missionKey,
        claim: {
          claimKey,
          claimToken: claim.token,
          generation: claim.generation,
          missionId: predictedMissionId,
          clientId,
          idempotencyKey
        }
      });
    }
    if (!submitted?.ok || !submitted.missionId) {
      const code = submitted?.code || "mission_not_accepted";
      return fail(res, req, code === "acceptance_claim_lost" ? 409 : 503, code);
    }
    if (predictedMissionId && String(submitted.missionId) !== String(predictedMissionId)) {
      return fail(res, req, 409, "mission_id_mismatch", { missionId: submitted.missionId });
    }

    let attached;
    try {
      attached = await attachMission({
        query: repository.query,
        clientId,
        idempotencyKey,
        missionId: submitted.missionId
      });
    } catch {
      return fail(res, req, 503, "chatgpt_submission_storage_unavailable");
    }
    if (!attached.ok) return fail(res, req, 503, attached.code || "mission_attachment_failed");

    const canonical = await missionRuntime.mission(submitted.missionId);
    const mission = canonical.ok ? canonical.mission : submitted.mission;
    const duplicate = reservation.replay === true || submitted.replay === true;
    // Any approval that is not `approved` blocks the queue: pending, rejected, revoked or expired.
    // A non-executable mission status blocks it too, so a rejected mission can never obtain work on
    // replay. The mission stays linked to its prepared task, and the task stays unclaimable.
    const approvals = mission?.approvals || submitted.approvals || [];
    const blockedApprovals = approvals.filter(item => item.status !== "approved");
    const executableStatus = isActiveMissionStatus(mission?.status);
    if (blockedApprovals.length || !executableStatus) {
      const blocked = await blockMissionTask({
        query: repository.query,
        taskId: prepared.taskId,
        missionId: submitted.missionId,
        reason: blockedApprovals.length ? "approval_required" : "mission_not_executable",
        now: () => new Date(wallNow()).toISOString()
      });
      if (!blocked.ok) return fail(res, req, 503, blocked.code || "chatgpt_task_not_blocked", { missionId: submitted.missionId });
      return ok(res, req, {
        missionId: submitted.missionId,
        taskId: prepared.taskId,
        status: mission?.status || "planned",
        duplicate,
        approvals: approvals.map(safeGatewayApproval),
        delivery: { taskId: prepared.taskId, state: blocked.state, replay: prepared.replay === true, received: true, executed: false, verified: false }
      }, 202, "approval_required");
    }

    let task;
    try {
      task = await promoteMissionTask({
        query: repository.query,
        taskId: prepared.taskId,
        missionId: submitted.missionId,
        now: () => new Date(wallNow()).toISOString()
      });
    } catch {
      return fail(res, req, 503, "chatgpt_task_storage_unavailable", { missionId: submitted.missionId });
    }
    if (!task.ok) {
      return fail(res, req, task.code === "delivery_mission_mismatch" ? 409 : 503, task.code || "chatgpt_task_not_promoted", { missionId: submitted.missionId });
    }
    return ok(res, req, {
      missionId: submitted.missionId,
      taskId: task.taskId,
      status: mission?.status || "planned",
      duplicate,
      approvals: (mission?.approvals || submitted.approvals || []).map(safeGatewayApproval),
      delivery: { taskId: task.taskId, state: task.state, replay: task.replay === true, received: true, executed: false, verified: false }
    }, 202, duplicate ? "duplicate" : "accepted");
  }, { nonceRequired: false });

  route("post", "/ax/v1/missions/:id/decision", "missions:approve", async (req, res) => {
    if (!missionRuntime) return fail(res, req, 503, "missions_not_attached");
    if (!ownerVerifier) return fail(res, req, 503, "owner_attestation_unavailable");
    const body = req.body || {};
    const decided = await missionRuntime.approve({
      missionId: req.params.id,
      decision: body.decision,
      attestation: body.attestation,
      reason: body.reason,
      taskId: body.taskId ? String(body.taskId) : null,
      approvalId: body.approvalId ? String(body.approvalId) : null,
      by: "owner"
    });
    if (!decided.ok) {
      const status = ["owner_attestation_invalid", "owner_attestation_required", "owner_attestation_expired", "owner_attestation_replayed", "owner_attestation_key_revoked"].includes(decided.code) ? 403 : recoveryUnavailable(decided) ? 503 : 409;
      return fail(res, req, status, decided.code || "approval_failed", recoveryFields(decided));
    }
    const current = await missionRuntime.mission(req.params.id);
    const mission = current?.ok ? current.mission : decided.mission;
    return ok(res, req, {
      missionId: req.params.id,
      status: decided.status,
      missionStatus: decided.status,
      approvalId: decided.approvalId || null,
      ...(decided.replay === true ? { replay: true } : {}),
      delivery: deliveryLifecycle(mission)
    });
  });

  // Advances missions, so it requires `missions:write`. The `recovery:write` scope alone is an
  // observation scope and must not move a mission forward.
  route("post", "/ax/v1/recover", "missions:write", async (req, res) => {
    if (!missionRuntime) return fail(res, req, 503, "missions_not_attached");
    const recovered = await missionRuntime.tick();
    // Even a refused pass reports what the bounded delivery reconciliation found, so the owner can
    // tell a stranded delivery from an unrelated mission-pass failure.
    if (!recovered.ok) return fail(res, req, 503, recovered.code || "recovery_failed", { deliveryRecovery: recovered.deliveryRecovery || null });
    // A stranded delivery reconciliation is not a clean recovery success. Report the failure with the
    // durable detail; the mission itself was not reactivated by this bounded pass.
    if (recovered.deliveryRecovery && recovered.deliveryRecovery.ok === false) {
      return fail(res, req, 409, recovered.deliveryRecovery.code || "delivery_recovery_stranded", {
        recovered: recovered.recovered || 0,
        results: recovered.results || [],
        deliveryRecovery: recovered.deliveryRecovery
      });
    }
    // The bounded delivery reconciliation rides in the same report: stranded advancements and
    // reconciled permanent failures are returned here, so the owner sees what this call repaired.
    const listed = typeof missionRuntime.missions === "function"
      ? await missionRuntime.missions({ limit: 50 }).catch(() => null)
      : null;
    const missions = listed?.ok && Array.isArray(listed.missions) ? listed.missions : [];
    const delivery = {
      received: true, approvalAccepted: false, deliveryPrepared: false, deliveryDispatched: false,
      executionStarted: false, executionCompleted: false, executed: false, verified: false
    };
    for (const mission of missions) {
      const lifecycle = deliveryLifecycle(mission);
      for (const key of ["approvalAccepted", "deliveryPrepared", "deliveryDispatched", "executionStarted", "executionCompleted", "executed", "verified"]) {
        if (lifecycle[key] === true) delivery[key] = true;
      }
    }
    return ok(res, req, {
      recovered: recovered.recovered || 0,
      results: recovered.results || [],
      deliveryRecovery: recovered.deliveryRecovery || null,
      delivery
    });
  });

  /* ── workforce v1 ───────────────────────────────────────────────────────────────────────────── */

  async function missionList() {
    if (!missionRuntime) return [];
    try {
      const listed = await missionRuntime.missions({ limit: 50 });
      return listed?.ok ? listed.missions || [] : [];
    } catch { return []; }
  }

  route("get", "/ax/v1/workforce", "workforce:read", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const status = await layer.status({ missions: await missionList() });
    return ok(res, req, { workforce: status });
  });

  route("get", "/ax/v1/workforce/workers", "workforce:read", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const workers = await layer.workers({
      capability: req.query.capability || null,
      state: req.query.state || null,
      healthyOnly: String(req.query.healthy || "") === "true"
    });
    return ok(res, req, { workers, count: workers.length, generatedAt: new Date(wallNow()).toISOString() });
  });

  route("get", "/ax/v1/workforce/workers/:id", "workforce:read", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const detail = await layer.worker(req.params.id);
    if (!detail.ok) return fail(res, req, detail.code === "worker_unknown" ? 404 : 400, detail.code || "worker_unavailable");
    return ok(res, req, detail);
  });

  // Registration is owner-attested: a gateway client token alone must not create identities, and a worker
  // must never be able to register itself.
  route("post", "/ax/v1/workforce/workers", "workforce:admin", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const body = req.body || {};
    const defaultConcurrency = Number(layer.configuration?.().defaultMaxConcurrent || 1);
    const requested = Number(body.maxConcurrent);
    const concurrency = Number.isInteger(requested) && requested > 0 ? requested : defaultConcurrency;
    const authority = await ownerAuthorize(req, layer, {
      operation: "worker.register",
      workerId: String(body.id || ""),
      detail: capabilitiesFingerprint(body.capabilities) + ":" + concurrency
    });
    if (!authority.ok) return fail(res, req, authority.status, authority.code);
    const registered = await layer.registerWorker({
      id: body.id,
      label: body.label,
      specialty: body.specialty,
      adapterId: body.adapterId,
      capabilities: body.capabilities,
      maxConcurrent: concurrency,
      accepting: body.accepting,
      authorization: authority
    });
    if (!registered.ok) return fail(res, req, 400, registered.code || "worker_not_registered", { details: registered });
    return ok(res, req, { worker: registered.worker, created: registered.created === true, authorizedBy: registered.authorizedBy || null });
  });

  route("post", "/ax/v1/workforce/workers/:id/deregister", "workforce:admin", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const body = req.body || {};
    const authority = await ownerAuthorize(req, layer, { operation: "worker.revoke", workerId: req.params.id });
    if (!authority.ok) return fail(res, req, authority.status, authority.code);
    const outcome = await layer.deregisterWorker({
      id: req.params.id,
      reason: body.reason || null,
      force: body.force === true,
      authorization: authority
    });
    if (!outcome.ok) {
      const status = outcome.code === "worker_unknown" ? 404 : outcome.code === "worker_has_active_leases" ? 409 : 400;
      return fail(res, req, status, outcome.code || "worker_not_deregistered", { activeLeases: outcome.activeLeases || null });
    }
    return ok(res, req, { worker: outcome.worker, abandoned: outcome.abandoned || [], credentialsRevoked: outcome.credentialsRevoked || 0 });
  });

  /* ── worker credentials (owner-attested) ───────────────────────────────────────────────────── */

  route("get", "/ax/v1/workforce/workers/:id/credentials", "workforce:read", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const listed = await layer.workerCredentials({ workerId: req.params.id });
    if (!listed.ok) return fail(res, req, listed.code === "workforce_identity_schema_missing" ? 503 : 400, listed.code);
    return ok(res, req, { workerId: req.params.id, credentials: listed.credentials, count: listed.credentials.length });
  });

  route("post", "/ax/v1/workforce/credentials", "workforce:admin", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const body = req.body || {};
    const authority = await ownerAuthorize(req, layer, { operation: "credential.issue", workerId: String(body.workerId || "") });
    if (!authority.ok) return fail(res, req, authority.status, authority.code);
    const issued = await layer.issueCredential({
      workerId: body.workerId,
      label: body.label || null,
      scopes: body.scopes || ["worker"],
      ttlMs: body.ttlMs ?? null,
      authorization: authority
    });
    if (!issued.ok) {
      const status = issued.code === "workforce_identity_schema_missing" ? 503 : issued.code === "worker_unknown" ? 404 : 400;
      return fail(res, req, status, issued.code || "credential_not_issued");
    }
    // The secret appears in this response and nowhere else, ever.
    return ok(res, req, { workerId: body.workerId, credential: issued.credential, secret: issued.secret, secretShownOnce: true }, 201);
  });

  route("post", "/ax/v1/workforce/credentials/:id/rotate", "workforce:admin", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const body = req.body || {};
    const authority = await ownerAuthorize(req, layer, {
      operation: "credential.rotate",
      workerId: String(body.workerId || ""),
      credentialId: req.params.id
    });
    if (!authority.ok) return fail(res, req, authority.status, authority.code);
    const rotated = await layer.rotateCredential({
      credentialId: req.params.id,
      label: body.label || null,
      graceMs: body.graceMs,
      ttlMs: body.ttlMs ?? null,
      authorization: authority
    });
    if (!rotated.ok) {
      const status = rotated.code === "workforce_identity_schema_missing" ? 503 : rotated.code === "worker_credential_unknown" ? 404 : rotated.code === "owner_authorization_mismatch" ? 403 : 400;
      return fail(res, req, status, rotated.code || "credential_not_rotated", { expected: rotated.expected || null });
    }
    return ok(res, req, { credential: rotated.credential, previous: rotated.previous, secret: rotated.secret, secretShownOnce: true });
  });

  route("post", "/ax/v1/workforce/credentials/:id/revoke", "workforce:admin", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const body = req.body || {};
    const authority = await ownerAuthorize(req, layer, { operation: "credential.revoke", credentialId: req.params.id });
    if (!authority.ok) return fail(res, req, authority.status, authority.code);
    const revoked = await layer.revokeCredential({ credentialId: req.params.id, reason: body.reason || null, authorization: authority });
    if (!revoked.ok) {
      const status = revoked.code === "workforce_identity_schema_missing" ? 503 : revoked.code === "worker_credential_unknown" ? 404 : 400;
      return fail(res, req, status, revoked.code || "credential_not_revoked");
    }
    return ok(res, req, { credential: revoked.credential, idempotent: revoked.idempotent === true });
  });

  /* ── signed worker operations ──────────────────────────────────────────────────────────────── */

  workerRoute("post", "/ax/v1/workforce/workers/:id/heartbeat", "heartbeat", async (req, res, identity) => {
    const layer = leases();
    if (req.params.id !== identity.workerId) {
      return fail(res, req, 403, "worker_identity_mismatch", { authenticatedWorkerId: identity.workerId });
    }
    const body = req.body || {};
    const beat = await layer.heartbeat({ id: identity.workerId, state: body.state || null, detail: body.detail || null });
    if (!beat.ok) {
      const status = beat.code === "worker_unknown" ? 404 : beat.code === "worker_deregistered" ? 409 : 400;
      return fail(res, req, status, beat.code || "heartbeat_refused");
    }
    return ok(res, req, { workerId: identity.workerId, credentialId: identity.credentialId, worker: beat.worker, health: beat.health });
  });

  workerRoute("post", "/ax/v1/workforce/leases/acquire", "lease.acquire", async (req, res, identity) => {
    const layer = leases();
    const body = req.body || {};
    const claimed = await layer.acquire({
      missionId: body.missionId,
      taskId: body.taskId,
      workerId: identity.workerId,
      requires: body.requires || [],
      ttlMs: body.ttlMs,
      attempt: body.attempt
    });
    if (!claimed.ok) return fail(res, req, leaseRefusal(claimed.code, 400), claimed.code || "lease_not_acquired", { holder: claimed.holder || null, health: claimed.health || null });
    return ok(res, req, { workerId: identity.workerId, credentialId: identity.credentialId, ...claimed });
  });

  workerRoute("post", "/ax/v1/workforce/leases/:leaseId/renew", "lease.renew", async (req, res, identity) => {
    const layer = leases();
    const body = req.body || {};
    const renewed = await layer.renew({ leaseId: req.params.leaseId, workerId: identity.workerId, ttlMs: body.ttlMs, attempt: body.attempt ?? null });
    if (!renewed.ok) return fail(res, req, leaseRefusal(renewed.code, 400), renewed.code || "lease_not_renewed");
    return ok(res, req, { workerId: identity.workerId, credentialId: identity.credentialId, ...renewed });
  });

  workerRoute("post", "/ax/v1/workforce/leases/:leaseId/release", "lease.release", async (req, res, identity) => {
    const layer = leases();
    const body = req.body || {};
    const released = await layer.release({ leaseId: req.params.leaseId, workerId: identity.workerId, state: body.state || "released", reason: body.reason || null });
    if (!released.ok) return fail(res, req, leaseRefusal(released.code, 400), released.code || "lease_not_released");
    return ok(res, req, { workerId: identity.workerId, credentialId: identity.credentialId, ...released });
  });

  /* ── uncertain operations, recovery queue, reassignment history ──────────────────────────── */

  route("get", "/ax/v1/workforce/uncertain", "workforce:read", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const items = await layer.uncertainOperations({
      missionId: req.query.missionId || null,
      limit: Math.min(200, Number(req.query.limit) || 50)
    });
    return ok(res, req, { uncertain: items, count: items.length });
  });

  route("get", "/ax/v1/workforce/uncertain/:key", "workforce:read", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const inspected = await layer.inspectUncertain({ idempotencyKey: req.params.key });
    if (!inspected.ok) return fail(res, req, inspected.code === "execution_missing" ? 404 : 400, inspected.code || "execution_unavailable");
    return ok(res, req, inspected);
  });

  route("post", "/ax/v1/workforce/uncertain/:key/reconcile", "workforce:admin", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const body = req.body || {};
    const verdict = String(body.verdict || "unknown");
    const authority = await ownerAuthorize(req, layer, {
      operation: "reconcile",
      credentialId: req.params.key,
      detail: verdict
    });
    if (!authority.ok) return fail(res, req, authority.status, authority.code);
    const reconciled = await layer.reconcileUncertain({
      idempotencyKey: req.params.key,
      verdict,
      proof: body.proof || null,
      providerReference: body.providerReference || null,
      provider: body.provider || null,
      by: authority.by,
      authorization: authority
    });
    if (!reconciled.ok) {
      const status = reconciled.code === "execution_missing" ? 404
        : reconciled.code === "reconciliation_proof_required" ? 422
        : ["execution_not_uncertain", "reconciliation_verdict_invalid"].includes(reconciled.code) ? 409
        : reconciled.code === "workforce_identity_schema_missing" ? 503
        : 400;
      return fail(res, req, status, reconciled.code || "reconciliation_refused", { execution: reconciled.execution || null });
    }
    return ok(res, req, reconciled);
  });

  route("get", "/ax/v1/workforce/recovery/queue", "workforce:read", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const queue = await layer.recoveryQueue({ limit: Math.min(200, Number(req.query.limit) || 100) });
    return ok(res, req, queue);
  });

  route("get", "/ax/v1/workforce/reassignments", "workforce:read", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const listed = await layer.reassignments({
      missionId: req.query.missionId || null,
      limit: Math.min(200, Number(req.query.limit) || 100)
    });
    return ok(res, req, listed);
  });

  route("get", "/ax/v1/workforce/missions", "workforce:read", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const tracked = await missionList();
    const status = await layer.status({ missions: tracked });
    const failed = tracked
      .filter((mission) => ["failed", "verification_failed"].includes(mission.status))
      .map(summarizeMission);
    return ok(res, req, {
      failed: { count: failed.length, items: failed },
      stalled: { count: status.missions.stalled, items: status.missions.items }
    });
  });

  route("get", "/ax/v1/workforce/assignments", "workforce:read", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const status = await layer.status({ missions: await missionList() });
    return ok(res, req, { assignments: status.activeAssignments.items, count: status.activeAssignments.count });
  });

  route("get", "/ax/v1/workforce/health", "workforce:read", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const status = await layer.status({ missions: await missionList() });
    return ok(res, req, {
      health: status.health,
      workers: { byHealth: status.workers.byHealth, stalled: status.workers.stalled, accepting: status.workers.accepting },
      heartbeat: status.workers.health.map((entry) => ({
        workerId: entry.workerId,
        status: entry.health.status,
        heartbeatAgeMs: entry.health.heartbeatAgeMs,
        lastHeartbeatAt: entry.health.heartbeatAgeMs === null ? null : new Date(wallNow() - entry.health.heartbeatAgeMs).toISOString()
      }))
    });
  });

  route("get", "/ax/v1/workforce/recovery", "workforce:read", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const events = await layer.recoveryHistory({
      missionId: req.query.missionId || null,
      kind: req.query.kind || null,
      limit: Math.min(200, Number(req.query.limit) || 50)
    });
    return ok(res, req, { events, count: events.length });
  });

  route("get", "/ax/v1/workforce/missions/:id", "workforce:read", async (req, res) => {
    const layer = leases();
    if (!layer) return fail(res, req, 503, "workforce_leases_not_attached");
    const linked = await layer.missionWorkers({ missionId: req.params.id });
    if (!linked.ok) return fail(res, req, 400, linked.code || "mission_id_invalid");
    return ok(res, req, linked);
  });

  // ── Ax Browser ───────────────────────────────────────────────────────────────────────────────
  // Independent server-side browser behind the same auth, scopes and audit as everything else. It is
  // read-only by default; submitting, sending, purchasing or publishing parks the action until the
  // owner signs an attestation for that exact action id.
  const browserReady = (res, req) => {
    if (browser) return true;
    fail(res, req, 503, "browser_not_attached");
    return false;
  };
  const browserResult = (res, req, result) => {
    if (!result) return fail(res, req, 503, "browser_unavailable");
    if (result.ok === false) {
      return fail(res, req, result.status || 500, result.code || "browser_failed", result.host ? { host: result.host } : {});
    }
    return ok(res, req, result);
  };

  route("get", "/ax/v1/browser", "browser:read", async (req, res) => {
    if (!browserReady(res, req)) return;
    return ok(res, req, await browser.status());
  });

  route("get", "/ax/v1/browser/history", "browser:read", async (req, res) => {
    if (!browserReady(res, req)) return;
    return ok(res, req, await browser.history({
      sessionId: req.query.sessionId ? String(req.query.sessionId) : null,
      clientId: req.axClient?.id || null,
      limit: Math.min(100, Number(req.query.limit) || 50)
    }));
  });

  route("get", "/ax/v1/browser/sessions/:id", "browser:read", async (req, res) => {
    if (!browserReady(res, req)) return;
    const view = await browser.observations({ sessionId: req.params.id, limit: 20 });
    if (!view.available) return fail(res, req, 503, "browser_storage_unavailable");
    if (!view.sessions.length) return fail(res, req, 404, "browser_session_unknown");
    return ok(res, req, view);
  });

  route("post", "/ax/v1/browser/sessions", "browser:operate", async (req, res) => {
    if (!browserReady(res, req)) return;
    const body = req.body || {};
    return browserResult(res, req, await browser.createSession({
      clientId: req.axClient?.id || null,
      viewport: body.viewport || "desktop",
      policy: { allowlist: body.allowlist, readOnly: true }
    }));
  });

  route("post", "/ax/v1/browser/sessions/:id/navigate", "browser:operate", async (req, res) => {
    if (!browserReady(res, req)) return;
    return browserResult(res, req, await browser.navigate({
      sessionId: req.params.id,
      clientId: req.axClient?.id || null,
      url: req.body?.url
    }));
  });

  route("post", "/ax/v1/browser/sessions/:id/act", "browser:operate", async (req, res) => {
    if (!browserReady(res, req)) return;
    const body = req.body || {};
    return browserResult(res, req, await browser.act({
      sessionId: req.params.id,
      clientId: req.axClient?.id || null,
      kind: body.kind,
      selector: body.selector || null,
      text: body.text ?? null,
      y: body.y ?? null,
      consequential: body.consequential === true,
      by: "gateway:" + (req.axClient?.id || "unknown")
    }));
  });

  route("post", "/ax/v1/browser/sessions/:id/capture", "browser:operate", async (req, res) => {
    if (!browserReady(res, req)) return;
    const kind = String(req.body?.kind || "screenshot");
    if (!["screenshot", "snapshot"].includes(kind)) return fail(res, req, 400, "browser_capture_kind_invalid");
    return browserResult(res, req, await browser.capture({
      sessionId: req.params.id,
      clientId: req.axClient?.id || null,
      kind
    }));
  });

  route("get", "/ax/v1/browser/captures/:captureId/screenshot", "browser:read", async (req, res) => {
    if (!browserReady(res, req)) return;
    const found = await browser.getCapture({ captureId: req.params.captureId });
    if (!found.ok) return fail(res, req, found.status || 404, found.code || "browser_capture_unknown");
    if (!found.capture.dataBase64) return fail(res, req, 404, "browser_capture_not_image");
    const data = Buffer.from(found.capture.dataBase64, "base64");
    audit(req, { clientId: req.axClient?.id || null, status: 200, outcome: "browser_capture", detail: { captureId: found.capture.id } });
    res.setHeader("content-type", found.capture.mime || "image/png");
    res.setHeader("content-length", String(data.length));
    res.setHeader("cache-control", "private, max-age=30");
    res.setHeader("x-content-type-options", "nosniff");
    return res.end(data);
  });

  route("post", "/ax/v1/browser/actions/:id/approve", "browser:action", async (req, res) => {
    if (!browserReady(res, req)) return;
    return browserResult(res, req, await browser.approveAction({
      approvalId: req.params.id,
      attestation: req.body?.attestation,
      by: "owner",
      verifier: ownerVerifier
    }));
  });

  route("post", "/ax/v1/browser/sessions/:id/close", "browser:operate", async (req, res) => {
    if (!browserReady(res, req)) return;
    return browserResult(res, req, await browser.closeSession({
      sessionId: req.params.id,
      clientId: req.axClient?.id || null
    }));
  });

  // ── Shared Vision ─────────────────────────────────────────────────────────────────────────────
  // Read-only: these handlers can read files and one public health endpoint. There is no route here
  // that writes, sends, publishes, purchases or contacts anyone.
  // ── Cockpit ───────────────────────────────────────────────────────────────────────────────────
  // Provider-neutral AI consultation, durable working sessions and supervision. Storage-backed: a
  // deployment without migration 0021 answers 503 instead of inventing state. No route here spends
  // money on its own; a consultation needs a configured provider and the emergency stop refuses new
  // work while it is active.
  const cockpitResult = (res, req, result, success = 200, outcome = "cockpit") => {
    if (!result || result.ok === false) {
      const detail = result || {};
      return fail(res, req, detail.status || 503, detail.code || "cockpit_unavailable", {
        ...(detail.consultId ? { consultId: detail.consultId } : {}),
        ...(detail.provider ? { provider: detail.provider } : {}),
        ...(detail.detail ? detail.detail : {})
      });
    }
    const { ok: _ok, ...body } = result;
    return ok(res, req, body, success, outcome);
  };
  const cockpitReady = (res, req, service) => {
    if (service) return true;
    fail(res, req, 503, "cockpit_not_configured");
    return false;
  };
  const sessionIdOf = req => String(req.body?.sessionId || req.query?.sessionId || "").trim() || null;

  route("get", "/ax/v1/cockpit", "cockpit:read", async (req, res) => {
    if (!cockpitReady(res, req, cockpit)) return;
    const [provider, supervision, sessions] = await Promise.all([
      cockpit.consults ? cockpit.consults.status() : null,
      cockpit.supervisor ? await cockpit.supervisor.status() : null,
      cockpit.repository ? await cockpit.repository.listSessions({ limit: 5 }) : []
    ]);
    return ok(res, req, {
      cockpit: {
        ai: provider,
        supervision,
        sessions,
        browser: browser ? { attached: true, enabled: browser.enabled } : { attached: false, enabled: false },
        missions: Boolean(missionRuntime),
        workforce: Boolean(workforceV1?.())
      },
      generatedAt: new Date(wallNow()).toISOString()
    });
  });

  route("post", "/ax/v1/consult", "cockpit:write", async (req, res) => {
    if (!cockpitReady(res, req, cockpit?.consults)) return;
    const submitted = await cockpit.consults.submit({
      clientId: req.axClient?.id || null,
      kind: req.body?.kind,
      prompt: req.body?.prompt,
      context: req.body?.context || {},
      origin: req.body?.origin || "ax",
      depth: req.body?.depth ?? 0,
      lineage: req.body?.lineage || [],
      sessionId: req.body?.sessionId || null
    });
    if (submitted.ok) return cockpitResult(res, req, submitted, 202, "consult_queued");
    return cockpitResult(res, req, submitted);
  });

  route("get", "/ax/v1/consults", "cockpit:read", async (req, res) => {
    if (!cockpitReady(res, req, cockpit?.consults)) return;
    return cockpitResult(res, req, await cockpit.consults.list({
      clientId: req.query.clientId ? String(req.query.clientId) : null,
      status: req.query.status ? String(req.query.status) : null,
      limit: Math.min(100, Number(req.query.limit) || 20)
    }));
  });

  route("get", "/ax/v1/consults/:id", "cockpit:read", async (req, res) => {
    if (!cockpitReady(res, req, cockpit?.consults)) return;
    return cockpitResult(res, req, await cockpit.consults.get(req.params.id));
  });

  route("post", "/ax/v1/session", "cockpit:write", async (req, res) => {
    if (!cockpitReady(res, req, cockpit?.sessions)) return;
    return cockpitResult(res, req, await cockpit.sessions.ensure({
      sessionId: sessionIdOf(req),
      title: req.body?.title,
      project: req.body?.project,
      actor: req.body?.actor || "ax"
    }));
  });

  route("get", "/ax/v1/session", "cockpit:read", async (req, res) => {
    if (!cockpitReady(res, req, cockpit?.sessions)) return;
    const sessionId = sessionIdOf(req);
    if (!sessionId) return fail(res, req, 400, "session_id_required");
    return cockpitResult(res, req, await cockpit.sessions.latest({ sessionId }));
  });

  route("get", "/ax/v1/session/history", "cockpit:read", async (req, res) => {
    if (!cockpitReady(res, req, cockpit?.sessions)) return;
    const sessionId = sessionIdOf(req);
    if (!sessionId) return fail(res, req, 400, "session_id_required");
    return cockpitResult(res, req, await cockpit.sessions.history({ sessionId, limit: Math.min(200, Number(req.query.limit) || 100) }));
  });

  route("post", "/ax/v1/session/checkpoints", "cockpit:write", async (req, res) => {
    if (!cockpitReady(res, req, cockpit?.sessions)) return;
    const sessionId = sessionIdOf(req);
    if (!sessionId) return fail(res, req, 400, "session_id_required");
    return cockpitResult(res, req, await cockpit.sessions.checkpoint({
      sessionId,
      actor: req.body?.actor || "ax",
      kind: req.body?.kind || "manual",
      status: req.body?.status || "active",
      summary: req.body?.summary,
      project: req.body?.project,
      priorities: req.body?.priorities || [],
      activeTasks: req.body?.activeTasks || [],
      blockers: req.body?.blockers || [],
      pendingApprovals: req.body?.pendingApprovals || [],
      verifiedFacts: req.body?.verifiedFacts || [],
      assumptions: req.body?.assumptions || [],
      decisions: req.body?.decisions || [],
      recentCommunications: req.body?.recentCommunications || [],
      lastSyncAt: req.body?.lastSyncAt || null
    }), 201, "session_checkpoint");
  });

  route("post", "/ax/v1/session/decisions", "cockpit:write", async (req, res) => {
    if (!cockpitReady(res, req, cockpit?.sessions)) return;
    const sessionId = sessionIdOf(req);
    if (!sessionId) return fail(res, req, 400, "session_id_required");
    return cockpitResult(res, req, await cockpit.sessions.addDecision({
      sessionId,
      actor: req.body?.actor || "ax",
      decision: req.body?.decision,
      rationale: req.body?.rationale || null,
      supersedes: req.body?.supersedes || null
    }), 201, "session_decision");
  });

  route("post", "/ax/v1/session/facts", "cockpit:write", async (req, res) => {
    if (!cockpitReady(res, req, cockpit?.sessions)) return;
    const sessionId = sessionIdOf(req);
    if (!sessionId) return fail(res, req, 400, "session_id_required");
    return cockpitResult(res, req, await cockpit.sessions.addFact({
      sessionId,
      actor: req.body?.actor || "ax",
      statement: req.body?.statement,
      verified: req.body?.verified === true,
      source: req.body?.source || null
    }), 201, "session_fact");
  });

  route("get", "/ax/v1/supervisor", "cockpit:read", async (req, res) => {
    if (!cockpitReady(res, req, cockpit?.supervisor)) return;
    return cockpitResult(res, req, await cockpit.supervisor.status());
  });

  route("post", "/ax/v1/supervisor/scan", "cockpit:operate", async (req, res) => {
    if (!cockpitReady(res, req, cockpit?.supervisor)) return;
    return cockpitResult(res, req, await cockpit.supervisor.scan({ actor: "ax:" + (req.axClient?.id || "client") }));
  });

  route("get", "/ax/v1/supervisor/incidents", "cockpit:read", async (req, res) => {
    if (!cockpitReady(res, req, cockpit?.supervisor)) return;
    return cockpitResult(res, req, await cockpit.supervisor.incidents({
      status: req.query.status === "all" ? null : String(req.query.status || "open"),
      limit: Math.min(200, Number(req.query.limit) || 50)
    }));
  });

  route("post", "/ax/v1/supervisor/stop", "cockpit:operate", async (req, res) => {
    if (!cockpitReady(res, req, cockpit?.supervisor)) return;
    const by = "owner:" + (req.body?.by || "gateway");
    const result = req.body?.stopped === false
      ? await cockpit.supervisor.resume({ by, reason: req.body?.reason || null })
      : await cockpit.supervisor.stop({ by, reason: req.body?.reason || "Owner activated the emergency stop" });
    return cockpitResult(res, req, result, 200, req.body?.stopped === false ? "supervisor_resumed" : "supervisor_stopped");
  });

  const visionReady = (res, req) => {
    if (vision) return true;
    fail(res, req, 503, "vision_not_configured");
    return false;
  };

  // ── Opportunity pipeline ──────────────────────────────────────────────────────────────────────
  // Durable revenue research: evidence, recomputed economics and the approval a record still needs.
  // No route here contacts a customer, purchases anything or publishes.
  const pipelineResult = (res, req, result, success = 200, outcome = "opportunity") => {
    if (!result || result.ok === false) {
      const detail = result || {};
      return fail(res, req, detail.status || 503, detail.code || "opportunity_unavailable", detail.detail || {});
    }
    const { ok: _ok, ...body } = result;
    return ok(res, req, body, success, outcome);
  };
  const pipelineReady = (res, req) => {
    if (pipeline) return true;
    fail(res, req, 503, "pipeline_not_configured");
    return false;
  };
  // Attribution is decided by the token, not by the body: only a token holding pipeline:approve may
  // act as the owner, so naming yourself "owner" in the payload cannot approve anything.
  const pipelineActor = req => {
    const requested = String(req.body?.actor || "").trim();
    if (req.axClient?.scopes?.includes("pipeline:approve")) return requested || "owner:gateway";
    return requested && !requested.startsWith("owner") ? requested : "ax";
  };

  route("get", "/ax/v1/opportunities", "pipeline:read", async (req, res) => {
    if (!pipelineReady(res, req)) return;
    return pipelineResult(res, req, await pipeline.list({
      status: req.query.status ? String(req.query.status) : null,
      kind: req.query.kind ? String(req.query.kind) : null,
      limit: Math.min(200, Number(req.query.limit) || 50)
    }));
  });

  route("get", "/ax/v1/opportunities/summary", "pipeline:read", async (req, res) => {
    if (!pipelineReady(res, req)) return;
    return pipelineResult(res, req, await pipeline.summary());
  });

  route("post", "/ax/v1/opportunities", "pipeline:write", async (req, res) => {
    if (!pipelineReady(res, req)) return;
    return pipelineResult(res, req, await pipeline.create({
      kind: req.body?.kind,
      title: req.body?.title,
      source: req.body?.source,
      sourceUrl: req.body?.sourceUrl || null,
      evidence: req.body?.evidence || [],
      economics: req.body?.economics || {},
      confidence: req.body?.confidence ?? null,
      nextAction: req.body?.nextAction || null,
      approvalRequired: req.body?.approvalRequired ?? true,
      dedupeKey: req.body?.dedupeKey || null,
      actor: pipelineActor(req)
    }), 201, "opportunity_created");
  });

  route("get", "/ax/v1/opportunities/:id", "pipeline:read", async (req, res) => {
    if (!pipelineReady(res, req)) return;
    return pipelineResult(res, req, await pipeline.get(req.params.id));
  });

  route("post", "/ax/v1/opportunities/:id/status", "pipeline:write", async (req, res) => {
    if (!pipelineReady(res, req)) return;
    return pipelineResult(res, req, await pipeline.setStatus(req.params.id, String(req.body?.status || ""), {
      actor: pipelineActor(req),
      note: req.body?.note || null
    }), 200, "opportunity_status");
  });

  route("get", "/ax/v1/vision", "vision:read", async (req, res) => {
    if (!visionReady(res, req)) return;
    const includeHealth = String(req.query.health || "true").toLowerCase() !== "false";
    return ok(res, req, await vision.summary({ includeHealth }));
  });

  route("get", "/ax/v1/vision/demos", "vision:read", async (req, res) => {
    if (!visionReady(res, req)) return;
    const data = await vision.demos();
    return ok(res, req, data);
  });

  route("get", "/ax/v1/vision/demos/:id", "vision:read", async (req, res) => {
    if (!visionReady(res, req)) return;
    const found = await vision.demo(req.params.id);
    if (!found.ok) return fail(res, req, found.status, found.code);
    return ok(res, req, { capturedAt: found.capturedAt, engine: found.engine, demo: found.demo });
  });

  route("get", "/ax/v1/vision/demos/:id/screenshot", "vision:read", async (req, res) => {
    if (!visionReady(res, req)) return;
    const shot = await vision.screenshotData(req.params.id);
    if (!shot) return fail(res, req, 404, "vision_screenshot_unknown");
    audit(req, { clientId: req.axClient?.id || null, status: 200, outcome: "vision_screenshot", detail: { demoId: req.params.id } });
    res.setHeader("content-type", "image/png");
    res.setHeader("content-length", String(shot.data.length));
    res.setHeader("cache-control", "private, max-age=60");
    res.setHeader("x-content-type-options", "nosniff");
    // Sent as a buffer rather than res.sendFile: the evidence directory can sit under a dot-directory,
    // which Express's static sender deliberately refuses.
    return res.end(shot.data);
  });

  route("get", "/ax/v1/vision/leads", "vision:read", async (req, res) => {
    if (!visionReady(res, req)) return;
    return ok(res, req, await vision.leads());
  });

  route("get", "/ax/v1/vision/proposals", "vision:read", async (req, res) => {
    if (!visionReady(res, req)) return;
    return ok(res, req, await vision.proposals());
  });

  route("get", "/ax/v1/vision/proposals/:slug", "vision:read", async (req, res) => {
    if (!visionReady(res, req)) return;
    const found = await vision.proposal(req.params.slug);
    if (!found.ok) return fail(res, req, found.status, found.code);
    return ok(res, req, { slug: found.slug, markdown: found.markdown });
  });

  route("get", "/ax/v1/vision/health", "vision:read", async (req, res) => {
    if (!visionReady(res, req)) return;
    return ok(res, req, await vision.health());
  });

  // Browser observations through Shared Vision: sessions, captures and history, never a cookie jar.
  route("get", "/ax/v1/vision/browser", "vision:read", async (req, res) => {
    if (!visionReady(res, req)) return;
    const view = await vision.browser({
      sessionId: req.query.sessionId ? String(req.query.sessionId) : null,
      limit: Math.min(50, Number(req.query.limit) || 20)
    });
    return ok(res, req, view);
  });

  route("get", "/ax/v1/audit", "status:read", async (req, res) => {
    const entries = await repository.listAudit({ limit: Math.min(200, Number(req.query.limit) || 50) });
    return ok(res, req, { entries, count: entries.length });
  });

  app.get(CHATGPT_SPEC_PATH, (_req, res) => {
    if (!enabled) return res.status(503).json({ ok: false, code: "gateway_disabled", requestId: requestId() });
    res.setHeader("cache-control", "public, max-age=300");
    return res.json(chatgptOpenApi(OPENAPI));
  });

  app.get("/ax/v1/openapi.json", (_req, res) => {
    // The schema is not secret, but a disabled gateway does not advertise itself either.
    if (!enabled) return res.status(503).json({ ok: false, code: "gateway_disabled", requestId: requestId() });
    res.setHeader("cache-control", "public, max-age=300");
    return res.json(OPENAPI);
  });

  return Object.freeze({
    enabled,
    scopes: GATEWAY_SCOPES,
    migration: GATEWAY_MIGRATION
  });
}

/** Minimal, real OpenAPI 3.1 description that ChatGPT Actions can import. */
const ERROR_SCHEMA = { type: "object", required: ["ok", "code"], properties: { ok: { type: "boolean" }, code: { type: "string" }, requestId: { type: ["string", "null"] } } };
const MISSION_SUBMISSION_SCHEMA = { type: "object", required: ["objective", "acceptanceCriteria"], additionalProperties: false, properties: { project: { type: "string" }, objective: { type: "string", maxLength: 2000 }, acceptanceCriteria: { type: "array", minItems: 1, items: { type: "string" } }, requirements: { type: "array", items: { type: "string" } }, constraints: { type: "array", items: { type: "string" } }, risks: { type: "array", items: { type: "string" } }, tasks: { type: "array", items: { type: "object" } } } };
const OK_ENVELOPE = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" }, requestId: { type: "string" } } };

function jsonResponse(description, schema, extra = {}) {
  return { description, content: { "application/json": { schema: schema || { ...OK_ENVELOPE, additionalProperties: true } } }, ...extra };
}

function errorResponses(statuses = {}) {
  const base = { 400: "Bad request", 401: "Unauthorized", 403: "Scope or attestation refused", 409: "Replay or conflict", 423: "Emergency stop active", 429: "Rate limited", 502: "Provider or signal collection failed", 503: "Disabled or storage unavailable" };
  return Object.fromEntries(Object.keys(statuses).map(code => [code, jsonResponse(base[code] || "Error", ERROR_SCHEMA)]));
}

export const OPENAPI = Object.freeze({
  openapi: "3.1.0",
  info: {
    title: "Ax ↔ Habitat Gateway",
    version: "1.0.0",
    summary: "Scoped, authenticated access to Habitat.",
    description: "Read status, mission results and heartbeat events; submit missions, decide approvals with an owner attestation, and run bounded recovery. Disabled unless HABITAT_GATEWAY_ENABLED=true. Every POST requires x-ax-timestamp and x-ax-nonce. A 202 means received, not executed; a completed mission is verified only when its detail reports verification evidence."
  },
  servers: [{ url: "/", description: "Set this to the public HTTPS origin of the Habitat gateway before importing into ChatGPT." }],
  tags: [{ name: "status" }, { name: "missions" }, { name: "tasks" }, { name: "workforce" }, { name: "heartbeat" }, { name: "audit" }, { name: "vision" }, { name: "browser" }, { name: "cockpit" }],
  components: {
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "axg_<client>_<secret>", description: "Dedicated integration token, shown once, stored hashed, revocable." },
      workerCredential: { type: "apiKey", in: "header", name: "x-ax-worker-credential", description: "axw_<credentialId>_<secret>. Each request is HMAC-signed over worker, credential, operation, nonce, timestamp and body hash, and carries a single-use nonce." }
    },
    parameters: {
      nonce: { name: "x-ax-nonce", in: "header", required: true, description: "16-128 chars, single use within the timestamp window.", schema: { type: "string", pattern: "^[A-Za-z0-9_-]{16,128}$" } },
      workerSignature: { name: "x-ax-signature", in: "header", required: true, description: "HMAC-SHA256 of the canonical worker statement, base64url, prefixed v1,", schema: { type: "string" } },
      ownerAttestation: { name: "attestation", in: "body", required: true, description: "Owner HMAC over the exact workforce statement being mutated." },
      timestamp: { name: "x-ax-timestamp", in: "header", required: true, description: "Epoch milliseconds, within five minutes.", schema: { type: "integer" } },
      idempotency: { name: "Idempotency-Key", in: "header", required: false, description: "Same key returns the same mission; duplicate:true.", schema: { type: "string" } },
      missionId: { name: "id", in: "path", required: true, schema: { type: "string" } }
    },
    schemas: { Error: ERROR_SCHEMA, MissionSubmission: MISSION_SUBMISSION_SCHEMA, OkEnvelope: OK_ENVELOPE }
  },
  security: [{ bearerAuth: [] }],
  paths: {
    "/ax/v1/browser": { get: { tags: ["browser"], operationId: "getBrowserStatus", summary: "Ax Browser status: flag, engine, sessions, allowlist and latest capture", responses: { 200: jsonResponse("Browser status", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 403: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/browser/history": { get: { tags: ["browser"], operationId: "listBrowserHistory", summary: "Audited browser actions (navigation, clicks, parked approvals, refusals)", parameters: [{ name: "sessionId", in: "query", required: false, schema: { type: "string" } }, { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 100 } }], responses: { 200: jsonResponse("Browser history", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 403: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/browser/sessions/{id}": { get: { tags: ["browser"], operationId: "getBrowserSession", summary: "One session with its captures and recent actions", parameters: [{ $ref: "#/components/parameters/missionId" }], responses: { 200: jsonResponse("Browser session", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 403: 1, 404: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/browser/sessions": { post: { tags: ["browser"], operationId: "createBrowserSession", summary: "Open an isolated browser session (desktop or mobile viewport, read-only)", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { viewport: { type: "string", enum: ["desktop", "mobile"] }, allowlist: { type: "array", items: { type: "string" } } } } } } }, responses: { 200: jsonResponse("Session created", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 409: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/browser/sessions/{id}/navigate": { post: { tags: ["browser"], operationId: "navigateBrowserSession", summary: "Navigate a session (domain allowlist and SSRF guard enforced)", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, { $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["url"], properties: { url: { type: "string" } } } } } }, responses: { 200: jsonResponse("Observation", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 409: 1, 429: 1, 502: 1, 503: 1 }) } } },
    "/ax/v1/browser/sessions/{id}/act": { post: { tags: ["browser"], operationId: "actInBrowserSession", summary: "Click, type, scroll or read; submit/send/purchase/publish are parked for owner approval", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, { $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["kind"], properties: { kind: { type: "string", enum: ["click", "type", "scroll", "read", "snapshot", "submit", "send", "purchase", "publish"] }, selector: { type: "string" }, text: { type: "string" }, y: { type: "integer" }, consequential: { type: "boolean" } } } } } }, responses: { 200: jsonResponse("Observation or parked approval", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 409: 1, 429: 1, 502: 1, 503: 1 }) } } },
    "/ax/v1/browser/sessions/{id}/capture": { post: { tags: ["browser"], operationId: "captureBrowserSession", summary: "Store a screenshot or DOM snapshot (redacted, bounded to 1.5 MB, 24 h retention)", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, { $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { kind: { type: "string", enum: ["screenshot", "snapshot"] } } } } } }, responses: { 200: jsonResponse("Capture stored", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 409: 1, 429: 1, 502: 1, 503: 1 }) } } },
    "/ax/v1/browser/captures/{captureId}/screenshot": { get: { tags: ["browser"], operationId: "getBrowserScreenshot", summary: "The stored PNG for a capture", parameters: [{ name: "captureId", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "PNG screenshot", content: { "image/png": { schema: { type: "string", format: "binary" } } } }, ...errorResponses({ 401: 1, 403: 1, 404: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/browser/actions/{id}/approve": { post: { tags: ["browser"], operationId: "approveBrowserAction", summary: "Approve one parked consequential action with a signed owner attestation", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, { $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["attestation"], properties: { attestation: { type: "object" } } } } } }, responses: { 200: jsonResponse("Approved and executed", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 409: 1, 429: 1, 502: 1, 503: 1 }) } } },
    "/ax/v1/browser/sessions/{id}/close": { post: { tags: ["browser"], operationId: "closeBrowserSession", summary: "Close a session and release its Chromium context", parameters: [{ $ref: "#/components/parameters/missionId" }, { $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], responses: { 200: jsonResponse("Session closed", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 403: 1, 404: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/vision/browser": { get: { tags: ["vision", "browser"], operationId: "getVisionBrowser", summary: "Browser sessions, captures and history as a Shared Vision observation", parameters: [{ name: "sessionId", in: "query", required: false, schema: { type: "string" } }], responses: { 200: jsonResponse("Browser observations", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 403: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/vision": { get: { tags: ["vision"], operationId: "getSharedVision", summary: "Read-only Shared Vision summary: demo evidence, staging health, lead and proposal counts, and the no-write policy", parameters: [{ name: "health", in: "query", required: false, description: "Set to false to skip the staging health probe.", schema: { type: "string", enum: ["true", "false"] } }], responses: { 200: jsonResponse("Vision summary", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 403: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/vision/demos": { get: { tags: ["vision"], operationId: "listVisionDemos", summary: "Every inspected demo with its HTTP status, DOM summary, browser console errors, network failures and screenshot metadata", responses: { 200: jsonResponse("Demos", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 403: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/vision/demos/{id}": { get: { tags: ["vision"], operationId: "getVisionDemo", summary: "One demo with its full page snapshot", parameters: [{ $ref: "#/components/parameters/missionId" }], responses: { 200: jsonResponse("Demo", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 403: 1, 404: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/vision/demos/{id}/screenshot": { get: { tags: ["vision"], operationId: "getVisionScreenshot", summary: "The captured PNG screenshot of one demo", parameters: [{ $ref: "#/components/parameters/missionId" }], responses: { 200: { description: "PNG screenshot", content: { "image/png": { schema: { type: "string", format: "binary" } } } }, ...errorResponses({ 401: 1, 403: 1, 404: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/vision/leads": { get: { tags: ["vision"], operationId: "listVisionLeads", summary: "Confirmed lead registry (served only when the owner configures a private data directory; no contact details)", responses: { 200: jsonResponse("Leads", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 403: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/vision/proposals": { get: { tags: ["vision"], operationId: "listVisionProposals", summary: "Proposal index with price and size", responses: { 200: jsonResponse("Proposals", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 403: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/vision/proposals/{slug}": { get: { tags: ["vision"], operationId: "getVisionProposal", summary: "One proposal as markdown", parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }], responses: { 200: jsonResponse("Proposal", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/vision/health": { get: { tags: ["vision"], operationId: "getVisionHealth", summary: "Live staging health: reachability, HTTP status, commit, start time and latency", responses: { 200: jsonResponse("Staging health", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 403: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/status": { get: { tags: ["status"], operationId: "getStatus", summary: "Habitat status (identity, workforce, missions, storage, heartbeat)", responses: { 200: jsonResponse("Status", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/missions": {
      get: { tags: ["missions"], operationId: "listMissions", summary: "List missions", parameters: [{ name: "status", in: "query", required: false, schema: { type: "string" } }, { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 50 } }], responses: { 200: jsonResponse("Missions", { ...OK_ENVELOPE, properties: { ...OK_ENVELOPE.properties, missions: { type: "array", items: { type: "object" } }, count: { type: "integer" } } }), ...errorResponses({ 401: 1, 429: 1, 503: 1 }) } },
      post: {
        tags: ["missions"], operationId: "submitMission", summary: "Submit a mission",
        parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }, { $ref: "#/components/parameters/idempotency" }],
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/MissionSubmission" } } } },
        responses: { 202: jsonResponse("Accepted: received, not yet executed", { ...OK_ENVELOPE, properties: { ...OK_ENVELOPE.properties, missionId: { type: "string" }, status: { type: "string" }, duplicate: { type: "boolean" }, delivery: { type: "object", properties: { received: { type: "boolean" }, approvalAccepted: { type: "boolean" }, deliveryPrepared: { type: "boolean" }, deliveryDispatched: { type: "boolean" }, executionStarted: { type: "boolean" }, executionCompleted: { type: "boolean" }, executed: { type: "boolean" }, verified: { type: "boolean" } } } } }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 409: 1, 429: 1, 503: 1 }) }
      }
    },
    "/ax/v1/missions/{id}": { get: { tags: ["missions"], operationId: "getMission", summary: "Mission detail with evidence", parameters: [{ $ref: "#/components/parameters/missionId" }], responses: { 200: jsonResponse("Mission", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 404: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/missions/{id}/decision": {
      post: {
        tags: ["missions"], operationId: "decideMission", summary: "Approve or reject a pending mission (owner attestation required)",
        parameters: [{ $ref: "#/components/parameters/missionId" }, { $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["decision", "attestation"], properties: { decision: { type: "string", enum: ["approve", "reject"] }, attestation: { type: "object" }, reason: { type: "string" }, taskId: { type: "string", description: "Names the one task approval this decision authorises; omit to answer only the mission-scope signal." }, approvalId: { type: "string" } } } } } },
        responses: { 200: jsonResponse("Decided", { ...OK_ENVELOPE, properties: { ...OK_ENVELOPE.properties, missionId: { type: "string" }, status: { type: "string" }, missionStatus: { type: "string" }, approvalId: { type: "string", nullable: true }, replay: { type: "boolean" }, delivery: { type: "object", description: "Durable delivery lifecycle; approval acceptance never implies task execution", properties: { received: { type: "boolean" }, approvalAccepted: { type: "boolean" }, deliveryPrepared: { type: "boolean" }, deliveryDispatched: { type: "boolean" }, executionStarted: { type: "boolean" }, executionCompleted: { type: "boolean" }, executed: { type: "boolean", description: "Alias of executionStarted, supported only by durable task execution evidence" }, verified: { type: "boolean" } } } } }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 409: 1, 429: 1, 503: 1 }) }
      }
    },
    "/ax/v1/heartbeat": { get: { tags: ["heartbeat"], operationId: "getHeartbeat", summary: "Reconnect trigger with current status, missions, pending work and queued events", responses: { 200: jsonResponse("Reconnect payload", { ...OK_ENVELOPE, properties: { ...OK_ENVELOPE.properties, trigger: { type: "string" }, generatedAt: { type: "string" }, connection: { type: "string" }, missions: { type: "object" }, queued: { type: "array", items: { type: "object" } }, delivery: { type: "object" } } }), ...errorResponses({ 401: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/heartbeat/ack": { post: { tags: ["heartbeat"], operationId: "acknowledgeHeartbeatEvents", summary: "Acknowledge delivered events", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["eventIds"], properties: { eventIds: { type: "array", minItems: 1, maxItems: 100, items: { type: "string" } } } } } } }, responses: { 200: jsonResponse("Acknowledged", { ...OK_ENVELOPE, properties: { ...OK_ENVELOPE.properties, acknowledged: { type: "integer" }, duplicate: { type: "boolean" } } }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/recover": { post: { tags: ["missions"], operationId: "recoverMissions", summary: "Bounded mission recovery (never approves or deploys)", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], responses: { 200: jsonResponse("Recovered", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce": { get: { tags: ["workforce"], operationId: "getWorkforce", summary: "Workforce status: workers, health, assignments, lease expirations, retries, failed tasks, stalled missions and durations", responses: { 200: jsonResponse("Workforce status", { ...OK_ENVELOPE, properties: { ...OK_ENVELOPE.properties, workforce: { type: "object" } } }), ...errorResponses({ 401: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/workers": {
      get: { tags: ["workforce"], operationId: "listWorkforceWorkers", summary: "List worker identities with derived health", parameters: [{ name: "capability", in: "query", required: false, schema: { type: "string" } }, { name: "state", in: "query", required: false, schema: { type: "string" } }, { name: "healthy", in: "query", required: false, schema: { type: "boolean" } }], responses: { 200: jsonResponse("Workers", { ...OK_ENVELOPE, properties: { ...OK_ENVELOPE.properties, workers: { type: "array", items: { type: "object" } }, count: { type: "integer" } } }), ...errorResponses({ 401: 1, 429: 1, 503: 1 }) } },
      post: { tags: ["workforce"], operationId: "registerWorkforceWorker", summary: "Owner-attested registration or update of a worker identity and its capability declaration", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["id", "capabilities", "attestation"], properties: { id: { type: "string" }, label: { type: "string" }, specialty: { type: "string" }, adapterId: { type: "string" }, capabilities: { type: "array", minItems: 1, items: { type: "string" } }, maxConcurrent: { type: "integer", minimum: 1, maximum: 32 }, accepting: { type: "boolean" }, attestation: { type: "object" } } } } } }, responses: { 200: jsonResponse("Registered", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 429: 1, 503: 1 }) } }
    },
    "/ax/v1/workforce/workers/{id}": { get: { tags: ["workforce"], operationId: "getWorkforceWorker", summary: "Worker detail with health, active assignments and lease history", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: jsonResponse("Worker", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 404: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/workers/{id}/deregister": { post: { tags: ["workforce"], operationId: "deregisterWorkforceWorker", summary: "Owner-attested deregistration; revokes every worker credential and is refused while a live lease exists unless force is set", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, { $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["attestation"], properties: { reason: { type: "string" }, force: { type: "boolean" }, attestation: { type: "object" } } } } } }, responses: { 200: jsonResponse("Deregistered", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 409: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/workers/{id}/heartbeat": { post: { tags: ["workforce"], operationId: "workforceHeartbeat", summary: "Signed worker heartbeat; the path id must equal the credential's worker, and every nonce works once", security: [{ workerCredential: [] }], parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, { $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }, { $ref: "#/components/parameters/workerSignature" }], requestBody: { required: false, content: { "application/json": { schema: { type: "object", properties: { state: { type: "string" }, detail: { type: "string" } } } } } }, responses: { 200: jsonResponse("Heartbeat recorded", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 409: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/assignments": { get: { tags: ["workforce"], operationId: "listWorkforceAssignments", summary: "Active leases: which worker owns which mission task, and until when", responses: { 200: jsonResponse("Assignments", { ...OK_ENVELOPE, properties: { ...OK_ENVELOPE.properties, assignments: { type: "array", items: { type: "object" } }, count: { type: "integer" } } }), ...errorResponses({ 401: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/health": { get: { tags: ["workforce"], operationId: "getWorkforceHealth", summary: "Worker health and heartbeat ages", responses: { 200: jsonResponse("Health", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/recovery": { get: { tags: ["workforce"], operationId: "listWorkforceRecovery", summary: "Recovery history: expiries, reassignments, resumes, uncertain outcomes", parameters: [{ name: "missionId", in: "query", required: false, schema: { type: "string" } }, { name: "kind", in: "query", required: false, schema: { type: "string" } }, { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 200 } }], responses: { 200: jsonResponse("Recovery events", { ...OK_ENVELOPE, properties: { ...OK_ENVELOPE.properties, events: { type: "array", items: { type: "object" } }, count: { type: "integer" } } }), ...errorResponses({ 401: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/missions/{id}": { get: { tags: ["workforce"], operationId: "getMissionWorkforce", summary: "Mission-to-worker relationships, attempts and lease history", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: jsonResponse("Mission workforce", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/missions": { get: { tags: ["workforce"], operationId: "listWorkforceMissionHealth", summary: "Failed missions and stalled missions, with the workers attached to each", responses: { 200: jsonResponse("Mission health", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/workers/{id}/credentials": { get: { tags: ["workforce"], operationId: "listWorkerCredentials", summary: "Credential metadata for a worker (never the secret)", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: jsonResponse("Credentials", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/credentials": { post: { tags: ["workforce"], operationId: "issueWorkerCredential", summary: "Owner-attested credential issue; the secret is returned once and never again", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["workerId", "attestation"], properties: { workerId: { type: "string" }, label: { type: "string" }, scopes: { type: "array", items: { type: "string" } }, ttlMs: { type: "integer" }, attestation: { type: "object" } } } } } }, responses: { 201: jsonResponse("Issued", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/credentials/{id}/rotate": { post: { tags: ["workforce"], operationId: "rotateWorkerCredential", summary: "Owner-attested rotation: same durable worker identity, new key, old key usable only during the grace window", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, { $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["workerId", "attestation"], properties: { workerId: { type: "string" }, label: { type: "string" }, graceMs: { type: "integer" }, ttlMs: { type: "integer" }, attestation: { type: "object" } } } } } }, responses: { 200: jsonResponse("Rotated", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/credentials/{id}/revoke": { post: { tags: ["workforce"], operationId: "revokeWorkerCredential", summary: "Owner-attested credential revocation; effective immediately", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, { $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["attestation"], properties: { reason: { type: "string" }, attestation: { type: "object" } } } } } }, responses: { 200: jsonResponse("Revoked", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/leases/acquire": { post: { tags: ["workforce"], operationId: "workerAcquireLease", summary: "Signed worker lease acquisition; identity comes from the credential, never the body", security: [{ workerCredential: [] }], parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }, { $ref: "#/components/parameters/workerSignature" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["missionId", "taskId"], properties: { missionId: { type: "string" }, taskId: { type: "string" }, requires: { type: "array", items: { type: "string" } }, attempt: { type: "integer", minimum: 1 }, ttlMs: { type: "integer" } } } } } }, responses: { 200: jsonResponse("Acquired", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 409: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/leases/{leaseId}/renew": { post: { tags: ["workforce"], operationId: "workerRenewLease", summary: "Signed renewal; only the credential that owns the lease can renew it", security: [{ workerCredential: [] }], parameters: [{ name: "leaseId", in: "path", required: true, schema: { type: "string" } }, { $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }, { $ref: "#/components/parameters/workerSignature" }], requestBody: { required: false, content: { "application/json": { schema: { type: "object", properties: { ttlMs: { type: "integer" }, attempt: { type: "integer" } } } } } }, responses: { 200: jsonResponse("Renewed", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 409: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/leases/{leaseId}/release": { post: { tags: ["workforce"], operationId: "workerReleaseLease", summary: "Signed release; only the owning credential can release", security: [{ workerCredential: [] }], parameters: [{ name: "leaseId", in: "path", required: true, schema: { type: "string" } }, { $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }, { $ref: "#/components/parameters/workerSignature" }], requestBody: { required: false, content: { "application/json": { schema: { type: "object", properties: { state: { type: "string" }, reason: { type: "string" } } } } } }, responses: { 200: jsonResponse("Released", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 409: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/uncertain": { get: { tags: ["workforce"], operationId: "listUncertainOperations", summary: "Attempts whose external outcome is unknown, with provider references", parameters: [{ name: "missionId", in: "query", required: false, schema: { type: "string" } }, { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 200 } }], responses: { 200: jsonResponse("Uncertain operations", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/uncertain/{key}": { get: { tags: ["workforce"], operationId: "inspectUncertainOperation", summary: "Read-only inspection of one uncertain attempt and its provider reference", parameters: [{ name: "key", in: "path", required: true, schema: { type: "string" } }], responses: { 200: jsonResponse("Inspection", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 404: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/uncertain/{key}/reconcile": { post: { tags: ["workforce"], operationId: "reconcileUncertainOperation", summary: "Owner-attested verdict: confirmed_success, confirmed_failure, not_executed (proof required to allow a retry) or unknown", parameters: [{ name: "key", in: "path", required: true, schema: { type: "string" } }, { $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["verdict", "attestation"], properties: { verdict: { type: "string", enum: ["unknown", "confirmed_success", "confirmed_failure", "not_executed"] }, proof: { type: "object", description: "Provider evidence; required unless the verdict is unknown." }, provider: { type: "string" }, providerReference: { type: "string" }, attestation: { type: "object" } } } } } }, responses: { 200: jsonResponse("Reconciled", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 409: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/recovery/queue": { get: { tags: ["workforce"], operationId: "getWorkforceRecoveryQueue", summary: "Expired and abandoned leases with the decision each one needs, plus uncertain attempts", parameters: [{ name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 200 } }], responses: { 200: jsonResponse("Recovery queue", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/workforce/reassignments": { get: { tags: ["workforce"], operationId: "listWorkforceReassignments", summary: "Reassignment and recovery decisions: from worker, to worker, reason and decision", parameters: [{ name: "missionId", in: "query", required: false, schema: { type: "string" } }, { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 200 } }], responses: { 200: jsonResponse("Reassignments", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/cockpit": { get: { tags: ["cockpit"], operationId: "getCockpit", summary: "One read of AI provider readiness, supervision state and recent work sessions", responses: { 200: jsonResponse("Cockpit", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 403: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/github/events": { post: { tags: ["tasks"], operationId: "ingestGithubEvent", security: [], summary: "Accept a signed GitHub directive as one queued task", description: "Authenticated by X-Hub-Signature-256 over the exact request bytes; authorization comes only from the configured numeric actor id, repository and issue allowlists. Creates at most one task per X-GitHub-Delivery.", parameters: [{ name: "x-hub-signature-256", in: "header", required: true, schema: { type: "string" } }, { name: "x-github-delivery", in: "header", required: true, schema: { type: "string" } }, { name: "x-github-event", in: "header", required: true, schema: { type: "string" } }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", additionalProperties: true } } } }, responses: { 202: jsonResponse("Queued or replayed", { ...OK_ENVELOPE, additionalProperties: true }), 400: jsonResponse("Missing signature, delivery id or raw body"), 401: jsonResponse("Signature invalid"), 403: jsonResponse("Actor, repository, issue or directive marker not allowed"), 503: jsonResponse("Intake not configured") } } },
    "/ax/v1/tasks/{id}/recovery/approval": { post: { tags: ["tasks"], operationId: "approveTaskRecovery", summary: "Record a durable owner approval for one exact blocked ci.status task", description: "Requires the tasks:recover scope and a fresh owner HMAC attestation over task-recovery:v1:approve:<task>:<mission>:<commit>. The task must be pinned, blocked, attempts=1, without a live lease. An empty mission approvals list is never authorization. missionId and commit are optional and default to the pinned recovery mission and commit.", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, { $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["attestation"], properties: { missionId: { type: "string" }, commit: { type: "string", pattern: "^[0-9a-f]{40}$" }, attestation: { type: "object", required: ["v", "keyId", "issuedAt", "nonce", "mac"], properties: { v: { type: "integer" }, keyId: { type: "string" }, issuedAt: { type: "string" }, nonce: { type: "string" }, mac: { type: "string" } } } } } } } }, responses: { 200: jsonResponse("Existing durable approval replayed", { ...OK_ENVELOPE, additionalProperties: true }), 201: jsonResponse("Durable approval recorded", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 409: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/tasks/{id}/recovery": { post: { tags: ["tasks"], operationId: "applyTaskRecovery", summary: "Apply one owner-approved, CI-verified recovery to the exact blocked task", description: "Requires tasks:recover, a fresh owner attestation over task-recovery:v1:apply:<task>:<mission>:<commit>:<approvalId>, an unexpired durable approval, and two matching server-side CI snapshots. The final task CAS also requires the exact task, mission, kind and directive, eligible mission status, a pending unexpired ledger row, and no other active delivery. It never claims, leases, requeues, changes attempts, or advances the mission. missionId and commit are optional and default to the pinned recovery mission and commit.", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, { $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["approvalId", "attestation"], properties: { missionId: { type: "string" }, commit: { type: "string", pattern: "^[0-9a-f]{40}$" }, approvalId: { type: "string", pattern: "^rcv_[0-9a-f]{18}$" }, attestation: { type: "object", required: ["v", "keyId", "issuedAt", "nonce", "mac"], properties: { v: { type: "integer" }, keyId: { type: "string" }, issuedAt: { type: "string" }, nonce: { type: "string" }, mac: { type: "string" } } } } } } } }, responses: { 200: jsonResponse("Applied or replayed recovery", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 409: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/tasks": { get: { tags: ["tasks"], operationId: "listTasks", summary: "List task deliveries with state filtering and pagination", description: "tasks:read returns only tasks the client owns (its leases, its standalone actor tasks and tasks of missions it submitted), filtered before pagination. Legacy tasks:write retains all-task readback for existing worker clients. Secrets and raw receipts are redacted.", parameters: [{ $ref: "#/components/parameters/nonce" }, { name: "state", in: "query", schema: { type: "string", enum: ["prepared", "queued", "delivered", "acknowledged", "dispatched", "running", "blocked", "completed", "failed", "timed_out"] } }, { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100 } }, { name: "offset", in: "query", schema: { type: "integer", minimum: 0, maximum: 1000000 } }], responses: { 200: jsonResponse("Tasks", { ...OK_ENVELOPE, additionalProperties: true }), 400: jsonResponse("Invalid state or query parameters"), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Missing tasks:read (legacy tasks:write read compatibility)") } } },
    "/ax/v1/tasks/claim-next": { post: { tags: ["tasks"], operationId: "claimNextTask", summary: "Atomically acknowledge the oldest queued or expired acknowledgment", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], responses: { 200: jsonResponse("Claimed", { ...OK_ENVELOPE, additionalProperties: true }), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Missing tasks:write"), 404: jsonResponse("No claimable task") } } },
    "/ax/v1/tasks/{id}/start": { post: { tags: ["tasks"], operationId: "startTask", summary: "Start an acknowledged task under the same live authenticated lease", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }, { name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["receipt", "leaseToken"], properties: { receipt: { type: "string" }, leaseToken: { type: "string", pattern: "^lease_[0-9a-f]{32}$" } } } } } }, responses: { 200: jsonResponse("Started", { ...OK_ENVELOPE, additionalProperties: true }), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Missing tasks:write"), 409: jsonResponse("Task is not acknowledged by this live lease owner") } } },
    "/ax/v1/tasks/{id}": { get: { tags: ["tasks"], operationId: "readTask", summary: "Read one task delivery", description: "tasks:read is limited to tasks this client owns; another client's task answers 404 without disclosing its existence. Completion evidence is projected with secrets and provider payloads redacted. Legacy tasks:write retains all-task readback.", parameters: [{ $ref: "#/components/parameters/nonce" }, { name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: jsonResponse("Task", { ...OK_ENVELOPE, additionalProperties: true }), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Missing tasks:read (legacy tasks:write read compatibility)"), 404: jsonResponse("Unknown task or not authorized") } } },
    "/ax/v1/tasks/{id}/claim-expected": { post: { tags: ["tasks"], operationId: "claimExpectedTask", summary: "Atomically claim one exact task id; never claims another", description: "The path id is the only candidate. Eligibility and the acknowledged transition are one SQL statement. A queued task or an expired acknowledgement is claimable; a live lease is a 409. A repeated claim by the same owner is an idempotent replay. No other row can be modified.", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }, { name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: jsonResponse("Claimed or replayed", { ...OK_ENVELOPE, additionalProperties: true }), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Missing tasks:write"), 404: jsonResponse("Unknown task"), 409: jsonResponse("Already claimed or not claimable") } } },
    "/ax/v1/tasks/{id}/claim": { post: { tags: ["tasks"], operationId: "claimTask", summary: "Claim a specific task; blocked tasks resume here", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }, { name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: jsonResponse("Claimed", { ...OK_ENVELOPE, additionalProperties: true }), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Missing tasks:write"), 404: jsonResponse("Unknown task"), 409: jsonResponse("Held by a live lease") } } },
    "/ax/v1/tasks/{id}/progress": { post: { tags: ["tasks"], operationId: "recordTaskProgress", summary: "Record progress or park the task as blocked; never resumes blocked work", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }, { name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["leaseToken"], properties: { note: { type: "string" }, blocked: { type: "boolean" }, missionId: { type: "string" }, leaseToken: { type: "string", pattern: "^lease_[0-9a-f]{32}$" }, fencingVersion: { type: "integer" } } } } } }, responses: { 202: jsonResponse("Progress recorded"), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Missing tasks:write"), 409: jsonResponse("Lease not held, expired or mission mismatch") } } },
    "/ax/v1/tasks/{id}/renew": { post: { tags: ["tasks"], operationId: "renewTaskLease", summary: "Extend a live lease with a fencing token", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }, { name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["leaseToken"], properties: { leaseToken: { type: "string", pattern: "^lease_[0-9a-f]{32}$" }, fencingVersion: { type: "integer" }, leaseMs: { type: "integer" } } } } } }, responses: { 200: jsonResponse("Renewed", { ...OK_ENVELOPE, additionalProperties: true }), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Missing tasks:write"), 409: jsonResponse("Lease expired, held by another worker or fenced") } } },
    "/ax/v1/tasks/{id}/uncertain": { post: { tags: ["tasks"], operationId: "reportExecutionUncertain", summary: "Park a running execution whose outcome is uncertain; requires owner recovery", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }, { name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["leaseToken"], properties: { reason: { type: "string" }, leaseToken: { type: "string", pattern: "^lease_[0-9a-f]{32}$" } } } } } }, responses: { 200: jsonResponse("Parked as uncertain", { ...OK_ENVELOPE, additionalProperties: true }), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Missing tasks:write or lease not held"), 409: jsonResponse("Task is not running under this worker") } } },
    "/ax/v1/tasks/{id}/adapter-unavailable": { post: { tags: ["tasks"], operationId: "parkUndeliverableTask", summary: "Park a delivered task with no supported bridge adapter using the live receipt", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }, { name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["receipt", "leaseToken"], properties: { receipt: { type: "string" }, reason: { type: "string" }, leaseToken: { type: "string", pattern: "^lease_[0-9a-f]{32}$" } } } } } }, responses: { 200: jsonResponse("Parked as blocked with a specific adapter-unavailable reason", { ...OK_ENVELOPE, additionalProperties: true }), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Invalid receipt or lease not held"), 409: jsonResponse("Not delivered under this lease") } } },
    "/ax/v1/tasks/next-delivery": { post: { tags: ["tasks"], operationId: "deliverNextTask", summary: "Deliver the oldest due queued task with a persisted receipt; delivery is not execution", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], responses: { 200: jsonResponse("Delivered with a receipt", { ...OK_ENVELOPE, additionalProperties: true }), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Missing tasks:write"), 404: jsonResponse("Nothing deliverable"), 503: jsonResponse("Lease clock or bridge unavailable") } } },
    "/ax/v1/tasks/{id}/deliver": { post: { tags: ["tasks"], operationId: "deliverTask", summary: "Deliver one exact queued task with a verifiable receipt", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }, { name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: jsonResponse("Delivered with a receipt", { ...OK_ENVELOPE, additionalProperties: true }), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Missing tasks:write"), 404: jsonResponse("Unknown task"), 409: jsonResponse("Not queued, already delivered or in backoff") } } },
    "/ax/v1/tasks/{id}/acknowledge": { post: { tags: ["tasks"], operationId: "acknowledgeTask", summary: "Acknowledge receipt with the exact live receipt and lease owner", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }, { name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["receipt", "leaseToken"], properties: { receipt: { type: "string" }, leaseToken: { type: "string", pattern: "^lease_[0-9a-f]{32}$" }, fencingVersion: { type: "integer" } } } } } }, responses: { 200: jsonResponse("Receipt acknowledged or replayed", { ...OK_ENVELOPE, additionalProperties: true }), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Invalid receipt or lease not held"), 409: jsonResponse("Lease expired or not delivered") } } },
    "/ax/v1/tasks/{id}/acknowledge-start": { post: { tags: ["tasks"], operationId: "acknowledgeExecutionStart", summary: "Separate execution-start acknowledgment; never inferred from receipt acknowledgment", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }, { name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["receipt", "leaseToken"], properties: { receipt: { type: "string" }, leaseToken: { type: "string", pattern: "^lease_[0-9a-f]{32}$" } } } } } }, responses: { 200: jsonResponse("Execution started", { ...OK_ENVELOPE, additionalProperties: true }), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Invalid receipt or lease not held"), 409: jsonResponse("Not acknowledged or lease expired") } } },
    "/ax/v1/tasks/{id}/history": { get: { tags: ["tasks"], operationId: "readTaskHistory", summary: "Task row, lifecycle summary, append-only event history and escalations", description: "tasks:read is limited to tasks this client owns; another client's task answers 404. Lifecycle history exposes receipt_recorded but never the raw receipt, and redacts secrets from event details, attempts, evidence and escalations. Legacy tasks:write retains all-task readback.", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: jsonResponse("Complete task history", { ...OK_ENVELOPE, additionalProperties: true }), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Missing tasks:read (legacy tasks:write read compatibility)"), 404: jsonResponse("Unknown task or not authorized"), 503: jsonResponse("Bridge migration missing") } } },
    "/ax/v1/tasks/{id}/recover": { post: { tags: ["tasks"], operationId: "recoverTask", summary: "Owner-confirmed bounded manual requeue of a blocked or timed_out task", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }, { name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["confirm", "reason"], properties: { confirm: { type: "string", enum: ["requeue"] }, reason: { type: "string" } } } } } }, responses: { 200: jsonResponse("Requeued and escalations resolved", { ...OK_ENVELOPE, additionalProperties: true }), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Missing missions:approve"), 409: jsonResponse("Not recoverable, confirmation missing or recovery limit reached") } } },
    "/ax/v1/escalations": { get: { tags: ["tasks"], operationId: "listEscalations", summary: "Owner-visible persisted escalation records", parameters: [{ name: "status", in: "query", required: false, schema: { type: "string", enum: ["open", "resolved", "all"] } }, { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 100 } }], responses: { 200: jsonResponse("Escalations", { ...OK_ENVELOPE, additionalProperties: true }), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Missing missions:approve"), 503: jsonResponse("Bridge migration missing") } } },
    "/ax/v1/tasks/{id}/complete": { post: { tags: ["tasks"], operationId: "completeTask", summary: "Complete or fail a task with structured evidence", description: "Terminal and one-way; requires a live lease held by the authenticated worker. A caller missionId is checked against the immutable task mission and can never reassign it. Replay requires the caller to still own the current lease token, fencing generation and latest terminal attempt; a generation fenced by owner recovery never receives replay success or advances its mission.", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }, { name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["leaseToken"], properties: { outcome: { type: "string", enum: ["completed", "failed"] }, evidence: { type: "object" }, missionId: { type: "string" }, leaseToken: { type: "string", pattern: "^lease_[0-9a-f]{32}$" }, fencingVersion: { type: "integer" }, idempotencyKey: { type: "string" }, receipt: { type: "string" }, attemptNo: { type: "integer", minimum: 1 } } } } } }, responses: { 200: jsonResponse("Terminal state recorded"), 401: jsonResponse("Unauthenticated"), 403: jsonResponse("Missing tasks:write"), 409: jsonResponse("Not running under this worker or mission mismatch") } } },
    "/ax/v1/consult": { post: { tags: ["cockpit"], operationId: "submitConsultation", summary: "Ask the configured reasoning provider for a review; 202 means stored and queued, not answered", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["kind", "prompt"], properties: { kind: { type: "string", enum: ["architecture_review", "code_review", "debugging", "research", "analysis", "task_request", "recommendation"] }, prompt: { type: "string", maxLength: 8000 }, origin: { type: "string", enum: ["ax", "nexus", "chatgpt", "supervisor", "owner"] }, depth: { type: "integer", minimum: 0, maximum: 2, description: "Recursion guard: a consultation at the maximum depth cannot ask for another one." }, lineage: { type: "array", items: { type: "string" } }, context: { type: "object" } } } } } }, responses: { 202: jsonResponse("Queued", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 409: 1, 423: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/consults": { get: { tags: ["cockpit"], operationId: "listConsultations", summary: "Stored consultations with status, provider and timestamps", parameters: [{ name: "status", in: "query", required: false, schema: { type: "string" } }, { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 100 } }], responses: { 200: jsonResponse("Consultations", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 403: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/consults/{id}": { get: { tags: ["cockpit"], operationId: "getConsultation", summary: "One consultation and its stored answer", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: jsonResponse("Consultation", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 403: 1, 404: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/session": {
      get: { tags: ["cockpit"], operationId: "getWorkSession", summary: "Latest durable context: summary, priorities, blockers, decisions, verified facts and assumptions", parameters: [{ name: "sessionId", in: "query", required: true, schema: { type: "string" } }], responses: { 200: jsonResponse("Working session", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 429: 1, 503: 1 }) } },
      post: { tags: ["cockpit"], operationId: "ensureWorkSession", summary: "Create a working session, or return the existing one", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: false, content: { "application/json": { schema: { type: "object", properties: { sessionId: { type: "string" }, title: { type: "string" }, project: { type: "string" }, actor: { type: "string" } } } } } }, responses: { 200: jsonResponse("Session", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 429: 1, 503: 1 }) } }
    },
    "/ax/v1/session/history": { get: { tags: ["cockpit"], operationId: "getWorkSessionHistory", summary: "Every checkpoint, decision and fact in order; append-only, nothing overwritten", parameters: [{ name: "sessionId", in: "query", required: true, schema: { type: "string" } }, { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 200 } }], responses: { 200: jsonResponse("History", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/session/checkpoints": { post: { tags: ["cockpit"], operationId: "writeCheckpoint", summary: "Append a checkpoint with summary, priorities, blockers, tasks, approvals and attributions", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["sessionId", "actor"], properties: { sessionId: { type: "string" }, actor: { type: "string", description: "owner, ax, nexus, chatgpt, supervisor or system, optionally with :label" }, kind: { type: "string", enum: ["manual", "automatic", "milestone"] }, summary: { type: "string" }, project: { type: "string" }, priorities: { type: "array", items: { type: "string" } }, activeTasks: { type: "array", items: { type: "string" } }, blockers: { type: "array", items: { type: "string" } }, pendingApprovals: { type: "array", items: { type: "string" } }, verifiedFacts: { type: "array", items: { type: "string" } }, assumptions: { type: "array", items: { type: "string" } }, decisions: { type: "array", items: { type: "string" } }, recentCommunications: { type: "array", items: { type: "string" } }, lastSyncAt: { type: "string" } } } } } }, responses: { 201: jsonResponse("Checkpoint", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/session/decisions": { post: { tags: ["cockpit"], operationId: "writeDecision", summary: "Append a decision; supersede by linking to the earlier decision, never by editing it", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["sessionId", "actor", "decision"], properties: { sessionId: { type: "string" }, actor: { type: "string" }, decision: { type: "string" }, rationale: { type: "string" }, supersedes: { type: "string" } } } } } }, responses: { 201: jsonResponse("Decision", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/session/facts": { post: { tags: ["cockpit"], operationId: "writeFact", summary: "Record a fact (source required) or an explicit assumption", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["sessionId", "actor", "statement"], properties: { sessionId: { type: "string" }, actor: { type: "string" }, statement: { type: "string" }, verified: { type: "boolean" }, source: { type: "string", description: "Required when verified is true." } } } } } }, responses: { 201: jsonResponse("Fact", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 404: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/supervisor": { get: { tags: ["cockpit"], operationId: "getSupervisor", summary: "Open incidents by severity, last scan and emergency-stop state", responses: { 200: jsonResponse("Supervisor", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 403: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/supervisor/scan": { post: { tags: ["cockpit"], operationId: "scanSupervisor", summary: "Collect signals once: deduplicate incidents, escalate new severity, resolve recovered findings", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], responses: { 200: jsonResponse("Scan", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 429: 1, 502: 1, 503: 1 }) } } },
    "/ax/v1/supervisor/incidents": { get: { tags: ["cockpit"], operationId: "listIncidents", summary: "Incident history, open by default", parameters: [{ name: "status", in: "query", required: false, schema: { type: "string", enum: ["open", "resolved", "all"] } }], responses: { 200: jsonResponse("Incidents", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 401: 1, 403: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/supervisor/stop": { post: { tags: ["cockpit"], operationId: "setEmergencyStop", summary: "Activate or clear the emergency stop; active stops supervision scans and new consultations", parameters: [{ $ref: "#/components/parameters/nonce" }, { $ref: "#/components/parameters/timestamp" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { stopped: { type: "boolean" }, reason: { type: "string" } } } } } }, responses: { 200: jsonResponse("Stop state", { ...OK_ENVELOPE, additionalProperties: true }), ...errorResponses({ 400: 1, 401: 1, 403: 1, 429: 1, 503: 1 }) } } },
    "/ax/v1/audit": { get: { tags: ["audit"], operationId: "gatewayAudit", summary: "Recent gateway requests", responses: { 200: jsonResponse("Audit", { ...OK_ENVELOPE, properties: { ...OK_ENVELOPE.properties, entries: { type: "array", items: { type: "object" } } } }), ...errorResponses({ 401: 1, 429: 1, 503: 1 }) } } }
  }
});
