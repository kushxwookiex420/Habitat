/**
 * AX-M399 control-plane inventory and readiness evaluators.
 *
 * This module owns the canonical writer inventory, fence semantics, gateway client inventory
 * evaluation, readiness verdict and controlled-tick preconditions. It performs no network or D1
 * access; callers supply explicit readbacks and sanitized evidence. Missing, malformed, null or
 * unknown evidence fails closed.
 */

export const HEARTBEAT_SCOPES = Object.freeze(["status:read", "events:write"]);
export const HEARTBEAT_LABEL = "staging-heartbeat-client";
export const HEARTBEAT_PROVISION_CONFIRM = "owner-approved-staging-heartbeat-client";

export const WRITER_FENCE_KEYS = Object.freeze({
  taskSweeper: "writer.task_sweeper",
  githubIntake: "writer.github_intake",
  contentAutonomous: "writer.content_autonomous"
});

/** Every scope that can change persistent state through a gateway route today. */
export const WRITE_SCOPES = Object.freeze([
  "missions:create",
  "missions:write",
  "missions:approve",
  "workforce:admin",
  "workforce:write",
  "recovery:write",
  "events:write",
  "mcp:events",
  "browser:operate",
  "browser:action",
  "cockpit:write",
  "cockpit:operate",
  "pipeline:write",
  "pipeline:approve",
  "tasks:write"
]);

export const WRITER_INVENTORY_REQUIREMENTS = Object.freeze([
  {
    id: "schedulerRecurringDriver",
    category: "github_actions",
    source: ".github/workflows/staging-scheduler-recurring.yml:14-68",
    identity: "GitHub schedule; repository variable HABITAT_STAGING_SCHEDULER_ENABLED",
    persistentState: "scheduler tick through POST /ax/command/scheduler/tick",
    control: "repository variable not true and no dispatch",
    statusSurface: "owner GitHub variable read and latest workflow run"
  },
  {
    id: "schedulerHealthWorkflow",
    category: "github_actions",
    source: ".github/workflows/staging-scheduler-health.yml:16-32",
    identity: "GitHub schedule/workflow_run; variable-gated read-only health job",
    persistentState: "none directly; wakes the staging service",
    control: "repository variable not true",
    statusSurface: "GitHub workflow run history skipped"
  },
  {
    id: "keepaliveWorkflow",
    category: "github_actions",
    source: ".github/workflows/habitat-staging-keepalive.yml:1-30",
    identity: "GitHub schedule every 5 minutes; GET /health",
    persistentState: "wakes the Render service and its timers",
    control: "disable workflow in GitHub",
    statusSurface: "GitHub workflow state and no active run"
  },
  {
    id: "taskWorkerWorkflow",
    category: "github_actions",
    source: ".github/workflows/habitat-task-worker.yml:15-21,76-81; scripts/mission-209-default-branch-gate.mjs:122-130",
    identity: "GitHub schedule and dispatch; gate outputs execute=false",
    persistentState: "none while gate literal is execute=false",
    control: "keep gate; do not dispatch",
    statusSurface: "GitHub run history and gate artifact execute=false"
  },
  {
    id: "nexusWorkerWorkflow",
    category: "github_actions",
    source: ".github/workflows/habitat-staging-nexus-worker.yml:17-19,86-108",
    identity: "GitHub schedule and dispatch; runtime_enabled pinned false",
    persistentState: "none while gate outputs execute=false",
    control: "keep gate; do not dispatch",
    statusSurface: "GitHub run history and gate artifact execute=false"
  },
  {
    id: "manualStagingWorkflows",
    category: "github_actions",
    source: ".github/workflows/staging-*.yml; habitat-staging-*.yml; habitat-task-worker.yml",
    identity: "owner workflow_dispatch; exact confirm phrases and concurrency groups",
    persistentState: "workflow-dependent; read-ops/readiness are read-only, tick and recovery routes can write",
    control: "no dispatch; owner retains Actions control",
    statusSurface: "GitHub Actions API shows no queued or in-progress run"
  },
  {
    id: "schedulerTickRoute",
    category: "service_route",
    source: "command-routes.mjs; ax-gateway.mjs",
    identity: "scheduler token POST /ax/command/scheduler/tick; missions:write POST /ax/v1/recover",
    persistentState: "scheduler ledger, locks, policy counters, missions/workforce/task/heartbeat writes",
    control: "no caller except one approved Gate C tick; recover route blocked by client revocation and gateway flag",
    statusSurface: "control status and tick ledger; gateway audit"
  },
  {
    id: "taskSweeper",
    category: "service_timer",
    source: "ax-task-sweeper.mjs; server.mjs; ax-task-deliveries.mjs",
    identity: "in-process timer; HABITAT_TASK_SWEEPER_ENABLED=true, default 30s, minimum 5s",
    persistentState: "promotes blocked/prepared deliveries to queued; requeues or times out expired running leases",
    control: "durable fence writer.task_sweeper (default paused) plus env flag and owner control route",
    statusSurface: "/system/status writerControls.taskSweeper and D1 fence row"
  },
  {
    id: "deliveryReconciliationRoutes",
    category: "gateway_clients",
    source: "ax-gateway.mjs; ax-task-deliveries.mjs",
    identity: "gateway clients with tasks:write or missions:write; worker signed routes",
    persistentState: "deliveries state, attempts, leases, mission linkage, blocked promotion",
    control: "revoke all active write clients and disable gateway; heartbeat-only replacement after Gate A",
    statusSurface: "full client inventory, gateway audit, delivery read-ops"
  },
  {
    id: "heartbeatMonitor",
    category: "service_timer",
    source: "server.mjs; ax-heartbeat.mjs",
    identity: "in-process timer; HABITAT_HEARTBEAT_ENABLED; default 60s, minimum 10s",
    persistentState: "heartbeat state/status, heartbeat events queue, MCP ingest, delivery attempts",
    control: "HABITAT_HEARTBEAT_ENABLED=false plus restart; keep off until Gate D",
    statusSurface: "existing /system/status heartbeat enabled, connection, queue, timestamps"
  },
  {
    id: "mcpEventsDispatch",
    category: "service_timer",
    source: "server.mjs; ax-mcp-events.mjs",
    identity: "in-process timer; HABITAT_MCP_EVENTS_ENABLED; default 30s, minimum 10s",
    persistentState: "MCP events, subscriptions, deliveries, leases; /mcp writes with mcp:events scope",
    control: "HABITAT_MCP_EVENTS_ENABLED=false plus restart; revoke gateway clients including mcp:events",
    statusSurface: "existing /system/status mcpEvents enabled, configured, encryption, scope"
  },
  {
    id: "gatewayHeartbeatClients",
    category: "gateway_clients",
    source: "ax-gateway.mjs",
    identity: "gateway client status:read for GET /ax/v1/heartbeat and events:write for POST /ax/v1/heartbeat/ack",
    persistentState: "heartbeat state lastSeenAt/lastAckAt/status/counters and event statuses",
    control: "revoke all active write clients; provision one exact-scope heartbeat client only after Gate A",
    statusSurface: "full client inventory, heartbeat queue/state, gateway audit and stored lastClientId"
  },
  {
    id: "gatewayMissionClients",
    category: "gateway_clients",
    source: "ax-gateway.mjs",
    identity: "missions:create, missions:approve, missions:write (includes /ax/v1/recover)",
    persistentState: "missions, approvals, mission advancement, task delivery creation",
    control: "revoke active write clients; gateway disable",
    statusSurface: "full client inventory, gateway audit, missions read-only state"
  },
  {
    id: "gatewayWorkforceAdminClients",
    category: "gateway_clients",
    source: "ax-gateway.mjs",
    identity: "workforce:admin and signed worker lease/heartbeat routes",
    persistentState: "workers, credentials, leases, heartbeats, uncertain attempts",
    control: "revoke active write clients; gateway disable",
    statusSurface: "full client inventory, gateway audit, workforce status"
  },
  {
    id: "gatewayOtherMutationClients",
    category: "gateway_clients",
    source: "ax-gateway.mjs",
    identity: "browser:operate/action, cockpit:write/operate, pipeline:write",
    persistentState: "browser sessions/actions/captures, consults/sessions/decisions/facts, opportunities",
    control: "revoke active write clients; gateway disable",
    statusSurface: "full client inventory, gateway audit"
  },
  {
    id: "workforceHeartbeat",
    category: "service_timer",
    source: "server.mjs; ax-workforce-runtime.mjs",
    identity: "workforce runtime heartbeat loop; requires workforce enabled and V1 lease store",
    persistentState: "worker leases and heartbeat timestamps",
    control: "HABITAT_WORKFORCE_ENABLED=false plus restart",
    statusSurface: "existing /system/status workforce.leases.liveness timerRunning/enabled/lastBeatAt"
  },
  {
    id: "nexusRuntime",
    category: "service_timer",
    source: "server.mjs; device-command-bridge.mjs; nexus-runtime.mjs",
    identity: "in-process worker start only when NEXUS_RUNTIME_ENABLED=true",
    persistentState: "task claims, provider executions, checkpoints, worker heartbeats",
    control: "keep NEXUS_RUNTIME_ENABLED=false; do not enable",
    statusSurface: "existing /system/status routes.nexusRuntime, execution.started/canExecute"
  },
  {
    id: "contentAutonomousScheduler",
    category: "service_timer",
    source: "content-engine.mjs",
    identity: "opt-in in-process timer only when HABITAT_AUTONOMOUS_INTERVAL_MINUTES>0 and HABITAT_AUTONOMOUS_IN_PROCESS_SCHEDULER=true",
    persistentState: "content jobs, autonomousRun stage state, tasks, artifacts, dispatch lease claims",
    control: "durable fence writer.content_autonomous (default paused); owner route; env flag gate",
    statusSurface: "/system/status writerControls.contentAutonomous and D1 fence row"
  },
  {
    id: "contentAutonomousRoute",
    category: "service_route",
    source: "content-engine.mjs; content-auth.mjs",
    identity: "external caller with x-habitat-scheduler-token matching HABITAT_AUTONOMOUS_SCHEDULER_TOKEN; scheduler identity only on /autonomous-run",
    persistentState: "content jobs, stages, tasks, artifacts, dispatch lease claims",
    control: "durable fence writer.content_autonomous and default-paused gate; rotate/remove scheduler token",
    statusSurface: "/system/status writerControls.contentAutonomous; gateway/content audit logs"
  },
  {
    id: "contentJobRoutes",
    category: "service_route",
    source: "content-engine.mjs; content-auth.mjs",
    identity: "owner/paired-device/content API token/scheduler identity; owner-only publish/approve routes",
    persistentState: "habitat_content_jobs rows, task store, artifacts, publish state; owner publish routes",
    control: "no owner/device write calls during recovery; rotate/remove content token; presence readback",
    statusSurface: "/system/status writerInventory.contentJobRoutes with content token configured boolean"
  },
  {
    id: "contentApiTokenClients",
    category: "external_integration",
    source: "content-auth.mjs",
    identity: "external caller with x-habitat-content-token matching HABITAT_CONTENT_API_TOKEN",
    persistentState: "content jobs, stages, tasks, artifacts (publish and owner actions refused)",
    control: "remove or rotate HABITAT_CONTENT_API_TOKEN and restart",
    statusSurface: "/system/status boolean contentApiTokenConfigured; no secret value"
  },
  {
    id: "mcpIntegrationClients",
    category: "external_integration",
    source: "ax-mcp-events.mjs; server.mjs",
    identity: "gateway client tokens with mcp:events scope on /mcp",
    persistentState: "MCP subscriptions, events, deliveries, leases; may trigger mission events",
    control: "revoke all gateway clients holding mcp:events; disable MCP events and gateway",
    statusSurface: "full client inventory, gateway audit, /system/status mcpEvents"
  },
  {
    id: "githubWebhookIntake",
    category: "service_route",
    source: "ax-gateway.mjs; ax-task-deliveries.mjs",
    identity: "HMAC-SHA-256 signed GitHub webhook; allowed repo/actor/issue; unique source+delivery id",
    persistentState: "queued habitat_ax_task_deliveries, wake admissions, optional command task",
    control: "HABITAT_GITHUB_WEBHOOK_INTAKE_ENABLED default false plus durable fence writer.github_intake default paused",
    statusSurface: "/system/status writerControls.githubIntake and D1 fence row"
  },
  {
    id: "gatewayClients",
    category: "gateway_clients",
    source: "ax-gateway.mjs; d1-gateway-repository.mjs",
    identity: "all habitat_ax_gateway_clients rows; scope and revoked/expired checks in authenticate()",
    persistentState: "all gateway routes can write according to scope; client rows store revocation and last_used_at",
    control: "guarded CLI revoke plus gateway disable; full client inventory before revocation",
    statusSurface: "read-ops full sanitized client rows and lease owner mapping; gateway audit"
  },
  {
    id: "startupInitialization",
    category: "service_process",
    source: "server.mjs; content-engine.mjs",
    identity: "every Render start/restart/deploy and D1 initialization",
    persistentState: "content running stages marked interrupted or artifacts missing; workforce/mission/provider initialization reads and possible writes",
    control: "owner-approved deploy/restart only after baseline; no automatic restart",
    statusSurface: "process uptime/start logs, commit readback, content storage readiness, pinned delivery readback"
  },
  {
    id: "transientExecutionTimers",
    category: "service_timer",
    source: "ax-bounded-scheduler.mjs; ax-mission-engine.mjs; ax-runtime.mjs; nexus-sandbox.mjs",
    identity: "lease renewal and execution timeout timers created only while a tick, mission execution, or sandbox run is in flight",
    persistentState: "lease renewals, checkpoints, task state during active execution",
    control: "no active tick/mission/execution; ledger, leases, and sandbox status show none active",
    statusSurface: "scheduler ledger/locks, mission leases, workforce leases, task deliveries, process/evaluator status"
  }
]);

export const REQUIRED_WRITER_IDS = Object.freeze(WRITER_INVENTORY_REQUIREMENTS.map(item => item.id));

export const EXTERNAL_WRITER_IDS = Object.freeze([
  "schedulerRecurringDriver",
  "schedulerHealthWorkflow",
  "keepaliveWorkflow",
  "taskWorkerWorkflow",
  "nexusWorkerWorkflow",
  "manualStagingWorkflows",
  "deliveryReconciliationRoutes",
  "gatewayHeartbeatClients",
  "gatewayMissionClients",
  "gatewayWorkforceAdminClients",
  "gatewayOtherMutationClients",
  "gatewayClients",
  "mcpIntegrationClients"
]);

export const GATEWAY_WRITER_IDS = Object.freeze([
  "deliveryReconciliationRoutes",
  "gatewayHeartbeatClients",
  "gatewayMissionClients",
  "gatewayWorkforceAdminClients",
  "gatewayOtherMutationClients",
  "gatewayClients",
  "mcpIntegrationClients"
]);

export const GITHUB_WRITER_IDS = Object.freeze([
  "schedulerRecurringDriver",
  "schedulerHealthWorkflow",
  "keepaliveWorkflow",
  "taskWorkerWorkflow",
  "nexusWorkerWorkflow",
  "manualStagingWorkflows"
]);

export const REQUIRED_READINESS_CHECKS = Object.freeze([
  "writerInventoryComplete",
  "allWriterFencesVerified",
  "taskSweeperStoppedVerified",
  "githubWebhookIntakeClosedVerified",
  "contentAutonomousStoppedVerified",
  "gatewayClientInventoryComplete",
  "gatewayLeaseOwnersVerified",
  "noUnapprovedGatewayWriteClients",
  "heartbeatWriterLeastPrivilegeVerified"
]);

const GATEWAY_SCOPE_NAMES = Object.freeze([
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
  "tasks:write"
]);

function unique(values) {
  return [...new Set(values)];
}

function hasEvidence(evidence) {
  if (typeof evidence === "string") return evidence.trim().length > 0;
  if (Array.isArray(evidence)) return evidence.length > 0;
  return Boolean(evidence && typeof evidence === "object" && Object.keys(evidence).length > 0);
}

function normaliseScopes(scopes) {
  if (Array.isArray(scopes)) return scopes.map(scope => String(scope).trim()).filter(Boolean);
  if (typeof scopes === "string") return scopes.trim().split(/\s+/).filter(Boolean);
  return null;
}

function isIsoOrNull(value) {
  if (value === null || value === undefined) return true;
  if (typeof value !== "string") return false;
  return Number.isFinite(Date.parse(value));
}

function clientState(client, nowMs) {
  const revoked = Boolean(client.revokedAt);
  const expiresMs = client.expiresAt ? Date.parse(client.expiresAt) : null;
  const expired = expiresMs !== null && Number.isFinite(expiresMs) && expiresMs <= nowMs;
  const dateValid = isIsoOrNull(client.expiresAt) && isIsoOrNull(client.revokedAt);
  const status = !dateValid ? "unknown" : revoked ? "revoked" : expired ? "expired" : "active";
  return { status, active: status === "active", revoked, expired };
}

function exactHeartbeatScopes(scopes) {
  const wanted = normaliseScopes(scopes) || [];
  return wanted.length === HEARTBEAT_SCOPES.length && HEARTBEAT_SCOPES.every(scope => wanted.includes(scope));
}

export function isHeartbeatWriter(client, nowMs = Date.now()) {
  if (!client || typeof client !== "object") return false;
  const state = clientState(client, nowMs);
  const scopes = normaliseScopes(client.scopes);
  return state.active === true && client.label === HEARTBEAT_LABEL && scopes !== null && exactHeartbeatScopes(scopes);
}

/**
 * Fence semantics: absent row is default paused, read error or malformed value is unknown, and
 * only configuredEnabled=true AND an explicit fence.enabled=true enables a writer.
 */
export function resolveWriterFence({ configuredEnabled = false, fence } = {}) {
  if (fence === undefined) {
    return { readable: false, known: false, state: "unknown", enabled: false, effectiveEnabled: false, code: "writer_fence_read_failed" };
  }
  if (fence === null) {
    return { readable: true, known: true, state: "default_paused", enabled: false, effectiveEnabled: false, code: null };
  }
  if (!fence || typeof fence !== "object" || Array.isArray(fence) || typeof fence.enabled !== "boolean") {
    return { readable: false, known: false, state: "unknown", enabled: false, effectiveEnabled: false, code: "writer_fence_malformed" };
  }
  return {
    readable: true,
    known: true,
    state: fence.enabled ? "enabled" : "paused",
    enabled: fence.enabled,
    effectiveEnabled: configuredEnabled === true && fence.enabled === true,
    code: null
  };
}

export function evaluateTaskSweeperState(readback) {
  const unknown = (code) => ({ known: false, stopped: false, state: "unknown", code, blockers: [code] });
  if (!readback || typeof readback !== "object" || readback.observed !== true || readback.source !== "system_status") {
    return unknown("task_sweeper_unknown");
  }
  for (const key of ["fenceReadable", "configuredEnabled", "fenceEnabled", "effectiveEnabled", "timerRunning", "inFlight"]) {
    if (typeof readback[key] !== "boolean") return unknown("task_sweeper_unknown");
  }
  if (readback.fenceReadable !== true) return unknown("task_sweeper_fence_unreadable");
  if (readback.fenceEnabled !== false || readback.effectiveEnabled !== false || readback.timerRunning !== false || readback.inFlight !== false) {
    return { known: true, stopped: false, state: "unfenced", code: "task_sweeper_unfenced", blockers: ["task_sweeper_unfenced"] };
  }
  return { known: true, stopped: true, state: "paused", code: null, blockers: [] };
}

export function evaluateGithubIntakeState(readback) {
  const unknown = (code) => ({ known: false, closed: false, state: "unknown", code, blockers: [code] });
  if (!readback || typeof readback !== "object" || readback.observed !== true || readback.source !== "system_status") {
    return unknown("github_intake_unknown");
  }
  for (const key of ["flagEnabled", "configured", "fenceReadable", "fenceEnabled", "effectiveEnabled", "routeMounted"]) {
    if (typeof readback[key] !== "boolean") return unknown("github_intake_unknown");
  }
  if (readback.fenceReadable !== true) return unknown("github_intake_fence_unreadable");
  if (readback.effectiveEnabled !== false || readback.fenceEnabled !== false) {
    return { known: true, closed: false, state: "open", code: "github_intake_open", blockers: ["github_intake_open"] };
  }
  return { known: true, closed: true, state: "closed", code: null, blockers: [] };
}

export function evaluateContentAutonomousState(readback) {
  const unknown = (code) => ({ known: false, stopped: false, state: "unknown", code, blockers: [code] });
  if (!readback || typeof readback !== "object" || readback.observed !== true || readback.source !== "system_status") {
    return unknown("content_autonomous_unknown");
  }
  for (const key of ["fenceReadable", "fenceEnabled", "effectiveEnabled", "timerRunning", "routeEnabled"]) {
    if (typeof readback[key] !== "boolean") return unknown("content_autonomous_unknown");
  }
  if (readback.fenceReadable !== true) return unknown("content_autonomous_fence_unreadable");
  if (readback.fenceEnabled !== false || readback.effectiveEnabled !== false || readback.timerRunning !== false || readback.routeEnabled !== false) {
    return { known: true, stopped: false, state: "unfenced", code: "content_autonomous_unfenced", blockers: ["content_autonomous_unfenced"] };
  }
  return { known: true, stopped: true, state: "paused", code: null, blockers: [] };
}

export function evaluateWriterInventory(inventory) {
  const entries = Array.isArray(inventory) ? inventory : Array.isArray(inventory?.entries) ? inventory.entries : [];
  const byId = new Map();
  for (const entry of entries) {
    if (entry && typeof entry === "object" && typeof entry.id === "string" && !byId.has(entry.id)) byId.set(entry.id, entry);
  }
  const missing = [];
  const malformed = [];
  const fenced = [];
  const unfenced = [];
  const unknown = [];
  for (const requirement of WRITER_INVENTORY_REQUIREMENTS) {
    const entry = byId.get(requirement.id);
    if (!entry) {
      missing.push(requirement.id);
      continue;
    }
    const fieldsValid =
      typeof entry.source === "string" && entry.source.trim().length > 0 &&
      typeof entry.control === "string" && entry.control.trim().length > 0 &&
      typeof entry.statusReadback === "string" && entry.statusReadback.trim().length > 0 &&
      entry.fence && typeof entry.fence === "object";
    if (!fieldsValid) {
      malformed.push(requirement.id);
      unknown.push(requirement.id);
      continue;
    }
    if (entry.fence.status === "fenced" && hasEvidence(entry.fence.evidence)) {
      fenced.push(requirement.id);
    } else if (entry.fence.status === "unfenced") {
      unfenced.push(requirement.id);
    } else {
      unknown.push(requirement.id);
    }
  }
  const complete = missing.length === 0 && malformed.length === 0;
  const blockers = [];
  if (missing.length) blockers.push("writer_inventory_missing");
  if (malformed.length) blockers.push("writer_inventory_malformed");
  if (unfenced.length) blockers.push("writer_unfenced");
  if (unknown.length) blockers.push("writer_fence_unknown");
  return {
    ok: complete && unfenced.length === 0 && unknown.length === 0,
    complete,
    required: REQUIRED_WRITER_IDS,
    fenced,
    unfenced,
    unknown,
    missing,
    malformed,
    blockers,
    code: blockers[0] || null
  };
}

export function buildWriterInventory({ observations = {} } = {}) {
  const entries = [];
  for (const requirement of WRITER_INVENTORY_REQUIREMENTS) {
    const observation = observations[requirement.id];
    if (!observation || typeof observation !== "object" || observation.observed !== true) {
      if (EXTERNAL_WRITER_IDS.includes(requirement.id)) {
        entries.push({
          id: requirement.id,
          category: requirement.category,
          source: requirement.source,
          identity: requirement.identity,
          persistentState: requirement.persistentState,
          control: requirement.control,
          statusReadback: requirement.statusSurface,
          fence: { status: "unknown", evidence: "external_evidence_required" }
        });
      }
      continue;
    }
    entries.push({
      id: requirement.id,
      category: requirement.category,
      source: observation.source || requirement.source,
      identity: requirement.identity,
      persistentState: requirement.persistentState,
      control: observation.control || requirement.control,
      statusReadback: observation.statusReadback || requirement.statusSurface,
      fence: observation.fence || { status: "unknown", evidence: "fence_observation_missing" }
    });
  }
  return evaluateWriterInventory(entries);
}

export function evaluateGatewayInventory(report, {
  nowMs = Date.now(),
  allowHeartbeatWriter = true,
  requireHeartbeatWriter = true
} = {}) {
  const blockers = [];
  const base = {
    ok: false,
    complete: false,
    clients: [],
    clientCount: 0,
    heartbeatWriters: [],
    activeWriteClients: [],
    activeBroadWriteClients: [],
    revokedCount: 0,
    expiredCount: 0,
    activeCount: 0,
    leaseOwnersComplete: false,
    orphanLeaseOwners: [],
    blockers,
    code: null
  };
  if (!report || typeof report !== "object" || !Array.isArray(report.clients)) {
    blockers.push("gateway_client_inventory_incomplete");
    return { ...base, code: blockers[0] };
  }
  if (typeof report.clientCount !== "number" || !Number.isInteger(report.clientCount) || report.clientCount !== report.clients.length) {
    blockers.push("gateway_client_count_mismatch");
  }
  const leaseOwnerCounts = new Map();
  let leaseOwnersComplete = true;
  if (!Array.isArray(report.leaseOwners)) {
    leaseOwnersComplete = false;
    blockers.push("gateway_lease_owners_incomplete");
  } else {
    for (const lease of report.leaseOwners) {
      if (!lease || typeof lease !== "object" || Array.isArray(lease)) {
        leaseOwnersComplete = false;
        blockers.push("lease_owner_invalid");
        continue;
      }
      const id = typeof lease.clientId === "string" ? lease.clientId.trim() : typeof lease.leaseOwner === "string" ? lease.leaseOwner.trim() : "";
      const rawCount = lease.deliveryCount ?? lease.n;
      const hasCount = typeof rawCount === "number" || (typeof rawCount === "string" && rawCount.trim() !== "");
      if (!id) {
        leaseOwnersComplete = false;
        blockers.push("lease_owner_invalid");
        continue;
      }
      if (!hasCount) {
        leaseOwnersComplete = false;
        blockers.push("lease_owner_incomplete");
        continue;
      }
      const count = Number(rawCount);
      if (!Number.isInteger(count) || count < 0) {
        leaseOwnersComplete = false;
        blockers.push("lease_owner_invalid");
        continue;
      }
      leaseOwnerCounts.set(id, (leaseOwnerCounts.get(id) || 0) + count);
    }
  }
  const seen = new Set();
  const rows = [];
  let invalidRow = false;
  for (const client of report.clients) {
    const scopes = normaliseScopes(client?.scopes);
    const validId = typeof client?.id === "string" && /^gw-[0-9a-f]{12}$/.test(client.id) && !seen.has(client.id);
    const validLabel = typeof client?.label === "string" && client.label.trim().length > 0 && client.label.length <= 80;
    const validScopes = Array.isArray(scopes) && scopes.length > 0 && scopes.every(scope => GATEWAY_SCOPE_NAMES.includes(scope));
    const validDates = isIsoOrNull(client?.revokedAt) && isIsoOrNull(client?.expiresAt) && isIsoOrNull(client?.lastUsedAt) && isIsoOrNull(client?.createdAt);
    if (!validId || !validLabel || !validScopes || !validDates) {
      invalidRow = true;
      continue;
    }
    seen.add(client.id);
    const state = clientState(client, nowMs);
    const writeScopes = scopes.filter(scope => WRITE_SCOPES.includes(scope));
    const heartbeatWriter = state.active && client.label === HEARTBEAT_LABEL && exactHeartbeatScopes(scopes);
    rows.push({
      id: client.id,
      label: client.label,
      scopes,
      status: state.status,
      active: state.active,
      revoked: state.revoked,
      expired: state.expired,
      writeScopes,
      heartbeatWriter,
      separatelyIdentifiable: heartbeatWriter,
      leaseOwner: leaseOwnerCounts.has(client.id),
      leaseDeliveryCount: leaseOwnerCounts.get(client.id) || 0,
      revokedAt: client.revokedAt || null,
      expiresAt: client.expiresAt || null,
      lastUsedAt: client.lastUsedAt || null,
      createdAt: client.createdAt || null
    });
  }
  if (invalidRow || rows.length !== report.clients.length) blockers.push("gateway_client_row_invalid");
  for (const id of leaseOwnerCounts.keys()) {
    if (!seen.has(id)) {
      leaseOwnersComplete = false;
      blockers.push("lease_owner_client_missing");
    }
  }
  const heartbeatWriters = rows.filter(row => row.heartbeatWriter);
  const activeWriteClients = rows.filter(row => row.active && row.writeScopes.length > 0);
  const activeBroadWriteClients = activeWriteClients.filter(row => !row.heartbeatWriter);
  if (activeBroadWriteClients.length > 0) blockers.push("unapproved_gateway_write_client_active");
  if (!allowHeartbeatWriter && heartbeatWriters.length > 0) blockers.push("unexpected_heartbeat_writer_active");
  if (heartbeatWriters.length > 1) blockers.push("multiple_heartbeat_writers");
  if (requireHeartbeatWriter && heartbeatWriters.length === 0) blockers.push("heartbeat_writer_not_verified");
  const uniqueBlockers = unique(blockers);
  const complete = uniqueBlockers.every(code => ![
    "gateway_client_inventory_incomplete",
    "gateway_client_count_mismatch",
    "gateway_client_row_invalid",
    "gateway_lease_owners_incomplete",
    "lease_owner_invalid",
    "lease_owner_incomplete",
    "lease_owner_client_missing"
  ].includes(code));
  return {
    ...base,
    ok: complete && uniqueBlockers.length === 0,
    complete,
    leaseOwnersComplete: leaseOwnersComplete && complete,
    clients: rows,
    clientCount: rows.length,
    heartbeatWriters,
    activeWriteClients,
    activeBroadWriteClients,
    revokedCount: rows.filter(row => row.status === "revoked").length,
    expiredCount: rows.filter(row => row.status === "expired").length,
    activeCount: rows.filter(row => row.status === "active").length,
    orphanLeaseOwners: [...leaseOwnerCounts.keys()].filter(id => !seen.has(id)),
    blockers: uniqueBlockers,
    code: uniqueBlockers[0] || null
  };
}

export function validateHeartbeatScopes(scopes = HEARTBEAT_SCOPES) {
  const wanted = Array.isArray(scopes) ? scopes.map(scope => String(scope).trim()) : [];
  if (wanted.length === 0) return { ok: false, code: "scopes_required" };
  const unknown = wanted.filter(scope => !GATEWAY_SCOPE_NAMES.includes(scope));
  if (unknown.length) return { ok: false, code: "scope_unknown", unknown };
  const exact = wanted.length === HEARTBEAT_SCOPES.length && HEARTBEAT_SCOPES.every(scope => wanted.includes(scope));
  if (!exact) return { ok: false, code: "heartbeat_scope_must_be_exactly_status_read_and_events_write" };
  return { ok: true, scopes: [...HEARTBEAT_SCOPES] };
}

export function evaluateReadiness({ inventory, taskSweeper, githubIntake, contentAutonomous, gateway, nowMs = Date.now() } = {}) {
  const inv = inventory && typeof inventory === "object" && Array.isArray(inventory.missing) && typeof inventory.ok === "boolean"
    ? inventory
    : evaluateWriterInventory(inventory);
  const ts = evaluateTaskSweeperState(taskSweeper);
  const gi = evaluateGithubIntakeState(githubIntake);
  const ca = evaluateContentAutonomousState(contentAutonomous);
  const gw = evaluateGatewayInventory(gateway, { nowMs, allowHeartbeatWriter: true, requireHeartbeatWriter: true });

  const gatewayOwnershipBlockers = [
    "gateway_lease_owners_incomplete",
    "lease_owner_invalid",
    "lease_owner_incomplete",
    "lease_owner_client_missing"
  ];
  const gatewayOwnershipInvalid = gw.leaseOwnersComplete !== true ||
    (gw.blockers || []).some(code => gatewayOwnershipBlockers.includes(code));

  const checks = {
    writerInventoryComplete: inv.complete === true,
    allWriterFencesVerified: inv.ok === true && inv.unfenced.length === 0 && inv.unknown.length === 0,
    taskSweeperStoppedVerified: ts.known === false ? null : ts.stopped === true,
    githubWebhookIntakeClosedVerified: gi.known === false ? null : gi.closed === true,
    contentAutonomousStoppedVerified: ca.known === false ? null : ca.stopped === true,
    gatewayClientInventoryComplete: gw.complete === true && !gatewayOwnershipInvalid,
    gatewayLeaseOwnersVerified: gatewayOwnershipInvalid === false,
    noUnapprovedGatewayWriteClients: gw.complete !== true || gatewayOwnershipInvalid
      ? false
      : gw.activeBroadWriteClients.length === 0 &&
        !gw.blockers.includes("multiple_heartbeat_writers") &&
        !gw.blockers.includes("unexpected_heartbeat_writer_active"),
    heartbeatWriterLeastPrivilegeVerified: gw.complete !== true
      ? null
      : gw.heartbeatWriters.length === 1 &&
        gw.heartbeatWriters[0].separatelyIdentifiable === true &&
        exactHeartbeatScopes(gw.heartbeatWriters[0].scopes)
  };

  const failed = [];
  const unknown = [];
  for (const key of REQUIRED_READINESS_CHECKS) {
    const value = checks[key];
    if (value === true) continue;
    if (value === false) failed.push(key);
    else unknown.push(key);
  }
  const blockers = unique([
    ...(inv.blockers || []),
    ...(ts.blockers || []),
    ...(gi.blockers || []),
    ...(ca.blockers || []),
    ...(gw.blockers || []),
    ...failed,
    ...unknown
  ]);
  const verdict = failed.length ? "NOT_READY" : unknown.length ? "UNKNOWN" : "READY_FOR_OWNER_REVIEW";
  return {
    ready: verdict === "READY_FOR_OWNER_REVIEW",
    verdict,
    checks,
    failed,
    unknown,
    blockers,
    details: { inventory: inv, taskSweeper: ts, githubIntake: gi, contentAutonomous: ca, gateway: gw }
  };
}

export function evaluateControlledTickPreconditions({
  gateAApproved = false,
  gateCApproved = false,
  preTickVerified = false,
  readiness = null
} = {}) {
  const blockers = [];
  if (!readiness || readiness.ready !== true) {
    blockers.push(...(Array.isArray(readiness?.blockers) && readiness.blockers.length ? readiness.blockers : ["writer_inventory_unverified"]));
  }
  if (gateAApproved !== true) blockers.push("gate_a_not_approved");
  if (gateCApproved !== true) blockers.push("gate_c_not_approved");
  if (preTickVerified !== true) blockers.push("pre_tick_state_not_verified");
  const uniqueBlockers = unique(blockers);
  return { ok: uniqueBlockers.length === 0, blockers: uniqueBlockers, code: uniqueBlockers[0] || null };
}

// Process-local single-flight guard. It is set before the scheduler promise starts and released in
// finally, so overlap and exceptions cannot leave a stale lock. Durable scheduler locks remain the
// restart/cross-process protection; this guard only closes the in-process race.
let controlledTickInFlight = false;

export async function attemptControlledTick({ scheduler, preconditions } = {}) {
  if (!preconditions || preconditions.ok !== true) {
    const blockers = Array.isArray(preconditions?.blockers) && preconditions.blockers.length
      ? preconditions.blockers
      : ["preconditions_not_met"];
    return { ok: false, ran: false, code: blockers[0], blockers };
  }
  if (!scheduler || typeof scheduler.tick !== "function") {
    return { ok: false, ran: false, code: "scheduler_unavailable", blockers: ["scheduler_unavailable"] };
  }
  if (controlledTickInFlight) {
    return { ok: false, ran: false, code: "controlled_tick_in_flight", blockers: ["controlled_tick_in_flight"] };
  }
  controlledTickInFlight = true;
  try {
    return await scheduler.tick({ trigger: "manual" });
  } catch (error) {
    return {
      ok: false, ran: false, code: "controlled_tick_failed", blockers: ["controlled_tick_failed"],
      detail: String(error?.message || error).slice(0, 160)
    };
  } finally {
    controlledTickInFlight = false;
  }
}
