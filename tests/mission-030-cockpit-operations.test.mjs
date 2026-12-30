import test from "node:test";
import assert from "node:assert/strict";
import { buildCockpitPayload } from "../ax-cockpit.mjs";

function statusFixture() {
  return {
    ok: true,
    generatedAt: "2026-12-29T18:00:00.000Z",
    commit: "abc123",
    components: {
      backend: { state: "healthy" },
      environment: { name: "staging" },
      tasks: { total: 3, queued: 0, claimed: 0, running: 0, completed: 2, failed: 1, blocked: 0, other: 0 },
      recovery: { state: "observed", lastSuccessfulRunAt: "2026-12-29T17:55:00.000Z" },
      scheduler: { state: "healthy", enabled: true }
    }
  };
}

test("operations separate live staging health from local test health and keep missing inputs unknown", () => {
  const payload = buildCockpitPayload({
    status: statusFixture(),
    scheduler: { enabled: true, state: "healthy" },
    controls: { state: "running", limits: {} },
    queue: { eligible: 1, blocked: 0, stale: false },
    now: "2026-12-29T18:01:00.000Z"
  });
  assert.equal(payload.operations.liveStagingHealth.environment, "staging");
  assert.equal(payload.operations.liveStagingHealth.isStaging, true);
  assert.equal(payload.operations.liveStagingHealth.state, "healthy");
  assert.equal(payload.operations.localTestHealth.status, "unknown", "local tests are never inferred from live health");
  assert.equal(payload.operations.dropPilot, null);
  assert.equal(payload.operations.lastSuccessfulAutonomousTask.observed, false);

  const local = buildCockpitPayload({
    status: statusFixture(),
    scheduler: { enabled: true, state: "healthy" },
    localTests: { status: "passed", passed: 61, failed: 0, generatedAt: "2026-12-29T17:58:00.000Z", scope: "focused Mission 029/030 tests" }
  });
  assert.equal(local.operations.localTestHealth.status, "passed");
  assert.equal(local.operations.localTestHealth.passed, 61);
  assert.equal(local.operations.liveStagingHealth.state, "healthy", "a local pass does not change live staging state");

  const defaulted = buildCockpitPayload({ status: { ok: true, components: {} } });
  assert.equal(defaulted.operations.liveStagingHealth.state, "unknown");
  assert.equal(defaulted.operations.agentExecutionHealth.available, false);
  assert.equal(defaulted.operations.verifierHealth.ready, null);
  assert.equal(defaulted.operations.localTestHealth.status, "unknown");
});

test("operations copy provider gateway, verifier, approvals, failures and last task without inventing", () => {
  const providerGateway = {
    executionEnabled: false,
    readyForDispatch: false,
    durable: "initialized",
    providers: { count: 0, ids: [] },
    activeExecutions: 0,
    counts: { total: 0, verified: 0 },
    reasons: ["provider_adapters_missing"],
    verifier: { mode: "durable-artifacts", verifierId: "verifier:durable-artifacts", ready: true, durable: true },
    gateway: { ok: true, executionEnabled: false }
  };
  const income = {
    generatedAt: "2026-12-29T18:00:00.000Z",
    cycleId: "cyc_test",
    dashboard: {
      actualSales: { status: "orders_not_supplied", verified: false, orders: null, grossSalesCents: null, contributionProfitCents: null, trafficVerified: false, note: "No orders dataset supplied; totals are unknown, not zero." },
      estimatedOpportunity: { verifiedEconomicsEligibleCount: 0, bookkeepingCandidateCount: 60 },
      pendingOwnerApprovals: [{ id: "approval:dp1", title: "Connect Shopify orders", reason: "No verified order ledger", kind: "missing_demand_and_analytics_evidence" }]
    },
    catalogAudit: {
      researchCandidates: [{ handle: "car-trunk-organizer", title: "Car Trunk Organizer", sellingPriceCents: 7237, bookkeepingSpreadCents: 2895, researchPriorityScore: 72 }]
    },
    issues: [
      { id: "iss_1", kind: "missing_demand_and_analytics_evidence", severity: "high", title: "Actual orders unverified", ownerApprovalRequired: true },
      { id: "iss_2", kind: "new_products_unreviewed", severity: "low", title: "New products", ownerApprovalRequired: false }
    ],
    tests: { readyForOwnerApproval: false },
    secret: "should-not-be-copied"
  };
  const payload = buildCockpitPayload({
    status: statusFixture(),
    scheduler: { enabled: true, state: "healthy" },
    controls: { state: "running", limits: {} },
    queue: { eligible: 0, blocked: 0, stale: false },
    approvals: { count: 1, pending: [{ id: "task-approval" }] },
    exceptions: [{ kind: "scheduler_stale" }],
    failures: [{ kind: "task_failed", taskId: "tsk_1" }],
    providerGateway,
    income,
    lastAutonomousTask: { id: "tsk_30", title: "Harmless staging task", status: "completed", adapter: "agent.run", completedAt: "2026-12-29T17:59:00.000Z" }
  });
  const ops = payload.operations;
  assert.equal(ops.agentExecutionHealth.executionEnabled, false);
  assert.equal(ops.agentExecutionHealth.readyForDispatch, false);
  assert.deepEqual(ops.agentExecutionHealth.reasons, ["provider_adapters_missing"]);
  assert.equal(ops.verifierHealth.ready, true);
  assert.equal(ops.verifierHealth.verifierId, "verifier:durable-artifacts");
  assert.equal(ops.pendingOwnerApprovals.cockpit, 1);
  assert.equal(ops.pendingOwnerApprovals.droppilot, 1);
  assert.equal(ops.pendingOwnerApprovals.total, 2);
  assert.equal(ops.dropPilot.actualSales.verified, false);
  assert.equal(ops.dropPilot.actualSales.orders, null, "absent orders stay null in the cockpit");
  assert.equal(ops.dropPilot.actualSales.grossSalesCents, null, "absent gross sales stay null in the cockpit");
  assert.equal(ops.dropPilot.actualSales.contributionProfitCents, null);
  assert.equal(ops.dropPilot.researchOpportunities[0].label, "BOOKKEEPING_SPREAD_UNVERIFIED");
  assert.equal(ops.dropPilot.researchOpportunities[0].researchPriorityScore, 72);
  assert.equal(ops.failedOrBlockedWork.count, 3, "exception + failure + high/owner-approval income issue");
  assert.equal(ops.lastSuccessfulAutonomousTask.id, "tsk_30");
  assert.equal(ops.lastSuccessfulAutonomousTask.verified, null, "verification is not assumed from a completed status");
  const text = JSON.stringify(payload);
  assert.equal(text.includes("should-not-be-copied"), false, "unselected income fields never enter the payload");
});

test("bridge-shaped status keeps scheduler overrun acknowledgement in approval requirements", () => {
  const status = statusFixture();
  delete status.components.scheduler;
  const payload = buildCockpitPayload({
    status,
    scheduler: { enabled: true, state: "failed", overrunBlocked: true, acknowledgementRequired: true, stale: true },
    controls: { state: "running", limits: {} },
    queue: { eligible: 0, blocked: 0, stale: false }
  });
  assert.ok(payload.operations.diagnoses.blockers.includes("scheduler_acknowledgement_required"));
  assert.ok(payload.operations.approvalRequirements.items.includes("scheduler_overrun_acknowledgement"));
});

test("configured but unreadable local test or income files report unavailable, not healthy", () => {
  const payload = buildCockpitPayload({
    status: statusFixture(),
    scheduler: { enabled: true, state: "healthy" },
    localTests: { __unreadable: true },
    income: { __unreadable: true }
  });
  assert.equal(payload.operations.localTestHealth.status, "unavailable");
  assert.equal(payload.operations.dropPilot.available, false);
  assert.equal(payload.operations.dropPilot.note, "The configured income report could not be read.");
});
