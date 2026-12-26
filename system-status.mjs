// Read-only, redacted system status for Habitat/Ax.
//
// The phone asks "ask ax system status" and expects telemetry, not a model's imagination. This
// module builds that answer from values the process actually holds:
//
//   - backend / API: this code ran, so the service answered; routes are reported from the mount
//     facts the caller passes in, not assumed.
//   - authentication: only booleans derived from environment presence. No value, prefix or hash is
//     ever copied into the result.
//   - workers: registered is what the registry holds; running is tasks currently assigned; healthy
//     requires a recent verified run. A worker with no evidence is idle/unverified, never healthy.
//   - execution: the NEXUS executor's own report. A mounted-but-unstarted or disabled executor is
//     reported as unable to execute, because queued objectives would not run.
//
// Nothing here probes the network, writes storage or spends model quota.

import { summarizeWorkforce } from "./ax-workforce-status.mjs";
import { databaseAllowed, stagingEnvironment, STAGING_ENVIRONMENT_VALUE } from "./staging-guard.mjs";
import { summarizeIdentity } from "./ax-identity-status.mjs";
import { describeFlag, describeNexusActivation, summarizeProviderReadiness } from "./activation-readiness.mjs";
import { buildRecoveryStatus, buildSchedulerStatus } from "./recovery-status.mjs";

const HEALTH_WINDOW_MS = 30 * 60 * 1000;
const RUNNING_STATES = new Set(["working", "running", "delegated", "in_progress", "dispatched", "claimed"]);
const VERIFIED_STATES = new Set(["verified", "done", "completed"]);
const UNAVAILABLE_STATES = new Set(["blocked", "unavailable", "adapter_missing", "disabled"]);

export const REQUIRED_CONFIGURATION = Object.freeze([
  { key: "HABITAT_AX_BRIDGE_TOKEN", purpose: "authenticates Ax calls to /ax/command/*" },
  { key: "CLOUDFLARE_ACCOUNT_ID", purpose: "D1 account for durable command tasks and pairing" },
  { key: "HABITAT_D1_DATABASE_ID", purpose: "D1 database holding command tasks and paired devices" },
  { key: "HABITAT_D1_API_TOKEN", purpose: "least-privilege D1 token used by the backend" },
  { key: "HABITAT_DEVICE_PAIRING_BOOTSTRAP_CODE_HASH", purpose: "one-time first pairing code digest" },
  { key: "HABITAT_DEVICE_PAIRING_BOOTSTRAP_EXPIRES_AT", purpose: "expiry for the bootstrap pairing code" },
  // `aliases` lists the other documented spellings that satisfy the same setting; `defaultOn` marks a
  // flag whose absent value is already the safe, intended behaviour. Reporting either as "missing"
  // made a working deployment (owner set via _IDS, free-only enforced by default) look broken.
  { key: "HABITAT_OWNER_DEVICE_ID", purpose: "owner device allowed to close tasks manually", aliases: ["HABITAT_OWNER_DEVICE_IDS"] },
  { key: "NEXUS_RUNTIME_ENABLED", purpose: "mounts the executor that claims queued command tasks" },
  { key: "NEXUS_FREE_ONLY", purpose: "restricts the executor to free adapters", defaultOn: true },
  { key: "HOME_BRIDGE_URL", purpose: "relay URL used for phone tasks and files" },
  { key: "HOME_BRIDGE_AX_TOKEN", purpose: "relay Ax credential held server-side" },
  { key: "HOME_BRIDGE_BUFF_TOKEN", purpose: "relay Buff credential held server-side" }
]);

function present(env, key) {
  return Boolean(String(env?.[key] ?? "").trim());
}

/**
 * One configuration entry's real state: configured, configured through a documented alias, defaulted
 * (absent but already in force), or genuinely missing. Presence is never inferred from an alias being
 * *unset*, and an absent defaulted flag is not an operator error.
 */
export function describeConfigurationEntry(env, entry) {
  const base = { key: entry.key, purpose: entry.purpose, aliases: entry.aliases ? [...entry.aliases] : [] };
  if (present(env, entry.key)) return { ...base, configured: true, via: entry.key, state: "configured" };
  const alias = (entry.aliases || []).find(key => present(env, key)) || null;
  if (alias) return { ...base, configured: true, via: alias, state: "configured_via_alias" };
  if (entry.defaultOn) return { ...base, configured: false, via: null, state: "defaulted" };
  return { ...base, configured: false, via: null, state: "missing" };
}

function registryValues(registry) {
  if (registry instanceof Map) return [...registry.values()];
  if (Array.isArray(registry)) return registry;
  if (registry && typeof registry === "object") return Object.values(registry);
  return [];
}

/**
 * Derive one observed state per registered worker. `healthy` is only returned when a recent task
 * for that worker reached a verified terminal state; registration is never treated as health.
 */
export function classifyWorkers({ registry, tasks = [], now = Date.now(), healthWindowMs = HEALTH_WINDOW_MS } = {}) {
  const history = new Map();
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const workerId = String(task?.worker || "").trim();
    if (!workerId) continue;
    const state = String(task?.status || "").trim().toLowerCase();
    const at = Date.parse(task?.verifiedAt || task?.completedAt || task?.updatedAt || task?.createdAt || "") || 0;
    const entry = history.get(workerId) || { running: 0, lastAt: 0, lastRunAt: null, lastStatus: null };
    if (RUNNING_STATES.has(state)) entry.running += 1;
    if (at >= entry.lastAt) {
      entry.lastAt = at;
      entry.lastRunAt = task?.verifiedAt || task?.completedAt || task?.updatedAt || task?.createdAt || null;
      entry.lastStatus = state || null;
    }
    history.set(workerId, entry);
  }

  return registryValues(registry).map(worker => {
    const id = String(worker?.id || worker?.name || "worker");
    const observed = history.get(id) || { running: 0, lastAt: 0, lastRunAt: null, lastStatus: null };
    const availability = String(worker?.status || "").trim().toLowerCase();
    const unavailable = UNAVAILABLE_STATES.has(availability);
    let state;
    if (unavailable) state = "unavailable";
    else if (observed.running > 0) state = "running";
    else if (observed.lastAt && now - observed.lastAt <= healthWindowMs && VERIFIED_STATES.has(observed.lastStatus)) state = "healthy";
    else if (observed.lastStatus) state = "unverified";
    else state = "idle";

    return {
      id,
      name: worker?.name || id,
      kind: worker?.kind || "worker",
      model: worker?.model || null,
      // `status` keeps the registry's availability word for older clients; `state` is what was
      // actually observed.
      status: availability || "unknown",
      availability: availability || "unknown",
      state,
      configured: !unavailable,
      running: observed.running,
      healthy: state === "healthy",
      lastRunAt: observed.lastRunAt,
      lastStatus: observed.lastStatus,
      capabilities: Array.isArray(worker?.capabilities) ? worker.capabilities.slice(0, 20) : []
    };
  });
}

/**
 * Task ledger counts by observed status. Only statuses present in the supplied list are counted; a
 * missing task list is reported as zero total, never guessed from the worker registry.
 */
export function summarizeTaskStates(tasks = []) {
  const list = Array.isArray(tasks) ? tasks : [];
  const counts = { queued: 0, claimed: 0, running: 0, failed: 0, completed: 0, blocked: 0, other: 0 };
  for (const task of list) {
    const state = String(task?.status || "").trim().toLowerCase();
    if (state === "queued" || state === "pending" || state === "admitted") counts.queued += 1;
    else if (state === "claimed" || state === "dispatched") counts.claimed += 1;
    else if (RUNNING_STATES.has(state)) counts.running += 1;
    else if (state === "failed" || state === "exhausted" || state === "dead") counts.failed += 1;
    else if (VERIFIED_STATES.has(state)) counts.completed += 1;
    else if (UNAVAILABLE_STATES.has(state)) counts.blocked += 1;
    else counts.other += 1;
  }
  return { total: list.length, ...counts };
}

export function summarizeWorkerCounts(items = []) {
  return {
    registered: items.length,
    running: items.filter(item => item.state === "running").length,
    healthy: items.filter(item => item.healthy).length,
    unavailable: items.filter(item => item.state === "unavailable").length,
    idle: items.filter(item => item.state === "idle").length,
    unverified: items.filter(item => item.state === "unverified").length
  };
}

function summarizeExecution(execution) {
  if (!execution || execution.configured !== true) {
    return {
      configured: false,
      started: false,
      state: "unavailable",
      canExecute: false,
      liveWorkers: 0,
      queued: null,
      detail: execution?.reason
        ? "Executor not mounted (" + execution.reason + "); queued command objectives will not run."
        : "Executor is not mounted; queued command objectives will not run."
    };
  }
  const started = execution.started === true;
  const liveWorkers = Number(execution.heartbeat?.liveWorkers || execution.liveWorkers || 0) || 0;
  const canExecute = execution.canExecute === true;
  const state = canExecute ? "executing" : started ? "started_unverified" : "not_started";
  return {
    configured: true,
    started,
    state,
    canExecute,
    liveWorkers,
    queued: execution.queue?.queued ?? execution.queue?.pending ?? null,
    claimed: execution.queue?.claimed ?? null,
    heartbeatVerified: execution.heartbeat?.verified === true,
    detail: canExecute
      ? "Executor heartbeat is fresh and can claim queued command tasks."
      : started
        ? "Executor is started but has no verified heartbeat yet; execution is not proven."
        : "Executor is mounted but not started; queued command objectives will not run."
  };
}

function authentication(env, { deviceBridge } = {}) {
  const axToken = Boolean(deviceBridge?.axTokenConfigured) || present(env, "HABITAT_AX_BRIDGE_TOKEN");
  const pairingDurable = deviceBridge?.durable === true;
  const bootstrapCode = present(env, "HABITAT_DEVICE_PAIRING_BOOTSTRAP_CODE_HASH");
  const ownerDevices = ["HABITAT_OWNER_DEVICE_ID", "HABITAT_OWNER_DEVICE_IDS"]
    .flatMap(key => String(env?.[key] ?? "").split(","))
    .map(value => value.trim())
    .filter(Boolean);
  const ownerDevice = ownerDevices.length > 0;
  const relayAx = present(env, "HOME_BRIDGE_AX_TOKEN");
  const relayBuff = present(env, "HOME_BRIDGE_BUFF_TOKEN");
  const deviceTokenAuth = deviceBridge?.perDeviceTokens === true;
  const configured = axToken && pairingDurable && deviceTokenAuth;
  return {
    state: configured ? "configured" : axToken || pairingDurable ? "partial" : "unconfigured",
    axBridgeTokenConfigured: axToken,
    devicePairingDurable: pairingDurable,
    perDeviceTokens: deviceTokenAuth,
    bootstrapPairingConfigured: bootstrapCode,
    ownerDeviceConfigured: ownerDevice,
    // A count, never a value: this is what makes "exactly one owner" checkable without reading the id.
    ownerDeviceCount: new Set(ownerDevices).size,
    relayCredentials: { ax: relayAx, buff: relayBuff },
    detail: configured
      ? "Ax calls authenticate with the bridge token; phones authenticate with per-device tokens backed by durable storage."
      : "One or more authentication prerequisites are missing; see requiredConfiguration."
  };
}

/**
 * Say which environment this process believes it is, and whether the production-database guard was in
 * force. Without this an operator cannot tell a properly isolated staging service from one that was
 * labelled staging and quietly pointed at production data.
 */
function environmentReport(env) {
  const markedStaging = stagingEnvironment(env);
  const guard = databaseAllowed({ env, databaseId: env?.HABITAT_D1_DATABASE_ID || "" });
  return {
    name: markedStaging ? STAGING_ENVIRONMENT_VALUE : "production",
    marked: present(env, "HABITAT_ENVIRONMENT"),
    databaseGuardActive: markedStaging,
    productionDatabaseRefused: guard.ok === false,
    detail: markedStaging
      ? (guard.ok === false
        ? "Marked staging while pointed at the production database; this process must refuse to start."
        : "Marked staging; the production database is refused by this process.")
      : "Not marked as staging, so the production-database guard is inactive for this process."
  };
}

function summarizeMissions(input) {
  if (!input || typeof input !== "object") {
    return { state: "not_configured", enabled: false, initialized: false, running: false, verified: false, counts: {}, detail: "No mission runtime is attached to this process." };
  }
  return {
    state: input.state || "not_configured",
    flag: input.flag || "HABITAT_MISSIONS_ENABLED",
    enabled: input.enabled === true,
    configured: input.configured === true,
    initialized: input.initialized === true,
    running: input.running === true,
    verified: input.verified === true,
    migration: { version: input.migration?.version || "0011_ax_missions", ready: input.migration?.ready ?? null, appliedByRuntime: false },
    counts: { total: Number(input.counts?.total || 0), byStatus: { ...(input.counts?.byStatus || {}) } },
    // The last bounded delivery pass, copied from the runtime that ran it. `null` means no pass has
    // run in this process; it is never presented as a clear result.
    deliveryRecovery: input.deliveryRecovery && typeof input.deliveryRecovery === "object"
      ? {
        state: ["clear", "recovered", "deferred", "stranded", "unavailable"].includes(input.deliveryRecovery.state)
          ? input.deliveryRecovery.state
          : null,
        at: Number.isFinite(Date.parse(String(input.deliveryRecovery.at || ""))) ? input.deliveryRecovery.at : null,
        scanned: Number(input.deliveryRecovery.scanned || 0),
        advanced: Number(input.deliveryRecovery.advanced || 0),
        failedMissions: Number(input.deliveryRecovery.failedMissions || 0),
        deferred: Number(input.deliveryRecovery.deferred || 0),
        findings: Array.isArray(input.deliveryRecovery.findings)
          ? input.deliveryRecovery.findings.slice(0, 10).map(item => ({
            code: String(item?.code || "unknown").slice(0, 60),
            missionId: item?.missionId ? String(item.missionId).slice(0, 80) : null
          }))
          : []
      }
      : null,
    ...(input.artifactStorage && typeof input.artifactStorage === "object" ? {
      artifactStorage: {
        ready: input.artifactStorage.ready === true,
        durable: input.artifactStorage.durable === true,
        backend: String(input.artifactStorage.backend || "unknown"),
        migration: String(input.artifactStorage.migration || "0032_ax_artifacts"),
        schema: {
          ok: input.artifactStorage.schema?.ok === true,
          missing: Array.isArray(input.artifactStorage.schema?.missing) ? input.artifactStorage.schema.missing.map(value => String(value).slice(0, 100)).slice(0, 8) : [],
          error: input.artifactStorage.schema?.error ? String(input.artifactStorage.schema.error).slice(0, 160) : null
        },
        appliedByRuntime: false
      }
    } : {}),
    detail: input.detail || "No detail reported."
  };
}

export function buildSystemStatus({
  env = process.env,
  now = Date.now(),
  version = "0.5.0",
  commit = null,
  startedAtMs = null,
  latencyMs = null,
  registry = new Map(),
  tasks = [],
  deviceBridge = {},
  devicePresence = {},
  storage = {},
  providers = {},
  // Optional live probe supplied by the caller. When absent, provider state is reported as
  // unverified rather than guessed at.
  providerProbe = null,
  // Optional record of a real inference this process served. A probe checks the catalogue; only an
  // answered request proves that a model works.
  observedInference = null,
  routes = {},
  execution = null,
  workforce = null,
  identity = null,
  missions = null,
  gateway = null,
  heartbeat = null,
  ownerAuthentication = null,
  mcpEvents = null,
  // Recovery and scheduler state are supplied by the caller that actually observes them. Absent
  // input is reported as "not mounted" / "not configured", never as a healthy component.
  recovery = null,
  scheduler = null,
  // Durable provider execution. Supplied by the process that attached the runtime; absent means not
  // mounted, never a healthy assumption. Never contains a credential or a database id.
  providerGateway = null,
  // AX-M399 single writer-control observation {controls, inventory}. Absent stays unknown and the
  // inventory evaluator reports every required writer as missing; nothing is assumed stopped.
  writerControls = null
} = {}) {
  const items = classifyWorkers({ registry, tasks, now });
  const counts = summarizeWorkerCounts(items);
  const executionReport = summarizeExecution(execution || deviceBridge.nexus);
  const providerReadiness = summarizeProviderReadiness({ env, probe: providerProbe, observedInference });
  // Presence is not activation. These two gates are read by device-command-bridge.mjs, and a value
  // other than "true" leaves the feature off; reporting the mismatch is the point.
  const requiredFlags = [
    describeFlag(env, "NEXUS_RUNTIME_ENABLED"),
    describeFlag(env, "NEXUS_FREE_ONLY", { defaultOn: true })
  ];
  const nexusActivation = describeNexusActivation({ env, storage, execution: executionReport, observedInference });
  const auth = authentication(env, { deviceBridge });
  const storageDurable = storage.taskRepositoryReady === true;
  // Mount facts only. Whether a mounted route is *usable* is reported by the authentication and
  // storage components, so "mounted" is never confused with "ready".
  const apiRoutes = {
    chat: routes.chat !== false,
    systemStatus: true,
    deviceCommands: routes.deviceCommands !== false,
    axCommand: routes.axCommand !== false,
    nexusRuntime: executionReport.configured
  };
  const paired = Number(devicePresence.paired || devicePresence.deviceCount || 0) || 0;
  const lastSeenAt = devicePresence.lastSeenAt || null;
  const recentlySeen = devicePresence.recentlySeen === true;
  const configurationEntries = REQUIRED_CONFIGURATION.map(entry => describeConfigurationEntry(env, entry));
  // "Missing" is reserved for keys that are absent, not aliased and not defaulted. A key satisfied by
  // an alias is reported with the alias that satisfied it instead of being listed as absent.
  const unavailableKeys = configurationEntries.filter(entry => entry.state === "missing").map(entry => entry.key);

  const status = {
    ok: true,
    generatedAt: new Date(now).toISOString(),
    version,
    commit: commit || null,
    uptimeSeconds: Number.isFinite(startedAtMs) ? Math.max(0, Math.round((now - startedAtMs) / 1000)) : null,
    secretsExposed: false,
    components: {
      backend: {
        state: "healthy",
        detail: latencyMs == null
          ? "This process answered the status request."
          : "This process answered the status request in " + Math.round(latencyMs) + "ms."
      },
      api: {
        state: Object.values(apiRoutes).every(Boolean) ? "healthy" : "partial",
        routes: apiRoutes,
        detail: "Routes are reported from this process's mount facts; a missing route is reported, never assumed."
      },
      authentication: auth,
      writerControls: writerControls && typeof writerControls === "object" && writerControls.controls && typeof writerControls.controls === "object"
        ? writerControls.controls
        : null,
      writerInventory: writerControls && typeof writerControls === "object" && writerControls.inventory && typeof writerControls.inventory === "object"
        ? writerControls.inventory
        : { ok: false, complete: false, required: [], fenced: [], unfenced: [], unknown: [], missing: [], malformed: [], blockers: ["writer_controls_unavailable"], code: "writer_controls_unavailable" },
      // Ledger counts only: what the caller's task list actually contains, by status.
      tasks: summarizeTaskStates(tasks),
      // Which environment this process was labelled as, and whether the production-database guard
      // was actually in force. Names and booleans only: the database id is never reported.
      environment: environmentReport(env),
      // What recovery and scheduling are, versus what this process has actually done. Both report
      // absence as absence; see recovery-status.mjs.
      recovery: buildRecoveryStatus(recovery, { nowMs: now }),
      // The scheduler's own verdict, bounded by the same clock this report is stamped with, so a
      // historic success cannot be reported as current health.
      scheduler: buildSchedulerStatus({ env, observed: scheduler, execution: executionReport, nowMs: now }),
      // Durable provider execution, kept separate from provider inference and from the Ax gateway.
      // `durable:"initialized"` is a schema fact; `executionEnabled` is the gateway-boundary flag.
      providerGateway: providerGateway || {
        ok: false,
        stage: "not_configured",
        durable: "unverified",
        executionEnabled: false,
        reasons: ["provider_gateway_not_attached"]
      },
      storage: {
        state: storageDurable ? "ready" : "degraded",
        taskRepositoryReady: storageDurable,
        adapter: storageDurable ? "cloudflare-d1" : "process-local",
        durable: storageDurable,
        contentJobsDurable: storage.contentJobRepositoryReady === true,
        dispatchLeaseDurable: storage.dispatchLeaseReady === true,
        secretVaultReady: storage.secretVaultReady === true,
        detail: storageDurable
          ? "Durable D1 task storage is initialized for this process."
          : "Durable storage is not initialized; records may be lost on restart."
      },
      workers: {
        state: counts.unavailable > 0 ? "degraded" : counts.running > 0 || counts.healthy > 0 ? "operational" : "idle",
        counts,
        items,
        execution: { ...executionReport, activation: nexusActivation },
        detail: counts.healthy > 0 || counts.running > 0
          ? "Counts reflect tasks this process is holding, not promises from the registry."
          : "Registered workers have no running or verified work right now; they are idle, not healthy."
      },
      device: {
        // `stale` is its own state: paired and known, but not connected right now. It used to report as
        // online for up to 45 silent minutes, which is what made a dead bridge look healthy.
        state: recentlySeen ? "online" : devicePresence.presence === "stale" ? "stale" : paired > 0 ? "paired_offline" : "unpaired",
        paired,
        recentlySeen,
        lastSeenAt,
        lastSeenAgeSeconds: lastSeenAt && Number.isFinite(Date.parse(lastSeenAt))
          ? Math.max(0, Math.round((now - Date.parse(lastSeenAt)) / 1000))
          : null,
        detail: recentlySeen
          ? "A paired phone checked in recently."
          : devicePresence.presence === "stale"
            ? "The paired phone is not connected right now; its last check-in is recorded above."
            : paired > 0
              ? "Devices are paired but none checked in within the liveness window."
              : "No paired phone is known to this process."
      },
      providers: {
        // `configured` keeps its documented meaning (a credential is present). `readiness` is what
        // separates a missing credential from a rejected one and from a missing model.
        state: providerReadiness.state,
        configured: { ...providers },
        readiness: providerReadiness,
        detail: providerReadiness.detail
      },
      // Five words that are routinely conflated are reported as five separate facts: configured
      // (binding present), initialized (hydrated from the store), enabled (the operator's flag),
      // running (the scheduler used it since boot) and verified (a result was independently verified).
      workforce: summarizeWorkforce(workforce),
      // Identity and intelligence are reported separately: a provider is not who Ax is.
      identity: summarizeIdentity(identity),
      missions: summarizeMissions(missions),
      gateway: {
        state: gateway?.enabled ? (gateway.repository ? "enabled" : "enabled_unconfigured") : "disabled",
        enabled: gateway?.enabled === true,
        repository: gateway?.repository === true,
        flag: gateway?.flag || "HABITAT_GATEWAY_ENABLED",
        detail: gateway?.enabled
          ? gateway.repository
            ? "Integration gateway is enabled and its storage is available."
            : "Gateway is enabled but its schema or binding is unavailable; requests are refused."
          : "Integration gateway is disabled; every /ax/v1 route answers 503."
      },
      heartbeat: {
        state: heartbeat && heartbeat.enabled !== false
          ? heartbeat.connection || "unknown"
          : heartbeat?.unavailableReason ? "enabled_unavailable" : "disabled",
        enabled: Boolean(heartbeat) && heartbeat.enabled !== false,
        unavailableReason: heartbeat && heartbeat.enabled === false ? heartbeat.unavailableReason || null : null,
        lastBeatAt: heartbeat?.lastBeatAt || null,
        lastSeenAt: heartbeat?.lastSeenAt || null,
        missedBeats: heartbeat?.missedBeats ?? null,
        queue: heartbeat?.queue || null,
        detail: heartbeat && heartbeat.enabled !== false
          ? "Habitat heartbeat is running; the integration has been seen " + (heartbeat.lastSeenAt || "never") + "."
          : heartbeat?.unavailableReason === "d1_binding_incomplete"
            ? "Connection monitor is enabled but its D1 binding is incomplete (CLOUDFLARE_ACCOUNT_ID, HABITAT_D1_DATABASE_ID or HABITAT_D1_API_TOKEN is missing); no beats are recorded."
            : heartbeat?.unavailableReason === "schema_missing"
              ? "Connection monitor is enabled but its migration is missing; no beats are recorded."
              : heartbeat?.unavailableReason === "storage_unavailable"
                ? "Connection monitor is enabled but D1 storage is unreachable; no beats are recorded."
                : "Connection monitor is disabled (HABITAT_HEARTBEAT_ENABLED is not \"true\")."
      },
      mcpEvents: {
        state: mcpEvents?.enabled ? (mcpEvents.configured ? "enabled" : "enabled_unconfigured") : "disabled",
        enabled: mcpEvents?.enabled === true,
        configured: mcpEvents?.configured === true,
        flag: mcpEvents?.flag || "HABITAT_MCP_EVENTS_ENABLED",
        scope: mcpEvents?.scope || "mcp:events",
        secretEncryption: mcpEvents?.secretEncryption || { configured: false, activeKeyId: null },
        detail: mcpEvents?.enabled
          ? mcpEvents.configured
            ? "MCP Events endpoint is enabled; subscriptions and deliveries require a scoped integration token."
            : "MCP Events is enabled but its schema or identity store is unavailable; /mcp refuses requests."
          : "MCP Events endpoint is disabled (HABITAT_MCP_EVENTS_ENABLED is not \"true\")."
      },
      ownerAuthentication: {
        state: ownerAuthentication?.verifierConfigured ? (ownerAuthentication.enforce ? "enforced" : "configured_optional") : "not_configured",
        verifierConfigured: ownerAuthentication?.verifierConfigured === true,
        enforce: ownerAuthentication?.enforce === true,
        policy: ownerAuthentication?.policy || "optional",
        activeKeyId: ownerAuthentication?.activeKeyId || null,
        detail: ownerAuthentication?.verifierConfigured
          ? ownerAuthentication.enforce
            ? "Owner attestation is required for owner writes, directives and approvals."
            : "A verifier is configured, supplied attestations are verified, but unsigned route-authenticated owner writes remain allowed."
          : "No owner attestation key is configured; protected owner actions that need it are refused."
      }
    },
    requiredConfiguration: {
      // Presence only, kept for existing consumers: a non-empty variable exists.
      allPresent: unavailableKeys.length === 0,
      missing: unavailableKeys,
      keys: configurationEntries,
      summary: {
        total: configurationEntries.length,
        configured: configurationEntries.filter(entry => entry.state === "configured").length,
        configuredViaAlias: configurationEntries.filter(entry => entry.state === "configured_via_alias").length,
        defaulted: configurationEntries.filter(entry => entry.state === "defaulted").length,
        missing: unavailableKeys.length
      },
      // Whether the configuration is also *effective*. A flag set to "1" or "false" is present and
      // still off, which is how a deployment can look configured while the executor refuses to mount.
      allEnabled: nexusActivation.safeToEnable,
      notEnabled: requiredFlags.filter(flag => !flag.enabled).map(flag => flag.key),
      flags: requiredFlags,
      nexus: nexusActivation
    },
    // Public payload. Key names are documented configuration names, never values. Task text,
    // device identifiers and per-worker internals are excluded at the source.
    //
    // Policy v2 (reconciliation of the status branches): capability names, the provider model and
    // last-run outcome are published because they are what makes a capability claim checkable, and
    // a check-in timestamp is published because "paired but silent since" is the operational fact.
    // What stays private is content and identity, not the ability to verify a claim.
    redaction: {
      applied: true,
      policyVersion: 2,
      included: ["configuration key names", "worker capability names", "provider model names", "last-run outcome", "device last check-in timestamp"],
      excluded: ["secret values", "task content", "objective and result text", "device identifiers", "device names"]
    },
    limits: [
      "This report does not spend model quota, so it cannot prove inference works.",
      "A configured worker is not a running worker; healthy requires a recent verified run.",
      "Authentication values are reported as booleans only."
    ]
  };
  status.report = formatSystemStatus(status);
  return status;
}

const LABEL = {
  healthy: "HEALTHY",
  disabled: "DISABLED",
  initialized: "INITIALIZED",
  persistent: "PERSISTENT",
  committed_only: "COMMITTED ONLY",
  not_yet_persisted: "NOT YET PERSISTED",
  schema_missing: "SCHEMA MISSING",
  initialization_failed: "INITIALIZATION FAILED",
  not_configured: "NOT CONFIGURED",
  stale: "STALE",
  failed: "FAILED",
  operational: "OPERATIONAL",
  idle: "IDLE",
  degraded: "DEGRADED",
  ready: "READY",
  configured: "CONFIGURED",
  partial: "PARTIAL",
  unconfigured: "UNCONFIGURED",
  online: "ONLINE",
  paired_offline: "PAIRED / OFFLINE",
  unpaired: "UNPAIRED",
  unavailable: "UNAVAILABLE",
  running: "RUNNING",
  unverified: "UNVERIFIED",
  executing: "EXECUTING",
  started_unverified: "STARTED / UNVERIFIED",
  not_started: "NOT STARTED",
  error: "ERROR"
};

function state(value) {
  return LABEL[value] || String(value || "UNKNOWN").toUpperCase();
}

/** Deterministic phone-friendly text. Stable enough to snapshot in tests. */
export function formatSystemStatus(status) {
  const components = status?.components || {};
  const workers = components.workers || { counts: {}, items: [] };
  const counts = workers.counts || {};
  const execution = workers.execution || {};
  const lines = [];
  lines.push("AX SYSTEM STATUS");
  lines.push("Generated: " + (status?.generatedAt || "unknown"));
  lines.push("Backend: " + state(components.backend?.state) + " — " + (components.backend?.detail || "no detail"));
  lines.push(
    "API: " + state(components.api?.state) + " — routes " +
    Object.entries(components.api?.routes || {}).map(([name, mounted]) => name + "=" + (mounted ? "mounted" : "missing")).join(", ")
  );
  const auth = components.authentication || {};
  lines.push(
    "Authentication: " + state(auth.state) + " — axToken=" + (auth.axBridgeTokenConfigured ? "set" : "missing") +
    ", devicePairing=" + (auth.devicePairingDurable ? "durable" : "not durable") +
    ", perDeviceTokens=" + (auth.perDeviceTokens ? "yes" : "no") +
    ", bootstrapCode=" + (auth.bootstrapPairingConfigured ? "set" : "not set") +
    ", ownerDevice=" + (auth.ownerDeviceConfigured ? "set" : "not set")
  );
  // One line for the activation gates: safeToEnable is the code's own fail-closed answer, blockers
  // names the exact unsatisfied gate, and the approval path is a capability, never a gate.
  const nexus = status?.requiredConfiguration?.nexus;
  if (nexus) {
    lines.push(
      "NEXUS activation: " + state(nexus.state) +
      " — safeToEnable=" + (nexus.safeToEnable ? "yes" : "no") +
      ", blockers=" + ((nexus.blockers || []).join(", ") || "none") +
      ", ownerApprovals=" + (nexus.ownerApprovalPath?.configured ? "decidable" : "undecidable")
    );
  }
  const storage = components.storage || {};
  lines.push(
    "Storage: " + state(storage.state) + " — " + (storage.adapter || "unknown") +
    (storage.durable ? " (durable)" : " (not durable)")
  );
  const identity = components.identity;
  if (identity && identity.name) {
    lines.push(
      "Identity: " + identity.name + " " + state(identity.state) +
      " — providerIndependent=" + (identity.providerIndependent ? "yes" : "no") +
      ", persisted=" + (identity.persisted ? "yes" : "no") +
      ", directives=" + (identity.directives?.total ?? 0)
    );
  }
  const missions = components.missions;
  if (missions && missions.flag) {
    lines.push(
      "Missions: " + state(missions.state) +
      " — enabled=" + (missions.enabled ? "yes" : "no") +
      ", initialized=" + (missions.initialized ? "yes" : "no") +
      ", total=" + (missions.counts?.total ?? 0)
    );
  }
  const workforce = components.workforce;
  if (workforce && workforce.flag) {
    lines.push(
      "Workforce: " + state(workforce.state) +
      " — configured=" + (workforce.configured ? "yes" : "no") +
      ", initialized=" + (workforce.initialized ? "yes" : "no") +
      ", enabled=" + (workforce.enabled ? "yes" : "no") +
      ", running=" + (workforce.running ? "yes" : "no") +
      ", verified=" + (workforce.verified ? "yes" : "no")
    );
  }
  lines.push(
    "Workers: " + (counts.registered || 0) + " registered / " +
    (counts.running || 0) + " running / " +
    (counts.healthy || 0) + " healthy / " +
    (counts.unavailable || 0) + " unavailable / " +
    (counts.idle || 0) + " idle / " +
    (counts.unverified || 0) + " unverified"
  );
  for (const item of (workers.items || []).slice(0, 8)) {
    lines.push("  • " + item.id + " — " + state(item.state) + (item.lastRunAt ? " (last " + item.lastStatus + " at " + item.lastRunAt + ")" : " (no run recorded)"));
  }
  lines.push(
    "Execution: " + state(execution.state) + " — " + (execution.detail || "no executor report") +
    (execution.liveWorkers != null ? " liveWorkers=" + execution.liveWorkers : "")
  );
  const scheduler = components.scheduler || {};
  if (scheduler.state) {
    lines.push(
      "Scheduler: " + state(scheduler.state) +
      " — configured=" + (scheduler.configured ? "yes" : "no") +
      ", enabledByPolicy=" + (scheduler.enabledByPolicy ? "yes" : "no") +
      ", runtimeMounted=" + (scheduler.runtimeMounted ? "yes" : "no") +
      ", activelyTicking=" + (scheduler.activelyTicking ? "yes" : "no") +
      ", lastTickHealthy=" + (scheduler.lastTickHealthy ? "yes" : "no") +
      ", stale=" + (scheduler.stale ? "yes" : "no") +
      ", failed=" + (scheduler.failed ? "yes" : "no") +
      ", operational=" + (scheduler.operational ? "yes" : "no") +
      ", executorAvailable=" + (scheduler.executorAvailable === true ? "yes" : scheduler.executorAvailable === false ? "no" : "unknown")
    );
  }
  const environment = components.environment || {};
  lines.push(
    "Environment: " + state(environment.name) + " — guard=" +
    (environment.databaseGuardActive ? "active" : "inactive") +
    ", productionDatabaseRefused=" + (environment.productionDatabaseRefused ? "yes" : "no")
  );
  const device = components.device || {};
  lines.push(
    "Device: " + state(device.state) + " — " + (device.paired || 0) + " paired" +
    (device.lastSeenAt ? ", last check-in " + device.lastSeenAt : ", no check-in recorded")
  );
  const providers = components.providers?.configured || {};
  lines.push(
    "Providers: " + Object.entries(providers).map(([name, isSet]) => name + "=" + (isSet ? "configured" : "missing")).join(", ")
  );
  const readiness = components.providers?.readiness;
  if (readiness?.providers?.length) {
    lines.push(
      "Provider readiness: " + state(readiness.state) + " — " +
      readiness.providers.map(entry => entry.provider + "=" + entry.state).join(", ")
    );
    if (readiness.nextAction) lines.push("Provider action: " + readiness.nextAction);
  }
  const activation = execution.activation;
  if (activation) {
    lines.push(
      "NEXUS activation: " + state(activation.state) +
      " — enabled=" + (activation.enabled ? "yes" : "no") +
      ", mounted=" + (activation.mounted ? "yes" : "no") +
      ", freeOnly=" + (activation.freeOnly ? "yes" : "no") +
      ", blocks=" + (activation.blockers.length ? activation.blockers.join(" + ") : "none")
    );
  }
  const required = status?.requiredConfiguration;
  if (required && required.missing?.length) {
    lines.push("Missing configuration: " + required.missing.join(", "));
  }
  if (required && required.notEnabled?.length) {
    lines.push("Present but not enabled: " + required.notEnabled.join(", "));
  }
  lines.push("Not verified here: model inference, worker execution, or a phone round-trip.");
  lines.push("secretsExposed: false");
  return lines.join("\n");
}

/**
 * "ask ax system status", "system status", "backend status", "what is the system status",
 * "show service status". Deliberately narrow: a bare "status" keeps its existing answer.
 */
export function isSystemStatusRequest(message) {
  const normalized = String(message || "")
    .toLowerCase()
    .replace(/[^a-z0-9? ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return false;
  return (
    /^(?:please\s+)?(?:ask\s+ax\s+(?:for\s+)?)?(?:the\s+)?(?:system|backend|service|platform|habitat)\s+status\b/.test(normalized) ||
    /^(?:please\s+)?(?:ask\s+ax|ax)\s+(?:for\s+)?(?:a\s+)?(?:full\s+)?(?:system\s+|backend\s+)?status\b/.test(normalized) ||
    /^(?:what is|whats|show|give me|report)\s+(?:me\s+)?(?:the\s+)?(?:system|backend|service)\s+status\b/.test(normalized) ||
    /^(?:system|backend)\s+status\s+(?:report|check)\b/.test(normalized)
  );
}

/**
 * Explicit Ax command phrasing only. Implicit chat stays with the model; a command the owner
 * expects to run must be addressed to Ax and bounded, so it cannot silently become a prompt.
 */
export function parseAxCommand(message) {
  const raw = String(message || "").trim();
  if (!raw) return null;
  const prefixed = raw.match(/^(?:ax\s*[:,]\s*|ask\s+ax\s+to\s+)(.+)$/i);
  const invariant = raw.match(/^ax\s+(?:please\s+)?(run|do|execute|check|inspect|verify|report|list|scan|read|explain|summari[sz]e|find)\s+(.+)$/i);
  const objective = (prefixed?.[1] || (invariant ? invariant[1] + " " + invariant[2] : "") || "").trim();
  if (objective.length < 8 || objective.length > 2000) return null;
  return objective;
}

/**
 * Bind only a read-only adapter, and only when the objective clearly names its subject. A task with
 * no adapter cannot be claimed by the Nexus worker, so this is what makes a chat command runnable;
 * a command that matches nothing stays adapter-less and is reported as not runnable, never guessed
 * into a side-effecting tool (none are registered here anyway).
 */
export function inferReadOnlyAdapter(objective) {
  const text = String(objective || "").toLowerCase();
  if (!text) return null;
  if (/\b(repo|repository|code|source|file|files|commit|commits|diff|directory)\b/.test(text)) return "repo.inspect";
  if (/\b(task|tasks|queue|command|commands|job|jobs|objective|objectives)\b/.test(text)) return "task.inspect";
  if (/\b(health|status|worker|workers|runtime|service|backend|probe|diagnostic|diagnostics)\b/.test(text)) return "runtime.health";
  return null;
}
