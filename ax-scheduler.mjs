import { executionRefusal } from "./ax-execution-controls.mjs";

/**
 * Trigger-agnostic scheduler contract.
 *
 * The point is that recovery does not depend on an HTTP request arriving at the moment something
 * breaks. Render Cron, GitHub Actions, a hosted scheduler or an operator can call `tick()`; the
 * durable lease decides who runs, and every invocation is observable.
 *
 * A tick is bounded and read-mostly: it runs the recovery scan, detects stuck objectives, expired
 * approvals and missed ticks, records the outcome and releases its lease. It never deploys, migrates,
 * deletes data or changes permissions. Recovery repairs remain the recovery service's allowlisted
 * actions.
 */

// Evidence persistence runs inside the tick's lease; it gets a small bounded slice of the tick
// budget so a slow evidence store can never hold the tick past its deadline.
export const SCHEDULER_FINDING_EVIDENCE_BUDGET_MS = 2_000;

/**
 * Run one evidence-store call under a time budget and an internal AbortController. On timeout or
 * parent abort the controller aborts the in-flight store call (the D1 fetch rejects) and the
 * caller resolves immediately; a late completion is ignored. Cancellation is client-side only:
 * the D1 HTTP API has no server-side cancel, so an accepted statement may still finish.
 */
function boundedEvidenceCall(fn, budgetMs, signal) {
  const controller = new AbortController();
  if (signal?.aborted) {
    controller.abort();
    return Promise.resolve({ timedOut: true, aborted: true });
  }
  return new Promise(resolve => {
    let settled = false;
    let timer = null;
    let onAbort = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (onAbort && typeof signal?.removeEventListener === "function") signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const stop = () => {
      if (!controller.signal.aborted) controller.abort();
      finish({ timedOut: true, aborted: true });
    };
    timer = setTimeout(stop, Math.max(1, budgetMs));
    if (signal && typeof signal.addEventListener === "function") {
      onAbort = stop;
      signal.addEventListener("abort", onAbort, { once: true });
    }
    Promise.resolve()
      .then(() => fn(controller.signal))
      .then(value => finish({ timedOut: false, value, aborted: controller.signal.aborted }),
        error => finish({ timedOut: false, error, aborted: controller.signal.aborted }));
  });
}

export const SCHEDULER_LIMITS = Object.freeze({
  leaseMs: 90_000,
  tickIntervalMs: 60_000,
  stuckObjectiveMs: 15 * 60_000,
  approvalTtlMs: 24 * 60 * 60_000,
  // How far ahead an approval counts as "expiring soon" for the owner warning.
  approvalExpirySoonMs: 60 * 60_000,
  maxObjectives: 200,
  maxFindings: 40
});

function clean(value, max) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Improvement severities mapped into this scheduler's vocabulary (it has no "info" level). */
const IMPROVEMENT_SEVERITY = Object.freeze({ critical: "critical", high: "high", medium: "warning", low: "warning" });

export function createSchedulerService({
  ticks,
  // Mission 078: the authoritative execution control plane. A supervision pass runs recovery,
  // reconciliation, approvals, missions and the autonomy callback, so it may only start from an
  // affirmatively running control plane. A missing or unreadable plane refuses; it is never a permit.
  controls = null,
  recovery = null,
  objectives = null,
  runs = null,
  notifications = null,
  // Optional durable finding-evidence store. When present, sanitized per-finding evidence is written
  // and read back for each tick. A store failure is reported in `findingEvidence`; it never changes
  // the tick outcome, lease, completion or failure handling.
  findingStore = null,
  // Mission 14: one bounded autonomy pass per tick. It is a callback, not a second scheduler: the
  // lease above still decides who runs, and the callback owns its own idempotency.
  autonomy = null,
  // Mission P1 follow-up: approval-expiry monitoring for the capability network. A callback on this
  // tick, not a second scheduler: the same lease decides who runs.
  approvalExpiry = null,
  approvalExpirySoonMs = SCHEDULER_LIMITS.approvalExpirySoonMs,
  // Continuous improvement: a callback, not a second scheduler. It is supplied by the caller because
  // only the process that assembles the status report can say what is actually true, and this
  // scheduler must not invent an operational signal.
  improvement = null,
  // Workforce integration: findings become assigned tasks, and the runner executes them inside this
  // same tick and lease. Both are callbacks, so the scheduler still owns no provider and no workspace.
  workforceIntake = null,
  workforceRunner = null,
  // Mission coordination rides the same tick and lease. The runtime refuses cheaply when disabled,
  // so attaching it does not change a tick's behavior by itself.
  mission = null,
  now = () => new Date().toISOString(),
  nowMs = () => Date.now(),
  leaseMs = SCHEDULER_LIMITS.leaseMs,
  tickIntervalMs = SCHEDULER_LIMITS.tickIntervalMs,
  stuckObjectiveMs = SCHEDULER_LIMITS.stuckObjectiveMs,
  approvalTtlMs = SCHEDULER_LIMITS.approvalTtlMs,
  log = console
} = {}) {
  if (!ticks) throw new Error("The scheduler needs a durable tick repository.");

  // The durable notification service exposes record(); older scheduler adapters expose notify().
  // Accept either contract so the live D1 service and isolated test adapters share one path.
  const notifyOwner = typeof notifications === "function"
    ? notifications
    : typeof notifications?.notify === "function"
      ? notifications.notify.bind(notifications)
      : typeof notifications?.record === "function"
        ? notifications.record.bind(notifications)
        : null;

  // Persist individual finding evidence without changing tick execution behavior. `persistedCount`
  // counts only rows confirmed by the store's read-back; `allPersisted` is true only when every
  // attempted finding was read back exactly. Errors are reported as codes, never thrown.
  // Persist the durable evidence-persistence status without ever changing tick behavior. Skipped
  // when the tick is stopping/aborted or has no budget left; a timed-out store cannot also record
  // status within the same bounded slice, which is reported honestly as `status.attempted: false`.
  async function persistEvidenceStatus({ ok, code, tickId, recordedAt, remainingMs, stopped, signal }) {
    const statusBase = { attempted: false, ok: false, code: "evidence_status_skipped", state: ok ? "ok" : "failed" };
    if (!findingStore || typeof findingStore.recordStatus !== "function") return null;
    if (stopped || signal?.aborted) return statusBase;
    const available = remainingMs === null || remainingMs === undefined
      ? SCHEDULER_FINDING_EVIDENCE_BUDGET_MS
      : Math.max(0, Math.min(SCHEDULER_FINDING_EVIDENCE_BUDGET_MS, Number(remainingMs) || 0));
    if (available < 25) return { ...statusBase, code: "evidence_status_skipped_deadline" };
    try {
      const call = await boundedEvidenceCall(storeSignal => findingStore.recordStatus({
        ok: ok === true,
        code: ok === true ? null : (code || "unknown_code"),
        tickId,
        recordedAt,
        signal: storeSignal
      }), available, signal);
      if (call.timedOut) return { attempted: true, ok: false, code: "evidence_status_timeout", state: ok ? "ok" : "failed" };
      if (call.error) return { attempted: true, ok: false, code: "evidence_status_failed", state: ok ? "ok" : "failed" };
      const value = call.value;
      return {
        attempted: true,
        ok: value?.ok === true,
        code: value?.ok === true ? null : (value?.code || "evidence_status_failed"),
        state: ok ? "ok" : "failed",
        consecutiveFailures: Number.isInteger(value?.consecutiveFailures) ? value.consecutiveFailures : null
      };
    } catch {
      return { attempted: true, ok: false, code: "evidence_status_failed", state: ok ? "ok" : "failed" };
    }
  }

  async function persistFindingEvidence(tickId, collected, recordedAt, { stopped = false, remainingMs = null, signal = null } = {}) {
    const requested = Array.isArray(collected) ? collected.length : 0;
    const attemptedInput = Math.min(requested, SCHEDULER_LIMITS.maxFindings);
    const base = { configured: false, tickId, recordedAt, attempted: 0, persistedCount: 0, verifiedCount: 0, allPersisted: false, omitted: requested - attemptedInput, code: "finding_store_not_configured", retention: null, status: null };
    if (!findingStore || typeof findingStore.recordTick !== "function") return base;
    if (stopped) return { ...base, configured: true, code: "finding_store_skipped" };
    const available = remainingMs === null || remainingMs === undefined
      ? SCHEDULER_FINDING_EVIDENCE_BUDGET_MS
      : Math.max(0, Math.min(SCHEDULER_FINDING_EVIDENCE_BUDGET_MS, Number(remainingMs) || 0));
    if (available < 25) return { ...base, configured: true, code: "finding_store_skipped_deadline" };
    const startedAt = nowMs();
    const remainingBudget = () => Math.max(0, available - Math.max(0, nowMs() - startedAt));
    let outcomeBase;
    try {
      const first = await boundedEvidenceCall(storeSignal => findingStore.recordTick({
        tickId,
        findings: (Array.isArray(collected) ? collected : []).slice(0, SCHEDULER_LIMITS.maxFindings),
        recordedAt,
        signal: storeSignal
      }), available, signal);
      if (first.timedOut) {
        outcomeBase = { ...base, configured: true, code: "finding_evidence_timeout" };
      } else if (first.error) {
        outcomeBase = { ...base, configured: true, code: "finding_evidence_unavailable" };
      } else {
        const outcome = first.value;
        const attempted = Math.max(0, Number(outcome?.attempted || 0));
        const verifiedCount = Math.max(0, Math.min(attempted, Number(outcome?.verifiedCount || 0)));
        const allPersisted = outcome?.ok === true && outcome?.allPersisted === true;
        let retention = null;
        if (allPersisted && attempted > 0 && typeof findingStore.prune === "function") {
          const remaining = remainingBudget();
          if (remaining >= 25) {
            const prunedCall = await boundedEvidenceCall(storeSignal => findingStore.prune({ at: recordedAt, signal: storeSignal }), remaining, signal);
            retention = prunedCall.timedOut
              ? { ok: false, code: "finding_retention_timeout" }
              : prunedCall.error
                ? { ok: false, code: "finding_retention_failed" }
                : { ok: prunedCall.value?.ok === true, code: prunedCall.value?.ok === true ? null : (prunedCall.value?.code || "finding_retention_failed") };
          }
        }
        outcomeBase = {
          configured: true,
          tickId,
          recordedAt,
          attempted,
          persistedCount: verifiedCount,
          verifiedCount,
          allPersisted,
          omitted: requested - attemptedInput + Math.max(0, attemptedInput - attempted),
          code: outcome?.ok === true ? null : (outcome?.code || "finding_evidence_unverified"),
          retention
        };
      }
    } catch {
      outcomeBase = { ...base, configured: true, code: "finding_evidence_unavailable" };
    }
    const retentionFailed = outcomeBase.allPersisted === true && outcomeBase.retention !== null && outcomeBase.retention.ok !== true;
    const statusOk = outcomeBase.allPersisted === true && !retentionFailed;
    const status = await persistEvidenceStatus({
      ok: statusOk,
      code: statusOk ? null : (retentionFailed ? (outcomeBase.retention.code || "finding_retention_failed") : outcomeBase.code),
      tickId,
      recordedAt,
      remainingMs: remainingBudget(),
      stopped,
      signal
    });
    return { ...outcomeBase, status };
  }

  function unavailable() {
    return { ok: false, code: "scheduler_not_configured", error: "The scheduler is not mounted on this service." };
  }

  async function stuckObjectives() {
    if (!objectives) return [];
    const list = await objectives.list({ limit: SCHEDULER_LIMITS.maxObjectives });
    const at = nowMs();
    return list
      .filter(item => ["executing", "verifying", "interrupted", "recovery_required"].includes(item.status))
      .filter(item => {
        const age = at - Date.parse(item.updatedAt || item.createdAt || 0);
        return Number.isFinite(age) && age > stuckObjectiveMs;
      })
      .slice(0, 10)
      .map(item => ({
        kind: "objective.stuck",
        severity: "high",
        subject: "objective:" + item.id,
        title: "Objective has not advanced",
        detail: "Status " + item.status + " with no update for " + Math.round((at - Date.parse(item.updatedAt || item.createdAt || 0)) / 1000) + "s.",
        recommendation: "Inspect its linked run and task rows; recover only reversible work.",
        safeAction: "reconcile_run",
        objectiveId: item.id
      }));
  }

  async function expiredApprovals() {
    if (!objectives) return [];
    const list = await objectives.list({ status: "awaiting_approval", limit: SCHEDULER_LIMITS.maxObjectives });
    const at = nowMs();
    return list
      .filter(item => item.approval?.requestedAt && at - Date.parse(item.approval.requestedAt) > approvalTtlMs)
      .slice(0, 10)
      .map(item => ({
        kind: "approval.expired",
        severity: "warning",
        subject: "objective:" + item.id,
        title: "Approval request expired",
        detail: "Requested " + item.approval.requestedAt + " and never answered.",
        recommendation: "Ask the owner to approve, deny or cancel; do not auto-approve.",
        safeAction: "notify_owner",
        objectiveId: item.id
      }));
  }

  /**
   * Turn the capability network's expiry report into findings. The ledger persists its own expiry
   * transitions; this function only reports, and a failure here is reported rather than failing the
   * whole tick, because the rest of the maintenance pass is still useful.
   */
  /** Improvement findings from the caller's verified signals, bounded and severity-mapped. */
  async function improvementFindings() {
    if (typeof improvement !== "function") return { findings: [], report: null };
    try {
      const result = await improvement();
      const items = Array.isArray(result?.findings) ? result.findings : (Array.isArray(result) ? result : []);
      return {
        findings: items.slice(0, SCHEDULER_LIMITS.maxFindings).map(item => ({
          kind: clean(item?.kind, 60) || "improvement.finding",
          severity: IMPROVEMENT_SEVERITY[item?.severity] || "warning",
          subject: clean(item?.subject, 120) || "improvement",
          title: clean(item?.title, 160) || "Improvement finding",
          detail: item?.detail ? clean(item.detail, 300) : null,
          recommendation: clean(item?.recommendation, 200) || "Read the finding evidence before acting on it.",
          // The evidence travels with the finding: intake refuses a task it cannot tie to an observed
          // signal, so dropping it here would make every intake fail for the wrong reason.
          evidence: (Array.isArray(item?.evidence) ? item.evidence : []).map(entry => clean(entry, 200)).filter(Boolean).slice(0, 6),
          safeAction: null,
          source: "improvement"
        })),
        report: result?.report || result?.counts || null
      };
    } catch (error) {
      log.error?.("AX_SCHEDULER_IMPROVEMENT_FAILED", clean(error?.message, 160));
      return {
        findings: [{
          kind: "improvement.failed",
          severity: "warning",
          subject: "improvement",
          title: "The improvement pass did not complete",
          detail: clean(error?.message, 200),
          recommendation: "The rest of the tick is unaffected; no improvement was recorded.",
          safeAction: null,
          source: "improvement"
        }],
        report: { ok: false }
      };
    }
  }

  async function approvalExpiryFindings() {
    if (typeof approvalExpiry !== "function") return { findings: [], report: null };
    let report;
    try {
      report = await approvalExpiry({ withinMs: approvalExpirySoonMs });
    } catch (error) {
      log.error?.("AX_SCHEDULER_APPROVAL_MONITOR_FAILED", clean(error?.message, 160));
      return {
        findings: [{
          kind: "approval.monitor_failed",
          severity: "warning",
          subject: "approval-ledger",
          title: "Approval expiry monitor did not run",
          detail: "The approval ledger could not be read, so expiries were not checked this tick.",
          recommendation: "Inspect the approval store. An expired request is still refused when it is decided or consumed.",
          safeAction: "notify_owner"
        }],
        report: { ok: false, code: "approval_monitor_failed" }
      };
    }
    if (!report || report.ok === false) {
      return {
        findings: [{
          kind: "approval.monitor_failed",
          severity: "warning",
          subject: "approval-ledger",
          title: "Approval expiry monitor reported a problem",
          detail: clean(report?.code || "approval_monitor_unavailable", 160),
          recommendation: "Inspect the approval store; this tick changed no approval.",
          safeAction: "notify_owner"
        }],
        report: { ok: false, code: report?.code || "approval_monitor_unavailable" }
      };
    }
    const findings = [];
    const expired = Array.isArray(report.expired) ? report.expired : [];
    const soon = Array.isArray(report.expiringSoon) ? report.expiringSoon : [];
    const failed = Array.isArray(report.failed) ? report.failed : [];
    for (const item of expired.slice(0, 10)) {
      findings.push({
        kind: "approval.expired",
        severity: "high",
        subject: "approval:" + item.id,
        title: "Approval expired without a decision",
        detail: "A " + clean(item.kind || "request", 40) + " request for " + clean(item.vendor || "an unnamed vendor", 80) +
          " (" + Number(item.amountCents || 0) + " " + clean(item.currency || "", 3) + ") expired at " + clean(item.expiresAt || "an unknown time", 40) + ".",
        recommendation: "Re-request with a fresh quote if the action is still wanted; an expired approval can never be consumed.",
        safeAction: "notify_owner"
      });
    }
    for (const item of soon.slice(0, 10)) {
      const remaining = Math.max(0, Date.parse(String(item.expiresAt || "")) - nowMs());
      findings.push({
        kind: "approval.expiring",
        severity: "warning",
        subject: "approval:" + item.id,
        title: "Approval expires soon",
        detail: "A " + clean(item.kind || "request", 40) + " request for " + clean(item.vendor || "an unnamed vendor", 80) +
          " expires in about " + Math.max(0, Math.round(remaining / 60_000)) + " minute(s).",
        recommendation: "Decide it from the paired owner device, or let it expire.",
        safeAction: "notify_owner"
      });
    }
    if (failed.length) {
      findings.push({
        kind: "approval.sweep_incomplete",
        severity: "warning",
        subject: "approval-ledger",
        title: "Some approvals could not be marked expired",
        detail: String(failed.length) + " request(s) changed while the sweep was running: " + failed.slice(0, 5).join(", "),
        recommendation: "They were not modified. The next tick retries the sweep.",
        safeAction: "notify_owner"
      });
    }
    return {
      findings,
      report: {
        ok: true,
        expired: expired.length,
        expiringSoon: soon.length,
        failed: failed.length,
        withinMs: Number(report.withinMs) || approvalExpirySoonMs
      }
    };
  }

  async function tick({ trigger = "manual", signal = null, deadlineMs = null } = {}) {
    const tickId = "tick_" + Math.random().toString(36).slice(2, 12);
    // The bounded scheduler owns the deadline. Maintenance honours it between phases, so it cannot
    // spend the whole bound and then hand mission advancement a fresh window.
    const deadline = deadlineMs === null || deadlineMs === undefined || deadlineMs === "" ? null : Number(deadlineMs);
    const hasDeadline = Number.isFinite(deadline);
    let stopped = null;
    const stop = () => {
      if (stopped) return stopped;
      if (signal?.aborted) stopped = "advance_aborted";
      else if (hasDeadline && nowMs() >= deadline) stopped = "deadline_exceeded";
      return stopped;
    };
    // Fail-closed before anything else: no lease, no recovery scan, no approval expiry, no mission
    // advancement, no autonomy callback, no provider call.
    let refusal = null;
    try {
      refusal = await executionRefusal(controls);
    } catch (error) {
      refusal = { code: "control_unavailable", state: null, error: String(error?.message || error).slice(0, 160) };
    }
    if (refusal) {
      return {
        ok: false,
        ran: false,
        code: refusal.code || "control_unavailable",
        trigger,
        tickId: null,
        refusal: { code: refusal.code || "control_unavailable", state: refusal.state ?? null, error: refusal.error || null }
      };
    }
    const startedAtMs = nowMs();
    const acquired = await ticks.acquire({
      tickId,
      owner: clean(trigger, 80) || "manual",
      ttlMs: leaseMs,
      nowMs: startedAtMs
    });
    if (!acquired.ok) {
      return { ok: false, code: acquired.code || "tick_overlap", error: "Another scheduler tick holds the lease.", lease: acquired.lease || null, tickId };
    }
    const findings = [];
    let recoveryResult = null;
    try {
      if (!stop() && recovery) {
        recoveryResult = await recovery.scanAndRecord();
        if (recoveryResult?.ok === false) {
          findings.push({
            kind: "recovery.unavailable",
            severity: "warning",
            subject: "recovery",
            title: "Recovery scan did not complete",
            detail: String(recoveryResult.code || recoveryResult.reason || "unknown"),
            recommendation: "Inspect recovery storage and evidence before allowing further autonomous work.",
            safeAction: null
          });
        }
        const incidents = Array.isArray(recoveryResult?.recorded) ? recoveryResult.recorded : [];
        for (const incident of incidents.slice(0, SCHEDULER_LIMITS.maxFindings)) {
          findings.push({
            kind: incident.kind,
            severity: incident.severity,
            subject: incident.subject,
            title: incident.title,
            detail: incident.detail || null,
            safeAction: incident.safeAction || null,
            source: "recovery"
          });
        }
      }
      // Crash reconciliation: a process can die after reserving budget but before binding a run.
      // Only provably dead reservations are released; an unbound reservation is stale, a bound one
      // is released only when the run store confirms it does not exist.
      let reconciled = 0;
      if (!stop() && objectives && typeof objectives.reconcileReservations === "function") {
        let rows = [];
        try { rows = await objectives.list({ limit: SCHEDULER_LIMITS.maxObjectives }); } catch { rows = []; }
        const activeStatuses = ["executing", "verifying", "interrupted", "recovery_required"];
        const runExists = runs && typeof runs.getRun === "function"
          ? async runId => Boolean(await runs.getRun(runId))
          : null;
        for (const row of rows.filter(item => activeStatuses.includes(item.status)).slice(0, 50)) {
          try {
            const outcome = await objectives.reconcileReservations(row.id, { staleMs: stuckObjectiveMs, runExists });
            if (outcome?.ok && Array.isArray(outcome.released) && outcome.released.length) {
              reconciled += outcome.released.length;
              findings.push({
                kind: "accounting.reservation_released",
                severity: "warning",
                subject: "objective:" + row.id,
                title: "Released stale budget reservation(s)",
                detail: "Released " + outcome.released.join(", ") + " after no live run was found.",
                recommendation: "No charge was made; the reservation history remains visible.",
                safeAction: "reconcile_run",
                objectiveId: row.id
              });
            }
          } catch (error) {
            log.error?.("AX_SCHEDULER_RECONCILE_FAILED", clean(error?.message, 160));
          }
        }
      }
      // Autonomous execution rides the same lease as recovery: at most one tick can advance queued
      // messages or eligible objectives at a time. A failure here is reported, never retried
      // blindly, and never changes a message to completed.
      // Mission coordination is the last step inside the lease, so recovery finishes before new
      // mission work starts. A disabled runtime refuses without touching storage.
      let missionResult = null;
      if (!stop() && typeof mission === "function") {
        try {
          missionResult = await mission();
        } catch (error) {
          log.error?.("AX_SCHEDULER_MISSION_FAILED", clean(error?.message, 160));
          missionResult = { ok: false, code: "mission_failed" };
        }
        if (missionResult?.ok === false) {
          findings.push({
            kind: "mission.unavailable",
            severity: "warning",
            subject: "missions",
            title: "Mission advancement did not run",
            detail: String(missionResult.code || missionResult.reason || "unknown"),
            recommendation: "Inspect the mission runtime and durable work-order state; no success is assumed.",
            safeAction: null
          });
        }
      }
      let autonomyResult = null;
      if (!stop() && typeof autonomy === "function") {
        try {
          autonomyResult = await autonomy();
          if (autonomyResult && autonomyResult.ok === false) {
            findings.push({
              kind: "autonomy.unavailable",
              severity: "warning",
              subject: "autonomy",
              title: "Autonomous execution did not run",
              detail: String(autonomyResult.code || autonomyResult.reason || "unknown"),
              recommendation: "Inspect the message channel and the run store; nothing was completed.",
              safeAction: null
            });
          }
          const deadLettered = Number(autonomyResult?.messages?.deadLettered || 0);
          if (deadLettered > 0) {
            findings.push({
              kind: "autonomy.dead_letter",
              severity: "high",
              subject: "messages",
              title: deadLettered + " message(s) dead-lettered",
              detail: "The retry limit was reached; an owner decision is required.",
              recommendation: "Read the message thread and requeue only with the owner.",
              safeAction: null
            });
          }
        } catch (error) {
          log.error?.("AX_SCHEDULER_AUTONOMY_FAILED", clean(error?.message, 160));
          autonomyResult = { ok: false, code: "autonomy_failed" };
          findings.push({
            kind: "autonomy.failed",
            severity: "high",
            subject: "autonomy",
            title: "Autonomous pass failed",
            detail: clean(error?.message, 200),
            safeAction: null
          });
        }
      }
      let approvalMonitor = { findings: [], report: null };
      let improvementMonitor = { findings: [], report: null };
      if (!stop()) {
        findings.push(...await stuckObjectives());
        findings.push(...await expiredApprovals());
        approvalMonitor = await approvalExpiryFindings();
        findings.push(...approvalMonitor.findings);
        improvementMonitor = await improvementFindings();
        findings.push(...improvementMonitor.findings);
      }
      const workforceTasks = [];
      let workforceRun = null;
      if (!stop() && typeof workforceIntake === "function" && improvementMonitor.findings.length > 0) {
        for (const finding of improvementMonitor.findings) {
          try {
            const intake = await workforceIntake(finding);
            workforceTasks.push(intake?.ok
              ? { taskId: intake.taskId, assignmentId: intake.assignmentId || null, agentId: intake.agentId || null, replay: intake.replay === true }
              : { taskId: intake?.taskId || null, code: intake?.code || "intake_failed" });
          } catch (error) {
            log.error?.("AX_SCHEDULER_INTAKE_FAILED", clean(error?.message, 160));
            workforceTasks.push({ taskId: null, code: "intake_failed" });
          }
        }
        if (typeof workforceRunner === "function" && workforceTasks.some(item => item.assignmentId)) {
          try {
            workforceRun = await workforceRunner();
          } catch (error) {
            log.error?.("AX_SCHEDULER_WORKFORCE_RUN_FAILED", clean(error?.message, 160));
            workforceRun = { ok: false, code: "runner_failed" };
          }
          if (workforceRun?.ok === false) {
            findings.push({
              kind: "workforce.execution_failed",
              severity: "warning",
              subject: "workforce",
              title: "Workforce execution did not complete",
              detail: String(workforceRun.code || workforceRun.reason || "unknown"),
              recommendation: "Inspect the assigned task and executor evidence before retrying.",
              safeAction: null
            });
          }
        }
        if (workforceTasks.some(item => Boolean(item.code))) {
          findings.push({
            kind: "workforce.intake_failed",
            severity: "warning",
            subject: "workforce",
            title: "One or more workforce assignments were not created",
            detail: workforceTasks.filter(item => item.code).map(item => item.code).slice(0, 5).join(", "),
            recommendation: "Inspect the rejected intake evidence; do not retry an ambiguous assignment blindly.",
            safeAction: null
          });
        }
      }
      const high = findings.filter(item => ["high", "critical"].includes(item.severity));
      const ownerAttention = findings.filter(item =>
        ["high", "critical"].includes(item.severity) ||
        item.safeAction === "notify_owner" ||
        ["autonomy.unavailable", "mission.unavailable", "workforce.execution_failed", "workforce.intake_failed", "recovery.unavailable", "improvement.failed"].includes(item.kind)
      );
      const deadLetters = findings.filter(item => !item.safeAction);
      let notification = null;
      let notificationFailed = false;
      if (ownerAttention.length && notifyOwner) {
        try {
          notification = await notifyOwner({
            type: "scheduler.tick",
            severity: high.length ? "high" : "warning",
            title: "Scheduler detected " + ownerAttention.length + " owner-attention finding(s)",
            body: ownerAttention.slice(0, 5).map(item => item.title).join("; ") || "Review the recovery tab.",
            dedupeKey: "scheduler:" + new Date(startedAtMs).toISOString().slice(0, 13)
          });
          if (notification?.ok === false) {
            notificationFailed = true;
            log.error?.("AX_SCHEDULER_NOTIFY_FAILED", clean(notification.code || "notification_record_failed", 160));
          }
        } catch (error) {
          notificationFailed = true;
          log.error?.("AX_SCHEDULER_NOTIFY_FAILED", clean(error?.message, 160));
        }
      } else if (ownerAttention.length && notifications) {
        notificationFailed = true;
        log.error?.("AX_SCHEDULER_NOTIFY_UNAVAILABLE", "notification dependency has no notify or record method");
      }
      const laneFailed = Boolean(stopped) || notificationFailed ||
        recoveryResult?.ok === false ||
        missionResult?.ok === false ||
        autonomyResult?.ok === false ||
        approvalMonitor.report?.ok === false ||
        improvementMonitor.report?.ok === false ||
        workforceRun?.ok === false ||
        workforceTasks.some(item => Boolean(item.code));
      const status = high.length || laneFailed ? "degraded" : "ok";
      const detail = [
        findings.length ? findings.length + " finding(s), " + high.length + " high" : "no findings",
        stopped ? "stopped:" + stopped : null
      ].filter(Boolean).join("; ");
      const evidenceSkipped = Boolean(stopped) || Boolean(signal?.aborted) || (hasDeadline && nowMs() >= deadline);
      const findingEvidence = await persistFindingEvidence(tickId, findings, now(), {
        stopped: evidenceSkipped,
        remainingMs: hasDeadline ? Math.max(0, deadline - nowMs()) : null,
        signal
      });
      if (findingEvidence.configured && !findingEvidence.allPersisted && findingEvidence.code) {
        log.error?.("AX_SCHEDULER_FINDING_EVIDENCE_FAILED", clean(findingEvidence.code, 80));
      }
      const completion = await ticks.complete({ tickId, status, detail, nowIso: now() });
      if (!completion?.ok) {
        return {
          ok: false,
          code: "tick_completion_not_persisted",
          statePersisted: false,
          completionCode: clean(completion?.code || "completion_write_failed", 80),
          tickId,
          workMayHaveRun: true,
          status,
          detail: "Scheduler work ran, but its durable completion record could not be confirmed.",
          findings: findings.slice(0, SCHEDULER_LIMITS.maxFindings),
          findingEvidence
        };
      }
      return {
        // A maintenance pass cut off by its own deadline did not finish its work. It reports that,
        // so the caller never advances missions on top of a half-run pass.
        ok: !stopped,
        code: stopped || null,
        stopped: Boolean(stopped),
        tickId,
        trigger: clean(trigger, 80) || "manual",
        status,
        detail,
        findings: findings.slice(0, SCHEDULER_LIMITS.maxFindings),
        findingEvidence,
        deadLetters,
        recovery: recoveryResult ? {
          recorded: Array.isArray(recoveryResult.recorded) ? recoveryResult.recorded.length : 0,
          summary: recoveryResult.report?.summary || null
        } : null,
        reconciledReservations: reconciled,
        approvals: approvalMonitor.report,
        improvement: improvementMonitor.report,
        workforce: { tasks: workforceTasks, run: workforceRun },
        mission: missionResult,
        autonomy: autonomyResult,
        notification,
        startedAt: new Date(startedAtMs).toISOString(),
        finishedAt: now(),
        durationMs: Math.max(0, nowMs() - startedAtMs)
      };
    } catch (error) {
      log.error?.("AX_SCHEDULER_TICK_FAILED", clean(error?.message, 200));
      let failureRecordPersisted = false;
      let failureRecordCode = null;
      try {
        const failureRecord = await ticks.fail({ tickId, error: clean(error?.message, 200) || "tick failed", nowIso: now() });
        failureRecordPersisted = failureRecord?.ok === true;
        failureRecordCode = failureRecordPersisted ? null : clean(failureRecord?.code || "failure_record_not_persisted", 80);
      } catch (recordError) {
        failureRecordCode = "failure_record_write_failed";
        log.error?.("AX_SCHEDULER_FAIL_RECORD_FAILED", clean(recordError?.message, 160));
      }
      const evidenceSkipped = Boolean(stopped) || Boolean(signal?.aborted) || (hasDeadline && nowMs() >= deadline);
      const findingEvidence = await persistFindingEvidence(tickId, findings, now(), {
        stopped: evidenceSkipped,
        remainingMs: hasDeadline ? Math.max(0, deadline - nowMs()) : null,
        signal
      });
      if (findingEvidence.configured && !findingEvidence.allPersisted && findingEvidence.code) {
        log.error?.("AX_SCHEDULER_FINDING_EVIDENCE_FAILED", clean(findingEvidence.code, 80));
      }
      return {
        ok: false,
        code: "tick_failed",
        tickId,
        error: "The scheduler tick failed before it could finish.",
        failureRecordPersisted,
        failureRecordCode,
        findings,
        findingEvidence
      };
    }
  }

  async function status() {
    const state = await ticks.status();
    const at = nowMs();
    const lastSuccessMs = state.lastSuccessAt ? Date.parse(state.lastSuccessAt) : null;
    const lastStartMs = state.lastStartAt ? Date.parse(state.lastStartAt) : null;
    // Clamped and split: an idle month is not 43,000 pieces of missed work, and the raw gap is
    // reported separately so nothing is lost while the status stops implying a catch-up backlog
    // that must never be executed.
    const missedRaw = lastStartMs === null || !Number.isFinite(lastStartMs)
      ? null
      : Math.max(0, Math.floor((at - lastStartMs) / tickIntervalMs) - 1);
    const missedTicks = missedRaw === null ? null : Math.min(missedRaw, 144);
    const missedBeyondWindow = missedRaw === null ? null : Math.max(0, missedRaw - 144);
    const leaseActive = Boolean(state.lease && Date.parse(state.lease.expiresAt) > at);
    const healthy = Boolean(
      state.lastStatus === "ok" &&
      lastSuccessMs !== null &&
      at - lastSuccessMs <= tickIntervalMs * 2.5 &&
      !(state.lease && !leaseActive)
    );
    const statusValue = !state.lastSuccessAt && !state.lease ? "never_run"
      : state.lastStatus === "failed" ? "failed"
        : state.lastStatus === "degraded" || (missedTicks !== null && missedTicks > 1) ? "degraded"
          : healthy ? "healthy" : "stale";
    return {
      ok: true,
      scheduler: {
        ...state,
        leaseActive,
        missedTicks,
        // Intervals beyond the reporting window. Surfaced so the clamp is visible instead of
        // silently hiding an idle gap, and never treated as a catch-up backlog to execute.
        missedBeyondWindow,
        healthy,
        status: statusValue,
        nextExpectedAt: lastSuccessMs !== null ? new Date(lastSuccessMs + tickIntervalMs).toISOString() : null,
        tickIntervalMs,
        leaseMs,
        stuckObjectiveMs,
        approvalTtlMs
      }
    };
  }

  async function heartbeat({ tickId, progress = null } = {}) {
    if (!tickId) return { ok: false, code: "tick_id_required" };
    return ticks.heartbeat({ tickId, ttlMs: leaseMs, nowMs: nowMs(), progress });
  }

  return Object.freeze({
    tick,
    status,
    heartbeat,
    limits: Object.freeze({ leaseMs, tickIntervalMs, stuckObjectiveMs, approvalTtlMs, approvalExpirySoonMs })
  });
}
