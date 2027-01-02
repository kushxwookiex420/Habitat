import test from "node:test";
import assert from "node:assert/strict";
import { buildSchedulerRecoveryPlan } from "../scripts/scheduler-recovery-plan.mjs";

function status(overrides = {}) {
  return {
    components: {
      scheduler: {
        state: "failed",
        enabled: true,
        executorEnabled: false,
        code: "duration_exceeded",
        missedTicks: 292,
        lastRun: {
          runId: "tick_old",
          outcome: "interrupted",
          code: "duration_exceeded",
          ageMs: 86_000_000
        },
        ...overrides.scheduler
      },
      recovery: {
        state: "degraded",
        lastRun: { code: "duration_exceeded" },
        ...overrides.recovery
      }
    }
  };
}

const RUNS = (scheduledRuns) => ({
  workflows: { "habitat-task-worker.yml": { scheduledRuns } }
});

test("with proven schedule delivery, the overrun acknowledgement comes after that proof", () => {
  const plan = buildSchedulerRecoveryPlan(status(), RUNS(2));
  // The scheduler is still failed, so the plan is not complete even though the order is right.
  assert.equal(plan.ok, false);
  assert.equal(plan.code, "scheduler_failed");
  assert.equal(plan.nextStep, "acknowledge_overrun");
  assert.deepEqual(plan.steps.map(step => step.id), [
    "acknowledge_overrun",
    "confirm_recovery_clears",
    "keep_executor_off_until_verified"
  ]);
  const ack = plan.steps.find(step => step.id === "acknowledge_overrun");
  assert.match(ack.writes, /full bounded tick/);
  assert.match(ack.writes, /may claim or advance/);
  assert.equal(ack.ownerApproval, true);
  for (const step of plan.steps) assert.equal(step.dryRun, true);
});

test("zero schedule runs: verify delivery first, then acknowledge the overrun", () => {
  const plan = buildSchedulerRecoveryPlan(status(), RUNS(0));
  assert.equal(plan.ok, false);
  assert.equal(plan.code, "schedule_delivery_unproven");
  assert.deepEqual(plan.steps.map(step => step.id), [
    "verify_schedule_delivery",
    "acknowledge_overrun",
    "confirm_recovery_clears",
    "keep_executor_off_until_verified"
  ]);
  assert.equal(plan.nextStep, "verify_schedule_delivery");
  assert.match(plan.note, /Prove delivery before acknowledging/);
});

test("missing schedule evidence: collect it first and do not recommend acknowledgement yet", () => {
  const plan = buildSchedulerRecoveryPlan(status());
  assert.equal(plan.ok, false);
  assert.equal(plan.code, "schedule_evidence_missing");
  assert.equal(plan.nextStep, "collect_schedule_evidence");
  assert.deepEqual(plan.steps.map(step => step.id), [
    "collect_schedule_evidence",
    "confirm_recovery_clears",
    "keep_executor_off_until_verified"
  ]);
  assert.equal(plan.steps.some(step => step.id === "acknowledge_overrun"), false);
});

test("a malformed or explicit-null schedule count is treated as missing, not as proof", () => {
  for (const value of [-1, 1.5, "two", null, true]) {
    const plan = buildSchedulerRecoveryPlan(status(), RUNS(value));
    assert.equal(plan.ok, false);
    assert.equal(plan.code, "schedule_evidence_missing");
    assert.equal(plan.scheduledRuns, null);
    assert.equal(plan.nextStep, "collect_schedule_evidence");
    assert.equal(plan.steps.some(step => step.id === "acknowledge_overrun"), false);
  }
});

test("any failed state without a handled code still gets an inspection step", () => {
  for (const code of ["tick_run_conflict", "lock_unavailable", null]) {
    const plan = buildSchedulerRecoveryPlan(status({
      scheduler: { state: "failed", code, lastRun: { runId: "tick_bad", outcome: "failed", code } },
      recovery: { state: "observed", lastRun: { code: null } }
    }), RUNS(2));
    assert.equal(plan.ok, false);
    assert.equal(plan.code, "scheduler_failed");
    assert.ok(plan.steps.some(step => step.id === "inspect_failed_tick"), String(code));
  }
});

test("an unknown scheduler state asks for a fresh read and then escalates", () => {
  const plan = buildSchedulerRecoveryPlan(status({ scheduler: { state: "unknown" } }), RUNS(2));
  assert.equal(plan.ok, false);
  assert.equal(plan.code, "scheduler_state_unproven");
  assert.equal(plan.nextStep, "collect_scheduler_state");
  assert.deepEqual(plan.steps.map(step => step.id).slice(0, 2), [
    "collect_scheduler_state",
    "escalate_unknown_state"
  ]);
  assert.equal(plan.steps.some(step => step.id === "acknowledge_overrun"), false);
  assert.equal(plan.steps.some(step => step.id === "run_first_tick"), false);
});

test("a disabled state with enabled=true is reconciled, reread, then escalated if it persists", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: { state: "disabled", enabled: true }
  }), RUNS(2));
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.steps.map(step => step.id).slice(0, 3), [
    "reconcile_disabled_control",
    "reconfirm_control_state",
    "escalate_disabled_conflict"
  ]);
  assert.equal(plan.steps.some(step => step.id === "enable_recurring"), false);
  assert.equal(plan.steps.some(step => step.id === "acknowledge_overrun"), false);
  assert.equal(plan.steps.some(step => step.id === "run_first_tick"), false);
});

test("a persisting disabled contradiction stays blocked on a second snapshot", () => {
  const again = buildSchedulerRecoveryPlan(status({
    scheduler: { state: "disabled", enabled: true }
  }), RUNS(2));
  assert.equal(again.ok, false);
  assert.equal(again.nextStep, "reconcile_disabled_control");
  assert.equal(again.steps.some(step => step.id === "acknowledge_overrun"), false);
});

test("a resolved disabled contradiction follows the normal state rules", () => {
  const healthy = buildSchedulerRecoveryPlan(status({
    scheduler: {
      state: "healthy",
      enabled: true,
      code: null,
      missedTicks: 0,
      executorEnabled: true,
      lastRun: { runId: "tick_ok", outcome: "ok", code: null }
    },
    recovery: { state: "observed", lastRun: { code: null } }
  }), RUNS(2));
  assert.equal(healthy.ok, true);
  assert.equal(healthy.steps.some(step => step.id.startsWith("reconcile") || step.id.startsWith("reconfirm")), false);

  const disabledOff = buildSchedulerRecoveryPlan(status({
    scheduler: { state: "disabled", enabled: false }
  }), RUNS(2));
  assert.equal(disabledOff.ok, false);
  assert.deepEqual(disabledOff.steps.map(step => step.id).slice(0, 2), [
    "inspect_disabled_scheduler",
    "enable_recurring"
  ]);
  assert.equal(disabledOff.steps.some(step => step.id === "acknowledge_overrun"), false);
});

test("a disabled state with enabled=false inspects then enables", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: { state: "disabled", enabled: false }
  }), RUNS(2));
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.steps.map(step => step.id).slice(0, 2), [
    "inspect_disabled_scheduler",
    "enable_recurring"
  ]);
  assert.equal(plan.steps.some(step => step.id === "acknowledge_overrun"), false);
});

test("a paused control plane is restored before any acknowledgement", () => {
  const plan = buildSchedulerRecoveryPlan(status({ scheduler: { state: "paused" } }), RUNS(2));
  assert.equal(plan.ok, false);
  assert.equal(plan.nextStep, "restore_scheduler_control");
  assert.equal(plan.steps.some(step => step.id === "acknowledge_overrun"), false);
});

test("an unavailable recovery store gets its own inspection step", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: { state: "healthy", code: null, lastRun: { runId: "tick_ok", outcome: "ok", code: null } },
    recovery: { state: "unavailable", lastRun: null }
  }), RUNS(2));
  assert.equal(plan.ok, false);
  assert.ok(plan.steps.some(step => step.id === "inspect_recovery_unavailable"));
});

test("a failed tick code gets its own inspection step", () => {
  for (const code of ["reap_failed", "run_threw", "run_failed", "scheduler_error"]) {
    const plan = buildSchedulerRecoveryPlan(status({
      scheduler: { state: "failed", code, lastRun: { runId: "tick_bad", outcome: "failed", code } },
      recovery: { state: "degraded", lastRun: { code } }
    }), RUNS(2));
    assert.ok(plan.steps.some(step => step.id === "inspect_failed_tick"), code);
  }
});

test("a stale scheduler with a successful last run still needs a fresh tick", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: {
      state: "stale",
      code: null,
      missedTicks: 291,
      lastRun: { runId: "tick_ok", outcome: "ok", code: null, ageMs: 90_000_000 }
    },
    recovery: { state: "observed", lastRun: { code: null } }
  }), RUNS(2));
  assert.equal(plan.overrun, false);
  assert.ok(plan.steps.some(step => step.id === "obtain_fresh_tick"));
  assert.equal(plan.nextStep, "obtain_fresh_tick");
});

test("a healthy scheduler with observed recovery is a complete plan", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: {
      state: "healthy",
      code: null,
      missedTicks: 0,
      lastRun: { runId: "tick_ok", outcome: "ok", code: null, ageMs: 1_000 }
    },
    recovery: { state: "observed", lastRun: { code: null } }
  }), RUNS(2));
  assert.equal(plan.ok, true);
  assert.equal(plan.overrun, false);
  assert.equal(plan.steps.some(step => step.id === "acknowledge_overrun"), false);
});

test("an older recovery overrun does not trigger a new tick when the last run is ok", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: {
      state: "healthy",
      code: null,
      missedTicks: 0,
      lastRun: { runId: "tick_ok", outcome: "ok", code: null, ageMs: 1_000 }
    },
    recovery: { state: "degraded", lastRun: { code: "duration_exceeded" } }
  }), RUNS(2));
  assert.equal(plan.overrun, false);
  assert.equal(plan.steps.some(step => step.id === "acknowledge_overrun"), false);
  assert.ok(plan.steps.some(step => step.id === "confirm_recovery_clears"));
  assert.equal(plan.ok, false);
  assert.equal(plan.code, "scheduler_unresolved");
});

test("a failed code is inspected even when recovery still carries an overrun", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: { state: "failed", code: "tick_run_conflict", lastRun: { runId: "tick_bad", outcome: "failed", code: "tick_run_conflict" } },
    recovery: { state: "degraded", lastRun: { code: "duration_exceeded" } }
  }), RUNS(2));
  assert.equal(plan.overrun, false);
  assert.ok(plan.steps.some(step => step.id === "inspect_failed_tick"));
  assert.equal(plan.steps.some(step => step.id === "acknowledge_overrun"), false);
  assert.equal(plan.ok, false);
});

test("a never-run scheduler gets a first-tick step", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: { state: "never_run", code: "scheduler_not_configured", lastRun: null },
    recovery: { state: "not_mounted", lastRun: null }
  }), RUNS(2));
  assert.ok(plan.steps.some(step => step.id === "run_first_tick"));
});

test("a failure threshold is inspected, not raised", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: { state: "stopped", code: "failure_threshold" },
    recovery: { state: "observed" }
  }), RUNS(2));
  const step = plan.steps.find(item => item.id === "inspect_failure_threshold");
  assert.ok(step);
  assert.match(step.why, /stopped execution on purpose/);
  assert.equal(plan.ok, false);
});

test("a gated-off recurring driver is an explicit owner step", () => {
  const plan = buildSchedulerRecoveryPlan(status({ scheduler: { enabled: false } }), RUNS(2));
  const step = plan.steps.find(item => item.id === "enable_recurring");
  assert.ok(step);
  assert.equal(step.ownerApproval, true);
});

test("every scheduler state has at least one truthful step and no false green", () => {
  const states = ["healthy", "failed", "stale", "never_run", "stopped", "paused", "degraded", "disabled", "unknown", null];
  for (const state of states) {
    const plan = buildSchedulerRecoveryPlan(status({
      scheduler: {
        state,
        code: "tick_run_conflict",
        executorEnabled: true,
        lastRun: { runId: "tick_bad", outcome: "failed", code: "tick_run_conflict" }
      },
      recovery: { state: "observed", lastRun: { code: null } }
    }), RUNS(2));
    assert.equal(plan.ok, false, String(state));
    assert.ok(plan.steps.length > 0, String(state));
  }
});

test("a disabled policy is inspected and enabled before any tick step", () => {
  const overrun = buildSchedulerRecoveryPlan(status({
    scheduler: { state: "disabled", enabled: false, executorEnabled: true }
  }), RUNS(2));
  assert.deepEqual(overrun.steps.map(step => step.id).slice(0, 3), [
    "inspect_disabled_scheduler",
    "enable_recurring",
    "confirm_recovery_clears"
  ]);
  assert.equal(overrun.steps.some(step => step.id === "acknowledge_overrun"), false);

  const neverRun = buildSchedulerRecoveryPlan(status({
    scheduler: { state: "never_run", enabled: false, executorEnabled: true, code: null, lastRun: null },
    recovery: { state: "observed", lastRun: null }
  }), RUNS(2));
  assert.deepEqual(neverRun.steps.map(step => step.id), ["enable_recurring", "run_first_tick"]);
});

test("a healthy but disabled scheduling policy is not green", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: {
      state: "healthy",
      enabled: false,
      code: null,
      missedTicks: 0,
      executorEnabled: true,
      lastRun: { runId: "tick_ok", outcome: "ok", code: null }
    },
    recovery: { state: "observed", lastRun: { code: null } }
  }), RUNS(2));
  assert.equal(plan.ok, false);
  assert.equal(plan.code, "scheduler_disabled");
  assert.equal(plan.nextStep, "enable_recurring");
});

test("a healthy label with a pending threshold step is not green", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: {
      state: "healthy",
      enabled: true,
      code: "failure_threshold",
      missedTicks: 0,
      executorEnabled: true,
      lastRun: { runId: "tick_ok", outcome: "ok", code: null }
    },
    recovery: { state: "observed", lastRun: { code: null } }
  }), RUNS(2));
  assert.equal(plan.ok, false);
  assert.equal(plan.code, "scheduler_unresolved");
  assert.equal(plan.nextStep, "inspect_failure_threshold");
});

test("a healthy scheduler with missed ticks is not green", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: {
      state: "healthy",
      enabled: true,
      code: null,
      missedTicks: 5,
      executorEnabled: true,
      lastRun: { runId: "tick_ok", outcome: "ok", code: null, ageMs: 90_000 }
    },
    recovery: { state: "observed", lastRun: { code: null } }
  }), RUNS(2));
  assert.equal(plan.ok, false);
  assert.equal(plan.code, "scheduler_unresolved");
  assert.equal(plan.nextStep, "obtain_fresh_tick");
});

test("malformed missed-tick counts are missing history, not a dead end", () => {
  for (const missedTicks of [-1, 1.5, "5", true, null]) {
    const plan = buildSchedulerRecoveryPlan(status({
      scheduler: {
        state: "healthy",
        enabled: true,
        code: null,
        missedTicks,
        executorEnabled: true,
        lastRun: { runId: "tick_ok", outcome: "ok", code: null }
      },
      recovery: { state: "observed", lastRun: { code: null } }
    }), RUNS(2));
    assert.equal(plan.ok, false, String(missedTicks));
    assert.equal(plan.nextStep, "collect_tick_history", String(missedTicks));
  }
});

test("a disabled state does not recommend acknowledgement", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: { state: "disabled", enabled: true, code: "duration_exceeded" }
  }), RUNS(2));
  assert.equal(plan.nextStep, "reconcile_disabled_control");
  assert.equal(plan.steps.some(step => step.id === "acknowledge_overrun"), false);
});

test("a degraded overrun is inspected before the tick", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: { state: "degraded", enabled: true, code: "duration_exceeded" }
  }), RUNS(2));
  assert.equal(plan.ok, false);
  assert.equal(plan.nextStep, "inspect_degraded_scheduler");
  const ids = plan.steps.map(step => step.id);
  assert.ok(ids.indexOf("inspect_degraded_scheduler") < ids.indexOf("acknowledge_overrun"));
});

test("a failure code with an ok outcome is not green", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: {
      state: "healthy",
      enabled: true,
      code: "run_failed",
      missedTicks: 0,
      executorEnabled: true,
      lastRun: { runId: "tick_ok", outcome: "ok", code: null }
    },
    recovery: { state: "observed", lastRun: { code: null } }
  }), RUNS(2));
  assert.equal(plan.ok, false);
  assert.equal(plan.nextStep, "inspect_unexpected_code");
});

test("a healthy state without a proven latest run is not green", () => {
  for (const lastRun of [null, { runId: "tick_unknown" }]) {
    const plan = buildSchedulerRecoveryPlan(status({
      scheduler: {
        state: "healthy",
        enabled: true,
        code: null,
        missedTicks: 0,
        executorEnabled: true,
        lastRun
      },
      recovery: { state: "observed", lastRun: { code: null } }
    }), RUNS(2));
    assert.equal(plan.ok, false, String(lastRun));
    assert.equal(plan.nextStep, "collect_latest_run", String(lastRun));
  }
});

test("an ok outcome with an overrun code is inspected, not acknowledged", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: {
      state: "healthy",
      enabled: true,
      code: null,
      missedTicks: 0,
      executorEnabled: true,
      lastRun: { runId: "tick_odd", outcome: "ok", code: "duration_exceeded" }
    },
    recovery: { state: "observed", lastRun: { code: null } }
  }), RUNS(2));
  assert.equal(plan.ok, false);
  assert.equal(plan.overrun, false);
  assert.equal(plan.nextStep, "inspect_contradictory_run");
  assert.equal(plan.steps.some(step => step.id === "acknowledge_overrun"), false);
});

test("a failed overrun code without an outcome still gets an inspection step", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: { state: "failed", enabled: true, code: "duration_exceeded", lastRun: { code: "duration_exceeded" } },
    recovery: { state: "observed", lastRun: { code: null } }
  }), RUNS(2));
  assert.equal(plan.ok, false);
  assert.equal(plan.nextStep, "inspect_failed_tick");
  assert.equal(plan.steps.some(step => step.id === "acknowledge_overrun"), false);
});

test("a never-run state never acknowledges a run", () => {
  const plan = buildSchedulerRecoveryPlan(status({
    scheduler: {
      state: "never_run",
      enabled: true,
      code: null,
      lastRun: { runId: "tick_odd", outcome: "interrupted", code: "duration_exceeded" }
    },
    recovery: { state: "observed", lastRun: { code: null } }
  }), RUNS(2));
  assert.equal(plan.ok, false);
  assert.equal(plan.nextStep, "inspect_unexpected_history");
  assert.ok(plan.steps.some(step => step.id === "run_first_tick"));
  assert.equal(plan.steps.some(step => step.id === "acknowledge_overrun"), false);
});

test("only observed recovery can produce a green plan", () => {
  for (const recoveryState of ["observed", "degraded", "stale", "unavailable", "not_mounted", null]) {
    const plan = buildSchedulerRecoveryPlan(status({
      scheduler: {
        state: "healthy",
        code: null,
        missedTicks: 0,
        executorEnabled: true,
        lastRun: { runId: "tick_ok", outcome: "ok", code: null, ageMs: 1_000 }
      },
      recovery: recoveryState === null ? {} : { state: recoveryState, lastRun: { code: null } }
    }), RUNS(2));
    if (recoveryState === "observed") {
      assert.equal(plan.ok, true);
    } else {
      assert.equal(plan.ok, false, String(recoveryState));
      assert.ok(plan.steps.length > 0, String(recoveryState));
    }
  }
});

test("the plan is deterministic; no timestamp is invented", () => {
  const first = buildSchedulerRecoveryPlan(status(), RUNS(2));
  const second = buildSchedulerRecoveryPlan(status(), RUNS(2));
  assert.deepEqual(first, second);
  assert.equal(Object.hasOwn(first, "generatedAt"), false);
});

test("a missing scheduler is a refusal, not an empty healthy plan", () => {
  const plan = buildSchedulerRecoveryPlan({ components: {} });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, "scheduler_status_missing");
  assert.equal(plan.steps.length, 0);
});
