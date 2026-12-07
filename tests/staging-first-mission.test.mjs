import assert from "node:assert/strict";
import test from "node:test";

import {
  BLOCKED,
  DEGRADED,
  IDEMPOTENCY_KEY,
  PRODUCTION_HOSTS,
  STAGING_HOST,
  VERIFIED,
  classifyMission,
  missionPayload,
  resolveOrigin
} from "../scripts/staging-first-mission.mjs";

function completedMission(overrides = {}) {
  return {
    missionId: "mis_1",
    status: "completed",
    tasks: [
      {
        id: "t1",
        status: "completed",
        agentId: "worker-engineering",
        verifierAgentId: "worker-verifier",
        evidence: ["repo:tests=12", "repo:digest=abc"],
        verificationEvidence: ["verifier:recomputed=true", "verifier:evidence_match=true"],
        tests: { ran: 2, passed: 2, failed: 0 },
        error: null
      }
    ],
    ...overrides
  };
}

test("staging origin is pinned and production is refused before any request", () => {
  assert.equal(resolveOrigin("https://" + STAGING_HOST).ok, true);
  for (const host of PRODUCTION_HOSTS) assert.deepEqual(resolveOrigin("https://" + host), { ok: false, code: "refuses_production" });
  assert.deepEqual(resolveOrigin("http://" + STAGING_HOST), { ok: false, code: "https_required" });
  assert.deepEqual(resolveOrigin("https://example.com"), { ok: false, code: "not_the_staging_host" });
});

test("the mission asks for a capability the executor map mounts, and is idempotent", () => {
  const body = missionPayload();
  assert.deepEqual(body.tasks.map((task) => task.requires), [["engineering"]]);
  assert.equal(body.tasks.some((task) => task.requires.includes("coding")), false);
  assert.equal(body.idempotencyKey, IDEMPOTENCY_KEY);
  assert.deepEqual(body.constraints.includes("read-only"), true);
  // Every criterion is assigned to a task, or the engine refuses the mission.
  const covered = new Set(body.tasks.flatMap((task) => task.criteria));
  assert.equal(covered.size, body.acceptanceCriteria.length);
});

test("a completed mission with a different verifier and recomputed evidence is verified", () => {
  const verdict = classifyMission({ mission: completedMission(), events: [{ type: "task.verified" }] });
  assert.equal(verdict.state, VERIFIED);
  assert.equal(verdict.code, null);
  assert.deepEqual(verdict.verifiedTaskIds, ["t1"]);
});

test("a completed mission is not verified when the verifier is the implementer", () => {
  const mission = completedMission();
  mission.tasks[0].verifierAgentId = "worker-engineering";
  const verdict = classifyMission({ mission });
  assert.equal(verdict.state, DEGRADED);
  assert.equal(verdict.code, "completed_without_independent_verification");
});

test("a completed mission is not verified without the verifier's own recomputation", () => {
  // A read-only analysis task runs no suite; zero executed tests is normal and must not fail it.
  assert.equal(classifyMission({ mission: completedMission() }).state, VERIFIED);

  const contradicted = completedMission();
  contradicted.tasks[0].verificationEvidence = ["verifier:recomputed=false", "verifier:evidence_match=false"];
  assert.equal(classifyMission({ mission: contradicted }).state, DEGRADED);

  const noEvidence = completedMission();
  noEvidence.tasks[0].verificationEvidence = [];
  assert.equal(classifyMission({ mission: noEvidence }).state, DEGRADED);

  const failing = completedMission();
  failing.tasks[0].tests = { ran: 3, passed: 2, failed: 1 };
  assert.equal(classifyMission({ mission: failing }).state, DEGRADED);
});

test("blocked and failed missions report the recorded task error", () => {
  const blocked = completedMission({ status: "blocked" });
  blocked.tasks[0] = { ...blocked.tasks[0], status: "blocked", error: "agent_at_capacity" };
  const verdict = classifyMission({ mission: blocked });
  assert.equal(verdict.state, BLOCKED);
  assert.equal(verdict.code, "mission_blocked");
  assert.match(verdict.detail, /agent_at_capacity/);

  const running = completedMission({ status: "running" });
  assert.equal(classifyMission({ mission: running }).code, "mission_not_terminal");
  assert.equal(classifyMission({ mission: null }).code, "mission_not_returned");
});
