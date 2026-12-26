/**
 * Owner control routes.
 *
 * Every mutation in this module follows the same shape:
 *   1. authenticate (Ax credential) before anything else;
 *   2. for consequential controls, require the owner's paired device;
 *   3. apply the change through the module that owns that state;
 *   4. read the durable state back and return *that* — never an optimistic acknowledgement.
 *
 * The handlers are dependency-injected so the integration service supplies the real modules and the
 * tests can drive them without a network, a database or a real Express app.
 *
 * Authorization is never inferred from the request body: `by` is derived from the authenticated
 * surface. A missing dependency answers 503 with a machine code; it never answers 200 with invented
 * data, and a missing authentication middleware still mounts a deny-all guard rather than an open
 * route.
 */

import { WORKLOAD_LIBRARY, describeWorkloads } from "./ax-workloads.mjs";

const CONTROL_STATUS_BY_CODE = Object.freeze({
  not_found: 404,
  invalid_state: 409,
  invalid_transition: 409,
  invalid_limits: 400,
  unknown_limit: 400,
  task_owned_by_worker: 409,
  // The engine refuses a fenced cancellation with `claim_required`; the surface code is the same
  // documented refusal the runbook promises.
  claim_required: 409,
  approval_consumed: 409,
  queue_saturated: 429,
  queue_state_unavailable: 503,
  attempt_limit_reached: 409,
  conflict: 409,
  forbidden: 403,
  unauthorized: 401,
  control_unavailable: 503,
  scheduler_unavailable: 503,
  writer_control_unavailable: 503,
  writer_fence_unavailable: 503,
  writer_fence_read_failed: 503,
  writer_fence_write_failed: 503,
  writer_fence_key_invalid: 400,
  writer_invalid: 400,
  writer_fence_enabled_invalid: 400,
  writer_readback_unavailable: 503,
  cockpit_unavailable: 503,
  audit_unavailable: 503,
  task_store_unavailable: 503,
  exceptions_unavailable: 503,
  workload_unavailable: 503,
  readiness_unavailable: 503,
  avatar_unavailable: 503,
  acceptance_unavailable: 503,
  invalid_scenario: 400,
  live_work_present: 409
});

function statusFor(code) {
  return CONTROL_STATUS_BY_CODE[String(code || "")] || 400;
}

function unavailable(res, code, error) {
  return res.status(503).json({ ok: false, code, error });
}

function replyOutcome(res, outcome, extra = {}) {
  if (outcome?.ok) return res.json({ ok: true, ...extra, ...outcome, ...pickExtra(outcome) });
  return res.status(statusFor(outcome?.code)).json({
    ok: false,
    code: outcome?.code || "invalid_request",
    error: outcome?.error || "The control action could not be completed."
  });
}

/** Never echo an outcome's own `ok` twice; keep the route's envelope stable. */
function pickExtra(outcome) {
  if (!outcome || typeof outcome !== "object") return {};
  const { ok: _ok, code: _code, error: _error, ...rest } = outcome;
  return rest;
}

function actorOf(req) {
  const role = String(req?.axRole || "").trim();
  return role ? "ax:" + role.slice(0, 40) : "ax";
}

function reasonOf(req) {
  const reason = String(req?.body?.reason ?? "").trim();
  return reason ? reason.slice(0, 300) : null;
}

function intOrNull(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.floor(numeric) : null;
}

/**
 * Mount the control routes.
 *
 * @param {object} app                        Express-like app with get/post
 * @param {object} deps
 * @param {Function} deps.requireAx           Ax authentication middleware (req,res,next)
 * @param {Function} [deps.requireOwnerDevice] owner-device middleware (req,res,next); must call next()
 * @param {object}   deps.controls            execution-control plane (pause/resume/emergencyStop/reset/setLimits/snapshot)
 * @param {object}   [deps.scheduler]         bounded scheduler (configure/status)
 * @param {object}   deps.cockpit             { load(): Promise<payload> }
 * @param {object}   [deps.audit]             { events({limit}) } — falls back to controls.events
 * @param {object}   deps.engine              command engine with cancel()
 * @param {object}   deps.taskRepository      task repository with get()
 * @param {object}   [deps.exceptions]        { list({limit}) }
 * @param {object}   [deps.log]
 */
export function registerControlRoutes(app, deps = {}) {
  if (!app || typeof app.get !== "function" || typeof app.post !== "function") {
    throw new Error("registerControlRoutes needs an app with get() and post().");
  }
  const { controls = null, scheduler = null, writerControls = null, cockpit = null, audit = null, engine = null, taskRepository = null, exceptions = null, readiness = null, avatar = null, acceptance = null, log = console } = deps;

  const auth = typeof deps.requireAx === "function"
    ? deps.requireAx
    : (_req, res) => unavailable(res, "control_auth_unconfigured", "Control routes are not mounted: Ax authentication is not configured.");

  const owner = typeof deps.requireOwnerDevice === "function"
    ? deps.requireOwnerDevice
    : (_req, res) => unavailable(res, "owner_authorization_unconfigured", "Owner authorization is not configured on this service.");

  const mounted = [];

  function route(method, path, middlewares, handler) {
    const chain = [...middlewares, handler];
    if (method === "get") app.get(path, ...chain);
    else app.post(path, ...chain);
    mounted.push({ method: method.toUpperCase(), path });
  }

  async function snapshotOrUnavailable(res) {
    if (!controls || typeof controls.snapshot !== "function") {
      unavailable(res, "control_unavailable", "The execution-control plane is not mounted on this service.");
      return null;
    }
    let snapshot;
    try {
      snapshot = await controls.snapshot();
    } catch (error) {
      log?.warn?.("CONTROL_ROUTE: snapshot failed: " + String(error?.message || error).slice(0, 160));
      unavailable(res, "control_unavailable", "The execution-control state could not be read; nothing was changed.");
      return null;
    }
    if (!snapshot || snapshot.ok === false) {
      unavailable(res, "control_unavailable", "The execution-control state is unavailable; nothing was changed.");
      return null;
    }
    return snapshot;
  }

  // ---------------------------------------------------------------- pause / resume (Ax credential)
  route("post", "/ax/command/control/pause", [auth], async (req, res) => {
    if (!controls || typeof controls.pause !== "function") return unavailable(res, "control_unavailable", "The execution-control plane is not mounted on this service.");
    const outcome = await controls.pause({ by: actorOf(req), reason: reasonOf(req) });
    if (!outcome?.ok) return replyOutcome(res, outcome);
    const snapshot = await snapshotOrUnavailable(res);
    if (!snapshot) return undefined;
    return res.json({ ok: true, action: "pause", control: snapshot });
  });

  route("post", "/ax/command/control/resume", [auth], async (req, res) => {
    if (!controls || typeof controls.resume !== "function") return unavailable(res, "control_unavailable", "The execution-control plane is not mounted on this service.");
    const outcome = await controls.resume({ by: actorOf(req), reason: reasonOf(req) });
    if (!outcome?.ok) return replyOutcome(res, outcome);
    const snapshot = await snapshotOrUnavailable(res);
    if (!snapshot) return undefined;
    return res.json({ ok: true, action: "resume", control: snapshot });
  });

  // ------------------------------------------------------- consequential controls (owner device)
  route("post", "/ax/command/control/stop", [auth, owner], async (req, res) => {
    if (!controls || typeof controls.emergencyStop !== "function") return unavailable(res, "control_unavailable", "The execution-control plane is not mounted on this service.");
    const outcome = await controls.emergencyStop({ by: "owner", reason: reasonOf(req) || "emergency stop from cockpit" });
    if (!outcome?.ok) return replyOutcome(res, outcome);
    const snapshot = await snapshotOrUnavailable(res);
    if (!snapshot) return undefined;
    return res.json({ ok: true, action: "stop", control: snapshot });
  });

  route("post", "/ax/command/control/reset", [auth, owner], async (req, res) => {
    if (!controls || typeof controls.reset !== "function") return unavailable(res, "control_unavailable", "The execution-control plane is not mounted on this service.");
    const outcome = await controls.reset({ by: "owner", reason: reasonOf(req) || "reset from cockpit" });
    if (!outcome?.ok) return replyOutcome(res, outcome);
    const snapshot = await snapshotOrUnavailable(res);
    if (!snapshot) return undefined;
    return res.json({ ok: true, action: "reset", control: snapshot });
  });

  route("post", "/ax/command/control/limits", [auth, owner], async (req, res) => {
    if (!controls || typeof controls.setLimits !== "function") return unavailable(res, "control_unavailable", "The execution-control plane is not mounted on this service.");
    // State, timestamps and versions are not limits: strip them so a control call cannot smuggle a
    // state change through the limits route. The control plane validates and bounds the rest.
    const body = req?.body && typeof req.body === "object" ? req.body : {};
    const patch = { ...body };
    for (const key of ["state", "version", "pausedAt", "pausedBy", "pauseReason", "stoppedAt", "stoppedBy", "stopReason", "updatedAt", "reason"]) delete patch[key];
    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ ok: false, code: "unknown_limit", error: "No limit values were supplied." });
    }
    const outcome = await controls.setLimits(patch, { by: "owner" });
    if (!outcome?.ok) return replyOutcome(res, outcome);
    const snapshot = await snapshotOrUnavailable(res);
    if (!snapshot) return undefined;
    return res.json({ ok: true, action: "limits", control: snapshot });
  });

  route("post", "/ax/command/control/cancel/:id", [auth, owner], async (req, res) => {
    if (!engine || typeof engine.cancel !== "function") return unavailable(res, "task_store_unavailable", "The command engine is not mounted on this service.");
    const taskId = String(req?.params?.id || "").trim();
    if (!taskId) return res.status(400).json({ ok: false, code: "task_id_required", error: "A task id is required." });
    const reason = reasonOf(req) || "cancelled from cockpit";
    const outcome = await engine.cancel({ taskId, by: "owner", reason });
    let recorded = null;
    if (typeof audit?.record === "function") {
      try {
        recorded = await audit.record({
          event: outcome?.ok ? "control.cancel" : "control.cancel_refused",
          actor: "owner",
          subject: "task:" + taskId,
          detail: reason,
          outcome: outcome?.ok ? "cancelled" : String(outcome?.code || "refused")
        });
      } catch (error) {
        // The cancellation already happened; a failed audit is reported, never converted into a
        // second state change or an optimistic success.
        log?.warn?.("CONTROL_ROUTE: cancel audit failed: " + String(error?.message || error).slice(0, 160));
        recorded = { ok: false, code: "audit_failed" };
      }
    }
    if (!outcome?.ok) return replyOutcome(res, outcome);
    // Read the durable task back; the owner sees the stored state, not what the request asked for.
    let task = outcome.task ?? null;
    if (taskRepository && typeof taskRepository.get === "function") {
      try {
        const stored = await taskRepository.get(taskId);
        if (stored) task = stored;
      } catch (error) {
        log?.warn?.("CONTROL_ROUTE: task read-back failed: " + String(error?.message || error).slice(0, 160));
      }
    }
    return res.json({ ok: true, action: "cancel", task, audited: recorded !== null && recorded?.ok !== false });
  });

  // -------------------------------------------------------------------------------- scheduler
  // ------------------------------------------------------------------- writer fences (owner)
  route("post", "/ax/command/control/writer-fence", [auth, owner], async (req, res) => {
    if (!writerControls || typeof writerControls.setFence !== "function") {
      return unavailable(res, "writer_control_unavailable", "Writer controls are not mounted on this service.");
    }
    const body = req?.body && typeof req.body === "object" ? req.body : {};
    const writer = String(body.writer || "").trim();
    if (!["taskSweeper", "githubIntake", "contentAutonomous"].includes(writer)) {
      return res.status(400).json({ ok: false, code: "writer_invalid", error: "writer must be taskSweeper, githubIntake or contentAutonomous." });
    }
    if (typeof body.enabled !== "boolean") {
      return res.status(400).json({ ok: false, code: "writer_fence_enabled_invalid", error: "enabled must be a boolean." });
    }
    const outcome = await writerControls.setFence({ writer, enabled: body.enabled, reason: reasonOf(req), by: actorOf(req) });
    if (!outcome?.ok) return replyOutcome(res, outcome);
    let audited = false;
    if (controls && typeof controls.audit === "function") {
      try {
        const recorded = await controls.audit({
          event: "writer.fence.set",
          actor: actorOf(req),
          subject: "writer:" + writer,
          detail: (body.enabled ? "enabled" : "disabled") + (reasonOf(req) ? ": " + reasonOf(req) : ""),
          outcome: "applied"
        });
        audited = recorded !== null && recorded?.ok !== false;
      } catch (error) {
        log?.warn?.("CONTROL_ROUTE: writer fence audit failed: " + String(error?.message || error).slice(0, 160));
      }
    }
    return res.json({ ok: true, action: "writer-fence", writer, fence: outcome.fence, status: outcome.status, audited });
  });

  route("post", "/ax/command/control/scheduler", [auth, owner], async (req, res) => {
    if (!scheduler || typeof scheduler.configure !== "function") return unavailable(res, "scheduler_unavailable", "The bounded scheduler is not mounted on this service.");
    const body = req?.body && typeof req.body === "object" ? req.body : {};
    const patch = {};
    for (const key of ["enabled", "intervalMs", "maxTasksPerTick", "maxTickDurationMs", "failureThreshold"]) {
      if (body[key] !== undefined) patch[key] = body[key];
    }
    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ ok: false, code: "invalid_request", error: "No scheduler settings were supplied." });
    }
    const outcome = await scheduler.configure(patch, { by: "owner" });
    if (!outcome?.ok) return replyOutcome(res, outcome);
    const status = typeof scheduler.status === "function" ? await scheduler.status() : null;
    if (!status?.ok) return unavailable(res, "scheduler_unavailable", "The scheduler configuration was written but its status could not be read.");
    return res.json({ ok: true, action: "scheduler", scheduler: status });
  });

  // ------------------------------------------------------------------------------- read routes
  route("get", "/ax/command/control/events", [auth], async (req, res) => {
    const source = audit && typeof audit.events === "function" ? audit : controls && typeof controls.events === "function" ? controls : null;
    if (!source) return unavailable(res, "audit_unavailable", "The control audit log is not mounted on this service.");
    const limit = Math.max(1, Math.min(200, intOrNull(req?.query?.limit) ?? 50));
    const listed = await source.events({ limit });
    if (listed?.ok === false) return replyOutcome(res, listed);
    const events = Array.isArray(listed) ? listed : Array.isArray(listed?.events) ? listed.events : null;
    if (!events) return unavailable(res, "audit_unavailable", "The control audit log returned no readable list.");
    return res.json({ ok: true, count: events.length, events: events.slice(0, limit) });
  });

  route("get", "/ax/command/control/exceptions", [auth], async (req, res) => {
    if (!exceptions || typeof exceptions.list !== "function") {
      return unavailable(res, "exceptions_unavailable", "The exception feed is not mounted on this service.");
    }
    const limit = Math.max(1, Math.min(200, intOrNull(req?.query?.limit) ?? 25));
    const listed = await exceptions.list({ limit });
    if (listed?.ok === false) return replyOutcome(res, listed);
    const items = Array.isArray(listed) ? listed : Array.isArray(listed?.exceptions) ? listed.exceptions : null;
    if (!items) return unavailable(res, "exceptions_unavailable", "The exception feed returned no readable list.");
    return res.json({ ok: true, count: items.length, exceptions: items.slice(0, limit) });
  });

  // Business-workload readiness. The definitions live in ax-workloads.mjs; this route only projects
  // them, so there is no second catalogue. `executionReady` is reported as null when the workload
  // module does not declare it: planning readiness is not execution readiness.
  route("get", "/ax/command/control/workloads", [auth], (_req, res) => {
    let summary;
    try {
      summary = describeWorkloads();
    } catch (error) {
      log?.warn?.("CONTROL_ROUTE: workload catalogue failed: " + String(error?.message || error).slice(0, 160));
      return unavailable(res, "workload_unavailable", "The workload catalogue could not be read.");
    }
    const readiness = new Map((summary?.ready || []).map(item => [item.kind, item]));
    const workloads = Object.values(WORKLOAD_LIBRARY).map(workload => {
      const ready = readiness.get(workload.kind) || {};
      return {
        kind: workload.kind,
        objective: workload.objective,
        adapter: ready.adapter ?? workload.adapter ?? null,
        riskClass: ready.riskClass ?? workload.riskClass ?? null,
        requiresApproval: ready.requiresApproval ?? null,
        externalActions: Array.isArray(workload.externalActions) ? workload.externalActions.length : null,
        requiredEvidence: Array.isArray(workload.requiredEvidence) ? workload.requiredEvidence.slice(0, 8) : [],
        economics: workload.economics ? { ...workload.economics, estimate: true } : null,
        // Never inferred from `requiresApproval`: only an explicit declaration counts.
        executionReady: typeof workload.executionReady === "boolean" ? workload.executionReady : null
      };
    });
    return res.json({ ok: true, count: workloads.length, kinds: summary?.kinds || [], workloads });
  });

  // ------------------------------------------------------- owner readiness, avatar and acceptance
  // Readiness is a projection of facts other modules already reported; it is never computed from a
  // default. An unwired dependency answers 503 rather than rendering a healthy-looking page.
  route("get", "/ax/command/readiness", [auth], async (_req, res) => {
    if (!readiness || typeof readiness.load !== "function") {
      return unavailable(res, "readiness_unavailable", "Readiness is not mounted on this service.");
    }
    let payload;
    try {
      payload = await readiness.load();
    } catch (error) {
      log?.warn?.("CONTROL_ROUTE: readiness failed: " + String(error?.message || error).slice(0, 160));
      return unavailable(res, "readiness_unavailable", "Readiness could not be read.");
    }
    if (!payload || payload.ok === false) return unavailable(res, "readiness_unavailable", "Readiness is unavailable.");
    res.set?.("cache-control", "no-store");
    return res.json(payload);
  });

  route("get", "/ax/command/control/avatar", [auth], async (_req, res) => {
    if (!avatar || typeof avatar.load !== "function") {
      return unavailable(res, "avatar_unavailable", "The AX avatar state is not mounted on this service.");
    }
    let payload;
    try {
      payload = await avatar.load();
    } catch (error) {
      log?.warn?.("CONTROL_ROUTE: avatar state failed: " + String(error?.message || error).slice(0, 160));
      return unavailable(res, "avatar_unavailable", "The AX avatar state could not be read.");
    }
    const avatarState = payload && typeof payload === "object" && payload.avatar ? payload.avatar : payload;
    if (!avatarState || avatarState.ok === false) return unavailable(res, "avatar_unavailable", "The AX avatar state is unavailable.");
    res.set?.("cache-control", "no-store");
    return res.json({ ok: true, avatar: avatarState });
  });

  route("get", "/ax/command/acceptance", [auth], (_req, res) => {
    if (!acceptance || typeof acceptance.scenarios !== "function") {
      return unavailable(res, "acceptance_unavailable", "Acceptance mode is not mounted on this service.");
    }
    let scenarios;
    try {
      scenarios = acceptance.scenarios();
    } catch (error) {
      log?.warn?.("CONTROL_ROUTE: acceptance scenarios failed: " + String(error?.message || error).slice(0, 160));
      return unavailable(res, "acceptance_unavailable", "Acceptance scenarios could not be read.");
    }
    if (!Array.isArray(scenarios)) return unavailable(res, "acceptance_unavailable", "Acceptance scenarios returned no list.");
    const lastRuns = typeof acceptance.lastRuns === "function" ? acceptance.lastRuns({ limit: 10 }) : [];
    return res.json({ ok: true, count: scenarios.length, scenarios, lastRuns });
  });

  route("post", "/ax/command/acceptance/run", [auth, owner], async (req, res) => {
    if (!acceptance || typeof acceptance.run !== "function") {
      return unavailable(res, "acceptance_unavailable", "Acceptance mode is not mounted on this service.");
    }
    const scenario = String(req?.body?.scenario || "").trim();
    if (!scenario) return res.status(400).json({ ok: false, code: "invalid_scenario", error: "A scenario is required." });
    const outcome = await acceptance.run({ scenario, actor: "owner" });
    return replyOutcome(res, outcome);
  });

  route("post", "/ax/command/acceptance/reset", [auth, owner], async (req, res) => {
    if (!acceptance || typeof acceptance.reset !== "function") {
      return unavailable(res, "acceptance_unavailable", "Acceptance mode is not mounted on this service.");
    }
    const outcome = await acceptance.reset({ actor: "owner" });
    return replyOutcome(res, outcome);
  });

  route("get", "/ax/command/cockpit", [auth], async (_req, res) => {
    if (!cockpit || typeof cockpit.load !== "function") return unavailable(res, "cockpit_unavailable", "The cockpit is not mounted on this service.");
    let payload;
    try {
      payload = await cockpit.load();
    } catch (error) {
      log?.warn?.("CONTROL_ROUTE: cockpit load failed: " + String(error?.message || error).slice(0, 160));
      return unavailable(res, "cockpit_unavailable", "The cockpit state could not be read.");
    }
    if (!payload || payload.ok === false) return unavailable(res, "cockpit_unavailable", "The cockpit state is unavailable.");
    res.set?.("cache-control", "no-store");
    return res.json(payload);
  });

  return Object.freeze({ mounted: Object.freeze(mounted), paths: Object.freeze(mounted.map(item => item.path)) });
}
