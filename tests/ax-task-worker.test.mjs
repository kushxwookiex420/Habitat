import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { intakeGithubEvent } from "../ax-task-deliveries.mjs";
import { parseDirective, queueInspect, ciStatus, runWorker, SUPPORTED_KINDS } from "../ax-task-worker.mjs";

const SECRET = "worker-test-secret";
const ACTOR = 332042516;
const ALLOW = { allowActorIds: [ACTOR], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149] };

function ledger() {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  database.exec(readFileSync(new URL("../migrations/0036_ax_lease_clock.sql", import.meta.url), "utf8"));
  const query = async (sql, params = []) => {
    const statement = database.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
  return { database, query };
}
const directive = (text) => ({
  action: "created",
  repository: { full_name: "kushxwookiex420/Habitat" },
  sender: { id: ACTOR, login: "owner" },
  issue: { number: 149 },
  comment: { body: text }
});
const enqueue = (query, deliveryId, text) =>
  intakeGithubEvent({ query, event: "issue_comment", payload: directive(text), deliveryId, ...ALLOW });
const fetchRun = (sha) => async () => ({
  ok: true,
  json: async () => ({ workflow_runs: [{ name: "Habitat CI", head_sha: sha, status: "completed", conclusion: "success", html_url: "https://example.invalid/run/1" }] })
});

test("directive parsing treats task text as data", () => {
  assert.deepEqual(parseDirective({ directive: "/habitat-task ci.status abc1234" }), { kind: "ci.status", args: "abc1234" });
  assert.deepEqual(parseDirective({ directive: "rm -rf /" }), { kind: "rm", args: "-rf /" });
  assert.equal(SUPPORTED_KINDS.includes(parseDirective({ directive: "rm -rf /" }).kind), false);
});

test("an empty queue is idle, not an error", async () => {
  const { query } = ledger();
  const outcome = await runWorker({ query, workerId: "w-empty" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.status, "idle");
  assert.equal(outcome.code, "no_claimable_task");
});

test("queue.inspect completes with timestamped evidence and independent read-back", async () => {
  const { query } = ledger();
  await enqueue(query, "d-q", "/habitat-task queue.inspect");
  const outcome = await runWorker({ query, workerId: "w-queue" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.status, "completed");
  assert.match(outcome.evidence, /^queue\.inspect at \d{4}-/);
  const row = (await query("SELECT state, last_error FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [outcome.taskId]))[0];
  assert.equal(row.state, "completed");
  assert.match(row.last_error, /queue\.inspect/);
});

test("ci.status verifies the commit and returns run evidence", async () => {
  const { query } = ledger();
  await enqueue(query, "d-ci", "/habitat-task ci.status e003244898eb4ac4fc6744372974d5cb2a505a13");
  const outcome = await runWorker({ query, workerId: "w-ci", env: { HABITAT_GITHUB_REPO: "kushxwookiex420/Habitat" }, fetchImpl: fetchRun("e003244898eb4ac4fc6744372974d5cb2a505a13") });
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.result.runs[0].conclusion, "success");
  assert.match(outcome.evidence, /Habitat CI=success/);
});

test("ci.status refuses a mismatched commit and records a failure", async () => {
  const { query } = ledger();
  await enqueue(query, "d-bad", "/habitat-task ci.status e0032448");
  const outcome = await runWorker({ query, workerId: "w-bad", env: { HABITAT_GITHUB_REPO: "kushxwookiex420/Habitat" }, fetchImpl: fetchRun("9999999999999999999999999999999999999999") });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "handler_failed");
  const row = (await query("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [outcome.taskId]))[0];
  assert.equal(row.state, "failed");
});

test("ci.status needs a sha and a repository", async () => {
  const { query } = ledger();
  await enqueue(query, "d-nosha", "/habitat-task ci.status");
  const outcome = await runWorker({ query, workerId: "w-nosha", env: { HABITAT_GITHUB_REPO: "kushxwookiex420/Habitat" }, fetchImpl: fetchRun("abc") });
  assert.equal(outcome.code, "handler_failed");
});

test("an unsupported kind becomes blocked, never executed", async () => {
  const { query } = ledger();
  await enqueue(query, "d-agent", "/habitat-task deploy.production now");
  const outcome = await runWorker({ query, workerId: "w-agent" });
  assert.equal(outcome.state, "blocked");
  assert.equal(outcome.code, "unsupported_task_kind");
  const row = (await query("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [outcome.taskId]))[0];
  assert.equal(row.state, "blocked");
});

test("a competing worker cannot steal a live lease", async () => {
  const { query } = ledger();
  await enqueue(query, "d-live", "/habitat-task queue.inspect");
  const first = await runWorker({ query, workerId: "w-one" });
  assert.equal(first.status, "completed");
  const second = await runWorker({ query, workerId: "w-two" });
  assert.equal(second.status, "idle");
});

test("a duplicate delivery yields one task and one execution", async () => {
  const { query } = ledger();
  await enqueue(query, "d-dup", "/habitat-task queue.inspect");
  await enqueue(query, "d-dup", "/habitat-task queue.inspect");
  const total = (await query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries"))[0].n;
  assert.equal(Number(total), 1);
  assert.equal((await runWorker({ query, workerId: "w-dup" })).status, "completed");
  assert.equal((await runWorker({ query, workerId: "w-dup2" })).status, "idle");
});

test("a handler timeout fails the task instead of completing it", async () => {
  const { query } = ledger();
  await enqueue(query, "d-slow", "/habitat-task ci.status e0032448");
  const hang = () => new Promise(() => {});
  const outcome = await runWorker({ query, workerId: "w-slow", env: { HABITAT_GITHUB_REPO: "kushxwookiex420/Habitat" }, fetchImpl: hang, timeoutMs: 25 });
  assert.equal(outcome.code, "handler_failed");
  const row = (await query("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [outcome.taskId]))[0];
  // A timeout is its own terminal state now that the runtime owns completion.
  assert.equal(row.state, "timed_out");
});

test("handlers are read-only and bounded", async () => {
  const { query } = ledger();
  const before = (await query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries"))[0].n;
  const inspected = await queueInspect({ query });
  assert.equal(inspected.result.total, Number(before));
  assert.equal((await query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries"))[0].n, before);
});

test("worker refuses to run without an identity", async () => {
  const { query } = ledger();
  assert.equal((await runWorker({ query })).code, "worker_id_missing");
});
