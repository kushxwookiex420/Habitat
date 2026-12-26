#!/usr/bin/env node
/**
 * Owner-only writer readiness merge tool.
 *
 * Accepts sanitized artifacts only:
 *   --status <system-status.json> --readops <staging-d1-read-ops.json> --github <github-evidence.json>
 *
 * Builds writer observations from those artifacts and evaluates them with the same evaluator the
 * runtime uses. Performs no network or D1 access. Emits `{ready, verdict, checks, blockers}` and
 * exits nonzero unless ready.
 */
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  REQUIRED_READINESS_CHECKS,
  WRITER_INVENTORY_REQUIREMENTS,
  GATEWAY_WRITER_IDS,
  GITHUB_WRITER_IDS,
  buildWriterInventory,
  evaluateReadiness,
  evaluateGatewayInventory
} from "../ax-writer-inventory.mjs";

function parseArgs(argv) {
  const args = { status: "", readops: "", github: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--status" || flag === "--readops" || flag === "--github") {
      const value = argv[index + 1] && !argv[index + 1].startsWith("--") ? argv[index + 1] : "";
      args[flag.slice(2)] = value;
      if (value) index += 1;
    }
  }
  return args;
}

async function readJson(path) {
  if (!path) return { ok: false, code: "artifact_path_missing" };
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, code: "artifact_unreadable_or_malformed" };
  }
}

function observation(requirement, status, evidence) {
  return {
    observed: true,
    source: requirement.source,
    control: requirement.control,
    statusReadback: requirement.statusSurface,
    fence: { status, evidence }
  };
}

const CONTENT_READBACK_FIELDS = Object.freeze([
  "configuredScheduler", "inProcessRequested", "routeTokenConfigured",
  "fenceReadable", "fenceEnabled", "effectiveEnabled", "timerRunning", "routeEnabled"
]);

function contentReadbackUsable(state) {
  return Boolean(state && typeof state === "object" && !Array.isArray(state) &&
    state.observed === true && state.source === "system_status" &&
    CONTENT_READBACK_FIELDS.every(field => typeof state[field] === "boolean"));
}

function statusObservation(requirement, state, { stopped, active, prefix }) {
  if (!state || state.observed !== true || state.fenceReadable !== true) {
    return observation(requirement, "unknown", prefix + ":fence_unreadable_or_unknown");
  }
  if (active) return observation(requirement, "unfenced", prefix + ":active_state_observed");
  if (stopped) return observation(requirement, "fenced", prefix + ":stopped_readback_verified");
  return observation(requirement, "unknown", prefix + ":stopped_state_incomplete");
}

function booleanFalse(value) {
  return value === false;
}

function numberPresent(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function internalObservations(status) {
  const components = status?.components && typeof status.components === "object" ? status.components : {};
  const wc = components.writerControls && typeof components.writerControls === "object" ? components.writerControls : {};
  const requirements = new Map(WRITER_INVENTORY_REQUIREMENTS.map(item => [item.id, item]));
  const observations = {};
  const add = (id, value) => { if (requirements.has(id) && value) observations[id] = value; };

  const ts = wc.taskSweeper;
  add("taskSweeper", statusObservation(requirements.get("taskSweeper"), ts, {
    stopped: ts && ts.fenceReadable === true && ts.fenceEnabled === false && ts.effectiveEnabled === false && ts.timerRunning === false && ts.inFlight === false,
    active: ts && (ts.fenceEnabled === true || ts.effectiveEnabled === true || ts.timerRunning === true || ts.inFlight === true),
    prefix: "task_sweeper:system_status"
  }));

  const gi = wc.githubIntake;
  add("githubWebhookIntake", statusObservation(requirements.get("githubWebhookIntake"), gi, {
    stopped: gi && gi.fenceReadable === true && gi.fenceEnabled === false && gi.effectiveEnabled === false,
    active: gi && (gi.fenceEnabled === true || gi.effectiveEnabled === true),
    prefix: "github_intake:system_status"
  }));

  const ca = contentReadbackUsable(wc.contentAutonomous) ? wc.contentAutonomous : null;
  add("contentAutonomousScheduler", statusObservation(requirements.get("contentAutonomousScheduler"), ca, {
    stopped: ca && ca.fenceReadable === true && ca.fenceEnabled === false && ca.effectiveEnabled === false && ca.timerRunning === false,
    active: ca && (ca.fenceEnabled === true || ca.effectiveEnabled === true || ca.timerRunning === true),
    prefix: "content_autonomous_scheduler:system_status"
  }));
  add("contentAutonomousRoute", statusObservation(requirements.get("contentAutonomousRoute"), ca, {
    stopped: ca && ca.fenceReadable === true && ca.fenceEnabled === false && ca.effectiveEnabled === false && ca.routeEnabled === false,
    active: ca && (ca.fenceEnabled === true || ca.effectiveEnabled === true || ca.routeEnabled === true),
    prefix: "content_autonomous_route:system_status"
  }));

  const token = wc.contentApiToken;
  if (token && token.observed === true && typeof token.configured === "boolean") {
    const fence = token.configured
      ? { status: "unknown", evidence: "content_api_token:configured:owner_verification_required" }
      : { status: "fenced", evidence: "content_api_token:not_configured:external_token_client_absent" };
    add("contentJobRoutes", observation(requirements.get("contentJobRoutes"), fence.status, fence.evidence));
    add("contentApiTokenClients", observation(requirements.get("contentApiTokenClients"), fence.status, fence.evidence));
  }

  const heartbeat = components.heartbeat;
  if (heartbeat && heartbeat.enabled === false && ["disabled", "enabled_unavailable"].includes(heartbeat.state)) {
    add("heartbeatMonitor", observation(requirements.get("heartbeatMonitor"), "fenced", "heartbeat_state:" + heartbeat.state));
  } else if (heartbeat && typeof heartbeat.enabled === "boolean") {
    add("heartbeatMonitor", observation(requirements.get("heartbeatMonitor"), "unfenced", "heartbeat_state:" + String(heartbeat.state || "unknown")));
  }

  const mcp = components.mcpEvents;
  if (mcp && mcp.enabled === false && typeof mcp.observed !== "boolean") {
    add("mcpEventsDispatch", observation(requirements.get("mcpEventsDispatch"), "fenced", "mcp_events_disabled"));
  } else if (mcp && mcp.enabled === true && mcp.configured === false) {
    add("mcpEventsDispatch", observation(requirements.get("mcpEventsDispatch"), "fenced", "mcp_events_enabled_unconfigured"));
  } else if (mcp && typeof mcp.enabled === "boolean" && mcp.enabled === true) {
    add("mcpEventsDispatch", observation(requirements.get("mcpEventsDispatch"), "unfenced", "mcp_events_enabled"));
  }

  const workforce = components.workforce;
  if (workforce && workforce.enabled === false && workforce.running === false) {
    add("workforceHeartbeat", observation(requirements.get("workforceHeartbeat"), "fenced", "workforce_disabled_not_running"));
  } else if (workforce && (workforce.enabled === true || workforce.running === true)) {
    add("workforceHeartbeat", observation(requirements.get("workforceHeartbeat"), "unfenced", "workforce_enabled_or_running"));
  }

  const execution = components.workers?.execution;
  if (execution && execution.started === false && execution.canExecute === false) {
    add("nexusRuntime", observation(requirements.get("nexusRuntime"), "fenced", "nexus_execution_not_started"));
    add("transientExecutionTimers", observation(requirements.get("transientExecutionTimers"), "fenced", "execution_not_started_no_transient_timer"));
  } else if (execution && (execution.started === true || execution.canExecute === true)) {
    add("nexusRuntime", observation(requirements.get("nexusRuntime"), "unfenced", "nexus_execution_active"));
    add("transientExecutionTimers", observation(requirements.get("transientExecutionTimers"), "unfenced", "execution_active"));
  }

  const scheduler = components.scheduler;
  if (scheduler && scheduler.activelyTicking === false && components.gateway?.enabled === false) {
    add("schedulerTickRoute", observation(requirements.get("schedulerTickRoute"), "fenced", "scheduler_not_ticking_gateway_disabled"));
  } else if (scheduler && scheduler.activelyTicking === true) {
    add("schedulerTickRoute", observation(requirements.get("schedulerTickRoute"), "unfenced", "scheduler_actively_ticking"));
  }

  const generatedAt = status?.generatedAt;
  if (typeof generatedAt === "string" && Number.isFinite(Date.parse(generatedAt)) && components.backend?.state === "healthy" && numberPresent(status?.uptimeSeconds)) {
    add("startupInitialization", observation(requirements.get("startupInitialization"), "fenced", "healthy_process_status_observed"));
  }

  return observations;
}

function githubObservations(github) {
  const observations = {};
  if (!github || typeof github !== "object") return observations;
  const source = github.writers && typeof github.writers === "object" ? github.writers : github;
  const requirements = new Map(WRITER_INVENTORY_REQUIREMENTS.map(item => [item.id, item]));
  for (const id of GITHUB_WRITER_IDS) {
    const requirement = requirements.get(id);
    if (!requirement) continue;
    const entry = source[id];
    if (!entry || typeof entry !== "object") continue;
    const fence = entry.fence && typeof entry.fence === "object"
      ? entry.fence
      : entry.status ? { status: entry.status, evidence: entry.evidence } : entry.fenced === true ? { status: "fenced", evidence: entry.evidence } : null;
    if (!fence) continue;
    observations[id] = {
      observed: true,
      source: requirement.source,
      control: requirement.control,
      statusReadback: requirement.statusSurface,
      fence
    };
  }
  return observations;
}

function gatewayReportFrom(readops) {
  if (!readops || typeof readops !== "object") return null;
  const candidate = readops?.data?.gateway && typeof readops.data.gateway === "object"
    ? readops.data.gateway
    : readops?.gateway && typeof readops.gateway === "object"
      ? readops.gateway
      : readops;
  return candidate;
}

function gatewayObservations(gatewayReport, nowMs) {
  const observations = {};
  if (!gatewayReport) return observations;
  const evaluation = evaluateGatewayInventory(gatewayReport, { nowMs, allowHeartbeatWriter: true, requireHeartbeatWriter: true });
  const requirements = new Map(WRITER_INVENTORY_REQUIREMENTS.map(item => [item.id, item]));
  const safe = evaluation.complete === true &&
    evaluation.leaseOwnersComplete === true &&
    evaluation.activeBroadWriteClients.length === 0 &&
    evaluation.heartbeatWriters.length === 1 &&
    evaluation.heartbeatWriters[0]?.separatelyIdentifiable === true;
  const evidence = safe
    ? "readops_gateway_inventory:complete;no_broad_write_clients;single_least_privilege_heartbeat_writer"
    : "readops_gateway_inventory_incomplete_or_unverified:" + (evaluation.blockers || []).join(",");
  for (const id of GATEWAY_WRITER_IDS) {
    const requirement = requirements.get(id);
    if (!requirement) continue;
    observations[id] = {
      observed: true,
      source: requirement.source,
      control: requirement.control,
      statusReadback: requirement.statusSurface,
      fence: { status: safe ? "fenced" : "unknown", evidence }
    };
  }
  return observations;
}

export const ARTIFACT_MAX_AGE_MS = 30 * 60_000;
export const ARTIFACT_MAX_SKEW_MS = 5 * 60_000;

function metadataText(value, max) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!text || text.length > max || /[\u0000-\u001f\u007f]/.test(text)) return "";
  return text;
}

function artifactMetadata(artifact, name, { nowMs, maxEvidenceAgeMs, maxClockSkewMs }) {
  if (!artifact || typeof artifact !== "object" || Array.isArray(artifact)) {
    return { ok: false, runId: null, sourceIdentity: null, generatedAtMs: null, blockers: [name + "_artifact_invalid"] };
  }
  const blockers = [];
  const runId = metadataText(artifact.runId, 128);
  const sourceIdentity = metadataText(artifact.sourceIdentity, 200);
  const rawGeneratedAt = typeof artifact.generatedAt === "string" ? artifact.generatedAt : "";
  const generatedAtMs = rawGeneratedAt ? Date.parse(rawGeneratedAt) : NaN;
  if (!runId) blockers.push(name + "_artifact_run_id_missing");
  if (!sourceIdentity) blockers.push(name + "_artifact_source_identity_missing");
  if (!Number.isFinite(generatedAtMs)) {
    blockers.push(name + "_artifact_timestamp_invalid");
  } else {
    const ageMs = nowMs - generatedAtMs;
    if (ageMs > maxEvidenceAgeMs) blockers.push(name + "_artifact_stale");
    if (ageMs < -maxClockSkewMs) blockers.push(name + "_artifact_timestamp_in_future");
  }
  return {
    ok: blockers.length === 0,
    runId: runId || null,
    sourceIdentity: sourceIdentity || null,
    generatedAtMs: Number.isFinite(generatedAtMs) ? generatedAtMs : null,
    blockers
  };
}

function compareArtifactMetadata(entries, maxClockSkewMs) {
  const blockers = [];
  const [statusMeta, readopsMeta, githubMeta] = entries;
  if (!statusMeta || !readopsMeta || !githubMeta) return ["artifact_metadata_incomplete"];
  const runIds = new Set([statusMeta.runId, readopsMeta.runId, githubMeta.runId].filter(Boolean));
  if (runIds.size !== 1 || !statusMeta.runId) blockers.push("artifact_run_id_mismatch");
  const sources = new Set([statusMeta.sourceIdentity, readopsMeta.sourceIdentity, githubMeta.sourceIdentity].filter(Boolean));
  if (sources.size !== 1 || !statusMeta.sourceIdentity) blockers.push("artifact_source_identity_mismatch");
  const times = [statusMeta.generatedAtMs, readopsMeta.generatedAtMs, githubMeta.generatedAtMs];
  if (!times.every(Number.isFinite)) {
    blockers.push("artifact_timestamp_incomplete");
  } else if (Math.max(...times) - Math.min(...times) > maxClockSkewMs) {
    blockers.push("artifact_timestamp_conflict");
  }
  return blockers;
}

export async function evaluateArtifacts({
  statusPath = "",
  readopsPath = "",
  githubPath = "",
  nowMs = Date.now(),
  maxEvidenceAgeMs = ARTIFACT_MAX_AGE_MS,
  maxClockSkewMs = ARTIFACT_MAX_SKEW_MS
} = {}) {
  const blockers = [];
  const statusRead = await readJson(statusPath);
  const readopsRead = await readJson(readopsPath);
  const githubRead = await readJson(githubPath);
  if (!statusRead.ok) blockers.push("status_artifact_" + statusRead.code);
  if (!readopsRead.ok) blockers.push("readops_artifact_" + readopsRead.code);
  if (!githubRead.ok) blockers.push("github_artifact_" + githubRead.code);

  const status = statusRead.ok ? statusRead.value : null;
  const readops = readopsRead.ok ? readopsRead.value : null;
  const github = githubRead.ok ? githubRead.value : null;
  const evaluationNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const ageLimit = Number.isFinite(Number(maxEvidenceAgeMs)) && Number(maxEvidenceAgeMs) > 0 ? Number(maxEvidenceAgeMs) : ARTIFACT_MAX_AGE_MS;
  const skewLimit = Number.isFinite(Number(maxClockSkewMs)) && Number(maxClockSkewMs) >= 0 ? Number(maxClockSkewMs) : ARTIFACT_MAX_SKEW_MS;

  if (statusRead.ok && (!status || typeof status !== "object" || Array.isArray(status) || status.ok === false)) {
    blockers.push("status_artifact_failed");
  }
  if (readopsRead.ok && (!readops || typeof readops !== "object" || Array.isArray(readops) || readops.ok !== true)) {
    blockers.push("readops_artifact_failed");
  }
  if (githubRead.ok && (!github || typeof github !== "object" || Array.isArray(github) || github.ok === false)) {
    blockers.push("github_artifact_failed");
  }

  const metadata = [
    statusRead.ok ? artifactMetadata(status, "status", { nowMs: evaluationNowMs, maxEvidenceAgeMs: ageLimit, maxClockSkewMs: skewLimit }) : null,
    readopsRead.ok ? artifactMetadata(readops, "readops", { nowMs: evaluationNowMs, maxEvidenceAgeMs: ageLimit, maxClockSkewMs: skewLimit }) : null,
    githubRead.ok ? artifactMetadata(github, "github", { nowMs: evaluationNowMs, maxEvidenceAgeMs: ageLimit, maxClockSkewMs: skewLimit }) : null
  ];
  for (const entry of metadata) if (entry) blockers.push(...entry.blockers);
  if (statusRead.ok && readopsRead.ok && githubRead.ok) {
    blockers.push(...compareArtifactMetadata(metadata, skewLimit));
  }

  const components = status?.components && typeof status.components === "object" ? status.components : {};
  const wc = components.writerControls && typeof components.writerControls === "object" ? components.writerControls : {};
  const gateway = gatewayReportFrom(readops);

  const observations = {
    ...internalObservations(status),
    ...githubObservations(github),
    ...gatewayObservations(gateway, evaluationNowMs)
  };
  const inventory = buildWriterInventory({ observations });
  const readiness = evaluateReadiness({
    inventory,
    taskSweeper: wc.taskSweeper,
    githubIntake: wc.githubIntake,
    contentAutonomous: wc.contentAutonomous,
    gateway,
    nowMs: evaluationNowMs
  });
  const allBlockers = [...new Set([...blockers, ...(readiness.blockers || [])])];
  const checks = Object.fromEntries(REQUIRED_READINESS_CHECKS.map(key => [key, readiness.checks?.[key] ?? null]));
  const ready = allBlockers.length === 0 && readiness.ready === true;
  return {
    ready,
    verdict: ready ? "READY_FOR_OWNER_REVIEW" : "NOT_READY",
    checks,
    blockers: allBlockers,
    details: {
      ...readiness.details,
      inventory,
      artifacts: {
        status: statusRead.ok, readops: readopsRead.ok, github: githubRead.ok,
        runId: ready ? metadata[0]?.runId || null : null,
        sourceIdentity: ready ? metadata[0]?.sourceIdentity || null : null
      }
    }
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await evaluateArtifacts({ statusPath: args.status, readopsPath: args.readops, githubPath: args.github });
  process.stdout.write(JSON.stringify(result) + "\n");
  if (!result.ready) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stdout.write(JSON.stringify({ ready: false, verdict: "NOT_READY", checks: {}, blockers: ["readiness_tool_failed"], detail: String(error?.message || error).slice(0, 160) }) + "\n");
    process.exitCode = 1;
  });
}
