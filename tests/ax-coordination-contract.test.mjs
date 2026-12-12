import test from "node:test";
import assert from "node:assert/strict";
import {
  CONTRACT_VERSION,
  DIRECTIONS,
  RISK_CLASSES,
  createRequest,
  describeContract,
  directionStatus,
  fromTask,
  handoffIdempotencyKey,
  requestsMatch,
  toTaskSubmission,
  validateRequest
} from "../ax-coordination-contract.mjs";
import { taskIdForKey } from "../universal-command-engine.mjs";

const NOW = "2026-12-06T12:00:00.000Z";
const now = () => NOW;

function validInput(extra = {}) {
  return {
    missionId: "m-050",
    taskKey: "task-1",
    objective: "Report runtime health for the staging worker registry.",
    role: "ax",
    adapter: "runtime.health",
    riskClass: "read_only",
    ...extra
  };
}

test("direction matrix reports only what is mounted", () => {
  assert.equal(directionStatus("ax_to_nexus").supported, true);
  assert.equal(directionStatus("ax_to_nexus").status, "implemented");
  assert.equal(directionStatus("nexus_to_ax").supported, true);

  const chatgpt = directionStatus("chatgpt_to_ax");
  assert.equal(chatgpt.ok, true);
  assert.equal(chatgpt.supported, false);
  assert.equal(chatgpt.status, "requires_external_configuration");
  assert.match(chatgpt.blocker, /connector/i);

  const unknown = directionStatus("chatgpt_to_nexus");
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "direction_unverified");
  assert.equal(unknown.supported, false);
  assert.equal(unknown.status, "unverified");
});

test("describeContract never reports an unconfigured direction as supported", () => {
  const contract = describeContract();
  assert.equal(contract.version, CONTRACT_VERSION);
  assert.equal(contract.directions.chatgpt_to_ax.supported, false);
  assert.equal(contract.directions.ax_to_chatgpt.supported, false);
  assert.deepEqual([...contract.riskClasses], [...RISK_CLASSES]);
  assert.equal(DIRECTIONS.ax_to_nexus.supported, true);
});

test("a valid request becomes a validated envelope with a derived correlation id", () => {
  const created = createRequest(validInput(), { now });
  assert.equal(created.ok, true, JSON.stringify(created.problems));
  assert.equal(created.envelope.version, CONTRACT_VERSION);
  assert.equal(created.envelope.direction, "ax_to_nexus");
  assert.equal(created.envelope.idempotencyKey, handoffIdempotencyKey({ missionId: "m-050", taskKey: "task-1" }));
  assert.match(created.envelope.correlationId, /^cor_[0-9a-f]{24}$/);
  assert.equal(created.envelope.createdAt, NOW);
});

test("unknown fields are refused rather than ignored", () => {
  const created = createRequest(validInput({ surprise: "value" }), { now });
  assert.equal(created.ok, false);
  assert.equal(created.code, "unknown_field");
  assert.ok(created.problems.some(item => item.field === "surprise"));

  const raw = validateRequest({
    version: 1,
    kind: "request",
    direction: "ax_to_nexus",
    objective: "A valid objective",
    role: "ax",
    riskClass: "reversible_internal",
    idempotencyKey: "mission-valid-key-1",
    correlationId: "cor_1",
    extra: true
  }, { now });
  assert.equal(raw.ok, false);
  assert.equal(raw.code, "unknown_field");
});

test("objective, role and risk class are enforced", () => {
  assert.equal(createRequest(validInput({ objective: "hi" }), { now }).code, "objective_required");
  assert.equal(createRequest(validInput({ role: "wizard" }), { now }).code, "role_unknown");
  assert.equal(createRequest(validInput({ riskClass: "harmless" }), { now }).code, "risk_class_unknown");
  assert.equal(createRequest(validInput({ version: 2 }), { now }).code, "version_unsupported");

  const tooLong = validateRequest({
    version: 1,
    kind: "request",
    direction: "ax_to_nexus",
    objective: "x".repeat(2001),
    role: "ax",
    riskClass: "reversible_internal",
    idempotencyKey: "mission-valid-key-1",
    correlationId: "cor_1"
  }, { now });
  assert.equal(tooLong.code, "objective_too_long");
});

test("an adapter outside the read-only allowlist is refused", () => {
  const created = createRequest(validInput({ adapter: "deploy.production" }), { now });
  assert.equal(created.ok, false);
  assert.equal(created.code, "adapter_not_allowed");
});

test("read-only work must name an approved adapter and only its own input fields", () => {
  const noAdapter = createRequest(validInput({ adapter: null, riskClass: "read_only" }), { now });
  assert.equal(noAdapter.ok, false);
  assert.equal(noAdapter.code, "adapter_required_for_read_only");

  const badInput = createRequest(validInput({ adapter: "runtime.health", input: { path: "package.json" } }), { now });
  assert.equal(badInput.ok, false);
  assert.equal(badInput.code, "input_field_not_allowed");

  const bothPaths = createRequest(validInput({ adapter: "repo.inspect", input: { path: "package.json", dir: "docs" } }), { now });
  assert.equal(bothPaths.ok, false);
  assert.equal(bothPaths.code, "input_field_invalid");

  const goodInput = createRequest(validInput({ adapter: "repo.inspect", input: { path: "package.json" } }), { now });
  assert.equal(goodInput.ok, true, JSON.stringify(goodInput.problems));
});

test("idempotency keys must be deterministic", () => {
  const mismatch = createRequest(validInput({ idempotencyKey: "mission:something-else" }), { now });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, "idempotency_key_not_deterministic");

  const random = createRequest(validInput({
    missionId: null,
    taskKey: null,
    idempotencyKey: "3f6b0a1e-9d1c-4b1a-8f2e-1b2c3d4e5f60"
  }), { now });
  assert.equal(random.ok, false);
  assert.equal(random.code, "idempotency_key_not_deterministic");

  const timestampKey = createRequest(validInput({
    missionId: null,
    taskKey: null,
    idempotencyKey: "2026-12-06T12:00:00Z"
  }), { now });
  assert.equal(timestampKey.ok, false);

  const stable = createRequest(validInput({ missionId: null, taskKey: null, idempotencyKey: "owner-request-2026-12-06" }), { now });
  assert.equal(stable.ok, true, JSON.stringify(stable.problems));
});

test("deadlines must be a future ISO-8601 UTC timestamp", () => {
  assert.equal(createRequest(validInput({ deadline: "2026-12-06T13:00:00.000Z" }), { now }).ok, true);
  assert.equal(createRequest(validInput({ deadline: "2026-12-06T11:00:00.000Z" }), { now }).code, "deadline_past");
  assert.equal(createRequest(validInput({ deadline: "tomorrow" }), { now }).code, "deadline_malformed");
});

test("an unconfigured direction is refused", () => {
  const created = createRequest(validInput({ direction: "chatgpt_to_ax" }), { now });
  assert.equal(created.ok, false);
  assert.equal(created.code, "direction_unsupported");
  assert.match(created.problems[0].detail, /connector/i);
});

test("the task submission is exactly the command API body", () => {
  const created = createRequest(validInput({ adapter: "repo.inspect", input: { path: "package.json" } }), { now });
  const submission = toTaskSubmission(created.envelope, { now });
  assert.equal(submission.ok, true, JSON.stringify(submission.problems));
  assert.deepEqual(Object.keys(submission.body).sort(), ["adapter", "idempotencyKey", "input", "objective", "role"]);
  assert.equal(submission.body.adapter, "repo.inspect");
  assert.deepEqual(submission.body.input, { path: "package.json" });
  assert.equal(submission.body.idempotencyKey, created.envelope.idempotencyKey);
  assert.equal(submission.taskId, taskIdForKey(created.envelope.idempotencyKey));
  assert.equal(submission.handoffKey, handoffIdempotencyKey({ missionId: "m-050", taskKey: "task-1" }));
  assert.equal(submission.riskClass, "read_only");
});

test("an invalid envelope cannot be turned into a submission", () => {
  const created = createRequest(validInput({ adapter: "deploy.production" }), { now });
  const submission = toTaskSubmission(created.envelope, { now });
  assert.equal(submission.ok, false);
  assert.equal(submission.body, null);
});

test("a completed task becomes a result report", () => {
  const { report } = fromTask({
    id: "cmd_abc",
    status: "done",
    objective: "Report runtime health",
    adapter: "runtime.health",
    idempotencyKey: "mission:m-050:task-1",
    attempts: 0,
    result: {
      summary: "Workers: 1 live.",
      evidence: ["runtime:workers=1:live=1"],
      verifiedBy: "nexus-1",
      completedAt: "2026-12-06T12:00:01.000Z"
    }
  });
  assert.equal(report.kind, "result");
  assert.equal(report.direction, "nexus_to_ax");
  assert.equal(report.finished, true);
  assert.equal(report.summary, "Workers: 1 live.");
  assert.deepEqual(report.evidence, ["runtime:workers=1:live=1"]);
  assert.equal(report.retryable, false);
  assert.equal(report.completedAt, "2026-12-06T12:00:01.000Z");
});

test("a failed task becomes a retryable failure report, not a result", () => {
  const { report } = fromTask({ id: "cmd_fail", status: "failed", objective: "x", attempts: 1, error: "adapter failed" });
  assert.equal(report.kind, "failure");
  assert.equal(report.finished, true);
  assert.equal(report.retryable, true);
  assert.equal(report.error, "adapter failed");
  assert.equal(report.summary, null);

  const exhausted = fromTask({ id: "cmd_fail", status: "failed", objective: "x", attempts: 3, error: "adapter failed" });
  assert.equal(exhausted.report.retryable, false);
});

test("an in-flight task becomes a progress report", () => {
  const { report } = fromTask({ id: "cmd_work", status: "working", objective: "x", attempts: 0 });
  assert.equal(report.kind, "progress");
  assert.equal(report.finished, false);
  assert.equal(report.retryable, false);
});

test("an unreadable task is refused", () => {
  assert.equal(fromTask(null).ok, false);
  assert.equal(fromTask({ status: "done" }).code, "task_unreadable");
});

test("the same key must describe the same intent", () => {
  const a = createRequest(validInput(), { now }).envelope;
  const b = createRequest(validInput(), { now }).envelope;
  const different = createRequest(validInput({ objective: "Read something else entirely." }), { now }).envelope;
  assert.equal(requestsMatch(a, b), true);
  assert.equal(requestsMatch(a, different), false);
  assert.equal(requestsMatch(a, null), false);
});

test("the contract performs no I/O", () => {
  const original = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("the coordination contract must not perform network I/O");
  };
  try {
    const created = createRequest(validInput(), { now });
    assert.equal(created.ok, true);
    assert.equal(toTaskSubmission(created.envelope, { now }).ok, true);
    assert.equal(fromTask({ id: "cmd_x", status: "done", objective: "x" }).ok, true);
    assert.equal(describeContract().version, CONTRACT_VERSION);
  } finally {
    globalThis.fetch = original;
  }
});
