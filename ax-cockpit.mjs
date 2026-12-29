/**
 * Owner cockpit payload composition.
 *
 * This module is pure: it performs no I/O, reads no environment variable and never invents a value.
 * Every field is copied from an input that some other module already owns — the system status
 * collector, the execution-control plane, the bounded scheduler, the task queue and the audit log.
 * An input that is missing stays null ("unknown"), so an unconfigured or unavailable subsystem can
 * never render as healthy.
 *
 * The cockpit therefore has exactly one source of truth per concept, and a second implementation of
 * task, approval or scheduler state is impossible by construction.
 */

import { diagnoseStagingStatus, summarizeAutonomyProofEvidence } from "./ax-autonomy-proof.mjs";

export const COCKPIT_VERSION = 1;

const TASK_COUNT_KEYS = Object.freeze(["total", "queued", "claimed", "running", "completed", "failed", "blocked", "other"]);

function objectOrNull(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function copyList(value, limit = 25) {
  return Array.isArray(value) ? value.slice(0, Math.max(0, limit)) : [];
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function stringOrNull(value, max = 200) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, " ").trim().slice(0, max);
  return text || null;
}

function summarizeLocalTests(value) {
  const model = objectOrNull(value);
  if (!model) {
    return {
      status: "unknown",
      generatedAt: null, passed: null, failed: null, scope: null, evidenceRef: null,
      note: "No local test health file was supplied. The live cockpit does not run tests."
    };
  }
  if (model.__unreadable === true) {
    return {
      status: "unavailable",
      generatedAt: null, passed: null, failed: null, scope: null, evidenceRef: null,
      note: "The configured local test health file could not be read."
    };
  }
  const passed = numberOrNull(model.passed);
  const failed = numberOrNull(model.failed);
  return {
    status: stringOrNull(model.status, 40) || (failed === 0 && passed !== null && passed > 0 ? "passed" : "unknown"),
    generatedAt: stringOrNull(model.generatedAt, 60),
    passed,
    failed,
    scope: stringOrNull(model.scope, 200),
    evidenceRef: stringOrNull(model.evidenceRef, 300),
    note: stringOrNull(model.note, 300) || "Supplied local verification record; it is separate from live staging health."
  };
}

function summarizeProviderGateway(value) {
  const model = objectOrNull(value);
  if (!model) return { available: false, note: "No provider gateway status was supplied." };
  const verifier = objectOrNull(model.verifier);
  const gateway = objectOrNull(model.gateway);
  const counts = objectOrNull(model.counts);
  return {
    available: true,
    executionEnabled: typeof model.executionEnabled === "boolean" ? model.executionEnabled : null,
    readyForDispatch: typeof model.readyForDispatch === "boolean" ? model.readyForDispatch : null,
    durable: stringOrNull(model.durable, 40),
    providersCount: numberOrNull(model.providers?.count),
    activeExecutions: numberOrNull(model.activeExecutions),
    counts: counts ? { total: numberOrNull(counts.total), verified: numberOrNull(counts.verified) } : null,
    reasons: copyList(model.reasons, 10).map((item) => stringOrNull(item, 120)).filter(Boolean),
    verifier: verifier ? {
      mode: stringOrNull(verifier.mode, 80),
      verifierId: stringOrNull(verifier.verifierId, 120),
      ready: typeof verifier.ready === "boolean" ? verifier.ready : null,
      durable: typeof verifier.durable === "boolean" ? verifier.durable : null
    } : null,
    gatewayOk: typeof gateway?.ok === "boolean" ? gateway.ok : null,
    gatewayExecutionEnabled: typeof gateway?.executionEnabled === "boolean" ? gateway.executionEnabled : null
  };
}

function summarizeIncomeReport(value) {
  const report = objectOrNull(value);
  if (!report) return null;
  if (report.__unreadable === true) {
    return { available: false, note: "The configured income report could not be read." };
  }
  const dashboard = objectOrNull(report.dashboard) || {};
  const sales = objectOrNull(dashboard.actualSales) || {};
  const estimate = objectOrNull(dashboard.estimatedOpportunity) || {};
  const issues = copyList(report.issues, 50);
  const pending = copyList(dashboard.pendingOwnerApprovals, 20).map((item) => ({
    id: stringOrNull(item?.id, 160),
    title: stringOrNull(item?.title, 200),
    reason: stringOrNull(item?.reason, 300),
    kind: stringOrNull(item?.kind, 80)
  }));
  return {
    available: true,
    generatedAt: stringOrNull(report.generatedAt, 60),
    cycleId: stringOrNull(report.cycleId, 80),
    actualSales: {
      status: stringOrNull(sales.status, 60) || "unknown",
      verified: sales.verified === true,
      orders: numberOrNull(sales.orders),
      grossSalesCents: numberOrNull(sales.grossSalesCents),
      contributionProfitCents: numberOrNull(sales.contributionProfitCents),
      trafficVerified: sales.trafficVerified === true,
      note: stringOrNull(sales.note, 300)
    },
    verifiedEconomicsEligibleCount: numberOrNull(estimate.verifiedEconomicsEligibleCount),
    bookkeepingCandidateCount: numberOrNull(estimate.bookkeepingCandidateCount),
    researchOpportunities: copyList(report.catalogAudit?.researchCandidates, 5).map((candidate) => ({
      handle: stringOrNull(candidate?.handle, 200),
      title: stringOrNull(candidate?.title, 200),
      sellingPriceCents: numberOrNull(candidate?.sellingPriceCents),
      bookkeepingSpreadCents: numberOrNull(candidate?.bookkeepingSpreadCents),
      researchPriorityScore: numberOrNull(candidate?.researchPriorityScore),
      label: "BOOKKEEPING_SPREAD_UNVERIFIED"
    })),
    proposal: report.proposal ? {
      handle: stringOrNull(report.proposal.handle, 200),
      status: stringOrNull(report.proposal.status, 60),
      verifiedEconomics: report.proposal.verifiedEconomics?.verified === true,
      readyForOwnerApproval: report.tests?.readyForOwnerApproval === true
    } : null,
    pendingOwnerApprovals: pending,
    blockedOrFailedWork: issues
      .filter((issue) => issue?.ownerApprovalRequired === true || issue?.severity === "high")
      .slice(0, 12)
      .map((issue) => ({
        id: stringOrNull(issue?.id, 160),
        kind: stringOrNull(issue?.kind, 80),
        severity: stringOrNull(issue?.severity, 30),
        title: stringOrNull(issue?.title, 200),
        ownerApprovalRequired: issue?.ownerApprovalRequired === true
      }))
  };
}

function summarizeLastAutonomousTask(value) {
  const task = objectOrNull(value);
  if (!task) {
    return { observed: false, note: "No completed task was reported by the task store." };
  }
  return {
    observed: true,
    id: stringOrNull(task.id, 160),
    title: stringOrNull(task.title, 200),
    status: stringOrNull(task.status, 40),
    adapter: stringOrNull(task.adapter, 80),
    at: stringOrNull(task.completedAt || task.updatedAt || task.createdAt, 60),
    verified: typeof task.verified === "boolean" ? task.verified : null
  };
}

function summarizeBusinessPerformance(report) {
  const sales = report?.available ? report.actualSales || null : null;
  if (!sales) {
    return {
      observed: false,
      verified: false,
      orders: null,
      grossSalesCents: null,
      contributionProfitCents: null,
      trafficVerified: false,
      verifiedEconomicsEligibleCount: null,
      note: "No verified DropPilot business performance is available; missing sales are unknown, not zero."
    };
  }
  return {
    observed: true,
    verified: sales.verified === true,
    orders: sales.verified === true ? numberOrNull(sales.orders) : null,
    grossSalesCents: sales.verified === true ? numberOrNull(sales.grossSalesCents) : null,
    contributionProfitCents: sales.verified === true ? numberOrNull(sales.contributionProfitCents) : null,
    trafficVerified: sales.trafficVerified === true,
    verifiedEconomicsEligibleCount: numberOrNull(report.verifiedEconomicsEligibleCount),
    note: sales.note || (sales.verified === true
      ? "Copied from the verified DropPilot income report."
      : "Sales are not verified; reported values stay unknown until verified.")
  };
}

function buildOperations({
  status, schedule, controls, queue, approvals, exceptions, failures,
  providerGateway, localTests, income, lastAutonomousTask, autonomyProof
}) {
  const components = objectOrNull(status?.components) || {};
  const environment = objectOrNull(components.environment);
  const backendState = objectOrNull(components.backend)?.state ?? null;
  const schedulerState = objectOrNull(schedule)?.state ?? objectOrNull(components.scheduler)?.state ?? null;
  const recoveryState = objectOrNull(components.recovery)?.state ?? null;
  const staging = environment?.name === "staging" ? true : environment?.name ? false : null;
  const gateway = summarizeProviderGateway(providerGateway);
  const report = summarizeIncomeReport(income);
  const cockpitApprovals = Array.isArray(approvals?.pending) ? approvals.pending.length : numberOrNull(approvals?.count);
  const incomeApprovals = report?.available ? report.pendingOwnerApprovals.length : null;
  const diagnosisInput = status ? {
    ...status,
    components: {
      ...components,
      ...(schedule ? { scheduler: schedule } : {}),
      ...(providerGateway ? { providerGateway } : {})
    }
  } : null;
  // The bridge status is assembled from sections, so missing sections stay unknown instead of
  // becoming invented blockers. Each observed section still contributes its real blocker.
  const diagnosis = diagnosisInput
    ? diagnoseStagingStatus(diagnosisInput, { requireStaging: false, includeMissing: false })
    : { ok: false, code: "status_unavailable" };
  const observedBlockers = diagnosis.ok === true ? diagnosis.blockers : null;
  const approvalItems = [];
  if (numberOrNull(cockpitApprovals) > 0) approvalItems.push("cockpit_pending_approvals");
  if (numberOrNull(incomeApprovals) > 0) approvalItems.push("droppilot_pending_approvals");
  if (schedule?.acknowledgementRequired === true || components.scheduler?.acknowledgementRequired === true) {
    approvalItems.push("scheduler_overrun_acknowledgement");
  }
  if (observedBlockers && observedBlockers.includes("provider_execution_disabled")) approvalItems.push("provider_execution_review");
  const blocking = copyList(exceptions, 10).map((item) => ({
    source: "exceptions",
    label: stringOrNull(item?.kind || item?.title || item?.code, 160)
  })).concat(copyList(failures, 10).map((item) => ({
    source: "failures",
    label: stringOrNull(item?.kind || item?.title || item?.code || item?.taskId, 160)
  }))).concat((report?.blockedOrFailedWork || []).map((item) => ({
    source: "droppilot",
    label: item.title,
    ownerApprovalRequired: item.ownerApprovalRequired
  }))).slice(0, 20);
  return {
    liveStagingHealth: {
      environment: stringOrNull(environment?.name, 40),
      isStaging: staging,
      backendState,
      schedulerState,
      recoveryState,
      state: !status || !environment?.name
        ? "unknown"
        : staging === true
          ? (backendState === "healthy" && schedulerState === "healthy" && ["observed", "healthy"].includes(recoveryState) ? "healthy" : "degraded_or_unverified")
          : "non_staging_unverified",
      note: "Read from the live process status and scheduler/recovery inputs. Never copied from local tests."
    },
    localTestHealth: summarizeLocalTests(localTests),
    agentExecutionHealth: {
      available: gateway.available,
      executionEnabled: gateway.executionEnabled,
      readyForDispatch: gateway.readyForDispatch,
      providersCount: gateway.providersCount,
      activeExecutions: gateway.activeExecutions,
      counts: gateway.counts,
      reasons: gateway.reasons,
      controlState: stringOrNull(controls?.state, 40),
      queue: objectOrNull(queue) ? {
        eligible: numberOrNull(queue.eligible), blocked: numberOrNull(queue.blocked), stale: typeof queue.stale === "boolean" ? queue.stale : null
      } : null
    },
    verifierHealth: gateway.verifier || { ready: null, note: "No verifier status was supplied." },
    queueAndSchedulerHealth: {
      schedulerEnabled: typeof schedule?.enabled === "boolean" ? schedule.enabled : null,
      schedulerState,
      stale: typeof schedule?.stale === "boolean" ? schedule.stale : null,
      missedTicks: numberOrNull(schedule?.missedTicks),
      queue: objectOrNull(queue) ? {
        eligible: numberOrNull(queue.eligible), blocked: numberOrNull(queue.blocked), stale: typeof queue.stale === "boolean" ? queue.stale : null
      } : null,
      taskBlocked: numberOrNull(components.tasks?.blocked)
    },
    recoveryState: { state: recoveryState, lastSuccessfulRunAt: objectOrNull(components.recovery)?.lastSuccessfulRunAt ?? null },
    pendingOwnerApprovals: {
      cockpit: cockpitApprovals,
      droppilot: incomeApprovals,
      total: cockpitApprovals !== null || incomeApprovals !== null
        ? (cockpitApprovals || 0) + (incomeApprovals || 0)
        : null
    },
    dropPilot: report,
    businessPerformance: summarizeBusinessPerformance(report),
    diagnoses: {
      observed: diagnosis.ok === true,
      healthy: diagnosis.ok === true ? diagnosis.healthy : null,
      incomplete: diagnosis.ok === true ? diagnosis.diagnosis.health.incomplete === true : null,
      missing: diagnosis.ok === true ? (diagnosis.diagnosis.health.missing || []).slice(0, 10) : null,
      blockers: observedBlockers ? observedBlockers.slice(0, 25) : null,
      note: diagnosis.ok === true
        ? "Derived from the live status sections; each blocker names an observed condition and missing sections stay unknown."
        : "No status document was supplied; diagnoses are unknown."
    },
    repairs: {
      recoveryState,
      lastRecoveryResult: stringOrNull(components.recovery?.lastResult, 60),
      lastRecoveryAt: stringOrNull(components.recovery?.lastRun?.finishedAt || components.recovery?.lastRun?.startedAt, 60),
      lastSuccessfulRecoveryAt: stringOrNull(components.recovery?.lastSuccessfulRunAt, 60),
      deliveryRecovery: summarizeDeliveryRecovery(objectOrNull(components.missions)?.deliveryRecovery)
    },
    autonomyProof: summarizeAutonomyProofEvidence(autonomyProof),
    approvalRequirements: {
      count: approvalItems.length,
      items: approvalItems
    },
    failedOrBlockedWork: {
      count: blocking.length,
      items: blocking
    },
    lastSuccessfulAutonomousTask: summarizeLastAutonomousTask(lastAutonomousTask)
  };
}

/**
 * Copy the status collector's task counts without re-deriving them. `null` means "not reported",
 * which is different from zero and must stay distinguishable in the UI.
 */
export function summarizeTaskCounts(components = null) {
  const tasks = objectOrNull(objectOrNull(components)?.tasks);
  if (!tasks) return null;
  const out = {};
  for (const key of TASK_COUNT_KEYS) out[key] = numberOrNull(tasks[key]);
  return out;
}

/**
 * Copy the mission runtime's last delivery reconciliation. It is a bounded summary, never re-derived,
 * and `null` means "no pass observed" rather than "clear".
 */
export function summarizeDeliveryRecovery(value) {
  const model = objectOrNull(value);
  if (!model) return null;
  return {
    state: model.state ?? null,
    at: model.at ?? null,
    scanned: numberOrNull(model.scanned),
    advanced: numberOrNull(model.advanced),
    failedMissions: numberOrNull(model.failedMissions),
    deferred: numberOrNull(model.deferred),
    findings: copyList(model.findings, 10)
  };
}

function summarizeAutonomy(value) {
  const model = objectOrNull(value);
  if (!model) return null;
  return {
    version: numberOrNull(model.version),
    generatedAt: model.generatedAt ?? null,
    overall: model.overall ?? null,
    // Only the model's own booleans are copied. The cockpit never re-derives operational state.
    operational: model.operational === true,
    verified: model.verified === true,
    ownerActionRequired: model.ownerActionRequired === true,
    blockers: copyList(model.blockers, 25),
    subsystems: copyList(model.subsystems, 25).map(item => ({
      id: item?.id ?? null,
      label: item?.label ?? null,
      state: item?.state ?? null,
      operational: item?.operational === true,
      configured: item?.configured === true,
      mounted: item?.mounted === true,
      running: item?.running === true,
      requiresOwner: item?.requiresOwner === true,
      reason: item?.reason ?? null,
      evidence: objectOrNull(item?.evidence),
      verification: item?.verification
        ? { verifierId: item.verification.verifierId ?? null, evidenceDigest: item.verification.evidenceDigest ?? null }
        : null
    })),
    loop: objectOrNull(model.loop)
  };
}

function coreFrom(status) {
  const components = objectOrNull(status?.components) || {};
  return {
    // These are the collector's own words. `unknown` is used only when the collector did not report
    // the section at all, never as a substitute for a reported failure.
    backend: objectOrNull(components.backend)?.state ?? null,
    brain: objectOrNull(components.brain)?.state ?? null,
    nexus: objectOrNull(objectOrNull(components.workers)?.execution) ?? null,
    environment: objectOrNull(components.environment) ?? null
  };
}

/**
 * Build the single cockpit payload.
 *
 * @param {object} input
 * @param {object|null} input.status      output of the system status collector
 * @param {object|null} input.controls    output of controls.snapshot()
 * @param {object|null} input.scheduler   output of scheduler.status()
 * @param {object|null} input.queue       queue health ({ eligible, blocked, stale, ... })
 * @param {object|null} input.approvals   pending approval list or summary from the approval owner
 * @param {Array}      [input.events]     audit tail
 * @param {Array}      [input.exceptions] detected exceptions
 * @param {Array}      [input.failures]   bounded recent failures reported by the task owner
 * @param {Array}      [input.workloads]  business-workload readiness from ax-workloads.mjs
 * @param {object}     [input.autonomy]   authoritative output of ax-autonomy-status.mjs
 * @param {object}     [input.providerGateway] provider runtime status for agent/verifier health
 * @param {object}     [input.localTests] local verification record (never mixed with live staging)
 * @param {object}     [input.income]     DropPilot income-cycle report (actuals vs estimates kept apart)
 * @param {object}     [input.lastAutonomousTask] latest completed task row from the task store
 * @param {string}     [input.now]        caller-supplied timestamp
 */
export function normalizeCockpitRecovery(value) {
  const recovery = objectOrNull(value);
  if (!recovery) return null;
  // `ok` is a success claim, not a read claim. Only an observed recovery may carry it; a failed,
  // interrupted, running or unverified row must not appear to the owner as a successful recovery.
  const observed = recovery.state === "observed";
  return {
    ...recovery,
    ok: observed && recovery.ok !== false,
    lastSuccessfulRunAt: observed ? recovery.lastSuccessfulRunAt ?? null : null
  };
}

export function buildCockpitPayload({
  status = null,
  controls = null,
  scheduler = null,
  queue = null,
  approvals = null,
  events = [],
  exceptions = [],
  failures = [],
  workloads = [],
  autonomy = null,
  operational = null,
  providerGateway = null,
  localTests = null,
  income = null,
  lastAutonomousTask = null,
  autonomyProof = null,
  now = null
} = {}) {
  const statusObject = objectOrNull(status);
  const components = objectOrNull(statusObject?.components) || {};
  const control = objectOrNull(controls);
  const schedule = objectOrNull(scheduler) || objectOrNull(components.scheduler);
  const taskCounts = summarizeTaskCounts(components);

  return {
    // A cockpit is only "ok" when the status collector answered. Composition itself never fails.
    ok: Boolean(statusObject),
    version: COCKPIT_VERSION,
    generatedAt: now ?? statusObject?.generatedAt ?? null,
    commit: statusObject?.commit ?? null,
    core: statusObject ? coreFrom(statusObject) : null,
    scheduler: schedule,
    workers: objectOrNull(components.workers),
    queue: objectOrNull(queue),
    tasks: taskCounts
      ? { running: taskCounts.running, completed: taskCounts.completed, failed: taskCounts.failed, queued: taskCounts.queued, total: taskCounts.total }
      : null,
    recovery: normalizeCockpitRecovery(components.recovery),
    // The explicit mission-delivery condition: a stranded advancement or a reconciled permanent
    // failure is visible in the cockpit itself, not only in the scheduler ledger it came from.
    delivery: summarizeDeliveryRecovery(objectOrNull(components.missions)?.deliveryRecovery),
    operational: objectOrNull(operational),
    approvals: objectOrNull(approvals) || (Array.isArray(approvals) ? { pending: approvals, count: approvals.length } : null),
    events: copyList(events, 25),
    exceptions: copyList(exceptions, 25),
    failures: copyList(failures, 10),
    workloads: copyList(workloads, 20),
    // One authoritative status model. Null means it was not supplied; it is never synthesized here.
    autonomy: summarizeAutonomy(autonomy),
    // Owner operating surfaces. Each distinction is explicit: live staging vs local tests, agent
    // execution vs verifier, queue/scheduler vs recovery, approvals vs failures, actual sales vs
    // unverified research opportunity. Missing inputs stay unknown/null.
    operations: buildOperations({
      status: statusObject,
      schedule,
      controls: control,
      queue,
      approvals,
      exceptions,
      failures,
      providerGateway,
      localTests,
      income,
      lastAutonomousTask,
      autonomyProof
    }),
    controls: {
      state: control?.state ?? null,
      limits: objectOrNull(control?.limits),
      pausedAt: control?.pausedAt ?? null,
      pauseReason: control?.pauseReason ?? null,
      stoppedAt: control?.stoppedAt ?? null,
      stopReason: control?.stopReason ?? null,
      version: numberOrNull(control?.version),
      schedulerEnabled: typeof schedule?.enabled === "boolean" ? schedule.enabled : null
    }
  };
}

/** Sections that the cockpit requires before it can claim to show real state. */
export function missingCockpitInputs(payload = {}) {
  const missing = [];
  if (!payload.ok) missing.push("status");
  if (!payload.scheduler) missing.push("scheduler");
  if (!payload.controls || payload.controls.state === null) missing.push("controls");
  if (!payload.queue) missing.push("queue");
  return missing;
}
