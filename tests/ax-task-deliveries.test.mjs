import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  authorizeGithubEvent, claimExpectedTask, claimTask, completeTask, intakeGithubEvent, recordProgress,
  sweepExpiredLeases, verifyGithubSignature, readTask, githubIntakeConfig, claimNextTask, startTask, listTasks, renewLease, TASK_MIGRATION, DIRECTIVE_MARKER
} from "../ax-task-deliveries.mjs";

function db() {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("../migrations/" + TASK_MIGRATION + ".sql", import.meta.url), "utf8"));
  const query = async (sql, params = []) => {
    const statement = database.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
  return { database, query };
}

const SECRET = "test-webhook-secret";
const REPO = "kushxwookiex420/Habitat";
const ACTOR_ID = 244590000;
const openTaskFence = async () => ({ readable: true, enabled: true });
const ALLOW = { allowActorIds: [ACTOR_ID], allowRepo: REPO, allowIssues: [149, 148] };

let delivery = 0;
function payload({ body = DIRECTIVE_MARKER + " run the migration guard tests", number = 149, actorId = ACTOR_ID, repo = REPO, action = "created" } = {}) {
  return {
    action,
    repository: { full_name: repo },
    sender: { id: actorId, login: "kushxwookiex420" },
    issue: { number },
    comment: { body }
  };
}
function nextDelivery() { delivery += 1; return "delivery-" + delivery; }

test("a forged signature is rejected before any row is written", async () => {
  const { query } = db();
  const body = JSON.stringify(payload());
  assert.equal(verifyGithubSignature({ secret: SECRET, body, signature: "sha256=deadbeef" }).code, "signature_invalid");
  assert.equal(verifyGithubSignature({ secret: SECRET, body, signature: "" }).code, "signature_missing");
  const good = "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex");
  assert.equal(verifyGithubSignature({ secret: SECRET, body, signature: good }).ok, true);
  const rows = await query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries");
  assert.equal(Number(rows[0].n), 0);
});

test("an unauthorized actor id cannot create a task even with a valid signature", async () => {
  const { query } = db();
  const report = await intakeGithubEvent({
    query, event: "issue_comment", deliveryId: nextDelivery(), payload: payload({ actorId: 999 }),
    ...ALLOW
  });
  assert.equal(report.ok, false);
  assert.equal(report.code, "actor_not_allowed");
});

test("wrong repository, wrong issue and a comment without the directive marker are refused", async () => {
  const { query } = db();
  assert.equal((await intakeGithubEvent({ query, event: "issue_comment", deliveryId: nextDelivery(), payload: payload({ repo: "someone/else" }), ...ALLOW })).code, "repository_not_allowed");
  assert.equal((await intakeGithubEvent({ query, event: "issue_comment", deliveryId: nextDelivery(), payload: payload({ number: 1 }), ...ALLOW })).code, "issue_not_allowed");
  assert.equal((await intakeGithubEvent({ query, event: "issue_comment", deliveryId: nextDelivery(), payload: payload({ body: "just chatting" }), ...ALLOW })).code, "directive_marker_missing");
  assert.equal((await intakeGithubEvent({ query, event: "push", deliveryId: nextDelivery(), payload: payload(), ...ALLOW })).code, "event_not_allowed");
});

test("intake creates exactly one queued task and replays the same task id for a repeated delivery", async () => {
  const { query } = db();
  const id = nextDelivery();
  const first = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: id, payload: payload(), ...ALLOW });
  assert.equal(first.ok, true);
  assert.equal(first.replay, false);
  assert.equal(first.state, "queued");
  const second = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: id, payload: payload(), ...ALLOW });
  assert.equal(second.replay, true);
  assert.equal(second.taskId, first.taskId);
  const rows = await query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries");
  assert.equal(Number(rows[0].n), 1);
});

test("a receipt is not an execution acknowledgment and a claim is exclusive", async () => {
  const { query } = db();
  const task = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: nextDelivery(), payload: payload(), ...ALLOW });
  const before = await readTask({ query, taskId: task.taskId });
  assert.equal(before.task.state, "queued");
  const first = await claimTask({ fenceCheck: openTaskFence, query, taskId: task.taskId, owner: "worker-a" });
  assert.equal(first.ok, true);
  assert.equal(first.state, "running");
  assert.equal(first.attempts, 1);
  const second = await claimTask({ fenceCheck: openTaskFence, query, taskId: task.taskId, owner: "worker-b" });
  assert.equal(second.ok, false);
  assert.equal(second.code, "task_not_claimable");
});

test("expected-task claim acknowledges only the exact id and leaves every other task queued", async () => {
  const { query } = db();
  const first = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: nextDelivery(), payload: payload(), ...ALLOW });
  const second = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: nextDelivery(), payload: payload(), ...ALLOW });
  const claimed = await claimExpectedTask({ query, taskId: first.taskId, owner: "worker-a", now: () => 1000 });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.taskId, first.taskId);
  assert.equal(claimed.state, "acknowledged");
  assert.equal((await readTask({ query, taskId: first.taskId })).task.state, "acknowledged");
  assert.equal((await readTask({ query, taskId: second.taskId })).task.state, "queued", "another task must not be acknowledged");
});

test("expected-task claim is exclusive, idempotent for the same owner, and clean for an unknown id", async () => {
  const { query } = db();
  const task = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: nextDelivery(), payload: payload(), ...ALLOW });
  const first = await claimExpectedTask({ query, taskId: task.taskId, owner: "worker-a", now: () => 1000 });
  assert.equal(first.ok, true);
  const replay = await claimExpectedTask({ query, taskId: task.taskId, owner: "worker-a", now: () => 1100 });
  assert.equal(replay.ok, true);
  assert.equal(replay.replay, true);
  const other = await claimExpectedTask({ query, taskId: task.taskId, owner: "worker-b", now: () => 1200 });
  assert.equal(other.ok, false);
  assert.equal(other.code, "task_already_claimed");
  const missing = await claimExpectedTask({ query, taskId: "tsk_absent", owner: "worker-a", now: () => 1200 });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "task_not_found");
});

test("an expired expected-task lease is reclaimable, and a live running task is not", async () => {
  const { query } = db();
  const task = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: nextDelivery(), payload: payload(), ...ALLOW });
  await claimExpectedTask({ query, taskId: task.taskId, owner: "worker-a", leaseMs: 1000, now: () => 1000 });
  assert.equal((await claimExpectedTask({ query, taskId: task.taskId, owner: "worker-b", now: () => 1500 })).code, "task_already_claimed");
  const expired = await claimExpectedTask({ query, taskId: task.taskId, owner: "worker-b", now: () => 2001 });
  assert.equal(expired.ok, true);
  await startTask({ query, taskId: task.taskId, owner: "worker-b", now: () => 2001 });
  assert.equal((await claimExpectedTask({ query, taskId: task.taskId, owner: "worker-c", now: () => 2100 })).code, "task_not_claimable");
});

test("an expired run is swept back to queued and then claimed by id on retry", async () => {
  const { query } = db();
  const task = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: nextDelivery(), payload: payload(), ...ALLOW });
  await claimExpectedTask({ query, taskId: task.taskId, owner: "worker-a", leaseMs: 1000, now: () => 1000 });
  await startTask({ query, taskId: task.taskId, owner: "worker-a", now: () => 1000 });
  const swept = await sweepExpiredLeases({ query, now: () => new Date(6000).toISOString(), maxAttempts: 3 });
  assert.deepEqual(swept.requeued, [task.taskId]);
  const retried = await claimExpectedTask({ query, taskId: task.taskId, owner: "worker-b", now: () => 7000 });
  assert.equal(retried.ok, true);
  const read = await readTask({ query, taskId: task.taskId });
  assert.equal(read.task.attempts, 1);
});

test("an acknowledged expected task survives a restart and keeps its owner until expiry", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "habitat-claim-"));
  const file = path.join(dir, "tasks.sqlite");
  const makeQuery = (database) => async (sql, params = []) => {
    const statement = database.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
  try {
    let database = new DatabaseSync(file);
    database.exec(readFileSync(new URL("../migrations/" + TASK_MIGRATION + ".sql", import.meta.url), "utf8"));
    let query = makeQuery(database);
    const task = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: nextDelivery(), payload: payload(), ...ALLOW });
    assert.equal((await claimExpectedTask({ query, taskId: task.taskId, owner: "worker-a", leaseMs: 1000, now: () => 1000 })).ok, true);
    database.close();

    database = new DatabaseSync(file);
    query = makeQuery(database);
    const after = await readTask({ query, taskId: task.taskId });
    assert.equal(after.task.state, "acknowledged");
    assert.equal(after.task.lease_owner, "worker-a");
    assert.equal((await claimExpectedTask({ query, taskId: task.taskId, owner: "worker-b", now: () => 1500 })).code, "task_already_claimed");
    assert.equal((await claimExpectedTask({ query, taskId: task.taskId, owner: "worker-b", now: () => 2001 })).ok, true);
    database.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("two independent processes racing on one file produce one winner and no side effect", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "habitat-claim-race-"));
  const file = path.join(dir, "tasks.sqlite");
  const makeQuery = (database) => async (sql, params = []) => {
    const statement = database.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
  let database = new DatabaseSync(file);
  try {
    database.exec(readFileSync(new URL("../migrations/" + TASK_MIGRATION + ".sql", import.meta.url), "utf8"));
    const query = makeQuery(database);
    const first = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: nextDelivery(), payload: payload(), ...ALLOW });
    const second = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: nextDelivery(), payload: payload(), ...ALLOW });
    database.close();
    database = null;

    const startAt = Date.now() + 750;
    const fixture = new URL("./fixtures/expected-claim-child.mjs", import.meta.url).pathname;
    const run = (owner) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [fixture, file, first.taskId, owner, String(startAt)], {
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) return reject(new Error("child failed: " + stderr));
        try { resolve(JSON.parse(stdout.trim())); } catch { reject(new Error("bad child output: " + stdout)); }
      });
    });
    const results = await Promise.all([run("worker-a"), run("worker-b")]);
    assert.equal(results.filter((result) => result.ok).length, 1, "exactly one process wins");
    const loser = results.find((result) => !result.ok);
    assert.ok(["task_already_claimed", "task_not_claimable"].includes(loser.code), loser.code);

    database = new DatabaseSync(file);
    database.exec("PRAGMA busy_timeout = 10000");
    const reopened = makeQuery(database);
    const winner = results.find((result) => result.ok);
    const claimed = await readTask({ query: reopened, taskId: first.taskId });
    assert.equal(claimed.task.state, "acknowledged");
    assert.equal(claimed.task.lease_owner, winner.owner);
    const other = await readTask({ query: reopened, taskId: second.taskId });
    assert.equal(other.task.state, "queued");
  } finally {
    if (database) database.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("progress is durable and only the lease owner can write it", async () => {
  const { query } = db();
  const task = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: nextDelivery(), payload: payload(), ...ALLOW });
  await claimTask({ fenceCheck: openTaskFence, query, taskId: task.taskId, owner: "worker-a" });
  assert.equal((await recordProgress({ query, taskId: task.taskId, owner: "worker-b", note: "nope" })).ok, false);
  const parked = await recordProgress({ query, taskId: task.taskId, owner: "worker-a", state: "blocked", note: "needs owner approval" });
  assert.equal(parked.ok, true);
  const read = await readTask({ query, taskId: task.taskId });
  assert.equal(read.task.state, "blocked");
  assert.equal(read.task.last_error, "needs owner approval");
});

test("completion is terminal and cannot be rewritten", async () => {
  const { query } = db();
  const task = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: nextDelivery(), payload: payload(), ...ALLOW });
  await claimTask({ fenceCheck: openTaskFence, query, taskId: task.taskId, owner: "worker-a" });
  const done = await completeTask({ query, taskId: task.taskId, owner: "worker-a", state: "completed", evidence: "commit 2d89e7b0, 49 tests" });
  assert.equal(done.ok, true);
  const again = await completeTask({ query, taskId: task.taskId, owner: "worker-a", state: "failed", evidence: "late" });
  assert.equal(again.ok, false);
  assert.equal(again.code, "task_not_completable");
  assert.equal(again.state, "completed");
  const read = await readTask({ query, taskId: task.taskId });
  assert.equal(read.task.state, "completed");
  assert.match(read.task.last_error, /2d89e7b0/);
});

test("an expired lease requeues the same task and does not duplicate it", async () => {
  const { query } = db();
  const task = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: nextDelivery(), payload: payload(), ...ALLOW });
  const at = Date.parse("2026-12-06T00:00:00Z");
  await claimTask({ fenceCheck: openTaskFence, query, taskId: task.taskId, owner: "worker-a", leaseMs: 1000, now: () => at });
  const swept = await sweepExpiredLeases({ query, now: () => new Date(at + 5000).toISOString() });
  assert.deepEqual(swept.requeued, [task.taskId]);
  const rows = await query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries");
  assert.equal(Number(rows[0].n), 1);
  const reclaimed = await claimTask({ fenceCheck: openTaskFence, query, taskId: task.taskId, owner: "worker-b", now: () => at + 6000 });
  assert.equal(reclaimed.ok, true);
  assert.equal(reclaimed.attempts, 2);
});

test("a lease that keeps expiring becomes timed_out at the retry limit", async () => {
  const { query } = db();
  const task = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: nextDelivery(), payload: payload(), ...ALLOW });
  let clock = Date.parse("2026-12-06T00:00:00Z");
  let last = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const claimed = await claimTask({ fenceCheck: openTaskFence, query, taskId: task.taskId, owner: "worker-" + attempt, leaseMs: 1000, now: () => clock });
    assert.equal(claimed.ok, true);
    clock += 5000;
    last = await sweepExpiredLeases({ query, now: () => new Date(clock).toISOString() });
  }
  assert.deepEqual(last.timedOut, [task.taskId], "the third expiry reaches the retry limit");
  const read = await readTask({ query, taskId: task.taskId });
  assert.equal(read.task.state, "timed_out");
  assert.equal((await claimTask({ fenceCheck: openTaskFence, query, taskId: task.taskId, owner: "worker-z" })).ok, false);
});

test("authorization uses the numeric actor id, not the login", () => {
  const ok = authorizeGithubEvent({ event: "issue_comment", payload: payload(), ...ALLOW });
  assert.equal(ok.ok, true);
  assert.equal(ok.actorId, String(ACTOR_ID));
  const renamed = authorizeGithubEvent({ event: "issue_comment", payload: { ...payload(), sender: { id: ACTOR_ID, login: "someone-else" } }, ...ALLOW });
  assert.equal(renamed.ok, true, "a login rename does not change authorization");
  const impersonation = authorizeGithubEvent({ event: "issue_comment", payload: { ...payload(), sender: { id: 42, login: "kushxwookiex420" } }, ...ALLOW });
  assert.equal(impersonation.code, "actor_not_allowed");
});

test("staging intake configuration fails closed when any value is missing or malformed", () => {
  const good = {
    HABITAT_GITHUB_WEBHOOK_SECRET: "s3cret",
    HABITAT_GITHUB_ACTOR_IDS: "332042516",
    HABITAT_GITHUB_REPO: "kushxwookiex420/Habitat",
    HABITAT_GITHUB_ISSUES: "149"
  };
  const parsed = githubIntakeConfig(good);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.actorIds, ["332042516"]);
  assert.deepEqual(parsed.issues, [149]);
  assert.equal(parsed.repo, "kushxwookiex420/Habitat");
  assert.equal(githubIntakeConfig({ ...good, HABITAT_GITHUB_WEBHOOK_SECRET: "" }).code, "intake_secret_unavailable");
  assert.equal(githubIntakeConfig({ ...good, HABITAT_GITHUB_REPO: "Habitat" }).code, "intake_repository_invalid");
  assert.equal(githubIntakeConfig({ ...good, HABITAT_GITHUB_ACTOR_IDS: "kushxwookiex420" }).code, "intake_actor_ids_invalid");
  assert.equal(githubIntakeConfig({ ...good, HABITAT_GITHUB_ISSUES: "latest" }).code, "intake_issue_numbers_invalid");
  assert.equal(githubIntakeConfig({}).ok, false);
});

async function queuedTask(query, key = nextDelivery()) {
  const task = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: key, payload: payload(), ...ALLOW });
  return task.taskId;
}

test("an expired lease cannot progress, renew or complete, and a null expiry fails closed", async () => {
  const { query, database } = db();
  const taskId = await queuedTask(query);
  const at = Date.parse("2026-12-06T00:00:00Z");
  await claimTask({ fenceCheck: openTaskFence, query, taskId, owner: "worker-a", leaseMs: 1000, now: () => at });
  const later = at + 10_000;
  assert.equal((await recordProgress({ query, taskId, owner: "worker-a", note: "late", now: () => new Date(later).toISOString() })).code, "task_not_running");
  assert.equal((await renewLease({ query, taskId, owner: "worker-a", now: () => later })).code, "lease_not_held");
  assert.equal((await completeTask({ query, taskId, owner: "worker-a", state: "completed", evidence: "late", now: () => new Date(later).toISOString() })).code, "task_not_completable");
  database.prepare("UPDATE habitat_ax_task_deliveries SET lease_expires_at = NULL WHERE delivery_id = ?").run(taskId);
  assert.equal((await recordProgress({ query, taskId, owner: "worker-a", note: "null" })).ok, false, "a null expiry is not a lease");
  assert.equal((await renewLease({ query, taskId, owner: "worker-a" })).ok, false);
  assert.equal((await completeTask({ query, taskId, owner: "worker-a", state: "completed" })).ok, false);
});

test("a live lease can be renewed and the original owner keeps writing", async () => {
  const { query } = db();
  const taskId = await queuedTask(query);
  const at = Date.parse("2026-12-06T00:00:00Z");
  await claimTask({ fenceCheck: openTaskFence, query, taskId, owner: "worker-a", leaseMs: 1000, now: () => at });
  const renewed = await renewLease({ query, taskId, owner: "worker-a", leaseMs: 60_000, now: () => at + 500 });
  assert.equal(renewed.ok, true);
  const written = await recordProgress({ query, taskId, owner: "worker-a", note: "still mine", now: () => new Date(at + 2000).toISOString() });
  assert.equal(written.ok, true, "the renewed lease is still valid past the original expiry");
  assert.equal((await completeTask({ query, taskId, owner: "worker-b", state: "completed", now: () => new Date(at + 2000).toISOString() })).ok, false, "another owner cannot complete it");
});

test("claim-next durably acknowledges the oldest task before either worker can start it", async () => {
  const { query } = db();
  const first = await queuedTask(query, "delivery-a");
  const second = await queuedTask(query, "delivery-b");
  const claimed = await claimNextTask({ query, owner: "worker-a" });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.taskId, first, "oldest queued task wins");
  assert.equal(claimed.state, "acknowledged");
  assert.equal((await readTask({ query, taskId: first })).task.state, "acknowledged");
  const next = await claimNextTask({ query, owner: "worker-b" });
  assert.equal(next.taskId, second);
  assert.equal(next.state, "acknowledged");
  const none = await claimNextTask({ query, owner: "worker-c" });
  assert.equal(none.code, "no_claimable_task");
  const started = await startTask({ query, taskId: first, owner: "worker-a" });
  assert.equal(started.ok, true);
  assert.equal(started.state, "running");
  assert.equal(started.attempts, 1);
  assert.equal((await readTask({ query, taskId: first })).task.state, "running");
});

test("claim-next reclaims an expired acknowledgment and fences the previous owner", async () => {
  const { query } = db();
  const taskId = await queuedTask(query, "delivery-expired-ack");
  const firstTime = Date.parse("2026-12-09T12:00:00.000Z");
  const first = await claimNextTask({ query, owner: "client-old", leaseMs: 1000, now: () => firstTime });
  assert.equal(first.state, "acknowledged");
  const beforeExpiry = await claimNextTask({ query, owner: "client-new", now: () => firstTime + 500 });
  assert.equal(beforeExpiry.code, "no_claimable_task");
  const reclaimed = await claimNextTask({ query, owner: "client-new", now: () => firstTime + 1001 });
  assert.equal(reclaimed.ok, true);
  assert.equal(reclaimed.taskId, taskId);
  assert.equal(reclaimed.state, "acknowledged");
  assert.equal((await startTask({ query, taskId, owner: "client-old", now: () => firstTime + 1002 })).code, "task_not_startable");
  assert.equal((await startTask({ query, taskId, owner: "client-new", now: () => firstTime + 1002 })).ok, true);
});

test("start requires the authenticated lease owner, a live lease, and succeeds only once", async () => {
  const { query } = db();
  const taskId = await queuedTask(query, "delivery-start-owner");
  const claimed = await claimNextTask({ query, owner: "client-a", now: () => Date.parse("2026-12-09T12:00:00.000Z") });
  assert.equal(claimed.taskId, taskId);
  assert.equal((await startTask({ query, taskId, owner: "client-b", now: () => Date.parse("2026-12-09T12:00:01.000Z") })).code, "task_not_startable");
  assert.equal((await startTask({ query, taskId, owner: "client-a", now: () => Date.parse("2026-12-09T12:03:00.000Z") })).code, "task_not_startable");
  const started = await startTask({ query, taskId, owner: "client-a", now: () => Date.parse("2026-12-09T12:00:02.000Z") });
  assert.equal(started.ok, true);
  assert.equal((await startTask({ query, taskId, owner: "client-a", now: () => Date.parse("2026-12-09T12:00:03.000Z") })).code, "task_not_startable");
});

test("a blocked task is not silently handed out by claim-next", async () => {
  const { query } = db();
  const taskId = await queuedTask(query);
  await claimTask({ fenceCheck: openTaskFence, query, taskId, owner: "worker-a" });
  await recordProgress({ query, taskId, owner: "worker-a", state: "blocked", note: "needs approval" });
  assert.equal((await claimNextTask({ query, owner: "worker-b" })).code, "no_claimable_task");
  const explicit = await claimTask({ fenceCheck: openTaskFence, query, taskId, owner: "worker-b" });
  assert.equal(explicit.ok, true, "an explicit claim by id resumes blocked work");
});

test("task listing filters by state and paginates within bounds", async () => {
  const { query } = db();
  await queuedTask(query, "delivery-l1");
  const running = await queuedTask(query, "delivery-l2");
  await claimTask({ fenceCheck: openTaskFence, query, taskId: running, owner: "worker-a" });
  const queuedList = await listTasks({ query, state: "queued" });
  assert.equal(queuedList.ok, true);
  assert.equal(queuedList.tasks.length, 1);
  assert.equal(queuedList.tasks[0].state, "queued");
  const runningList = await listTasks({ query, state: "running" });
  assert.equal(runningList.tasks.length, 1);
  assert.equal((await listTasks({ query, state: "nonsense" })).code, "task_state_invalid");
  const page = await listTasks({ query, limit: 1, offset: 1 });
  assert.equal(page.limit, 1);
  assert.equal(page.tasks.length, 1);
  assert.equal((await listTasks({ query, limit: 9999 })).limit, 100, "the limit is bounded");
  const all = await listTasks({ query });
  assert.equal(all.tasks.length, 2);
});
