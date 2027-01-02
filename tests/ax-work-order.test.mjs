import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  createWorkOrderStore,
  pathAllowed,
  validateEvidence,
  verifyEvidence,
  workOrderIdFor,
  WORK_ORDER_MIGRATION
} from "../ax-work-order.mjs";

/**
 * Work orders are only meaningful if a claim can be refused. These tests attack the contract rather than
 * walking a happy path: a self-approved result, a fabricated commit, an out-of-scope change, a missing test
 * run, and a production objective all have to fail closed.
 */
function store() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/" + WORK_ORDER_MIGRATION + ".sql", import.meta.url), "utf8"));
  const query = async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql)) return statement.all(...params);
    if (/\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
  let clock = 0;
  const now = () => new Date(Date.UTC(2026, 11, 5, 21, 0, clock++)).toISOString();
  return { db, query, work: createWorkOrderStore({ query, now, log: { log() {}, warn() {}, error() {} } }) };
}

const GOOD_EVIDENCE = {
  summary: "Added the milestone evidence note and ran the priority policy suite; 10 tests passed.",
  branch: "nexus/ms002-demo",
  commitSha: "a".repeat(40),
  tests: [{ command: "node --test tests/ax-priority-policy.test.mjs", ran: 10, passed: 10, failed: 0, exitCode: 0 }],
  checkpoint: { at: "2026-12-05T21:00:00.000Z" }
};

const GOOD_FACTS = {
  repo: "kushxwookiex420/Habitat",
  commitSha: "a".repeat(40),
  commitExists: true,
  branchHeadSha: "a".repeat(40),
  prExists: true,
  prNumber: 999,
  prHeadSha: "a".repeat(40),
  prBase: "staging/integration",
  prDraft: true,
  changedPaths: ["docs/MILESTONE_002_EVIDENCE.md"],
  ciConclusion: "success",
  touchesProduction: false,
  secretFindings: []
};

async function ready() {
  const ctx = store();
  const created = await ctx.work.create({
    objective: "Add a milestone evidence note and prove the priority policy suite still passes",
    repo: "kushxwookiex420/Habitat",
    baseBranch: "staging/integration",
    allowedPaths: ["docs/**"],
    idempotencyKey: "ms002-test"
  }, { by: "owner" });
  assert.equal(created.ok, true);
  const id = created.workOrder.id;
  await ctx.work.assign({ id, workerId: "nexus" });
  await ctx.work.acknowledge({ id, workerId: "nexus" });
  await ctx.work.start({ id, workerId: "nexus" });
  const evidence = {
    ...GOOD_EVIDENCE,
    workOrderId: id,
    workerId: "nexus",
    repo: "kushxwookiex420/Habitat",
    baseBranch: "staging/integration",
    prUrl: "https://github.com/kushxwookiex420/Habitat/pull/999"
  };
  return { ...ctx, id, evidence };
}

test("a work order is deterministic and a resubmission replays instead of duplicating", async () => {
  const { work } = store();
  const spec = {
    objective: "Add a milestone evidence note and prove the priority policy suite still passes",
    repo: "kushxwookiex420/Habitat",
    baseBranch: "staging/integration",
    allowedPaths: ["docs/**"],
    idempotencyKey: "replay-key"
  };
  const first = await work.create(spec);
  const second = await work.create(spec);
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  assert.equal(second.workOrder.id, first.workOrder.id);
  assert.equal(first.workOrder.id, workOrderIdFor({ repo: spec.repo, objective: spec.objective, idempotencyKey: "replay-key" }));
  assert.equal(first.workOrder.status, "approved");
  assert.deepEqual((await work.list()).length, 1);
});

test("a consequential objective is parked and cannot be assigned until the owner approves it", async () => {
  const { work } = store();
  const created = await work.create({
    objective: "Deploy the pipeline to production and publish the release",
    repo: "kushxwookiex420/Habitat",
    baseBranch: "staging/integration",
    allowedPaths: ["docs/**"]
  });
  assert.equal(created.workOrder.status, "needs_approval");
  assert.ok(created.approvals.length >= 1);

  const refused = await work.assign({ id: created.workOrder.id, workerId: "nexus" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "invalid_transition");

  const approved = await work.approve({ id: created.workOrder.id, by: "owner" });
  assert.equal(approved.ok, true);
  const assigned = await work.assign({ id: created.workOrder.id, workerId: "nexus" });
  assert.equal(assigned.ok, true);
  assert.equal(assigned.workOrder.status, "assigned");
});

test("a protected base branch is refused outright", async () => {
  const { work } = store();
  const refused = await work.create({
    objective: "Change something small in the repository",
    repo: "kushxwookiex420/Habitat",
    baseBranch: "main",
    allowedPaths: ["docs/**"]
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "protected_base_refused");
});

test("malformed evidence never becomes durable history", async () => {
  const { work, id, evidence } = await ready();
  const refusals = [
    [{ ...evidence, tests: [] }, "tests"],
    [{ ...evidence, commitSha: "not-a-sha" }, "commitSha"],
    [{ ...evidence, branch: "main" }, "branch"],
    [{ ...evidence, prUrl: "https://github.com/other/repo/pull/1" }, "prUrl"],
    [{ ...evidence, summary: "done" }, "summary"]
  ];
  for (const [invalid, field] of refusals) {
    const outcome = await work.submit({ id, workerId: "nexus", evidence: invalid });
    assert.equal(outcome.ok, false, "expected refusal for " + field);
    assert.ok(outcome.errors.includes(field), "refusal must name " + field + ", got " + JSON.stringify(outcome.errors));
  }
  assert.equal((await work.get(id)).status, "running");

  const accepted = await work.submit({ id, workerId: "nexus", evidence });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.workOrder.status, "submitted");
  assert.equal(accepted.workOrder.evidence.commitSha, evidence.commitSha);
});

test("only the assigned worker may acknowledge, start or submit", async () => {
  const { work, id, evidence } = await ready();
  assert.equal((await work.acknowledge({ id, workerId: "worker-qa" })).code, "not_assigned_to_worker");
  assert.equal((await work.start({ id, workerId: "worker-qa" })).code, "not_assigned_to_worker");
  assert.equal((await work.submit({ id, workerId: "worker-qa", evidence })).code, "not_assigned_to_worker");
});

test("a worker cannot verify its own work", async () => {
  const { work, id, evidence } = await ready();
  await work.submit({ id, workerId: "nexus", evidence });
  const refused = await work.recordVerification({
    id,
    verdict: "verified",
    verifiedBy: "nexus",
    checks: [{ name: "anything", ok: true }]
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "self_approval_refused");
  assert.equal((await work.get(id)).status, "submitted");
});

test("verification refuses a fabricated commit, an out-of-scope change, or an unverified PR", () => {
  const record = {
    repo: "kushxwookiex420/Habitat",
    baseBranch: "staging/integration",
    allowedPaths: ["docs/**"]
  };
  const evidence = { ...GOOD_EVIDENCE, prUrl: "https://github.com/kushxwookiex420/Habitat/pull/999" };

  const good = verifyEvidence({ record, evidence, facts: GOOD_FACTS });
  assert.equal(good.verified, true, JSON.stringify(good.rejectedBecause));

  const fabricated = verifyEvidence({ record, evidence, facts: { ...GOOD_FACTS, commitExists: false, commitSha: null } });
  assert.equal(fabricated.verified, false);
  assert.ok(fabricated.rejectedBecause.includes("commit_exists"));

  const outOfScope = verifyEvidence({ record, evidence, facts: { ...GOOD_FACTS, changedPaths: ["server.mjs"] } });
  assert.equal(outOfScope.verified, false);
  assert.ok(outOfScope.rejectedBecause.includes("changes_within_scope"));

  const wrongHead = verifyEvidence({ record, evidence, facts: { ...GOOD_FACTS, branchHeadSha: "b".repeat(40) } });
  assert.equal(wrongHead.verified, false);
  assert.ok(wrongHead.rejectedBecause.includes("branch_head_matches"));

  const notDraft = verifyEvidence({ record, evidence, facts: { ...GOOD_FACTS, prDraft: false } });
  assert.equal(notDraft.verified, false);
  assert.ok(notDraft.rejectedBecause.includes("pr_is_draft"));

  const leaked = verifyEvidence({ record, evidence, facts: { ...GOOD_FACTS, secretFindings: ["docs/x.md"] } });
  assert.equal(leaked.verified, false);
  assert.ok(leaked.rejectedBecause.includes("no_secret_in_diff"));

  const untested = verifyEvidence({ record, evidence: { ...evidence, tests: [{ command: "node --test x", ran: 0, passed: 0, failed: 0 }] }, facts: GOOD_FACTS });
  assert.equal(untested.verified, false);
  assert.ok(untested.rejectedBecause.includes("tests_actually_ran"));
});

test("the lifecycle completes only after independent verification, and a rejection returns work", async () => {
  const { work, id, evidence } = await ready();
  await work.submit({ id, workerId: "nexus", evidence });

  const premature = await work.complete({ id });
  assert.equal(premature.code, "not_verified");

  const verdict = verifyEvidence({
    record: await work.get(id),
    evidence,
    facts: GOOD_FACTS
  });
  const rejected = await work.recordVerification({ id, verdict: "rejected", checks: [{ name: "commit_exists", ok: false }], verifiedBy: "ax" });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.workOrder.status, "rejected");

  const reassigned = await work.assign({ id, workerId: "nexus" });
  assert.equal(reassigned.ok, true);
  assert.equal(reassigned.workOrder.status, "assigned");

  await work.acknowledge({ id, workerId: "nexus" });
  await work.start({ id, workerId: "nexus" });
  await work.submit({ id, workerId: "nexus", evidence });
  const verified = await work.recordVerification({ id, verdict: "verified", checks: verdict.checks, verifiedBy: "ax", facts: GOOD_FACTS });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(verified.workOrder.status, "verified");

  const completed = await work.complete({ id });
  assert.equal(completed.ok, true);
  assert.equal(completed.workOrder.status, "completed");
  assert.ok(completed.workOrder.completedAt);

  const replay = await work.complete({ id });
  assert.equal(replay.replay, true);

  const history = await work.history(id);
  assert.ok(history.some((entry) => entry.type === "verified"));
  assert.ok(history.some((entry) => entry.type === "rejected"));
  assert.ok(history.some((entry) => entry.type === "completed"));
});

test("scope globs are conservative", () => {
  assert.equal(pathAllowed("docs/MILESTONE_002_EVIDENCE.md", ["docs/**"]), true);
  assert.equal(pathAllowed("docs/a/b/c.md", ["docs/**"]), true);
  assert.equal(pathAllowed("server.mjs", ["docs/**"]), false);
  assert.equal(pathAllowed("docsx/a.md", ["docs/**"]), false);
  assert.equal(pathAllowed("tests/one.test.mjs", ["tests/*.test.mjs"]), true);
  assert.equal(pathAllowed("tests/deep/one.test.mjs", ["tests/*.test.mjs"]), false);
  assert.equal(pathAllowed("README.md", ["README.md"]), true);
});

test("the schema check names a missing migration instead of assuming it", async () => {
  const db = new DatabaseSync(":memory:");
  const query = async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql)) return statement.all(...params);
    statement.run(...params);
    return [{ changes: 1 }];
  };
  const empty = createWorkOrderStore({ query });
  const missing = await empty.verifySchema();
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing.sort(), ["habitat_ax_work_order_events", "habitat_ax_work_orders"]);
  assert.equal(missing.migration, WORK_ORDER_MIGRATION);
});

test("evidence validation is structural, not a promise", () => {
  const record = { id: "wo_x", missionId: "msn_x", workerId: "nexus", repo: "o/r", baseBranch: "staging/integration" };
  assert.equal(validateEvidence({ ...GOOD_EVIDENCE, workOrderId: "wo_x", missionId: "msn_x", workerId: "nexus", repo: "o/r" }, record).ok, true);
  assert.deepEqual(
    validateEvidence({ ...GOOD_EVIDENCE, workOrderId: "wo_y", workerId: "nexus", repo: "o/r", missionId: "msn_x" }, record).errors,
    ["workOrderId"]
  );
});
