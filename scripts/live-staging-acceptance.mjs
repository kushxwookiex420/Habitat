#!/usr/bin/env node
/**
 * Live staging autonomy acceptance.
 *
 * This is the only acceptance command that talks to the deployed staging service. It is deliberately
 * read-only: every request is a GET, the staging host is pinned, and the production host is refused
 * before any request is built. It cannot deploy, migrate, tick the scheduler, enable recurring
 * execution, activate a provider, notify anyone or spend money.
 *
 * The point is to stop the project from claiming capabilities it has not demonstrated. Each
 * capability is classified from what the live service actually reported in this run:
 *
 *   VERIFIED_STAGING     live evidence observed AND the positive condition held
 *   DEGRADED             live evidence observed but the condition is stale/false, or the lane is off
 *   BLOCKED              the evidence could not be obtained, or an owner gate must be flipped first
 *   NOT_IMPLEMENTED      the deployed build reports no such subsystem at all
 *   VERIFIED_SIMULATED   proven only by the local suites (read from the acceptance matrix)
 *
 * A capability is never promoted to VERIFIED_STAGING because a module exists, a flag is on, or a
 * previous report said so. It is promoted only when this run saw the condition in the live response.
 *
 * Usage:
 *   node scripts/live-staging-acceptance.mjs
 *   node scripts/live-staging-acceptance.mjs --expected-commit <sha>
 *   node scripts/live-staging-acceptance.mjs --offline .scratch/mission-055/snapshot.json
 *
 * Exit codes: 0 report written · 2 staging unreachable · 3 refused target · 1 unexpected error.
 *
 * The credential is read from the environment only. It is never printed, never written to the report
 * and never placed on a command line.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const STAGING_HOST = "habitat-staging-e3ie.onrender.com";
export const PRODUCTION_HOSTS = ["habitat-1-szzd.onrender.com", "habitat-1.onrender.com"];

export const STATUS = {
  STAGING: "VERIFIED_STAGING",
  SIMULATED: "VERIFIED_SIMULATED",
  DEGRADED: "DEGRADED",
  BLOCKED: "BLOCKED",
  MISSING: "NOT_IMPLEMENTED"
};

export const REPORT_PATH = ".scratch/mission-055/live-acceptance.json";
const MATRIX_PATH = ".scratch/autonomy-completion/matrix.json";
const PACKAGE_PATH = ".scratch/staging-acceptance/report.json";
const DEFAULT_BASE = "https://" + STAGING_HOST;

/** Refuse anything that is not the staging host. Production is never a target of this script. */
export function resolveOrigin(raw) {
  let url;
  try {
    url = new URL(String(raw || DEFAULT_BASE).trim());
  } catch {
    return { ok: false, code: "invalid_base_url" };
  }
  if (url.protocol !== "https:") return { ok: false, code: "https_required" };
  if (PRODUCTION_HOSTS.includes(url.hostname)) return { ok: false, code: "refuses_production" };
  if (url.hostname !== STAGING_HOST) return { ok: false, code: "not_the_staging_host" };
  return { ok: true, origin: url.origin };
}

function credential(env) {
  const token = String(env.HABITAT_AX_COMMAND_TOKEN || env.AX_SCHEDULER_TOKEN || "").trim();
  return token || null;
}

async function getJson(origin, pathname, { token = null, timeoutMs = 90_000 } = {}) {
  const headers = { accept: "application/json", "cache-control": "no-store" };
  if (token) headers.authorization = "Bearer " + token;
  try {
    const response = await fetch(origin + pathname, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { unparseable: true, head: text.slice(0, 200) };
    }
    return { ok: true, status: response.status, body };
  } catch (error) {
    return { ok: false, code: error?.name === "TimeoutError" ? "timeout" : "network_error", detail: String(error?.message || error).slice(0, 200) };
  }
}

const component = (status, key) => status?.components?.[key] || null;

/**
/**
 * The snapshot written after a live read. /health is part of it because the artifact schema is
 * published there, not on /system/status.
 */
export function liveSnapshot({ origin = null, health = null, status = null, scheduler = null, schedulerAuth = "absent" } = {}) {
  return { origin: origin || null, health: health || null, status: status || null, scheduler: scheduler || null, schedulerAuth };
}

/** Rebuild a saved snapshot for --offline. Anything the save did not keep stays absent. */
export function snapshotFromSaved(saved = {}) {
  return {
    origin: saved.origin || null,
    health: saved.health || null,
    status: saved.status || null,
    scheduler: saved.scheduler || null,
    schedulerAuth: saved.schedulerAuth || "absent"
  };
}

/** Status first, health as the fallback. One source for the capability and the migration summary. */
export function artifactEvidence({ status = null, health = null } = {}) {
  return component(status, "artifacts")
    || health?.providerGateway?.artifacts
    || health?.artifacts
    || null;
}

export function artifactReadiness(artifacts) {
  const ready = Boolean(artifacts) && (artifacts.ready === true || artifacts.state === "ready" ||
    (artifacts.durable === "initialized" && artifacts.schema?.verified === true));
  return { ready, artifacts: artifacts || null };
}

/**
 * Map live facts onto one capability. Every branch states the evidence it used, so a reader can
 * check the claim instead of trusting the label.
 */
export function classifyCapability(id, { status, scheduler, schedulerAuth, health }) {
  const env = component(status, "environment");
  const live = {
    stagingIdentity: env
      ? {
          status: env.name === "staging" && env.marked === true && env.databaseGuardActive === true ? STATUS.STAGING : STATUS.DEGRADED,
          evidence: { environment: env.name, marked: env.marked, databaseGuardActive: env.databaseGuardActive },
          blocker: env.name === "staging" && env.databaseGuardActive === true ? null : "staging_identity_not_confirmed"
        }
      : { status: STATUS.BLOCKED, evidence: null, blocker: "system_status_unavailable" }
  };

  switch (id) {
    case "staging_identity":
      return live.stagingIdentity;

    case "deployment_commit": {
      const commit = typeof status?.commit === "string" ? status.commit : null;
      return commit
        ? { status: STATUS.STAGING, evidence: { commit, version: status.version || null, uptimeSeconds: status.uptimeSeconds ?? null }, blocker: null }
        : { status: STATUS.BLOCKED, evidence: null, blocker: "deployed_commit_not_reported" };
    }

    case "durable_task_store": {
      const storage = component(status, "storage");
      if (!storage) return { status: STATUS.MISSING, evidence: null, blocker: "storage_component_absent" };
      const ok = storage.state === "ready" && storage.durable === true && storage.adapter === "cloudflare-d1";
      return {
        status: ok ? STATUS.STAGING : STATUS.DEGRADED,
        evidence: { state: storage.state, adapter: storage.adapter, durable: storage.durable, taskRepositoryReady: storage.taskRepositoryReady },
        blocker: ok ? null : "durable_d1_store_not_reported_ready"
      };
    }

    case "migration_0031": {
      const gateway = component(status, "providerGateway");
      const schema = gateway?.schema || null;
      if (!schema) return { status: STATUS.MISSING, evidence: null, blocker: "provider_gateway_schema_absent" };
      const ok = schema.verified === true && schema.migration === "0031_ax_provider_executions";
      return {
        status: ok ? STATUS.STAGING : STATUS.DEGRADED,
        evidence: { migration: schema.migration, verified: schema.verified, missing: schema.missing || [] },
        blocker: ok ? null : "migration_0031_not_verified"
      };
    }

    case "migration_0032_artifacts": {
      // `/system/status` omits artifacts on this build, but `/health` publishes the durable store.
      // Reading only the status endpoint reported a deployed subsystem as absent.
      const artifacts = artifactEvidence({ status, health });
      if (!artifacts) {
        return {
          status: STATUS.BLOCKED,
          evidence: { deployedCommit: status?.commit || null },
          blocker: "deployed_build_reports_no_artifact_subsystem",
          ownerAction: "Merge and deploy the durable-artifact stack, then dispatch the manual 0032 staging migration."
        };
      }
      const ok = artifactReadiness(artifacts).ready;
      return {
        status: ok ? STATUS.STAGING : STATUS.DEGRADED,
        evidence: artifacts,
        blocker: ok ? null : "artifact_subsystem_present_but_not_ready"
      };
    }

    case "scheduler_readable": {
      const sc = component(status, "scheduler");
      if (!sc) return { status: STATUS.MISSING, evidence: null, blocker: "scheduler_component_absent" };
      return {
        status: sc.configured === true ? STATUS.STAGING : STATUS.BLOCKED,
        evidence: { configured: sc.configured, enabled: sc.enabled, tickIntervalMs: sc.tickIntervalMs },
        blocker: sc.configured === true ? null : "scheduler_not_configured"
      };
    }

    case "scheduler_freshness": {
      const sc = component(status, "scheduler");
      if (!sc) return { status: STATUS.MISSING, evidence: null, blocker: "scheduler_component_absent" };
      const ok = sc.fresh === true && sc.serviceState === "healthy";
      return {
        status: ok ? STATUS.STAGING : STATUS.DEGRADED,
        evidence: {
          fresh: sc.fresh,
          state: sc.state,
          serviceState: sc.serviceState,
          lastRunAt: sc.lastRunAt,
          ageMs: sc.ageMs ?? null,
          missedTicks: sc.missedTicks ?? null,
          tickCount: sc.tickCount ?? null,
          failures: sc.failures ?? null
        },
        blocker: ok ? null : "scheduler_tick_is_stale"
      };
    }

    case "scheduler_executor_gate": {
      const sc = component(status, "scheduler");
      if (!sc) return { status: STATUS.MISSING, evidence: null, blocker: "scheduler_component_absent" };
      return {
        status: sc.executorEnabled === true ? STATUS.STAGING : STATUS.BLOCKED,
        evidence: { executorEnabled: sc.executorEnabled, detail: sc.executorDetail || null },
        blocker: sc.executorEnabled === true ? null : "executor_gate_off"
      };
    }

    case "mission_queue": {
      const missions = component(status, "missions");
      if (!missions) return { status: STATUS.MISSING, evidence: null, blocker: "missions_component_absent" };
      return {
        status: missions.initialized === true ? STATUS.STAGING : STATUS.DEGRADED,
        evidence: { enabled: missions.enabled, initialized: missions.initialized, counts: missions.counts || null, migration: missions.migration || null },
        blocker: missions.initialized === true ? null : "mission_store_not_initialized"
      };
    }

    case "mission_execution": {
      const missions = component(status, "missions");
      const byStatus = missions?.counts?.byStatus || {};
      const done = Number(byStatus.completed || 0) + Number(byStatus.done || 0);
      if (!missions) return { status: STATUS.MISSING, evidence: null, blocker: "missions_component_absent" };
      if (done > 0) {
        return { status: STATUS.STAGING, evidence: { byStatus, completed: done }, blocker: null };
      }
      return {
        status: STATUS.BLOCKED,
        evidence: { byStatus, completed: 0 },
        blocker: "no_mission_has_reached_completion_on_staging",
        ownerAction: "Submit one bounded read-only objective and run one owner-dispatched staging tick; then rerun this command."
      };
    }

    case "workforce": {
      const workforce = component(status, "workforce");
      if (!workforce) return { status: STATUS.MISSING, evidence: null, blocker: "workforce_component_absent" };
      return {
        status: workforce.initialized === true ? STATUS.STAGING : STATUS.DEGRADED,
        evidence: { initialized: workforce.initialized, counts: workforce.counts || null, migration: workforce.migration || null },
        blocker: workforce.initialized === true ? null : "workforce_not_initialized"
      };
    }

    case "independent_verification": {
      const workforce = component(status, "workforce");
      const verified = Number(workforce?.counts?.verified || 0);
      if (!workforce) return { status: STATUS.MISSING, evidence: null, blocker: "workforce_component_absent" };
      if (verified > 0) return { status: STATUS.STAGING, evidence: { verified }, blocker: null };
      return {
        status: STATUS.BLOCKED,
        evidence: { verified: 0, results: workforce.counts?.results ?? null },
        blocker: "no_independently_verified_result_on_staging"
      };
    }

    case "restart_recovery": {
      const recovery = component(status, "recovery");
      if (!recovery) return { status: STATUS.MISSING, evidence: null, blocker: "recovery_component_absent" };
      const last = recovery.lastRun || null;
      const ok = recovery.state === "fresh" && last?.outcome === "ok";
      return {
        status: ok ? STATUS.STAGING : STATUS.DEGRADED,
        evidence: {
          state: recovery.state,
          fresh: recovery.fresh === true,
          lastRunAt: recovery.lastSuccessfulRunAt || last?.finishedAt || null,
          lastOutcome: last?.outcome ?? null,
          counters: last?.counters || null
        },
        blocker: ok ? null : "recovery_run_is_stale"
      };
    }

    case "failure_retry": {
      const sc = component(status, "scheduler");
      const workforce = component(status, "workforce");
      const failures = Number(sc?.failures || 0);
      const failedResults = Number(workforce?.counts?.failed || 0);
      if (!sc && !workforce) return { status: STATUS.MISSING, evidence: null, blocker: "no_failure_surface_reported" };
      if (failures > 0 || failedResults > 0) {
        return { status: STATUS.STAGING, evidence: { schedulerFailures: failures, failedResults }, blocker: null };
      }
      return {
        status: STATUS.BLOCKED,
        evidence: { schedulerFailures: failures, failedResults },
        blocker: "no_failure_path_has_been_exercised_on_staging",
        ownerAction: "Run one deliberate failing staging task through the guarded tick, then reread this report."
      };
    }

    case "owner_notifications": {
      const notifications = component(status, "notifications");
      if (notifications) {
        const delivered = notifications.lastDelivery?.ok === true;
        return {
          status: delivered ? STATUS.STAGING : STATUS.DEGRADED,
          evidence: { state: notifications.state ?? null, lastDelivery: notifications.lastDelivery || null },
          blocker: delivered ? null : "notification_ledger_present_without_a_confirmed_delivery"
        };
      }
      if (schedulerAuth === "rejected") {
        return {
          status: STATUS.BLOCKED,
          evidence: { schedulerRoute: "401 invalid_token" },
          blocker: "no_valid_staging_credential_for_the_exception_ledger",
          ownerAction: "Provide a staging Ax/scheduler credential to this runner (environment only), or dispatch the owner-gated notification acceptance workflow."
        };
      }
      if (schedulerAuth === "absent") {
        return {
          status: STATUS.BLOCKED,
          evidence: { schedulerRoute: "not_attempted" },
          blocker: "no_staging_credential_available",
          ownerAction: "Set HABITAT_AX_COMMAND_TOKEN for the staging service in the runner environment."
        };
      }
      return {
        status: STATUS.BLOCKED,
        evidence: { schedulerRoute: schedulerAuth, scheduler: scheduler || null },
        blocker: "notification_delivery_not_observed_in_this_run"
      };
    }

    case "provider_adapters": {
      const gateway = component(status, "providerGateway");
      if (!gateway) return { status: STATUS.MISSING, evidence: null, blocker: "provider_gateway_absent" };
      const count = Number(gateway.providers?.count || 0);
      const enabled = gateway.executionEnabled === true;
      return {
        status: count > 0 && enabled ? STATUS.STAGING : STATUS.BLOCKED,
        evidence: {
          providers: count,
          executionEnabled: enabled,
          verifier: gateway.verifier || null,
          gate: gateway.executionGate || null
        },
        blocker: count > 0 ? (enabled ? null : "provider_execution_gate_off") : "no_provider_configured",
        ownerAction: count > 0 ? null : "Configure a free provider adapter and approve its execution gate when the owner is ready."
      };
    }

    case "device_bridge": {
      const device = component(status, "device");
      if (!device) return { status: STATUS.MISSING, evidence: null, blocker: "device_component_absent" };
      const deviceState = String(device.state || "").toLowerCase();
      const inactiveStates = new Set(["", "offline", "stale", "paired_offline", "unpaired", "disconnected", "unknown"]);
      const current = device.recentlySeen === true && !inactiveStates.has(deviceState);
      return {
        status: current ? STATUS.STAGING : STATUS.DEGRADED,
        evidence: {
          state: device.state ?? null,
          recentlySeen: device.recentlySeen ?? null,
          ageSeconds: device.ageSeconds ?? device.lastSeenAgeSeconds ?? null
        },
        blocker: current ? null
          : deviceState === "stale" ? "paired_device_is_stale"
            : deviceState === "unpaired" ? "no_paired_device"
              : "paired_device_is_offline"
      };
    }

    case "status_redaction": {
      if (!status) return { status: STATUS.BLOCKED, evidence: null, blocker: "system_status_unavailable" };
      return {
        status: status.secretsExposed === false ? STATUS.STAGING : STATUS.DEGRADED,
        evidence: { secretsExposed: status.secretsExposed ?? null },
        blocker: status.secretsExposed === false ? null : "status_did_not_assert_redaction"
      };
    }

    case "production_isolation":
      return {
        status: STATUS.STAGING,
        evidence: { productionHostsContacted: 0, refusedTargets: PRODUCTION_HOSTS },
        blocker: null
      };

    default:
      return { status: STATUS.MISSING, evidence: null, blocker: "unknown_capability" };
  }
}

export const CAPABILITY_IDS = [
  "staging_identity",
  "deployment_commit",
  "durable_task_store",
  "migration_0031",
  "migration_0032_artifacts",
  "scheduler_readable",
  "scheduler_freshness",
  "scheduler_executor_gate",
  "mission_queue",
  "mission_execution",
  "workforce",
  "independent_verification",
  "restart_recovery",
  "failure_retry",
  "owner_notifications",
  "provider_adapters",
  "device_bridge",
  "status_redaction",
  "production_isolation"
];

const LABELS = {
  staging_identity: "Staging identity and production-database guard",
  deployment_commit: "Deployed commit is reported",
  durable_task_store: "Durable D1 task store",
  migration_0031: "Migration 0031 provider executions",
  migration_0032_artifacts: "Migration 0032 durable artifacts",
  scheduler_readable: "AX scheduler contract readable",
  scheduler_freshness: "Scheduler tick is current",
  scheduler_executor_gate: "Executor gate state",
  mission_queue: "Durable mission queue",
  mission_execution: "Mission reached completion",
  workforce: "Workforce initialized",
  independent_verification: "Independent verification result",
  restart_recovery: "Restart/recovery run",
  failure_retry: "Failure and retry path exercised",
  owner_notifications: "Owner exception notifications",
  provider_adapters: "Provider adapters configured",
  device_bridge: "Device bridge availability",
  status_redaction: "Status redaction assertion",
  production_isolation: "Production isolation"
};

export function buildReport({ snapshot, gitSha, expectedCommit, now, simulated = null, packageReport = null }) {
  const { status, scheduler, schedulerAuth } = snapshot;
  const capabilities = CAPABILITY_IDS.map((id) => {
    const verdict = classifyCapability(id, snapshot);
    return {
      id,
      label: LABELS[id],
      status: verdict.status,
      evidence: verdict.evidence ?? null,
      blocker: verdict.blocker ?? null,
      ...(verdict.ownerAction ? { ownerAction: verdict.ownerAction } : {})
    };
  });

  const summary = {};
  for (const bucket of Object.values(STATUS)) summary[bucket] = 0;
  for (const capability of capabilities) summary[capability.status] += 1;

  const env = component(status, "environment");
  const deploymentMatches = expectedCommit && status?.commit ? status.commit === expectedCommit : null;
  const blockers = capabilities
    .filter((capability) => capability.status === STATUS.BLOCKED || capability.status === STATUS.DEGRADED)
    .map((capability) => ({ id: capability.id, status: capability.status, blocker: capability.blocker }));

  return {
    at: now,
    command: "node scripts/live-staging-acceptance.mjs",
    gitSha,
    expectedCommit: expectedCommit || null,
    staging: {
      url: snapshot.origin || null,
      reachable: Boolean(status),
      commit: status?.commit || null,
      version: status?.version || null,
      environment: env || null,
      generatedAt: status?.generatedAt || null,
      deploymentMatchesExpected: deploymentMatches
    },
    database: {
      classification: env?.name === "staging" && env?.marked === true && env?.databaseGuardActive === true ? "nonproduction_staging" : "unconfirmed",
      adapter: component(status, "storage")?.adapter || null,
      durable: component(status, "storage")?.durable ?? null
    },
    migrations: {
      "0031": component(status, "providerGateway")?.schema || null,
      "0032": (() => {
        const evidence = artifactReadiness(artifactEvidence({ status, health: snapshot.health }));
        return evidence.artifacts ? { ...evidence.artifacts, ready: evidence.ready } : null;
      })()
    },
    evidence: {
      durableWriteRead: capabilities.find((c) => c.id === "durable_task_store")?.evidence || null,
      schedulerExecution: capabilities.find((c) => c.id === "scheduler_freshness")?.evidence || null,
      missionExecution: capabilities.find((c) => c.id === "mission_execution")?.evidence || null,
      independentVerification: capabilities.find((c) => c.id === "independent_verification")?.evidence || null,
      restartRecovery: capabilities.find((c) => c.id === "restart_recovery")?.evidence || null,
      failureRetry: capabilities.find((c) => c.id === "failure_retry")?.evidence || null,
      notifications: capabilities.find((c) => c.id === "owner_notifications")?.evidence || null
    },
    production: {
      touched: false,
      requestsToProductionHosts: 0,
      note: "This command refuses every non-staging host before a request is built."
    },
    simulated,
    packageReport,
    capabilities,
    summary,
    blockers,
    ownerActions: capabilities.filter((c) => c.ownerAction).map((c) => ({ id: c.id, action: c.ownerAction }))
  };
}

function parseArgs(argv) {
  const args = { expectedCommit: null, out: REPORT_PATH, offline: null, timeoutMs: 90_000, base: process.env.STAGING_BASE_URL || DEFAULT_BASE };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === "--expected-commit") args.expectedCommit = argv[++index] || null;
    else if (item === "--out") args.out = argv[++index] || REPORT_PATH;
    else if (item === "--offline") args.offline = argv[++index] || null;
    else if (item === "--timeout") args.timeoutMs = Math.max(10_000, Number(argv[++index]) || 90_000);
    else if (item === "--base") args.base = argv[++index] || args.base;
    else if (item === "--help" || item === "-h") args.help = true;
  }
  return args;
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(path.resolve(process.cwd(), file), "utf8"));
  } catch {
    return null;
  }
}

function simulatedSummary(matrix) {
  if (!matrix || !Array.isArray(matrix.capabilities)) return null;
  const counts = {};
  for (const capability of matrix.capabilities) {
    const state = capability.live || capability.status || "UNKNOWN";
    counts[state] = (counts[state] || 0) + 1;
  }
  return { source: MATRIX_PATH, capabilityCount: matrix.capabilities.length, counts };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log("node scripts/live-staging-acceptance.mjs [--expected-commit <sha>] [--offline <snapshot.json>] [--timeout ms] [--out path]");
    return 0;
  }

  let snapshot;
  if (args.offline) {
    const saved = await readJson(args.offline);
    if (!saved || !("status" in saved)) {
      console.error("refused: the offline file is not a staging snapshot (expected a { status } object)");
      return 3;
    }
    snapshot = snapshotFromSaved(saved);
  } else {
    const target = resolveOrigin(args.base);
    if (!target.ok) {
      console.error("refused: " + target.code);
      return 3;
    }
    const token = credential(env);
    const health = await getJson(target.origin, "/health", { timeoutMs: args.timeoutMs });
    const status = await getJson(target.origin, "/system/status", { token, timeoutMs: args.timeoutMs });
    if (!status.ok || (status.status !== 200 && !status.body)) {
      console.error("staging unreachable: " + (status.code || "http_" + status.status));
      return 2;
    }
    let scheduler = null;
    let schedulerAuth = "absent";
    if (token) {
      const tickStatus = await getJson(target.origin, "/ax/command/scheduler/status", { token, timeoutMs: args.timeoutMs });
      if (tickStatus.status === 200) {
        scheduler = tickStatus.body;
        schedulerAuth = "accepted";
      } else if (tickStatus.status === 401 || tickStatus.status === 403) {
        schedulerAuth = "rejected";
      } else {
        schedulerAuth = "http_" + (tickStatus.status || "error");
      }
    }
    snapshot = liveSnapshot({
      origin: target.origin,
      health: health.ok ? health.body : null,
      status: status.body,
      scheduler,
      schedulerAuth
    });
    // Replayable evidence. The credential is not part of the snapshot, so this file is safe to keep.
    const snapshotPath = path.join(process.cwd(), ".scratch", "mission-055", "snapshot.json");
    await mkdir(path.dirname(snapshotPath), { recursive: true });
    await writeFile(snapshotPath, JSON.stringify({ ...snapshot, capturedAt: new Date().toISOString() }, null, 2) + "\n", "utf8");
  }

  const matrix = await readJson(MATRIX_PATH);
  const report = buildReport({
    snapshot,
    gitSha: env.HABITAT_COMMIT || null,
    expectedCommit: args.expectedCommit,
    now: new Date().toISOString(),
    simulated: simulatedSummary(matrix),
    packageReport: await readJson(PACKAGE_PATH)
  });

  const outPath = path.resolve(process.cwd(), args.out);
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");

  console.log("staging: " + (report.staging.url || "offline") + " · commit " + (report.staging.commit || "unknown"));
  console.log("database: " + report.database.classification + " · production touched: no");
  console.log(
    "VERIFIED_STAGING " + report.summary[STATUS.STAGING] +
      " · DEGRADED " + report.summary[STATUS.DEGRADED] +
      " · BLOCKED " + report.summary[STATUS.BLOCKED] +
      " · NOT_IMPLEMENTED " + report.summary[STATUS.MISSING]
  );
  for (const capability of report.capabilities) {
    if (capability.status !== STATUS.STAGING) console.log("  " + capability.status + "  " + capability.id + (capability.blocker ? " — " + capability.blocker : ""));
  }
  console.log("report: " + args.out);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  process.exitCode = await main();
}
