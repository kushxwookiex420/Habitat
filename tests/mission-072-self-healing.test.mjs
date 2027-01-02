import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryIncidentRepository } from "../ax-incident-repository.mjs";
import { createIncidentService } from "../ax-recovery.mjs";
import {
  AUTONOMOUS_ACTIONS,
  createOwnerApproval,
  createSelfHealingService,
  classifyDiagnosis,
  proposalDigest
} from "../ax-self-healing.mjs";

/**
 * Mission 072 focused proof of the bounded self-healing foundation.
 * No network, no D1, no live staging action: memory incident repository and fake executors only.
 */

function harness({ actions = {}, policy = {} } = {}) {
  let clockMs = Date.parse("2027-01-02T08:00:00.000Z");
  const nowMs = () => clockMs;
  const now = () => new Date(clockMs).toISOString();
  const advance = ms => { clockMs += ms; };
  const auditEvents = [];
  const repository = createMemoryIncidentRepository();
  const incidents = createIncidentService({ repository, now });
  const service = createSelfHealingService({
    incidents,
    actions,
    audit: async entry => {
      auditEvents.push(entry);
      return { ok: true };
    },
    now,
    nowMs,
    policy
  });
  return { service, incidents, repository, auditEvents, advance, now, nowMs };
}

const dependencyFailure = {
  code: "econnrefused",
  message: "dependency read failed: connection refused"
};

test("1. an observed failure creates one persistent incident with evidence", async () => {
  const { service, incidents } = harness();
  const outcome = await service.observe({
    subsystem: "scheduler",
    operation: "bounded_tick",
    state: "FAILED",
    failure: { code: "duration_exceeded", message: "previous tick exceeded its bound" },
    evidenceRefs: ["tick:tick_517e1480", "status:scheduler.failed"],
    detail: "The most recent tick exceeded its bound."
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.state, "FAILED");
  assert.equal(outcome.created, true);
  assert.equal(outcome.incident.status, "open");
  assert.match(outcome.incident.id, /^inc_/);
  assert.equal(outcome.incident.fingerprint, "scheduler.duration_exceeded:scheduler");
  assert.equal(outcome.incident.subsystem, "scheduler");
  assert.equal(outcome.incident.occurrences, 1);
  assert.deepEqual(outcome.incident.evidenceRefs, ["tick:tick_517e1480", "status:scheduler.failed"]);
  assert.equal(outcome.health.consecutiveFailures, 1);
  assert.equal(outcome.health.durationMs, 0);
  const listed = await incidents.list({ status: "open" });
  assert.equal(listed.incidents.length, 1);
});

test("2. repeated observations do not create duplicate incidents and track count and duration", async () => {
  const { service, incidents, advance } = harness();
  const input = {
    subsystem: "database",
    operation: "read",
    state: "FAILED",
    failure: dependencyFailure,
    evidenceRefs: ["db:probe:1"]
  };
  const first = await service.observe(input);
  advance(1_500);
  const second = await service.observe({ ...input, observedAt: undefined });
  advance(2_000);
  const third = await service.observe({ ...input, evidenceRefs: ["db:probe:2"] });
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.incident.id, first.incident.id);
  assert.equal(third.incident.id, first.incident.id);
  assert.equal(third.incident.occurrences, 3);
  const listed = await incidents.list({ status: "open" });
  assert.equal(listed.incidents.length, 1, "one fingerprint -> one incident");
  assert.ok(third.incident.evidenceRefs.includes("db:probe:1"));
  assert.ok(third.incident.evidenceRefs.includes("db:probe:2"));
  assert.equal(third.health.consecutiveFailures, 3);
  assert.ok(third.health.durationMs >= 3_500, "failure duration is measured from first failure");
});

test("3. diagnosis uses evidence and distinguishes classes and unobserved operations", async () => {
  const base = { subsystem: "scheduler", operation: "tick", observed: true, state: "FAILED", evidenceRefs: ["ev:1"] };
  assert.equal(classifyDiagnosis({ ...base, failure: { code: "etimedout", message: "timeout" }, occurrences: 1 }).category, "transient");
  assert.equal(classifyDiagnosis({ ...base, failure: { code: "etimedout", message: "timeout" }, occurrences: 4 }).category, "persistent");
  assert.equal(classifyDiagnosis({ ...base, failure: { code: "invalid_configuration", message: "HABITAT_X missing" } }).category, "configuration");
  assert.equal(classifyDiagnosis({ ...base, failure: { code: "econnrefused", message: "upstream dependency unavailable" } }).category, "dependency");
  assert.equal(classifyDiagnosis({ ...base, failure: { code: "forbidden", httpStatus: 403, message: "permission denied" } }).category, "authorization");
  assert.equal(classifyDiagnosis({ ...base, failure: { code: "owner_required_for_raise", message: "approval required" } }).category, "safety");

  const unobserved = classifyDiagnosis({ subsystem: "device_bridge", operation: "checkin", observed: false });
  assert.equal(unobserved.category, "unknown");
  assert.equal(unobserved.observed, false);
  assert.equal(unobserved.retryable, false);

  const noEvidence = classifyDiagnosis({ subsystem: "recovery", incident: { kind: "recovery.failed", occurrences: 1 } });
  assert.equal(noEvidence.category, "unknown", "no evidence means no guessed diagnosis");
  assert.equal(noEvidence.observed, false);

  const { service } = harness();
  const observed = await service.observe({
    subsystem: "scheduler",
    operation: "tick",
    state: "FAILED",
    failure: dependencyFailure,
    evidenceRefs: ["tick:evidence"]
  });
  const diagnosed = await service.diagnose(observed.incident.id);
  assert.equal(diagnosed.ok, true);
  assert.equal(diagnosed.diagnosis.category, "dependency");
  assert.equal(diagnosed.diagnosis.subsystem, "scheduler");
  assert.equal(diagnosed.diagnosis.failedOperation, "tick");
  assert.deepEqual(diagnosed.diagnosis.evidence.refs, ["tick:evidence"]);
  assert.equal(diagnosed.diagnosis.observed, true);
});

test("4. a safe repair proposal includes every required field", async () => {
  const { service } = harness();
  const observed = await service.observe({
    subsystem: "database",
    operation: "read",
    state: "FAILED",
    failure: dependencyFailure,
    evidenceRefs: ["db:probe:1"]
  });
  const proposed = await service.proposeRepair(observed.incident.id);
  assert.equal(proposed.ok, true);
  const p = proposed.proposal;
  assert.match(p.proposalId, /^prop_/);
  assert.equal(p.incidentId, observed.incident.id);
  assert.equal(p.evidence.observed, true);
  assert.deepEqual(p.evidence.refs, ["db:probe:1"]);
  assert.equal(p.diagnosis.category, "dependency");
  assert.equal(p.intendedAction, "recheck_dependency");
  assert.equal(p.risk, "low");
  assert.equal(p.permission, "autonomous_low_risk");
  assert.equal(p.requiresApproval, false);
  assert.equal(p.autonomous, true);
  assert.ok(p.expectedResult.postcondition.length > 10);
  assert.ok(p.timeoutMs >= 1 && p.timeoutMs <= 30_000);
  assert.ok(p.maxAttempts >= 1 && p.retryLimit === p.maxAttempts);
  assert.ok(p.containment.length > 10 && p.rollback.length > 10);
  assert.equal(p.estimatedCostUsd, 0);
  assert.ok(AUTONOMOUS_ACTIONS.includes(p.intendedAction));
  assert.equal(p.autonomous, true);
});

test("5. an allowed repair respects its timeout and retry budget", async () => {
  let calls = 0;
  let verdict = false;
  const { service, incidents, advance } = harness({
    policy: { cooldownMs: 1_000 },
    actions: {
      retry_read_only: {
        idempotentReadOnly: true,
        timeoutMs: 30,
        maxAttempts: 2,
        execute: async () => {
          calls += 1;
          await new Promise(resolve => setTimeout(resolve, 5));
          return { ok: verdict, detail: "read-only result" };
        },
        verify: async () => ({ verified: verdict, detail: verdict ? "result confirmed" : "result missing" })
      }
    }
  });
  const observed = await service.observe({
    subsystem: "database",
    operation: "read",
    state: "FAILED",
    failure: dependencyFailure,
    evidenceRefs: ["db:1"]
  });
  const proposed = await service.proposeRepair(observed.incident.id, { action: "retry_read_only" });
  assert.equal(proposed.proposal.intendedAction, "retry_read_only");

  const first = await service.executeRepair(proposed.proposal.proposalId);
  assert.equal(first.ok, false);
  assert.equal(first.code, "repair_failed");
  assert.equal(calls, 1);

  const tooSoon = await service.executeRepair(proposed.proposal.proposalId);
  assert.equal(tooSoon.ok, false);
  assert.equal(tooSoon.code, "repair_cooldown", "immediate retry is blocked by the cooldown");
  assert.equal(calls, 1);

  advance(2_000);
  const second = await service.executeRepair(proposed.proposal.proposalId);
  assert.equal(second.ok, false);
  assert.equal(calls, 2, "retry used exactly one more attempt inside the budget");

  advance(2_000);
  const exhausted = await service.executeRepair(proposed.proposal.proposalId);
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.code, "retry_budget_exhausted");
  assert.equal(calls, 2, "no execution past the retry budget");

  const incident = await incidents.get(observed.incident.id);
  assert.equal(incident.status, "open");
  assert.equal(incident.recovery.selfHealing.attempts.length, 2);
  assert.ok(incident.recovery.selfHealing.attempts.every(item => item.timeoutMs === 30));

  // Timeout is enforced independently of the retry budget.
  let stuckCalls = 0;
  const timeoutHarness = harness({
    policy: { cooldownMs: 1_000 },
    actions: {
      recheck_dependency: {
        timeoutMs: 25,
        execute: async () => { stuckCalls += 1; return new Promise(() => {}); },
        verify: async () => ({ verified: true })
      }
    }
  });
  const stuckObserved = await timeoutHarness.service.observe({
    subsystem: "database", operation: "read", state: "FAILED", failure: dependencyFailure, evidenceRefs: ["db:2"]
  });
  const stuckProposal = await timeoutHarness.service.proposeRepair(stuckObserved.incident.id);
  const started = Date.now();
  const timedOut = await timeoutHarness.service.executeRepair(stuckProposal.proposal.proposalId);
  const elapsed = Date.now() - started;
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.code, "repair_timeout");
  assert.equal(stuckCalls, 1);
  assert.ok(elapsed < 1_000, "bounded wait respected the 25ms timeout");
  assert.equal(timedOut.attempt.result, "timeout");
});

test("6. a prohibited action is always blocked", async () => {
  let called = 0;
  const { service } = harness();
  const register = service.registerAction("deploy_production", {
    execute: async () => { called += 1; return { ok: true }; },
    verify: async () => ({ verified: true })
  });
  assert.equal(register.ok, false);
  assert.equal(register.code, "action_prohibited");

  const observed = await service.observe({
    subsystem: "api", operation: "deploy", state: "FAILED", failure: { code: "deploy_failed", message: "deploy failed" }, evidenceRefs: ["api:1"]
  });
  const proposed = await service.proposeRepair(observed.incident.id, { action: "deploy_production" });
  assert.equal(proposed.ok, true);
  assert.equal(proposed.proposal.risk, "prohibited");
  assert.equal(proposed.proposal.permission, "never");
  assert.equal(proposed.proposal.autonomous, false);
  const outcome = await service.executeRepair(proposed.proposal.proposalId, {
    approval: createOwnerApproval(proposed.proposal, { approvedBy: "owner:test" })
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "action_prohibited");
  assert.equal(called, 0, "prohibited handler never runs, even with an approval object");
});

test("7. an approval-required action cannot execute without exact single-use owner approval", async () => {
  let calls = 0;
  const { service } = harness({
    actions: {
      acknowledge_scheduler_overrun: {
        execute: async () => { calls += 1; return { ok: true, detail: "bounded tick completed" }; },
        verify: async () => ({ verified: true, detail: "fresh ok tick in ledger" })
      }
    }
  });
  const observed = await service.observe({
    subsystem: "scheduler",
    operation: "bounded_tick",
    state: "FAILED",
    failure: { code: "duration_exceeded", message: "previous tick exceeded its bound; owner acknowledgement required" },
    evidenceRefs: ["tick:tick_517e1480", "status:scheduler.failed"]
  });
  const proposed = await service.proposeRepair(observed.incident.id);
  assert.equal(proposed.proposal.intendedAction, "acknowledge_scheduler_overrun");
  assert.equal(proposed.proposal.requiresApproval, true);
  assert.equal(proposed.proposal.permission, "owner_approval");
  assert.equal(proposed.proposal.autonomous, false);

  const noApproval = await service.executeRepair(proposed.proposal.proposalId);
  assert.equal(noApproval.ok, false);
  assert.equal(noApproval.code, "owner_approval_required");
  assert.equal(calls, 0);

  const wrong = createOwnerApproval(proposed.proposal, { approvedBy: "owner:test" });
  wrong.action = "other_action";
  const invalid = await service.executeRepair(proposed.proposal.proposalId, { approval: wrong });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, "owner_approval_invalid");
  assert.equal(calls, 0);

  const approval = createOwnerApproval(proposed.proposal, { approvedBy: "owner:test" });
  assert.equal(approval.proposalDigest, proposalDigest(proposed.proposal));
  const approved = await service.executeRepair(proposed.proposal.proposalId, { approval, actor: "owner:test" });
  assert.equal(approved.ok, true);
  assert.equal(approved.code, "repair_verified");
  assert.equal(calls, 1);
  assert.equal(approved.incident.status, "resolved");
  assert.equal(approved.incident.recovery.verification.verified, true);
  assert.equal(approved.attempt.authorization.type, "owner_approval");
  assert.equal(approved.attempt.authorization.approvedBy, "owner:test");
});

test("7b. an approval is single-use and cannot be used again after a failed attempt", async () => {
  let calls = 0;
  const { service } = harness({
    actions: {
      acknowledge_scheduler_overrun: {
        execute: async () => { calls += 1; return { ok: false, detail: "tick refused" }; },
        verify: async () => ({ verified: false, detail: "no fresh ok tick" })
      }
    }
  });
  const observed = await service.observe({
    subsystem: "scheduler",
    operation: "bounded_tick",
    state: "FAILED",
    failure: { code: "duration_exceeded", message: "overrun requires acknowledgement" },
    evidenceRefs: ["tick:2"]
  });
  const proposed = await service.proposeRepair(observed.incident.id);
  const approval = createOwnerApproval(proposed.proposal, { approvedBy: "owner:test" });
  const first = await service.executeRepair(proposed.proposal.proposalId, { approval });
  assert.equal(first.ok, false);
  assert.equal(first.code, "repair_failed");
  assert.equal(calls, 1);
  const reused = await service.executeRepair(proposed.proposal.proposalId, { approval });
  assert.equal(reused.ok, false);
  assert.ok(["owner_approval_reused", "retry_budget_exhausted"].includes(reused.code));
  assert.equal(calls, 1, "a consumed approval never authorizes a second call");
});

test("8. failed repairs remain visible with attempt evidence", async () => {
  const { service, incidents, auditEvents } = harness({
    actions: {
      recheck_dependency: {
        execute: async () => { throw new Error("dependency failed with token=sk-supersecret12345"); },
        verify: async () => ({ verified: true })
      }
    }
  });
  const observed = await service.observe({
    subsystem: "database", operation: "read", state: "FAILED", failure: dependencyFailure, evidenceRefs: ["db:secret-ref"]
  });
  const proposed = await service.proposeRepair(observed.incident.id);
  const outcome = await service.executeRepair(proposed.proposal.proposalId);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "repair_failed");
  assert.equal(outcome.proposal.status, "failed");
  const current = await incidents.get(observed.incident.id);
  assert.equal(current.status, "open", "failed repair does not close the incident");
  const attempts = current.recovery.selfHealing.attempts;
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].result, "failed");
  assert.equal(attempts[0].code, "repair_failed");
  assert.match(attempts[0].detail, /token=\[redacted\]/);
  assert.equal(JSON.stringify(current).includes("sk-supersecret12345"), false, "secret never persists in incident history");
  const listed = await incidents.list({ status: "open" });
  assert.equal(listed.incidents.length, 1);
  assert.ok(auditEvents.some(entry => entry.event === "repair.failed" && entry.result === "failed"));
});

test("9. success requires an independently verified postcondition", async () => {
  let verifyResult = { verified: false, detail: "independent read still fails" };
  const { service, incidents, auditEvents } = harness({
    actions: {
      recheck_dependency: {
        execute: async () => ({ ok: true, detail: "handler claims success" }),
        verify: async () => verifyResult
      }
    }
  });
  const observed = await service.observe({
    subsystem: "database", operation: "read", state: "FAILED", failure: dependencyFailure, evidenceRefs: ["db:verify"]
  });
  const proposed = await service.proposeRepair(observed.incident.id);
  const unverified = await service.executeRepair(proposed.proposal.proposalId);
  assert.equal(unverified.ok, false);
  assert.equal(unverified.code, "postcondition_not_verified");
  assert.equal(unverified.incident.status, "open", "action success claim is not enough");
  assert.equal(unverified.attempt.result, "unverified");

  const { service: service2, incidents: incidents2, auditEvents: audit2 } = harness({
    actions: {
      recheck_dependency: {
        execute: async () => ({ ok: true, detail: "dependency read succeeded" }),
        verify: async () => ({ verified: true, detail: "independent read confirmed", evidenceRefs: ["db:verify:after"] })
      }
    }
  });
  const observed2 = await service2.observe({
    subsystem: "database", operation: "read", state: "FAILED", failure: dependencyFailure, evidenceRefs: ["db:verify:before"]
  });
  const proposed2 = await service2.proposeRepair(observed2.incident.id);
  const verified = await service2.executeRepair(proposed2.proposal.proposalId);
  assert.equal(verified.ok, true);
  assert.equal(verified.code, "repair_verified");
  assert.equal(verified.attempt.result, "verified");
  assert.equal(verified.attempt.postcondition.verified, true);
  assert.deepEqual(verified.attempt.postcondition.evidenceRefs, ["db:verify:after"]);
  const current = await incidents2.get(observed2.incident.id);
  assert.equal(current.status, "resolved");
  assert.equal(current.recovery.verification.verified, true);
  assert.equal(current.recovery.selfHealing.attempts.length, 1);
  assert.ok(audit2.some(entry => entry.event === "repair.verified"));
  assert.equal(auditEvents.length > 0, true);
});

test("10. repeated automatic repair loops are prevented", async () => {
  let calls = 0;
  const { service, incidents, advance } = harness({
    policy: { cooldownMs: 2_000, maxIncidentAttempts: 2 },
    actions: {
      recheck_dependency: {
        timeoutMs: 50,
        maxAttempts: 2,
        execute: async () => { calls += 1; return { ok: true }; },
        verify: async () => ({ verified: false, detail: "still broken" })
      }
    }
  });
  const observed = await service.observe({
    subsystem: "database", operation: "read", state: "FAILED", failure: dependencyFailure, evidenceRefs: ["db:loop"]
  });
  const proposed = await service.proposeRepair(observed.incident.id);
  const first = await service.executeRepair(proposed.proposal.proposalId);
  assert.equal(first.ok, false);
  const immediate = await service.executeRepair(proposed.proposal.proposalId);
  assert.equal(immediate.code, "repair_cooldown");
  assert.equal(calls, 1);

  advance(3_000);
  const second = await service.executeRepair(proposed.proposal.proposalId);
  assert.equal(second.ok, false);
  assert.equal(calls, 2);
  advance(3_000);
  const blocked = await service.executeRepair(proposed.proposal.proposalId);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "retry_budget_exhausted");
  assert.equal(blocked.proposal.status, "budget_exhausted");
  assert.equal(calls, 2, "the loop stops once the budget is exhausted");
  const current = await incidents.get(observed.incident.id);
  assert.equal(current.status, "open");
  assert.equal(current.recovery.selfHealing.attempts.length, 2);
});

test("11. UNKNOWN never becomes HEALTHY merely because a check was skipped", async () => {
  const { service, incidents } = harness();
  const skipped = await service.observe({ subsystem: "device_bridge", operation: "checkin", observed: false });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.state, "UNKNOWN");
  assert.equal(skipped.incident, null);
  assert.equal(skipped.health.lastSuccessfulAt, null);

  const noState = await service.observe({ subsystem: "device_bridge" });
  assert.equal(noState.state, "UNKNOWN");

  const healthyWithoutEvidence = await service.observe({ subsystem: "device_bridge", state: "HEALTHY" });
  assert.equal(healthyWithoutEvidence.state, "UNKNOWN", "a health claim without evidence stays UNKNOWN");

  const healthyFlagWithoutEvidence = await service.observe({ subsystem: "device_bridge", healthy: true, evidence: {} });
  assert.equal(healthyFlagWithoutEvidence.state, "UNKNOWN");

  const observedHealthy = await service.observe({
    subsystem: "device_bridge",
    operation: "checkin",
    state: "HEALTHY",
    evidence: { paired: 1, recent: true }
  });
  assert.equal(observedHealthy.state, "HEALTHY");
  assert.ok(observedHealthy.health.evidenceRefs.length > 0);
  assert.notEqual(observedHealthy.health.lastSuccessfulAt, null);

  const report = service.health();
  assert.equal(report.counts.unknown, 0);
  assert.equal(report.counts.healthy, 1);
  const listed = await incidents.list({ status: "open" });
  assert.equal(listed.incidents.length, 0, "skipped checks do not create fake incidents");
});

test("12. audit history is preserved without exposing secrets", async () => {
  const { service, auditEvents, incidents } = harness({
    actions: {
      recheck_dependency: {
        execute: async () => ({ ok: false, detail: "failed with Bearer abcdefghijklmnop and gh" + "p_1234567890abcdef and token=topsecret" }),
        verify: async () => ({ verified: false, detail: "no change" })
      }
    }
  });
  const observed = await service.observe({
    subsystem: "database",
    operation: "read",
    state: "FAILED",
    failure: { code: "econnrefused", message: "Bearer superSecretBearerValue token=hidden123" },
    evidenceRefs: ["db:probe?api_key=evidenceSecret123", "safe:ref"],
    detail: "failed with sk-proj-secretvalue12345"
  });
  const proposed = await service.proposeRepair(observed.incident.id);
  const failed = await service.executeRepair(proposed.proposal.proposalId, { actor: "self-healing" });
  assert.equal(failed.ok, false);
  const history = service.auditHistory();
  assert.ok(history.length >= 3, "proposed, started and failed are audited");
  assert.ok(history.some(entry => entry.event === "repair.proposed"));
  assert.ok(history.some(entry => entry.event === "repair.started" && entry.actor === "self-healing"));
  assert.ok(history.some(entry => entry.event === "repair.failed" && entry.authorization === "autonomous_policy"));
  for (const entry of history) {
    assert.ok(entry.at && entry.event && entry.actor);
    assert.equal(typeof entry.authorization === "string" || entry.authorization === null, true);
  }
  assert.ok(auditEvents.length >= history.length, "external audit sink received the history");
  const serialized = JSON.stringify({ history, auditEvents });
  for (const secret of ["superSecretBearerValue", "hidden123", "evidenceSecret123", "sk-proj-secretvalue12345", "topsecret", "ghp_1234567890abcdef"]) {
    assert.equal(serialized.includes(secret), false, "secret must be redacted: " + secret);
  }
  const incident = await incidents.get(observed.incident.id);
  const incidentJson = JSON.stringify(incident);
  for (const secret of ["superSecretBearerValue", "hidden123", "evidenceSecret123", "sk-proj-secretvalue12345"]) {
    assert.equal(incidentJson.includes(secret), false, "secret must not persist in incident: " + secret);
  }
});

test("13. releasing an expired lease requires proof of expiry, ownership and non-destructive state", async () => {
  let released = 0;
  const { service, incidents, advance } = harness({
    actions: {
      release_expired_lease: {
        execute: async ({ context }) => { released += 1; return { ok: true, detail: "released " + context.lease.leaseId }; },
        verify: async ({ context }) => ({ verified: released === 1, detail: "lease released: " + context.lease.leaseId })
      }
    }
  });
  const observed = await service.observe({
    subsystem: "task_queue", operation: "claim", state: "DEGRADED", failure: { code: "lease_expired", message: "lease expired" }, evidenceRefs: ["lease:1"]
  });
  const proposed = await service.proposeRepair(observed.incident.id, { action: "release_expired_lease" });
  assert.equal(proposed.proposal.intendedAction, "release_expired_lease");
  const futureIso = new Date(Date.parse("2027-01-02T09:00:00.000Z")).toISOString();
  const expiredIso = new Date(Date.parse("2027-01-02T07:59:00.000Z")).toISOString();
  const missing = await service.executeRepair(proposed.proposal.proposalId);
  assert.equal(missing.code, "preconditions_not_met");
  const future = await service.executeRepair(proposed.proposal.proposalId, {
    context: { lease: { leaseId: "lease-1", owner: "worker-1", expiresAt: futureIso, ownershipVerified: true, destructive: false } }
  });
  assert.equal(future.code, "preconditions_not_met");
  const unverified = await service.executeRepair(proposed.proposal.proposalId, {
    context: { lease: { leaseId: "lease-1", owner: "worker-1", expiresAt: expiredIso, ownershipVerified: false, destructive: false } }
  });
  assert.equal(unverified.code, "preconditions_not_met");
  const destructive = await service.executeRepair(proposed.proposal.proposalId, {
    context: { lease: { leaseId: "lease-1", owner: "worker-1", expiresAt: expiredIso, ownershipVerified: true, destructive: true } }
  });
  assert.equal(destructive.code, "preconditions_not_met");
  assert.equal(released, 0);
  advance(1_000);
  const allowed = await service.executeRepair(proposed.proposal.proposalId, {
    context: { lease: { leaseId: "lease-1", owner: "worker-1", expiresAt: expiredIso, ownershipVerified: true, destructive: false } }
  });
  assert.equal(allowed.ok, true);
  assert.equal(released, 1);
  assert.equal(allowed.incident.status, "resolved");
});

test("14. a verified repair records regression evidence when the same fault returns", async () => {
  const { service, incidents, advance } = harness({
    actions: {
      recheck_dependency: {
        execute: async () => ({ ok: true }),
        verify: async () => ({ verified: true })
      }
    }
  });
  const observed = await service.observe({
    subsystem: "database", operation: "read", state: "FAILED", failure: dependencyFailure, evidenceRefs: ["db:before"]
  });
  const proposed = await service.proposeRepair(observed.incident.id);
  const repaired = await service.executeRepair(proposed.proposal.proposalId);
  assert.equal(repaired.ok, true);
  assert.equal(repaired.incident.status, "resolved");
  const healthy = await service.observe({
    subsystem: "database", operation: "read", state: "HEALTHY", evidence: { reachable: true }
  });
  assert.equal(healthy.state, "HEALTHY");

  advance(5_000);
  const regressed = await service.observe({
    subsystem: "database",
    operation: "read",
    state: "FAILED",
    failure: dependencyFailure,
    evidenceRefs: ["db:after-regression"]
  });
  assert.equal(regressed.reopened, true);
  assert.equal(regressed.incident.id, observed.incident.id, "persistent incident identity is retained");
  assert.equal(regressed.incident.status, "open");
  assert.equal(regressed.incident.regressionCount, 1);
  assert.equal(regressed.incident.regressions.length, 1);
  assert.ok(regressed.incident.regressions[0].previousResolvedAt);
  assert.ok(regressed.incident.lastRecovery, "previous repair is kept as regression evidence");
  assert.ok(regressed.incident.evidenceRefs.includes("db:after-regression"));
  assert.equal(regressed.created, false);
  const current = await incidents.get(observed.incident.id);
  assert.equal(current.status, "open");
  assert.equal(current.regressionCount, 1);
});
