/**
 * Single owner of writer control state: fence reads/writes, runtime apply and readback.
 *
 * `status()` returns one object `{controls, inventory}`. The three controls are taskSweeper,
 * githubIntake and contentAutonomous. Missing or malformed fence state is reported as unknown and
 * never as stopped.
 */
import {
  WRITER_FENCE_KEYS,
  WRITER_INVENTORY_REQUIREMENTS,
  buildWriterInventory,
  resolveWriterFence
} from "./ax-writer-inventory.mjs";

const WRITER_TO_CONTROL = Object.freeze({
  taskSweeper: "taskSweeper",
  githubIntake: "githubIntake",
  contentAutonomous: "contentAutonomous"
});

function cleanReason(value) {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, 300) : null;
}

function taskSweeperReadback(status) {
  if (!status || typeof status !== "object" || status.observed !== true || status.source !== "system_status") {
    return { observed: false, source: "system_status", fenceReadable: false, configuredEnabled: false, fenceEnabled: false, effectiveEnabled: false, timerRunning: false, inFlight: false, intervalMs: null, lastCheckAt: null, lastRunAt: null, lastResult: null };
  }
  return {
    observed: true,
    source: "system_status",
    fenceReadable: status.fenceReadable === true,
    configuredEnabled: status.configuredEnabled === true,
    fenceEnabled: status.fenceEnabled === true,
    effectiveEnabled: status.effectiveEnabled === true,
    timerRunning: status.timerRunning === true,
    inFlight: status.inFlight === true,
    intervalMs: Number.isFinite(status.intervalMs) ? status.intervalMs : null,
    lastCheckAt: status.lastCheckAt || null,
    lastRunAt: status.lastRunAt || null,
    lastResult: status.lastResult || null
  };
}

const CONTENT_READBACK_BOOLEAN_FIELDS = Object.freeze([
  "configuredScheduler", "inProcessRequested", "routeTokenConfigured",
  "fenceReadable", "fenceEnabled", "effectiveEnabled", "timerRunning", "routeEnabled"
]);

function unknownContentReadback() {
  return {
    observed: false, source: "system_status", configuredScheduler: false, inProcessRequested: false,
    routeTokenConfigured: false, fenceReadable: false, fenceEnabled: false, effectiveEnabled: false,
    timerRunning: false, routeEnabled: false
  };
}

function contentReadback(status) {
  if (!status || typeof status !== "object" || Array.isArray(status) ||
      status.observed !== true || status.source !== "system_status") {
    return unknownContentReadback();
  }
  if (!CONTENT_READBACK_BOOLEAN_FIELDS.every(field => typeof status[field] === "boolean")) {
    return unknownContentReadback();
  }
  return {
    observed: true,
    source: "system_status",
    configuredScheduler: status.configuredScheduler,
    inProcessRequested: status.inProcessRequested,
    routeTokenConfigured: status.routeTokenConfigured,
    fenceReadable: status.fenceReadable,
    fenceEnabled: status.fenceEnabled,
    effectiveEnabled: status.effectiveEnabled,
    timerRunning: status.timerRunning,
    routeEnabled: status.routeEnabled
  };
}

function observationFor(requirement, fenceStatus, evidence) {
  return {
    observed: true,
    source: requirement.source,
    control: requirement.control,
    statusReadback: requirement.statusSurface,
    fence: { status: fenceStatus, evidence }
  };
}

function statusObservation(requirement, state, { stopFields, unfencedFields, evidencePrefix }) {
  if (!state || state.observed !== true || state.fenceReadable !== true) {
    return observationFor(requirement, "unknown", evidencePrefix + ":fence_unreadable_or_unknown");
  }
  const unfenced = unfencedFields.some(field => state[field] === true);
  if (unfenced) {
    return observationFor(requirement, "unfenced", evidencePrefix + ":active_state_observed");
  }
  const allStopped = stopFields.every(field => state[field] === false);
  if (allStopped) {
    return observationFor(requirement, "fenced", evidencePrefix + ":stopped_readback_verified");
  }
  return observationFor(requirement, "unknown", evidencePrefix + ":stopped_state_incomplete");
}

export function createWriterControls({
  fences,
  taskSweeper = null,
  contentEngine = null,
  githubIntakeStatus = null,
  env = process.env,
  routeMounted = true,
  now = () => new Date().toISOString(),
  log = console
} = {}) {
  let lastStartError = null;

  function configuredGithub() {
    if (typeof githubIntakeStatus === "function") {
      try {
        const status = githubIntakeStatus(env);
        if (status && typeof status === "object") return status;
      } catch {
        /* fall through to fail-closed defaults */
      }
    }
    return { flagEnabled: false, configured: false, missing: ["HABITAT_GITHUB_WEBHOOK_SECRET", "HABITAT_GITHUB_ACTOR_IDS", "HABITAT_GITHUB_REPO", "HABITAT_GITHUB_ISSUES"] };
  }

  async function readResolved(writer) {
    const key = WRITER_FENCE_KEYS[writer];
    const result = fences && typeof fences.read === "function"
      ? await fences.read(key).catch(() => ({ ok: false, readable: false, code: "writer_fence_read_failed", key }))
      : { ok: false, readable: false, code: "writer_fence_unavailable", key };
    if (!result || result.readable !== true) {
      return {
        writer,
        key,
        readable: false,
        enabled: false,
        state: "unknown",
        code: result?.code || "writer_fence_read_failed",
        fence: undefined,
        updatedAt: null,
        updatedBy: null
      };
    }
    if (result.exists === false || result.fence === null) {
      const resolved = resolveWriterFence({ configuredEnabled: true, fence: null });
      return { writer, key, readable: true, enabled: false, state: resolved.state, code: null, fence: null, updatedAt: result.updatedAt || null, updatedBy: result.updatedBy || null };
    }
    const resolved = resolveWriterFence({ configuredEnabled: true, fence: result.fence });
    return {
      writer,
      key,
      readable: resolved.readable,
      enabled: resolved.enabled,
      state: resolved.state,
      code: resolved.code || null,
      fence: result.fence,
      updatedAt: result.updatedAt || null,
      updatedBy: result.updatedBy || null
    };
  }

  async function checkTaskSweeperFence() {
    const resolved = await readResolved("taskSweeper");
    return { readable: resolved.readable === true, enabled: resolved.readable === true && resolved.enabled === true, state: resolved.state, code: resolved.code };
  }

  async function checkGithubIntakeFence() {
    const resolved = await readResolved("githubIntake");
    return { readable: resolved.readable === true, enabled: resolved.readable === true && resolved.enabled === true, state: resolved.state, code: resolved.code };
  }

  async function status() {
    const prepared = {};
    for (const writer of Object.keys(WRITER_FENCE_KEYS)) prepared[writer] = await readResolved(writer);
    const tsResolved = prepared.taskSweeper;
    const giResolved = prepared.githubIntake;
    const caResolved = prepared.contentAutonomous;

    const tsStatus = taskSweeperReadback(typeof taskSweeper?.status === "function" ? taskSweeper.status() : null);
    // Live D1 readback is authoritative for fence fields; runtime timer state is separate.
    tsStatus.fenceReadable = tsResolved.readable === true;
    tsStatus.fenceEnabled = tsResolved.readable === true && tsResolved.enabled === true;
    tsStatus.effectiveEnabled = tsStatus.configuredEnabled && tsStatus.fenceReadable && tsStatus.fenceEnabled;

    const gh = configuredGithub();
    const flagEnabled = gh.flagEnabled === true;
    const configured = gh.configured === true;
    const missing = Array.isArray(gh.missing) ? gh.missing.map(value => String(value).slice(0, 100)) : [];
    const giStatus = {
      observed: true,
      source: "system_status",
      flagEnabled,
      configured,
      missing,
      fenceReadable: giResolved.readable === true,
      fenceEnabled: giResolved.readable === true && giResolved.enabled === true,
      effectiveEnabled: flagEnabled && configured && giResolved.readable === true && giResolved.enabled === true,
      routeMounted: routeMounted === true
    };

    let engineStatus;
    try {
      engineStatus = contentEngine && typeof contentEngine.autonomousStatus === "function"
        ? contentReadback(contentEngine.autonomousStatus())
        : contentReadback(null);
    } catch (error) {
      log?.warn?.("WRITER_CONTROLS_CONTENT_READBACK_FAILED", String(error?.message || error).slice(0, 160));
      engineStatus = contentReadback(null);
    }
    if (engineStatus.observed === true) {
      const runtimeFenceReadable = engineStatus.fenceReadable === true;
      const runtimeRouteEnabled = engineStatus.routeEnabled === true;
      // An engine-reported unreadable fence must stay unreadable: D1 cannot upgrade it to verified stopped.
      engineStatus.fenceReadable = runtimeFenceReadable && caResolved.readable === true;
      engineStatus.fenceEnabled = engineStatus.fenceReadable && caResolved.enabled === true;
      engineStatus.effectiveEnabled = engineStatus.configuredScheduler && engineStatus.inProcessRequested && engineStatus.fenceReadable && engineStatus.fenceEnabled;
      // Never hide an engine-reported live route behind a disabled/stale fence readback.
      engineStatus.routeEnabled = runtimeFenceReadable
        ? runtimeRouteEnabled || (engineStatus.routeTokenConfigured && engineStatus.fenceReadable && engineStatus.fenceEnabled)
        : runtimeRouteEnabled;
    } else {
      engineStatus = unknownContentReadback();
    }

    const tokenConfigured = Boolean(String(env?.HABITAT_CONTENT_API_TOKEN || "").trim());
    const contentApiToken = { observed: true, source: "system_status", configured: tokenConfigured };

    const requirements = new Map();
    for (const requirement of WRITER_INVENTORY_REQUIREMENTS) requirements.set(requirement.id, requirement);
    const observations = {};
    const add = (id, observation) => { if (observation) observations[id] = observation; };
    if (requirements.has("taskSweeper")) {
      add("taskSweeper", statusObservation(requirements.get("taskSweeper"), tsStatus, {
        stopFields: ["configuredEnabled", "fenceEnabled", "effectiveEnabled", "timerRunning", "inFlight"].filter(field => field !== "configuredEnabled"),
        unfencedFields: ["effectiveEnabled", "timerRunning", "inFlight"],
        evidencePrefix: "task_sweeper:" + WRITER_FENCE_KEYS.taskSweeper
      }));
    }
    if (requirements.has("githubWebhookIntake")) {
      const ghStop = giStatus.fenceReadable && !giStatus.fenceEnabled && !giStatus.effectiveEnabled;
      const ghUnfenced = giStatus.fenceReadable && (giStatus.fenceEnabled || giStatus.effectiveEnabled);
      add("githubWebhookIntake", observationFor(
        requirements.get("githubWebhookIntake"),
        ghStop ? "fenced" : ghUnfenced ? "unfenced" : "unknown",
        ghStop ? "github_intake:" + WRITER_FENCE_KEYS.githubIntake + ":fence_disabled" : ghUnfenced ? "github_intake:open_or_fence_enabled" : "github_intake_fence_unreadable_or_unknown"
      ));
    }
    if (requirements.has("contentAutonomousScheduler")) {
      add("contentAutonomousScheduler", statusObservation(requirements.get("contentAutonomousScheduler"), engineStatus, {
        stopFields: ["fenceEnabled", "effectiveEnabled", "timerRunning"],
        unfencedFields: ["fenceEnabled", "effectiveEnabled", "timerRunning"],
        evidencePrefix: "content_autonomous:" + WRITER_FENCE_KEYS.contentAutonomous
      }));
    }
    if (requirements.has("contentAutonomousRoute")) {
      add("contentAutonomousRoute", statusObservation(requirements.get("contentAutonomousRoute"), engineStatus, {
        stopFields: ["fenceEnabled", "effectiveEnabled", "routeEnabled"],
        unfencedFields: ["fenceEnabled", "effectiveEnabled", "routeEnabled"],
        evidencePrefix: "content_autonomous_route:" + WRITER_FENCE_KEYS.contentAutonomous
      }));
    }
    const tokenEvidence = tokenConfigured
      ? "content_api_token:configured:owner_verification_required"
      : "content_api_token:not_configured:external_token_client_absent";
    const tokenFence = { status: tokenConfigured ? "unknown" : "fenced", evidence: tokenEvidence };
    if (requirements.has("contentJobRoutes")) {
      add("contentJobRoutes", {
        observed: true,
        source: requirements.get("contentJobRoutes").source,
        control: requirements.get("contentJobRoutes").control,
        statusReadback: requirements.get("contentJobRoutes").statusSurface,
        fence: tokenFence
      });
    }
    if (requirements.has("contentApiTokenClients")) {
      add("contentApiTokenClients", {
        observed: true,
        source: requirements.get("contentApiTokenClients").source,
        control: requirements.get("contentApiTokenClients").control,
        statusReadback: requirements.get("contentApiTokenClients").statusSurface,
        fence: tokenFence
      });
    }

    return {
      controls: { taskSweeper: tsStatus, githubIntake: giStatus, contentAutonomous: engineStatus, contentApiToken },
      inventory: buildWriterInventory({ observations })
    };
  }

  async function start() {
    try {
      const resolved = await readResolved("taskSweeper");
      if (taskSweeper && typeof taskSweeper.applyFence === "function") taskSweeper.applyFence(resolved);
      else if (taskSweeper && typeof taskSweeper.stop === "function") taskSweeper.stop();

      const contentResolved = await readResolved("contentAutonomous");
      if (contentEngine && typeof contentEngine.applyAutonomousFence === "function") {
        contentEngine.applyAutonomousFence(contentResolved.readable === true && contentResolved.enabled === true, { readable: contentResolved.readable === true });
      }
      return { ok: true, taskSweeper: resolved, contentAutonomous: contentResolved };
    } catch (error) {
      lastStartError = String(error?.message || error).slice(0, 160);
      log?.warn?.("WRITER_CONTROLS_START_FAILED", lastStartError);
      try {
        if (taskSweeper && typeof taskSweeper.applyFence === "function") taskSweeper.applyFence({ readable: false, enabled: false });
        if (contentEngine && typeof contentEngine.applyAutonomousFence === "function") contentEngine.applyAutonomousFence(false, { readable: false });
      } catch { /* fail-closed already attempted */ }
      return { ok: false, code: "writer_controls_start_failed" };
    }
  }

  async function setFence({ writer, enabled, reason = null, by = "owner" } = {}) {
    const name = String(writer || "");
    if (!WRITER_TO_CONTROL[name]) return { ok: false, code: "writer_invalid" };
    if (typeof enabled !== "boolean") return { ok: false, code: "writer_fence_enabled_invalid" };
    if (!fences || typeof fences.set !== "function") return { ok: false, code: "writer_fence_unavailable" };
    const outcome = await fences.set(WRITER_FENCE_KEYS[name], { enabled, reason: cleanReason(reason) }, { by, at: now() });
    if (!outcome?.ok) return { ok: false, code: outcome?.code || "writer_fence_write_failed" };

    // Apply only after the durable readback succeeded. A failed readback leaves runtime state
    // unchanged and returns 503, never an optimistic acknowledgement.
    const resolved = await readResolved(name);
    if (!resolved.readable || resolved.enabled !== enabled) {
      return { ok: false, code: "writer_readback_unavailable" };
    }
    if (name === "taskSweeper" && taskSweeper && typeof taskSweeper.applyFence === "function") taskSweeper.applyFence(resolved);
    if (name === "contentAutonomous" && contentEngine && typeof contentEngine.applyAutonomousFence === "function") {
      contentEngine.applyAutonomousFence(resolved.enabled === true, { readable: true });
    }
    const readback = await status();
    const statusForWriter = name === "taskSweeper"
      ? readback.controls.taskSweeper
      : name === "githubIntake"
        ? readback.controls.githubIntake
        : readback.controls.contentAutonomous;
    return {
      ok: true,
      writer: name,
      fence: outcome.fence,
      status: statusForWriter,
      controls: readback.controls,
      inventory: readback.inventory
    };
  }

  return Object.freeze({
    status,
    start,
    setFence,
    checkTaskSweeperFence,
    checkGithubIntakeFence,
    readResolved,
    async auditFence() { return { ok: true }; }
  });
}
