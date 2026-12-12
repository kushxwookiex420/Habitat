import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";

import {
  BLOCKED,
  DEGRADED,
  IDEMPOTENCY_KEY,
  PRODUCTION_HOSTS,
  STAGING_HOST,
  VERIFIED,
  classifyMission,
  missionPayload,
  recoveryPayload,
  resolveOrigin,
  sameMissionReadback,
  validateStagingIdentity
} from "../scripts/staging-first-mission.mjs";

function completedMission(overrides = {}) {
  return {
    missionId: "mis_1",
    status: "completed",
    tasks: [{
      id: "t1",
      status: "completed",
      agentId: "worker-engineering",
      assignmentId: "asg_1",
      verifierAgentId: "worker-verifier",
      evidence: ["repo:tests=12", "repo:digest=abc"],
      verificationEvidence: ["verifier:recomputed=true", "verifier:evidence_match=true"],
      tests: { ran: 0, passed: 0, failed: 0 },
      error: null
    }],
    ...overrides
  };
}

function eventsFor(mission = completedMission()) {
  const task = mission.tasks[0];
  return [
    { seq: 1, type: "mission.planned" },
    { seq: 2, type: "mission.run" },
    { seq: 3, type: "task.assigned", taskId: task.id, agentId: task.agentId, assignmentId: task.assignmentId },
    { seq: 4, type: "task.verified", taskId: task.id, agentId: task.agentId, assignmentId: task.assignmentId, verifier: task.verifierAgentId, tests: { ...task.tests } },
    { seq: 5, type: "mission.completed" }
  ];
}

test("staging origin is pinned and production is refused before any request", () => {
  assert.equal(resolveOrigin("https://" + STAGING_HOST).ok, true);
  for (const host of PRODUCTION_HOSTS) assert.deepEqual(resolveOrigin("https://" + host), { ok: false, code: "refuses_production" });
  assert.deepEqual(resolveOrigin("http://" + STAGING_HOST), { ok: false, code: "https_required" });
  assert.deepEqual(resolveOrigin("https://example.com"), { ok: false, code: "not_the_staging_host" });
});

test("live identity requires staging marker, active database guard and exact expected commit", () => {
  const status = { commit: "abc123", components: { environment: { name: "staging", marked: true, databaseGuardActive: true, productionDatabaseRefused: false } } };
  assert.equal(validateStagingIdentity(status, "abc123", { requireExpectedCommit: true }).ok, true);
  assert.equal(validateStagingIdentity(status, null, { requireExpectedCommit: true }).code, "expected_staging_commit_required");
  assert.equal(validateStagingIdentity({ ...status, components: { environment: { name: "production", marked: true, databaseGuardActive: true } } }, "abc123").code, "staging_identity_not_confirmed");
  assert.equal(validateStagingIdentity({ ...status, components: { environment: { name: "staging", marked: true, databaseGuardActive: false } } }, "abc123").code, "staging_identity_not_confirmed");
  assert.equal(validateStagingIdentity({ ...status, components: { environment: { name: "staging", marked: true, databaseGuardActive: true, productionDatabaseRefused: true } } }, "abc123").code, "staging_identity_not_confirmed");
  assert.equal(validateStagingIdentity({ ...status, components: { environment: { name: "staging", marked: true, databaseGuardActive: true } } }, "abc123").code, "staging_identity_not_confirmed");
  assert.equal(validateStagingIdentity(status, "different").code, "deployed_commit_mismatch");
});

test("the recovery mission is three chained read-only tasks so one tick cannot finish it", () => {
  const body = recoveryPayload();
  assert.equal(body.tasks.length, 3, "more tasks than one tick runs, so a tick stops with work still queued");
  assert.deepEqual(body.tasks.map((task) => task.id), ["t1", "t2", "t3"]);
  assert.deepEqual(body.tasks[0].dependsOn, []);
  assert.deepEqual(body.tasks[1].dependsOn, ["t1"], "the second task must depend on the first");
  assert.deepEqual(body.tasks[2].dependsOn, ["t2"], "the third task must depend on the second");
  for (const task of body.tasks) assert.deepEqual(task.requires, ["engineering"]);
  const covered = new Set(body.tasks.flatMap((task) => task.criteria));
  assert.equal(covered.size, body.acceptanceCriteria.length);
  assert.deepEqual(body.constraints, ["read-only", "no external action", "no deploy", "no spend"]);
  assert.equal(body.project, "staging-recovery");
  assert.equal(body.idempotencyKey, IDEMPOTENCY_KEY);
});

test("the mission asks for a mounted capability and is idempotent", () => {
  const body = missionPayload();
  assert.deepEqual(body.tasks.map((task) => task.requires), [["engineering"]]);
  assert.equal(body.tasks.some((task) => task.requires.includes("coding")), false);
  assert.equal(body.idempotencyKey, IDEMPOTENCY_KEY);
  assert.equal(body.constraints.includes("read-only"), true);
  const covered = new Set(body.tasks.flatMap((task) => task.criteria));
  assert.equal(covered.size, body.acceptanceCriteria.length);
});

test("a completed mission is verified only with matching assignment and verification events before completion", () => {
  const mission = completedMission();
  const verdict = classifyMission({ mission, events: eventsFor(mission) });
  assert.equal(verdict.state, VERIFIED);
  assert.equal(verdict.code, null);
  assert.deepEqual(verdict.verifiedTaskIds, ["t1"]);
});

test("a completed mission is not verified when the verifier is the implementer", () => {
  const mission = completedMission();
  mission.tasks[0].verifierAgentId = mission.tasks[0].agentId;
  assert.equal(classifyMission({ mission, events: eventsFor(mission) }).state, DEGRADED);
});

test("missing, malformed or failing test counters fail closed while explicit 0/0/0 is valid", () => {
  const valid = completedMission();
  assert.equal(classifyMission({ mission: valid, events: eventsFor(valid) }).state, VERIFIED);
  for (const tests of [undefined, {}, { ran: 0, passed: 0 }, { ran: -1, passed: 0, failed: 0 }, { ran: 1, passed: 2, failed: 0 }, { ran: 1, passed: 0, failed: 1 }]) {
    const mission = completedMission();
    mission.tasks[0].tests = tests;
    assert.equal(classifyMission({ mission, events: eventsFor(mission) }).code, "verification_test_evidence_invalid");
  }
});

test("missing verifier recomputation or evidence is degraded", () => {
  const contradicted = completedMission();
  contradicted.tasks[0].verificationEvidence = ["verifier:recomputed=false", "verifier:evidence_match=false"];
  assert.equal(classifyMission({ mission: contradicted, events: eventsFor(contradicted) }).code, "verification_not_independent");
  const noEvidence = completedMission();
  noEvidence.tasks[0].evidence = [];
  assert.equal(classifyMission({ mission: noEvidence, events: eventsFor(noEvidence) }).code, "task_evidence_missing");
});

test("required mission lifecycle anchors cannot be omitted", () => {
  const mission = completedMission();
  const events = eventsFor(mission).filter((event) => event.type !== "mission.run");
  assert.equal(classifyMission({ mission, events }).code, "event_anchor_missing");
});

test("assignment and verification event identities must match durable task identity", () => {
  const mission = completedMission();
  const mismatchedAssignment = eventsFor(mission);
  mismatchedAssignment[2] = { ...mismatchedAssignment[2], assignmentId: "other" };
  assert.equal(classifyMission({ mission, events: mismatchedAssignment }).code, "assignment_event_identity_invalid");
  const mismatchedVerifier = eventsFor(mission);
  mismatchedVerifier[3] = { ...mismatchedVerifier[3], verifier: "worker-engineering" };
  assert.equal(classifyMission({ mission, events: mismatchedVerifier }).code, "verification_event_identity_invalid");
});

test("the last assignment event must match the task's durable assignment", () => {
  const mission = completedMission();
  const events = eventsFor(mission);
  events[4].seq = 6;
  events.splice(4, 0, { seq: 5, type: "task.assigned", taskId: "t1", agentId: "worker-other", assignmentId: "asg_other" });
  assert.equal(classifyMission({ mission, events }).code, "assignment_event_identity_invalid");
  const duplicate = eventsFor(mission);
  duplicate[3].seq = 5;
  duplicate[4].seq = 6;
  duplicate.splice(3, 0, { seq: 4, type: "task.assigned", taskId: "t1", agentId: "worker-engineering", assignmentId: "asg_1" });
  assert.equal(classifyMission({ mission, events: duplicate }).code, "assignment_event_identity_invalid");
});

test("verification must precede unique mission completion; duplicates and unknown task events fail", () => {
  const mission = completedMission();
  const late = eventsFor(mission);
  late[3] = { ...late[3], seq: 6 };
  late[4] = { ...late[4], seq: 5 };
  late.sort((a, b) => a.seq - b.seq);
  assert.equal(classifyMission({ mission, events: late }).code, "event_anchor_missing");
  const duplicate = [...eventsFor(mission), { seq: 6, type: "mission.completed" }];
  assert.equal(classifyMission({ mission, events: duplicate }).code, "completion_event_invalid");
  const unknown = [...eventsFor(mission).slice(0, 2), { seq: 3, type: "task.assigned", taskId: "unknown", agentId: "x", assignmentId: "y" }, ...eventsFor(mission).slice(2).map((event) => ({ ...event, seq: event.seq + 1 }))];
  assert.equal(classifyMission({ mission, events: unknown }).code, "event_task_unknown");
});

test("multi-task completion requires every verification before the unique completion event", () => {
  const mission = completedMission();
  const second = { ...mission.tasks[0], id: "t2", assignmentId: "asg_2", agentId: "worker-engineering-2", verifierAgentId: "worker-verifier-2", evidence: [...mission.tasks[0].evidence], verificationEvidence: [...mission.tasks[0].verificationEvidence], tests: { ran: 0, passed: 0, failed: 0 } };
  mission.tasks.push(second);
  const events = [
    { seq: 1, type: "mission.planned" },
    { seq: 2, type: "mission.run" },
    { seq: 3, type: "task.assigned", taskId: "t1", agentId: "worker-engineering", assignmentId: "asg_1" },
    { seq: 4, type: "task.verified", taskId: "t1", agentId: "worker-engineering", assignmentId: "asg_1", verifier: "worker-verifier", tests: { ran: 0, passed: 0, failed: 0 } },
    { seq: 5, type: "task.assigned", taskId: "t2", agentId: "worker-engineering-2", assignmentId: "asg_2" },
    { seq: 6, type: "task.verified", taskId: "t2", agentId: "worker-engineering-2", assignmentId: "asg_2", verifier: "worker-verifier-2", tests: { ran: 0, passed: 0, failed: 0 } },
    { seq: 7, type: "mission.completed" }
  ];
  assert.equal(classifyMission({ mission, events }).state, VERIFIED);
  const late = events.map((event) => ({ ...event }));
  late.find((event) => event.type === "task.verified" && event.taskId === "t2").seq = 8;
  late.sort((a, b) => a.seq - b.seq);
  assert.equal(classifyMission({ mission, events: late }).code, "event_order_invalid");
});

test("full readback comparison detects evidence, identity and event-stream changes", () => {
  const mission = completedMission();
  const first = { mission, events: eventsFor(mission) };
  const reorderedKeys = { events: eventsFor(mission).map((event) => ({ ...event })), mission: JSON.parse(JSON.stringify(mission)) };
  assert.equal(sameMissionReadback(first, reorderedKeys), true);
  const changedEvidence = JSON.parse(JSON.stringify(mission));
  changedEvidence.tasks[0].evidence.push("tampered");
  assert.equal(sameMissionReadback(first, { mission: changedEvidence, events: eventsFor(mission) }), false);
  const changedEvents = eventsFor(mission);
  changedEvents[3].assignmentId = "tampered";
  assert.equal(sameMissionReadback(first, { mission, events: changedEvents }), false);
});

test("blocked and failed missions report their recorded task error", () => {
  const blocked = completedMission({ status: "blocked" });
  blocked.tasks[0] = { ...blocked.tasks[0], status: "blocked", error: "agent_at_capacity" };
  const verdict = classifyMission({ mission: blocked, events: [] });
  assert.equal(verdict.state, BLOCKED);
  assert.equal(verdict.code, "mission_blocked");
  assert.match(verdict.detail, /agent_at_capacity/);
  const running = completedMission({ status: "running" });
  assert.equal(classifyMission({ mission: running }).code, "mission_not_terminal");
  assert.equal(classifyMission({ mission: null }).code, "mission_not_returned");
});

test("staging mission script authenticates and hard-gates identity before its first POST", async () => {
  const source = await readFile(new URL("../scripts/staging-first-mission.mjs", import.meta.url), "utf8");
  assert.match(source, /call\(target\.origin, "\/system\/status", \{ token, timeoutMs:/);
  assert.match(source, /requireExpectedCommit: args\.phase === "all" \|\| args\.phase === "submit"/);
  const identityCheck = source.indexOf("if (!identity.ok)");
  const submit = source.indexOf('call(target.origin, "/ax/missions", { method: "POST"');
  assert.ok(identityCheck >= 0 && submit > identityCheck, "identity refusal must execute before mission POST");
});

test("one-shot scheduler workflow has exactly one scheduler tick POST and a live staging preflight", async () => {
  const workflow = await readFile(new URL("../.github/workflows/staging-scheduler-tick.yml", import.meta.url), "utf8");
  const tickPosts = workflow.match(/-X POST "\$\{base\}\/ax\/command\/scheduler\/tick"/g) || [];
  assert.equal(tickPosts.length, 1);
  assert.equal(workflow.includes("Duplicate protection probe"), false);
  assert.ok(workflow.includes("HABITAT_EXPECTED_STAGING_COMMIT"));
  assert.ok(workflow.includes("/system/status"));
  assert.ok(workflow.includes(".components.environment.databaseGuardActive == true"));
  assert.ok(workflow.includes(".components.environment.productionDatabaseRefused == false"));
  assert.ok(workflow.includes("revision advanced and updated_at is fresh within 15 minutes"));
  assert.ok(workflow.includes('echo "BEFORE_ROW=${row}" >> "$GITHUB_ENV"'));
  assert.equal(workflow.includes("BEFORE_ROW: ${{ env.BEFORE_ROW }}"), false, "GITHUB_ENV values must not be overwritten by an unevaluated env expression");
  assert.ok(workflow.includes("Number(after.revision)>Number(before.revision)"));
  assert.ok(workflow.includes("Confirm the tick advanced the staging D1 scheduler row"));
  assert.ok(workflow.indexOf("Prove live staging identity and inspect staging D1 row") < workflow.indexOf("One scheduler tick"));
  assert.ok(workflow.indexOf("Confirm the tick advanced the staging D1 scheduler row") > workflow.indexOf("One scheduler tick"));
});

test("the recovery dispatch stays one tick and reads a checkpoint instead of judging it", async () => {
  const workflow = await readFile(new URL("../.github/workflows/staging-scheduler-tick.yml", import.meta.url), "utf8");
  assert.ok(workflow.includes("mission_id:"), "a named mission can be resumed after the tick");
  assert.ok(workflow.includes("idempotency_key:"), "a fixed key can be replayed to prove idempotency");
  assert.ok(workflow.includes("submit-recovery)"));
  assert.ok(workflow.includes("inputs.first_mission == 'submit-recovery'"), "only an explicit value reaches the recovery payload");
  assert.ok(workflow.includes("--snapshot --mission"), "the checkpoint is one read, not a follow");
  assert.ok(workflow.includes("if: always() && inputs.first_mission == 'submit-recovery'"), "a timed-out tick still records the durable checkpoint");
  assert.ok(workflow.includes("--poll --mission \"${{ inputs.mission_id }}\""), "resume polls the named mission");
  assert.equal((workflow.match(/-X POST "\$\{base\}\/ax\/command\/scheduler\/tick"/g) || []).length, 1, "still exactly one tick");
  assert.equal(workflow.includes("schedule:"), false, "the recovery path must not add a schedule");
});

test("a fresh dispatch key overrides the canonical first-mission key", () => {
  const key = "staging-first-mission-066-probe";
  const out = execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    "import { IDEMPOTENCY_KEY } from './scripts/staging-first-mission.mjs'; process.stdout.write(IDEMPOTENCY_KEY);"
  ], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { ...process.env, HABITAT_MISSION_IDEMPOTENCY_KEY: key }
  });
  assert.equal(out, key);
});
