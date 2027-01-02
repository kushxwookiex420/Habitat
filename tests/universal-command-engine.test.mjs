import test from "node:test";
import assert from "node:assert/strict";
import { createUniversalCommandEngine, normalizeState, taskIdForKey } from "../universal-command-engine.mjs";
import { createToolRegistry } from "../tool-registry.mjs";
import { describeRoles } from "../agent-roles.mjs";

function memoryRepository() {
  const rows = new Map();
  return {
    rows,
    async create(task) {
      if (rows.has(task.id)) throw new Error("duplicate id");
      rows.set(task.id, structuredClone(task));
      return structuredClone(task);
    },
    async get(id) {
      return rows.has(id) ? structuredClone(rows.get(id)) : null;
    },
    async list({ limit = 50, status } = {}) {
      const all = [...rows.values()].filter(row => !status || row.status === status);
      return all.slice(0, limit).map(row => structuredClone(row));
    },
    async update(id, patch) {
      if (!rows.has(id)) return null;
      const next = { ...rows.get(id), ...structuredClone(patch), id };
      rows.set(id, next);
      return structuredClone(next);
    }
  };
}

function setup(options = {}) {
  const repository = memoryRepository();
  const registry = createToolRegistry({ env: options.env || {} });
  let counter = 0;
  const engine = createUniversalCommandEngine({
    repository,
    registry,
    now: options.now || (() => "2026-11-21T12:00:00.000Z"),
    newId: () => "cmd_test_" + (++counter),
    maxAttempts: 2
  });
  return { repository, registry, engine };
}

test("a submitted objective is queued, not reported as work in progress", async () => {
  const { engine } = setup();
  const outcome = await engine.submit({ objective: "Ship the launcher build" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.task.status, "queued");
  assert.equal(outcome.task.result, null);
  assert.equal(outcome.task.statusHistory.length, 1);
  assert.equal(outcome.task.statusHistory[0].to, "queued");
});

test("an objective shorter than three characters is refused", async () => {
  const { engine } = setup();
  const outcome = await engine.submit({ objective: "  a  " });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "invalid_objective");
});

test("an idempotency key returns the same task instead of a second one", async () => {
  const { engine, repository } = setup();
  const first = await engine.submit({ objective: "Rotate the relay keys", idempotencyKey: "owner-2026-11-21-keys" });
  const second = await engine.submit({ objective: "Rotate the relay keys", idempotencyKey: "owner-2026-11-21-keys" });
  assert.equal(second.replayed, true);
  assert.equal(second.task.id, first.task.id);
  assert.equal(repository.rows.size, 1);
});

test("a concurrent idempotent submission replays the winning row instead of failing the insert", async () => {
  const { engine, repository } = setup();
  // Simulate the other request winning after both callers read no existing row: the INSERT reports
  // a duplicate, but the deterministic idempotency id is now present. The engine must replay it.
  repository.create = async task => {
    repository.rows.set(task.id, structuredClone(task));
    throw new Error("UNIQUE constraint failed: habitat_command_tasks.id");
  };
  const outcome = await engine.submit({ objective: "Rotate the relay keys", idempotencyKey: "raced-key" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.replayed, true);
  assert.equal(repository.rows.size, 1);
});

test("cancellation is explicit, terminal, and unavailable to a worker-owned task", async () => {
  const { engine, repository } = setup();
  const task = (await engine.submit({ objective: "Prepare a report" })).task;
  const cancelled = await engine.cancel({ taskId: task.id, by: "owner", reason: "no longer needed" });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.task.status, "cancelled");
  assert.equal(cancelled.task.cancelReason, "no longer needed");
  assert.equal(cancelled.task.statusHistory.at(-1).to, "cancelled");
  assert.equal((await engine.complete({ taskId: task.id, result: { summary: "late", evidence: ["x"] } })).code, "invalid_transition");
  assert.equal((await engine.checkpoint({ taskId: task.id, note: "late" })).code, "invalid_transition");
  assert.equal((await engine.cancel({ taskId: task.id })).code, "invalid_transition");

  const owned = (await engine.submit({ objective: "Worker-owned task" })).task;
  repository.rows.get(owned.id).fence = "fence-live";
  const refused = await engine.cancel({ taskId: owned.id });
  assert.equal(refused.code, "claim_required");
  assert.equal(repository.rows.get(owned.id).status, "queued");
});

test("a plan may reference an unavailable tool but must not claim it ran", async () => {
  const { engine } = setup();
  const task = (await engine.submit({ objective: "Research launcher options" })).task;
  const planned = await engine.plan({
    taskId: task.id,
    steps: [{ step: "search the web", role: "orion", tool: "web.search" }]
  });
  assert.equal(planned.ok, true);
  assert.equal(planned.task.status, "working");
  assert.equal(planned.task.plan[0].toolAvailability, "adapter_missing");
  assert.ok(planned.warnings.some(warning => warning.includes("adapter_missing")));
});

test("a step whose tool is approval gated parks the task for the owner", async () => {
  const { engine } = setup();
  const task = (await engine.submit({ objective: "Deploy the new backend", role: "nexus" })).task;
  const planned = await engine.plan({
    taskId: task.id,
    steps: [{ step: "deploy to render", role: "nexus", tool: "deploy.render" }]
  });
  assert.equal(planned.approvalRequired, true);
  assert.equal(planned.task.status, "needs_approval");
  assert.equal(planned.task.approvals.at(-1).state, "requested");
});

test("approval moves the task to working and a denial fails it honestly", async () => {
  const { engine } = setup();
  const approved = (await engine.submit({ objective: "Deploy to render", role: "nexus" })).task;
  await engine.plan({ taskId: approved.id, steps: [{ step: "deploy", role: "nexus", tool: "deploy.render" }] });
  const granted = await engine.approve({ taskId: approved.id, by: "owner" });
  assert.equal(granted.task.status, "working");
  assert.equal(granted.task.approvals.at(-1).state, "approved");

  const denied = (await engine.submit({ objective: "Buy the ad slot" })).task;
  await engine.requestApproval({ taskId: denied.id, reason: "spends money", action: "payment.spend" });
  const result = await engine.deny({ taskId: denied.id, by: "owner", reason: "not this month" });
  assert.equal(result.task.status, "failed");
  assert.match(result.task.error, /Denied by owner/);
  assert.equal(result.task.result, null);
});

test("a task cannot be completed while approval is pending", async () => {
  const { engine } = setup();
  const task = (await engine.submit({ objective: "Publish the video" })).task;
  await engine.requestApproval({ taskId: task.id, reason: "publishes externally" });
  const outcome = await engine.complete({ taskId: task.id, result: { summary: "done", evidence: ["https://x.test/v"] } });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "approval_pending");
});

test("completion without evidence is refused and leaves the task working", async () => {
  const { engine } = setup();
  const task = (await engine.submit({ objective: "Build the APK", role: "nexus" })).task;
  await engine.plan({ taskId: task.id, steps: [{ step: "assemble", role: "nexus", tool: "system.health" }] });
  const noEvidence = await engine.complete({ taskId: task.id, result: { summary: "built it" } });
  assert.equal(noEvidence.ok, false);
  assert.equal(noEvidence.code, "evidence_required");
  const noSummary = await engine.complete({ taskId: task.id, result: { evidence: ["https://x.test/a.apk"] } });
  assert.equal(noSummary.code, "result_required");
  const after = await engine.get(task.id);
  assert.equal(after.task.status, "working");
  assert.equal(after.task.result, null);
});

test("completion with evidence closes the task and records who verified it", async () => {
  const { engine } = setup();
  const task = (await engine.submit({ objective: "Build the APK", role: "nexus" })).task;
  const outcome = await engine.complete({
    taskId: task.id,
    result: { summary: "APK built", evidence: ["sha256:abc", "https://x.test/app.apk"] },
    verifiedBy: "sentinel"
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.task.status, "done");
  assert.equal(outcome.task.result.verifiedBy, "sentinel");
  assert.equal(outcome.task.result.evidence.length, 2);
  assert.deepEqual(outcome.task.statusHistory.at(-1), {
    from: "queued", to: "done", at: "2026-11-21T12:00:00.000Z", by: "sentinel", reason: "completed with evidence"
  });
});

test("a finished task rejects further transitions", async () => {
  const { engine } = setup();
  const task = (await engine.submit({ objective: "Write the report" })).task;
  await engine.complete({ taskId: task.id, result: { summary: "written", evidence: ["reports/r.md"] } });
  const again = await engine.complete({ taskId: task.id, result: { summary: "written", evidence: ["reports/r.md"] } });
  assert.equal(again.ok, false);
  assert.equal(again.code, "invalid_transition");
  const failed = await engine.fail({ taskId: task.id, error: "nope" });
  assert.equal(failed.code, "invalid_transition");
});

test("failure needs a real error and retries are capped", async () => {
  const { engine } = setup();
  const task = (await engine.submit({ objective: "Repair the build" })).task;
  assert.equal((await engine.fail({ taskId: task.id, error: "  " })).code, "error_required");

  const failed = await engine.fail({ taskId: task.id, error: "gradle failed" });
  assert.equal(failed.task.status, "failed");
  assert.equal(failed.task.error, "gradle failed");

  const first = await engine.retry({ taskId: task.id });
  assert.equal(first.task.status, "queued");
  assert.equal(first.attempts, 1);
  await engine.fail({ taskId: task.id, error: "gradle failed again" });
  const second = await engine.retry({ taskId: task.id });
  assert.equal(second.attempts, 2);
  await engine.fail({ taskId: task.id, error: "still failing" });
  const third = await engine.retry({ taskId: task.id });
  assert.equal(third.ok, false);
  assert.equal(third.code, "attempt_limit_reached");
});

test("a plan cannot borrow another role's tool or name an unknown one", async () => {
  const { engine } = setup();
  const task = (await engine.submit({ objective: "Commit the fix", role: "nexus" })).task;
  const wrongRole = await engine.plan({ taskId: task.id, steps: [{ step: "spend", role: "orion", tool: "payment.spend" }] });
  assert.equal(wrongRole.code, "role_not_allowed");
  const unknownTool = await engine.plan({ taskId: task.id, steps: [{ step: "x", role: "nexus", tool: "nope.tool" }] });
  assert.equal(unknownTool.code, "unknown_tool");
  const emptyPlan = await engine.plan({ taskId: task.id, steps: [] });
  assert.equal(emptyPlan.code, "invalid_plan");
});

test("tasks are readable from a fresh engine over the same store", async () => {
  const { repository, registry, engine } = setup();
  const task = (await engine.submit({ objective: "Persist this objective" })).task;
  await engine.complete({ taskId: task.id, result: { summary: "stored", evidence: ["commit:abc"] } });
  const restarted = createUniversalCommandEngine({ repository, registry });
  const listed = await restarted.list({ status: "done" });
  assert.equal(listed.count, 1);
  assert.equal(listed.tasks[0].id, task.id);
  assert.equal(listed.tasks[0].status, "done");
});

test("legacy worker statuses normalize without pretending to be new work", () => {
  assert.equal(normalizeState("planned"), "queued");
  assert.equal(normalizeState("delegated"), "working");
  assert.equal(normalizeState("interrupted"), "failed");
  assert.equal(normalizeState("verified"), "done");
});

test("the role listing does not claim deployed agents", () => {
  const listing = describeRoles();
  assert.equal(listing.roles.length, 5);
  assert.deepEqual(listing.deployedAgents, []);
  assert.ok(listing.roles.every(role => role.deployed === false));
});

test("priority is persisted, defaults to zero, and is bounded", async () => {
  const { engine } = setup();
  const normal = await engine.submit({ objective: "Run the nightly health sweep" });
  assert.equal(normal.task.priority, 0, "an unspecified priority is an explicit 0, not missing");

  const urgent = await engine.submit({ objective: "Restore the staging database", priority: 100 });
  assert.equal(urgent.task.priority, 100);

  const numericString = await engine.submit({ objective: "Fix the pairing dialog", priority: "25" });
  assert.equal(numericString.task.priority, 25, "a numeric string from JSON clients is accepted");

  for (const bad of [-1, 101, 2.5, "high", {}]) {
    const refused = await engine.submit({ objective: "Whatever this is", priority: bad });
    assert.equal(refused.ok, false, "priority " + JSON.stringify(bad) + " is refused");
    assert.equal(refused.code, "invalid_priority");
  }
});

test("a high priority is an ordering hint only, not an authorization bypass", async () => {
  const { engine } = setup();
  const outcome = await engine.submit({ objective: "Publish the store listing", priority: 100 });
  // Still queued with no plan and no approval: the ordering hint bought nothing executable.
  assert.equal(outcome.task.status, "queued");
  assert.deepEqual(outcome.task.approvals, []);
  const planned = await engine.plan({ taskId: outcome.task.id, steps: [{ step: "Draft the listing copy", role: "ax" }] });
  assert.equal(planned.ok, true);
  assert.equal(planned.task.status !== "completed", true);
});

test("planner signals derive a suggested priority when the owner sets none", async () => {
  const { engine } = setup();
  const outcome = await engine.submit({
    objective: "Restore the staging command path",
    signals: {
      urgency: "critical",
      impact: "critical",
      deadlineAt: "2026-11-21T00:00:00.000Z" // already past the test clock
    }
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.task.priority, 90);
  assert.equal(outcome.task.prioritySource, "derived");
  assert.ok(Array.isArray(outcome.task.priorityReasons));
  assert.ok(outcome.task.priorityReasons.length > 0);
});

test("an explicit owner priority beats the suggestion, and the source says so", async () => {
  const { engine } = setup();
  const outcome = await engine.submit({
    objective: "Restore the staging command path",
    priority: 5,
    signals: { urgency: "critical", impact: "critical" }
  });
  assert.equal(outcome.task.priority, 5);
  assert.equal(outcome.task.prioritySource, "owner");
  assert.equal(outcome.task.priorityReasons, undefined);
});

test("a task with neither priority nor signals queues at zero", async () => {
  const { engine } = setup();
  const outcome = await engine.submit({ objective: "Routine sweep of the queue" });
  assert.equal(outcome.task.priority, 0);
  assert.equal(outcome.task.prioritySource, "derived");
  assert.deepEqual(outcome.task.priorityReasons, ["no signals supplied"]);
});

test("derived priority never escapes the queue's range, even from hostile signals", async () => {
  const { engine } = setup();
  for (const signals of [{ urgency: 999, impact: 999, blockedCount: 999 }, { urgency: "bogus", deadlineAt: "x" }]) {
    const outcome = await engine.submit({ objective: "Hostile signal probe", signals });
    assert.equal(outcome.ok, true);
    assert.equal(Number.isInteger(outcome.task.priority), true);
    assert.ok(outcome.task.priority >= 0 && outcome.task.priority <= 100);
  }
});


test("read-only adapter input is persisted as bounded structured task data", async () => {
  const { engine, repository } = setup();
  const outcome = await engine.submit({
    objective: "Inspect the project README",
    adapter: "repo.inspect",
    input: { path: "README.md" },
    idempotencyKey: "typed-input-readme"
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.task.input, { path: "README.md" });
  assert.deepEqual(await repository.get(outcome.task.id), outcome.task);
});

test("adapter input rejects unknown fields, ambiguous paths, and input without an adapter", async () => {
  const { engine, repository } = setup();
  const cases = [
    { objective: "Inspect files", adapter: "repo.inspect", input: { path: "README.md", shell: "id" } },
    { objective: "Inspect files", adapter: "repo.inspect", input: { path: "README.md", dir: "tests" } },
    { objective: "Inspect files", input: { path: "README.md" } },
    { objective: "Inspect files", adapter: "runtime.health", input: { path: "README.md" } }
  ];
  for (const item of cases) {
    const outcome = await engine.submit(item);
    assert.equal(outcome.ok, false, JSON.stringify(item));
    assert.equal(outcome.code, "invalid_input", JSON.stringify(item));
  }
  assert.equal(repository.rows.size, 0, "invalid adapter input must not create durable tasks");
});

test("adapter input rejects oversized and non-object payloads before task creation", async () => {
  const { engine, repository } = setup();
  for (const input of ["README.md", { path: "a".repeat(241) }, { path: "a".repeat(1025) }]) {
    const outcome = await engine.submit({ objective: "Inspect the project", adapter: "repo.inspect", input });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "invalid_input");
  }
  assert.equal(repository.rows.size, 0);
});


test("a reused idempotency key replays only the same intent", async () => {
  const { engine, repository } = setup();
  const base = {
    objective: "Inspect the project README",
    adapter: "repo.inspect",
    input: { path: "README.md" },
    idempotencyKey: "intent-aware-1"
  };

  const first = await engine.submit(base);
  assert.equal(first.replayed, false);

  const sameIntent = await engine.submit({ ...base, objective: "  Inspect   the project README " });
  assert.equal(sameIntent.ok, true);
  assert.equal(sameIntent.replayed, true);
  assert.equal(sameIntent.task.id, first.task.id);

  const conflicts = [
    { ...base, objective: "Inspect the package manifest" },
    { ...base, adapter: "runtime.health", input: undefined },
    { ...base, input: { path: "package.json" } },
    { ...base, adapter: null, input: null }
  ];
  for (const changed of conflicts) {
    const conflict = await engine.submit(changed);
    assert.equal(conflict.ok, false, JSON.stringify(changed));
    assert.equal(conflict.code, "idempotency_conflict", JSON.stringify(changed));
    assert.equal(conflict.taskId, first.task.id);
  }

  assert.equal(repository.rows.size, 1, "a conflicting intent never creates a second task");
  const stored = await repository.get(first.task.id);
  assert.equal(stored.objective, "Inspect the project README");
  assert.equal(stored.adapter, "repo.inspect");
  assert.deepEqual(stored.input, { path: "README.md" });
});


test("a reused key with the same objective, adapter, input and role replays the original task", async () => {
  const { engine, repository } = setup();
  const request = {
    objective: "Inspect the project README",
    role: "sentinel",
    adapter: "repo.inspect",
    input: { path: "README.md" },
    idempotencyKey: "role-replay-1"
  };
  const first = await engine.submit(request);
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);
  assert.equal(first.task.role, "sentinel");

  const replay = await engine.submit({ ...request, objective: "  Inspect   the project README " });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.task.id, first.task.id);
  assert.equal(replay.task.role, "sentinel");
  assert.equal(repository.rows.size, 1);
});

test("a reused key with a different valid role is an explicit conflict and leaves the original unchanged", async () => {
  const { engine, repository } = setup();
  const original = await engine.submit({
    objective: "Inspect the project README",
    role: "ax",
    adapter: "repo.inspect",
    input: { path: "README.md" },
    idempotencyKey: "role-conflict-1"
  });
  assert.equal(original.ok, true);

  const conflict = await engine.submit({
    objective: "Inspect the project README",
    role: "sentinel",
    adapter: "repo.inspect",
    input: { path: "README.md" },
    idempotencyKey: "role-conflict-1"
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "idempotency_conflict");
  assert.equal(conflict.taskId, original.task.id);

  assert.equal(repository.rows.size, 1, "a role conflict never creates a second task");
  const stored = await repository.get(original.task.id);
  assert.equal(stored.role, "ax", "the original task keeps the role it was created with");
  assert.equal(stored.objective, "Inspect the project README");
  assert.deepEqual(stored.input, { path: "README.md" });
  assert.equal(stored.status, "queued");
});

function raceRepository(storedTask) {
  let lookups = 0;
  return {
    lookups: () => lookups,
    async get() {
      lookups += 1;
      return lookups === 1 ? null : structuredClone(storedTask);
    },
    async create() {
      throw new Error("UNIQUE constraint failed: habitat_command_tasks.id");
    },
    async list() {
      return [structuredClone(storedTask)];
    },
    async update() {
      throw new Error("a conflicting race must not write");
    }
  };
}

test("concurrent-insert recovery compares role and refuses a different-role replay", async () => {
  const key = "role-race-conflict-1";
  const stored = {
    id: taskIdForKey(key),
    objective: "Inspect the project README",
    role: "ax",
    status: "queued",
    adapter: "repo.inspect",
    input: { path: "README.md" },
    attempts: 0,
    createdAt: "2026-11-21T12:00:00.000Z",
    updatedAt: "2026-11-21T12:00:00.000Z",
    statusHistory: [],
    idempotencyKey: key
  };
  const repository = raceRepository(stored);
  const engine = createUniversalCommandEngine({ repository, registry: createToolRegistry({ env: {} }) });

  const outcome = await engine.submit({
    objective: "Inspect the project README",
    role: "sentinel",
    adapter: "repo.inspect",
    input: { path: "README.md" },
    idempotencyKey: key
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "idempotency_conflict");
  assert.equal(outcome.taskId, stored.id);
  assert.equal(repository.lookups(), 2, "the race path re-read the row before replaying");
  assert.equal((await repository.list()).length, 1);
});

test("concurrent-insert recovery still replays when the raced row has the same intent and role", async () => {
  const key = "role-race-replay-1";
  const stored = {
    id: taskIdForKey(key),
    objective: "Inspect the project README",
    role: "sentinel",
    status: "queued",
    adapter: "repo.inspect",
    input: { path: "README.md" },
    attempts: 0,
    createdAt: "2026-11-21T12:00:00.000Z",
    updatedAt: "2026-11-21T12:00:00.000Z",
    statusHistory: [],
    idempotencyKey: key
  };
  const repository = raceRepository(stored);
  const engine = createUniversalCommandEngine({ repository, registry: createToolRegistry({ env: {} }) });

  const outcome = await engine.submit({
    objective: "Inspect the project README",
    role: "sentinel",
    adapter: "repo.inspect",
    input: { path: "README.md" },
    idempotencyKey: key
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.replayed, true);
  assert.equal(outcome.task.id, stored.id);
  assert.equal(outcome.task.role, "sentinel");
});
