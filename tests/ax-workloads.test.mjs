import test from "node:test";
import assert from "node:assert/strict";
import {
  APPROVAL_KIND_FOR_ACTION,
  EXTERNAL_ACTION_KINDS,
  WORKLOAD_KINDS,
  WORKLOAD_LIBRARY,
  defineWorkload,
  describeWorkloads,
  economics,
  planWorkload,
  requiresApproval,
  validateWorkload,
  workloadIdFor
} from "../ax-workloads.mjs";

const NOW = "2026-12-06T12:00:00.000Z";
const now = () => NOW;

test("the eight workload kinds are all shipped", () => {
  assert.equal(WORKLOAD_KINDS.length, 8);
  assert.deepEqual(Object.keys(WORKLOAD_LIBRARY).sort(), [...WORKLOAD_KINDS].sort());
  for (const kind of WORKLOAD_KINDS) {
    const workload = WORKLOAD_LIBRARY[kind];
    assert.ok(workload, kind + " must be defined");
    assert.equal(workload.kind, kind);
    assert.equal(workload.adapter, null, kind + " must not claim a read-only adapter it does not have");
    assert.equal(workload.externalActions.length, 0, kind + " must declare no external action");
    assert.equal(requiresApproval(workload), false);
    assert.equal(workload.economics.estimate, true);
  }
  assert.equal(describeWorkloads().ready.length, 8);
});

test("economics returns a labelled estimate with a margin", () => {
  const result = economics({
    expectedRevenueMinor: 10000,
    expectedCostMinor: 4000,
    currency: "USD",
    assumptions: ["Price taken from the current listing."]
  });
  assert.equal(result.ok, true);
  assert.equal(result.estimate.estimate, true);
  assert.equal(result.estimate.basis, "estimate");
  assert.equal(result.estimate.expectedMarginMinor, 6000);
  assert.equal(result.estimate.marginPercent, 60);
  assert.match(result.estimate.disclaimer, /estimate/i);
  assert.equal(result.estimate.assumptions.length, 1);
});

test("zero revenue reports an unknown margin instead of a division by zero", () => {
  const result = economics({ expectedRevenueMinor: 0, expectedCostMinor: 500 });
  assert.equal(result.ok, true);
  assert.equal(result.estimate.marginPercent, null);
  assert.equal(result.estimate.expectedMarginMinor, -500);
});

test("economics refuses impossible amounts", () => {
  assert.equal(economics({ expectedRevenueMinor: -1 }).code, "economics_amount_invalid");
  assert.equal(economics({ expectedCostMinor: 1.5 }).code, "economics_amount_invalid");
  assert.equal(economics({ expectedRevenueMinor: 100_000_001 }).code, "economics_amount_absurd");
  assert.equal(economics({ currency: "usd" }).code, "economics_currency_invalid");
  assert.equal(economics({ assumptions: new Array(13).fill("a") }).code, "economics_assumptions_invalid");
  assert.equal(economics({ assumptions: [42] }).code, "economics_assumptions_invalid");
});

test("a workload with external actions is consequential and needs approval", () => {
  const created = defineWorkload({
    kind: "listing_analysis",
    objective: "Update the listing title for the assigned product.",
    externalActions: [{ kind: "listing_change", target: "listing:123" }],
    economics: { expectedRevenueMinor: 5000, expectedCostMinor: 0, assumptions: ["Illustrative."] }
  });
  assert.equal(created.ok, true, JSON.stringify(created.problems));
  assert.equal(created.workload.riskClass, "consequential_external");
  assert.equal(requiresApproval(created.workload), true);
  assert.equal(created.workload.externalActions[0].approvalKind, "publish");
  assert.equal(created.workload.externalActions[0].blocked, true);
});

test("declaring external actions while claiming to be read-only is refused", () => {
  const created = defineWorkload({
    kind: "draft_creation",
    objective: "Publish the draft to the channel.",
    adapter: "runtime.health",
    riskClass: "read_only",
    externalActions: [{ kind: "publish", target: "channel:main" }]
  });
  assert.equal(created.ok, false);
  assert.equal(created.code, "risk_class_inconsistent");
});

test("unknown fields, kinds, adapters and actions are refused", () => {
  assert.equal(defineWorkload({ kind: "research", objective: "Do research", surprise: 1 }).code, "unknown_field");
  assert.equal(defineWorkload({ kind: "teleportation", objective: "Do it" }).code, "kind_unknown");
  assert.equal(defineWorkload({ kind: "research", objective: "Do research", adapter: "deploy.prod" }).code, "adapter_not_allowed");
  assert.equal(defineWorkload({
    kind: "research",
    objective: "Do research",
    externalActions: [{ kind: "launch_missiles", target: "earth" }]
  }).code, "external_action_unknown");
  assert.equal(defineWorkload({ kind: "research", objective: "Do research", inputs: { "Bad Key": "x" } }).code, "input_key_invalid");
  assert.equal(defineWorkload({ kind: "research", objective: "Do research", inputs: { topic: { nested: true } } }).code, "input_value_invalid");
});

test("a read-only workload must name an approved adapter", () => {
  const created = defineWorkload({ kind: "research", objective: "Read something", riskClass: "read_only" });
  assert.equal(created.ok, false);
  assert.equal(created.code, "adapter_required_for_read_only");
});

test("external action kinds map onto existing approval kinds, or to nothing", () => {
  assert.equal(APPROVAL_KIND_FOR_ACTION.publish, "publish");
  assert.equal(APPROVAL_KIND_FOR_ACTION.listing_change, "publish");
  assert.equal(APPROVAL_KIND_FOR_ACTION.purchase, "purchase");
  assert.equal(APPROVAL_KIND_FOR_ACTION.transfer, "transfer");
  assert.equal(APPROVAL_KIND_FOR_ACTION.outreach, null);
  assert.equal(APPROVAL_KIND_FOR_ACTION.account_change, null);
  assert.ok(EXTERNAL_ACTION_KINDS.includes("outreach"));
});

test("planning is pure, deterministic and honest about executability", () => {
  const created = defineWorkload({ kind: "research", objective: "Research the assigned topic and cite sources.", inputs: { topic: "habitat" } });
  const plan = planWorkload(created.workload, { now });
  assert.equal(plan.ok, true);
  assert.equal(plan.plan.workloadId, workloadIdFor({
    kind: "research",
    objective: "Research the assigned topic and cite sources.",
    idempotencyKey: null
  }));
  assert.equal(plan.plan.executionReady, false);
  assert.ok(plan.plan.blockers.some(blocker => blocker.code === "no_bounded_adapter"));
  assert.equal(plan.plan.riskClass, "reversible_internal");
  assert.deepEqual(Object.keys(plan.plan.admission).sort(), ["adapter", "idempotencyKey", "input", "objective", "riskClass", "role"]);
  assert.equal(plan.plan.admission.adapter, null);
  assert.equal(plan.plan.admission.input, null);
  assert.match(plan.plan.admission.idempotencyKey, /^workload:wl_[0-9a-f]{24}$/);
  assert.deepEqual(plan.plan.externalActionsPerformed, []);
  assert.equal(plan.plan.economics.estimate, true);
  assert.equal(plan.plan.plannedAt, NOW);
  assert.equal(plan.plan.approvals.length, 0);
  assert.deepEqual(plan.plan.blockedExternalActions, []);
});

test("planning a workload with external actions lists the approvals and keeps them blocked", () => {
  const created = defineWorkload({
    kind: "listing_analysis",
    objective: "Publish an improved listing for the assigned product.",
    externalActions: [
      { kind: "listing_change", target: "listing:123" },
      { kind: "outreach", target: "buyer:acme" }
    ]
  });
  const plan = planWorkload(created.workload, { now });
  assert.equal(plan.ok, true, JSON.stringify(plan.problems));
  assert.equal(plan.plan.approvals.length, 1);
  assert.equal(plan.plan.approvals[0].kind, "publish");
  assert.equal(plan.plan.approvals[0].state, "requested");
  assert.equal(plan.plan.blockedExternalActions.length, 2);
  assert.ok(plan.plan.blockedExternalActions.every(action => action.blocked === true));
  assert.deepEqual(plan.plan.unmappedActions, [{ kind: "outreach", target: "buyer:acme" }]);
  assert.ok(plan.plan.blockers.some(blocker => blocker.code === "approval_kind_unavailable"));
  assert.deepEqual(plan.plan.externalActionsPerformed, []);
  // Planning must not mutate the workload it was given.
  assert.equal(created.workload.externalActions.length, 2);
});

test("an invalid workload cannot be planned", () => {
  assert.equal(planWorkload({ kind: "research", objective: "" }).ok, false);
  assert.equal(planWorkload(null).ok, false);
});

test("validateWorkload round-trips a defined workload", () => {
  const created = defineWorkload({ kind: "profit_calculation", objective: "Compute unit margin for the assigned inputs.", inputs: { price_minor: 2500, cost_minor: 1000 } });
  const checked = validateWorkload(created.workload);
  assert.equal(checked.ok, true, JSON.stringify(checked.problems));
  assert.equal(checked.workload.inputs.price_minor, 2500);
});

test("the workload framework performs no I/O", () => {
  const original = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("the workload framework must not perform network I/O");
  };
  try {
    const created = defineWorkload({ kind: "website_analysis", objective: "Analyse the assigned page read only." });
    assert.equal(created.ok, true);
    assert.equal(planWorkload(created.workload, { now }).ok, true);
    assert.equal(describeWorkloads().kinds.length, 8);
    assert.equal(economics({ expectedRevenueMinor: 1 }).ok, true);
  } finally {
    globalThis.fetch = original;
  }
});
