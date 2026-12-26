import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createD1CommandTaskRepository } from "../d1-command-task-repository.mjs";
import { createUniversalCommandEngine } from "../universal-command-engine.mjs";
import { claimNextTask, claimTask, intakeGithubEvent, readTask, sweepExpiredLeases } from "../ax-task-deliveries.mjs";
import { registerAxGateway } from "../ax-gateway.mjs";
import { runTick } from "../scripts/nexus-tick.mjs";
import { enableTestExecutionControls } from "./helpers/enable-test-execution-controls.mjs";
import {
  DELIVERY_LANE,
  bridgeDeliveryToCommand,
  commandTaskIdForDelivery,
  finalizeCommandHandoff,
  idempotencyKeyForDelivery,
  parseCommandDirective,
  reconcileCommandHandoffs,
  reserveDeliveryForCommand
} from "../ax-command-intake.mjs";

/**
 * The intake -> command-task bridge, exercised against the real delivery ledger, the real universal
 * engine, the real D1-shaped command repository and a real NEXUS tick, with SQLite behind the D1
 * HTTP shape. This is NOT a live Cloudflare D1 test and proves nothing about a deployment.
 */

const openTaskFence = async () => ({ readable: true, enabled: true });
const ACTOR = 332042516;
const REPO = "kushxwookiex420/Habitat";
const ISSUE = 149;
const CREDS = {
  CLOUDFLARE_ACCOUNT_ID: "acct-intake",
  HABITAT_D1_DATABASE_ID: "db-intake-0001",
  HABITAT_D1_API_TOKEN: "d1_token_intake_" + "x".repeat(20),
  NEXUS_RUNTIME_ENABLED: "true"
};
const quiet = { log() {}, warn() {}, error() {} };

function ledger() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0028_ax_tick_runs.sql", import.meta.url), "utf8"));
  const query = async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
  const fetchImpl = async (_url, init = {}) => {
    const { sql, params = [] } = JSON.parse(init.body || "{}");
    const rows = db.prepare(sql).all(...params);
    return { ok: true, status: 200, async json() { return { success: true, result: [{ results: rows }] }; } };
  };
  const repository = createD1CommandTaskRepository({
    accountId: CREDS.CLOUDFLARE_ACCOUNT_ID,
    databaseId: CREDS.HABITAT_D1_DATABASE_ID,
    apiToken: CREDS.HABITAT_D1_API_TOKEN,
    fetchImpl
  });
  return { db, query, fetchImpl, repository };
}

function commandEngine(repository) {
  return createUniversalCommandEngine({ repository, registry: { get: () => null } });
}

function githubPayload(body) {
  return {
    action: "created",
    repository: { full_name: REPO },
    sender: { id: ACTOR, login: "kushxwookiex420" },
    issue: { number: ISSUE },
    comment: { body }
  };
}

async function accept(query, deliveryId, directive) {
  return intakeGithubEvent({
    query,
    event: "issue_comment",
    deliveryId,
    payload: githubPayload(directive),
    allowActorIds: [ACTOR],
    allowRepo: REPO,
    allowIssues: [ISSUE]
  });
}

const DIRECTIVE = "/habitat-task command adapter=repo.inspect path=nexus-runtime.mjs -- Inspect the NEXUS runtime";

// --- parser ------------------------------------------------------------------------------------

test("only the explicit command form is parsed, and each field is bounded", () => {
  assert.deepEqual(parseCommandDirective("command adapter=repo.inspect path=nexus-runtime.mjs -- Inspect the runtime"), {
    ok: true, adapter: "repo.inspect", input: { path: "nexus-runtime.mjs" }, objective: "Inspect the runtime"
  });
  assert.deepEqual(parseCommandDirective("command adapter=runtime.health -- Report runtime health"), {
    ok: true, adapter: "runtime.health", input: null, objective: "Report runtime health"
  });
  assert.deepEqual(parseCommandDirective("command adapter=task.inspect taskId=cmd_abc -- Inspect that task"), {
    ok: true, adapter: "task.inspect", input: { taskId: "cmd_abc" }, objective: "Inspect that task"
  });

  const rejections = {
    "queue.inspect runtime": "directive_not_command",
    "command adapter=runtime.health": "objective_separator_missing",
    "command adapter=runtime.health -- ": "objective_required",
    "command adapter=repo.inspect -- Inspect": "repo_path_required",
    "command adapter=repo.inspect path=a dir=b -- Inspect": "repo_path_required",
    "command adapter=shell.exec -- Run": "adapter_not_allowed",
    "command path=nexus-runtime.mjs -- Inspect": "adapter_required",
    "command adapter=repo.inspect path=a extra=b -- Inspect": "directive_field_not_allowed",
    "command adapter=repo.inspect path=a path=b -- Inspect": "directive_field_duplicate",
    "command adapter=repo.inspect path= -- Inspect": "directive_field_empty",
    "command adapter=runtime.health taskId=cmd_abc -- Report": "directive_field_not_allowed"
  };
  for (const [directive, code] of Object.entries(rejections)) {
    assert.equal(parseCommandDirective(directive).code, code, directive);
  }
});

// --- exclusive handoff -------------------------------------------------------------------------

test("an accepted directive is reserved atomically, then becomes one typed command task", async () => {
  const { query, repository } = ledger();
  await repository.initialize();
  const engine = commandEngine(repository);
  const intake = await accept(query, "delivery-bridge-1", DIRECTIVE);
  assert.equal(intake.ok, true);

  const bridged = await bridgeDeliveryToCommand({
    query, engine, taskId: intake.taskId, deliveryId: "delivery-bridge-1"
  });
  assert.equal(bridged.ok, true, JSON.stringify(bridged));
  assert.equal(bridged.commandTaskId, commandTaskIdForDelivery("delivery-bridge-1"));
  assert.equal(bridged.state, "queued");
  assert.equal(bridged.dispatched, true);

  const stored = await repository.get(bridged.commandTaskId);
  assert.equal(stored.adapter, "repo.inspect");
  assert.deepEqual(stored.input, { path: "nexus-runtime.mjs" });
  assert.equal(stored.idempotencyKey, idempotencyKeyForDelivery("delivery-bridge-1"));
  assert.equal(stored.requestedBy, "github:" + ACTOR);
  assert.equal(stored.status, "queued");

  const delivery = await readTask({ query, taskId: intake.taskId });
  assert.equal(delivery.task.state, "dispatched");
  assert.equal(delivery.task.lease_owner, DELIVERY_LANE);
  assert.equal(delivery.task.lease_expires_at, null, "a completed handoff releases its reservation lease");
  // The two ledgers stay separate: no command-task fields were written into the delivery row.
  assert.equal(JSON.stringify(delivery.task).includes("cmd_"), false);
});

test("a dispatched delivery cannot be claimed by either legacy path", async () => {
  const { query, repository } = ledger();
  await repository.initialize();
  const engine = commandEngine(repository);
  const intake = await accept(query, "delivery-bridge-exclusive", DIRECTIVE);
  await bridgeDeliveryToCommand({ query, engine, taskId: intake.taskId, deliveryId: "delivery-bridge-exclusive" });

  const byId = await claimTask({ fenceCheck: openTaskFence, query, taskId: intake.taskId, owner: "legacy-worker" });
  assert.equal(byId.ok, false);
  assert.equal(byId.code, "task_not_claimable");
  assert.equal(byId.state, "dispatched");

  const next = await claimNextTask({ query, owner: "legacy-worker" });
  assert.equal(next.ok, false);
  assert.equal(next.code, "no_claimable_task");
  assert.equal((await readTask({ query, taskId: intake.taskId })).task.state, "dispatched");
});

test("concurrent bridge and legacy claims never produce two execution lanes", async () => {
  const { query, repository } = ledger();
  await repository.initialize();
  const engine = commandEngine(repository);

  for (let index = 0; index < 20; index += 1) {
    const deliveryId = "delivery-race-" + index;
    const intake = await accept(query, deliveryId, DIRECTIVE);
    const [bridge, claim] = await Promise.all([
      bridgeDeliveryToCommand({ query, engine, taskId: intake.taskId, deliveryId }),
      claimTask({ fenceCheck: openTaskFence, query, taskId: intake.taskId, owner: "legacy-worker-" + index })
    ]);
    const delivery = (await readTask({ query, taskId: intake.taskId })).task;
    const tasks = (await repository.list({ limit: 100 }))
      .filter(task => task.id === commandTaskIdForDelivery(deliveryId));

    if (claim.ok) {
      assert.equal(delivery.state, "running", "the legacy claim won the row");
      assert.equal(bridge.ok, false, "the bridge must not also hand off a claimed delivery");
      assert.equal(bridge.code, "delivery_not_bridgeable");
      assert.equal(tasks.length, 0, "no command task may exist for a legacy-owned delivery");
    } else {
      assert.equal(bridge.ok, true, JSON.stringify(bridge));
      assert.equal(delivery.state, "dispatched");
      assert.equal(tasks.length, 1, "exactly one command task owns the delivery");
    }
  }
});

test("a legacy claim that lands between the bridge's read and its reservation wins the delivery", async () => {
  const { query, repository } = ledger();
  await repository.initialize();
  const engine = commandEngine(repository);
  const intake = await accept(query, "delivery-interleave", DIRECTIVE);

  let claimed = false;
  const interleaved = async (sql, params = []) => {
    const rows = await query(sql, params);
    if (!claimed && /^\s*select/i.test(sql) && /FROM habitat_ax_task_deliveries/i.test(sql)) {
      claimed = true;
      // A legacy worker claims the row in the window after the bridge read it.
      await claimTask({ fenceCheck: openTaskFence, query, taskId: intake.taskId, owner: "legacy-interleaved" });
    }
    return rows;
  };

  const bridged = await bridgeDeliveryToCommand({
    query: interleaved, engine, taskId: intake.taskId, deliveryId: "delivery-interleave"
  });
  assert.equal(bridged.ok, false);
  assert.equal(bridged.code, "delivery_not_bridgeable");
  assert.equal((await repository.list({ limit: 50 })).length, 0, "no command task may be created after the legacy claim");
  assert.equal((await readTask({ query, taskId: intake.taskId })).task.state, "running");
});

test("a crash after the reservation is recoverable and never duplicates the task", async () => {
  const { query, repository } = ledger();
  await repository.initialize();
  const intake = await accept(query, "delivery-bridge-crash-reserve", DIRECTIVE);
  const crashing = {
    async submit() { throw new Error("command store unavailable"); }
  };

  const crashed = await bridgeDeliveryToCommand({
    query, engine: crashing, taskId: intake.taskId, deliveryId: "delivery-bridge-crash-reserve"
  });
  assert.equal(crashed.ok, false);
  assert.equal(crashed.code, "command_store_unavailable");
  const reserved = (await readTask({ query, taskId: intake.taskId })).task;
  assert.equal(reserved.state, "dispatched");
  assert.equal(reserved.lease_owner, DELIVERY_LANE);
  assert.ok(reserved.lease_expires_at, "the interrupted handoff keeps its reservation lease");
  assert.equal((await repository.list({ limit: 50 })).length, 0);

  const recovered = await bridgeDeliveryToCommand({
    query, engine: commandEngine(repository), taskId: intake.taskId, deliveryId: "delivery-bridge-crash-reserve"
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.dispatched, true);
  assert.equal((await repository.list({ limit: 50 })).length, 1);
  assert.equal((await readTask({ query, taskId: intake.taskId })).task.lease_expires_at, null);
});

test("a crash after submission but before finalize replays the original task", async () => {
  const { query, repository } = ledger();
  await repository.initialize();
  const engine = commandEngine(repository);
  const intake = await accept(query, "delivery-bridge-crash-finalize", DIRECTIVE);

  const reserved = await reserveDeliveryForCommand({ query, deliveryId: intake.taskId });
  assert.equal(reserved.ok, true);
  const submitted = await engine.submit({
    objective: "Inspect the NEXUS runtime",
    requestedBy: "github:" + ACTOR,
    role: "ax",
    idempotencyKey: idempotencyKeyForDelivery("delivery-bridge-crash-finalize"),
    adapter: "repo.inspect",
    input: { path: "nexus-runtime.mjs" }
  });
  assert.equal(submitted.ok, true);

  const repaired = await bridgeDeliveryToCommand({
    query, engine, taskId: intake.taskId, deliveryId: "delivery-bridge-crash-finalize"
  });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.replayed, true);
  assert.equal(repaired.commandTaskId, submitted.task.id);
  assert.equal((await repository.list({ limit: 50 })).length, 1);
  assert.equal((await readTask({ query, taskId: intake.taskId })).task.lease_expires_at, null);
});

test("the lease sweeper never requeues a dispatched handoff into the legacy queue", async () => {
  const { query, repository } = ledger();
  await repository.initialize();
  const engine = commandEngine(repository);
  const intake = await accept(query, "delivery-bridge-sweep", DIRECTIVE);
  const startedAt = "2026-12-06T00:00:00.000Z";
  await reserveDeliveryForCommand({ query, deliveryId: intake.taskId, now: () => startedAt, leaseMs: 1000 });

  const swept = await sweepExpiredLeases({
    query,
    now: () => new Date(Date.parse(startedAt) + 5000).toISOString()
  });
  assert.deepEqual(swept.requeued, [], "a dispatched delivery is never handed back to the legacy queue");
  assert.deepEqual(swept.timedOut, []);
  const delivery = (await readTask({ query, taskId: intake.taskId })).task;
  assert.equal(delivery.state, "dispatched");
  assert.equal((await claimNextTask({ query, owner: "legacy-worker" })).code, "no_claimable_task");
  assert.equal((await repository.list({ limit: 50 })).length, 0, "no command task was created by the sweeper");
});

test("an expired reservation is recovered by reconciliation through the same idempotent submit", async () => {
  const { query, repository } = ledger();
  await repository.initialize();
  const engine = commandEngine(repository);
  const intake = await accept(query, "delivery-bridge-reconcile", DIRECTIVE);
  const startedAt = "2026-12-06T00:00:00.000Z";

  const reserved = await reserveDeliveryForCommand({
    query, deliveryId: intake.taskId, now: () => startedAt, leaseMs: 1000
  });
  assert.equal(reserved.ok, true);
  assert.equal((await repository.list({ limit: 50 })).length, 0);

  const reconciled = await reconcileCommandHandoffs({
    query,
    engine,
    now: () => new Date(Date.parse(startedAt) + 5000).toISOString()
  });
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.attempted, 1);
  assert.equal(reconciled.recovered, 1);
  assert.equal((await repository.list({ limit: 50 })).length, 1);
  const delivery = (await readTask({ query, taskId: intake.taskId })).task;
  assert.equal(delivery.state, "dispatched");
  assert.equal(delivery.lease_expires_at, null);
});

test("a finalized handoff is not re-reconciled and stays owned by the command lane", async () => {
  const { query, repository } = ledger();
  await repository.initialize();
  const engine = commandEngine(repository);
  const intake = await accept(query, "delivery-bridge-idempotent-reconcile", DIRECTIVE);
  await bridgeDeliveryToCommand({ query, engine, taskId: intake.taskId, deliveryId: "delivery-bridge-idempotent-reconcile" });

  const reconciled = await reconcileCommandHandoffs({ query, engine });
  assert.equal(reconciled.attempted, 0);
  assert.equal((await repository.list({ limit: 50 })).length, 1);
});

test("a redelivered webhook replays the same command task and never creates a second one", async () => {
  const { query, repository } = ledger();
  await repository.initialize();
  const engine = commandEngine(repository);
  const intake = await accept(query, "delivery-bridge-2", DIRECTIVE);
  const first = await bridgeDeliveryToCommand({ query, engine, taskId: intake.taskId, deliveryId: "delivery-bridge-2" });
  const second = await bridgeDeliveryToCommand({ query, engine, taskId: intake.taskId, deliveryId: "delivery-bridge-2" });

  assert.equal(second.ok, true);
  assert.equal(second.replayed, true);
  assert.equal(second.commandTaskId, first.commandTaskId);
  assert.equal((await repository.list({ limit: 50 })).length, 1);
});

test("a malformed or side-effecting directive is refused before reservation and the delivery stays queued", async () => {
  const { query, repository } = ledger();
  await repository.initialize();
  const engine = commandEngine(repository);
  const intake = await accept(query, "delivery-bridge-3", "/habitat-task command adapter=shell.exec -- Run something");

  const refused = await bridgeDeliveryToCommand({ query, engine, taskId: intake.taskId, deliveryId: "delivery-bridge-3" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "adapter_not_allowed");
  assert.equal((await repository.list({ limit: 50 })).length, 0);
  const delivery = (await readTask({ query, taskId: intake.taskId })).task;
  assert.equal(delivery.state, "queued");
  assert.equal(delivery.lease_owner, null, "a refused directive never reserves the delivery");
});

test("a delivery already claimed by the delivery worker is not bridged into a second lane", async () => {
  const { query, repository } = ledger();
  await repository.initialize();
  const engine = commandEngine(repository);
  const intake = await accept(query, "delivery-bridge-4", DIRECTIVE);
  await query("UPDATE habitat_ax_task_deliveries SET state = 'running' WHERE delivery_id = ?", [intake.taskId]);

  const refused = await bridgeDeliveryToCommand({ query, engine, taskId: intake.taskId, deliveryId: "delivery-bridge-4" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "delivery_not_bridgeable");
  assert.equal((await repository.list({ limit: 50 })).length, 0);
});

test("the existing real NEXUS tick executes the bridged task and persists independently checkable evidence", async () => {
  const { query, fetchImpl, repository } = ledger();
  await repository.initialize();
  const engine = commandEngine(repository);
  const intake = await accept(query, "delivery-bridge-5", DIRECTIVE);
  const bridged = await bridgeDeliveryToCommand({ query, engine, taskId: intake.taskId, deliveryId: "delivery-bridge-5" });
  assert.equal(bridged.ok, true);

  await enableTestExecutionControls({ query });
  const tick = await runTick({ env: { ...CREDS }, fetchImpl, log: quiet });
  assert.equal(tick.exitCode, 0, JSON.stringify(tick.report));
  assert.equal(tick.report.tick.completed, 1);

  const stored = await repository.get(bridged.commandTaskId);
  assert.equal(stored.status, "done");
  assert.equal(stored.adapter, "repo.inspect");

  const content = readFileSync(new URL("../nexus-runtime.mjs", import.meta.url));
  const digest = createHash("sha256").update(content).digest("hex");
  assert.deepEqual(stored.result.evidence, [
    "repo.file:nexus-runtime.mjs#bytes=0-" + content.length + "@sha256:" + digest
  ]);

  // Execution belongs to the command ledger. The delivery receipt records intake only.
  assert.equal((await readTask({ query, taskId: intake.taskId })).task.state, "dispatched");
});

test("a tick reconciles an expired handoff reservation and executes it exactly once", async () => {
  const { query, fetchImpl, repository } = ledger();
  await repository.initialize();
  const intake = await accept(query, "delivery-tick-reconcile-1", DIRECTIVE);
  assert.equal(intake.ok, true);

  // Simulate a worker that reserved the delivery and crashed before submitting the task.
  const reserved = await reserveDeliveryForCommand({
    query, deliveryId: intake.taskId,
    now: () => new Date(Date.now() - 10 * 60_000).toISOString()
  });
  assert.equal(reserved.ok, true);
  assert.equal((await repository.list({ limit: 10 })).length, 0, "no task exists before recovery");

  await enableTestExecutionControls({ query });
  const tick = await runTick({ env: { ...CREDS }, fetchImpl, log: quiet });
  assert.equal(tick.exitCode, 0, JSON.stringify(tick.report));
  assert.equal(tick.report.handoffs.ok, true, JSON.stringify(tick.report.handoffs));
  assert.equal(tick.report.handoffs.recovered, 1);
  assert.equal(tick.report.tick.completed, 1);

  const stored = await repository.get(commandTaskIdForDelivery("delivery-tick-reconcile-1"));
  assert.equal(stored.status, "done");

  // A second tick must find nothing stale and must not create a second task.
  await enableTestExecutionControls({ query });
  const again = await runTick({ env: { ...CREDS }, fetchImpl, log: quiet });
  assert.equal(again.exitCode, 0, JSON.stringify(again.report));
  assert.equal(again.report.handoffs.attempted, 0);
  assert.equal((await repository.list({ limit: 50 })).length, 1);
  const rows = await query("SELECT state, lease_expires_at FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [intake.taskId]);
  assert.equal(rows[0].state, "dispatched");
  assert.equal(rows[0].lease_expires_at, null);
});

// --- gateway wiring ----------------------------------------------------------------------------

function gatewayHarness({ query, engine }) {
  const app = express();
  app.use(express.json({ limit: "64kb", verify: (req, _res, buffer) => { req.rawBody = buffer.toString("utf8"); } }));
  registerAxGateway(app, {
    enabled: true,
    repository: { query },
    commandEngine: engine,
    githubIntakeFenceCheck: async () => ({ readable: true, enabled: true }),
    now: () => Date.parse("2026-12-06T00:00:00.000Z"),
    log: quiet
  });
  return new Promise(resolve => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    instance.unref();
  });
}

async function postWebhook(server, { body, delivery }) {
  const signature = "sha256=" + createHmac("sha256", "bridge-test-secret").update(body).digest("hex");
  const response = await fetch("http://127.0.0.1:" + server.address().port + "/ax/v1/github/events", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "issue_comment",
      "x-github-delivery": delivery,
      "x-hub-signature-256": signature
    },
    body
  });
  return { status: response.status, body: await response.json() };
}

test("the real webhook route queues the command task when an engine is attached", async () => {
  const { query, repository } = ledger();
  await repository.initialize();
  const engine = commandEngine(repository);
  const saved = {
    HABITAT_GITHUB_WEBHOOK_SECRET: process.env.HABITAT_GITHUB_WEBHOOK_SECRET,
    HABITAT_GITHUB_ACTOR_IDS: process.env.HABITAT_GITHUB_ACTOR_IDS,
    HABITAT_GITHUB_REPO: process.env.HABITAT_GITHUB_REPO,
    HABITAT_GITHUB_ISSUES: process.env.HABITAT_GITHUB_ISSUES,
    HABITAT_GITHUB_WEBHOOK_INTAKE_ENABLED: process.env.HABITAT_GITHUB_WEBHOOK_INTAKE_ENABLED
  };
  process.env.HABITAT_GITHUB_WEBHOOK_INTAKE_ENABLED = "true";
  process.env.HABITAT_GITHUB_WEBHOOK_SECRET = "bridge-test-secret";
  process.env.HABITAT_GITHUB_ACTOR_IDS = String(ACTOR);
  process.env.HABITAT_GITHUB_REPO = REPO;
  process.env.HABITAT_GITHUB_ISSUES = String(ISSUE);
  try {
    const server = await gatewayHarness({ query, engine });
    const body = JSON.stringify(githubPayload(DIRECTIVE));
    const first = await postWebhook(server, { body, delivery: "webhook-bridge-1" });
    assert.equal(first.status, 202);
    assert.equal(first.body.duplicate, false);
    assert.equal(first.body.command.ok, true, JSON.stringify(first.body));
    assert.equal(first.body.command.taskId, commandTaskIdForDelivery("webhook-bridge-1"));
    assert.equal((await repository.get(first.body.command.taskId)).status, "queued");

    const replay = await postWebhook(server, { body, delivery: "webhook-bridge-1" });
    assert.equal(replay.status, 202);
    assert.equal(replay.body.duplicate, true);
    assert.equal(replay.body.taskId, first.body.taskId);
    assert.equal(replay.body.command.taskId, first.body.command.taskId);
    assert.equal((await repository.list({ limit: 50 })).length, 1);

    const malformed = await postWebhook(server, {
      body: JSON.stringify(githubPayload("/habitat-task command adapter=nope -- Try it")),
      delivery: "webhook-bridge-2"
    });
    assert.equal(malformed.status, 202);
    assert.equal(malformed.body.command.ok, false);
    assert.equal(malformed.body.command.code, "adapter_not_allowed");
    assert.equal((await repository.list({ limit: 50 })).length, 1, "nothing was queued for the refused directive");

    server.close();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("without an attached engine the webhook keeps its delivery-only response", async () => {
  const { query, repository } = ledger();
  await repository.initialize();
  const saved = {
    HABITAT_GITHUB_WEBHOOK_SECRET: process.env.HABITAT_GITHUB_WEBHOOK_SECRET,
    HABITAT_GITHUB_ACTOR_IDS: process.env.HABITAT_GITHUB_ACTOR_IDS,
    HABITAT_GITHUB_REPO: process.env.HABITAT_GITHUB_REPO,
    HABITAT_GITHUB_ISSUES: process.env.HABITAT_GITHUB_ISSUES,
    HABITAT_GITHUB_WEBHOOK_INTAKE_ENABLED: process.env.HABITAT_GITHUB_WEBHOOK_INTAKE_ENABLED
  };
  process.env.HABITAT_GITHUB_WEBHOOK_INTAKE_ENABLED = "true";
  process.env.HABITAT_GITHUB_WEBHOOK_SECRET = "bridge-test-secret";
  process.env.HABITAT_GITHUB_ACTOR_IDS = String(ACTOR);
  process.env.HABITAT_GITHUB_REPO = REPO;
  process.env.HABITAT_GITHUB_ISSUES = String(ISSUE);
  try {
    const server = await gatewayHarness({ query, engine: null });
    const result = await postWebhook(server, { body: JSON.stringify(githubPayload(DIRECTIVE)), delivery: "webhook-bridge-3" });
    assert.equal(result.status, 202);
    assert.equal(result.body.command, undefined);
    assert.equal((await readTask({ query, taskId: result.body.taskId })).task.state, "queued");
    assert.equal((await repository.list({ limit: 50 })).length, 0);
    server.close();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("finalize refuses a row this lane does not own", async () => {
  const { query, repository } = ledger();
  await repository.initialize();
  const intake = await accept(query, "delivery-bridge-finalize-guard", DIRECTIVE);
  await query("UPDATE habitat_ax_task_deliveries SET state = 'running', lease_owner = 'legacy-worker' WHERE delivery_id = ?", [intake.taskId]);
  assert.equal(await finalizeCommandHandoff({ query, deliveryId: intake.taskId }), false);
});
