import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createD1CommandTaskRepository } from "../d1-command-task-repository.mjs";
import { createUniversalCommandEngine } from "../universal-command-engine.mjs";
import { intakeGithubEvent, readTask } from "../ax-task-deliveries.mjs";
import { registerAxGateway } from "../ax-gateway.mjs";
import { runTick } from "../scripts/nexus-tick.mjs";
import {
  bridgeDeliveryToCommand,
  commandTaskIdForDelivery,
  idempotencyKeyForDelivery,
  parseCommandDirective
} from "../ax-command-intake.mjs";

/**
 * The intake -> command-task bridge, exercised against the real delivery ledger, the real universal
 * engine, the real D1-shaped command repository and a real NEXUS tick, with SQLite behind the D1
 * HTTP shape. This is NOT a live Cloudflare D1 test and proves nothing about a deployment.
 */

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

// --- bridge ------------------------------------------------------------------------------------

test("an accepted directive becomes one typed command task and acknowledges the delivery", async () => {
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
  assert.equal(bridged.acknowledged, true);

  const stored = await repository.get(bridged.commandTaskId);
  assert.equal(stored.adapter, "repo.inspect");
  assert.deepEqual(stored.input, { path: "nexus-runtime.mjs" });
  assert.equal(stored.idempotencyKey, idempotencyKeyForDelivery("delivery-bridge-1"));
  assert.equal(stored.requestedBy, "github:" + ACTOR);
  assert.equal(stored.status, "queued");

  const delivery = await readTask({ query, taskId: intake.taskId });
  assert.equal(delivery.task.state, "acknowledged");
  // The two ledgers stay separate: no command-task fields were written into the delivery row.
  assert.equal(JSON.stringify(delivery.task).includes("cmd_"), false);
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

test("a malformed or side-effecting directive is refused before storage and the delivery stays queued", async () => {
  const { query, repository } = ledger();
  await repository.initialize();
  const engine = commandEngine(repository);
  const intake = await accept(query, "delivery-bridge-3", "/habitat-task command adapter=shell.exec -- Run something");

  const refused = await bridgeDeliveryToCommand({ query, engine, taskId: intake.taskId, deliveryId: "delivery-bridge-3" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "adapter_not_allowed");
  assert.equal((await repository.list({ limit: 50 })).length, 0);
  assert.equal((await readTask({ query, taskId: intake.taskId })).task.state, "queued");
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

  const tick = await runTick({ env: { ...CREDS }, fetchImpl, log: quiet });
  assert.equal(tick.exitCode, 0, JSON.stringify(tick.report));
  assert.equal(tick.report.tick.completed, 1);

  const stored = await repository.get(bridged.commandTaskId);
  assert.equal(stored.status, "done");
  assert.equal(stored.adapter, "repo.inspect");

  const content = readFileSync(new URL("../nexus-runtime.mjs", import.meta.url));
  const bytes = content.subarray(0, 64 * 1024);
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert.deepEqual(stored.result.evidence, [
    "repo.file:nexus-runtime.mjs#bytes=0-" + bytes.length + "@sha256:" + digest
  ]);

  // Execution belongs to the command ledger. The delivery receipt records intake only.
  assert.equal((await readTask({ query, taskId: intake.taskId })).task.state, "acknowledged");
});

// --- gateway wiring ----------------------------------------------------------------------------

function gatewayHarness({ query, engine }) {
  const app = express();
  app.use(express.json({ limit: "64kb", verify: (req, _res, buffer) => { req.rawBody = buffer.toString("utf8"); } }));
  registerAxGateway(app, {
    enabled: true,
    repository: { query },
    commandEngine: engine,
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
    HABITAT_GITHUB_ISSUES: process.env.HABITAT_GITHUB_ISSUES
  };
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
    HABITAT_GITHUB_ISSUES: process.env.HABITAT_GITHUB_ISSUES
  };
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
