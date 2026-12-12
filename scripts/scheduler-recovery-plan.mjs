#!/usr/bin/env node
/**
 * Dry-run scheduler recovery plan.
 *
 * Reads a captured AX system-status document and, optionally, a workflow-run summary, then prints
 * the ordered owner actions for a wedged scheduler. It performs no network call, writes no D1 row
 * and changes no gate. Every step carries the evidence that justifies it and states what it would
 * write. An overrun acknowledgement is always an explicit owner step, never automatic.
 *
 * The plan is computed only from recorded facts, so the same input gives the same output. There is
 * no generated timestamp by default.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

function text(value, max = 200) {
  if (value === null || value === undefined) return null;
  const clean = String(value).replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, max) : null;
}

function number(value) {
  // Explicit null/undefined/empty is missing evidence. Number(null) is 0, which would otherwise
  // masquerade as a verified zero-run count.
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function components(input) {
  const source = input && typeof input === "object" ? input : {};
  const root = source.components && typeof source.components === "object" ? source.components : source;
  return {
    scheduler: root.scheduler && typeof root.scheduler === "object" ? root.scheduler : null,
    recovery: root.recovery && typeof root.recovery === "object" ? root.recovery : null
  };
}

/**
 * @param {object} input  a /system/status document, or { scheduler, recovery }
 * @param {object} [options]
 * @param {object} [options.workflows]  e.g. { "habitat-task-worker.yml": { scheduledRuns: 0 } }
 * @param {string} [options.generatedAt]  omitted by default to keep output deterministic
 */
export function buildSchedulerRecoveryPlan(input, { workflows = null, generatedAt = null } = {}) {
  const { scheduler, recovery } = components(input);
  if (!scheduler) {
    return {
      ok: false,
      dryRun: true,
      code: "scheduler_status_missing",
      steps: [],
      nextStep: "none",
      blockers: ["No scheduler component was found in the supplied status document."]
    };
  }

  const lastRun = scheduler.lastRun && typeof scheduler.lastRun === "object" ? scheduler.lastRun : null;
  const runOutcome = text(lastRun?.outcome, 40);
  const runProven = lastRun !== null && runOutcome === "ok";
  const runFailed = runOutcome === "failed" || runOutcome === "interrupted";
  const runCode = text(lastRun?.code, 60);
  const schedulerCode = text(scheduler.code, 60);
  const code = runCode || schedulerCode;
  const state = text(scheduler.state, 40);
  const ageMs = number(lastRun?.ageMs ?? scheduler.ageMs);
  // Missed ticks use the same strict count rule as scheduled runs. A negative, fractional, boolean
  // or numeric-string value is malformed history, not a count.
  const rawMissedTicks = scheduler.missedTicks;
  const missedTicks = typeof rawMissedTicks === "number" && Number.isInteger(rawMissedTicks) && rawMissedTicks >= 0
    ? rawMissedTicks
    : null;
  const enabled = scheduler.enabled === true;
  const executorEnabled = scheduler.executorEnabled === true;
  const recoveryState = text(recovery?.state, 40);
  const recoveryCode = text(recovery?.lastRun?.code, 60);
  const rawScheduledRuns = workflows?.["habitat-task-worker.yml"]?.scheduledRuns;
  // Only a real non-negative integer is a run count. Booleans, numeric strings, fractions and
  // negatives are malformed evidence, not a count that unlocks the acknowledgement step.
  const scheduledRuns = typeof rawScheduledRuns === "number" && Number.isInteger(rawScheduledRuns) && rawScheduledRuns >= 0
    ? rawScheduledRuns
    : null;
  // Only the scheduler's own latest run decides the current overrun. A recovery record can still
  // carry an older duration_exceeded after the scheduler has recovered; treating it as current would
  // recommend a full tick, and that tick may claim work. An ok outcome with that code is a
  // contradiction to inspect, not an overrun to acknowledge.
  const contradictoryRun = runCode === "duration_exceeded" && runOutcome === "ok";
  const overrun = runCode === "duration_exceeded" && !contradictoryRun && runOutcome !== null;
  const evidenceMissing = scheduledRuns === null;
  const KNOWN_STATES = new Set(["healthy", "stale", "failed", "never_run", "stopped", "paused", "degraded", "disabled"]);
  const stateUnproven = !KNOWN_STATES.has(state);
  const FAILED_TICK_CODES = new Set(["reap_failed", "run_threw", "run_failed", "scheduler_error"]);

  const steps = [];
  const blockers = [];
  const push = (step) => steps.push({ order: steps.length + 1, dryRun: true, ...step });

  if (!enabled) blockers.push("Scheduling policy is disabled; a tick would be refused before it ran.");
  if (scheduledRuns === 0) blockers.push("No scheduled run of the task worker has been recorded.");
  if (executorEnabled === false) {
    blockers.push("The executor gate is off; queued tasks will not execute even after a healthy tick.");
  }

  // 0. An unrecognised scheduler state is not a healthy state. Ask for a fresh status read before
  // any recovery step can look complete.
  if (stateUnproven) {
    push({
      id: "collect_scheduler_state",
      action: "Read /system/status again from the authoritative control plane; the scheduler state is missing or not one this plan knows.",
      why: "An unknown state is not permission and not health. No recovery order can be trusted until it is read.",
      evidence: { state },
      ownerApproval: false,
      writes: "none"
    });
    push({
      id: "escalate_unknown_state",
      action: "If the authoritative reread still returns an unknown state, escalate to the owner and stop; do not tick, acknowledge or guess.",
      why: "A second unknown read means this plan cannot map the state safely. An explicit escalation ends the loop instead of repeating the read.",
      evidence: { state },
      ownerApproval: true,
      writes: "none"
    });
  }

  // 1. Schedule evidence comes first. An overrun acknowledgement dispatch also runs a full bounded
  // tick, which may claim work, so it must not be recommended before delivery is understood.
  if (scheduledRuns === null) {
    push({
      id: "collect_schedule_evidence",
      action: "Capture the workflow's schedule-run count before choosing a recovery step.",
      why: "Without run history this plan cannot tell a delivery failure from a scheduler failure.",
      evidence: { scheduledRuns: null },
      ownerApproval: false,
      writes: "none"
    });
  } else if (scheduledRuns === 0) {
    push({
      id: "verify_schedule_delivery",
      action: "Confirm a real event=schedule run of the task worker; do not dispatch it by hand as a substitute.",
      why: "A workflow with zero schedule runs has not proved GitHub registered or delivered its cron. An acknowledgement dispatch would hide that gap and may also claim work.",
      evidence: { scheduledRuns, workflow: "habitat-task-worker.yml" },
      ownerApproval: false,
      writes: "none"
    });
  }

  // 1. A never-run scheduler cannot have a run to acknowledge. Inspect the unexpected history.
  if (state === "never_run" && lastRun !== null) {
    push({
      id: "inspect_unexpected_history",
      action: "Read the ledger for this claimed run; a never-run scheduler should have no latest run.",
      why: "A recorded run contradicts the never-run state, so its ledger row must be read before the first tick.",
      evidence: { state, runId: text(lastRun.runId, 120), runOutcome, code },
      ownerApproval: true,
      writes: "none"
    });
  }

  // 1a. A run cannot be both successful and over its time limit. Inspect the contradiction.
  if (contradictoryRun) {
    push({
      id: "inspect_contradictory_run",
      action: "Read the run's ledger row and logs; the outcome says ok while its code says duration_exceeded.",
      why: "A contradictory run cannot prove health, and it must not trigger an acknowledgement.",
      evidence: { runId: text(lastRun?.runId, 120), runOutcome, code },
      ownerApproval: true,
      writes: "none"
    });
  }

  // 1b. A healthy label without a successful latest run is unproven. Ask for that run.
  if (state === "healthy" && !runProven) {
    push({
      id: "collect_latest_run",
      action: "Read the scheduler ledger and capture the latest run and its outcome before calling the scheduler complete.",
      why: "A healthy state with no latest run, or no outcome, gives no success evidence.",
      evidence: { state, runOutcome },
      ownerApproval: false,
      writes: "none"
    });
  }

  // 1b. A missing missed-tick count cannot prove the scheduler kept up. Ask for the ledger history.
  if (missedTicks === null) {
    push({
      id: "collect_tick_history",
      action: "Read the scheduler ledger and capture the missed-tick count before calling the scheduler complete.",
      why: "A missing missed-tick count cannot prove that scheduled work kept up.",
      evidence: { missedTicks: null },
      ownerApproval: false,
      writes: "none"
    });
  }

  // 2. A paused or stopped control plane refuses every tick. Surface that prerequisite before any
  // acknowledgement, and do not recommend the acknowledgement in the same plan.
  if ((state === "paused" || state === "stopped") && !stateUnproven) {
    push({
      id: "restore_scheduler_control",
      action: "Inspect why the control plane is paused or stopped, then restore it through a separate owner-approved action.",
      why: "The tick route refuses while the control plane is paused or stopped, so an acknowledgement would fail before it ran.",
      evidence: { state, code },
      ownerApproval: true,
      writes: "control-plane change (separate approval)"
    });
  }

  // 2b. A disabled scheduler refuses every tick. Inspect the cause, then enable it, before any step
  // that could run a tick.
  if (state === "disabled" && enabled) {
    push({
      id: "reconcile_disabled_control",
      action: "Reconcile the scheduler control state through an owner-approved control action. Do not change HABITAT_STAGING_SCHEDULER_ENABLED or any other environment variable.",
      why: "The state and the policy flag disagree. Enabling, ticking or acknowledging before reconciliation could act on the wrong control state.",
      evidence: { state, enabled },
      ownerApproval: true,
      writes: "control-plane change (separate approval)"
    });
    push({
      id: "reconfirm_control_state",
      action: "Read /system/status again from the authoritative control plane after reconciliation.",
      why: "Only a fresh authoritative read can show whether the contradiction is resolved. The old snapshot cannot prove it.",
      evidence: { state, enabled },
      ownerApproval: false,
      writes: "none"
    });
    push({
      id: "escalate_disabled_conflict",
      action: "If the fresh read still shows disabled with enabled=true, escalate to the owner and stop; do not tick or acknowledge.",
      why: "A persisting contradiction needs an owner decision, not an automatic retry.",
      evidence: { state, enabled },
      ownerApproval: true,
      writes: "none"
    });
  } else if (state === "disabled") {
    push({
      id: "inspect_disabled_scheduler",
      action: "Confirm whether the disable was deliberate and what failure caused it; do not re-enable it as a shortcut.",
      why: "A disabled scheduler is an intentional stop until its cause is understood.",
      evidence: { state, code },
      ownerApproval: true,
      writes: "none"
    });
  }
  if (state === "degraded") {
    push({
      id: "inspect_degraded_scheduler",
      action: "Read the latest ledger rows and recovery detail; find what degraded the scheduler before starting another tick.",
      why: "A degraded scheduler has recorded a partial failure. A blind tick can repeat it.",
      evidence: { state, code, missedTicks },
      ownerApproval: true,
      writes: "none"
    });
  }
  if (!enabled) {
    push({
      id: "enable_recurring",
      action: "Set repository variable HABITAT_STAGING_SCHEDULER_ENABLED=true only after the schedule and overrun checks pass.",
      why: "The recurring tick and its independent health check are owner-gated by that variable; a disabled policy refuses every tick.",
      evidence: { enabled, state },
      ownerApproval: true,
      writes: "repository variable"
    });
  }

  // 3. Only after schedule evidence and a runnable control plane may the plan recommend the overrun
  // acknowledgement. That dispatch is not acknowledgement-only: it runs one full tick and may claim
  // or advance queued work.
  if (overrun && scheduledRuns !== null && state !== "paused" && state !== "stopped" && state !== "disabled" && state !== "never_run" && !stateUnproven) {
    push({
      id: "acknowledge_overrun",
      action: "After inspecting the overrun run and confirming schedule delivery, dispatch the one-shot staging tick with confirm=tick and ACK_OVERRUN=true.",
      why: "The durable ledger says the previous tick exceeded maxTickDurationMs. The bounded scheduler refuses every later tick until an authenticated caller acknowledges that specific run.",
      evidence: { code, runId: text(lastRun?.runId, 120), ageMs, missedTicks },
      ownerApproval: true,
      writes: "one full bounded tick plus its audited acknowledgement; the tick may claim or advance queued work"
    });
  }

  // 3. A stale or never-run scheduler needs one fresh tick; the plan never writes a result itself.
  if (state === "never_run") {
    push({
      id: "run_first_tick",
      action: "After the schedule check, run one authorized staging tick and read its durable ledger row.",
      why: "A scheduler with no ledger row cannot be called healthy or stale; it has no run to judge.",
      evidence: { state, enabled },
      ownerApproval: true,
      writes: "one bounded tick"
    });
  } else if (state === "stale" || (state === "healthy" && missedTicks > 0)) {
    push({
      id: "obtain_fresh_tick",
      action: "Confirm the recurring driver is enabled and wait for one tick; if none arrives, run one authorized tick.",
      why: "A stale but previously successful scheduler needs a fresh run, not another recovery write.",
      evidence: { state, ageMs, missedTicks },
      ownerApproval: true,
      writes: "none if the driver ticks; otherwise one bounded tick"
    });
  }

  if (runCode === "failure_threshold" || schedulerCode === "failure_threshold") {
    push({
      id: "inspect_failure_threshold",
      action: "Inspect the control-plane state and the failed ledger rows before clearing anything; do not raise the threshold as a recovery shortcut.",
      why: "The failure threshold stopped execution on purpose. Clearing it without the cause would convert a safety stop into a silent restart.",
      evidence: { code, state },
      ownerApproval: true,
      writes: "control-plane change (separate approval)"
    });
  }

  // 4. A failed tick whose code is not the overrun itself needs its own inspection step, before any
  // recovery confirmation. This includes a failed code that appears next to an older overrun signal.
  const thresholdFailure = runCode === "failure_threshold" || schedulerCode === "failure_threshold";
  if (state === "failed" && !thresholdFailure && !overrun) {
    push({
      id: "inspect_failed_tick",
      action: "Read the failed run's ledger detail and logs before starting another tick; do not retry blindly.",
      why: "The scheduler is in a failed state. An unexamined failure can repeat on every attempt, so the plan must name it rather than route around it.",
      evidence: { code, runId: text(lastRun?.runId, 120), missedTicks, recognized: FAILED_TICK_CODES.has(code) },
      ownerApproval: true,
      writes: "none"
    });
  }

    // 4c. A failure code cannot coexist with a green plan, even when the latest outcome says ok.
  const unexpectedCode = code !== null && code !== "duration_exceeded" && !thresholdFailure;
  if (unexpectedCode && state !== "failed" && !runFailed) {
    push({
      id: "inspect_unexpected_code",
      action: "Read the run and scheduler detail behind this failure code; the outcome and the code disagree.",
      why: "A failure code is present even though the latest run says it succeeded, so the snapshot cannot be trusted as healthy.",
      evidence: { state, code, runOutcome },
      ownerApproval: true,
      writes: "none"
    });
  }

  // 4d. A failed latest run cannot coexist with a green plan, even when the state label says healthy.
  if (runFailed && state !== "failed" && !overrun && !thresholdFailure) {
    push({
      id: "inspect_last_run_failure",
      action: "Read the latest run's ledger row and logs; the state label and the run outcome disagree.",
      why: "The newest run did not succeed, so the scheduler is not healthy regardless of its state label.",
      evidence: { state, runOutcome, code },
      ownerApproval: true,
      writes: "none"
    });
  }

  // 5. Missing recovery evidence is not a pass. Ask for a fresh read before treating the plan as
  // complete.
  const KNOWN_RECOVERY = new Set(["observed", "degraded", "stale", "unavailable", "not_mounted"]);
  if (recoveryState === null || !KNOWN_RECOVERY.has(recoveryState)) {
    push({
      id: "collect_recovery_state",
      action: "Read /system/status again and capture the recovery component before treating this plan as complete.",
      why: "Missing or unknown recovery evidence cannot prove that recovery is healthy.",
      evidence: { recoveryState },
      ownerApproval: false,
      writes: "none"
    });
  } else if (recoveryState === "not_mounted") {
    push({
      id: "inspect_recovery_not_mounted",
      action: "Confirm why recovery is not mounted and whether this deployment should have it; do not treat absence as success.",
      why: "Recovery that is not mounted gives no result to trust.",
      evidence: { recoveryState },
      ownerApproval: true,
      writes: "none"
    });
  }

  // 5b. An unreadable recovery store is not a pass. Ask for a fresh read before treating the plan as
  // complete.
  if (recoveryState === "unavailable") {
    push({
      id: "inspect_recovery_unavailable",
      action: "Read /system/status again and inspect why recovery storage is unavailable; do not assume it recovered.",
      why: "An unavailable recovery store gives no result to trust, and the plan must not end on the executor note alone.",
      evidence: { recoveryState },
      ownerApproval: false,
      writes: "none"
    });
  }

  // 6. Recovery is a consequence of a fresh successful tick, never a separate write.
  if (recoveryState === "degraded" || recoveryState === "stale") {
    push({
      id: "confirm_recovery_clears",
      action: "Read recovery status again after one successful tick; do not write a recovery result directly.",
      why: "A fresh ok tick clears the degraded record because recovery runs inside the tick. A direct write would forge evidence.",
      evidence: { recoveryState, recoveryCode },
      ownerApproval: false,
      writes: "none"
    });
  }

  if (executorEnabled === false) {
    push({
      id: "keep_executor_off_until_verified",
      action: "Keep the executor gate off until a staging task completes and an independent verifier accepts it.",
      why: "A healthy scheduler proves timing, not execution. Turning the executor on before that would not be independently verified autonomy.",
      evidence: { executorEnabled },
      ownerApproval: true,
      writes: "environment change (outside this plan)"
    });
  }

  const deliveryUnproven = scheduledRuns === 0;
  const schedulerFailed = state === "failed";
  // A complete plan needs a healthy scheduler and no unresolved recovery failure. Stopped, paused,
  // stale, never-run and degraded states all leave work pending, even with a positive run count.
  const stateHealthy = state === "healthy";
  // Only an observed recovery result proves recovery ran. Missing, not-mounted, degraded, stale and
  // unavailable all leave that fact unresolved.
  const recoveryUnresolved = recoveryState !== "observed";
  const plan = {
    // A plan without schedule evidence is incomplete, not healthy. Zero runs is evidence of a
    // problem, not proof of delivery. A failed or unresolved scheduler is never a complete recovery.
    ok: enabled && !evidenceMissing && !deliveryUnproven && stateHealthy && runProven && !contradictoryRun && !recoveryUnresolved && !stateUnproven && !runFailed && !thresholdFailure && !unexpectedCode && missedTicks === 0,
    ...(evidenceMissing ? { code: "schedule_evidence_missing" } : {}),
    ...(deliveryUnproven ? { code: "schedule_delivery_unproven" } : {}),
    ...(schedulerFailed && !evidenceMissing && !deliveryUnproven ? { code: "scheduler_failed" } : {}),
    ...(stateUnproven ? { code: "scheduler_state_unproven" } : {}),
    ...(!evidenceMissing && !deliveryUnproven && !schedulerFailed && !stateUnproven && (!stateHealthy || recoveryUnresolved || thresholdFailure || missedTicks !== 0)
      ? { code: "scheduler_unresolved" }
      : {}),
    ...(!enabled && !evidenceMissing && !deliveryUnproven && !schedulerFailed && !stateUnproven && stateHealthy && !recoveryUnresolved
      ? { code: "scheduler_disabled" }
      : {}),
    dryRun: true,
    state,
    enabled,
    executorEnabled,
    recoveryState,
    overrun,
    scheduledRuns,
    blockers,
    steps,
    nextStep: steps[0]?.id || "none",
    note: evidenceMissing
      ? "Schedule-run evidence is missing. Supply --workflows before treating this plan as complete."
      : deliveryUnproven
        ? "No scheduled run has been observed. Prove delivery before acknowledging the overrun."
        : steps.length
          ? "No step has been executed. This plan only orders recorded facts."
          : "No recovery action is indicated by this snapshot."
  };
  if (generatedAt) plan.generatedAt = generatedAt;
  return plan;
}

const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

if (invokedDirectly) {
  const args = process.argv.slice(2);
  const valueAfter = (flag) => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : null;
  };
  const from = valueAfter("--from");
  const runs = valueAfter("--workflows");
  if (!from) {
    console.error("usage: node scripts/scheduler-recovery-plan.mjs --from <system-status.json> [--workflows <runs.json>]");
    process.exit(2);
  }
  const parsed = readJson(from);
  const workflowRuns = runs ? readJson(runs) : null;
  if (!parsed || (runs && !workflowRuns)) {
    console.error("::error::status_document_unreadable");
    process.exit(1);
  }
  // A wrapper document may carry both facts; otherwise the status document stands alone.
  const status = parsed.status && typeof parsed.status === "object" ? parsed.status : parsed;
  const workflows = workflowRuns || parsed.workflows || null;
  const plan = buildSchedulerRecoveryPlan(status, { workflows });
  console.log(JSON.stringify(plan, null, 2));
  process.exit(plan.ok ? 0 : 1);
}
