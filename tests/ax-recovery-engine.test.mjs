import test from "node:test";
import assert from "node:assert/strict";

import {
  RECOVERY_DECISIONS,
  FAILURE_CLASSES,
  decideRecovery,
  classifyFailure,
  nextRetry
} from "../ax-recovery-engine.mjs";

const NOW = Date.parse("2026-12-06T20:00:00.000Z");
const ISO = new Date(NOW).toISOString();

function working(overrides = {}) {
  return { id: "tsk_1", status: "working", updatedAt: new Date(NOW - 30_000).toISOString(), attempts: 1, ...overrides };
}

function verifiedCheckpoint(overrides = {}) {
  return { id: "ckp_1", verified: true, phase: "after_verified_step", ...overrides };
}

function decide(overrides = {}) {
  return decideRecovery({
    task: working(),
    checkpoint: verifiedCheckpoint(),
    attempts: 1,
    maxAttempts: 3,
    autonomyLevel: 1,
    now: NOW,
    ...overrides
  });
}

test("exports the documented decision and failure vocabularies", () => {
  assert.deepEqual([...RECOVERY_DECISIONS], ["resume", "requeue", "recovery_required", "no_action"]);
  assert.equal(FAILURE_CLASSES.length, 9);
  assert.ok(FAILURE_CLASSES.includes("verification_failure"));
});

test("terminal task is never acted on", () => {
  for (const status of ["completed", "failed", "cancelled", "done"]) {
    const result = decide({ task: working({ status }) });
    assert.equal(result.decision, "no_action");
    assert.equal(result.safe, true);
    assert.equal(result.reason, "already_terminal");
  }
});

test("missing checkpoint is refused, not guessed", () => {
  const result = decide({ checkpoint: null });
  assert.equal(result.decision, "recovery_required");
  assert.equal(result.safe, false);
  assert.equal(result.reason, "no_checkpoint");
});

test("unverified checkpoint is refused", () => {
  const result = decide({ checkpoint: { id: "ckp_1", verified: false, phase: "after_verified_step" } });
  assert.equal(result.decision, "recovery_required");
  assert.equal(result.reason, "checkpoint_not_verified");
});

test("checkpoint with unknown phase is refused", () => {
  assert.equal(decide({ checkpoint: { id: "ckp_1", verified: true, phase: "unknown" } }).reason, "checkpoint_phase_unknown");
  assert.equal(decide({ checkpoint: { id: "ckp_1", verified: true } }).reason, "checkpoint_phase_unknown");
  assert.equal(decide({ checkpoint: { id: "ckp_1", verified: true, phase: "somewhere" } }).reason, "checkpoint_phase_unknown");
});

test("side-effecting adapter without explicit no-effect proof is refused", () => {
  const result = decide({ adapterSideEffects: true, checkpoint: verifiedCheckpoint() });
  assert.equal(result.decision, "recovery_required");
  assert.equal(result.safe, false);
  assert.equal(result.reason, "side_effect_may_have_occurred");
});

test("side-effecting adapter with explicit no-effect proof may proceed", () => {
  const result = decide({
    task: working({ updatedAt: new Date(NOW - 60 * 60 * 1000).toISOString() }),
    adapterSideEffects: true,
    checkpoint: verifiedCheckpoint({ externalEffectCompleted: false })
  });
  assert.equal(result.decision, "resume");
  assert.equal(result.actionable, true);
});

test("idempotency mismatch is refused even with a good checkpoint", () => {
  const result = decide({ idempotencyMatches: false });
  assert.equal(result.decision, "recovery_required");
  assert.equal(result.reason, "idempotency_mismatch");
});

test("retry ceiling requires the owner and does not act", () => {
  const result = decide({ attempts: 3, maxAttempts: 3 });
  assert.equal(result.decision, "recovery_required");
  assert.equal(result.requiresOwner, true);
  assert.equal(result.reason, "retry_ceiling");
  assert.equal(result.actionable, false);
});

test("observe-only is the default and reports what it would have done", () => {
  const queued = decide({ autonomyLevel: 0, leaseExpired: true });
  assert.equal(queued.decision, "no_action");
  assert.equal(queued.actionable, false);
  assert.equal(queued.reason, "observe_only");
  assert.equal(queued.intended, "requeue");
  assert.equal(queued.safe, true);

  const stale = decide({ autonomyLevel: 0, task: working({ updatedAt: new Date(NOW - 60 * 60 * 1000).toISOString() }) });
  assert.equal(stale.reason, "observe_only");
  assert.equal(stale.intended, "resume");
});

test("expired lease at level 1 requeues safely", () => {
  const result = decide({ leaseExpired: true });
  assert.equal(result.decision, "requeue");
  assert.equal(result.actionable, true);
  assert.equal(result.safe, true);
  assert.equal(result.reason, "lease_expired_safe_to_requeue");
});

test("stalled task at level 1 resumes from a verified checkpoint", () => {
  const result = decide({ task: working({ updatedAt: new Date(NOW - 60 * 60 * 1000).toISOString() }) });
  assert.equal(result.decision, "resume");
  assert.equal(result.actionable, true);
  assert.equal(result.reason, "stalled_with_verified_checkpoint");
});

test("a progressing task is left alone", () => {
  const result = decide();
  assert.equal(result.decision, "no_action");
  assert.equal(result.reason, "still_progressing");
  assert.equal(result.safe, true);
});

test("a queued task is not requeued twice", () => {
  const result = decide({ task: working({ status: "queued" }), leaseExpired: true });
  assert.equal(result.decision, "no_action");
  assert.equal(result.reason, "already_queued");
  assert.equal(result.actionable, false);
});

test("a task already awaiting the owner stays with the owner", () => {
  const result = decide({ task: working({ status: "blocked" }) });
  assert.equal(result.decision, "recovery_required");
  assert.equal(result.requiresOwner, true);
  assert.equal(result.reason, "already_awaiting_owner");
});

test("an unreadable task is refused rather than assumed recoverable", () => {
  assert.equal(decide({ task: null }).reason, "task_unreadable");
  assert.equal(decide({ task: { id: "x" } }).reason, "task_unreadable");
});

test("evidence contains only the inputs used", () => {
  const result = decide({ leaseExpired: true });
  assert.deepEqual(Object.keys(result.evidence).sort(), [
    "adapterSideEffects", "ageMs", "attempts", "autonomyLevel", "checkpoint", "leaseExpired", "status", "taskId"
  ]);
  assert.equal(result.evidence.taskId, "tsk_1");
  assert.equal(result.evidence.checkpoint.id, "ckp_1");
  assert.equal(result.evidence.checkpoint.verified, true);
});

test("never returns actionable true together with safe false", () => {
  const cases = [
    {},
    { checkpoint: null },
    { checkpoint: { verified: false, phase: "after_verified_step" } },
    { adapterSideEffects: true },
    { idempotencyMatches: false },
    { attempts: 9 },
    { autonomyLevel: 0 },
    { autonomyLevel: 4, leaseExpired: true }
  ];
  for (const overrides of cases) {
    const result = decide(overrides);
    assert.ok(!(result.actionable === true && result.safe === false), JSON.stringify(overrides));
  }
});

test("classifies transport failures as transient and retryable", () => {
  assert.equal(classifyFailure({ httpStatus: 503 }).class, "transient_infrastructure");
  assert.equal(classifyFailure({ message: "read ECONNRESET" }).retryable, true);
  assert.equal(classifyFailure({ code: "ETIMEDOUT" }).class, "transient_infrastructure");
});

test("classifies authentication and permission separately", () => {
  const auth = classifyFailure({ httpStatus: 401, message: "invalid token" });
  assert.equal(auth.class, "authentication");
  assert.equal(auth.retryable, false);

  const permission = classifyFailure({ httpStatus: 403, message: "forbidden: permission denied by policy" });
  assert.equal(permission.class, "permission");
  assert.equal(permission.retryable, false);
});

test("classifies database, worker crash, invalid task and verification", () => {
  assert.equal(classifyFailure({ message: "D1 query failed: no such table" }).class, "database");
  assert.equal(classifyFailure({ message: "lease lost for tsk_1" }).class, "worker_crash");
  assert.equal(classifyFailure({ message: "invalid_objective: empty" }).class, "invalid_task");
  const verification = classifyFailure({ message: "verification failed: evidence mismatch" });
  assert.equal(verification.class, "verification_failure");
  assert.equal(verification.retryable, false);
});

test("classifies adapter and external dependency failures", () => {
  assert.equal(classifyFailure({ message: "adapter repo.inspect threw ENOENT" }).class, "adapter_failure");
  assert.equal(classifyFailure({ message: "external dependency unavailable: upstream 502" }).class, "external_dependency");
});

test("an unclassified failure is not retried", () => {
  const result = classifyFailure({ message: "something odd happened" });
  assert.equal(result.retryable, false);
  assert.equal(result.reason, "unclassified_failure_is_not_retried");
  assert.equal(result.transient, false);
});

test("backoff doubles, is bounded, and is deterministic under injected randomness", () => {
  assert.equal(nextRetry({ attempts: 1, maxAttempts: 5, random: () => 0.5 }).delayMs, 1000);
  assert.equal(nextRetry({ attempts: 2, maxAttempts: 5, random: () => 0.5 }).delayMs, 2000);
  assert.equal(nextRetry({ attempts: 3, maxAttempts: 5, random: () => 0.5 }).delayMs, 4000);

  const low = nextRetry({ attempts: 2, baseMs: 1000, jitterRatio: 0.2, random: () => 0 });
  const high = nextRetry({ attempts: 2, baseMs: 1000, jitterRatio: 0.2, random: () => 1 });
  assert.equal(low.delayMs, 1600);
  assert.equal(high.delayMs, 2400);

  const capped = nextRetry({ attempts: 10, baseMs: 1000, maxMs: 5000, random: () => 0.5 });
  assert.equal(capped.retry, false);
  assert.equal(capped.ceilingHit, true);
});

test("backoff stops at the ceiling and for non-retryable classes", () => {
  const ceiling = nextRetry({ attempts: 3, maxAttempts: 3 });
  assert.deepEqual([ceiling.retry, ceiling.ceilingHit, ceiling.delayMs], [false, true, 0]);

  const auth = nextRetry({ attempts: 1, failureClass: "authentication" });
  assert.equal(auth.retry, false);
  assert.equal(auth.reason, "non_retryable_class:authentication");
});

test("delay is always a finite non-negative integer", () => {
  for (const random of [() => 0, () => 0.5, () => 1]) {
    for (const attempts of [1, 2, 5]) {
      const outcome = nextRetry({ attempts, random, baseMs: 333, jitterRatio: 0.9, maxMs: 10000 });
      assert.ok(Number.isInteger(outcome.delayMs));
      assert.ok(outcome.delayMs >= 0);
      assert.ok(outcome.delayMs <= 10000);
    }
  }
  const absurd = nextRetry({ attempts: 1, baseMs: 1e12, maxMs: 1e9, random: () => 1 });
  assert.ok(Number.isFinite(absurd.delayMs));
});

test("a working task with an unparseable timestamp is not treated as stalled", () => {
  const result = decide({ task: { id: "tsk_2", status: "working", updatedAt: "not-a-date" } });
  assert.equal(result.decision, "no_action");
  assert.equal(result.reason, "still_progressing");
  assert.equal(result.evidence.ageMs, null);
});
