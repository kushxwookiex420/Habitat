import { randomUUID, timingSafeEqual } from "node:crypto";
import { executionRefusal } from "./ax-execution-controls.mjs";
import { createD1CommandTaskRepository } from "./d1-command-task-repository.mjs";
import { createToolRegistry } from "./tool-registry.mjs";
import { createUniversalCommandEngine } from "./universal-command-engine.mjs";
import { describeRoles } from "./agent-roles.mjs";
import { applyMemoryImport, deriveMemoryCandidates } from "./ax-memory-import.mjs";
import { buildMissionHistory, missionSummary } from "./mission-history.mjs";
import { memoryInsights } from "./ax-memory-insights.mjs";
import { auditPairingLifecycle, capabilityManifest, deriveDeviceState, pairingGuidance } from "./ax-device-capabilities.mjs";
import { AUTH_LEVELS, authLevelOf, authNameOf, markAuth } from "./ax-route-policy.mjs";
import { createOwnerApproval } from "./ax-self-healing.mjs";
import {
  ACK_ATTEMPT_AUDIT_EVENT,
  ACK_CONFIRMATION_AUDIT_EVENT,
  ACK_CONFIRMATION_AUDIT_OUTCOME,
  ACK_MAX_FUTURE_SKEW_MS,
  ACK_NONCE_RE,
  ACK_TTL_MS,
  acknowledgementAuditDedupeKey,
  acknowledgementFields,
  acknowledgementStatement,
  buildAcknowledgementProof,
  controlEventIdFor,
  factsFromStatus,
  validateAttestationShape
} from "./ax-scheduler-overrun-ack.mjs";

/**
 * The universal command API.
 *
 * Every route requires the Ax bridge credential (HABITAT_AX_BRIDGE_TOKEN), compared in constant
 * time. The credential is read from the environment and never returned, logged or echoed; when it
 * is not configured the routes answer 503 and name the variable, so a missing secret is visible
 * without being exposed.
 *
 * Storage is the dedicated habitat_command_tasks table, so a command objective can never appear in
 * the existing worker-task list with an unknown status.
 */
// Explicit status map for the overrun acknowledgement path. Do not fold these into the generic
// command status map: a scheduler refusal must keep its own HTTP meaning.
function overrunAckHttpStatus(code) {
  switch (String(code || "")) {
    case "overrun_ack_required":
    case "overrun_ack_malformed":
    case "overrun_ack_invalid_nonce":
    case "overrun_ack_route_required":
      return 409;
    case "overrun_ack_invalid_time":
    case "overrun_ack_expired":
    case "overrun_ack_invalid":
    case "overrun_ack_invalid_key":
    case "overrun_ack_owner_required":
    case "overrun_ack_claim_invalid":
    case "overrun_ack_claim_invalid_time":
    case "overrun_ack_claim_required":
      return 403;
    case "overrun_ack_replayed":
    case "overrun_ack_binding_mismatch":
    case "overrun_ack_not_applicable":
    case "overrun_ack_confirmation_required":
    case "tick_overlap":
    case "overlap":
      return 409;
    case "overrun_ack_audit_failed":
      return 500;
    case "overrun_ack_replay_unavailable":
    case "overrun_ack_claim_unavailable":
    case "overrun_ack_confirmation_unavailable":
      return 503;
    default:
      return 500;
  }
}

function overrunVerifierFailureCode(verifierCode) {
  const value = String(verifierCode || "");
  if (value === "owner_attestation_required") return "overrun_ack_required";
  if (value === "owner_attestation_invalid_nonce") return "overrun_ack_invalid_nonce";
  if (value === "owner_attestation_invalid_time") return "overrun_ack_invalid_time";
  if (value === "owner_attestation_expired") return "overrun_ack_expired";
  if (value === "owner_attestation_replayed") return "overrun_ack_replayed";
  if (["owner_attestation_unknown_key", "owner_attestation_key_revoked",
       "owner_attestation_version_unsupported", "owner_attestation_not_configured"].includes(value)) {
    return "overrun_ack_invalid_key";
  }
  return "overrun_ack_invalid";
}

function overrunAckErrorMessage(code) {
  switch (String(code || "")) {
    case "overrun_ack_replayed":
      return "The acknowledgement was already claimed or its nonce was already used.";
    case "overrun_ack_expired":
      return "The acknowledgement has expired; the owner must sign a fresh acknowledgement.";
    case "overrun_ack_binding_mismatch":
      return "The acknowledgement is bound to different overrun facts; the owner must sign a fresh acknowledgement.";
    case "overrun_ack_owner_required":
      return "No acknowledgement from a configured owner device is eligible for this overrun.";
    case "overrun_ack_required":
      return "An owner acknowledgement is required before the scheduler can run after an overrun.";
    case "overrun_ack_confirmation_required":
      return "The acknowledgement is durably pending but not confirmed; it cannot be claimed or executed.";
    case "overrun_ack_confirmation_unavailable":
      return "The acknowledgement confirmation could not be recorded; it is not executable.";
    case "overrun_ack_claim_unavailable":
      return "The acknowledgement claim registry is unavailable; no claim was made.";
    case "overrun_ack_audit_failed":
      return "The acknowledgement audit could not be recorded; no execution occurred.";
    default:
      return "The acknowledgement could not be claimed; no execution occurred.";
  }
}

const STATUS_BY_CODE = Object.freeze({
  not_found: 404,
  invalid_transition: 409,
  approval_pending: 409,
  approval_expired: 409,
  approval_binding_mismatch: 409,
  attempt_limit_reached: 409,
  approval_required: 409,
  verification_required: 409,
  objective_conflict: 409,
  idempotency_conflict: 409,
  budget_exhausted: 409,
  objective_terminal: 409,
  key_reused: 409
});

function bearer(req) {
  const value = String(req.headers?.authorization || "");
  return value.startsWith("Bearer ") ? value.slice(7).trim() : "";
}

import { buildAxOpenApiSpec } from "./scripts/ax-openapi.mjs";

/**
 * Adds the response envelope exactly once per response. Every /ax/command reply carries
 * schemaVersion so a client deployed separately from this service can refuse a shape it does not
 * understand instead of guessing. Wrapping res.json means new routes cannot forget it.
 */
function withEnvelope(handler) {
  const wrapped = (req, res, next) => {
    if (!res.__axEnvelope) {
      const send = res.json.bind(res);
      res.json = body => {
        if (body && typeof body === "object" && !Array.isArray(body) && body.schemaVersion === undefined) {
          body = { schemaVersion: 1, ...body };
        }
        return send(body);
      };
      res.__axEnvelope = true;
    }
    return handler(req, res, next);
  };
  // The route-table verifier must still see the credential proof after the envelope wrapper.
  const level = authLevelOf(handler);
  if (level) markAuth(wrapped, level, authNameOf(handler) || handler.name);
  return wrapped;
}

function withEnvelopeList(handlers) {
  return handlers.map(withEnvelope);
}

function parseSince(value) {
  if (value === undefined || value === null || value === "") return "1970-01-01T00:00:00.000Z";
  const at = Date.parse(String(value).trim());
  if (!Number.isFinite(at)) return null;
  return new Date(at).toISOString();
}

function publicOrigin(req, env = process.env) {
  const configured = String(env.HABITAT_PUBLIC_ORIGIN || "").trim();
  if (configured) return configured;
  const proto = String(req?.headers?.["x-forwarded-proto"] || "https").split(",")[0].trim();
  const host = String(req?.headers?.host || "").trim();
  return host ? proto + "://" + host : "https://habitat-1-szzd.onrender.com";
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

function reply(res, outcome) {
  if (outcome?.ok) return res.json(outcome);
  const status = STATUS_BY_CODE[outcome?.code] || 400;
  return res.status(status).json({
    ok: false,
    code: outcome?.code || "invalid_request",
    error: outcome?.error || "The request could not be completed."
  });
}

import { registerControlRoutes } from "./ax-control-routes.mjs";

export function registerUniversalCommandRoutes(app, {
  env = process.env,
  fetchImpl = fetch,
  repository = null,
  registry = null,
  deviceRepository = null,
  verifyDevice = null,
  ownerDeviceId = null,
  ownerDeviceIds = null,
  audit = null,
  // Optional live view of the executor, supplied by the caller that mounted the Nexus runtime.
  // Absent or failing, presence reports "not mounted" rather than inventing availability.
  presenceProvider = null,
  // Optional Habitat-native Ax. Absent or disabled, the run routes answer 503 instead of pretending
  // an agent exists.
  orchestratorProvider = null,
  // Optional durable Ax memory repository. Absent, memory routes answer 503 and the planner simply
  // receives no memory context.
  memoryProvider = null,
  memoryProject = "habitat",
  // Optional notification service and diagnostics/producer views supplied by the mounted runtime.
  notificationProvider = null,
  diagnosticsProvider = null,
  providerStatusProvider = null,
  // Read-only durable provider gateway status. There is deliberately no submit route: external
  // inference stays off until a separate owner decision, and the gateway enforces its own flag.
  providerGateway = null,
  // Missions 052-055: the durable execution control plane, the bounded scheduler and the composed
  // cockpit payload. When `controls` is absent the control routes are not mounted at all: a surface
  // that would mutate owner state without a durable store must not exist.
  controls = null,
  scheduler = null,
  cockpitProvider = null,
  exceptionProvider = null,
  // Mission 057: the owner readiness report, the AX presence state and the sandboxed acceptance
  // scenarios. Each is a provider, so an unmounted surface answers 503 instead of inventing state.
  readiness = null,
  avatar = null,
  acceptance = null,
  // Queue depth for the admission gate. Supplied by the mount so the cap is enforced where work
  // enters the system, not at the claim that drains it.
  admissionQueueCount = null,
  log = console,
  // Mission 10 capabilities. Each is a provider so a surface that is not mounted answers 503
  // instead of inventing state. None of these owns a second task store.
  objectiveProvider = null,
  agentProvider = null,
  recoveryProvider = null,
  incidentProvider = null,
  deviceStateProvider = null,
  circuitProvider = null,
  budgetProvider = null,
  // Mission 11 operational surfaces. Same rule: absent means 503, never an invented status.
  securityProvider = null,
  schedulerProvider = null,
  // Overrun acknowledgement dependencies. All are optional; absent means the signed acknowledgement
  // route fails closed before any write or scheduler work. `now` is injected for deterministic tests.
  ownerVerifier = null,
  schedulerAckStore = null,
  schedulerAckFactsProvider = null,
  now = () => Date.now(),
  projectProvider = null,
  // Mission 14: the durable Ax <-> NEXUS message channel. Absent, its routes answer 503 rather than
  // pretending a channel exists.
  messageProvider = null,
  // Mission 17: the agent work cycle that turns an objective into specialist work and verifies it.
  workProvider = null,
  plannerProvider = null,
  // Mission 2: the objective → durable mission → real workers pipeline. Absent or disabled, the mission
  // routes answer 503 and name the flag, rather than pretending a pipeline is mounted.
  missionProvider = null,
  // P1 capability network: capabilities, supplier catalog, channel eligibility, approvals and
  // treasury reporting. Absent, its routes answer 503 rather than pretending the surface exists.
  networkProvider = null,
  // Mission 040: the autonomous supervisor. Absent, its routes answer 503 rather than inventing a
  // health verdict. It owns no timer and no task store of its own.
  supervisorProvider = null,
  // Mission 073: bounded self-healing runtime. Absent, its routes answer 503; no fake state.
  selfHealingProvider = null
} = {}) {
  // Two credentials, two permission sets. The bridge token is device-capable and predates this
  // work. The command token may only reach /ax/command, and it can never satisfy an owner action.
  // Both comparisons always run, in constant time, so a caller cannot learn which one matched from
  // the response time. An empty credential never matches: the API fails closed when unconfigured.
  const bridgeToken = String(env.HABITAT_AX_BRIDGE_TOKEN || "").trim();
  const commandToken = String(env.HABITAT_AX_COMMAND_TOKEN || "").trim();
  const nexusToken = String(env.AX_NEXUS_TOKEN || "").trim();
  const anyAxToken = Boolean(bridgeToken || commandToken);
  function axRole(req) {
    const token = bearer(req);
    const bridgeMatch = safeEqual(token, bridgeToken);
    const commandMatch = safeEqual(token, commandToken);
    if (bridgeMatch) return "bridge";
    if (commandMatch) return "command";
    return null;
  }
  const recordAudit = async entry => {
    if (typeof audit !== "function") return;
    try { await audit(entry); } catch (error) { console.error("COMMAND_AUDIT_FAILED", String(error?.message || error)); }
  };

  // Manual close-out needs an owner device proof on top of the bridge credential. The device
  // verifier comes from the DEVICE repository (verifyDeviceToken); the task repository never had it.
  function resolveVerifier() {
    if (typeof verifyDevice === "function") return verifyDevice;
    const candidate = deviceRepository || verifyDevice;
    if (candidate && typeof candidate.verifyDeviceToken === "function") {
      return (token, deviceId) => candidate.verifyDeviceToken(token, deviceId);
    }
    return null;
  }
  const verifyClose = resolveVerifier();

  const owners = new Set();
  const addOwners = value => String(value || "").split(",").map(part => part.trim()).filter(Boolean).forEach(id => owners.add(id));
  addOwners(ownerDeviceId); addOwners(ownerDeviceIds);
  addOwners(env.HABITAT_OWNER_DEVICE_ID); addOwners(env.HABITAT_OWNER_DEVICE_IDS);
  const registryInstance = registry || createToolRegistry({ env });

  const hasD1 = ["CLOUDFLARE_ACCOUNT_ID", "HABITAT_D1_DATABASE_ID", "HABITAT_D1_API_TOKEN"]
    .every(key => String(env[key] || "").trim());
  const store = repository || (hasD1
    ? createD1CommandTaskRepository({
        accountId: env.CLOUDFLARE_ACCOUNT_ID,
        databaseId: env.HABITAT_D1_DATABASE_ID,
        apiToken: env.HABITAT_D1_API_TOKEN,
        fetchImpl
      })
    : null);

  const engine = store ? createUniversalCommandEngine({ repository: store, registry: registryInstance }) : null;
  let initialized = false;

  async function ready(res) {
    if (!anyAxToken) {
      res.status(503).json({
        ok: false,
        code: "command_auth_unconfigured",
        error: "Command API is unavailable: set HABITAT_AX_COMMAND_TOKEN (or the device-capable HABITAT_AX_BRIDGE_TOKEN) for this service."
      });
      return false;
    }
    if (!store) {
      res.status(503).json({ ok: false, error: "Command API is unavailable: this process has no command store configured." });
      return false;
    }
    if (!initialized) {
      try {
        await store.initialize();
        initialized = true;
      } catch (error) {
        console.error("COMMAND_STORE_INIT_FAILED", String(error?.message || error));
        res.status(503).json({ ok: false, error: "Command storage is not ready; the schema could not be initialized." });
        return false;
      }
    }
    return true;
  }

  /**
   * Owner proof for every owner-only action. The bridge token alone is never enough: the caller
   * must present a paired owner device id and its device token, verified by the device repository.
   * Returns the verified device id so audit identity never comes from the request body.
   */
  async function authorizeOwnerAction(req, res, label = "This action") {
    // Ax's command credential may ask for an approval; it may never satisfy one. Checked before
    // device verification so a leaked owner device header still cannot be used with this token.
    if (req.axRole === "command") {
      recordSecurity({ category: "owner.rejection", severity: "high", outcome: "denied", actor: "ax:command-token", summary: label + " refused: the command token cannot perform owner actions", correlationId: req.correlationId || null });
      res.status(403).json({
        ok: false,
        code: "command_token_cannot_approve",
        error: label + " cannot be performed with the Ax command token. Owner approval requires the owner's paired device."
      });
      return null;
    }
    if (typeof verifyClose !== "function") {
      res.status(503).json({ ok: false, error: label + " is unavailable: device verification is not configured." });
      return null;
    }
    const deviceId = String(req.headers?.["x-owner-device-id"] || "").trim();
    const token = String(req.headers?.["x-owner-device-token"] || "").trim();
    if (!deviceId || !token) {
      recordSecurity({ category: "owner.rejection", severity: "medium", outcome: "denied", actor: "anonymous", summary: label + " rejected: owner device credential missing" });
      res.status(401).json({ ok: false, code: "owner_required", error: label + " requires an owner device id and device token." });
      return null;
    }
    let valid = false;
    try {
      valid = (await verifyClose(token, deviceId)) === true;
    } catch (error) {
      console.error("COMMAND_OWNER_VERIFY_FAILED", String(error?.message || error));
      res.status(503).json({ ok: false, error: "Device verification is unavailable; no state was changed." });
      return null;
    }
    if (!valid) {
      recordSecurity({ category: "owner.rejection", severity: "high", outcome: "denied", actor: "device:" + deviceId.slice(0, 80), deviceId: deviceId.slice(0, 120), summary: label + " rejected: invalid device credential" });
      res.status(401).json({ ok: false, code: "owner_invalid", error: "The owner device credential is not valid." });
      return null;
    }
    // A valid device with no configured owner is a misconfiguration, not an authorization
    // decision. Report 503 like the /device/command routes do, so an operator fixes the variable
    // instead of hunting a device that is actually fine.
    if (owners.size === 0) {
      res.status(503).json({
        ok: false,
        code: "owner_unconfigured",
        error: label + " requires an owner device: set HABITAT_OWNER_DEVICE_IDS on this service."
      });
      return null;
    }
    if (!owners.has(deviceId)) {
      recordSecurity({ category: "owner.rejection", severity: "high", outcome: "denied", actor: "device:" + deviceId.slice(0, 80), deviceId: deviceId.slice(0, 120), summary: label + " rejected: device is not a configured owner" });
      res.status(403).json({ ok: false, code: "not_owner", error: "This device is not the configured owner and cannot perform " + label.toLowerCase() + "." });
      return null;
    }
    recordSecurity({ category: "owner.authorization", severity: "info", outcome: "allowed", actor: "owner:" + deviceId, deviceId, summary: label + " authorized by the paired owner device" });
    return deviceId;
  }

  /** A fenced task may only be closed by the worker holding that claim. */
  async function rejectFenced(res, taskId) {
    const task = await store.get(taskId);
    if (!task) {
      reply(res, { ok: false, code: "not_found", error: "No command task with that id." });
      return true;
    }
    if (task.fence) {
      res.status(409).json({
        ok: false,
        code: "task_owned_by_worker",
        error: "This task is owned by an active worker and must be completed or failed through the fenced worker execution path."
      });
      return true;
    }
    return false;
  }

  const schedulerToken = String(env.AX_SCHEDULER_TOKEN || "").trim();
  const securityService = () => resolveService(securityProvider);
  function recordSecurity(entry) {
    const service = securityService();
    if (!service || typeof service.record !== "function") return;
    // Fire-and-forget on purpose: an audit write must never turn a refused request into a retried
    // one, and a failed audit write is reported by its own log path.
    Promise.resolve(service.record(entry)).catch(() => {});
  }

  // Per-process limiter for the whole command surface. It is keyed by the verified credential
  // role, never by a caller-supplied header or body field, so one leaked secret cannot be used to
  // exhaust a shared bucket and one caller cannot evade the limit by rotating a client id. The
  // message channel keeps its own stricter per-origin limit; this one covers submit/read/poll and
  // the operator routes an Action must never reach anyway. Behind several instances the effective
  // limit multiplies by the instance count, which is documented rather than hidden.
  // A malformed override must not lock the API out: non-finite or non-positive values fall back to
  // the documented defaults instead of producing a bucket that refuses every request.
  const positiveSetting = (value, fallback, floor) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.max(floor, Math.floor(parsed)) : fallback;
  };
  const rateMax = positiveSetting(env.AX_COMMAND_RATE_MAX, 240, 1);
  const rateWindowMs = positiveSetting(env.AX_COMMAND_RATE_WINDOW_MS, 60_000, 1000);
  const rateBuckets = new Map();
  function takeRateSlot(role) {
    const now = Date.now();
    const bucket = rateBuckets.get(role);
    if (!bucket || now - bucket.start >= rateWindowMs) {
      rateBuckets.set(role, { start: now, count: 1 });
      return null;
    }
    bucket.count += 1;
    if (bucket.count <= rateMax) return null;
    return { retryAfterMs: Math.max(0, rateWindowMs - (now - bucket.start)), limit: rateMax, windowMs: rateWindowMs };
  }

  const requireAx = markAuth(function requireAx(req, res, next) {
    if (!anyAxToken) {
      return res.status(503).json({
        ok: false,
        code: "command_auth_unconfigured",
        error: "Command API is unavailable: set HABITAT_AX_COMMAND_TOKEN (or the device-capable HABITAT_AX_BRIDGE_TOKEN) for this service."
      });
    }
    const role = axRole(req);
    if (!role) {
      recordSecurity({
        category: "auth.failure",
        severity: "medium",
        outcome: "denied",
        actor: "anonymous",
        correlationId: String(req.headers?.["x-correlation-id"] || "").slice(0, 120) || null,
        summary: "Rejected command request with no valid Ax credential: " + String(req.method || "?") + " " + String(req.originalUrl || req.path || "?") + "",
        evidence: "authorization header present=" + Boolean(bearer(req))
      });
      return res.status(401).json({ ok: false, code: "invalid_token", error: "Ax command authentication required." });
    }
    // Audit identity comes from the verified credential, never from the request body.
    req.axRole = role;
    const limited = takeRateSlot(role);
    if (limited) {
      recordSecurity({
        category: "auth.rate_limited",
        severity: "medium",
        outcome: "denied",
        actor: "ax:" + role + "-token",
        summary: "Rejected command request over the per-credential rate limit: " + String(req.method || "?") + " " + String(req.originalUrl || req.path || "?")
      });
      res.setHeader("retry-after", String(Math.ceil(limited.retryAfterMs / 1000)));
      return res.status(429).json({
        ok: false,
        code: "rate_limited",
        error: "Too many command requests in the current window; retry after " + Math.ceil(limited.retryAfterMs / 1000) + " seconds.",
        retryAfterMs: limited.retryAfterMs
      });
    }
    return next();
  }, AUTH_LEVELS.AUTHENTICATED, "requireAx");

  const guard = fn => async (req, res) => {
    try {
      if (!(await ready(res))) return undefined;
      return await fn(req, res);
    } catch (error) {
      console.error("COMMAND_ROUTE_FAILED", String(error?.message || error));
      return res.status(502).json({ ok: false, error: "The command engine could not complete the request." });
    }
  };

  // Capabilities that own their own durable store (objectives, agents, incidents) do not need the
  // command-task table to be initialised, but they must still fail closed with a typed answer.
  const serviceGuard = fn => async (req, res) => {
    try {
      return await fn(req, res);
    } catch (error) {
      console.error("COMMAND_SERVICE_ROUTE_FAILED", String(error?.message || error));
      return res.status(502).json({ ok: false, error: "The capability could not complete the request." });
    }
  };

  function resolveService(provider) {
    try {
      return typeof provider === "function" ? provider() : provider;
    } catch {
      return null;
    }
  }

  // Register command routes through a wrapper that stamps the envelope on every reply, including
  // auth and storage failures written by requireAx and ready().
  const route = {
    get: (path, ...handlers) => app.get(path, ...withEnvelopeList(handlers)),
    post: (path, ...handlers) => app.post(path, ...withEnvelopeList(handlers))
  };

  const EVENT_TYPES = Object.freeze({
    queued: "task.queued",
    working: "task.working",
    needs_approval: "task.approval_required",
    done: "task.completed",
    failed: "task.failed",
    cancelled: "task.cancelled"
  });

  // Public on purpose: ChatGPT imports this schema before any credential exists in the conversation.
  // It describes endpoint shapes only and carries no secret. Registered on the raw app so the
  // envelope cannot corrupt a valid OpenAPI document.
  app.get("/ax/command/openapi.json", (req, res) => {
    res.json(buildAxOpenApiSpec({ origin: publicOrigin(req, env) }));
  });

  // ------------------------------------------------------------------- missions
  const missionUnavailable = (res) => res.status(503).json({
    ok: false,
    code: "mission_pipeline_unavailable",
    error: "The mission pipeline is not mounted in this process: set HABITAT_WORKFORCE_ENABLED=true with a complete D1 binding (CLOUDFLARE_ACCOUNT_ID, HABITAT_D1_DATABASE_ID, HABITAT_D1_API_TOKEN) and apply migration 0010_ax_workforce."
  });

  const missionView = (mission) => mission && ({
    missionId: mission.id,
    project: mission.project,
    objective: mission.objective,
    status: mission.status,
    acceptanceCriteria: mission.acceptanceCriteria,
    approvals: (mission.approvals || []).map((item) => ({ id: item.id, kind: item.kind, status: item.status, reason: item.reason })),
    commandTaskId: (mission.constraints || []).find((item) => String(item).startsWith("command-task:"))?.slice("command-task:".length) || null,
    milestones: mission.milestones,
    createdAt: mission.createdAt,
    updatedAt: mission.updatedAt,
    tasks: (mission.tasks || []).map((task) => ({
      id: task.id,
      title: task.title,
      requires: task.requires,
      dependsOn: task.dependsOn,
      status: task.status,
      agentId: task.agentId,
      // The durable assignment id is the link between the task record and its task.assigned event. It was
      // missing from this projection, so a completed mission could not be audited against its assignments.
      assignmentId: task.assignmentId || null,
      verifierAgentId: task.verifierAgentId,
      evidence: task.evidence,
      verificationEvidence: task.verificationEvidence,
      tests: task.tests,
      error: task.error
    }))
  });

  route.post("/ax/missions", requireAx, serviceGuard(async (req, res) => {
    const missions = resolveService(missionProvider);
    if (!missions || typeof missions.submit !== "function") return missionUnavailable(res);
    const objective = String(req.body?.objective || "").trim();
    if (!objective) return res.status(400).json({ ok: false, code: "objective_required", error: "An objective is required." });
    const outcome = await missions.submit({
      objective,
      acceptanceCriteria: req.body?.acceptanceCriteria,
      tasks: Array.isArray(req.body?.tasks) ? req.body.tasks : null,
      project: req.body?.project,
      constraints: Array.isArray(req.body?.constraints) ? req.body.constraints : [],
      priority: Number.isInteger(req.body?.priority) ? req.body.priority : null,
      signals: req.body?.signals ?? null,
      idempotencyKey: String(req.body?.idempotencyKey || req.headers?.["idempotency-key"] || "").trim() || null,
      submittedBy: "owner"
    });
    if (!outcome.ok) {
      const status = outcome.code === "approval_required_for_task" ? 409 : 400;
      return res.status(status).json({ ok: false, code: outcome.code, error: outcome.detail || outcome.code, taskId: outcome.taskId || null });
    }
    const mission = await missions.get(outcome.missionId);
    return res.status(outcome.replay ? 200 : 201).json({ ok: true, replay: outcome.replay === true, commandTaskId: outcome.commandTaskId || null, mission: missionView(mission) });
  }));

  route.get("/ax/missions/:missionId", requireAx, serviceGuard(async (req, res) => {
    const missions = resolveService(missionProvider);
    if (!missions) return missionUnavailable(res);
    const mission = await missions.get(String(req.params?.missionId || ""));
    if (!mission) return res.status(404).json({ ok: false, code: "mission_not_found" });
    const events = typeof missions.events === "function" ? await missions.events(mission.id) : [];
    return res.json({ ok: true, mission: missionView(mission), events: events.slice(-50) });
  }));

  route.post("/ax/missions/:missionId/approve", requireAx, serviceGuard(async (req, res) => {
    // AUTH-001: an approval is an owner action. The Ax service token may ask; only a verified owner
    // device may decide. Checked before the mission service is resolved, so a refused caller cannot
    // reach the engine at all.
    const deviceId = await authorizeOwnerAction(req, res, "Mission approval");
    if (!deviceId) return undefined;
    const missions = resolveService(missionProvider);
    if (!missions || typeof missions.approve !== "function") return missionUnavailable(res);
    const missionId = String(req.params?.missionId || "");
    const existing = await missions.get(missionId);
    if (!existing) return res.status(404).json({ ok: false, code: "mission_not_found" });
    const decision = req.body?.decision === "reject" ? "reject" : "approve";
    const outcome = await missions.approve({
      missionId,
      decision,
      taskId: req.body?.taskId ? String(req.body.taskId) : null,
      approvalId: req.body?.approvalId ? String(req.body.approvalId) : null,
      attestation: req.body?.attestation && typeof req.body.attestation === "object" ? req.body.attestation : null,
      reason: req.body?.reason ? String(req.body.reason).slice(0, 300) : null,
      // `by` is part of the signed statement, so it stays the stable owner identity the client signs.
      // The verified device is recorded separately in the audit trail below, never taken from the body.
      by: "owner"
    });
    if (!outcome.ok) return res.status(409).json({ ok: false, code: outcome.code });
    await recordAudit({
      event: decision === "approve" ? "mission.approval.approved" : "mission.approval.rejected",
      actorDeviceId: deviceId,
      targetDeviceId: missionId,
      detail: req.body?.reason ? String(req.body.reason).slice(0, 200) : null
    });
    res.json({ ok: true, decision, mission: outcome.mission });
  }));

  route.get("/ax/missions/:missionId/authorizations", requireAx, serviceGuard(async (req, res) => {
    const missions = resolveService(missionProvider);
    if (!missions || typeof missions.authorizations !== "function") return missionUnavailable(res);
    const view = await missions.authorizations({ missionId: String(req.params?.missionId || "") });
    if (!view.ok) return res.status(404).json({ ok: false, code: view.code });
    return res.json(view);
  }));

  route.post("/ax/missions/:missionId/revoke", requireAx, serviceGuard(async (req, res) => {
    // Revoking a granted approval is the same owner decision in reverse: a service token is not enough.
    const deviceId = await authorizeOwnerAction(req, res, "Mission revocation");
    if (!deviceId) return undefined;
    const missions = resolveService(missionProvider);
    if (!missions || typeof missions.revoke !== "function") return missionUnavailable(res);
    const missionId = String(req.params?.missionId || "");
    const taskId = req.body?.taskId ? String(req.body.taskId) : null;
    const approvalId = req.body?.approvalId ? String(req.body.approvalId) : null;
    if (!taskId && !approvalId) return res.status(400).json({ ok: false, code: "approval_target_required" });
    const existing = await missions.get(missionId);
    if (!existing) return res.status(404).json({ ok: false, code: "mission_not_found" });
    // The device credential is forwarded unchanged: the engine re-verifies it at the durable boundary,
    // so the HTTP check above is the first gate, not the only one.
    const outcome = await missions.revoke({
      missionId, taskId, approvalId,
      reason: req.body?.reason ? String(req.body.reason).slice(0, 200) : null,
      ownerDevice: {
        deviceId: String(req.headers?.["x-owner-device-id"] || "").trim(),
        token: String(req.headers?.["x-owner-device-token"] || "").trim()
      }
    });
    if (!outcome.ok) return res.status(409).json({ ok: false, code: outcome.code });
    await recordAudit({ event: "mission.approval.revoked", actorDeviceId: deviceId, targetDeviceId: missionId });
    return res.json({ ok: true, revoked: outcome.revoked, mission: missionView(outcome.mission) });
  }));

  route.post("/ax/missions/:missionId/run", requireAx, serviceGuard(async (req, res) => {
    // Pause and stop must hold at every execution boundary. Authentication says who calls; it never
    // authorizes execution. A missing or unreadable control plane is a refusal too, so the check runs
    // before the mission service is even resolved and no callback can start.
    const refusal = await executionRefusal(controls);
    if (refusal) {
      return res.status(409).json({ ok: false, ran: false, code: refusal.code, state: refusal.state ?? null, error: refusal.error });
    }
    const missions = resolveService(missionProvider);
    if (!missions || typeof missions.run !== "function") return missionUnavailable(res);
    const missionId = String(req.params?.missionId || "");
    const existing = await missions.get(missionId);
    if (!existing) return res.status(404).json({ ok: false, code: "mission_not_found" });
    const maxRounds = Math.max(1, Math.min(5, Number(req.body?.maxRounds) || 3));
    const run = await missions.run(missionId, { maxRounds });
    const mission = await missions.get(missionId);
    return res.json({ ok: true, run, mission: missionView(mission) });
  }));

  route.get("/ax/command/presence", requireAx, async (req, res) => {
    let report = null;
    try {
      report = typeof presenceProvider === "function" ? await presenceProvider() : null;
    } catch (error) {
      console.error("COMMAND_PRESENCE_FAILED", String(error?.message || error));
      report = null;
    }
    const presence = report || {
      executor: { configured: false, started: false, state: "not_mounted", reason: "runtime_not_mounted" },
      heartbeat: { verified: false, liveWorkers: 0, asleep: true, lastHeartbeatAgeSeconds: null },
      queue: { ok: false, error: "unavailable" },
      canExecute: false
    };
    // Deliberately does not require the store: presence is the one answer that must still arrive
    // when storage is unhealthy, and it says so through queue.ok=false.
    res.json({ ok: true, presence: { reachable: true, ...presence, observedAt: new Date().toISOString() } });
  });

  function resolveOrchestrator() {
    try { return typeof orchestratorProvider === "function" ? orchestratorProvider() : null; }
    catch { return null; }
  }

  /** Shared closed-door answer: no agent, no route, and a reason the caller can act on. */
  function orchestratorUnavailable(res) {
    const orchestrator = resolveOrchestrator();
    if (orchestrator?.enabled) return orchestrator;
    res.status(503).json({
      ok: false,
      code: orchestrator?.code || "orchestrator_disabled",
      error: orchestrator?.error || "Habitat-native Ax is not available on this service."
    });
    return null;
  }

  // Ax's own entrypoint. An objective goes in; a run record with a plan, task ids, verified
  // evidence and its token cost comes out. It is not part of the ChatGPT OpenAPI document: this is
  // Habitat's own agent, not a tool for an external model.
  route.post("/ax/command/runs", requireAx, guard(async (req, res) => {
    const orchestrator = orchestratorUnavailable(res);
    if (!orchestrator) return undefined;
    const refusal = await executionRefusal(controls);
    if (refusal) {
      return res.status(409).json({
        ok: false,
        code: refusal.code,
        state: refusal.state,
        error: refusal.error
      });
    }
    const objective = String(req.body?.objective || "").trim();
    if (!objective) {
      return reply(res, { ok: false, code: "invalid_objective", error: "An objective is required." });
    }
    try {
      await orchestrator.initialize?.();
    } catch (error) {
      console.error("AX_RUN_STORE_INIT_FAILED", String(error?.message || error));
      return res.status(503).json({ ok: false, code: "run_store_unavailable", error: "The Ax run store could not be initialized." });
    }
    const outcome = await orchestrator.runObjective({
      objective,
      requestedBy: "ax",
      runKey: req.body?.runKey ?? null
    });
    // A run that could not be made durable is a server failure, not a created run.
    if (outcome.code === "store_unavailable") {
      return res.status(503).json({ ok: false, code: "store_unavailable", error: outcome.error });
    }
    // Input mistakes are 400; anything else is 201 because a run record exists. The run's own
    // status and `verified` flag carry whether the work succeeded.
    const inputError = ["invalid_objective", "invalid_run_key", "run_key_reused"].includes(outcome.code);
    return res.status(inputError ? 400 : 201).json({
      ok: outcome.ok === true,
      code: outcome.code ?? null,
      error: outcome.error ?? null,
      resumed: outcome.resumed === true,
      run: outcome.run
    });
  }));

  route.get("/ax/command/runs", requireAx, guard(async (req, res) => {
    const orchestrator = orchestratorUnavailable(res);
    if (!orchestrator) return undefined;
    res.json({ ok: true, runs: await orchestrator.listRuns({ limit: req.query?.limit }) });
  }));

  route.get("/ax/command/runs/:id", requireAx, guard(async (req, res) => {
    const orchestrator = orchestratorUnavailable(res);
    if (!orchestrator) return undefined;
    const run = await orchestrator.getRun(req.params.id);
    if (!run) return reply(res, { ok: false, code: "not_found", error: "No Ax run with that id." });
    res.json({ ok: true, run });
  }));

  route.get("/ax/command/events", requireAx, guard(async (req, res) => {
    if (!store || typeof store.listChanged !== "function") {
      return res.status(503).json({ ok: false, code: "events_unavailable", error: "This command store cannot serve a change feed." });
    }
    const since = parseSince(req.query?.since);
    if (!since) {
      return reply(res, { ok: false, code: "invalid_since", error: "since must be an ISO-8601 timestamp." });
    }
    const afterId = String(req.query?.afterId || "").slice(0, 128);
    const limit = Math.max(1, Math.min(200, Math.floor(Number(req.query?.limit) || 50)));
    const rows = await store.listChanged({ since, afterId, limit });
    const events = rows.map(({ task, updatedAt }) => ({
      seq: updatedAt + "|" + task.id,
      at: String(task.updatedAt || updatedAt),
      taskId: task.id,
      type: EVENT_TYPES[task.status] || "task." + String(task.status || "unknown"),
      status: task.status || null,
      objective: String(task.objective || "").slice(0, 200),
      requiresApproval: task.status === "needs_approval",
      // The engine keeps its transition log in statusHistory; older records may only have history.
      changes: (Array.isArray(task.statusHistory) ? task.statusHistory : Array.isArray(task.history) ? task.history : [])
        .filter(entry => String(entry?.at || "") >= since)
        .slice(-20),
      resultSummary: task.result?.summary ?? null,
      error: task.error ?? null
    }));
    const last = rows[rows.length - 1];
    res.json({
      ok: true,
      events,
      nextSince: last ? last.updatedAt : since,
      nextAfterId: last ? last.task.id : afterId,
      hasMore: rows.length === limit
    });
  }));

  // Read-only descriptions next: they never touch storage.
  route.get("/ax/command/roles", requireAx, (_req, res) => res.json(describeRoles()));
  route.get("/ax/command/tools", requireAx, (_req, res) => res.json(registryInstance.summary()));

  route.post("/ax/command/tasks", requireAx, guard(async (req, res) => {
    // Queue cap at admission: a saturated queue refuses new work without blocking the claims that
    // drain it. An unreadable queue depth fails closed rather than admitting unbounded work.
    if (controls && typeof controls.gateAdmission === "function" && typeof admissionQueueCount === "function") {
      let queueSize = null;
      try { queueSize = await admissionQueueCount(); } catch { queueSize = null; }
      const gate = await controls.gateAdmission({ queueSize });
      if (gate && gate.ok === false) {
        return res.status(gate.code === "queue_saturated" ? 429 : 503).json({
          ok: false,
          code: gate.code,
          error: "New work is not being admitted: " + gate.code + "."
        });
      }
    }
    const outcome = await engine.submit({
      objective: req.body?.objective,
      requestedBy: "ax",
      role: req.body?.role || "ax",
      idempotencyKey: req.body?.idempotencyKey || null,
      adapter: req.body?.adapter ?? null,
      input: req.body?.input ?? null,
      // Left undefined when absent so the engine can derive a suggestion from the signals.
      priority: req.body?.priority,
      signals: req.body?.signals ?? null
    });
    if (outcome.ok && !outcome.replayed) {
      res.status(201).json(outcome);
      return;
    }
    reply(res, outcome);
  }));

  route.get("/ax/command/tasks", requireAx, guard(async (req, res) => {
    reply(res, await engine.list({ status: req.query?.status || null, limit: req.query?.limit }));
  }));

  route.get("/ax/command/tasks/:id", requireAx, guard(async (req, res) => {
    reply(res, await engine.get(req.params.id));
  }));

  route.post("/ax/command/tasks/:id/plan", requireAx, guard(async (req, res) => {
    if (await rejectFenced(res, req.params.id)) return undefined;
    reply(res, await engine.plan({ taskId: req.params.id, steps: req.body?.steps, by: "ax" }));
  }));

  route.post("/ax/command/tasks/:id/checkpoint", requireAx, guard(async (req, res) => {
    if (await rejectFenced(res, req.params.id)) return undefined;
    reply(res, await engine.checkpoint({ taskId: req.params.id, note: req.body?.note, by: "ax" }));
  }));

  route.post("/ax/command/tasks/:id/approval", requireAx, guard(async (req, res) => {
    if (await rejectFenced(res, req.params.id)) return undefined;
    const outcome = await engine.requestApproval({
      taskId: req.params.id,
      reason: req.body?.reason,
      action: req.body?.action || null,
      by: "ax"
    });
    if (outcome?.ok !== false) {
      await recordAudit({ event: "command.approval.requested", actorDeviceId: "ax", targetDeviceId: req.params.id });
    }
    reply(res, outcome);
  }));

  route.post("/ax/command/tasks/:id/approve", requireAx, guard(async (req, res) => {
    const deviceId = await authorizeOwnerAction(req, res, "Owner approval");
    if (!deviceId) return undefined;
    if (await rejectFenced(res, req.params.id)) return undefined;
    const outcome = await engine.approve({ taskId: req.params.id, by: "owner:" + deviceId });
    if (outcome?.ok !== false) {
      await recordAudit({ event: "command.approved", actorDeviceId: deviceId, targetDeviceId: req.params.id });
    }
    reply(res, outcome);
  }));

  route.post("/ax/command/tasks/:id/deny", requireAx, guard(async (req, res) => {
    const deviceId = await authorizeOwnerAction(req, res, "Owner denial");
    if (!deviceId) return undefined;
    if (await rejectFenced(res, req.params.id)) return undefined;
    const outcome = await engine.deny({
      taskId: req.params.id,
      by: "owner:" + deviceId,
      reason: req.body?.reason || null
    });
    if (outcome?.ok !== false) {
      await recordAudit({ event: "command.denied", actorDeviceId: deviceId, targetDeviceId: req.params.id });
    }
    reply(res, outcome);
  }));

  route.post("/ax/command/tasks/:id/complete", requireAx, guard(async (req, res) => {
    const deviceId = await authorizeOwnerAction(req, res, "Manual close-out");
    if (!deviceId) return undefined;
    if (await rejectFenced(res, req.params.id)) return undefined;
    const outcome = await engine.complete({
      taskId: req.params.id,
      result: req.body?.result,
      verifiedBy: "owner:" + deviceId
    });
    if (outcome?.ok !== false) {
      await recordAudit({ event: "command.completed", actorDeviceId: deviceId, targetDeviceId: req.params.id });
    }
    reply(res, outcome);
  }));

  route.post("/ax/command/tasks/:id/fail", requireAx, guard(async (req, res) => {
    const deviceId = await authorizeOwnerAction(req, res, "Manual failure");
    if (!deviceId) return undefined;
    if (await rejectFenced(res, req.params.id)) return undefined;
    const outcome = await engine.fail({ taskId: req.params.id, error: req.body?.error, by: "owner:" + deviceId });
    if (outcome?.ok !== false) {
      await recordAudit({ event: "command.failed", actorDeviceId: deviceId, targetDeviceId: req.params.id });
    }
    reply(res, outcome);
  }));

  route.post("/ax/command/tasks/:id/cancel", requireAx, guard(async (req, res) => {
    const deviceId = await authorizeOwnerAction(req, res, "Task cancellation");
    if (!deviceId) return undefined;
    if (await rejectFenced(res, req.params.id)) return undefined;
    const outcome = await engine.cancel({
      taskId: req.params.id,
      by: "owner:" + deviceId,
      reason: req.body?.reason || null
    });
    if (outcome?.ok !== false) {
      await recordAudit({ event: "command.cancelled", actorDeviceId: deviceId, targetDeviceId: req.params.id });
    }
    reply(res, outcome);
  }));

  route.post("/ax/command/tasks/:id/retry", requireAx, guard(async (req, res) => {
    const deviceId = await authorizeOwnerAction(req, res, "Task retry");
    if (!deviceId) return undefined;
    if (await rejectFenced(res, req.params.id)) return undefined;
    const outcome = await engine.retry({ taskId: req.params.id, by: "owner:" + deviceId });
    if (outcome?.ok !== false) {
      await recordAudit({ event: "command.retried", actorDeviceId: deviceId, targetDeviceId: req.params.id });
    }
    reply(res, outcome);
  }));

  // ------------------------------------------------------------------ durable memory
  //
  // Memory is its own store, separate from every task table. Reads need the Ax credential; a write
  // may never claim `verified_fact` unless the paired owner device performs it, and deletion is
  // owner-only with the current version required.
  const memoryRepository = () => {
    try {
      return typeof memoryProvider === "function" ? memoryProvider() : memoryProvider;
    } catch {
      return null;
    }
  };
  const projectOf = req => String(req.query?.project || req.body?.project || memoryProject || "habitat").trim().toLowerCase();

  function memoryUnavailable(res) {
    res.status(503).json({
      ok: false,
      code: "memory_not_configured",
      error: "Durable Ax memory is unavailable on this service; no memory was read or written."
    });
  }

  function memoryWrite(req, { source, actor }) {
    return {
      project: projectOf(req),
      key: req.body?.key,
      kind: String(req.body?.kind || "claim"),
      statement: req.body?.statement,
      provenance: {
        source,
        actor,
        ref: req.body?.ref ?? null,
        observedAt: req.body?.observedAt ?? new Date().toISOString()
      },
      tags: req.body?.tags,
      confidence: req.body?.confidence
    };
  }

  route.get("/ax/command/memory/stats", requireAx, guard(async (req, res) => {
    const repository = memoryRepository();
    if (!repository) return memoryUnavailable(res);
    res.json({ ok: true, stats: await repository.stats({ project: projectOf(req) }) });
  }));

  route.get("/ax/command/memory/search", requireAx, guard(async (req, res) => {
    const repository = memoryRepository();
    if (!repository) return memoryUnavailable(res);
    const project = projectOf(req);
    const results = await repository.search({
      project,
      query: String(req.query?.q || ""),
      kind: req.query?.kind || null,
      limit: req.query?.limit
    });
    res.json({ ok: true, project, count: results.length, results });
  }));

  route.get("/ax/command/memory", requireAx, guard(async (req, res) => {
    const repository = memoryRepository();
    if (!repository) return memoryUnavailable(res);
    const project = projectOf(req);
    const results = await repository.list({ project, kind: req.query?.kind || null, limit: req.query?.limit });
    res.json({ ok: true, project, count: results.length, results });
  }));

  // Named import routes are registered before the two-segment key route so they cannot be shadowed.
  route.post("/ax/command/memory/import/preview", requireAx, guard(async (req, res) => {
    const exported = req.body?.export ?? req.body?.conversations ?? null;
    if (!exported) return reply(res, { ok: false, code: "invalid_export", error: "A ChatGPT export is required." });
    const derived = deriveMemoryCandidates(exported, { project: projectOf(req) });
    // Candidates only. Nothing is written and no candidate can be a verified fact.
    res.status(derived.ok ? 200 : 400).json({
      ok: derived.ok,
      code: derived.code || null,
      candidates: derived.candidates,
      rejected: derived.rejected,
      stats: derived.stats
    });
  }));

  route.post("/ax/command/memory/import/apply", requireAx, guard(async (req, res) => {
    const deviceId = await authorizeOwnerAction(req, res, "Memory import approval");
    if (!deviceId) return undefined;
    const repository = memoryRepository();
    if (!repository) return memoryUnavailable(res);
    const exported = req.body?.export ?? req.body?.conversations ?? null;
    if (!exported) return reply(res, { ok: false, code: "invalid_export", error: "A ChatGPT export is required." });
    // Re-derived on the server: the client can name approved ids, never supply candidate content.
    const derived = deriveMemoryCandidates(exported, { project: projectOf(req) });
    if (!derived.ok) return res.status(400).json({ ok: false, code: derived.code, error: "The export could not be read." });
    const approvedIds = Array.isArray(req.body?.approvedIds) ? req.body.approvedIds : [];
    if (!approvedIds.length) {
      return res.status(400).json({ ok: false, code: "owner_approval_required", error: "Name the candidate ids to accept; an empty approval set is refused." });
    }
    const outcome = await applyMemoryImport(repository, derived.candidates, { approvedIds });
    await recordAudit({ event: "command.memory.imported", actorDeviceId: deviceId, inserted: outcome.inserted, skipped: outcome.skipped });
    res.status(outcome.ok ? 200 : 400).json({ ok: outcome.ok, project: projectOf(req), rejected: derived.rejected, ...outcome });
  }));

  route.post("/ax/command/memory/owner", requireAx, guard(async (req, res) => {
    const deviceId = await authorizeOwnerAction(req, res, "Owner memory write");
    if (!deviceId) return undefined;
    const repository = memoryRepository();
    if (!repository) return memoryUnavailable(res);
    const outcome = await repository.put(
      memoryWrite(req, { source: "owner", actor: "owner:" + deviceId }),
      { expectedVersion: req.body?.expectedVersion ?? null, allowKindChange: Boolean(req.body?.allowKindChange) }
    );
    if (outcome?.ok !== false) {
      await recordAudit({ event: "command.memory.written", actorDeviceId: deviceId, key: req.body?.key || null, kind: req.body?.kind || null });
    }
    reply(res, outcome);
  }));

  route.post("/ax/command/memory", requireAx, guard(async (req, res) => {
    const repository = memoryRepository();
    if (!repository) return memoryUnavailable(res);
    const kind = String(req.body?.kind || "").trim().toLowerCase();
    if (kind === "verified_fact") {
      return res.status(403).json({
        ok: false,
        code: "verified_fact_owner_only",
        error: "Only the paired owner device may record a verified fact. Ax can record a claim or an observation."
      });
    }
    const outcome = await repository.put(
      memoryWrite(req, { source: "ax", actor: "ax" }),
      { expectedVersion: req.body?.expectedVersion ?? 0 }
    );
    reply(res, outcome);
  }));

  route.get("/ax/command/memory/:project/:key/history", requireAx, guard(async (req, res) => {
    const repository = memoryRepository();
    if (!repository) return memoryUnavailable(res);
    const history = await repository.history({ project: req.params.project, key: req.params.key });
    res.json({ ok: true, project: String(req.params.project).toLowerCase(), key: String(req.params.key).toLowerCase(), history });
  }));

  route.get("/ax/command/memory/:project/:key", requireAx, guard(async (req, res) => {
    const repository = memoryRepository();
    if (!repository) return memoryUnavailable(res);
    const entry = await repository.get({ project: req.params.project, key: req.params.key });
    if (!entry) return reply(res, { ok: false, code: "not_found", error: "No active memory entry with that project and key." });
    res.json({ ok: true, entry });
  }));

  route.post("/ax/command/memory/:project/:key/delete", requireAx, guard(async (req, res) => {
    const deviceId = await authorizeOwnerAction(req, res, "Memory deletion");
    if (!deviceId) return undefined;
    const repository = memoryRepository();
    if (!repository) return memoryUnavailable(res);
    const outcome = await repository.remove({
      project: req.params.project,
      key: req.params.key,
      expectedVersion: req.body?.expectedVersion,
      actor: "owner"
    });
    if (outcome?.ok !== false) {
      await recordAudit({ event: "command.memory.deleted", actorDeviceId: deviceId, key: req.params.key });
    }
    reply(res, outcome);
  }));

  // ---------------------------------------------------------- Ax <-> NEXUS message channel
  //
  // The durable, bidirectional channel. Ax submits and reads; only the NEXUS credential may
  // acknowledge, report progress, complete, fail or ask a question. A message can name only a
  // read-only adapter from the deployment's allowlist, so this endpoint cannot execute arbitrary
  // commands. The channel is a separate store from the task engine; it never invents a task row.
  const messageChannel = () => resolveService(messageProvider);

  function messagesUnavailable(res) {
    res.status(503).json({
      ok: false,
      code: "message_channel_not_configured",
      error: "The Ax-NEXUS message channel is not mounted on this service; no message was stored."
    });
  }

  const MESSAGE_STATUS_BY_CODE = Object.freeze({
    not_found: 404,
    invalid_transition: 409,
    message_conflict: 409,
    invalid_direction: 409,
    rate_limited: 429,
    evidence_required: 400,
    adapter_not_allowed: 403
  });

  function messageReply(res, outcome, created = false) {
    if (outcome?.ok) return res.status(created ? 201 : 200).json(outcome);
    const status = MESSAGE_STATUS_BY_CODE[outcome?.code] || 400;
    return res.status(status).json({
      ok: false,
      code: outcome?.code || "invalid_request",
      error: outcome?.error || "The message could not be stored.",
      ...(outcome?.retryAfterMs ? { retryAfterMs: outcome.retryAfterMs } : {})
    });
  }

  route.post("/ax/command/messages", requireAx, serviceGuard(async (req, res) => {
    const channel = messageChannel();
    if (!channel) return messagesUnavailable(res);
    // `from` is decided here by the authenticated surface, never by the request body.
    const outcome = await channel.submit({
      kind: req.body?.kind,
      body: req.body?.body ?? req.body?.message,
      objective: req.body?.objective,
      adapter: req.body?.adapter ?? null,
      correlationId: req.body?.correlationId ?? null,
      idempotencyKey: req.body?.idempotencyKey,
      from: "ax",
      client: req.axRole === "command" ? "ax-command-token" : "ax-bridge-token",
      project: req.body?.project ?? null
    });
    return messageReply(res, outcome, !outcome.replayed);
  }));

  route.get("/ax/command/messages", requireAx, serviceGuard(async (req, res) => {
    const channel = messageChannel();
    if (!channel) return messagesUnavailable(res);
    const messages = await channel.list({
      status: req.query?.status || null,
      correlationId: req.query?.correlationId || null,
      from: req.query?.from || null,
      limit: req.query?.limit
    });
    res.json({ ok: true, count: messages.length, messages });
  }));

  // Before the :id route: a correlation id is not a message id and must not be read as one.
  route.get("/ax/command/messages/thread/:correlationId", requireAx, serviceGuard(async (req, res) => {
    const channel = messageChannel();
    if (!channel) return messagesUnavailable(res);
    messageReply(res, await channel.thread({ correlationId: req.params.correlationId, limit: req.query?.limit }));
  }));

  route.get("/ax/command/messages/:id", requireAx, serviceGuard(async (req, res) => {
    const channel = messageChannel();
    if (!channel) return messagesUnavailable(res);
    const message = await channel.get(req.params.id);
    if (!message) return reply(res, { ok: false, code: "not_found", error: "No message with that id." });
    res.json({ ok: true, message });
  }));

  route.post("/ax/command/messages/:id/answer", requireAx, serviceGuard(async (req, res) => {
    const channel = messageChannel();
    if (!channel) return messagesUnavailable(res);
    messageReply(res, await channel.answer({
      id: req.params.id,
      answer: req.body?.answer,
      by: req.axRole === "command" ? "ax-command-token" : "ax-bridge-token"
    }));
  }));

  // ------------------------------------------------------------ NEXUS runtime surface
  //
  // A credential distinct from Ax's. The direction of a message is decided by which guard admitted
  // the call, so Ax cannot post as NEXUS and NEXUS cannot submit as Ax. When AX_NEXUS_TOKEN is
  // unset the surface fails closed with 503 instead of accepting the bridge token.
  const requireNexus = markAuth(function requireNexus(req, res, next) {
    if (!nexusToken) {
      return res.status(503).json({
        ok: false,
        code: "nexus_auth_unconfigured",
        error: "NEXUS message surface is unavailable: set AX_NEXUS_TOKEN on this service."
      });
    }
    const presented = String(req.headers?.["x-nexus-token"] || "") || bearer(req);
    if (!safeEqual(presented, nexusToken)) {
      recordSecurity({ category: "auth.failure", severity: "medium", outcome: "denied", actor: "nexus", summary: "Rejected NEXUS message call with no valid credential" });
      return res.status(401).json({ ok: false, code: "invalid_nexus_token", error: "NEXUS message authentication required." });
    }
    req.nexusRole = "nexus";
    return next();
  }, AUTH_LEVELS.INTERNAL, "requireNexus");

  const nexusRoute = {
    get: (path, ...handlers) => app.get(path, ...withEnvelopeList(handlers)),
    post: (path, ...handlers) => app.post(path, ...withEnvelopeList(handlers))
  };

  nexusRoute.get("/ax/nexus/channel", requireNexus, async (_req, res) => {
    const channel = messageChannel();
    if (!channel) return messagesUnavailable(res);
    res.json({
      ok: true,
      channel: {
        ...(await channel.stats()),
        allowedAdapters: channel.allowedAdapters,
        limits: channel.limits,
        states: channel.states
      }
    });
  });

  nexusRoute.get("/ax/nexus/inbox", requireNexus, async (req, res) => {
    const channel = messageChannel();
    if (!channel) return messagesUnavailable(res);
    const statuses = String(req.query?.status || "queued,acknowledged,working,awaiting_answer").split(",").map(item => item.trim()).filter(Boolean);
    const batches = await Promise.all(statuses.map(status => channel.list({ status, from: "ax", limit: req.query?.limit, order: "oldest" })));
    const messages = batches.flat().sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    res.json({ ok: true, count: messages.length, statuses, messages });
  });

  nexusRoute.post("/ax/nexus/messages/:id/acknowledge", requireNexus, async (req, res) => {
    const channel = messageChannel();
    if (!channel) return messagesUnavailable(res);
    messageReply(res, await channel.acknowledge({ id: req.params.id, executor: req.body?.executor || "nexus", note: req.body?.note || null }));
  });

  nexusRoute.post("/ax/nexus/messages/:id/progress", requireNexus, async (req, res) => {
    const channel = messageChannel();
    if (!channel) return messagesUnavailable(res);
    messageReply(res, await channel.progress({ id: req.params.id, note: req.body?.note || null, percent: req.body?.percent ?? null }));
  });

  nexusRoute.post("/ax/nexus/messages/:id/complete", requireNexus, async (req, res) => {
    const channel = messageChannel();
    if (!channel) return messagesUnavailable(res);
    messageReply(res, await channel.complete({
      id: req.params.id,
      summary: req.body?.summary || null,
      evidence: req.body?.evidence,
      taskId: req.body?.taskId || null,
      runId: req.body?.runId || null
    }));
  });

  nexusRoute.post("/ax/nexus/messages/:id/fail", requireNexus, async (req, res) => {
    const channel = messageChannel();
    if (!channel) return messagesUnavailable(res);
    messageReply(res, await channel.fail({
      id: req.params.id,
      code: req.body?.code || "message_failed",
      message: req.body?.message || null,
      retryable: req.body?.retryable === true
    }));
  });

  nexusRoute.post("/ax/nexus/messages/ask", requireNexus, async (req, res) => {
    const channel = messageChannel();
    if (!channel) return messagesUnavailable(res);
    messageReply(res, await channel.ask({
      correlationId: req.body?.correlationId,
      question: req.body?.question ?? req.body?.body,
      options: req.body?.options,
      objectiveId: req.body?.objectiveId || null,
      requiresDecision: req.body?.requiresDecision !== false,
      kind: req.body?.kind || "question"
    }), true);
  });

  nexusRoute.post("/ax/nexus/messages/notify", requireNexus, async (req, res) => {
    const channel = messageChannel();
    if (!channel) return messagesUnavailable(res);
    messageReply(res, await channel.notifyAx({
      correlationId: req.body?.correlationId || null,
      body: req.body?.body,
      kind: req.body?.kind || "note",
      metadata: req.body?.metadata || null
    }), true);
  });

  nexusRoute.get("/ax/nexus/thread/:correlationId", requireNexus, async (req, res) => {
    const channel = messageChannel();
    if (!channel) return messagesUnavailable(res);
    messageReply(res, await channel.thread({ correlationId: req.params.correlationId, limit: req.query?.limit }));
  });

  // ------------------------------------------------------- notifications and history
  const notificationService = () => {
    try {
      return typeof notificationProvider === "function" ? notificationProvider() : notificationProvider;
    } catch {
      return null;
    }
  };

  function notificationsUnavailable(res) {
    res.status(503).json({
      ok: false,
      code: "notifications_not_configured",
      error: "Notification storage is unavailable on this service; no event was recorded."
    });
  }

  route.get("/ax/command/notifications", requireAx, guard(async (req, res) => {
    const service = notificationService();
    if (!service) return notificationsUnavailable(res);
    const outcome = await service.list({ status: req.query?.status || null, limit: req.query?.limit });
    if (outcome.ok === false) return res.status(503).json(outcome);
    res.json({ ...outcome, channel: "inbox", externalTransport: false });
  }));

  route.post("/ax/command/notifications/:id/ack", requireAx, guard(async (req, res) => {
    const deviceId = await authorizeOwnerAction(req, res, "Notification acknowledgement");
    if (!deviceId) return undefined;
    const service = notificationService();
    if (!service) return notificationsUnavailable(res);
    reply(res, await service.acknowledge({ id: req.params.id, by: "owner:" + deviceId }));
  }));

  route.get("/ax/command/history", requireAx, guard(async (req, res) => {
    const orchestrator = resolveOrchestrator();
    if (!orchestrator?.enabled) {
      return res.status(503).json({
        ok: false,
        code: orchestrator?.code || "orchestrator_disabled",
        error: orchestrator?.error || "Mission history needs the Habitat-native Ax run store."
      });
    }
    const runs = await orchestrator.listRuns({ limit: req.query?.limit });
    const service = notificationService();
    let notifications = [];
    if (service) {
      const listed = await service.list({ limit: 100 });
      notifications = listed.notifications || [];
    }
    const missions = buildMissionHistory({ runs, notifications, limit: req.query?.limit });
    res.json({ ok: true, missions, summary: missionSummary(missions) });
  }));

  route.get("/ax/command/recovery", requireAx, guard(async (_req, res) => {
    const orchestrator = resolveOrchestrator();
    const runs = orchestrator?.enabled ? await orchestrator.listRuns({ limit: 20 }) : [];
    let presence = null;
    try {
      presence = typeof presenceProvider === "function" ? await presenceProvider() : null;
    } catch {
      presence = null;
    }
    const unsettledRuns = runs
      .filter(run => run && !run.settled && run.status !== "error")
      .map(run => ({
        runId: run.id,
        status: run.status,
        objective: String(run.objective || "").slice(0, 200),
        updatedAt: run.updatedAt || null,
        deadlineAt: run.deadlineAt || null,
        recoveries: Number(run.recoveries || 0),
        openSteps: (run.steps || [])
          .filter(step => step.taskId && step.terminal !== true)
          .map(step => ({ taskId: step.taskId, status: step.status, adapter: step.adapter || null }))
      }));
    res.json({
      ok: true,
      // Read-only view. Recovery itself is the orchestrator's reconciliation and the worker's lease
      // reclamation; this route must never mutate a task.
      recovery: {
        unsettledRuns,
        workers: presence?.heartbeat || null,
        queue: presence?.queue || null,
        observedAt: new Date().toISOString()
      }
    });
  }));

  // ------------------------------------------------------------- providers and diagnostics
  route.get("/ax/command/providers", requireAx, (_req, res) => {
    let providers = null;
    try {
      providers = typeof providerStatusProvider === "function" ? providerStatusProvider() : null;
    } catch {
      providers = null;
    }
    const breaker = resolveService(circuitProvider);
    const budget = resolveService(budgetProvider);
    res.json({
      ok: true,
      providers: providers || { enabled: false, code: "provider_not_configured", primary: null, fallbacks: [] },
      circuit: breaker && typeof breaker.snapshot === "function" ? breaker.snapshot() : [],
      budget: budget || null,
      health: {
        checked: false,
        note: "Configuration only. This endpoint makes no model call, so it cannot report an account as healthy."
      },
      decisions: {
        recorded: true,
        note: "A run's planner result carries a decision record naming the provider that answered, every skipped provider and why fallback occurred."
      }
    });
  });

  route.get("/ax/command/diagnostics", requireAx, guard(async (_req, res) => {
    if (typeof diagnosticsProvider !== "function") {
      return res.status(503).json({ ok: false, code: "diagnostics_unavailable", error: "Diagnostics are not mounted on this service." });
    }
    const diagnostics = await diagnosticsProvider();
    res.json({ ok: true, diagnostics });
  }));

  // ------------------------------------------------------------------ Mission 10 capabilities
  //
  // Objectives are the durable mission lifecycle; agents are real bounded handlers; recovery is
  // read-only scanning plus allowlisted reversible repairs; device state is derived from durable
  // rows. Every one of these answers 503 when its surface is not mounted, and none of them can mark
  // work complete without evidence.
  const objectives = () => resolveService(objectiveProvider);
  const agents = () => resolveService(agentProvider);
  const recoveryService = () => resolveService(recoveryProvider);
  const incidentService = () => resolveService(incidentProvider);
  const selfHealing = () => resolveService(selfHealingProvider);
  const deviceSnapshot = () => resolveService(deviceStateProvider);

  function capabilityUnavailable(res, code, message) {
    res.status(503).json({ ok: false, code, error: message });
  }

  function objectiveReply(res, outcome, created = false) {
    if (outcome?.ok) return res.status(created ? 201 : 200).json(outcome);
    const status = STATUS_BY_CODE[outcome?.code] || 400;
    return res.status(status).json({ ok: false, code: outcome?.code || "invalid_request", error: outcome?.error || "The objective could not be updated." });
  }

  route.post("/ax/command/objectives", requireAx, serviceGuard(async (req, res) => {
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    const outcome = await service.create({
      objective: req.body?.objective,
      requestedBy: "ax",
      key: req.body?.key ?? null,
      criteria: req.body?.criteria,
      budgetUsd: req.body?.budgetUsd,
      deadlineAt: req.body?.deadlineAt ?? null,
      priority: req.body?.priority || "normal",
      project: req.body?.project || "habitat"
    });
    return objectiveReply(res, outcome, !outcome.replayed);
  }));

  route.get("/ax/command/objectives", requireAx, serviceGuard(async (req, res) => {
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    const status = req.query?.status || null;
    const list = await service.list({ status, limit: req.query?.limit });
    const summary = list.reduce((counts, item) => {
      counts[item.status] = (counts[item.status] || 0) + 1;
      return counts;
    }, {});
    res.json({ ok: true, count: list.length, byStatus: summary, objectives: list.map(item => service.summary(item)) });
  }));

  route.get("/ax/command/objectives/:id", requireAx, serviceGuard(async (req, res) => {
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    const objective = await service.get(req.params.id);
    if (!objective) return reply(res, { ok: false, code: "not_found", error: "No objective with that id." });
    res.json({ ok: true, objective, summary: service.summary(objective), accounting: service.accountingOf(objective) });
  }));

  route.post("/ax/command/objectives/:id/understand", requireAx, serviceGuard(async (req, res) => {
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    objectiveReply(res, await service.understand(req.params.id, {
      summary: req.body?.summary,
      constraints: req.body?.constraints,
      missingInformation: req.body?.missingInformation,
      questions: req.body?.questions,
      by: "ax"
    }));
  }));

  route.post("/ax/command/objectives/:id/plan", requireAx, serviceGuard(async (req, res) => {
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    objectiveReply(res, await service.plan(req.params.id, {
      steps: req.body?.steps,
      provider: req.body?.provider ?? null,
      estimatedCostUsd: req.body?.estimatedCostUsd,
      risk: req.body?.risk,
      permissions: req.body?.permissions,
      by: "ax"
    }));
  }));

  route.post("/ax/command/objectives/:id/request-approval", requireAx, serviceGuard(async (req, res) => {
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    objectiveReply(res, await service.requestApproval(req.params.id, { reason: req.body?.reason || null, by: "ax" }));
  }));

  route.post("/ax/command/objectives/:id/authorize", requireAx, serviceGuard(async (req, res) => {
    const deviceId = await authorizeOwnerAction(req, res, "Objective authorization");
    if (!deviceId) return undefined;
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    // The proof is derived from the owner device and the objective, so a double tap is an idempotent
    // replay rather than a second authorization record.
    const outcome = await service.authorize(req.params.id, {
      approvalId: req.body?.approvalId || "owner-approval:" + req.params.id + ":" + deviceId,
      by: "owner:" + deviceId,
      budgetUsd: req.body?.budgetUsd ?? null
    });
    if (outcome?.ok !== false) {
      await recordAudit({ event: "objective.authorized", actorDeviceId: deviceId, targetDeviceId: req.params.id });
    }
    objectiveReply(res, outcome);
  }));

  route.post("/ax/command/objectives/:id/deny", requireAx, serviceGuard(async (req, res) => {
    const deviceId = await authorizeOwnerAction(req, res, "Objective denial");
    if (!deviceId) return undefined;
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    const outcome = await service.deny(req.params.id, { by: "owner:" + deviceId, reason: req.body?.reason || null });
    if (outcome?.ok !== false) {
      await recordAudit({ event: "objective.denied", actorDeviceId: deviceId, targetDeviceId: req.params.id });
    }
    objectiveReply(res, outcome);
  }));

  route.post("/ax/command/objectives/:id/start", requireAx, serviceGuard(async (req, res) => {
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    objectiveReply(res, await service.start(req.params.id, { by: "ax" }));
  }));

  route.post("/ax/command/objectives/:id/tasks", requireAx, serviceGuard(async (req, res) => {
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    objectiveReply(res, await service.attachTask(req.params.id, {
      taskId: req.body?.taskId,
      agent: req.body?.agent ?? null,
      step: req.body?.step ?? null,
      by: "ax"
    }));
  }));

  route.post("/ax/command/objectives/:id/evidence", requireAx, serviceGuard(async (req, res) => {
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    objectiveReply(res, await service.addEvidence(req.params.id, { items: req.body?.items, by: "ax" }));
  }));

  route.post("/ax/command/objectives/:id/checkpoint", requireAx, serviceGuard(async (req, res) => {
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    objectiveReply(res, await service.checkpoint(req.params.id, { note: req.body?.note, taskIds: req.body?.taskIds, by: "ax" }));
  }));

  route.post("/ax/command/objectives/:id/verify", requireAx, serviceGuard(async (req, res) => {
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    const current = await service.get(req.params.id);
    if (!current) return reply(res, { ok: false, code: "not_found", error: "No objective with that id." });
    if (current.status === "executing") {
      const moved = await service.transition(req.params.id, "verifying", { by: "ax", reason: "evidence verification started" });
      if (moved.ok !== true) return objectiveReply(res, moved);
    }
    objectiveReply(res, await service.verify(req.params.id, { checks: req.body?.checks, by: "ax" }));
  }));

  route.post("/ax/command/objectives/:id/complete", requireAx, serviceGuard(async (req, res) => {
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    objectiveReply(res, await service.complete(req.params.id, { summary: req.body?.summary || null, by: "ax" }));
  }));

  route.post("/ax/command/objectives/:id/fail", requireAx, serviceGuard(async (req, res) => {
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    objectiveReply(res, await service.fail(req.params.id, { error: req.body?.error, code: req.body?.code || null, by: "ax" }));
  }));

  route.post("/ax/command/objectives/:id/cancel", requireAx, serviceGuard(async (req, res) => {
    const deviceId = await authorizeOwnerAction(req, res, "Objective cancellation");
    if (!deviceId) return undefined;
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    const outcome = await service.cancel(req.params.id, { by: "owner:" + deviceId, reason: req.body?.reason || "cancelled by owner" });
    if (outcome?.ok !== false) {
      await recordAudit({ event: "objective.cancelled", actorDeviceId: deviceId, targetDeviceId: req.params.id });
    }
    objectiveReply(res, outcome);
  }));

  route.post("/ax/command/objectives/:id/recover", requireAx, serviceGuard(async (req, res) => {
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    objectiveReply(res, await service.recover(req.params.id, { by: "ax", reason: req.body?.reason || "recovered after interruption" }));
  }));

  // ------------------------------------------------------------------------ specialized agents
  // The objective drives the existing Ax run path. This is the integration point between the
  // durable lifecycle and the task engine: one dispatch, one deterministic run key, tasks attached
  // to the objective. It never completes the objective; acceptance checks still decide that.
  route.post("/ax/command/objectives/:id/dispatch", requireAx, serviceGuard(async (req, res) => {
    // Dispatch starts an orchestrator run. Refuse before the objective service or the orchestrator is
    // resolved, so a paused, stopped, missing or unreadable plane cannot reach a provider.
    const refusal = await executionRefusal(controls);
    if (refusal) {
      return res.status(409).json({ ok: false, ran: false, code: refusal.code, state: refusal.state ?? null, error: refusal.error });
    }
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    const orchestrator = orchestratorUnavailable(res);
    if (!orchestrator) return undefined;
    const objective = await service.get(req.params.id);
    if (!objective) return reply(res, { ok: false, code: "not_found", error: "No objective with that id." });
    if (objective.status !== "executing") {
      return objectiveReply(res, { ok: false, code: "invalid_transition", error: "Start the objective before dispatching work.", from: objective.status });
    }
    // Reserve BEFORE the run exists. The execution id is the deterministic run key, so a retry or a
    // concurrent dispatch reserves once and can never spend the same budget twice. The reservation
    // is the smaller of what remains and the run's own maximum, so several child runs cannot jointly
    // exceed the objective's limit.
    const runKey = "objective:" + objective.id;
    const accountingBefore = service.accountingOf(objective);
    const requestedEstimate = Number(req.body?.estimateUsd);
    const estimate = Number.isFinite(requestedEstimate) && requestedEstimate >= 0
      ? requestedEstimate
      : Number(objective.plan?.estimatedCostUsd || 0) > 0
        ? Number(objective.plan.estimatedCostUsd)
        : Math.min(accountingBefore.remainingUsd, Number(orchestrator.budgetUsd || 0.05));
    const reservation = await service.reserveExecution(objective.id, {
      executionId: runKey,
      runKey,
      estimateUsd: Math.max(0, Math.min(estimate, Math.max(0, accountingBefore.remainingUsd))),
      agentId: (objective.plan?.steps || []).map(step => step.agent).filter(Boolean)[0] || null,
      provider: objective.plan?.provider || null
    });
    if (reservation.ok !== true) {
      if (reservation.code === "budget_exhausted") {
        recordSecurity({
          category: "budget.exhausted",
          severity: "high",
          outcome: "denied",
          actor: "ax",
          objectiveId: objective.id,
          summary: "Objective dispatch refused: no budget remaining",
          evidence: reservation.error
        });
      }
      return objectiveReply(res, reservation);
    }
    const outcome = await orchestrator.runObjective({
      objective: objective.objective,
      // Immutable scope: every child run can be traced to exactly one objective.
      objectiveId: objective.id,
      requestedBy: "ax",
      // Deterministic per objective, so a retried dispatch resumes the same run instead of forking.
      runKey
    });
    const run = outcome?.run || null;
    if (!run && outcome?.code === "store_unavailable") {
      await service.releaseExecution(objective.id, { executionId: runKey, reason: "the run store was unavailable" });
    } else if (run) {
      await service.linkExecutionRun(objective.id, { executionId: runKey, runId: run.id });
      const settled = await service.settleExecution(objective.id, {
        executionId: runKey,
        runId: run.id,
        actualUsd: Number(run.costUsd || 0),
        note: "run status " + String(run.status || "unknown")
      });
      if (settled.ok === true && settled.accounting?.exhausted) {
        recordSecurity({
          category: "budget.exhausted",
          severity: "high",
          outcome: "detected",
          actor: "ax",
          objectiveId: objective.id,
          runId: run.id,
          summary: "Objective budget exhausted after run settlement",
          evidence: JSON.stringify(settled.accounting)
        });
      }
    }
    if (run) {
      for (const step of run.steps || []) {
        if (step.taskId) await service.attachTask(objective.id, { taskId: step.taskId, agent: step.agent || null, step: step.index });
      }
      if (Array.isArray(run.evidence) && run.evidence.length) {
        await service.addEvidence(objective.id, { items: run.evidence.map(line => ({ summary: line, source: "run:" + run.id })) });
      }
      await service.checkpoint(objective.id, {
        note: "Ax run " + run.id + " dispatched from this objective",
        taskIds: (run.steps || []).map(step => step.taskId).filter(Boolean)
      });
    }
    const resolvedObjective = await service.get(objective.id);
    res.status(outcome?.code === "store_unavailable" ? 503 : 200).json({
      ok: outcome?.ok === true,
      code: outcome?.code || null,
      run,
      objective: resolvedObjective,
      accounting: resolvedObjective ? service.accountingOf(resolvedObjective) : null
    });
  }));

  // ------------------------------------------------------------------- mission work cycle
  // One objective -> ordered specialist work -> independent verification -> completion.
  // The cycle never approves anything and never completes an objective whose criteria did not pass.
  route.post("/ax/command/objectives/:id/work", requireAx, serviceGuard(async (req, res) => {
    // One work cycle executes specialist work and verifies it. It needs the same affirmative control
    // snapshot as any other execution path, checked before the cycle is resolved or called.
    const refusal = await executionRefusal(controls);
    if (refusal) {
      return res.status(409).json({ ok: false, ran: false, code: refusal.code, state: refusal.state ?? null, error: refusal.error });
    }
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    const cycle = typeof workProvider === "function" ? workProvider() : null;
    if (!cycle) return capabilityUnavailable(res, "work_cycle_not_configured", "The NEXUS work cycle is not mounted on this service.");
    const outcome = await cycle.run({
      objectiveId: req.params.id,
      by: "ax",
      correlationId: req.body?.correlationId || null
    });
    res.status(outcome.ok === true ? 200 : (STATUS_BY_CODE[outcome.code] || 409)).json(outcome);
  }));

  route.post("/ax/command/objectives/:id/work/stop", requireAx, serviceGuard(async (req, res) => {
    const service = objectives();
    if (!service) return capabilityUnavailable(res, "objectives_not_configured", "Durable objectives are not mounted on this service.");
    const cycle = typeof workProvider === "function" ? workProvider() : null;
    if (!cycle) return capabilityUnavailable(res, "work_cycle_not_configured", "The NEXUS work cycle is not mounted on this service.");
    const outcome = await cycle.stop({ objectiveId: req.params.id, by: "ax", reason: req.body?.reason || "stopped through the Ax command API" });
    res.status(outcome.ok === true ? 200 : (STATUS_BY_CODE[outcome.code] || 409)).json(outcome);
  }));

  route.post("/ax/command/agents/revoke", requireAx, serviceGuard(async (req, res) => {
    const cycle = typeof workProvider === "function" ? workProvider() : null;
    if (!cycle) return capabilityUnavailable(res, "work_cycle_not_configured", "The NEXUS work cycle is not mounted on this service.");
    const outcome = await cycle.revoke({ by: "ax", reason: req.body?.reason || "agent permissions revoked through the Ax command API" });
    await recordAudit({ event: "agents.revoked", actorDeviceId: "ax", targetDeviceId: null });
    res.json(outcome);
  }));

  // Restoration is explicit and audited: a durable revocation must not expire on its own.
  route.post("/ax/command/agents/restore", requireAx, serviceGuard(async (req, res) => {
    const cycle = typeof workProvider === "function" ? workProvider() : null;
    if (!cycle) return capabilityUnavailable(res, "work_cycle_not_configured", "The NEXUS work cycle is not mounted on this service.");
    if (typeof cycle.restore !== "function") return capabilityUnavailable(res, "work_cycle_not_configured", "This deployment does not support restoring agent permissions yet.");
    const outcome = await cycle.restore({ by: "ax", reason: req.body?.reason || "agent permissions restored through the Ax command API" });
    await recordAudit({ event: "agents.restored", actorDeviceId: "ax", targetDeviceId: null });
    res.json(outcome);
  }));

  route.get("/ax/command/agents", requireAx, serviceGuard(async (_req, res) => {
    const runtime = agents();
    if (!runtime) return capabilityUnavailable(res, "agents_not_configured", "The agent runtime is not mounted on this service.");
    const cycle = typeof workProvider === "function" ? workProvider() : null;
    const planner = typeof plannerProvider === "function" ? plannerProvider() : null;
    res.json({
      ok: true,
      agents: runtime.capabilityMatrix(),
      limits: runtime.limits,
      delegations: runtime.delegations(),
      revoked: typeof cycle?.revoked === "function" ? cycle.revoked() : null,
      // Null means deterministic planning. A model planner reports its provider/model and the shared
      // daily ledger, never a credential.
      planner: planner
        ? {
            mode: planner.mode || null,
            provider: planner.provider || null,
            model: planner.model || null,
            free: planner.free === true,
            budget: typeof planner.status === "function" ? await planner.status() : null
          }
        : null
    });
  }));

  route.post("/ax/command/agents/select", requireAx, serviceGuard(async (req, res) => {
    const runtime = agents();
    if (!runtime) return capabilityUnavailable(res, "agents_not_configured", "The agent runtime is not mounted on this service.");
    const objective = String(req.body?.objective || "").trim();
    if (!objective) return reply(res, { ok: false, code: "invalid_objective", error: "An objective is required." });
    res.json({ ok: true, selection: runtime.selectAgent(objective) });
  }));

  route.post("/ax/command/agents/delegate", requireAx, serviceGuard(async (req, res) => {
    const runtime = agents();
    if (!runtime) return capabilityUnavailable(res, "agents_not_configured", "The agent runtime is not mounted on this service.");
    const outcome = await runtime.delegateAndReview({
      objective: req.body?.objective,
      role: req.body?.role || null,
      depth: Math.max(0, Math.min(3, Number(req.body?.depth) || 0)),
      chain: Array.isArray(req.body?.chain) ? req.body.chain.slice(0, 8) : [],
      budgetUsd: req.body?.budgetUsd
    });
    res.status(outcome.envelope?.code === "unknown_agent" ? 400 : 200).json({ ok: outcome.ok === true, ...outcome });
  }));

  // --------------------------------------------------------------- phone state and capabilities
  async function readDeviceSnapshot(res) {
    // The provider is awaited, not invoked through resolveService: that helper calls synchronous
    // factories, and this one returns a promise from an async store read.
    const provider = typeof deviceStateProvider === "function" ? deviceStateProvider : null;
    if (!provider) {
      capabilityUnavailable(res, "device_state_not_configured", "Phone state is not mounted on this service.");
      return null;
    }
    let snapshot;
    try {
      snapshot = await provider();
    } catch (error) {
      console.error("DEVICE_STATE_PROBE_FAILED", String(error?.message || error));
      capabilityUnavailable(res, "device_state_unavailable", "Phone state could not be read.");
      return null;
    }
    if (!snapshot || snapshot.ok === false) {
      capabilityUnavailable(res, "device_state_unavailable", snapshot?.error || "Phone state could not be read.");
      return null;
    }
    return snapshot;
  }

  route.get("/ax/command/device/capabilities", requireAx, serviceGuard(async (_req, res) => {
    const snapshot = await readDeviceSnapshot(res);
    if (!snapshot) return undefined;
    res.json({ ok: true, capabilities: capabilityManifest({ device: snapshot.device }), manifestOnly: !snapshot.device });
  }));

  route.get("/ax/command/device/state", requireAx, serviceGuard(async (_req, res) => {
    const snapshot = await readDeviceSnapshot(res);
    if (!snapshot) return undefined;
    const state = deriveDeviceState({ device: snapshot.device, commands: snapshot.commands || [], now: Date.now() });
    const pairing = snapshot.pairing ? auditPairingLifecycle({ pairing: snapshot.pairing, device: snapshot.device, now: Date.now() }) : null;
    res.json({
      ok: true,
      state,
      pairing,
      guidance: pairing?.code ? pairingGuidance(pairing.code) : null
    });
  }));

  route.get("/ax/command/device/pairing/audit", requireAx, serviceGuard(async (_req, res) => {
    const snapshot = await readDeviceSnapshot(res);
    if (!snapshot) return undefined;
    const audit = auditPairingLifecycle({ pairing: snapshot.pairing || null, device: snapshot.device || null, now: Date.now() });
    res.json({ ok: true, audit, guidance: pairingGuidance(audit.code) });
  }));

  // ------------------------------------------------------------ monitoring and safe recovery
  route.get("/ax/command/recovery/incidents", requireAx, serviceGuard(async (req, res) => {
    const service = incidentService();
    if (!service) return capabilityUnavailable(res, "incidents_not_configured", "Incident history is not mounted on this service.");
    const listed = await service.list({ status: req.query?.status || "open", limit: req.query?.limit });
    if (listed.ok === false) return capabilityUnavailable(res, listed.code, "Incident history could not be read.");
    res.json({ ok: true, ...listed });
  }));

  route.post("/ax/command/recovery/scan", requireAx, serviceGuard(async (req, res) => {
    const service = recoveryService();
    if (!service) return capabilityUnavailable(res, "recovery_not_configured", "Self-monitoring is not mounted on this service.");
    const report = await service.scanAndRecord();
    // Mission 073: the same owner scan also feeds live subsystem observations into the bounded
    // self-healing engine. It only runs when the runtime mounted it; otherwise the legacy report
    // is unchanged.
    const healing = selfHealing();
    let selfHealingReport = null;
    if (healing) {
      try {
        selfHealingReport = await healing.scan({ autoExecute: req.body?.autoExecute !== false });
      } catch (error) {
        selfHealingReport = { ok: false, code: "self_healing_scan_failed", error: "Self-healing scan failed; no repair was claimed." };
      }
    }
    res.json({ ok: true, report, ...(selfHealingReport ? { selfHealing: selfHealingReport } : {}) });
  }));

  // Mission 073: bounded self-healing through the existing recovery surface and audit trail.
  route.get("/ax/command/recovery/self-healing", requireAx, serviceGuard(async (_req, res) => {
    res.set("cache-control", "no-store");
    const runtime = selfHealing();
    if (!runtime) return capabilityUnavailable(res, "self_healing_not_configured", "Self-healing runtime is not mounted on this service.");
    const view = await runtime.view();
    res.json(view);
  }));

  route.post("/ax/command/recovery/self-healing/scan", requireAx, serviceGuard(async (req, res) => {
    const runtime = selfHealing();
    if (!runtime) return capabilityUnavailable(res, "self_healing_not_configured", "Self-healing runtime is not mounted on this service.");
    const outcome = await runtime.scan({ autoExecute: req.body?.autoExecute !== false });
    if (outcome.ok === false) {
      return res.status(503).json({ ok: false, code: outcome.code || "self_healing_scan_failed", error: outcome.error || "Self-healing scan could not read real status." });
    }
    res.json(outcome);
  }));

  route.post("/ax/command/recovery/self-healing/proposals/:id/execute", requireAx, serviceGuard(async (req, res) => {
    const runtime = selfHealing();
    if (!runtime) return capabilityUnavailable(res, "self_healing_not_configured", "Self-healing runtime is not mounted on this service.");
    const proposal = runtime.getProposal(req.params.id);
    if (!proposal) return res.status(404).json({ ok: false, code: "proposal_not_found", error: "No self-healing proposal has that id." });
    let approval = null;
    let actor = "ax:" + (req.axRole || "command");
    // Autonomous low-risk actions can run with the Ax credential. Every other proposal needs the
    // owner's paired device, and the approval is bound to this exact proposal by the engine.
    if (proposal.requiresApproval) {
      const deviceId = await authorizeOwnerAction(req, res, "Self-healing repair approval");
      if (!deviceId) return undefined;
      approval = createOwnerApproval(proposal, { approvedBy: "owner:" + deviceId });
      actor = "owner:" + deviceId;
    }
    const outcome = await runtime.executeProposal(proposal.proposalId, { approval, actor });
    const status = outcome.ok ? 200 : ["owner_approval_required", "action_prohibited", "owner_approval_invalid", "owner_approval_reused", "owner_approval_expired"].includes(outcome.code) ? 403 : outcome.code === "proposal_not_found" ? 404 : 400;
    res.status(status).json(outcome);
  }));

  route.post("/ax/command/recovery/incidents/:id/recover", requireAx, serviceGuard(async (req, res) => {
    const deviceId = await authorizeOwnerAction(req, res, "Incident recovery");
    if (!deviceId) return undefined;
    const service = recoveryService();
    if (!service) return capabilityUnavailable(res, "recovery_not_configured", "Self-monitoring is not mounted on this service.");
    const outcome = await service.recover(req.params.id, { action: req.body?.action || null, by: "owner:" + deviceId });
    if (outcome?.ok !== false) {
      await recordAudit({ event: "incident.recovered", actorDeviceId: deviceId, targetDeviceId: req.params.id, action: req.body?.action || null });
    }
    res.status(outcome.ok ? 200 : STATUS_BY_CODE[outcome.code] || 400).json(outcome);
  }));

  // ------------------------------------------------------------------ memory intelligence
  route.get("/ax/command/memory/insights", requireAx, serviceGuard(async (req, res) => {
    const repository = memoryRepository();
    if (!repository) return memoryUnavailable(res);
    const project = projectOf(req);
    const entries = await repository.list({ project, limit: 200 });
    const insights = memoryInsights({ entries, objective: String(req.query?.q || ""), now: Date.now() });
    res.json({ ok: true, project, insights });
  }));

  // ------------------------------------------------------- security audit and scheduler contract
  const requireScheduler = markAuth(function requireScheduler(req, res, next) {
    const role = axRole(req);
    const manual = Boolean(anyAxToken) && role !== null;
    const external = Boolean(schedulerToken) && safeEqual(String(req.headers?.["x-scheduler-token"] || ""), schedulerToken);
    if (!manual && !external) {
      recordSecurity({ category: "auth.failure", severity: "medium", outcome: "denied", actor: "scheduler", summary: "Scheduler tick rejected: no valid scheduler or Ax credential" });
      return res.status(401).json({ ok: false, code: "scheduler_auth_required", error: "A scheduler token or Ax credential is required for a tick." });
    }
    // Preserve the verified Ax role for authorizeOwnerAction(), which must reject the command
    // token even when a valid scheduler header is also present.
    if (manual) req.axRole = role;
    next();
  }, AUTH_LEVELS.AUTHENTICATED, "requireScheduler");

  route.get("/ax/command/security/events", requireAx, serviceGuard(async (req, res) => {
    const service = securityService();
    if (!service) return capabilityUnavailable(res, "security_log_not_configured", "The security audit log is not mounted on this service.");
    const listed = await service.list({
      category: req.query?.category || null,
      severity: req.query?.severity || null,
      beforeSeq: req.query?.beforeSeq ?? null,
      limit: req.query?.limit
    });
    if (listed.ok === false) return capabilityUnavailable(res, listed.code, "The security audit log could not be read.");
    res.set("cache-control", "no-store");
    res.json(listed);
  }));

  route.get("/ax/command/security/integrity", requireAx, serviceGuard(async (req, res) => {
    const service = securityService();
    if (!service) return capabilityUnavailable(res, "security_log_not_configured", "The security audit log is not mounted on this service.");
    const verified = await service.integrity({ limit: req.query?.limit });
    if (verified.ok === false) return capabilityUnavailable(res, verified.code, "Security integrity could not be verified.");
    res.set("cache-control", "no-store");
    res.json(verified);
  }));

  route.get("/ax/command/provider/gateway", requireAx, serviceGuard(async (_req, res) => {
    const current = typeof providerGateway === "function" ? await providerGateway() : providerGateway;
    if (!current) {
      return capabilityUnavailable(res, "provider_gateway_not_configured", "The durable provider gateway is not attached to this service.");
    }
    res.set("cache-control", "no-store");
    res.json(current);
  }));

  // Read-only scheduler status. It accepts the same two credentials as the tick: the Ax command
  // bearer credential, or the scheduler token in `x-scheduler-token`. The scheduler token was
  // previously usable only for a tick, which left the credential with no read-only way to be
  // verified; this adds no new authority (a tick is strictly stronger) and performs no work.
  route.get("/ax/command/scheduler/status", requireScheduler, serviceGuard(async (_req, res) => {
    const scheduler = resolveService(schedulerProvider);
    if (!scheduler) return capabilityUnavailable(res, "scheduler_not_configured", "The scheduler contract is not mounted on this service.");
    res.json(await scheduler.status());
  }));

    // Owner-authenticated acknowledgement-only route. It persists and audits the acknowledgement but
  // NEVER resolves the scheduler, acquires a lock, begins a tick ledger or executes tasks. The later
  // authenticated tick path claims this durable acknowledgement exactly once.
  route.post("/ax/command/scheduler/overrun/acknowledge", requireScheduler, serviceGuard(async (req, res) => {
    const ownerDeviceId = await authorizeOwnerAction(req, res, "Scheduler overrun acknowledgement");
    if (!ownerDeviceId) return undefined;
    const auditActor = "owner:" + ownerDeviceId;

    // Fail closed without a verifier. No callback, signature, facts read or store write happens.
    if (!ownerVerifier || typeof ownerVerifier.verify !== "function") {
      return res.status(503).json({
        ok: false, acknowledged: false, ran: false, code: "overrun_ack_owner_required",
        error: "Scheduler overrun acknowledgement is unavailable: owner verification is not configured."
      });
    }
    const attestation = req.body?.attestation;
    if (attestation === undefined || attestation === null) {
      return res.status(400).json({
        ok: false, acknowledged: false, ran: false, code: "overrun_ack_required",
        error: "Scheduler overrun acknowledgement requires a signed owner attestation."
      });
    }
    const shape = validateAttestationShape(attestation);
    if (!shape.ok) {
      return res.status(400).json({
        ok: false, acknowledged: false, ran: false, code: "overrun_ack_malformed",
        error: "The owner attestation envelope is malformed."
      });
    }
    const nowMs = now();
    const issuedMs = Date.parse(attestation.issuedAt);
    if (!Number.isFinite(issuedMs) || issuedMs > nowMs + ACK_MAX_FUTURE_SKEW_MS) {
      return res.status(403).json({
        ok: false, acknowledged: false, ran: false, code: "overrun_ack_invalid_time",
        error: "The owner attestation time is not valid."
      });
    }
    const effectiveTtlMs = Math.min(ACK_TTL_MS, Number(ownerVerifier.ttlMs) > 0 ? Number(ownerVerifier.ttlMs) : ACK_TTL_MS);
    if (nowMs - issuedMs > effectiveTtlMs) {
      return res.status(403).json({
        ok: false, acknowledged: false, ran: false, code: "overrun_ack_expired",
        error: "The owner attestation has expired."
      });
    }
    if (!ACK_NONCE_RE.test(attestation.nonce)) {
      return res.status(400).json({
        ok: false, acknowledged: false, ran: false, code: "overrun_ack_invalid_nonce",
        error: "The owner attestation nonce is not valid."
      });
    }

    // Overrun facts come from a read-only facts provider. The scheduler provider is never resolved
    // here, so acknowledging an overrun cannot initialize execution resources or acquire a lock.
    if (typeof schedulerAckFactsProvider !== "function") {
      return res.status(503).json({
        ok: false, acknowledged: false, ran: false, code: "overrun_ack_replay_unavailable",
        error: "Scheduler overrun facts are unavailable; no acknowledgement was persisted."
      });
    }
    let facts;
    try {
      facts = factsFromStatus(await schedulerAckFactsProvider());
    } catch {
      facts = { ok: false, code: "scheduler_status_unavailable" };
    }
    if (!facts.ok) {
      return res.status(503).json({
        ok: false, acknowledged: false, ran: false, code: "overrun_ack_replay_unavailable",
        error: "Scheduler overrun facts are unavailable; no acknowledgement was persisted."
      });
    }
    if (facts.overrun !== true) {
      return res.status(409).json({
        ok: false, acknowledged: false, ran: false, code: "overrun_ack_not_applicable",
        error: "The latest scheduler run is not over budget; no acknowledgement was persisted."
      });
    }
    let statement;
    try {
      statement = acknowledgementStatement({
        previousRunId: facts.previousRunId,
        previousStartedAt: facts.previousStartedAt,
        previousFinishedAt: facts.previousFinishedAt,
        maxTickDurationMs: facts.maxTickDurationMs,
        ownerDeviceId
      });
    } catch {
      return res.status(503).json({
        ok: false, acknowledged: false, ran: false, code: "overrun_ack_replay_unavailable",
        error: "Scheduler overrun facts are incomplete; no acknowledgement was persisted."
      });
    }
    let verified;
    try {
      verified = ownerVerifier.verify(
        acknowledgementFields({ previousRunId: facts.previousRunId, statement }),
        attestation,
        { ttl: effectiveTtlMs, consumeReplay: false }
      );
    } catch {
      return res.status(503).json({
        ok: false, acknowledged: false, ran: false, code: "overrun_ack_replay_unavailable",
        error: "Owner attestation verification is unavailable; no acknowledgement was persisted."
      });
    }
    if (!verified || verified.ok !== true) {
      const mapped = overrunVerifierFailureCode(verified?.code);
      return res.status(overrunAckHttpStatus(mapped)).json({
        ok: false, acknowledged: false, ran: false, code: mapped,
        error: "The owner attestation was refused; no acknowledgement was persisted."
      });
    }
    const keyId = String(verified.keyId || attestation.keyId || "");
    const expiresAt = new Date(issuedMs + effectiveTtlMs).toISOString();
    const proof = buildAcknowledgementProof({
      keyId,
      nonce: attestation.nonce,
      ownerDeviceId,
      issuedAt: attestation.issuedAt,
      expiresAt,
      statement
    });
    const record = {
      nonce: attestation.nonce,
      ackKey: proof.ackKey,
      keyId: proof.keyId,
      ownerDeviceId,
      operation: "scheduler.overrun.acknowledge",
      previousRunId: facts.previousRunId,
      previousStartedAt: facts.previousStartedAt,
      previousFinishedAt: facts.previousFinishedAt,
      maxTickDurationMs: facts.maxTickDurationMs,
      statementHash: proof.statementHash,
      issuedAt: attestation.issuedAt,
      expiresAt,
      consumedAt: new Date(nowMs).toISOString()
    };

    // State transition 1: audit the verified acknowledgement ATTEMPT fail-closed, before any
    // persistence. This is not a success record. If audit is missing, throws, rejects or is not
    // affirmative, nothing is persisted and no acknowledgement can become claimable.
    let attemptAudit;
    try {
      if (!controls || typeof controls.audit !== "function") throw new Error("acknowledgement audit function is not configured");
      attemptAudit = await controls.audit({
        event: ACK_ATTEMPT_AUDIT_EVENT,
        actor: auditActor,
        subject: "scheduler",
        detail: "previous run " + facts.previousRunId + " " + facts.durationMs + "ms exceeded " + facts.maxTickDurationMs + "ms; verified owner acknowledgement attempt; pending persistence; not executable; no scheduler execution; ackKey=" + proof.ackKey + "; keyId=" + proof.keyId + "; ownerDeviceId=" + ownerDeviceId,
        outcome: "attempted"
      });
    } catch (error) {
      log?.warn?.("SCHEDULER_OVERRUN_ACK_AUDIT_FAILED " + String(error?.message || error).slice(0, 160));
      return res.status(500).json({
        ok: false, acknowledged: false, confirmed: false, ran: false, code: "overrun_ack_audit_failed",
        error: "The acknowledgement audit could not be recorded; no acknowledgement was persisted."
      });
    }
    if (!attemptAudit || attemptAudit.ok !== true) {
      log?.warn?.("SCHEDULER_OVERRUN_ACK_AUDIT_FAILED " + String(attemptAudit?.code || "not_affirmative").slice(0, 80));
      return res.status(500).json({
        ok: false, acknowledged: false, confirmed: false, ran: false, code: "overrun_ack_audit_failed",
        error: "The acknowledgement audit could not be recorded; no acknowledgement was persisted."
      });
    }

    // State transition 2: durable single-use persistence (migration 0036). The row is PENDING and
    // non-executable: the claim SQL requires a matching confirmed 0038 row. No scheduler execution,
    // lock or ledger begins here. A plain replay or database failure returns now, with no success
    // audit record; a replay of an exact prepared confirmation resumes that one prepared state.
    if (!schedulerAckStore ||
        typeof schedulerAckStore.beginAcknowledgement !== "function" ||
        typeof schedulerAckStore.prepareAcknowledgementConfirmation !== "function" ||
        typeof schedulerAckStore.getAcknowledgementConfirmation !== "function" ||
        typeof schedulerAckStore.confirmAcknowledgement !== "function") {
      return res.status(503).json({
        ok: false, acknowledged: false, confirmed: false, ran: false, code: "overrun_ack_replay_unavailable",
        error: "The acknowledgement store is unavailable; no acknowledgement was persisted."
      });
    }
    let begun;
    try {
      begun = await schedulerAckStore.beginAcknowledgement(record);
    } catch {
      begun = null;
    }
    const replayed = begun?.ok === false && begun?.code === "overrun_ack_replayed";
    if (!begun || (begun.ok !== true && !replayed) ||
        (begun.ok === true && (begun.state !== "pending" || begun.nonce !== record.nonce || begun.ackKey !== record.ackKey))) {
      return res.status(503).json({
        ok: false, acknowledged: false, confirmed: false, ran: false, code: "overrun_ack_replay_unavailable",
        error: "The acknowledgement store is unavailable; no acknowledgement was persisted."
      });
    }

    function cleanAuditField(value, max) {
      return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
    }

    let preparedConfirmation = null;
    let confirmationAudit = null;
    if (replayed) {
      // Replay of a spent nonce is refused unless this exact proof left an incomplete 'prepared'
      // confirmation. Resuming that same prepared state is an idempotent retry, not a new use.
      let existing;
      try {
        existing = await schedulerAckStore.getAcknowledgementConfirmation({
          nonce: record.nonce,
          ackKey: record.ackKey,
          statementHash: record.statementHash
        });
      } catch {
        existing = null;
      }
      if (!existing || existing.ok !== true || existing.state !== "prepared" ||
          existing.nonce !== record.nonce || existing.ackKey !== record.ackKey ||
          existing.statementHash !== record.statementHash ||
          !existing.audit || existing.audit.event !== ACK_CONFIRMATION_AUDIT_EVENT ||
          existing.audit.outcome !== ACK_CONFIRMATION_AUDIT_OUTCOME) {
        return res.status(409).json({
          ok: false, acknowledged: false, confirmed: false, ran: false, code: "overrun_ack_replayed",
          error: "The acknowledgement nonce was already used."
        });
      }
      preparedConfirmation = existing;
      confirmationAudit = {
        eventId: existing.audit.eventId,
        dedupeKey: existing.audit.dedupeKey,
        event: existing.audit.event,
        actor: existing.audit.actor,
        subject: existing.audit.subject,
        detail: existing.audit.detail,
        outcome: existing.audit.outcome
      };
    } else {
      // State transition 3: durable 'prepared' confirmation (migration 0038), still NOT executable.
      // It stores the exact prepared-confirmation audit payload that must become durable before
      // finalization. The audit event and outcome say 'prepared', never 'acknowledged', because a
      // later expiry or database failure can still leave this confirmation unconfirmed.
      const auditDetail = cleanAuditField(
        "owner acknowledgement confirmation prepared; not yet confirmed; finalization pending; not executable until confirmed; no scheduler execution; ackKey=" + proof.ackKey +
        "; keyId=" + proof.keyId + "; ownerDeviceId=" + ownerDeviceId +
        "; previous run " + facts.previousRunId + " " + facts.durationMs + "ms exceeded " + facts.maxTickDurationMs +
        "ms",
        500
      );
      const dedupeKey = cleanAuditField(acknowledgementAuditDedupeKey(proof.ackKey), 160);
      const newAudit = {
        eventId: controlEventIdFor(dedupeKey),
        dedupeKey,
        event: ACK_CONFIRMATION_AUDIT_EVENT,
        actor: cleanAuditField(auditActor, 80),
        subject: "scheduler",
        detail: auditDetail,
        outcome: ACK_CONFIRMATION_AUDIT_OUTCOME
      };
      let prepared;
      try {
        prepared = await schedulerAckStore.prepareAcknowledgementConfirmation({
          nonce: record.nonce,
          ackKey: record.ackKey,
          statementHash: record.statementHash,
          preparedAt: new Date(now()).toISOString(),
          audit: newAudit
        });
      } catch {
        prepared = null;
      }
      if (!prepared || prepared.ok !== true || prepared.state !== "prepared" ||
          prepared.nonce !== record.nonce || prepared.ackKey !== record.ackKey ||
          prepared.statementHash !== record.statementHash) {
        const raw = prepared?.ok === false && typeof prepared.code === "string" ? prepared.code : "";
        const code = ["overrun_ack_replayed", "overrun_ack_expired", "overrun_ack_confirmation_unavailable"].includes(raw)
          ? raw
          : "overrun_ack_confirmation_unavailable";
        return res.status(overrunAckHttpStatus(code)).json({
          ok: false, acknowledged: false, confirmed: false, ran: false, code,
          error: overrunAckErrorMessage(code)
        });
      }
      preparedConfirmation = prepared;
      confirmationAudit = newAudit;
    }

    // State transition 4: record the prepared-confirmation audit with a dedupe key bound to this
    // exact ack key. It honestly records preparation only, never final confirmation. If this
    // fails, the prepared row stays non-executable. A retry of the same signed proof resumes here;
    // the audit insert is idempotent by dedupe key.
    let confirmedAudit;
    try {
      if (!controls || typeof controls.audit !== "function") throw new Error("acknowledgement audit function is not configured");
      confirmedAudit = await controls.audit({
        eventId: confirmationAudit.eventId,
        dedupeKey: confirmationAudit.dedupeKey,
        event: confirmationAudit.event,
        actor: confirmationAudit.actor,
        subject: confirmationAudit.subject,
        detail: confirmationAudit.detail,
        outcome: confirmationAudit.outcome
      });
    } catch (error) {
      log?.warn?.("SCHEDULER_OVERRUN_ACK_AUDIT_FAILED " + String(error?.message || error).slice(0, 160));
      return res.status(500).json({
        ok: false, acknowledged: false, confirmed: false, ran: false, code: "overrun_ack_audit_failed",
        error: "The confirmation audit could not be recorded; the acknowledgement is not confirmed and cannot execute."
      });
    }
    if (!confirmedAudit || confirmedAudit.ok !== true) {
      log?.warn?.("SCHEDULER_OVERRUN_ACK_AUDIT_FAILED " + String(confirmedAudit?.code || "not_affirmative").slice(0, 80));
      return res.status(500).json({
        ok: false, acknowledged: false, confirmed: false, ran: false, code: "overrun_ack_audit_failed",
        error: "The confirmation audit could not be recorded; the acknowledgement is not confirmed and cannot execute."
      });
    }

    // State transition 5: durable finalization (migration 0038). This single atomic UPDATE moves
    // 'prepared' to 'confirmed' only if the exact prepared-confirmation audit row is already durable
    // and the nonce is unexpired. Only a confirmed row is executable by the tick claim. Failure
    // leaves the prepared row non-claimable and the audit row still says 'prepared'.
    let confirmed;
    try {
      confirmed = await schedulerAckStore.confirmAcknowledgement({
        nonce: record.nonce,
        ackKey: record.ackKey,
        statementHash: record.statementHash,
        confirmedAt: new Date(now()).toISOString()
      });
    } catch {
      confirmed = null;
    }
    if (!confirmed || confirmed.ok !== true || confirmed.state !== "confirmed" ||
        confirmed.nonce !== record.nonce || confirmed.ackKey !== record.ackKey ||
        confirmed.statementHash !== record.statementHash || typeof confirmed.confirmedAt !== "string") {
      const raw = confirmed?.ok === false && typeof confirmed.code === "string" ? confirmed.code : "";
      const code = ["overrun_ack_replayed", "overrun_ack_expired"].includes(raw) ? raw : "overrun_ack_confirmation_unavailable";
      return res.status(overrunAckHttpStatus(code)).json({
        ok: false, acknowledged: false, confirmed: false, ran: false, code,
        error: overrunAckErrorMessage(code)
      });
    }
    return res.status(200).json({
      ok: true,
      acknowledged: true,
      confirmed: true,
      ran: false,
      code: "overrun_ack_acknowledged",
      previousRunId: facts.previousRunId,
      ackKey: proof.ackKey,
      keyId: proof.keyId,
      expiresAt,
      acknowledgedAt: record.consumedAt,
      confirmedAt: confirmed.confirmedAt
    });
  }));

  // Authenticated scheduler tick path. A tick never acknowledges an overrun: acknowledgement is the
  // separate owner-only route above. When fresh read-only facts show an overrun, the tick atomically
  // claims ONE eligible persisted acknowledgement for exactly those facts before resolving the
  // scheduler. The bounded scheduler then revalidates the claimed acknowledgement against its own
  // fresh ledger facts and audit before any lock, ledger begin or task execution.
  route.post("/ax/command/scheduler/tick", requireScheduler, serviceGuard(async (req, res) => {
    if (req.body?.acknowledgeOverrun === true) {
      return res.status(409).json({
        ok: false, ran: false, code: "overrun_ack_route_required",
        error: "Scheduler overrun acknowledgement must use POST /ax/command/scheduler/overrun/acknowledge. A tick never acknowledges an overrun."
      });
    }
    // Authentication identifies the caller; it does not authorize execution. Refuse before
    // resolving the provider because provider construction may initialize resources or have effects.
    const refusal = await executionRefusal(controls);
    if (refusal) {
      return res.status(409).json({
        ok: false,
        ran: false,
        code: refusal.code || "control_unavailable",
        state: refusal.state ?? null,
        error: refusal.error || "Execution is not authorized."
      });
    }

    let claimedAcknowledgement = null;
    if (typeof schedulerAckFactsProvider === "function") {
      let facts;
      try {
        facts = factsFromStatus(await schedulerAckFactsProvider());
      } catch {
        facts = { ok: false, code: "scheduler_status_unavailable" };
      }
      if (facts.ok === true && facts.overrun === true) {
        if (!schedulerAckStore || typeof schedulerAckStore.claimAcknowledgement !== "function") {
          return res.status(503).json({
            ok: false, ran: false, code: "overrun_ack_claim_unavailable",
            error: overrunAckErrorMessage("overrun_ack_claim_unavailable")
          });
        }
        const allowedOwners = [...owners];
        if (!allowedOwners.length) {
          return res.status(403).json({
            ok: false, ran: false, code: "overrun_ack_owner_required",
            error: overrunAckErrorMessage("overrun_ack_owner_required")
          });
        }
        const claimNowMs = now();
        let claimed;
        try {
          claimed = await schedulerAckStore.claimAcknowledgement({
            previousRunId: facts.previousRunId,
            previousStartedAt: facts.previousStartedAt,
            previousFinishedAt: facts.previousFinishedAt,
            maxTickDurationMs: facts.maxTickDurationMs,
            allowedOwnerDeviceIds: allowedOwners,
            claimToken: randomUUID(),
            claimRunId: "claim_" + randomUUID(),
            claimedBy: "scheduler:tick",
            claimedAt: new Date(claimNowMs).toISOString(),
            nowMs: claimNowMs
          });
        } catch {
          claimed = null;
        }
        if (!claimed || claimed.ok !== true) {
          const raw = claimed?.ok === false && typeof claimed.code === "string" ? claimed.code : "";
          const allowed = [
            "overrun_ack_replayed", "overrun_ack_expired", "overrun_ack_binding_mismatch",
            "overrun_ack_owner_required", "overrun_ack_required",
            "overrun_ack_confirmation_required", "overrun_ack_claim_unavailable"
          ];
          const code = allowed.includes(raw) ? raw : "overrun_ack_claim_unavailable";
          return res.status(overrunAckHttpStatus(code)).json({
            ok: false, ran: false, code, error: overrunAckErrorMessage(code)
          });
        }
        claimedAcknowledgement = claimed.acknowledgement;
      }
    }

    const scheduler = resolveService(schedulerProvider);
    if (!scheduler) return capabilityUnavailable(res, "scheduler_not_configured", "The scheduler contract is not mounted on this service.");
    const outcome = await scheduler.tick({
      trigger: req.body?.trigger || (req.headers?.["x-scheduler-token"] ? "external" : "manual"),
      // Only a durably claimed acknowledgement travels to the bounded scheduler. The proof is the
      // repository-built metadata only: never the attestation MAC, request body or caller input.
      ...(claimedAcknowledgement ? { claimedAcknowledgement } : {})
    });
    const status = outcome?.ok === true ? 200 : overrunAckHttpStatus(outcome?.code);
    res.status(status).json(outcome);
  }));

  // ------------------------------------------------------------ autonomous supervisor (mission 040)
  //
  // Reading is a plain Ax capability. Running a pass is bounded and idempotent per cycle id. Raising
  // the autonomy level is NOT: only the device-capable bridge credential may raise it, because a
  // supervisor that can grant itself permission has no permission boundary at all. Lowering it is
  // always allowed, so anyone who notices a problem can reduce the blast radius immediately.
  route.get("/ax/command/supervisor", requireAx, serviceGuard(async (_req, res) => {
    const supervisor = resolveService(supervisorProvider);
    if (!supervisor) return capabilityUnavailable(res, "supervisor_not_configured", "The autonomous supervisor is not mounted on this service.");
    res.set("cache-control", "no-store");
    // An unreadable history is not an empty one: the body says so and the status code agrees.
    const described = await supervisor.describe({ eventLimit: 25 });
    res.status(described?.ok === false ? 503 : 200).json(described);
  }));

  route.post("/ax/command/supervisor/cycle", requireAx, serviceGuard(async (req, res) => {
    const supervisor = resolveService(supervisorProvider);
    if (!supervisor) return capabilityUnavailable(res, "supervisor_not_configured", "The autonomous supervisor is not mounted on this service.");
    const outcome = await supervisor.cycle({ trigger: String(req.body?.trigger || "ax").slice(0, 60) });
    res.status(outcome.ok === true ? 200 : 503).json(outcome);
  }));

  route.post("/ax/command/supervisor/autonomy", requireAx, serviceGuard(async (req, res) => {
    const supervisor = resolveService(supervisorProvider);
    if (!supervisor) return capabilityUnavailable(res, "supervisor_not_configured", "The autonomous supervisor is not mounted on this service.");
    const presented = String(req.headers?.authorization || "").replace(/^Bearer\s+/i, "").trim();
    const owner = Boolean(bridgeToken) && safeEqual(presented, bridgeToken);
    const outcome = await supervisor.setAutonomyLevel({ level: req.body?.level, by: owner ? "owner" : "ax" });
    res.status(outcome.ok === true ? 200 : 403).json(outcome);
  }));

  // ------------------------------------------------------------------ project intelligence
  route.get("/ax/command/projects", requireAx, serviceGuard(async (_req, res) => {
    const projects = resolveService(projectProvider);
    if (!projects) return capabilityUnavailable(res, "projects_not_configured", "Project intelligence is not mounted on this service.");
    res.json(await projects.list());
  }));

  route.get("/ax/command/projects/:id", requireAx, serviceGuard(async (req, res) => {
    const projects = resolveService(projectProvider);
    if (!projects) return capabilityUnavailable(res, "projects_not_configured", "Project intelligence is not mounted on this service.");
    const detail = await projects.detail(req.params.id);
    if (!detail) return reply(res, { ok: false, code: "not_found", error: "No project with that id." });
    res.json(detail);
  }));

  // ------------------------------------------- AX capability network (P1: reporting and approval)
  //
  // Capabilities, the supplier catalog, channel eligibility, the approval ledger and treasury
  // reporting. There is deliberately no purchase, order, transfer, OAuth or payout-execution route:
  // P1 stops at a quote decision and a request. Recording a settled amount or a payout observation
  // needs the owner device, so an agent cannot inflate the cash the treasury reports.
  const NETWORK_STATUS_BY_CODE = Object.freeze({
    not_found: 404,
    owner_required: 403,
    invalid_approval_kind: 400,
    invalid_approval_request: 400,
    secret_material_refused: 400,
    quote_expired: 409,
    quote_window_too_long: 400,
    duplicate_request: 409,
    duplicate_event: 409,
    already_decided: 409,
    already_consumed: 409,
    approval_expired: 409,
    not_approved: 409,
    approval_binding_mismatch: 409,
    approval_conflict: 409,
    invalid_revenue_state: 400,
    invalid_amount: 400,
    invalid_currency: 400,
    invalid_occurred_at: 400,
    invalid_payout_state: 400,
    revenue_id_required: 400,
    revenue_source_required: 400,
    cash_evidence_required: 400,
    payout_id_required: 400,
    unknown_capability: 400,
    refund_reference_required: 400,
    duplicate_refund: 409
  });

  const networkService = () => resolveService(networkProvider);

  // Mutating network calls get their own, stricter bucket on top of the shared command limiter. The
  // shared limiter bounds the process; this bounds how often one credential can create approvals or
  // move treasury figures, which is the abuse that matters on this surface. Reads keep the shared
  // limiter only, so a status poll is never starved by a write-heavy caller on another route.
  const networkWriteMax = positiveSetting(env.AX_NETWORK_WRITE_RATE_MAX, 60, 1);
  const networkWriteWindowMs = positiveSetting(env.AX_NETWORK_WRITE_RATE_WINDOW_MS, 60_000, 1000);
  const networkWriteBuckets = new Map();
  function takeNetworkWriteSlot(role) {
    const now = Date.now();
    const bucket = networkWriteBuckets.get(role);
    if (!bucket || now - bucket.start >= networkWriteWindowMs) {
      networkWriteBuckets.set(role, { start: now, count: 1 });
      return null;
    }
    bucket.count += 1;
    if (bucket.count <= networkWriteMax) return null;
    return { retryAfterMs: Math.max(0, networkWriteWindowMs - (now - bucket.start)), limit: networkWriteMax };
  }
  function networkWriteLimit(req, res, next) {
    const role = req.axRole || "unknown";
    const limited = takeNetworkWriteSlot(role);
    if (!limited) return next();
    recordSecurity({
      category: "auth.rate_limited",
      severity: "medium",
      outcome: "denied",
      actor: "ax:" + role + "-token",
      summary: "Rejected network write over the per-credential limit: " + String(req.method || "?") + " " + String(req.originalUrl || req.path || "?")
    });
    res.setHeader("retry-after", String(Math.ceil(limited.retryAfterMs / 1000)));
    return res.status(429).json({
      ok: false,
      code: "network_rate_limited",
      error: "Too many network writes in the current window; retry after " + Math.ceil(limited.retryAfterMs / 1000) + " seconds.",
      retryAfterMs: limited.retryAfterMs
    });
  }

  function networkUnavailable(res) {
    res.status(503).json({
      ok: false,
      code: "network_not_configured",
      error: "The AX capability network is not mounted on this service; nothing was read or written."
    });
  }

  function networkReply(res, outcome, created = false) {
    if (outcome?.ok) return res.status(created ? 201 : 200).json(outcome);
    const status = NETWORK_STATUS_BY_CODE[outcome?.code] || 400;
    return res.status(status).json({
      ok: false,
      code: outcome?.code || "invalid_request",
      error: outcome?.error || "The request could not be completed."
    });
  }

  route.get("/ax/command/network/status", requireAx, serviceGuard(async (_req, res) => {
    const service = networkService();
    if (!service) return networkUnavailable(res);
    res.json(await service.status());
  }));

  route.get("/ax/command/network/capabilities", requireAx, serviceGuard(async (_req, res) => {
    const service = networkService();
    if (!service) return networkUnavailable(res);
    res.json(await service.capabilities());
  }));

  route.get("/ax/command/network/suppliers", requireAx, serviceGuard(async (req, res) => {
    const service = networkService();
    if (!service) return networkUnavailable(res);
    res.json(await service.suppliers({
      layer: req.query?.layer || null,
      orderModel: req.query?.orderModel || null,
      country: req.query?.country || null
    }));
  }));

  route.get("/ax/command/network/suppliers/:id", requireAx, serviceGuard(async (req, res) => {
    const service = networkService();
    if (!service) return networkUnavailable(res);
    networkReply(res, await service.supplier(req.params.id));
  }));

  route.post("/ax/command/network/suppliers/fit", requireAx, serviceGuard(async (req, res) => {
    const service = networkService();
    if (!service) return networkUnavailable(res);
    res.json(await service.evaluateSupplier(req.body || {}));
  }));

  route.get("/ax/command/network/channels", requireAx, serviceGuard(async (_req, res) => {
    const service = networkService();
    if (!service) return networkUnavailable(res);
    res.json(await service.channels());
  }));

  route.post("/ax/command/network/channels/eligibility", requireAx, serviceGuard(async (req, res) => {
    const service = networkService();
    if (!service) return networkUnavailable(res);
    res.json(await service.evaluateChannel(req.body || {}));
  }));

  route.get("/ax/command/network/treasury", requireAx, serviceGuard(async (_req, res) => {
    const service = networkService();
    if (!service) return networkUnavailable(res);
    res.json(await service.treasury());
  }));

  route.get("/ax/command/network/treasury/events", requireAx, serviceGuard(async (req, res) => {
    const service = networkService();
    if (!service) return networkUnavailable(res);
    res.json(await service.revenueEvents({ limit: req.query?.limit }));
  }));

  route.post("/ax/command/network/treasury/events", requireAx, networkWriteLimit, serviceGuard(async (req, res) => {
    const service = networkService();
    if (!service) return networkUnavailable(res);
    const state = String(req.body?.state || "").trim().toLowerCase();
    let actor = "ax:" + (req.axRole || "unknown");
    // "Money is real" is an owner claim. An agent may record pipeline, but only the paired owner
    // device may move a figure into or out of cash. Refunds and reversals are included: an agent
    // that could post a refund could otherwise make the treasury report a loss that never happened.
    if (["settled", "available", "refunded", "reversed"].includes(state)) {
      const deviceId = await authorizeOwnerAction(req, res, "Recording settled cash");
      if (!deviceId) return undefined;
      actor = "owner:" + deviceId;
    }
    networkReply(res, await service.recordRevenue({ ...(req.body || {}), actor }), true);
  }));

  route.get("/ax/command/network/treasury/payouts", requireAx, serviceGuard(async (req, res) => {
    const service = networkService();
    if (!service) return networkUnavailable(res);
    res.json(await service.payouts({ limit: req.query?.limit }));
  }));

  // An observation, not a transfer: this records where a channel says a payout is. It cannot start,
  // change or cancel one, and it is owner-only because it changes reported in-transit cash.
  route.post("/ax/command/network/treasury/payouts", requireAx, networkWriteLimit, serviceGuard(async (req, res) => {
    const service = networkService();
    if (!service) return networkUnavailable(res);
    const deviceId = await authorizeOwnerAction(req, res, "Recording a payout observation");
    if (!deviceId) return undefined;
    networkReply(res, await service.recordPayout({ ...(req.body || {}), actor: "owner:" + deviceId }), true);
  }));

  route.post("/ax/command/network/approvals", requireAx, networkWriteLimit, serviceGuard(async (req, res) => {
    const service = networkService();
    if (!service) return networkUnavailable(res);
    // `requestedBy` comes from the authenticated surface, never from the body.
    const outcome = await service.requestApproval({
      ...(req.body || {}),
      requestedBy: "ax:" + (req.axRole || "unknown")
    });
    if (outcome?.ok !== false) {
      await recordAudit({ event: "network.approval.requested", actorDeviceId: "ax", targetDeviceId: outcome.approval?.id || null });
    }
    networkReply(res, outcome, outcome?.created === true);
  }));

  route.get("/ax/command/network/approvals", requireAx, serviceGuard(async (req, res) => {
    const service = networkService();
    if (!service) return networkUnavailable(res);
    res.json(await service.approvals({ status: req.query?.status || null, kind: req.query?.kind || null, limit: req.query?.limit }));
  }));

  route.get("/ax/command/network/approvals/:id", requireAx, serviceGuard(async (req, res) => {
    const service = networkService();
    if (!service) return networkUnavailable(res);
    networkReply(res, await service.approval(req.params.id));
  }));

  route.post("/ax/command/network/approvals/:id/approve", requireAx, networkWriteLimit, serviceGuard(async (req, res) => {
    const deviceId = await authorizeOwnerAction(req, res, "Approval decision");
    if (!deviceId) return undefined;
    const service = networkService();
    if (!service) return networkUnavailable(res);
    const outcome = await service.approve({ id: req.params.id, by: "owner:" + deviceId, reason: req.body?.reason || null });
    if (outcome?.ok !== false) {
      await recordAudit({ event: "network.approval.approved", actorDeviceId: deviceId, targetDeviceId: req.params.id });
    }
    networkReply(res, outcome);
  }));

  route.post("/ax/command/network/approvals/:id/deny", requireAx, networkWriteLimit, serviceGuard(async (req, res) => {
    const deviceId = await authorizeOwnerAction(req, res, "Approval denial");
    if (!deviceId) return undefined;
    const service = networkService();
    if (!service) return networkUnavailable(res);
    const outcome = await service.deny({ id: req.params.id, by: "owner:" + deviceId, reason: req.body?.reason || null });
    if (outcome?.ok !== false) {
      await recordAudit({ event: "network.approval.denied", actorDeviceId: deviceId, targetDeviceId: req.params.id });
    }
    networkReply(res, outcome);
  }));

  // Owner control surface. Authenticated with the same Ax credential as every other route; the
  // consequential actions (stop, reset, limits, cancel) additionally require the owner's paired
  // device, reusing the existing authorization path rather than a second one.
  let controlSurface = null;
  if (controls) {
    const requireOwnerDevice = async (req, res, next) => {
      const deviceId = await authorizeOwnerAction(req, res, "Execution control action");
      if (!deviceId) return undefined;
      req.ownerDeviceId = deviceId;
      return next();
    };
    controlSurface = registerControlRoutes(app, {
      requireAx,
      requireOwnerDevice,
      controls,
      scheduler,
      cockpit: cockpitProvider ? { load: cockpitProvider } : null,
      exceptions: exceptionProvider || null,
      readiness: readiness || null,
      avatar: avatar || null,
      acceptance: acceptance || null,
      audit: event => controls.audit(event),
      engine,
      taskRepository: store,
      log
    });
  }

  return { engine, registry: registryInstance, store: () => store, controlSurface };
}
