import test from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { runAcceptance } from "../scripts/milestone-001-acceptance.mjs";

/**
 * Milestone 001 acceptance, enforced in CI.
 *
 * This runs the real command engine, mission store, durable workforce and supervisor, then restarts the
 * process to prove the state is on disk. It asserts the behaviour that matters — not the exact ids — so a
 * refactor may change names but cannot quietly turn a blocked production change into a completed one, a
 * failed verification into a pass, or a completed task into re-executed work.
 *
 * Steps 14 and 15 are asserted as SKIP on purpose: a paired phone and a ChatGPT client are not available
 * in CI, and a test that pretended otherwise would be exactly the claim this milestone forbids.
 */
test("milestone 001 acceptance: the operating system completes, verifies, recovers and refuses", async (t) => {
  t.after(() => rm(".scratch/milestone-001-test", { recursive: true, force: true }));
  const report = await runAcceptance({ rootDir: process.cwd(), workDir: ".scratch/milestone-001-test" });

  assert.equal(report.ok, true, "no locally checkable acceptance step may fail");
  assert.equal(report.steps.filter((step) => step.verdict === "FAIL").length, 0);

  const byId = new Map(report.steps.map((step) => [step.id, step]));
  for (const id of [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 13]) {
    assert.equal(byId.get(id).verdict, "PASS", `step ${id} must pass: ${byId.get(id).title}`);
  }
  assert.equal(byId.get(6).verdict, "PARTIAL", "a PR lifecycle is not claimed while no engineering worker is deployed");
  assert.equal(byId.get(14).verdict, "SKIP", "Android delivery cannot be claimed without a paired device");
  assert.equal(byId.get(15).verdict, "SKIP", "a ChatGPT round trip cannot be claimed without a configured client");

  const { begin, resume, verify } = report.evidence;

  // The happy path really completed and really was verified by a different agent.
  assert.equal(begin.status, "completed");
  assert.equal(begin.completedOnlyFromVerified, true);
  const qa = begin.tasks.find((task) => task.id === "t2");
  assert.ok(qa.verifierAgentId);
  assert.notEqual(qa.verifierAgentId, qa.agentId, "a worker may not verify its own work");
  assert.ok((qa.tests?.passed ?? 0) > 0, "verification must rest on real executed tests");

  // A second process restored the same state from disk.
  assert.equal(resume.restoredIdentical, true);
  assert.notEqual(resume.processId, begin.processId);

  // Recovery must not replay attempts or resurrect completed work.
  assert.equal(resume.reExecuted, false);
  assert.equal(resume.executions.afterResume, resume.executions.duringBegin);
  assert.equal(resume.statusDrift, false);

  // A deliberate failure is contained, never reported as success.
  assert.equal(begin.failing.status, "verification_failed");

  // Production is refused, and a repeat submission is a replay rather than new work.
  assert.equal(begin.production.status, "approval_required");
  assert.ok(Object.values(begin.production.tasks).every((status) => status !== "completed"));
  assert.equal(begin.replay.isReplay, true);
  assert.equal(begin.replay.sameMission, true);

  // Supervision deduplicates a repeated finding and resolves it when the signal clears.
  assert.equal(verify.deduplicated, true);
  assert.ok(verify.notifiedEvents >= 1);
  assert.equal(verify.openAfterRecovery, 0);
});
