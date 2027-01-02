#!/usr/bin/env node
/**
 * Read-only self-healing diagnosis for a captured AX system-status document.
 *
 * This is a real, non-destructive operational task:
 *   - It reads one local JSON file. It makes no network call, writes no database row, changes no
 *     flag and executes no repair.
 *   - It turns observed subsystem facts into persistent-identity incidents, evidence-based
 *     diagnoses and complete repair proposals. A skipped or stale observation stays UNKNOWN.
 *   - The only side effect is stdout (optionally saved by the caller as an evidence artifact).
 *
 * Usage:
 *   node scripts/self-healing-diagnose.mjs --from <system-status.json>
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createMemoryIncidentRepository } from "../ax-incident-repository.mjs";
import { createIncidentService } from "../ax-recovery.mjs";
import { createSelfHealingService } from "../ax-self-healing.mjs";

function text(value, max = 240) {
  if (value === null || value === undefined) return null;
  const clean = String(value).replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, max) : null;
}

function safeRef(value, max = 200) {
  const clean = text(value, max);
  if (!clean) return null;
  return clean
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}/g, "[redacted]");
}

function refs(prefix, values) {
  return values.map(([name, value]) => safeRef(prefix + ":" + name + "=" + String(value))).filter(Boolean);
}

export async function diagnoseStatusDocument(status, { now = () => new Date().toISOString() } = {}) {
  const root = status && typeof status === "object" ? status : {};
  const components = root.components && typeof root.components === "object" ? root.components : root;
  const generatedAt = text(root.generatedAt, 40);
  const commit = text(root.commit, 80);
  const prefix = "status:" + (generatedAt || "unknown");
  let clockMs = Date.parse(generatedAt || "");
  if (!Number.isFinite(clockMs)) clockMs = Date.parse(now());
  const clock = () => new Date(clockMs).toISOString();

  const incidents = createIncidentService({ repository: createMemoryIncidentRepository(), now: clock });
  const service = createSelfHealingService({ incidents, now: clock, nowMs: () => clockMs });

  const observations = [];
  async function addObservation(input) {
    const result = await service.observe(input);
    observations.push({
      subsystem: input.subsystem,
      state: result.state,
      incidentId: result.incident?.id || null,
      created: result.created === true,
      reopened: result.reopened === true,
      diagnosis: result.diagnosis ? {
        category: result.diagnosis.category,
        observed: result.diagnosis.observed,
        reason: result.diagnosis.reason
      } : null,
      evidenceRefs: result.health?.evidenceRefs || []
    });
    return result;
  }

  const backend = components.backend || null;
  const backendState = text(backend?.state, 30);
  if (backendState === "healthy") {
    await addObservation({
      subsystem: "api",
      operation: "system_status",
      state: "HEALTHY",
      observedAt: generatedAt,
      evidence: { answered: true, state: backendState, commit },
      evidenceRefs: refs(prefix, [["backend.state", backendState], ["commit", commit], ["target", "/system/status"]])
    });
  } else if (backendState) {
    await addObservation({
      subsystem: "api",
      operation: "system_status",
      state: "FAILED",
      observedAt: generatedAt,
      failure: { code: "backend_" + backendState, message: text(backend?.detail) || "backend state is " + backendState },
      detail: text(backend?.detail) || "backend state is " + backendState,
      evidenceRefs: refs(prefix, [["backend.state", backendState]])
    });
  } else {
    await addObservation({ subsystem: "api", operation: "system_status", observed: false, observedAt: generatedAt });
  }

  const storage = components.storage || null;
  const storageState = text(storage?.state, 30);
  if (storageState === "ready" && storage?.durable === true) {
    await addObservation({
      subsystem: "database",
      operation: "storage_readiness",
      state: "HEALTHY",
      observedAt: generatedAt,
      evidence: { state: storageState, durable: true, adapter: text(storage?.adapter, 40) },
      evidenceRefs: refs(prefix, [["storage.state", storageState], ["storage.durable", storage.durable], ["storage.adapter", text(storage?.adapter, 40)]])
    });
  } else if (storageState) {
    await addObservation({
      subsystem: "database",
      operation: "storage_readiness",
      state: "FAILED",
      observedAt: generatedAt,
      failure: { code: "storage_" + storageState, message: text(storage?.detail) || "storage state is " + storageState },
      detail: text(storage?.detail) || "storage state is " + storageState,
      evidenceRefs: refs(prefix, [["storage.state", storageState], ["storage.durable", storage?.durable]])
    });
  } else {
    await addObservation({ subsystem: "database", operation: "storage_readiness", observed: false, observedAt: generatedAt });
  }

  const scheduler = components.scheduler || null;
  const schedulerState = text(scheduler?.state, 30);
  const schedulerCode = text(scheduler?.code, 80) || "scheduler_" + schedulerState;
  const schedulerEvidence = refs(prefix, [
    ["scheduler.state", schedulerState],
    ["scheduler.code", schedulerCode],
    ["scheduler.lastTickOutcome", scheduler?.lastTickOutcome],
    ["scheduler.lastTickFinishedAt", scheduler?.lastTickFinishedAt],
    ["scheduler.lastRunDurationMs", scheduler?.lastRunDurationMs],
    ["scheduler.maxTickDurationMs", scheduler?.maxTickDurationMs],
    ["scheduler.missedTicks", scheduler?.missedTicks],
    ["scheduler.overrunBlocked", scheduler?.overrunBlocked],
    ["scheduler.acknowledgementRequired", scheduler?.acknowledgementRequired]
  ]);
  if (schedulerState === "failed" || schedulerState === "degraded" || schedulerState === "stale") {
    await addObservation({
      subsystem: "scheduler",
      operation: "bounded_tick",
      state: schedulerState === "failed" ? "FAILED" : "DEGRADED",
      observedAt: generatedAt,
      failure: { code: schedulerCode, message: text(scheduler?.detail) || "scheduler state is " + schedulerState },
      detail: text(scheduler?.detail) || "scheduler state is " + schedulerState,
      evidenceRefs: schedulerEvidence
    });
  } else if (schedulerState === "healthy" && scheduler?.fresh === true && scheduler?.lastTickHealthy === true) {
    await addObservation({
      subsystem: "scheduler",
      operation: "bounded_tick",
      state: "HEALTHY",
      observedAt: generatedAt,
      evidence: { state: schedulerState, fresh: true, lastTickHealthy: true, lastTickOutcome: text(scheduler?.lastTickOutcome, 40) },
      evidenceRefs: refs(prefix, [["scheduler.state", schedulerState], ["scheduler.fresh", scheduler.fresh], ["scheduler.lastTickHealthy", scheduler.lastTickHealthy]])
    });
  } else {
    await addObservation({
      subsystem: "scheduler",
      operation: "bounded_tick",
      observed: false,
      observedAt: generatedAt,
      evidenceRefs: schedulerEvidence
    });
  }

  const recovery = components.recovery || null;
  const recoveryState = text(recovery?.state, 30);
  const recoveryCode = text(recovery?.lastRun?.code, 80) || text(recovery?.lastFailure?.code, 80) || "recovery_" + recoveryState;
  const recoveryEvidence = refs(prefix, [
    ["recovery.state", recoveryState],
    ["recovery.lastResult", recovery?.lastResult],
    ["recovery.lastRun.runId", recovery?.lastRun?.runId],
    ["recovery.lastRun.outcome", recovery?.lastRun?.outcome],
    ["recovery.lastRun.code", recovery?.lastRun?.code],
    ["recovery.lastRun.finishedAt", recovery?.lastRun?.finishedAt]
  ]);
  if (recoveryState === "failed" || recoveryState === "degraded" || recovery?.lastResult === "failed") {
    await addObservation({
      subsystem: "recovery",
      operation: "recovery_tick",
      state: recoveryState === "failed" ? "FAILED" : "DEGRADED",
      observedAt: generatedAt,
      failure: { code: recoveryCode, message: text(recovery?.detail) || "recovery state is " + (recoveryState || recovery?.lastResult) },
      detail: text(recovery?.detail) || "recovery state is " + (recoveryState || recovery?.lastResult),
      evidenceRefs: recoveryEvidence
    });
  } else if (recoveryState === "healthy" || recoveryState === "ok") {
    await addObservation({
      subsystem: "recovery",
      operation: "recovery_tick",
      state: "HEALTHY",
      observedAt: generatedAt,
      evidence: { state: recoveryState, lastResult: text(recovery?.lastResult, 40), mountedCount: Number(recovery?.mountedCount) || 0 },
      evidenceRefs: refs(prefix, [["recovery.state", recoveryState], ["recovery.lastResult", recovery?.lastResult]])
    });
  } else {
    await addObservation({
      subsystem: "recovery",
      operation: "recovery_tick",
      observed: false,
      observedAt: generatedAt,
      evidenceRefs: recoveryEvidence
    });
  }

  const device = components.device || null;
  const deviceState = text(device?.state, 30);
  if (deviceState === "healthy" || device?.recentlySeen === true) {
    await addObservation({
      subsystem: "device_bridge",
      operation: "device_checkin",
      state: "HEALTHY",
      observedAt: generatedAt,
      evidence: { state: deviceState, recentlySeen: true, paired: Number(device?.paired) || 0 },
      evidenceRefs: refs(prefix, [["device.state", deviceState], ["device.recentlySeen", device?.recentlySeen], ["device.lastSeenAt", device?.lastSeenAt]])
    });
  } else {
    // Stale or absent device evidence is unobserved. That is UNKNOWN, never a guessed failure and
    // never HEALTHY.
    await addObservation({
      subsystem: "device_bridge",
      operation: "device_checkin",
      observed: false,
      observedAt: generatedAt,
      evidenceRefs: refs(prefix, [["device.state", deviceState], ["device.recentlySeen", device?.recentlySeen], ["device.lastSeenAt", device?.lastSeenAt]])
    });
  }

  const workers = components.workers || null;
  const workerState = text(workers?.state, 30);
  await addObservation({
    subsystem: "nexus_worker",
    operation: "worker_readiness",
    observed: false,
    observedAt: generatedAt,
    evidenceRefs: refs(prefix, [
      ["workers.state", workerState],
      ["workers.running", workers?.counts?.running],
      ["workers.healthy", workers?.counts?.healthy],
      ["workers.registered", workers?.counts?.registered]
    ])
  });

  const listed = await incidents.list({ status: "open" });
  const diagnoses = [];
  const proposals = [];
  for (const incident of listed.incidents) {
    const diagnosed = await service.diagnose(incident.id);
    if (diagnosed.ok) {
      diagnoses.push({
        incidentId: incident.id,
        subsystem: diagnosed.diagnosis.subsystem,
        category: diagnosed.diagnosis.category,
        observed: diagnosed.diagnosis.observed,
        reason: diagnosed.diagnosis.reason,
        failedOperation: diagnosed.diagnosis.failedOperation,
        evidenceRefs: diagnosed.diagnosis.evidence.refs
      });
    }
    const proposed = await service.proposeRepair(incident.id);
    if (proposed.ok) {
      const p = proposed.proposal;
      proposals.push({
        proposalId: p.proposalId,
        incidentId: p.incidentId,
        diagnosis: p.diagnosis.category,
        intendedAction: p.intendedAction,
        risk: p.risk,
        permission: p.permission,
        requiresApproval: p.requiresApproval,
        autonomous: p.autonomous,
        expectedResult: p.expectedResult,
        timeoutMs: p.timeoutMs,
        maxAttempts: p.maxAttempts,
        rollback: p.rollback,
        estimatedCostUsd: p.estimatedCostUsd,
        status: p.status,
        executed: false
      });
    }
  }

  return {
    ok: true,
    dryRun: true,
    mode: "observe_diagnose_propose_only",
    source: {
      generatedAt,
      commit,
      secretsExposed: root.secretsExposed === true,
      target: "/system/status"
    },
    observations,
    health: service.health(),
    incidents: listed.incidents.map(incident => ({
      id: incident.id,
      fingerprint: incident.fingerprint,
      kind: incident.kind,
      subsystem: incident.subsystem,
      status: incident.status,
      occurrences: incident.occurrences,
      evidenceRefs: incident.evidenceRefs || []
    })),
    diagnoses,
    proposals,
    audit: service.auditHistory(),
    executedRepairs: 0,
    note: "No repair was executed and no live system was changed. Approval-required proposals remain proposed until the owner acts."
  };
}

const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  const args = process.argv.slice(2);
  const index = args.indexOf("--from");
  const file = index >= 0 ? args[index + 1] : null;
  if (!file) {
    console.error("usage: node scripts/self-healing-diagnose.mjs --from <system-status.json>");
    process.exit(2);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    console.error("::error::status_document_unreadable");
    process.exit(1);
  }
  const report = await diagnoseStatusDocument(parsed);
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}
