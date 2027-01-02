import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { AUTH_LEVELS, markAuth } from "./ax-route-policy.mjs";
import { createD1DeviceCommandRepository } from "./d1-device-command-repository.mjs";
import { createOwnerRotationWorkerClient } from "./ax-rotation-worker-client.mjs";
import { registerHomeBridgeConsole } from "./home-bridge-console.mjs";
import { registerDeviceHabitat } from "./device-habitat.mjs";
import { registerUniversalCommandRoutes } from "./command-routes.mjs";
import { createSupervisorService, signalsFromSystemStatus } from "./ax-supervisor-service.mjs";
import { createOperationalSignalReader, operationalVerdict } from "./ax-supervisor-operational-reader.mjs";
import { createQuerySupervisorRepository } from "./ax-supervisor-repository.mjs";
import { createD1Query, createD1RowQuery, registerNexusRuntime } from "./nexus-runtime.mjs";
import { createStrictD1RowQuery } from "./d1-strict-row-query.mjs";
import { createFailureEscalator } from "./ax-failure-escalation.mjs";
import { createSchedulerCompat } from "./ax-scheduler-compat.mjs";
import { createSchedulerOverrunAckRepository } from "./d1-scheduler-overrun-ack-repository.mjs";
import { buildReadOnlyNexusAdapters, READ_ONLY_ADAPTER_NAMES, READ_ONLY_ADAPTER_PREFIXES } from "./nexus-adapter-registration.mjs";
import { createTaskVerifier } from "./ax-task-verifier.mjs";
import path from "node:path";
import fs from "node:fs/promises";
import { createAxOrchestrator, resolveAxOrchestratorConfig } from "./ax-orchestrator.mjs";
import { createImprovementMonitor } from "./ax-improvement.mjs";
import {
  createAxPlannerFromProviderConfig,
  createProviderCircuitBreaker,
  describeProviderStatus,
  resolveAxProviderConfig
} from "./ax-providers.mjs";
import { createD1AxRunRepository } from "./d1-ax-run-repository.mjs";
import { createD1AxMemoryRepository } from "./d1-ax-memory-repository.mjs";
import { createAxMemoryContext } from "./ax-memory-context.mjs";
import { createAxIdentity } from "./ax-identity.mjs";
import { createD1AxNotificationRepository } from "./d1-ax-notification-repository.mjs";
import { createNotificationService } from "./ax-notifications.mjs";
import { createAxDiagnostics } from "./ax-diagnostics.mjs";
import { createObjectiveService } from "./ax-objectives.mjs";
import { createD1AxObjectiveRepository } from "./ax-objective-repository.mjs";
import { createAgentRuntime } from "./ax-agents.mjs";
import { createWorkCycle } from "./ax-work-cycle.mjs";
import { createIncidentService, createOperationalMonitor, createRecoveryService } from "./ax-recovery.mjs";
import { createRuntimeSelfHealing } from "./ax-runtime-self-healing.mjs";
import { createD1AxIncidentRepository } from "./ax-incident-repository.mjs";
import { createSecurityEventService } from "./ax-security-events.mjs";
import { createD1AxSecurityEventRepository } from "./ax-security-event-repository.mjs";
import { createSchedulerService } from "./ax-scheduler.mjs";
import { createD1SchedulerRepository } from "./ax-scheduler-repository.mjs";
import { createD1SchedulerFindingRepository } from "./ax-scheduler-findings.mjs";
import { createQueryTickRuns } from "./ax-tick-run-repository.mjs";
import { createExecutionControls, executionRefusal } from "./ax-execution-controls.mjs";
import { createQueryControlRepository } from "./ax-control-repository.mjs";
import { createBoundedScheduler, createQuerySchedulerStore } from "./ax-bounded-scheduler.mjs";
import { buildCockpitPayload, COCKPIT_VERSION } from "./ax-cockpit.mjs";
import { artifactObservationsFromProviderStatus, autonomyFromSystemStatus, cockpitObservationFromProbe } from "./ax-autonomy-status.mjs";
import { detectExceptions } from "./ax-exceptions.mjs";
import { buildReadiness } from "./ax-readiness.mjs";
import { createAcceptanceMode } from "./ax-acceptance-mode.mjs";
import { deriveAvatarState } from "./ax-avatar.mjs";
import { describeWorkloads } from "./ax-workloads.mjs";
import { createProjectRegistry } from "./ax-projects.mjs";
import { resolveAgentTransports } from "./ax-agent-transports.mjs";
import { resolveMissionPlanner } from "./ax-mission-planner.mjs";
import { createD1CostLedgerStoreFromEnv } from "./d1-ax-cost-ledger-repository.mjs";
import { detectSandbox } from "./nexus-sandbox.mjs";
import { createD1AxMessageRepository } from "./d1-ax-message-repository.mjs";
import { createMessageChannel } from "./ax-message-channel.mjs";
import { autonomousPolicy, dispatchObjective } from "./ax-objective-dispatch.mjs";
import { createAxNetworkService } from "./ax-network-service.mjs";
import { gatewayEnabled } from "./ax-gateway.mjs";
import {
  registerHeartbeatClient,
  revokeHeartbeatClient,
  validateHeartbeatStagingTarget
} from "./ax-mobile-heartbeat-client.mjs";
import {
  OWNER_CREDENTIAL_VERIFY_ROUTE,
  OWNER_DEVICE_ROTATION_BODY_FIELDS,
  OWNER_DEVICE_ROTATION_OPERATION,
  OWNER_DEVICE_ROTATION_ROUTE,
  OWNER_DEVICE_ROTATION_TTL_MS,
  createOwnerCredentialVerifyLimiter,
  ownerDeviceRotationAllowed,
  ownerDeviceRotationFields,
  ownerDeviceRotationServiceDecision,
  ownerDeviceRotationStatement,
  validRotationDeviceId,
  validateOwnerDeviceRotationTarget
} from "./ax-owner-device-rotation.mjs";

// The command contract lives in device-commands.mjs so the allowlist, the payload validation and
// the Android agent cannot drift apart. Sensitive input commands require explicit owner approval.
import {
  validateDeviceCommand,
  isSensitiveDeviceCommand,
  isDeviceCommandApproved
} from "./device-commands.mjs";
import {
  createD1DeviceScreenshotRepository,
  SCREENSHOT_MAX_BYTES,
  SCREENSHOT_RETENTION_MS,
  SCREENSHOT_MIME_TYPES
} from "./d1-device-screenshot-repository.mjs";
const PAIRING_TTL_MS = 10 * 60 * 1000;
// A phone that is not in the foreground falls back to a persisted job that runs every 15 minutes
// (DeviceBridgeScheduler.INTERVAL_MS). A command that expires before that poll can never be claimed:
// staging queued device.status twice and both windows closed in 2 minutes, thirteen minutes before the
// phone could check in, while the phone itself was paired and online. A read-only command now stays
// claimable across one fallback poll; a command that changes the phone keeps a short window so an old
// approval cannot be replayed much later.
const FALLBACK_POLL_MS = 15 * 60 * 1000;
const READ_ONLY_COMMAND_TTL_MS = FALLBACK_POLL_MS + 5 * 60 * 1000;
const SENSITIVE_COMMAND_TTL_MS = 5 * 60 * 1000;
// The read-only adapter path allowlist lives in nexus-adapter-registration so the mounted runtime
// and the one-shot tick cannot drift apart. It resolves symlinks and refuses anything outside these
// prefixes, so a command objective cannot read the host filesystem.

function digest(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}
function safeEqual(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length === b.length && timingSafeEqual(a, b);
}
function bearer(req) {
  const value = String(req.headers.authorization || "");
  return value.startsWith("Bearer ") ? value.slice(7).trim() : "";
}
function validDeviceId(value) {
  const id = String(value || "").trim();
  return id.length > 0 && id.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(id);
}
function sanitizeDeviceDetails(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const details = {};
  for (const key of ["manufacturer", "model", "androidRelease", "appVersion"]) {
    if (typeof value[key] === "string") details[key] = value[key].trim().slice(0, 100);
  }
  if (Number.isInteger(value.androidSdk) && value.androidSdk >= 1 && value.androidSdk <= 100) details.androidSdk = value.androidSdk;
  if (Number.isInteger(value.batteryPercent) && value.batteryPercent >= 0 && value.batteryPercent <= 100) details.batteryPercent = value.batteryPercent;
  for (const key of ["charging", "interactive"]) {
    if (typeof value[key] === "boolean") details[key] = value[key];
  }
  return details;
}

/** Task counts for the cockpit, computed from the same task rows every other surface reads. */
function countTaskStates(tasks) {
  const counts = { total: tasks.length, queued: 0, claimed: 0, running: 0, completed: 0, failed: 0, blocked: 0, other: 0 };
  for (const task of tasks) {
    const status = String(task?.status || "").trim();
    if (status === "queued") counts.queued += 1;
    else if (status === "claimed") counts.claimed += 1;
    else if (status === "working") counts.running += 1;
    else if (status === "done") counts.completed += 1;
    else if (status === "failed") counts.failed += 1;
    else if (status === "needs_approval" || status === "blocked") counts.blocked += 1;
    else counts.other += 1;
  }
  return counts;
}

/**
 * The cockpit reads `recovery.state` and `recovery.lastSuccessfulRunAt`. Publishing only
 * `{ok, latestRun}` made the owner's phone show "unknown" and "never" while recovery was healthy.
 * Derived from the same durable tick-run row /system/status reads, with no new query.
 */
export function recoveryFromTickRun(run = null) {
  const row = run && typeof run === "object" ? run : null;
  const outcome = row ? row.outcome || null : null;
  const finished = row ? row.finishedAt || row.startedAt || null : null;
  return {
    ok: Boolean(row),
    latestRun: row,
    state: !row ? "unavailable" : outcome === "ok" ? "observed" : outcome === "running" ? "running" : "degraded",
    outcome,
    lastRunAt: row?.startedAt || null,
    lastSuccessfulRunAt: outcome === "ok" ? finished : null
  };
}

export function registerDeviceCommandBridge(app, {
  env = process.env,
  // Optional ready execution-control plane. Absent, one is built from the durable row query below.
  controls: controlsOverride = null,
  fetchImpl = fetch,
  repository = null,
  // Optional: a function returning the same signals `improvementPass` accepts. When present, the
  // improvement engine runs inside the existing scheduler tick. When absent, the scheduler behaves
  // exactly as before and no improvement is claimed.
  improvementSignals = null,
  // Mission 073: the existing process status collector. The self-healing scan uses this same
  // read-only status document for observations, so there is no second health collector.
  systemStatusProvider = null,
  // Workforce coordination, also inside the existing scheduler tick and lease. Both callbacks come
  // from the runtime, which refuses to do anything unless its own flag is on and its schema exists,
  // so passing them here never activates the workforce by itself.
  workforceIntake = null,
  workforceRunner = null,
  // Mission pipeline provider: () => { submit, run, get } or null. Absent, the mission routes answer 503.
  missions = null,
  // Mission coordination, also invoked under the scheduler lease. The runtime refuses when its flag
  // is off, so passing it is attachment, not activation.
  missionTick = null,
  // The durable provider runtime, when this process attached one. It is read-only here: the bridge
  // exposes its truthful status through /health, /system/status and one authenticated AX route. No
  // submit route is mounted, and the gateway itself refuses dispatch while its execution gate is off.
  providerRuntime = null,
  // Existing cockpit extension: optional read-only provider for the latest durable autonomy.proof
  // evidence. Absent means the cockpit reports it as unknown/absent, never as verified.
  autonomyProofProvider = null,
  // Owner attestation for memory writes. Verification happens here when a key is configured;
  // enforcement is a separate switch so an existing route-authenticated owner write is not silently
  // broken by installing a key. Attestations that are supplied are always verified.
  ownerVerifier = null,
  ownerAttestationEnforce = false,
  // Optional injection points for tests and embedded use. In a deployment every one of these is
  // derived from the same env object, so /ax/command and the Nexus worker can only ever address
  // one database: the D1 id named by HABITAT_D1_DATABASE_ID.
  taskRepository = null,
  // Mission 055: the existing staging gateway repository, injected by server.mjs. Tests inject an
  // isolated SQLite-backed repository; the route refuses any non-staging or production target first.
  gatewayRepository = null,
  query = null,
  adapters = null,
  // Optional injection for tests/embedders. In a deployment both are derived from the same D1
  // database as every other store, so memory and notifications can never point somewhere else.
  memoryRepository = null,
  notificationRepository = null,
  objectiveRepository = null,
  incidentRepository = null,
  securityRepository = null,
  schedulerRepository = null,
  schedulerFindingRepository = null,
  // The durable tick-run ledger (migration 0028). Read-only here: the web process inspects the last
  // recorded tick, it never writes one. Absence makes recovery report `unavailable`, not silence.
  tickRunRepository = null,
  // Durable single-use nonce registry for scheduler overrun acknowledgements (migration 0036).
  // Additive and read/write only through the consume path; absence makes acknowledgements 503.
  schedulerAckRepository = null,
  // Screenshots are private owner data with a 24-hour retention; the store is additive and its
  // absence only makes the screenshot routes report 503.
  screenshotRepository = null,
  // Mission 14: the durable Ax <-> NEXUS message store. On a deployment it is created on the same
  // D1 database as every other additive store; embedders and tests may inject one.
  messageRepository = null,
  handleSignals = false,
  exitOnSignal = false,
  log = console
} = {}) {
  const hasD1 = ["CLOUDFLARE_ACCOUNT_ID", "HABITAT_D1_DATABASE_ID", "HABITAT_D1_API_TOKEN"]
    .every(key => String(env[key] || "").trim());
  // Mission 065: the coupled rotation transaction runs only in the dedicated staging Worker
  // through its D1 binding. Construction is safe when unconfigured; the rotation route fails
  // closed before nonce consumption unless both the pinned Worker URL and service token exist.
  const rotationWorker = createOwnerRotationWorkerClient({
    url: env.HABITAT_ROTATION_WORKER_URL,
    token: env.HABITAT_ROTATION_WORKER_TOKEN,
    fetchImpl
  });
  const store = repository || (hasD1 ? createD1DeviceCommandRepository({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    databaseId: env.HABITAT_D1_DATABASE_ID,
    apiToken: env.HABITAT_D1_API_TOKEN,
    fetchImpl,
    rotationWorker
  }) : null);

  const axToken = String(env.HABITAT_AX_BRIDGE_TOKEN || "");

  // Durable Ax memory and notification events are additive stores on the same database. They are
  // independent of task execution: if either is unavailable, planning and execution still work and
  // the control center reports the capability as unavailable instead of losing the run.
  const memoryProject = String(env.HABITAT_AX_MEMORY_PROJECT || "habitat").trim().toLowerCase() || "habitat";
  const memoryStore = memoryRepository || (hasD1 ? createD1AxMemoryRepository({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    databaseId: env.HABITAT_D1_DATABASE_ID,
    apiToken: env.HABITAT_D1_API_TOKEN,
    fetchImpl,
    ownerVerifier,
    ownerPolicy: ownerVerifier && ownerAttestationEnforce ? "required" : "optional"
  }) : null);
  const notificationStore = notificationRepository || (hasD1 ? createD1AxNotificationRepository({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    databaseId: env.HABITAT_D1_DATABASE_ID,
    apiToken: env.HABITAT_D1_API_TOKEN,
    fetchImpl
  }) : null);
  const notifications = notificationStore ? createNotificationService({ repository: notificationStore, project: memoryProject, log }) : null;
  const memoryContext = memoryStore ? createAxMemoryContext({ repository: memoryStore, project: memoryProject, log }) : null;
  // Mission 10 additive stores: durable objective lifecycles and incident history. Both live on the
  // same D1 database as everything else and neither replaces a task table.
  const objectiveStore = objectiveRepository || (hasD1 ? createD1AxObjectiveRepository({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    databaseId: env.HABITAT_D1_DATABASE_ID,
    apiToken: env.HABITAT_D1_API_TOKEN,
    fetchImpl
  }) : null);
  const objectives = objectiveStore ? createObjectiveService({ repository: objectiveStore, log }) : null;
  const incidentStore = incidentRepository || (hasD1 ? createD1AxIncidentRepository({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    databaseId: env.HABITAT_D1_DATABASE_ID,
    apiToken: env.HABITAT_D1_API_TOKEN,
    fetchImpl
  }) : null);
  const incidents = incidentStore ? createIncidentService({ repository: incidentStore, log }) : null;
  // Append-only security audit and the trigger-agnostic scheduler. Both are additive stores on the
  // same database; if either is absent, its surface reports 503 instead of pretending to work.
  const screenshotStore = screenshotRepository || (hasD1 ? createD1DeviceScreenshotRepository({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    databaseId: env.HABITAT_D1_DATABASE_ID,
    apiToken: env.HABITAT_D1_API_TOKEN,
    fetchImpl
  }) : null);
  const securityStore = securityRepository || (hasD1 ? createD1AxSecurityEventRepository({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    databaseId: env.HABITAT_D1_DATABASE_ID,
    apiToken: env.HABITAT_D1_API_TOKEN,
    fetchImpl
  }) : null);
  const securityEvents = securityStore ? createSecurityEventService({ repository: securityStore, log }) : null;
  // Strict: the tick ledger and the acknowledgement replay registry must prove they are readable.
  // A malformed D1 envelope may never look empty. Both share one strict query over the same database.
  const strictTickQuery = hasD1 ? createStrictD1RowQuery({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    databaseId: env.HABITAT_D1_DATABASE_ID,
    apiToken: env.HABITAT_D1_API_TOKEN,
    fetchImpl
  }) : null;
  const tickRunStore = tickRunRepository || (hasD1 ? createQueryTickRuns({ query: strictTickQuery }) : null);
  // The repository has no release path; a spent nonce stays spent. Absence makes acknowledgements 503.
  const schedulerAckStore = schedulerAckRepository || (hasD1 ? createSchedulerOverrunAckRepository({ query: strictTickQuery }) : null);
  // Identity lives beside memory, not inside a provider. Without a store it still exists from code.
  // The facts provider is lazy because the bounded scheduler is built later in this function; it
  // calls only the bounded scheduler's read-only status, never the legacy compatibility status.
  const identity = createAxIdentity({
    repository: memoryStore,
    project: "ax",
    log,
    ownerVerifier,
    schedulerAckStore,
    schedulerAckFactsProvider: () => (boundedScheduler ? boundedScheduler.status() : null)
  });
  // Durable execution control plane (Missions 052-055). Additive idempotent DDL on the same D1
  // database: the tables are created, not migrated. Without D1 the control plane is absent and every
  // control surface answers 503 rather than pretending to gate execution.
  const controlRowQuery = hasD1 ? createD1RowQuery({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    databaseId: env.HABITAT_D1_DATABASE_ID,
    apiToken: env.HABITAT_D1_API_TOKEN,
    fetchImpl
  }) : null;
  // An embedding may already own a control plane. It is used as-is, and no second repository is built.
  const controlStore = !controlsOverride && controlRowQuery ? createQueryControlRepository({ query: controlRowQuery }) : null;
  const controls = controlsOverride || (controlStore ? createExecutionControls({ repository: controlStore }) : null);
  const controlsReady = controls && typeof controls.initialize === "function"
    ? controls.initialize().catch(error => {
        console.error("EXECUTION_CONTROL_INIT_FAILED", String(error?.message || error));
        return { ok: false, code: "control_store_unavailable" };
      })
    : Promise.resolve({ ok: true, skipped: true });
  const schedulerStore = schedulerRepository || (hasD1 ? createD1SchedulerRepository({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    databaseId: env.HABITAT_D1_DATABASE_ID,
    apiToken: env.HABITAT_D1_API_TOKEN,
    fetchImpl
  }) : null);
  // Durable per-finding evidence (migration 0039). The repository only probes and writes the
  // dedicated table; it never runs DDL. When the migration is absent the scheduler reports
  // `schema_missing` in its finding evidence and the tick outcome is unchanged.
  const schedulerFindingStore = schedulerFindingRepository || (hasD1 ? createD1SchedulerFindingRepository({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    databaseId: env.HABITAT_D1_DATABASE_ID,
    apiToken: env.HABITAT_D1_API_TOKEN,
    fetchImpl
  }) : null);
  // The Ax <-> NEXUS message channel. Only read-only adapters are allowed through it, and the
  // channel never executes anything itself: the scheduler's autonomy pass does, under a lease.
  const messageStore = messageRepository || (hasD1 ? createD1AxMessageRepository({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    databaseId: env.HABITAT_D1_DATABASE_ID,
    apiToken: env.HABITAT_D1_API_TOKEN,
    fetchImpl
  }) : null);
  const messages = messageStore ? createMessageChannel({
    repository: messageStore,
    allowedAdapters: READ_ONLY_ADAPTER_NAMES,
    security: securityEvents,
    notifications,
    project: memoryProject,
    log
  }) : null;
  let schedulerRef = null;
  // Assigned below, before any route or tick can call resolveScheduler(). Declaring it here lets the
  // legacy scheduler omit its mission callback exactly when the bounded scheduler owns advancement.
  let boundedScheduler = null;
  function resolveScheduler() {
    if (!schedulerStore) return null;
    if (schedulerRef) return schedulerRef;
    schedulerRef = createSchedulerService({
      ticks: schedulerStore,
      findingStore: schedulerFindingStore,
      controls,
      recovery: resolveRecovery(),
      objectives,
      // Only a configured run store can prove a bound reservation is dead. When it is unavailable,
      // getRun throws and the scheduler keeps the reservation rather than freeing budget blindly.
      runs: {
        async getRun(runId) {
          if (!axOrchestrator?.enabled) throw new Error("run_store_unavailable");
          return axOrchestrator.getRun(runId);
        }
      },
      notifications,
      // One bounded autonomy pass per tick, under the same lease as recovery.
      autonomy: () => runAutonomy(),
      // Continuous improvement rides the same tick and the same lease, and can only read what the
      // caller can observe. Nothing here notifies directly: the scheduler's existing bounded
      // notification step carries it, so there is still one alerting path.
      improvement: improvementSignals ? createImprovementMonitor({ readSignals: improvementSignals }).check : null,
      workforceIntake,
      workforceRunner,
      missionProvider: () => (typeof missions === "function" ? missions() : missions),
      // When the bounded scheduler is mounted it calls the one advance contract after runOnce, so the
      // legacy callback must stay off or the same tick would advance missions twice. Without the
      // bounded scheduler, this remains the single fallback advancement path.
      mission: boundedScheduler ? null : missionTick,
      // Approval-expiry monitoring rides this same tick and lease. It never decides an approval and
      // never starts work: it sweeps due expiries in the approval ledger and reports them.
      approvalExpiry: ({ withinMs } = {}) => (
        axNetwork && typeof axNetwork.approvalExpiry === "function"
          ? axNetwork.approvalExpiry({ withinMs })
          : null
      ),
      log
    });
    return schedulerRef;
  }

  // Autonomous supervisor (mission 040). One pass per request, no timer, no second task store: it
  // observes the same command tasks, controls and status collector every other surface uses. The
  // autonomy level is durable and starts at OBSERVE, so mounting this cannot perform recovery on its
  // own. A recovery executor is only attached when HABITAT_SUPERVISOR_APPLY_RECOVERY is exactly
  // "true" AND the action is allowlisted; otherwise the service records what it would have done.
  let supervisorRef = null;
  let supervisorUnavailable = null;
  const operationalQuery = query || controlRowQuery;
  const operationalReader = operationalQuery ? createOperationalSignalReader({ query: operationalQuery }) : null;
  const collectOperational = async () => {
    const collection = operationalReader ? await operationalReader.collect() : null;
    const refusal = await executionRefusal(controls);
    return operationalVerdict(collection, refusal);
  };
  function resolveSupervisor() {
    if (supervisorRef) return supervisorRef;
    if (supervisorUnavailable) return null;
    // In a deployment `query` is an injection point for tests and embedders and is absent, exactly
    // as for every other durable store here. The control-plane query above is derived from the same
    // env and the same D1 database, so reusing it keeps the supervisor on that one database instead
    // of unmounting itself in a real deployment.
    const supervisorQuery = query || controlRowQuery;
    if (!supervisorQuery) { supervisorUnavailable = "d1_query_unavailable"; return null; }
    const applyEnabled = String(env.HABITAT_SUPERVISOR_APPLY_RECOVERY || "").trim().toLowerCase() === "true";
    const allowedActions = String(env.HABITAT_SUPERVISOR_RECOVERY_ACTIONS || "")
      .split(",").map(item => item.trim()).filter(Boolean);
    supervisorRef = createSupervisorService({
      repository: createQuerySupervisorRepository({ query: supervisorQuery }),
      collectOperational,
      collectSignals: async () => {
        const signals = typeof improvementSignals === "function" ? await improvementSignals() : null;
        const status = signals?.systemStatus || null;
        if (!status) return {};
        const snapshot = controls && typeof controls.snapshot === "function" ? await controls.snapshot() : null;
        return signalsFromSystemStatus(status, {
          controls: { state: snapshot?.state || null },
          approvals: { pending: 0, oldestAt: null }
        });
      },
      listTasks: async ({ limit } = {}) => {
        if (!commandApi || typeof commandApi.engine?.list !== "function") return { ok: true, tasks: [] };
        return commandApi.engine.list({ limit: Math.min(Number(limit) || 50, 100) });
      },
      controls,
      allowedActions,
      notify: notifications
        ? async alert => notifications.record({
          type: "system.recovery",
          dedupeKey: "supervisor:" + String(alert.fingerprint || "alert"),
          title: String(alert.title || "Supervisor alert").slice(0, 120),
          body: String((alert.subsystem || "supervisor") + ": " + (alert.reason || "needs attention")).slice(0, 600)
        })
        : null,
      applyRecovery: applyEnabled
        ? async ({ action, task }) => {
          // The engine owns the transition; the supervisor never writes task state itself.
          if (action === "requeue_expired_lease" && typeof commandApi?.engine?.requeue === "function") {
            const outcome = await commandApi.engine.requeue({ taskId: task.id, by: "supervisor", reason: "expired_lease" });
            return { ok: outcome?.ok === true, code: outcome?.code || null };
          }
          return { ok: false, code: "recovery_action_unavailable" };
        }
        : null,
      log
    });
    return supervisorRef;
  }

  // The bounded scheduler is the only recurring entry point, and it is disabled by default with no
  // timer installed. Its run callback is the existing scheduler tick, so maintenance still happens in
  // exactly one place and is recorded in the one durable tick ledger.
  boundedScheduler = controls && tickRunStore
    ? createBoundedScheduler({
        controls,
        tickRuns: tickRunStore,
        store: controlRowQuery ? createQuerySchedulerStore({ query: controlRowQuery }) : undefined,
        runOnce: async (context = {}) => {
          const scheduler = resolveScheduler();
          if (!scheduler) return { ok: false, code: "scheduler_not_configured" };
          // The tick's own deadline and abort signal travel into the maintenance pass. Dropping them
          // here let maintenance spend the whole bound with no way to notice it had run out.
          return scheduler.tick({
            trigger: context.trigger,
            signal: context.signal || null,
            deadlineMs: context.deadlineMs ?? null
          });
        },
        // The only mission advancement call in a bounded tick. `missionTick` is the mission
        // runtime's advance contract (limit, signal, deadlineMs, runId); it is not a second engine.
        missions: missionTick ? { advance: (options) => missionTick(options) } : null,
        log
      })
    : null;

  const schedulerCompat = boundedScheduler
    ? createSchedulerCompat({ bounded: boundedScheduler, legacy: () => resolveScheduler(), log })
    : null;

  async function readOptionalCockpitJson(file) {
    if (!file) return null;
    try {
      return JSON.parse(await fs.readFile(String(file), "utf8"));
    } catch {
      return { __unreadable: true, source: path.basename(String(file)) };
    }
  }

  /** The composed cockpit payload. Every field is owned by another module; nothing is re-derived. */
  async function cockpitProvider() {
    const snapshot = controls ? await controls.snapshot().catch(() => null) : null;
    const operational = await collectOperational();
    const presence = nexusRuntime && typeof nexusRuntime.presence === "function"
      ? await nexusRuntime.presence().catch(() => null)
      : null;
    const listed = taskRepository && typeof taskRepository.list === "function"
      ? await taskRepository.list({ limit: 200 }).catch(() => null)
      : null;
    const tasks = Array.isArray(listed) ? listed : Array.isArray(listed?.tasks) ? listed.tasks : null;
    const status = {
      generatedAt: new Date().toISOString(),
      commit: env.HABITAT_VERSION || null,
      components: {
        workers: { execution: presence?.executor || null, heartbeat: presence?.heartbeat || null },
        tasks: tasks ? countTaskStates(tasks) : null
      }
    };
    const queue = presence?.queue || null;
    const events = controls ? await controls.events({ limit: 25 }).catch(() => []) : [];
    // Approvals come from the durable task rows the engine parks; nothing is inferred from a count.
    const pending = Array.isArray(tasks) ? tasks.filter(task => task && task.status === "needs_approval") : null;
    // Recovery comes from the tick ledger, the same record /system/status reads. The cockpit reads
    // `state` and `lastSuccessfulRunAt`, so both are derived here: publishing only {ok, latestRun}
    // made the owner's phone show "unknown" and "never" while recovery was in fact healthy.
    const run = await latestTickRun();
    status.components.recovery = tickRunStore ? recoveryFromTickRun(run) : null;
    if (env.HABITAT_ENVIRONMENT) {
      status.components.environment = { name: String(env.HABITAT_ENVIRONMENT).trim().slice(0, 40) };
    }
    const [localTests, incomeReport] = await Promise.all([
      readOptionalCockpitJson(env.HABITAT_LOCAL_TEST_HEALTH_PATH),
      readOptionalCockpitJson(env.HABITAT_INCOME_REPORT_PATH)
    ]);
    const completedTasks = (Array.isArray(tasks) ? tasks : [])
      .filter((task) => task && ["completed", "verified"].includes(String(task.status || "").toLowerCase()))
      .sort((left, right) => String(right.completedAt || right.updatedAt || right.createdAt || "")
        .localeCompare(String(left.completedAt || left.updatedAt || left.createdAt || "")));
    const lastAutonomousTask = completedTasks[0] || null;
    // Report the cockpit from the same control snapshot this payload carries. A static healthy flag
    // here made the authenticated cockpit claim a healthy autonomy model even when the control
    // store was unreadable; a missing control plane stays UNKNOWN and a failed read is FAILED.
    const cockpitObserved = Boolean(snapshot && snapshot.ok === true && typeof snapshot.state === "string" && snapshot.state.length > 0);
    const cockpitObservation = !controls
      ? cockpitObservationFromProbe({ mounted: false, code: "cockpit_not_mounted" })
      : cockpitObserved
        ? cockpitObservationFromProbe({ ok: true, observed: true, generatedAt: status.generatedAt, version: COCKPIT_VERSION })
        : cockpitObservationFromProbe({ ok: false, observed: true, code: "cockpit_controls_unavailable" });
    const autonomy = autonomyFromSystemStatus(status, {
      queue,
      ...artifactObservationsFromProviderStatus(providerRuntime ? providerRuntime.status() : {}),
      cockpit: cockpitObservation
    });
    let autonomyProof = null;
    if (typeof autonomyProofProvider === "function") {
      try {
        autonomyProof = await autonomyProofProvider();
      } catch {
        autonomyProof = { observed: false, available: false, note: "Autonomy proof readback failed." };
      }
    }
    return buildCockpitPayload({
      status,
      autonomy,
      autonomyProof,
      controls: snapshot,
      scheduler: boundedScheduler ? await boundedScheduler.status().catch(() => null) : null,
      operational,
      queue,
      approvals: pending
        ? {
            count: pending.length,
            pending: pending.slice(0, 20).map(task => ({
              id: task.id || null,
              title: task.title || null,
              adapter: task.adapter || null,
              riskClass: task.riskClass || null,
              createdAt: task.createdAt || null
            }))
          }
        : null,
      workloads: describeWorkloads().ready,
      events: Array.isArray(events) ? events : events?.events || [],
      exceptions: detectExceptions({ status, queue, controls: snapshot }),
      providerGateway: providerRuntime ? providerRuntime.status() : null,
      localTests,
      income: incomeReport,
      lastAutonomousTask: lastAutonomousTask
        ? {
            id: lastAutonomousTask.id,
            title: lastAutonomousTask.title,
            status: lastAutonomousTask.status,
            adapter: lastAutonomousTask.adapter,
            completedAt: lastAutonomousTask.completedAt,
            updatedAt: lastAutonomousTask.updatedAt,
            createdAt: lastAutonomousTask.createdAt,
            verified: typeof lastAutonomousTask.verified === "boolean" ? lastAutonomousTask.verified : undefined
          }
        : null
    });
  }

  /**
   * Observe the mounted cockpit route by composing the same payload it serves.
   * No secrets are copied: only the ok result, version and timestamp become evidence.
   */
  async function cockpitObservation() {
    if (!controls) return cockpitObservationFromProbe({ mounted: false, code: "cockpit_not_mounted" });
    try {
      const payload = await cockpitProvider();
      const controlsObserved = typeof payload?.controls?.state === "string" && payload.controls.state.length > 0;
      const observedOk = payload?.ok === true && controlsObserved;
      return cockpitObservationFromProbe({
        ok: observedOk,
        observed: true,
        code: observedOk || payload?.ok !== true ? undefined : "cockpit_controls_unavailable",
        generatedAt: payload?.generatedAt || null,
        version: payload?.version ?? null
      });
    } catch (error) {
      log.warn?.("COCKPIT_OBSERVATION_FAILED " + String(error?.message || error).slice(0, 120));
      return cockpitObservationFromProbe({ ok: false, observed: false, code: "cockpit_load_failed" });
    }
  }

  /** Latest durable tick, or null. A missing table is unknown, never an empty healthy history. */
  async function latestTickRun() {
    if (!tickRunStore) return null;
    try {
      return await tickRunStore.latest({ lane: "nexus_tick" });
    } catch {
      return null;
    }
  }

  /**
   * The owner readiness report. Every fact is copied from a module that already reported it:
   * control plane, task store health, queue, worker heartbeat, scheduler, notifications, D1.
   * A missing fact stays "unknown" and can never render the system ready.
   */
  async function readinessProvider() {
    const snapshot = controls ? await controls.snapshot().catch(() => null) : null;
    const presence = nexusRuntime && typeof nexusRuntime.presence === "function"
      ? await nexusRuntime.presence().catch(() => null)
      : null;
    const storeHealth = taskRepository && typeof taskRepository.healthCheck === "function"
      ? await taskRepository.healthCheck().catch(() => ({ ok: false, code: "task_store_unavailable" }))
      : null;
    const bounded = boundedScheduler ? await boundedScheduler.status().catch(() => null) : null;
    return buildReadiness({
      controls: snapshot,
      presence,
      queue: presence?.queue || null,
      scheduler: bounded || (boundedScheduler ? { ok: false, code: "scheduler_status_unavailable" } : { ok: true, enabled: false }),
      taskStore: storeHealth,
      checkpoints: null,
      notifications: notifications ? { ok: true } : null,
      database: controlRowQuery ? { ok: true, detail: "D1" } : { ok: false, code: "d1_not_configured" }
    });
  }

  /**
   * The AX presence state the phone renders. Derived from the verified heartbeat, the durable control
   * row, pending approvals, the tick ledger and live task rows. Offline is factual, never decorative.
   */
  async function avatarProvider() {
    const snapshot = controls ? await controls.snapshot().catch(() => null) : null;
    const presence = nexusRuntime && typeof nexusRuntime.presence === "function"
      ? await nexusRuntime.presence().catch(() => null)
      : null;
    const listed = taskRepository && typeof taskRepository.list === "function"
      ? await taskRepository.list({ limit: 200 }).catch(() => null)
      : null;
    const tasks = Array.isArray(listed) ? listed : Array.isArray(listed?.tasks) ? listed.tasks : [];
    const pending = tasks.filter(task => task && task.status === "needs_approval").length;
    const active = tasks.filter(task => task && (task.status === "claimed" || task.status === "working")).length;
    const run = await latestTickRun();
    const state = deriveAvatarState({ presence, controls: snapshot, activeRuns: active });
    const stopped = snapshot?.state === "stopped";
    const paused = snapshot?.state === "paused";
    const recovering = Boolean(run && ["interrupted", "incomplete", "failed"].includes(run.outcome));
    let mode = state.mode;
    let label = state.label;
    let reason = state.reason;
    if (!state.connected) {
      mode = "offline";
    } else if (stopped) {
      mode = "attention";
      label = "Attention required";
      reason = "emergency_stop";
    } else if (paused) {
      mode = "attention";
      label = "Attention required";
      reason = "paused_by_owner";
    } else if (pending > 0) {
      mode = "awaiting_approval";
      label = "Waiting for approval";
      reason = pending + " approval(s) pending";
    } else if (recovering) {
      mode = "recovering";
      label = "Recovering";
      reason = "last tick " + run.outcome;
    } else if (active > 0) {
      mode = "executing";
      label = "Executing";
      reason = active + " task(s) live";
    } else if (state.connected) {
      mode = "online";
      label = "Online";
    }
    return {
      ok: true,
      avatar: {
        ...state,
        mode,
        label,
        reason,
        paused,
        emergencyStop: stopped,
        pendingApprovals: pending,
        activeRuns: active,
        operational: state.connected && !stopped && !paused
      }
    };
  }

  // Sandboxed acceptance scenarios. The instance is lazy because it needs the engine the command
  // surface builds; history is kept once created so repeated phone tests stay comparable.
  let acceptanceInstance = null;
  function acceptanceMode() {
    if (!acceptanceInstance && commandApi?.engine) {
      acceptanceInstance = createAcceptanceMode({ controls, engine: commandApi.engine, taskRepository, checkpoints: null });
    }
    return acceptanceInstance || createAcceptanceMode({ controls, engine: commandApi?.engine || null, taskRepository, checkpoints: null });
  }
  const acceptanceSurface = {
    scenarios: () => acceptanceMode().scenarios(),
    run: args => acceptanceMode().run(args),
    reset: args => acceptanceMode().reset(args),
    lastRuns: args => acceptanceMode().lastRuns(args)
  };

  /** The exception feed reads the same projection the cockpit renders; it owns no state. */
  async function exceptionProvider() {
    const snapshot = controls ? await controls.snapshot().catch(() => null) : null;
    const presence = nexusRuntime && typeof nexusRuntime.presence === "function"
      ? await nexusRuntime.presence().catch(() => null)
      : null;
    const listed = taskRepository && typeof taskRepository.list === "function"
      ? await taskRepository.list({ limit: 200 }).catch(() => null)
      : null;
    const tasks = Array.isArray(listed) ? listed : Array.isArray(listed?.tasks) ? listed.tasks : null;
    const status = {
      generatedAt: new Date().toISOString(),
      components: { tasks: tasks ? countTaskStates(tasks) : null }
    };
    return {
      list: () => detectExceptions({ status, queue: presence?.queue || null, controls: snapshot })
    };
  }

  /**
   * Autonomous execution, run once per scheduler tick while the tick lease is held.
   *
   * 1. Drain the Ax message channel: submit queued messages through the same idempotent engine key,
   *    reconcile working ones from their task rows, and dead-letter after the retry limit.
   * 2. Advance objectives that are eligible under `autonomousPolicy`: owner-authorized work, or a
   *    low-risk plan that needs no approval and names no prohibited permission.
   *
   * Nothing here approves anything, spends outside a reservation, or completes an objective. A
   * failure is reported in the tick report and retried on a later tick, never silently swallowed.
   */
  async function runAutonomy() {
    const report = { ok: true, messages: null, objectives: null };
    if (messages) {
      try {
        report.messages = await messages.drain({
          execute: async message => {
            if (!commandApi?.engine) {
              return { ok: false, code: "executor_unavailable", message: "The command engine is not mounted.", retryable: true };
            }
            const submitted = await commandApi.engine.submit({
              objective: message.objective || message.body,
              requestedBy: "ax",
              role: "ax",
              adapter: message.adapter,
              // Deterministic per message: a crash after the claim re-submits the same key and the
              // engine returns the original task instead of creating a second one.
              idempotencyKey: "message:" + message.id
            });
            if (submitted.ok !== true) {
              return {
                ok: false,
                code: submitted.code || "submit_failed",
                message: submitted.error || null,
                retryable: submitted.code !== "adapter_not_allowed"
              };
            }
            return { ok: true, taskId: submitted.task.id };
          },
          check: async message => {
            if (!commandApi?.engine || !message.taskId) return { status: "working" };
            const read = await commandApi.engine.get(message.taskId);
            if (!read || read.ok === false || !read.task) return { status: "working" };
            const task = read.task;
            if (task.status === "done") {
              return { status: "done", result: { summary: task.result?.summary || "adapter completed", evidence: task.result?.evidence || [] } };
            }
            if (task.status === "failed" || task.status === "cancelled") {
              return { status: "failed", error: { code: task.status, message: task.error || null }, retryable: false };
            }
            return { status: "working" };
          }
        });
      } catch (error) {
        log.error?.("AX_AUTONOMY_MESSAGE_DRAIN_FAILED", String(error?.message || error).slice(0, 160));
        report.messages = { ok: false, code: "message_drain_failed" };
      }
    }

    const orchestrator = typeof orchestratorResolver === "function" ? orchestratorResolver() : null;
    if (objectives && orchestrator?.enabled) {
      const advanced = [];
      let rows = [];
      try {
        rows = await objectives.list({ limit: 20 });
      } catch (error) {
        report.objectives = { ok: false, code: "objective_list_failed" };
      }
      for (const row of rows) {
        const policy = autonomousPolicy(row);
        if (!policy.ok) continue;
        try {
          const started = await objectives.start(row.id, { by: "nexus-autonomy" });
          if (started.ok !== true) {
            advanced.push({ id: row.id, ok: false, code: started.code || "start_failed" });
            continue;
          }
          // An agent-oriented plan is driven by the mission work cycle, not by the adapter
          // dispatcher: the two never share a run. The cycle owns its own lease, so a mission that
          // is already running answers `work_cycle_busy` and is retried on a later tick.
          const agentPlan = Array.isArray(row.plan?.steps) && row.plan.steps.length > 0 &&
            row.plan.steps.every(step => step.agent && !step.adapter);
          const cycle = agentPlan ? resolveWorkCycle() : null;
          if (cycle) {
            const mission = await cycle.run({ objectiveId: row.id, by: "nexus-autonomy" });
            advanced.push({
              id: row.id,
              ok: mission.ok === true,
              code: mission.code || null,
              runId: null,
              missionStatus: mission.status || null
            });
            continue;
          }
          const dispatched = await dispatchObjective({
            objectives,
            orchestrator,
            objectiveId: row.id,
            recordSecurity: entry => securityEvents?.record(entry),
            by: "nexus-autonomy"
          });
          advanced.push({ id: row.id, ok: dispatched.ok === true, code: dispatched.code || null, runId: dispatched.run?.id || null });
        } catch (error) {
          log.error?.("AX_AUTONOMY_OBJECTIVE_FAILED", String(error?.message || error).slice(0, 160));
          advanced.push({ id: row.id, ok: false, code: "autonomy_error" });
        }
      }
      report.objectives = { ok: true, examined: rows.length, advanced };
    } else if (objectives) {
      report.objectives = { ok: false, code: orchestrator?.code || "orchestrator_not_resolved", reason: "objective autonomy needs a configured Ax run store" };
    }
    return report;
  }
  const projects = createProjectRegistry({ objectives, memory: memoryContext });
  const agentTransports = resolveAgentTransports(env);
  // Off unless NEXUS_MODEL_PLANNING_ENABLED=true and a free model is explicitly configured. The
  // planner owns its own cost governor, so every mission shares the same daily ceiling.
  // D1-backed when credentials exist, so the daily ceiling survives a restart and is shared by
  // every instance; the in-memory ledger remains the honest fallback for local runs.
  const costLedger = createD1CostLedgerStoreFromEnv(env, { fetchImpl });
  const missionPlanner = resolveMissionPlanner(env, { costStore: costLedger });
  const circuitBreaker = createProviderCircuitBreaker({
    failureThreshold: Number(env.AX_CIRCUIT_FAILURES) || 3,
    cooldownMs: Number(env.AX_CIRCUIT_COOLDOWN_MS) || 60_000
  });

  const requireAx = markAuth(function requireAx(req, res, next) {
    if (!axToken || !safeEqual(bearer(req), axToken)) {
      return res.status(401).json({ ok: false, error: "Ax bridge authentication required." });
    }
    next();
  }, AUTH_LEVELS.AUTHENTICATED, "requireAx");
  function requireStore(_req, res, next) {
    if (!store || !ready) {
      return res.status(503).json({
        ok: false,
        error: "Device command bridge is unavailable; durable D1 storage is not ready."
      });
    }
    next();
  }
  const requireDevice = markAuth(async function requireDevice(req, res, next) {
    const deviceId = String(req.query?.deviceId || req.body?.deviceId || "").trim();
    const token = bearer(req);
    try {
      if (!validDeviceId(deviceId) || !token || !await store.verifyDeviceToken(token, deviceId)) {
        // A rejected device credential used to leave no trace at all, which made "the phone stopped
        // talking" indistinguishable from "the phone is being refused". Log the reason only: never the
        // device id, the token or anything derived from them.
        const reason = !validDeviceId(deviceId) ? "invalid_device_id" : !token ? "missing_token" : "token_mismatch";
        console.warn("DEVICE_COMMAND_AUTH_REJECTED", JSON.stringify({ reason }));
        return res.status(401).json({ ok: false, error: "Paired device authentication required." });
      }
      await store.touchDevice(deviceId, new Date().toISOString());
      req.habitatDeviceId = deviceId;
      next();
    } catch (error) {
      console.error("DEVICE_COMMAND_AUTH_FAILED", String(error?.message || error));
      return res.status(503).json({ ok: false, error: "Device authentication is temporarily unavailable." });
    }
  }, AUTH_LEVELS.AUTHENTICATED, "requireDevice");

  let ready = false;

  // Ax creates a short-lived one-time code. Only its SHA-256 digest is persisted.
  app.post("/ax/device/pairings", requireAx, requireStore, async (req, res) => {
    try {
      const deviceId = String(req.body?.deviceId || "").trim();
      if (!validDeviceId(deviceId)) {
        return res.status(400).json({ ok: false, error: "A valid deviceId is required." });
      }
      const code = randomBytes(16).toString("base64url");
      const createdAt = new Date().toISOString();
      const expiresAt = new Date(Date.now() + PAIRING_TTL_MS).toISOString();
      await store.createPairing({ codeHash: digest(code), deviceId, createdAt, expiresAt });
      securityEvents?.record({
        category: "device.pairing",
        severity: "info",
        outcome: "recorded",
        actor: "ax",
        deviceId,
        correlationId: String(req.headers?.["x-correlation-id"] || "").slice(0, 120) || null,
        summary: "Pairing challenge issued (single use, short lived)",
        evidence: JSON.stringify({ expiresAt, singleUse: true })
      }).catch?.(() => {});
      return res.status(201).json({ ok: true, pairing: { code, deviceId, expiresAt, singleUse: true } });
    } catch (error) {
      console.error("DEVICE_PAIRING_CREATE_FAILED", String(error?.message || error));
      return res.status(500).json({ ok: false, error: "Unable to create device pairing." });
    }
  });

  // The phone exchanges the one-time code for a per-device bearer token.
  // The raw token is returned once and never stored server-side.
  app.post("/device/heartbeat", requireStore, requireDevice, async (req, res) => {
    const details = sanitizeDeviceDetails(req.body?.details);
    if (!details) return res.status(400).json({ ok: false, error: "A structured device status object is required." });
    try {
      const seenAt = new Date().toISOString();
      await store.updateDeviceInfo(req.habitatDeviceId, seenAt, details);
      return res.json({ ok: true, deviceId: req.habitatDeviceId, lastSeenAt: seenAt });
    } catch (error) {
      console.error("DEVICE_HEARTBEAT_FAILED", String(error?.message || error));
      return res.status(500).json({ ok: false, error: "Unable to record device status." });
    }
  });

  // Mission 055/056: staging-only, paired-device-authenticated registration of the phone-owned
  // heartbeat client. Runs the pinned-identity and gateway-readiness checks before any device or
  // gateway write; scope, label and credential format are fixed server-side, and ownership is
  // bound to the authenticated `req.habitatDeviceId`. The response is metadata only and no
  // application log contains the token, hash or request body.
  function requireStagingGatewayRegistration(_req, res, next) {
    const target = validateHeartbeatStagingTarget(env);
    if (!target.ok) {
      return res.status(403).json({
        ok: false,
        code: target.code,
        error: "Heartbeat client registration is limited to the pinned staging environment."
      });
    }
    if (!gatewayEnabled(env) || !gatewayRepository) {
      return res.status(503).json({
        ok: false,
        code: "gateway_not_configured",
        error: "The staging gateway is not available."
      });
    }
    next();
  }

  app.post("/device/gateway-client", requireStagingGatewayRegistration, requireStore, requireDevice, async (req, res) => {
    try {
      const result = await registerHeartbeatClient({ gatewayRepository, body: req.body, ownerDeviceId: req.habitatDeviceId });
      if (!result.ok) return res.status(result.status).json({ ok: false, code: result.code, error: result.error });
      return res.status(result.status).json({
        ok: true,
        created: result.created,
        idempotent: result.idempotent,
        client: result.client
      });
    } catch {
      console.warn("GATEWAY_CLIENT_REGISTRATION_FAILED", "storage_error");
      return res.status(503).json({ ok: false, code: "gateway_registration_unavailable", error: "Heartbeat client registration is temporarily unavailable." });
    }
  });

  app.post("/device/gateway-client/revoke", requireStagingGatewayRegistration, requireStore, requireDevice, async (req, res) => {
    try {
      const result = await revokeHeartbeatClient({ gatewayRepository, body: req.body, ownerDeviceId: req.habitatDeviceId });
      if (!result.ok) return res.status(result.status).json({ ok: false, code: result.code, error: result.error });
      return res.json({
        ok: true,
        revoked: result.revoked,
        alreadyRevoked: result.alreadyRevoked,
        absent: result.absent,
        client: result.client
      });
    } catch {
      console.warn("GATEWAY_CLIENT_REVOKE_FAILED", "storage_error");
      return res.status(503).json({ ok: false, code: "gateway_revocation_unavailable", error: "Heartbeat client revocation is temporarily unavailable." });
    }
  });

  app.post("/device/pair", requireStore, async (req, res) => {
    try {
      // Accept the field names used by both the regular Habitat app and Bridge APK.
      const deviceId = String(req.body?.deviceId || req.body?.phoneId || req.body?.device_id || "").trim();
      const code = String(req.body?.code || req.body?.pairingCode || req.body?.pairing_code || "").trim();
      if (!validDeviceId(deviceId) || code.length < 20 || code.length > 128) {
        return res.status(400).json({ ok: false, error: "A valid deviceId and pairing code are required." });
      }
      const now = new Date().toISOString();
      const codeHash = digest(code);

      async function issueToken(recovered) {
        const deviceToken = randomBytes(32).toString("base64url");
        await store.registerDevice({ deviceId, tokenHash: digest(deviceToken), createdAt: now });
        securityEvents?.record({
          category: "device.pairing",
          severity: "info",
          outcome: "allowed",
          actor: "device:" + deviceId,
          deviceId,
          summary: recovered ? "Pairing exchange recovered after a lost response" : "Pairing exchange completed; device token issued",
          evidence: JSON.stringify({ recovered })
        }).catch?.(() => {});
        // Keep the canonical nested object and expose top-level aliases for older Bridge APK parsers.
        // The raw credential is returned only in this one-time exchange response.
        return res.status(200).json({
          ok: true,
          deviceId,
          recovered,
          token: deviceToken,
          deviceToken,
          device: { deviceId, token: deviceToken, deviceToken }
        });
      }

      const paired = await store.consumePairing({ codeHash, deviceId, consumedAt: now });
      if (paired) return issueToken(false);

      // A failed exchange is explained, not just refused: the phone must be able to tell the owner
      // whether to ask for a new code. The code itself is never returned here.
      const pairing = typeof store.findPairing === "function" ? await store.findPairing({ codeHash }) : null;
      if (!pairing) {
        return res.status(401).json({
          ok: false,
          code: "pairing_unknown",
          error: "This pairing code was never issued. Generate a fresh code in the Control Center."
        });
      }
      if (Date.parse(pairing.expiresAt) <= Date.parse(now)) {
        return res.status(401).json({
          ok: false,
          code: "pairing_expired",
          error: "This pairing code expired. Generate a fresh code in the Control Center."
        });
      }
      if (pairing.consumedAt) {
        // The same code, already consumed by this device, means the first response was lost
        // (app closed, network dropped). Recover instead of punishing the owner with a new code;
        // the old token stops working because registerDevice replaces its hash.
        if (pairing.deviceId === deviceId) return issueToken(true);
        return res.status(409).json({
          ok: false,
          code: "pairing_used_other_device",
          error: "This pairing code was already used by another device. Generate a fresh code."
        });
      }
      return res.status(401).json({
        ok: false,
        code: "pairing_invalid",
        error: "This pairing code does not match this device. Generate a fresh code."
      });
    } catch (error) {
      console.error("DEVICE_PAIRING_EXCHANGE_FAILED", String(error?.message || error));
      return res.status(500).json({ ok: false, error: "Unable to complete device pairing." });
    }
  });

  // Mission 062: staging-only owner credential rotation. The raw credential is generated only after
  // staging identity, service auth, owner allowlist, exact device binding, fresh owner attestation,
  // durable single-use nonce and active-device checks all pass. It is returned once with no-store
  // headers and is never logged, persisted or included in audit evidence.
  function requireOwnerRotationStaging(_req, res, next) {
    const target = validateOwnerDeviceRotationTarget(env);
    if (!target.ok) {
      return res.status(403).json({
        ok: false,
        code: target.code,
        error: "Owner credential rotation is limited to the pinned staging environment. No action was taken."
      });
    }
    next();
  }
  const requireOwnerRotationService = markAuth(function requireOwnerRotationService(req, res, next) {
    const decision = ownerDeviceRotationServiceDecision({ headers: req.headers || {}, env });
    if (!decision.ok) {
      return res.status(decision.status).json({
        ok: false,
        code: decision.code,
        error: "An operator or Ax service credential is required for owner credential rotation."
      });
    }
    req.ownerRotationServiceActor = decision.actor;
    next();
  }, AUTH_LEVELS.AUTHENTICATED, "requireOwnerRotationService");

  // Mission 064: read-only credential verification for Android import. The limiter is per bridge
  // instance, keyed by client address (never by device ID or credential), holds a bounded number
  // of live buckets and fails closed when full. No credential or device ID is logged.
  const ownerCredentialVerifyLimiter = createOwnerCredentialVerifyLimiter();
  function requireOwnerCredentialVerifyRateLimit(req, res, next) {
    const client = String(req?.ip || req?.socket?.remoteAddress || "unknown").slice(0, 128);
    const decision = ownerCredentialVerifyLimiter.consume(client);
    if (!decision.allowed) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
      return res.status(429).json({ ok: false, error: "Too many credential verification attempts. Try again later." });
    }
    next();
  }

  app.post(OWNER_DEVICE_ROTATION_ROUTE, requireOwnerRotationStaging, requireOwnerRotationService, requireStore, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    const fail = (status, code, error) => res.status(status).json({ ok: false, code, error });
    try {
      const pathDeviceId = String(req.params?.deviceId || "").trim();
      if (!validRotationDeviceId(pathDeviceId)) {
        return fail(400, "invalid_device_id", "A valid paired deviceId is required.");
      }
      const body = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return fail(400, "invalid_rotation_request", "A JSON rotation request is required.");
      }
      if (Object.keys(body).some(key => !OWNER_DEVICE_ROTATION_BODY_FIELDS.includes(key))) {
        return fail(400, "unexpected_field", "Only deviceId, statement and attestation are accepted.");
      }
      const bodyDeviceId = String(body.deviceId || "").trim();
      if (!validRotationDeviceId(bodyDeviceId) || bodyDeviceId !== pathDeviceId) {
        return fail(400, "device_binding_mismatch", "The path and body deviceId must match exactly.");
      }
      if (!ownerDeviceRotationAllowed(env, pathDeviceId)) {
        return fail(403, "not_owner", "This device is not a configured owner device.");
      }
      if (typeof body.statement !== "string" || body.statement !== ownerDeviceRotationStatement(pathDeviceId)) {
        return fail(400, "rotation_statement_mismatch", "The rotation statement must bind the exact deviceId.");
      }
      if (!ownerVerifier || typeof ownerVerifier.verify !== "function") {
        return fail(503, "owner_attestation_not_configured", "Owner attestation is not configured on this service.");
      }
      const fields = ownerDeviceRotationFields({ deviceId: pathDeviceId });
      const verified = ownerVerifier.verify(fields, body.attestation, {
        ttl: OWNER_DEVICE_ROTATION_TTL_MS,
        consumeReplay: false
      });
      if (!verified?.ok) {
        const code = String(verified?.code || "owner_attestation_invalid");
        console.warn("OWNER_DEVICE_ROTATION_REFUSED", JSON.stringify({ code }));
        return fail(code === "owner_attestation_not_configured" ? 503 : 403, code, "Owner attestation was refused. No credential was rotated.");
      }
      if (
        typeof store.consumeRotationNonce !== "function" ||
        typeof store.rotateDeviceToken !== "function" ||
        typeof store.markRotationAudited !== "function" ||
        typeof store.markRotationAuditFailed !== "function"
      ) {
        return fail(503, "owner_rotation_unavailable", "Durable owner credential rotation storage is not available.");
      }
      if (!securityEvents || typeof securityEvents.record !== "function") {
        return fail(503, "rotation_audit_unavailable", "Durable rotation audit storage is not available.");
      }
      if (store.rotationReady === false) {
        return fail(503, "owner_rotation_unavailable", "Durable owner credential rotation Worker is not configured. No credential was rotated.");
      }
      let pairedNow = false;
      try {
        pairedNow = await store.isDevicePaired(pathDeviceId);
      } catch {
        console.error("OWNER_DEVICE_ROTATION_DEVICE_CHECK_FAILED", "storage_error");
        return fail(503, "device_store_unavailable", "Device storage is temporarily unavailable. No credential was rotated.");
      }
      if (!pairedNow) {
        return fail(404, "device_not_paired", "The paired device was not found or is revoked. No credential was rotated.");
      }
      const issuedMs = Date.parse(String(verified.issuedAt || ""));
      if (!Number.isFinite(issuedMs)) {
        return fail(403, "owner_attestation_invalid_time", "Owner attestation time is invalid. No credential was rotated.");
      }
      const consumedAt = new Date().toISOString();
      const expiresAt = new Date(issuedMs + OWNER_DEVICE_ROTATION_TTL_MS).toISOString();
      const rotationId = "rot_" + randomUUID();
      const nonce = String(body.attestation.nonce);
      let consumed = false;
      try {
        consumed = await store.consumeRotationNonce({
          rotationId,
          keyId: verified.keyId,
          nonce,
          ownerDeviceId: pathDeviceId,
          operation: OWNER_DEVICE_ROTATION_OPERATION,
          statementHash: fields.statementHash,
          issuedAt: verified.issuedAt,
          expiresAt,
          consumedAt
        });
      } catch {
        console.error("OWNER_DEVICE_ROTATION_NONCE_FAILED", "storage_error");
        return fail(503, "owner_rotation_unavailable", "Durable replay protection is unavailable. No credential was rotated.");
      }
      if (!consumed) {
        console.warn("OWNER_DEVICE_ROTATION_REFUSED", JSON.stringify({ code: "owner_attestation_replayed" }));
        return fail(403, "owner_attestation_replayed", "This owner attestation nonce was already used. Sign a fresh rotation statement.");
      }
      // The fresh credential exists only here and in the one-time response below.
      const deviceToken = randomBytes(32).toString("base64url");
      const nextTokenHash = digest(deviceToken);
      const rotatedAt = new Date().toISOString();
      let rotated = null;
      try {
        rotated = await store.rotateDeviceToken({ deviceId: pathDeviceId, nextTokenHash, rotationId, rotatedAt });
      } catch {
        console.error("OWNER_DEVICE_ROTATION_FAILED", "storage_error");
        return fail(503, "owner_rotation_unavailable", "The credential rotation did not complete. Sign a fresh statement to retry.");
      }
      if (!rotated?.ok) {
        if (rotated?.code === "device_not_paired") {
          return fail(404, "device_not_paired", "The paired device was not found or is revoked. No credential was delivered.");
        }
        if (rotated?.code === "rotation_outcome_not_recorded") {
          console.error("OWNER_DEVICE_ROTATION_OUTCOME_FAILED", "storage_error");
          return fail(503, "owner_rotation_unavailable", "The credential rotation did not complete. Sign a fresh statement to retry.");
        }
        console.warn("OWNER_DEVICE_ROTATION_REFUSED", JSON.stringify({ code: "rotation_conflict" }));
        return fail(409, "rotation_conflict", "Another rotation or revocation changed this device first. No credential was delivered.");
      }
      let auditRecorded = false;
      try {
        const recorded = await securityEvents.record({
          category: "credential.rotation",
          severity: "high",
          outcome: "allowed",
          actor: "owner:" + pathDeviceId,
          deviceId: pathDeviceId,
          correlationId: String(req.headers?.["x-correlation-id"] || "").slice(0, 120) || null,
          summary: "Owner device credential rotated on pinned staging; previous credential invalidated",
          evidence: JSON.stringify({
            keyId: verified.keyId,
            nonceFingerprint: digest(String(verified.keyId) + ":" + nonce).slice(0, 16),
            rotationId,
            rotatedAt,
            stagingOnly: true
          })
        });
        auditRecorded = recorded?.ok === true;
        if (!auditRecorded) {
          console.warn("OWNER_DEVICE_ROTATION_AUDIT_FAILED", String(recorded?.code || "audit_failed").slice(0, 80));
        }
      } catch {
        console.warn("OWNER_DEVICE_ROTATION_AUDIT_FAILED", "audit_failed");
      }
      if (!auditRecorded) {
        try {
          await store.markRotationAuditFailed({ rotationId });
        } catch {
          console.warn("OWNER_DEVICE_ROTATION_AUDIT_MARK_FAILED", "storage_error");
        }
        return fail(503, "rotation_audit_incomplete", "The credential replacement could not be fully audited. No credential was delivered; sign a fresh statement to rotate again.");
      }
      let finalized = false;
      try {
        finalized = await store.markRotationAudited({ rotationId });
      } catch {
        console.warn("OWNER_DEVICE_ROTATION_AUDIT_MARK_FAILED", "storage_error");
      }
      if (!finalized) {
        return fail(503, "rotation_audit_incomplete", "The credential replacement could not be fully audited. No credential was delivered; sign a fresh statement to rotate again.");
      }
      return res.status(200).json({
        ok: true,
        rotated: true,
        deviceId: pathDeviceId,
        rotatedAt,
        token: deviceToken,
        device: { deviceId: pathDeviceId }
      });
    } catch {
      console.error("OWNER_DEVICE_ROTATION_FAILED", "unexpected_error");
      return fail(500, "rotation_failed", "Owner credential rotation did not complete.");
    }
  });

  // Mission 064: staging-only read-only credential verification. It authenticates the candidate
  // for the exact existing paired device and returns only the device ID. It performs no device
  // metadata, heartbeat, pairing or audit write, uses one uniform 401 for all authentication
  // failures (no device-ID existence oracle), is rate limited, and logs no credential material.
  const requireCredentialVerifyDevice = markAuth(async function requireCredentialVerifyDevice(req, res, next) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => key !== "deviceId") || typeof body.deviceId !== "string") {
      return res.status(400).json({ ok: false, error: "A deviceId is required." });
    }
    const deviceId = String(body.deviceId).trim();
    const token = bearer(req);
    const unauthorized = () => res.status(401).json({ ok: false, error: "Paired device authentication required." });
    if (!validRotationDeviceId(deviceId) || !token) return unauthorized();
    try {
      const verified = await store.verifyDeviceToken(token, deviceId);
      if (!verified) return unauthorized();
      req.habitatVerifyDeviceId = deviceId;
      next();
    } catch {
      console.error("DEVICE_CREDENTIAL_VERIFY_FAILED", "storage_error");
      return res.status(503).json({ ok: false, error: "Device authentication is temporarily unavailable." });
    }
  }, AUTH_LEVELS.AUTHENTICATED, "requireCredentialVerifyDevice");

  app.post(OWNER_CREDENTIAL_VERIFY_ROUTE, requireOwnerRotationStaging, requireOwnerCredentialVerifyRateLimit, requireStore, requireCredentialVerifyDevice, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    return res.json({ ok: true, verified: true, deviceId: req.habitatVerifyDeviceId });
  });

  app.get("/ax/device/devices", requireAx, requireStore, async (_req, res) => {
    try {
      const devices = await store.listDevices();
      return res.json({ ok: true, devices: devices.map(row => ({
        deviceId: row.device_id,
        pairedAt: row.created_at,
        lastSeenAt: row.last_seen_at || null,
        deviceInfo: (() => { try { return row.device_json ? JSON.parse(row.device_json) : null; } catch { return null; } })(),
        revoked: Boolean(row.revoked_at)
      })) });
    } catch (error) {
      console.error("DEVICE_LIST_FAILED", String(error?.message || error));
      return res.status(500).json({ ok: false, error: "Unable to read paired devices." });
    }
  });

  app.post("/ax/device/commands", requireAx, requireStore, async (req, res) => {
    try {
      const deviceId = String(req.body?.deviceId || "").trim();
      const type = String(req.body?.type || "").trim();
      if (!validDeviceId(deviceId)) {
        return res.status(400).json({ ok: false, error: "A valid paired deviceId is required." });
      }
      const validation = validateDeviceCommand(type, req.body?.payload ?? {});
      if (!validation.ok) {
        return res.status(400).json({ ok: false, code: "invalid_device_command", error: "Invalid command: " + validation.error });
      }
      // Taps, typing, gestures and key events change the phone. They are refused unless the caller
      // states that the owner approved this exact action; approval is per command, never implicit.
      if (!isDeviceCommandApproved(type, req.body?.approved)) {
        return res.status(400).json({
          ok: false,
          code: "owner_approval_required",
          error: type + " changes the phone and requires approved:true after the owner approves it."
        });
      }
      if (!await store.isDevicePaired(deviceId)) {
        return res.status(404).json({ ok: false, error: "Device is not paired." });
      }
      const sensitive = isSensitiveDeviceCommand(type);
      const command = {
        id: "dc_" + randomUUID(), deviceId, type, payload: validation.payload, status: "queued",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + (sensitive ? SENSITIVE_COMMAND_TTL_MS : READ_ONLY_COMMAND_TTL_MS)).toISOString()
      };
      await store.enqueue(command);
      if (isSensitiveDeviceCommand(type)) {
        // Audit the approval, not the payload: the text or coordinates are owner data.
        securityEvents?.record({
          category: "command.sensitive",
          severity: "high",
          outcome: "allowed",
          actor: "ax",
          deviceId,
          summary: "Owner-approved " + type + " queued for a paired phone"
        })?.catch?.(() => {});
      }
      return res.status(202).json({
        ok: true,
        command: {
          id: command.id,
          type,
          status: command.status,
          expiresAt: command.expiresAt,
          sensitive: isSensitiveDeviceCommand(type)
        }
      });
    } catch (error) {
      console.error("DEVICE_COMMAND_ENQUEUE_FAILED", String(error?.message || error));
      return res.status(500).json({ ok: false, error: "Unable to queue device command." });
    }
  });

  app.get("/device/commands/next", requireStore, requireDevice, async (req, res) => {
    try {
      const command = await store.claimNext(req.habitatDeviceId);
      return res.json({ ok: true, command: command ? {
        id: command.id, type: command.type, payload: command.payload, expiresAt: command.expiresAt
      } : null });
    } catch (error) {
      console.error("DEVICE_COMMAND_CLAIM_FAILED", String(error?.message || error));
      return res.status(500).json({ ok: false, error: "Unable to claim device command." });
    }
  });

  app.post("/device/commands/:id/result", requireStore, requireDevice, async (req, res) => {
    try {
      const result = req.body?.result;
      if (!result || typeof result !== "object" || Array.isArray(result)) {
        return res.status(400).json({ ok: false, error: "A structured result is required." });
      }
      const completed = await store.complete({
        id: String(req.params.id || ""),
        deviceId: req.habitatDeviceId,
        result: {
          ok: result.ok === true,
          summary: String(result.summary || "").slice(0, 500),
          details: result.details && typeof result.details === "object" ? result.details : {}
        },
        completedAt: new Date().toISOString()
      });
      if (!completed) return res.status(409).json({ ok: false, error: "Command not found, expired, or not owned by this device." });
      return res.json({ ok: true, status: "completed" });
    } catch (error) {
      console.error("DEVICE_COMMAND_RESULT_FAILED", String(error?.message || error));
      return res.status(500).json({ ok: false, error: "Unable to record device command result." });
    }
  });

  // A phone uploads one bounded screenshot after executing device.screenshot. Base64 keeps this
  // transport free of a new body parser; the decoded size, mime type and timestamp are enforced here.
  app.post("/device/screenshots", requireStore, requireDevice, async (req, res) => {
    try {
      if (!screenshotStore) {
        return res.status(503).json({ ok: false, error: "Screenshot storage is unavailable." });
      }
      const mime = String(req.body?.mime || "").trim().toLowerCase();
      const dataBase64 = String(req.body?.data || "").trim();
      const capturedAt = String(req.body?.capturedAt || "").trim();
      if (!SCREENSHOT_MIME_TYPES.includes(mime)) {
        return res.status(415).json({ ok: false, error: "Screenshot mime must be image/jpeg or image/png." });
      }
      if (!dataBase64 || !/^[A-Za-z0-9+/=\r\n]+$/.test(dataBase64)) {
        return res.status(400).json({ ok: false, error: "Screenshot data must be base64." });
      }
      if (Buffer.byteLength(dataBase64, "base64") > SCREENSHOT_MAX_BYTES) {
        return res.status(413).json({ ok: false, error: "Screenshot exceeds the 1.5 MB limit; capture a downscaled JPEG." });
      }
      if (!Number.isFinite(Date.parse(capturedAt))) {
        return res.status(400).json({ ok: false, error: "capturedAt must be an ISO timestamp." });
      }
      const id = "shot_" + randomUUID();
      await screenshotStore.save({
        id,
        deviceId: req.habitatDeviceId,
        mime,
        dataBase64,
        capturedAt,
        createdAt: new Date().toISOString()
      });
      // Retention is best-effort: a failed prune must not lose the screenshot the owner just captured.
      screenshotStore.prune(new Date(Date.now() - SCREENSHOT_RETENTION_MS).toISOString()).catch(() => {});
      return res.status(201).json({
        ok: true,
        screenshot: { id, mime, capturedAt, retentionHours: 24 }
      });
    } catch (error) {
      console.error("DEVICE_SCREENSHOT_UPLOAD_FAILED", String(error?.message || error));
      return res.status(500).json({ ok: false, error: "Unable to store the screenshot." });
    }
  });

  app.get("/ax/device/commands/:id", requireAx, requireStore, async (req, res) => {
    try {
      const command = await store.get(String(req.params.id || ""));
      if (!command) return res.status(404).json({ ok: false, error: "Command not found." });
      return res.json({ ok: true, command });
    } catch (error) {
      console.error("DEVICE_COMMAND_READ_FAILED", String(error?.message || error));
      return res.status(500).json({ ok: false, error: "Unable to read device command." });
    }
  });

  app.post("/ax/device/:deviceId/revoke", requireAx, requireStore, async (req, res) => {
    const deviceId = String(req.params.deviceId || "").trim();
    if (!validDeviceId(deviceId)) return res.status(400).json({ ok: false, error: "A valid deviceId is required." });
    try {
      await store.revokeDevice(deviceId, new Date().toISOString());
      return res.json({ ok: true, deviceId, revoked: true });
    } catch (error) {
      console.error("DEVICE_REVOKE_FAILED", String(error?.message || error));
      return res.status(500).json({ ok: false, error: "Unable to revoke device." });
    }
  });

  // Home Bridge command center (Ax/Buff/phone/projects). Additive: it only registers
  // /bridge/console routes and never changes the device command bridge above.
  let consoleApi = null;
  try {
    consoleApi = registerHomeBridgeConsole(app, {
      env,
      fetchImpl,
      deviceRepository: store,
      // AX Core credential reporting reads the device bridge's own token presence. The legacy Home
      // Bridge relay keeps its separate ax/buff role credentials and is labelled HOME RELAY.
      bridgeStatus: () => ({ ready, durable: Boolean(store?.durable), axTokenConfigured: Boolean(axToken), perDeviceTokens: true })
    });
  } catch (error) {
    console.error("HOME_BRIDGE_CONSOLE_MOUNT_FAILED", String(error?.message || error));
  }

  // Screenshot reads are authenticated and never cached. The same bytes are served to the Ax API
  // (bearer token) and to the console (operator session), so the owner can look at a capture in the
  // Console without ever receiving the device credential.
  async function serveScreenshot(req, res) {
    try {
      if (!screenshotStore) {
        return res.status(503).json({ ok: false, error: "Screenshot storage is unavailable." });
      }
      const shot = await screenshotStore.get(String(req.params.id || ""));
      if (!shot) return res.status(404).json({ ok: false, error: "Screenshot not found or expired." });
      const bytes = Buffer.from(shot.dataBase64, "base64");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", shot.mime);
      res.setHeader("Content-Length", bytes.length);
      return res.status(200).send(bytes);
    } catch (error) {
      console.error("DEVICE_SCREENSHOT_READ_FAILED", String(error?.message || error));
      return res.status(500).json({ ok: false, error: "Unable to read the screenshot." });
    }
  }

  app.get("/ax/device/screenshots/:id", requireAx, serveScreenshot);
  app.get("/bridge/console/screenshots/:id", (consoleApi?.requireOperator || requireAx), serveScreenshot);

  // The Control Center mints a fresh pairing code itself, using its own operator session (or the
  // Ax bridge credential). The Ax token stays server-side: the browser never receives it.
  app.post("/bridge/console/pairing", (consoleApi?.requireOperator || requireAx), requireStore, async (req, res) => {
    try {
      const deviceId = String(req.body?.deviceId || "").trim();
      if (deviceId && !validDeviceId(deviceId)) {
        return res.status(400).json({ ok: false, error: "A valid deviceId is required when one is supplied." });
      }
      const code = randomBytes(16).toString("base64url");
      const createdAt = new Date().toISOString();
      const expiresAt = new Date(Date.now() + PAIRING_TTL_MS).toISOString();
      // Without a device id the code is bound to the first device that uses it.
      await store.createPairing({ codeHash: digest(code), deviceId: deviceId || "*", createdAt, expiresAt });
      // A short-lived credential response must never be cached by a proxy or the browser.
      res.setHeader("Cache-Control", "no-store");
      return res.status(201).json({
        ok: true,
        pairing: { code, deviceId: deviceId || null, expiresAt, singleUse: true }
      });
    } catch (error) {
      console.error("CONSOLE_PAIRING_CREATE_FAILED", String(error?.message || error));
      return res.status(500).json({ ok: false, error: "Unable to create a pairing code." });
    }
  });

  // The launcher's Habitat panel reads through this endpoint with its own device token, so the
  // relay's ax credential never ships inside the APK.
  try {
    registerDeviceHabitat(app, { env, fetchImpl, repository: store });
  } catch (error) {
    console.error("DEVICE_HABITAT_MOUNT_FAILED", String(error?.message || error));
  }

  // Universal command engine (AX/NEXUS/ORION/SENTINEL/ATLAS). Additive: /ax/command routes only,
  // its own ax-token guard and its own durable table, so worker-task routes are untouched.
  //
  // Owner-only actions (approve/deny/complete/fail/cancel/retry) are verified against the DEVICE
  // repository, never the command-task repository: only the device store holds token hashes. When
  // no device verifier is available those routes answer 503 instead of trusting the caller.
  // Declared before the command routes because /ax/command/presence reports on the executor
  // mounted further down. The closures read them at request time, after mounting has finished.
  let nexusRuntime = null;
  let nexusMount = { configured: false, reason: "command_store_unavailable" };
  // Resolved on the first run request, once the engine and the runtime exist. `undefined` means
  // "not resolved yet"; a resolved failure is cached as null or a disabled descriptor.
  let axOrchestrator;
  // Captured from the provider closure below so the autonomy pass can resolve the orchestrator
  // without waiting for an HTTP request to do it first.
  let orchestratorResolver = null;
  let commandApi = null;
  // P1 capability network: read-only against every provider, with one approval ledger. Built before
  // the command routes so their provider closure can see it; a construction failure leaves the
  // routes answering 503 rather than the process failing to boot.
  let axNetwork = null;
  try {
    axNetwork = createAxNetworkService({ env, fetchImpl });
    Promise.resolve(axNetwork.initialize()).catch(error =>
      log.error?.("AX_NETWORK_SEED_FAILED", String(error?.message || error))
    );
  } catch (error) {
    log.error?.("AX_NETWORK_MOUNT_FAILED", String(error?.message || error));
    axNetwork = null;
  }
  // Resolved after mounting, because diagnostics probe the engine and runtime this function builds.
  let diagnosticsRef = () => ({ status: "not_ready", note: "Diagnostics are not mounted yet." });
  let agentRuntimeRef = null;
  let workCycleRef = null;
  let recoveryRef = null;
  let selfHealingRef = null;
  try {
    commandApi = registerUniversalCommandRoutes(app, {
      env,
      fetchImpl,
      repository: taskRepository,
      deviceRepository: store,
      ownerDeviceId: env.HABITAT_OWNER_DEVICE_ID,
      ownerDeviceIds: env.HABITAT_OWNER_DEVICE_IDS,
      // Missions 052-055: the owner control surface. Without a control plane the routes are not
      // mounted; with one they are authenticated exactly like every other command route.
      controls,
      scheduler: boundedScheduler,
      cockpitProvider,
      exceptionProvider,
      readiness: { load: readinessProvider },
      avatar: { load: avatarProvider },
      acceptance: acceptanceSurface,
      // Read-only gateway diagnostics. The provider gateway has no submit route here; the runtime's
      // execution gate remains authoritative even if one is added later.
      providerGateway: () => (providerRuntime ? providerRuntime.status() : null),
      // Queue depth for the admission gate, read from the same database and table as the queue.
      admissionQueueCount: async () => {
        if (!controlRowQuery) return null;
        const rows = await controlRowQuery("SELECT COUNT(*) AS queued FROM habitat_command_tasks WHERE status = 'queued'");
        return Number(rows?.[0]?.queued ?? NaN);
      },
      // Ax asks whether NEXUS can execute. The answer comes from the mounted runtime; without one
      // it is "not mounted" plus the mount reason, never a guess.
      presenceProvider: async () => {
        if (nexusRuntime && typeof nexusRuntime.presence === "function") {
          return nexusRuntime.presence();
        }
        return {
          executor: { configured: false, started: false, state: "not_mounted", reason: nexusMount.reason },
          heartbeat: { verified: false, liveWorkers: 0, asleep: true, lastHeartbeatAgeSeconds: null },
          queue: { ok: false, error: "executor_not_mounted" },
          canExecute: false
        };
      },
      // Habitat-native Ax. Built lazily so it can use the engine this call creates and the runtime
      // mounted after it, without either of them owning a second task store.
      memoryProvider: () => memoryStore,
      memoryProject,
      notificationProvider: () => notifications,
      providerStatusProvider: () => describeProviderStatus(resolveAxProviderConfig(env)),
      // Diagnostics are assembled per request: every subsystem is probed, and a probe failure is
      // reported as unavailable rather than turning into a false green status.
      diagnosticsProvider: () => diagnosticsRef(),
      // Mission 10 surfaces. Each provider closure reads the mounted state at request time.
      objectiveProvider: () => objectives,
      agentProvider: () => resolveAgents(),
      workProvider: () => resolveWorkCycle(),
      plannerProvider: () => missionPlanner,
      // The HTTP mission routes must resolve the same D1-backed service as the scheduler/workforce runtime.
      missionProvider: () => (typeof missions === "function" ? missions() : missions),
      recoveryProvider: () => resolveRecovery(),
      incidentProvider: () => incidents,
      // Mission 073: bounded self-healing sits on the existing incident store, recovery routes and
      // security audit trail. It is absent when the incident store is absent, never a fake surface.
      selfHealingProvider: () => resolveSelfHealing(),
      securityProvider: () => securityEvents,
      // Unification is deliberately NOT done by swapping this provider: the bounded scheduler answers
      // `disabled` until it is configured, and four scheduler-driven integration tests prove the
      // difference. The switch belongs with its own acceptance test and an explicit configured state,
      // not in a fragment that turns working behaviour into `disabled`.
      // Both scheduler routes go through one adapter: the bounded scheduler owns the tick (ledger,
      // overlap lock, failure threshold) and the adapter preserves the legacy response contract the
      // existing callers and integration tests depend on. Enabling scheduling never enables the
      // executor, the Nexus worker or recovery - those remain independent controls.
      schedulerProvider: () => schedulerCompat || resolveScheduler(),
      // The acknowledgement path is owner-signed and replay-protected; it is mounted only when the
      // bounded scheduler can supply fresh run facts. The plain legacy scheduler never sees a proof.
      ownerVerifier,
      schedulerAckStore,
      schedulerAckFactsProvider: boundedScheduler ? () => boundedScheduler.status() : null,
      supervisorProvider: () => resolveSupervisor(),
      projectProvider: () => projects,
      deviceStateProvider: () => deviceSnapshot(),
      circuitProvider: () => circuitBreaker,
      budgetProvider: () => ({
        currency: "USD",
        runBudgetUsd: resolveAxOrchestratorConfig(env).budgetUsd,
        enforced: ["per_run", "per_objective"],
        note: "Budgets are enforced before/after paid calls. A configured budget is not a record of spend; see the objective and run records."
      }),
      orchestratorProvider: (orchestratorResolver = () => {
        if (axOrchestrator !== undefined) return axOrchestrator;
        axOrchestrator = null;
        try {
          // The provider layer owns which model account Ax spends against. `AX_PROVIDER` defaults to
          // openai, so an existing OPENAI_API_KEY + AX_MODEL deployment behaves exactly as before;
          // Gemini and OpenRouter (and optional fallbacks) are additive configuration.
          const providerConfig = resolveAxProviderConfig(env);
          const axConfig = {
            ...resolveAxOrchestratorConfig(env),
            enabled: providerConfig.enabled,
            code: providerConfig.code,
            error: providerConfig.error,
            apiKey: providerConfig.primary?.apiKey || "",
            model: providerConfig.primary?.model || "",
            baseUrl: providerConfig.primary?.baseUrl || "",
            provider: describeProviderStatus(providerConfig)
          };
          const runStore = hasD1
            ? createD1AxRunRepository({
                accountId: env.CLOUDFLARE_ACCOUNT_ID,
                databaseId: env.HABITAT_D1_DATABASE_ID,
                apiToken: env.HABITAT_D1_API_TOKEN,
                fetchImpl
              })
            : null;
          if (!axConfig.enabled) {
            axOrchestrator = { enabled: false, code: axConfig.code, error: axConfig.error };
          } else if (!commandApi?.engine || !runStore) {
            axOrchestrator = {
              enabled: false,
              code: "run_store_unavailable",
              error: "Habitat-native Ax needs the command engine and D1 to record its runs."
            };
          } else {
            axOrchestrator = createAxOrchestrator({
              engine: commandApi.engine,
              // In-process execution when the runtime is mounted; otherwise the run is queued for
              // the cron executor and says so instead of spinning.
              execute: nexusRuntime && typeof nexusRuntime.tick === "function" ? () => nexusRuntime.tick() : null,
              planner: createAxPlannerFromProviderConfig(providerConfig, {
                fetchImpl,
                prices: axConfig.prices,
                maxSteps: axConfig.maxSteps,
                maxOutputTokens: axConfig.maxOutputTokens,
                reasoningEffort: axConfig.reasoningEffort,
                failedCallCostUsd: axConfig.failedCallCostUsd,
                // A provider that keeps failing transiently is skipped for a cooldown instead of
                // being paid for on every request. The decision is visible in the run record.
                breaker: circuitBreaker
              }),
              runs: runStore,
              // Approved memory is retrieved before planning and written back after verification.
              memory: memoryContext,
              // Durable operational events for the control center. Inbox only; no push transport.
              notify: notifications ? event => notifications.record(event) : null,
              // The planner may only choose adapters the worker actually has, never the registry's
              // full read-only surface.
              adapters: READ_ONLY_ADAPTER_NAMES,
              config: axConfig,
              log
            });
            Promise.resolve(axOrchestrator.initialize()).catch(error =>
              log.error?.("AX_RUN_STORE_INIT_FAILED", String(error?.message || error))
            );
          }
        } catch (error) {
          axOrchestrator = { enabled: false, code: "orchestrator_init_failed", error: String(error?.message || error) };
        }
        return axOrchestrator;
      }),
      // Mission 14: the durable Ax <-> NEXUS message channel.
      messageProvider: () => messages,
      // P1 capability network. Null when construction failed, which the routes report as 503.
      networkProvider: () => axNetwork
    });
  } catch (error) {
    console.error("UNIVERSAL_COMMAND_MOUNT_FAILED", String(error?.message || error));
  }

  // Nexus runtime — the executor for the SAME habitat_command_tasks rows /ax/command writes. It
  // never touches habitat_tasks or the device command queue. Mounting is fail-closed on three
  // independent conditions:
  //   1. NEXUS_RUNTIME_ENABLED is exactly "true". Off by default: an unproven worker must not
  //      start itself on a live service.
  //   2. a command task store exists (D1 configured, or injected by an embedder).
  //   3. the atomic claim query exists, built from the same account/database/token as that store.
  // The worker is constructed here; it starts from initialize(), after storage is ready.
  const nexusRequested = String(env.NEXUS_RUNTIME_ENABLED || "").trim().toLowerCase() === "true";
  try {
    const commandStore = commandApi?.store?.() || null;
    const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();
    const databaseId = String(env.HABITAT_D1_DATABASE_ID || "").trim();
    const apiToken = String(env.HABITAT_D1_API_TOKEN || "").trim();
    const hasCommandD1 = Boolean(accountId && databaseId && apiToken);
    const runtimeQuery = query || (hasCommandD1 ? createD1Query({ accountId, databaseId, apiToken, fetchImpl }) : null);
    if (!nexusRequested) {
      nexusMount = { configured: false, reason: "disabled_by_config" };
      log.warn?.("NEXUS_RUNTIME: disabled — NEXUS_RUNTIME_ENABLED is not true");
    } else if (!commandStore || !runtimeQuery) {
      nexusMount = { configured: false, reason: "command_store_unavailable" };
      log.warn?.("NEXUS_RUNTIME: disabled — no D1 command task store is configured");
    } else {
      // The contained artifact directory is opt-in. Without it the worker still runs read-only
      // adapters, but nothing can produce an output for the independent verifier to establish.
      const artifactsDir = String(env.HABITAT_ARTIFACTS_DIR || "").trim();
      const containedDir = path.isAbsolute(artifactsDir) ? artifactsDir : null;
      const adapterMap = adapters || buildReadOnlyNexusAdapters({
        rootDir: process.cwd(),
        allowedPrefixes: READ_ONLY_ADAPTER_PREFIXES,
        taskRepository: commandStore,
        d1Query: runtimeQuery,
        ...(containedDir ? { artifactsDir: containedDir } : {})
      });
      // Completion must be established by a second party, not reported by the worker that ran the
      // adapter. Verification is only meaningful where there is an output to re-derive, so it is
      // paired with the contained directory rather than silently claiming to verify everything.
      const nexusVerifier = containedDir
        ? createTaskVerifier({ artifactsDir: containedDir, rootDir: process.cwd() })
        : null;
      nexusRuntime = registerNexusRuntime(app, {
        env,
        fetchImpl,
        repository: commandStore,
        query: runtimeQuery,
        controls,
        verifier: nexusVerifier,
        engine: commandApi.engine,
        registry: commandApi.registry,
        adapters: adapterMap,
        deviceRepository: store,
        ownerDeviceId: env.HABITAT_OWNER_DEVICE_ID,
        ownerDeviceIds: env.HABITAT_OWNER_DEVICE_IDS,
        // A terminal failure is pushed to Ax as one durable message, so triage does not depend on
        // somebody polling the task list. Delivery failure is logged and never affects the task.
        escalate: createFailureEscalator({ channel: messages, log }),
        handleSignals,
        exitOnSignal,
        log
      });
      nexusMount = { configured: true, reason: null };
    }
  } catch (error) {
    nexusMount = { configured: false, reason: "mount_failed" };
    console.error("NEXUS_RUNTIME_MOUNT_FAILED", String(error?.message || error));
  }

  /** One agent runtime per process: delegation counters and limits must be shared, not per request. */
  function resolveAgents() {
    if (agentRuntimeRef) return agentRuntimeRef;
    agentRuntimeRef = createAgentRuntime({
      log,
      dependencies: {
        memory: memoryContext,
        diagnostics: () => diagnosticsRef(),
        device: { state: () => deviceSnapshot() },
        adapters: READ_ONLY_ADAPTER_NAMES.slice(),
        allowedAdapters: READ_ONLY_ADAPTER_NAMES.slice(),
        sideEffectsEnabled: false,
        // Off unless AX_AGENT_LOCAL_ROOT names a bounded local repository or web research is
        // explicitly enabled. Without either, both agents report capability_unavailable.
        research: agentTransports.research,
        engineering: agentTransports.engineering,
        missionPlanner,
        transportRoot: agentTransports.root || null,
        onSecurityEvent: entry => securityEvents?.record({
          category: "agent.permission_violation",
          severity: "high",
          outcome: "denied",
          actor: "agent:" + (entry?.agent || "unknown"),
          summary: entry?.summary || "Agent result rejected by Ax review",
          evidence: entry?.evidence || null
        })
      }
    });
    return agentRuntimeRef;
  }

  /**
   * The mission work cycle: objective -> specialist agents -> independent verification -> result.
   * Built lazily from the same services the routes already use, so there is exactly one objective
   * store, one agent runtime, one message channel and one security log per process.
   */
  function resolveWorkCycle() {
    if (workCycleRef) return workCycleRef;
    if (!objectives) return null;
    workCycleRef = createWorkCycle({
      objectives,
      agents: resolveAgents(),
      memory: memoryContext,
      messages,
      security: securityEvents,
      log
    });
    return workCycleRef;
  }

  /** The server's honest view of the phone: one device row, its recent receipts and last pairing. */
  async function deviceSnapshot({ deviceId = null } = {}) {
    if (!store || !ready) return { ok: false, error: "device_bridge_not_ready" };
    let rows = [];
    try {
      rows = await store.listDevices();
    } catch (error) {
      return { ok: false, error: "device_store_unavailable: " + String(error?.message || error).slice(0, 120) };
    }
    const active = rows.filter(row => !row.revoked_at);
    const ordered = (active.length ? active : rows).slice().sort((a, b) => Date.parse(b.last_seen_at || b.created_at || 0) - Date.parse(a.last_seen_at || a.created_at || 0));
    const chosen = deviceId ? rows.find(row => row.device_id === deviceId) || null : ordered[0] || null;
    if (!chosen) return { ok: true, device: null, commands: [], pairing: null };
    let commands = [];
    let pairing = null;
    try {
      if (typeof store.listCommands === "function") commands = await store.listCommands({ deviceId: chosen.device_id, limit: 20 });
      if (typeof store.latestPairing === "function") pairing = await store.latestPairing({ deviceId: chosen.device_id });
    } catch {
      // Receipts are optional context for the derived state; the device row is still returned.
    }
    return { ok: true, device: chosen, commands, pairing };
  }

  /**
   * Monitoring and safe recovery. Repairs are listed here explicitly so an audit can see exactly
   * which reversible actions exist; nothing destructive is registered.
   */
  function resolveRecovery() {
    if (!incidents) return null;
    if (recoveryRef) return recoveryRef;
    const monitor = createOperationalMonitor({
      engine: commandApi?.engine || null,
      orchestrator: {
        listRuns: async options => {
          const agent = axOrchestrator;
          return agent && agent.enabled ? agent.listRuns(options) : [];
        }
      },
      presence: async () => {
        if (nexusRuntime && typeof nexusRuntime.presence === "function") return nexusRuntime.presence();
        return {
          executor: { configured: false, started: false, state: "not_mounted", reason: nexusMount.reason },
          heartbeat: { verified: false, liveWorkers: 0, asleep: true },
          queue: { ok: false, error: "executor_not_mounted" },
          canExecute: false
        };
      },
      devices: async () => (store && ready ? store.listDevices() : []),
      notifications,
      log
    });
    const repairs = {
      reconcile_run: async ({ incident }) => {
        const runId = String(incident.subject || "").replace(/^run:/, "");
        const agent = axOrchestrator;
        if (!agent || !agent.enabled || !runId) return { ok: false, detail: "the Ax run store is not available" };
        const run = await agent.getRun(runId);
        if (!run) return { ok: false, detail: "run not found" };
        return {
          ok: true,
          verified: run.settled === true || run.status === "completed",
          detail: "run reconciled: status=" + run.status + " settled=" + Boolean(run.settled)
        };
      },
      probe_subsystems: async () => {
        const report = await diagnosticsRef();
        const statuses = ["database", "memory", "providers", "scheduler", "deviceBridge"]
          .map(key => key + "=" + (report?.[key]?.status || report?.[key]?.state || "unknown"));
        return { ok: true, verified: true, detail: "probed: " + statuses.join(", ") };
      },
      start_scheduler: async () => {
        if (!nexusRuntime) return { ok: false, detail: "the NEXUS runtime is not mounted" };
        await nexusRuntime.startWorker();
        const presence = typeof nexusRuntime.presence === "function" ? await nexusRuntime.presence() : null;
        return {
          ok: true,
          verified: Boolean(presence?.executor?.started),
          detail: "worker started=" + Boolean(presence?.executor?.started)
        };
      },
      request_device_checkin: async () => {
        if (!store || !ready) return { ok: false, detail: "device storage is not ready" };
        const snapshot = await deviceSnapshot();
        if (!snapshot.device) return { ok: false, detail: "no paired device to ask" };
        const command = {
          id: "dc_" + randomUUID(),
          deviceId: snapshot.device.device_id,
          type: "device.status",
          payload: {},
          status: "queued",
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString()
        };
        await store.enqueue(command);
        return { ok: true, verified: true, detail: "check-in queued as " + command.id + "; execution is not yet confirmed" };
      },
      notify_owner: async ({ incident }) => {
        if (!notifications) return { ok: false, detail: "notification storage is not available" };
        const recorded = await notifications.record({
          type: "system.recovery",
          severity: "warning",
          title: "Incident needs attention: " + incident.title,
          body: (incident.detail || incident.kind) + " Safe action: " + (incident.safeAction || "none") + ".",
          dedupeKey: "incident:" + incident.id,
          ref: incident.id
        });
        return { ok: recorded.ok === true, verified: recorded.ok === true, detail: recorded.ok ? "notification recorded (inbox)" : "notification failed" };
      }
    };
    recoveryRef = createRecoveryService({ monitor, incidents, repairs, log });
    return recoveryRef;
  }

  /**
   * Mission 073: the bounded self-healing engine for this process. It reads the existing incident
   * store, writes audit events to the existing security log, and uses the existing read-only
   * diagnostics probe for its one real autonomous repair (recheck the D1 dependency).
   */
  function resolveSelfHealing() {
    if (!incidents) return null;
    if (selfHealingRef) return selfHealingRef;
    selfHealingRef = createRuntimeSelfHealing({
      incidents,
      securityEvents,
      diagnostics: () => diagnosticsRef(),
      statusProvider: systemStatusProvider,
      log
    });
    return selfHealingRef;
  }

  // Assigned here so diagnostics can probe the engine and runtime mounted above.
  diagnosticsRef = () => createAxDiagnostics({
    env,
    version: env.HABITAT_VERSION || "0.5.0",
    project: memoryProject,
    engine: commandApi?.engine || null,
    memory: memoryStore,
    notifications,
    providerConfig: resolveAxProviderConfig(env),
    orchestrator: () => (axOrchestrator === undefined ? { enabled: false, code: "orchestrator_not_resolved" } : axOrchestrator),
    presence: () => nexusRuntime,
    deviceBridge: () => ({ ready, durable: Boolean(store?.durable), axTokenConfigured: Boolean(axToken), perDeviceTokens: true }),
    sandbox: () => detectSandbox(),
    capabilities: async () => {
      const [objectiveRows, incidentRows] = await Promise.all([
        objectives ? objectives.list({ limit: 100 }) : Promise.resolve([]),
        incidents ? incidents.list({ status: "open", limit: 50 }) : Promise.resolve({ ok: false, incidents: [] })
      ]);
      const matrix = resolveAgents().capabilityMatrix();
      return {
        status: "checked",
        objectives: {
          available: Boolean(objectives),
          total: objectiveRows.length,
          byStatus: objectiveRows.reduce((counts, item) => {
            counts[item.status] = (counts[item.status] || 0) + 1;
            return counts;
          }, {})
        },
        agents: {
          implemented: matrix.length,
          available: matrix.filter(agent => agent.available).map(agent => agent.id),
          unavailable: matrix.filter(agent => !agent.available).map(agent => agent.id)
        },
        incidents: { available: Boolean(incidents), open: (incidentRows.incidents || []).length },
        circuit: circuitBreaker.snapshot()
      };
    }
  })();

  let initialized = false;
  let nexusInit = null;

  return Object.freeze({
    // Read-only accessor for embedders and tests; the channel itself is only reachable through the
    // authenticated routes.
    messageChannel: () => messages,
    // Read-only accessors for the execution control plane and the bounded scheduler. Neither starts
    // anything: both are disabled until the owner explicitly enables them through the cockpit.
    controls: () => controls,
    boundedScheduler: () => boundedScheduler,
    // Read-only identity facts for /system/status: name, digest and persistence, never a provider.
    identityStatus: () => identity.status(),
    // Mission 073: integrated self-healing surface. The scan observes the same /system/status
    // document the owner already reads; execution stays bounded by the self-healing policy.
    selfHealing: () => resolveSelfHealing(),
    async selfHealingView() {
      const runtime = resolveSelfHealing();
      return runtime ? runtime.view() : { ok: false, code: "self_healing_not_configured" };
    },
    async selfHealingScan(options = {}) {
      const runtime = resolveSelfHealing();
      return runtime ? runtime.scan(options) : { ok: false, code: "self_healing_not_configured" };
    },
    // Read-only scheduler health for /system/status. The scheduler owns its own freshness verdict;
    // this exposes it and says "unavailable" when the durable record cannot be read, so an operator
    // never sees an unreadable store presented as a healthy scheduler.
    async recoveryStatus() {
      if (!tickRunStore) return { ok: false, code: "recovery_store_not_configured" };
      try {
        // A table that was never migrated is named, not reported as an empty healthy history.
        await tickRunStore.verify();
        const run = await tickRunStore.latest({ lane: "nexus_tick" });
        return { ok: true, run };
      } catch (error) {
        return {
          ok: false,
          code: /no such table/i.test(String(error?.message || error)) ? "tick_run_schema_missing" : "tick_run_store_unavailable"
        };
      }
    },
    async schedulerStatus() {
      let scheduler = null;
      try {
        // The compatibility facade owns the bounded scheduler's verdict and preserves legacy
        // fields for callers that still consume them. Prefer it whenever the bounded scheduler is mounted.
        scheduler = schedulerCompat || resolveScheduler();
      } catch (error) {
        return { ok: false, code: "scheduler_unavailable" };
      }
      if (!scheduler) return { ok: false, code: "scheduler_not_configured" };
      try {
        const status = await scheduler.status();
        if (status?.ok === false) {
          return { ok: false, code: status.code || "scheduler_status_unavailable", runtimeMounted: true };
        }
        // Execution control state is reported beside scheduler health, from the one durable row.
        const control = controls ? await controls.snapshot().catch(() => null) : null;
        const bounded = status?.bounded || (boundedScheduler ? await boundedScheduler.status().catch(() => null) : null);
        return {
          ok: true,
          // Mounting is a process fact. A policy row can exist without the bounded scheduler being
          // mounted here, so this is reported separately from enabled-by-policy.
          runtimeMounted: true,
          // Pass the full compatibility snapshot when available: it contains the authoritative bounded
          // state, interval and last-run evidence. The status projector will prefer that over legacy history.
          scheduler: schedulerCompat ? status : (status?.scheduler || null),
          bounded: bounded && bounded.ok !== false
            ? {
                enabled: bounded.enabled,
                state: bounded.state,
                stale: bounded.stale,
                missedTicks: bounded.missedTicks,
                intervalMs: bounded.intervalMs,
                lastRunAgeMs: bounded.lastRunAgeMs,
                lastRun: bounded.lastRun ? {
                  startedAt: bounded.lastRun.startedAt || null,
                  finishedAt: bounded.lastRun.finishedAt || null,
                  outcome: bounded.lastRun.outcome || null,
                  code: bounded.lastRun.code || null
                } : null,
                consecutiveFailures: bounded.consecutiveFailures
              }
            : null,
          control: control && control.ok !== false
            ? { state: control.state || null, limits: control.limits || null, scheduler: control.scheduler || null }
            : null
        };
      } catch (error) {
        return { ok: false, code: "scheduler_status_unavailable" };
      }
    },
    async initialize({ startWorker = true } = {}) {
      // The control row must exist before any claim is gated; an uninitialized row reads as
      // control_unavailable, which the worker correctly treats as refuse-to-execute.
      await controlsReady;
      if (initialized) {
        // A deferred or failed Nexus startup is retryable without restarting the process.
        if (nexusRuntime && nexusInit && nexusInit.started !== true) {
          try {
            nexusInit = await nexusRuntime.initialize({ startWorker });
          } catch (error) {
            nexusInit = { ok: false, durable: false, started: false, reason: "initialize_failed" };
            console.error("NEXUS_RUNTIME_INIT_FAILED", String(error?.message || error));
          }
        }
        return {
          ok: true,
          durable: Boolean(store?.durable),
          alreadyInitialized: true,
          nexus: nexusRuntime ? { configured: true, ...nexusInit } : nexusMount
        };
      }
      if (!store) {
        console.warn("DEVICE_COMMAND_BRIDGE: disabled — D1 credentials are not configured");
        return { ok: false, durable: false, nexus: nexusMount };
      }
      await store.initialize();
      // Additive schema for memory and notifications. A failure is reported and leaves device
      // commands usable, because neither is a prerequisite for executing a task.
      for (const [label, repository] of [["AX_MEMORY", memoryStore], ["AX_NOTIFICATIONS", notificationStore], ["AX_OBJECTIVES", objectiveStore], ["AX_INCIDENTS", incidentStore], ["AX_SECURITY_EVENTS", securityStore], ["AX_SCHEDULER", schedulerStore], ["AX_MESSAGES", messageStore], ["DEVICE_SCREENSHOTS", screenshotStore]]) {
        if (!repository || typeof repository.initialize !== "function") continue;
        try {
          await repository.initialize();
        } catch (error) {
          console.error(label + "_INIT_FAILED", String(error?.message || error));
        }
      }
      // Persist the identity record once memory exists. A failure here is reported and does not
      // stop device commands: identity is readable from code even when it cannot be stored.
      try {
        const identityEnsured = await identity.ensure();
        console.log("AX_IDENTITY", JSON.stringify({ ok: identityEnsured.ok, state: identityEnsured.ok ? "persistent" : identityEnsured.code, digest: identity.digest.slice(0, 16) }));
      } catch (error) {
        console.error("AX_IDENTITY_INIT_FAILED", String(error?.message || error));
      }
      const bootstrapHash = String(env.HABITAT_DEVICE_PAIRING_BOOTSTRAP_CODE_HASH || "").trim().toLowerCase();
      const bootstrapExpiresAt = String(env.HABITAT_DEVICE_PAIRING_BOOTSTRAP_EXPIRES_AT || "").trim();
      const bootstrapExpiryMs = Date.parse(bootstrapExpiresAt);
      if (/^[a-f0-9]{64}$/.test(bootstrapHash) && Number.isFinite(bootstrapExpiryMs) && bootstrapExpiryMs > Date.now()) {
        await store.seedBootstrapPairing({
          codeHash: bootstrapHash,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(bootstrapExpiryMs).toISOString()
        });
      }
      ready = true;
      console.log("DEVICE_COMMAND_BRIDGE: durable D1 queue ready");
      // Storage is ready, so the worker may claim. A failure here leaves the device bridge usable
      // and the worker unstarted, and is reported instead of being assumed healthy.
      if (nexusRuntime) {
        try {
          nexusInit = await nexusRuntime.initialize({ startWorker });
          console.log("NEXUS_RUNTIME_MOUNT", JSON.stringify({
            started: Boolean(nexusInit?.started),
            worker: Boolean(nexusInit?.worker),
            alreadyRunning: Boolean(nexusInit?.alreadyRunning),
            reason: nexusInit?.reason || null
          }));
        } catch (error) {
          nexusInit = { ok: false, durable: false, started: false, reason: "initialize_failed" };
          console.error("NEXUS_RUNTIME_INIT_FAILED", String(error?.message || error));
        }
      }
      initialized = true;
      // Same shape as status().nexus in every case: {configured, ...runtime state} or the mount refusal.
      return { ok: true, durable: true, nexus: nexusRuntime ? { configured: true, ...nexusInit } : nexusMount };
    },
    /**
     * Owner activation of the bounded recurring schedule. This is the only path that turns the policy
     * on, it requires an affirmatively running control plane, and no tick calls it.
     */
    async enableSchedule({ by = "owner" } = {}) {
      if (!boundedScheduler || typeof boundedScheduler.configure !== "function") {
        return { ok: false, code: "scheduler_not_configured" };
      }
      return boundedScheduler.configure({ enabled: true }, { by });
    },
    async listDevices() {
      if (!store || !ready) return [];
      return store.listDevices();
    },
    /**
     * Verify a paired-device bearer credential for a non-/device route. The raw token is never
     * stored: the repository hashes the supplied value and compares it in constant time. Returns
     * false when storage is not ready, so an unauthenticated caller can never be upgraded by
     * accident while the bridge is degraded.
     */
    async verifyDevice({ deviceId, token } = {}) {
      if (!store || !ready) return false;
      if (!validDeviceId(deviceId) || !token) return false;
      try {
        return await store.verifyDeviceToken(String(token), String(deviceId));
      } catch (error) {
        console.error("DEVICE_TOKEN_VERIFY_FAILED", String(error?.message || error).slice(0, 160));
        return false;
      }
    },
    async requestDeviceStatus() {
      if (!store || !ready) return { ok: false, error: "Device command bridge is not ready." };
      const rows = await store.listDevices();
      const now = Date.now();
      const device = rows
        .filter(row => !row.revoked_at && row.last_seen_at && validDeviceId(row.device_id))
        .filter(row => now - Date.parse(row.last_seen_at) <= 45 * 60 * 1000)
        .sort((a, b) => Date.parse(b.last_seen_at) - Date.parse(a.last_seen_at))[0];
      if (!device) return { ok: false, error: "No paired device has checked in within the last 45 minutes." };
      const createdAt = new Date().toISOString();
      const command = {
        id: "dc_" + randomUUID(),
        deviceId: device.device_id,
        type: "device.status",
        payload: {},
        status: "queued",
        createdAt,
        // Outlive one fallback poll, otherwise the phone is still asleep when the command expires.
        expiresAt: new Date(now + READ_ONLY_COMMAND_TTL_MS).toISOString()
      };
      await store.enqueue(command);
      return { ok: true, deviceId: device.device_id, commandId: command.id, status: command.status };
    },
    async getCommand(id) {
      if (!store || !ready) return null;
      return store.get(String(id || ""));
    },
    /**
     * Bridge-chat entry into the universal command router.
     *
     * The phone never holds the Ax credential: this process submits on its behalf through the same
     * engine the /ax/command routes use, so approvals, evidence gates and lifecycle rules are
     * identical. A queued task is returned as queued — submission is not execution.
     */
    async submitCommandObjective({ objective, requestedBy = "bridge-chat", role = "ax", idempotencyKey = null, adapter = null, input = null } = {}) {
      if (!commandApi) {
        return { ok: false, error: "The AX command router is not available on this process." };
      }
      if (!commandApi.engine) {
        return { ok: false, error: "AX command storage is not configured; command objectives cannot be queued." };
      }
      const commandStore = commandApi.store?.() || null;
      if (!commandStore) {
        return { ok: false, error: "AX command storage is not configured; command objectives cannot be queued." };
      }
      try {
        await commandStore.initialize();
      } catch (error) {
        console.error("COMMAND_STORE_INIT_FAILED", String(error?.message || error));
        return { ok: false, error: "AX command storage is not ready; the objective was not queued." };
      }
      try {
        return await commandApi.engine.submit({ objective, requestedBy, role, idempotencyKey, adapter, input });
      } catch (error) {
        console.error("COMMAND_SUBMIT_FAILED", String(error?.message || error));
        return { ok: false, error: "The AX command engine could not store the objective." };
      }
    },
    async getCommandTask(taskId) {
      if (!commandApi || !commandApi.engine) {
        return { ok: false, error: "The AX command router is not available on this process." };
      }
      return commandApi.engine.get(String(taskId || ""));
    },
    /** The universal-command engine, so an approved objective can be bridged into the same queue. */
    commandEngine() {
      return commandApi?.engine || null;
    },
    commandDiagnostics() {
      return diagnosticsRef();
    },
    cockpitObservation,
    status() {
      return {
        ready,
        durable: Boolean(store?.durable),
        axTokenConfigured: Boolean(axToken),
        perDeviceTokens: true,
        // Read-only: whether the worker is mounted, initialized and started. Never part of the
        // HTTP success condition, so a Render health check stays up while an optional worker is off.
        nexus: nexusRuntime ? { configured: true, ...nexusRuntime.status() } : nexusMount,
        // Mount facts only: whether the scheduler has workforce callbacks, not whether they will run.
        workforce: { intakeAttached: typeof workforceIntake === "function", runnerAttached: typeof workforceRunner === "function" },
        identity: { name: identity.core.name, repository: Boolean(memoryStore) },
        ownerAuthentication: Boolean(memoryStore?.ownerAuthentication) ? memoryStore.ownerAuthentication() : { verifierConfigured: Boolean(ownerVerifier), policy: ownerAttestationEnforce ? "required" : "optional" },
        missions: { tickAttached: typeof missionTick === "function" },
        providerGateway: providerRuntime ? providerRuntime.status() : null
      };
    },
    nexus() {
      return nexusRuntime;
    },
    async startNexusWorker() {
      if (!nexusRuntime) return { ok: false, started: false, reason: nexusMount.reason || "not_mounted" };
      try {
        if (!ready || !nexusInit || nexusInit.ok === false) {
          nexusInit = await nexusRuntime.initialize({ startWorker: true });
          return { ok: Boolean(nexusInit?.started), started: Boolean(nexusInit?.started), ...nexusInit };
        }
        const result = await nexusRuntime.startWorker();
        nexusInit = { ...(nexusInit || {}), ...result };
        return { ok: true, ...result };
      } catch (error) {
        console.error("NEXUS_RUNTIME_START_FAILED", String(error?.message || error));
        return { ok: false, started: false, reason: "start_failed" };
      }
    },
    async shutdown(reason = "shutdown") {
      if (!nexusRuntime) return { ok: false, reason: "not_mounted" };
      await nexusRuntime.shutdown(reason);
      return { ok: true, reason };
    }
  });
}
