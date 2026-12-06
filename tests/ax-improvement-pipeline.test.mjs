import test from "node:test";
import assert from "node:assert/strict";
import {
  IMPROVEMENT_STATES,
  PROPOSAL_TRANSITIONS,
  FORBIDDEN_EVENTS,
  createProposal,
  planProposal,
  validatePlan,
  advanceProposal,
  rankProposals,
  summarizePipeline,
  isScopeAllowed,
  proposalKeyFor,
  describePipeline
} from "../ax-improvement-pipeline.mjs";

const SHA = "a".repeat(40);
const NOW = "2026-12-07T10:00:00.000Z";
const now = () => NOW;

function finding(overrides = {}) {
  return {
    kind: "check_failed",
    subject: "test:ax-controls",
    severity: "high",
    title: "A control test regressed",
    detail: "The control test failed twice in a row.",
    evidence: ["test:ax-execution-controls failed", "run 123"],
    derivedAt: NOW,
    ...overrides
  };
}

function proposal(overrides = {}) {
  const created = createProposal({ finding: finding(), now });
  assert.equal(created.ok, true);
  return { ...created.proposal, ...overrides };
}

function planFixture(p = proposal()) {
  const planned = planProposal({ proposal: p, scope: ["ax-execution-controls.mjs"], now });
  assert.equal(planned.ok, true);
  return planned.plan;
}

test("a finding with no evidence never becomes a proposal", () => {
  const created = createProposal({ finding: finding({ evidence: [] }), now });
  assert.equal(created.ok, false);
  assert.equal(created.code, "evidence_required");
  assert.equal(createProposal({ finding: finding({ severity: "urgent" }), now }).code, "severity_invalid");
  assert.equal(createProposal({ finding: finding({ title: "" }), now }).code, "title_required");
});

test("the same signal produces the same identity and cannot open two proposals", () => {
  const first = createProposal({ finding: finding(), now });
  const second = createProposal({ finding: finding({ title: "Different words, same subject" }), now });
  assert.equal(first.proposal.id, second.proposal.id);
  assert.equal(first.proposal.dedupeKey, second.proposal.dedupeKey);
  assert.match(first.proposal.id, /^prop_[0-9a-f]{16}$/);
  assert.equal(proposalKeyFor(finding()).includes("check_failed"), true);
  // A different subject is a different proposal.
  const other = createProposal({ finding: finding({ subject: "test:other" }), now });
  assert.notEqual(other.proposal.id, first.proposal.id);
});

test("a plan is deterministic, isolated and carries the full test set", () => {
  const p = proposal();
  const first = planProposal({ proposal: p, scope: ["ax-execution-controls.mjs"], now });
  const second = planProposal({ proposal: p, scope: ["ax-execution-controls.mjs"], now });
  assert.equal(first.ok, true);
  assert.equal(first.plan.branch, second.plan.branch);
  assert.match(first.plan.branch, /^improve\/[a-z0-9-]+-[0-9a-f]{8}$/);
  assert.equal(first.plan.base, "staging/integration");
  assert.deepEqual(first.plan.tests, ["npm run check", "npm test", "npm run migrations:check", "npm run migrations:rollback"]);
  assert.deepEqual(first.plan.scope, ["ax-execution-controls.mjs"]);
  assert.match(first.plan.rollback, /no migration/i);
  assert.equal(planProposal({ proposal: p, scope: [], now }).code, "scope_required");
  assert.equal(planProposal({ proposal: { ...p, evidence: [] }, scope: ["a.mjs"], now }).code, "evidence_required");
  assert.equal(planProposal({ proposal: { ...p, state: "tested" }, scope: ["a.mjs"], now }).code, "state_not_plannable");
});

test("forbidden scopes are refused before any branch exists", () => {
  const p = proposal();
  for (const path of ["migrations/0029_bad.sql", ".env", ".env.local", "secrets/token.txt", ".github/workflows/deploy.yml", "package.json", "package-lock.json", "render.yaml", "../outside.mjs", "/etc/passwd"]) {
    const planned = planProposal({ proposal: p, scope: [path], now });
    assert.equal(planned.ok, false, path);
    assert.equal(planned.code, path.startsWith("..") || path.startsWith("/") ? "scope_forbidden" : "scope_forbidden", path);
    assert.equal(isScopeAllowed(path), false, path);
  }
  assert.equal(isScopeAllowed("ax-execution-controls.mjs"), true);
  assert.equal(planProposal({ proposal: p, scope: ["a.mjs", "migrations/1.sql"], now }).code, "scope_forbidden");
});

test("the full lifecycle requires real evidence at every step", () => {
  let p = proposal();
  const plan = planFixture(p);

  assert.equal(advanceProposal({ proposal: p, event: "planned", evidence: { plan }, now }).ok, true);
  p = advanceProposal({ proposal: p, event: "planned", evidence: { plan }, now }).proposal;
  assert.deepEqual(p.scope, plan.scope);

  assert.equal(advanceProposal({ proposal: p, event: "branched", evidence: { branch: plan.branch }, now }).code, "commit_sha_required");
  assert.equal(advanceProposal({ proposal: p, event: "branched", evidence: { branch: "improve/other", commit: SHA, actor: "nexus" }, now }).code, "branch_mismatch");
  p = advanceProposal({ proposal: p, event: "branched", evidence: { branch: plan.branch, commit: SHA, actor: "nexus" }, now }).proposal;
  assert.equal(p.state, "branched");

  assert.equal(advanceProposal({ proposal: p, event: "tested", evidence: { testDigest: "abc" }, now }).code, "test_digest_required");
  assert.equal(advanceProposal({ proposal: p, event: "tested", evidence: { testDigest: "deadbeef", checks: [{ command: "npm test", ok: false }] }, now }).code, "test_failed");
  p = advanceProposal({
    proposal: p,
    event: "tested",
    evidence: { testDigest: "deadbeef", checks: [{ command: "npm run check", ok: true }, { command: "npm test", ok: true }] },
    now
  }).proposal;
  assert.equal(p.state, "tested");

  // Green CI alone is not enough: a human must approve the release candidate.
  assert.equal(advanceProposal({ proposal: p, event: "rc_ready", evidence: { commit: SHA, ciRunId: "run_42", ciConclusion: "success" }, now }).code, "human_approval_required");
  const ready = advanceProposal({
    proposal: p,
    event: "rc_ready",
    humanApproved: true,
    evidence: { commit: SHA, ciRunId: "run_42", ciConclusion: "success" },
    now
  });
  assert.equal(ready.ok, true);
  assert.equal(ready.proposal.state, "rc_ready");
  assert.equal(ready.proposal.humanApproved, true);
  assert.equal(ready.proposal.releaseCandidate.ciConclusion, "success");
  assert.deepEqual(PROPOSAL_TRANSITIONS.rc_ready, []);
});

test("states cannot be skipped and merged or deployed do not exist", () => {
  const p = proposal();
  assert.equal(advanceProposal({ proposal: p, event: "tested", evidence: { testDigest: "deadbeef", checks: [{ command: "npm test", ok: true }] }, now }).code, "transition_not_allowed");
  for (const event of FORBIDDEN_EVENTS) {
    const outcome = advanceProposal({ proposal: p, event, evidence: { commit: SHA }, humanApproved: true, now });
    assert.equal(outcome.ok, false, event);
    assert.equal(outcome.code, "outside_pipeline", event);
  }
  for (const state of ["merged", "deployed", "released", "published"]) {
    assert.equal(IMPROVEMENT_STATES.includes(state), false, state);
    assert.equal(PROPOSAL_TRANSITIONS[state], undefined, state);
  }
  assert.equal(describePipeline().canMerge, undefined);
  assert.equal(summarizePipeline([{ id: "p1", state: "rc_ready" }]).canMerge, false);
});

test("rejection is terminal and requires a reason", () => {
  const p = proposal();
  assert.equal(advanceProposal({ proposal: p, event: "rejected", evidence: {}, now }).code, "reason_required");
  const rejected = advanceProposal({ proposal: p, event: "rejected", evidence: { reason: "not worth the change" }, now });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.proposal.state, "rejected");
  assert.equal(advanceProposal({ proposal: rejected.proposal, event: "planned", evidence: { plan: planFixture(p) }, now }).code, "transition_not_allowed");
});

test("ranking is deterministic and summarized by state", () => {
  const items = [
    { id: "p-low", severity: "low", state: "proposed", derivedAt: "2026-12-01T00:00:00.000Z" },
    { id: "p-critical-new", severity: "critical", state: "proposed", derivedAt: "2026-12-06T00:00:00.000Z" },
    { id: "p-critical-old", severity: "critical", state: "rc_ready", derivedAt: "2026-12-02T00:00:00.000Z" },
    { id: "p-high", severity: "high", state: "tested", derivedAt: "2026-11-01T00:00:00.000Z" }
  ];
  assert.deepEqual(rankProposals(items).map(item => item.id), ["p-critical-old", "p-critical-new", "p-high", "p-low"]);
  const summary = summarizePipeline(items);
  assert.equal(summary.total, 4);
  assert.equal(summary.byState.proposed, 2);
  assert.equal(summary.byState.rc_ready, 1);
  assert.equal(summary.readyForReview, 1);
  assert.equal(summary.canMerge, false);
});

test("validatePlan is the same gate used when a proposal crosses into planned", () => {
  assert.equal(validatePlan(null).code, "plan_required");
  assert.equal(validatePlan({ branch: "main", tests: ["npm test"], scope: ["a.mjs"] }).code, "branch_prefix_invalid");
  assert.equal(validatePlan({ branch: "improve/x-12345678", tests: [], scope: ["a.mjs"] }).code, "tests_required");
  assert.equal(validatePlan({ branch: "improve/x-12345678", tests: ["npm test"], scope: ["migrations/1.sql"] }).code, "scope_forbidden");
  const valid = validatePlan({ branch: "improve/x-12345678", tests: ["npm test"], scope: ["a.mjs"] });
  assert.equal(valid.ok, true);
});

test("the pipeline performs no I/O", () => {
  const original = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("network is forbidden in this test"); };
  try {
    const p = proposal();
    const plan = planFixture(p);
    const planned = advanceProposal({ proposal: p, event: "planned", evidence: { plan }, now });
    assert.equal(planned.ok, true);
    assert.equal(rankProposals([planned.proposal]).length, 1);
    assert.equal(summarizePipeline([planned.proposal]).total, 1);
  } finally {
    globalThis.fetch = original;
  }
});
