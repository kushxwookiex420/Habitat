/**
 * AX-M403 F5 regression tests: POST /ax/v1/tasks/:id/progress must not resume a blocked task.
 *
 * In-memory SQLite and local loopback only. No live service, D1, gateway, scheduler, or secret access.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const sourceRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const load = rel => import(pathToFileURL(join(sourceRoot, rel)).href);
const requireFromSource = createRequire(pathToFileURL(join(sourceRoot, "package.json")));
const express = requireFromSource("express");
const gatewayModule = await load("ax-gateway.mjs");
const gatewayRepositoryModule = await load("d1-gateway-repository.mjs");
const deliveries = await load("ax-task-deliveries.mjs");
const quiet = { log() {}, warn() {}, error() {} };

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

async function insertTask(query, {
  taskId, state = "blocked", attempts = 1, leaseOwner = null, leaseExpiresAt = null,
  lastError = "approval_required", nowIso
}) {
  await query(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) " +
    "VALUES (?, 'github', ?, '332042516', 149, 'directive', '/habitat-task ci.status deadbeef', ?, ?, ?, ?, NULL, ?, ?, ?)",
    [taskId, "delivery-" + taskId, state, attempts, leaseOwner, leaseExpiresAt, lastError, nowIso, nowIso]
  );
}

async function withGateway({ includeFence = true, fenceCheck = async () => ({ readable: true, enabled: true }) } = {}, fn) {
  const db = new DatabaseSync(":memory:");
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let server;
  try {
    db.exec(readFileSync(join(sourceRoot, "migrations/0025_ax_task_deliveries.sql"), "utf8"));
    const query = queryFrom(db);
    const repository = gatewayRepositoryModule.createGatewayRepository({ query, now: () => nowIso });
    await repository.initialize();
    const issued = await gatewayModule.issueClientToken({
      repository, label: "m403-regression-" + Math.random().toString(36).slice(2), scopes: ["tasks:write"], now: () => nowIso
    });
    assert.equal(issued.ok, true);
    const app = express();
    app.use(express.json({ limit: "64kb" }));
    const options = {
      enabled: true,
      repository,
      rateLimit: { windowMs: 60_000, max: 120 },
      now: () => nowMs,
      log: quiet
    };
    if (includeFence) options.taskSweeperFenceCheck = fenceCheck;
    gatewayModule.registerAxGateway(app, options);
    server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const base = "http://127.0.0.1:" + server.address().port;
    let nonce = 0;
    const callAs = (token, path, body = {}) => fetch(base + path, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
        "x-ax-nonce": "m403-regression-" + (++nonce),
        "x-ax-timestamp": String(nowMs)
      },
      body: JSON.stringify(body)
    });
    const ctx = {
      db, query, repository, token: issued.token, clientId: issued.clientId, nowMs, nowIso, base, callAs,
      call: (path, body = {}) => callAs(issued.token, path, body),
      read: taskId => deliveries.readTask({ query, taskId })
    };
    return await fn(ctx);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    db.close();
  }
}

test("F5: blocked resume via /progress fails closed for closed, unreadable, malformed, throwing, and missing fence evidence", async () => {
  const cases = [
    ["closed", { fenceCheck: async () => ({ readable: true, enabled: false }) }, "delivery_fenced"],
    ["unreadable", { fenceCheck: async () => ({ readable: false, enabled: false }) }, "delivery_fence_unreadable"],
    ["throwing", { fenceCheck: async () => { throw new Error("fence store unavailable"); } }, "delivery_fence_unreadable"],
    ["malformed", { fenceCheck: async () => ({ readable: true }) }, "delivery_fenced"],
    ["missing_fence_evidence", { includeFence: false }, "delivery_fence_unavailable"]
  ];
  for (const [label, options, expectedCode] of cases) {
    await withGateway(options, async ctx => {
      const taskId = "blocked-" + label;
      const leaseExpiresAt = new Date(ctx.nowMs + 120_000).toISOString();
      await insertTask(ctx.query, { taskId, leaseOwner: ctx.clientId, leaseExpiresAt, nowIso: ctx.nowIso });
      const response = await ctx.call("/ax/v1/tasks/" + taskId + "/progress", { note: "resume blocked " + label });
      const body = await response.json();
      assert.equal(response.status, 503, label + " route status: " + JSON.stringify(body));
      assert.equal(body.code, expectedCode, label + " route code");
      let stored = await ctx.read(taskId);
      assert.equal(stored.task.state, "blocked", label + " row must remain blocked");
      assert.equal(stored.task.last_error, "approval_required", label + " approval error preserved");
      assert.equal(stored.task.attempts, 1, label + " attempts unchanged");
      assert.equal(stored.task.lease_owner, ctx.clientId, label + " lease owner unchanged");
      assert.equal(stored.task.lease_expires_at, leaseExpiresAt, label + " lease expiry unchanged");

      const directOptions = { query: ctx.query, taskId, owner: ctx.clientId, note: "direct resume " + label, now: () => new Date(ctx.nowMs).toISOString() };
      if (options.includeFence !== false) directOptions.fenceCheck = options.fenceCheck;
      const direct = await deliveries.recordProgress(directOptions);
      assert.equal(direct.ok, false, label + " direct call must refuse");
      assert.equal(direct.code, expectedCode, label + " direct code");
      stored = await ctx.read(taskId);
      assert.equal(stored.task.state, "blocked");
      assert.equal(stored.task.last_error, "approval_required");
      assert.equal(stored.task.attempts, 1);
    });
  }
});

test("F5: blocked resume via /progress is refused even with an open fence; explicit claim stays fenced", async () => {
  let fence = { readable: true, enabled: true };
  await withGateway({ fenceCheck: async () => fence }, async ctx => {
    const taskId = "blocked-open-progress";
    const leaseExpiresAt = new Date(ctx.nowMs + 120_000).toISOString();
    await insertTask(ctx.query, { taskId, leaseOwner: ctx.clientId, leaseExpiresAt, nowIso: ctx.nowIso });

    const progress = await ctx.call("/ax/v1/tasks/" + taskId + "/progress", { note: "resume with open fence" });
    const progressBody = await progress.json();
    assert.equal(progress.status, 409, JSON.stringify(progressBody));
    assert.equal(progressBody.code, "task_not_running");
    let stored = await ctx.read(taskId);
    assert.equal(stored.task.state, "blocked", "progress must not resume a blocked task even with an open fence");
    assert.equal(stored.task.attempts, 1);
    assert.equal(stored.task.last_error, "approval_required");
    assert.equal(stored.task.lease_owner, ctx.clientId);
    assert.equal(stored.task.lease_expires_at, leaseExpiresAt);

    fence = { readable: true, enabled: false };
    const closedClaim = await ctx.call("/ax/v1/tasks/" + taskId + "/claim", {});
    const closedBody = await closedClaim.json();
    assert.equal(closedClaim.status, 503);
    assert.equal(closedBody.code, "delivery_fenced");
    stored = await ctx.read(taskId);
    assert.equal(stored.task.state, "blocked", "closed fence claim must not change blocked state");
    assert.equal(stored.task.attempts, 1);

    fence = { readable: true, enabled: true };
    const openClaim = await ctx.call("/ax/v1/tasks/" + taskId + "/claim", {});
    assert.equal(openClaim.status, 200);
    stored = await ctx.read(taskId);
    assert.equal(stored.task.state, "running", "open-fence explicit claim is the only resume path");
    assert.equal(stored.task.attempts, 2);
    assert.equal(stored.task.lease_owner, ctx.clientId);
  });
});

test("F5: park-then-resume through /progress is refused while normal running progress still succeeds", async () => {
  let fence = { readable: true, enabled: true };
  await withGateway({ fenceCheck: async () => fence }, async ctx => {
    const taskId = "park-then-resume";
    await insertTask(ctx.query, { taskId, state: "queued", attempts: 0, lastError: null, nowIso: ctx.nowIso });
    const claim = await ctx.call("/ax/v1/tasks/" + taskId + "/claim", {});
    assert.equal(claim.status, 200);
    let stored = await ctx.read(taskId);
    const leaseExpiresAt = stored.task.lease_expires_at;
    assert.equal(stored.task.state, "running");

    fence = { readable: true, enabled: false };
    const runningProgress = await ctx.call("/ax/v1/tasks/" + taskId + "/progress", { note: "running progress with closed fence" });
    assert.equal(runningProgress.status, 202, "normal running progress must continue working");
    stored = await ctx.read(taskId);
    assert.equal(stored.task.state, "running");
    assert.equal(stored.task.last_error, "running progress with closed fence");
    assert.equal(stored.task.lease_owner, ctx.clientId);
    assert.equal(stored.task.lease_expires_at, leaseExpiresAt);
    assert.equal(stored.task.attempts, 1);

    const parked = await ctx.call("/ax/v1/tasks/" + taskId + "/progress", { blocked: true, note: "approval_required" });
    assert.equal(parked.status, 202, "parking a live task as blocked is not the resume path");
    stored = await ctx.read(taskId);
    assert.equal(stored.task.state, "blocked");
    assert.equal(stored.task.last_error, "approval_required");
    assert.equal(stored.task.lease_owner, ctx.clientId);
    assert.equal(stored.task.lease_expires_at, leaseExpiresAt);

    const blockedNote = await ctx.call("/ax/v1/tasks/" + taskId + "/progress", { blocked: true, note: "approval_required: waiting" });
    assert.equal(blockedNote.status, 202, "a note update that keeps the row blocked is allowed");
    stored = await ctx.read(taskId);
    assert.equal(stored.task.state, "blocked");
    assert.equal(stored.task.last_error, "approval_required: waiting");

    const resumeClosed = await ctx.call("/ax/v1/tasks/" + taskId + "/progress", { note: "resume parked task while fence closed" });
    const closedBody = await resumeClosed.json();
    assert.equal(resumeClosed.status, 503, JSON.stringify(closedBody));
    assert.equal(closedBody.code, "delivery_fenced");
    stored = await ctx.read(taskId);
    assert.equal(stored.task.state, "blocked", "parked task must remain blocked");
    assert.equal(stored.task.last_error, "approval_required: waiting", "refused resume must not overwrite the durable blocker");
    assert.equal(stored.task.attempts, 1);
    assert.equal(stored.task.lease_owner, ctx.clientId);
    assert.equal(stored.task.lease_expires_at, leaseExpiresAt);

    fence = { readable: true, enabled: true };
    const resumeOpen = await ctx.call("/ax/v1/tasks/" + taskId + "/progress", { note: "resume parked task with open fence" });
    const openBody = await resumeOpen.json();
    assert.equal(resumeOpen.status, 409, JSON.stringify(openBody));
    assert.equal(openBody.code, "task_not_running");
    stored = await ctx.read(taskId);
    assert.equal(stored.task.state, "blocked", "progress still must not resume a blocked task");
    assert.equal(stored.task.last_error, "approval_required: waiting");
    assert.equal(stored.task.attempts, 1);

    const directOpen = await deliveries.recordProgress({
      query: ctx.query, taskId, owner: ctx.clientId, note: "direct open resume",
      now: () => new Date(ctx.nowMs).toISOString(), fenceCheck: async () => ({ readable: true, enabled: true })
    });
    assert.equal(directOpen.ok, false);
    assert.equal(directOpen.code, "task_not_running");
    assert.equal((await ctx.read(taskId)).task.state, "blocked");

    const explicit = await ctx.call("/ax/v1/tasks/" + taskId + "/claim", {});
    assert.equal(explicit.status, 200);
    stored = await ctx.read(taskId);
    assert.equal(stored.task.state, "running");
    assert.equal(stored.task.attempts, 2);
  });
});

test("F5: blocked task with an expired lease cannot resume via /progress; expired running progress is also refused", async () => {
  let fence = { readable: true, enabled: false };
  await withGateway({ fenceCheck: async () => fence }, async ctx => {
    const taskId = "blocked-expired-lease";
    const expiredAt = new Date(ctx.nowMs - 60_000).toISOString();
    await insertTask(ctx.query, { taskId, leaseOwner: ctx.clientId, leaseExpiresAt: expiredAt, nowIso: ctx.nowIso });

    const closed = await ctx.call("/ax/v1/tasks/" + taskId + "/progress", { note: "resume expired blocked closed" });
    const closedBody = await closed.json();
    assert.equal(closed.status, 503, JSON.stringify(closedBody));
    assert.equal(closedBody.code, "delivery_fenced");
    let stored = await ctx.read(taskId);
    assert.equal(stored.task.state, "blocked");
    assert.equal(stored.task.last_error, "approval_required");
    assert.equal(stored.task.attempts, 1);
    assert.equal(stored.task.lease_expires_at, expiredAt);

    fence = { readable: true, enabled: true };
    const open = await ctx.call("/ax/v1/tasks/" + taskId + "/progress", { note: "resume expired blocked open" });
    const openBody = await open.json();
    assert.equal(open.status, 409, JSON.stringify(openBody));
    assert.equal(openBody.code, "task_not_running");
    stored = await ctx.read(taskId);
    assert.equal(stored.task.state, "blocked", "expired lease must not resume a blocked task");
    assert.equal(stored.task.attempts, 1);
    assert.equal(stored.task.lease_expires_at, expiredAt);

    const runningId = "running-expired-lease";
    await insertTask(ctx.query, {
      taskId: runningId, state: "running", leaseOwner: ctx.clientId, leaseExpiresAt: expiredAt, lastError: null, nowIso: ctx.nowIso
    });
    fence = { readable: true, enabled: false };
    const late = await ctx.call("/ax/v1/tasks/" + runningId + "/progress", { note: "late running progress" });
    const lateBody = await late.json();
    assert.equal(late.status, 409, JSON.stringify(lateBody));
    assert.equal(lateBody.code, "task_not_running");
    stored = await ctx.read(runningId);
    assert.equal(stored.task.state, "running");
    assert.equal(stored.task.last_error, null);
  });
});

test("F5: normal running progress succeeds without fence and wrong-owner progress is refused", async () => {
  let fence = { readable: true, enabled: true };
  await withGateway({ fenceCheck: async () => fence }, async ctx => {
    const taskId = "running-progress";
    await insertTask(ctx.query, { taskId, state: "queued", attempts: 0, lastError: null, nowIso: ctx.nowIso });
    assert.equal((await ctx.call("/ax/v1/tasks/" + taskId + "/claim", {})).status, 200);
    let stored = await ctx.read(taskId);
    const leaseExpiresAt = stored.task.lease_expires_at;

    fence = { readable: true, enabled: false };
    const routeProgress = await ctx.call("/ax/v1/tasks/" + taskId + "/progress", { note: "route running progress" });
    assert.equal(routeProgress.status, 202);
    stored = await ctx.read(taskId);
    assert.equal(stored.task.state, "running");
    assert.equal(stored.task.last_error, "route running progress");
    assert.equal(stored.task.lease_owner, ctx.clientId);
    assert.equal(stored.task.lease_expires_at, leaseExpiresAt);
    assert.equal(stored.task.attempts, 1);

    const direct = await deliveries.recordProgress({
      query: ctx.query, taskId, owner: ctx.clientId, note: "direct running progress",
      now: () => new Date(ctx.nowMs).toISOString()
    });
    assert.equal(direct.ok, true, "running progress must not require fence evidence");
    stored = await ctx.read(taskId);
    assert.equal(stored.task.state, "running");
    assert.equal(stored.task.last_error, "direct running progress");

    const other = await gatewayModule.issueClientToken({
      repository: ctx.repository, label: "m403-wrong-owner", scopes: ["tasks:write"], now: () => ctx.nowIso
    });
    const foreign = await ctx.callAs(other.token, "/ax/v1/tasks/" + taskId + "/progress", { note: "foreign write" });
    const foreignBody = await foreign.json();
    assert.equal(foreign.status, 409, JSON.stringify(foreignBody));
    assert.equal(foreignBody.code, "task_not_running");
    stored = await ctx.read(taskId);
    assert.equal(stored.task.state, "running");
    assert.equal(stored.task.last_error, "direct running progress", "foreign owner must not overwrite progress");
    assert.equal(stored.task.lease_owner, ctx.clientId);
    assert.equal(stored.task.lease_expires_at, leaseExpiresAt);
  });
});

test("F5: duplicate execution is prevented for progress attempts and concurrent explicit claims", async () => {
  let fence = { readable: true, enabled: false };
  await withGateway({ fenceCheck: async () => fence }, async ctx => {
    const taskId = "duplicate-blocked";
    const leaseExpiresAt = new Date(ctx.nowMs + 120_000).toISOString();
    await insertTask(ctx.query, { taskId, leaseOwner: ctx.clientId, leaseExpiresAt, nowIso: ctx.nowIso });

    const progressAttempts = await Promise.all([
      ctx.call("/ax/v1/tasks/" + taskId + "/progress", { note: "duplicate resume 1" }),
      ctx.call("/ax/v1/tasks/" + taskId + "/progress", { note: "duplicate resume 2" })
    ]);
    for (const response of progressAttempts) {
      const body = await response.json();
      assert.equal(response.status, 503, JSON.stringify(body));
      assert.equal(body.code, "delivery_fenced");
    }
    let stored = await ctx.read(taskId);
    assert.equal(stored.task.state, "blocked", "no duplicate progress attempt may resume the task");
    assert.equal(stored.task.attempts, 1);

    fence = { readable: true, enabled: true };
    const claims = await Promise.all([
      ctx.call("/ax/v1/tasks/" + taskId + "/claim", {}),
      ctx.call("/ax/v1/tasks/" + taskId + "/claim", {})
    ]);
    const statuses = claims.map(response => response.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409], "only one concurrent explicit claim may win");
    const loserBody = await claims.find(response => response.status === 409).json();
    assert.equal(loserBody.code, "task_not_claimable");
    stored = await ctx.read(taskId);
    assert.equal(stored.task.state, "running");
    assert.equal(stored.task.attempts, 2, "blocked resume claim increments attempts exactly once");
    assert.equal(stored.task.lease_owner, ctx.clientId);
  });
});

test("F5: no alternate production route can claim, start, park, or resume a blocked task", async () => {
  let fence = { readable: true, enabled: true };
  await withGateway({ fenceCheck: async () => fence }, async ctx => {
    const taskId = "alternate-routes-blocked";
    const leaseExpiresAt = new Date(ctx.nowMs + 120_000).toISOString();
    await insertTask(ctx.query, { taskId, leaseOwner: ctx.clientId, leaseExpiresAt, nowIso: ctx.nowIso });
    const assertStillBlocked = async label => {
      const stored = await ctx.read(taskId);
      assert.equal(stored.task.state, "blocked", label + " changed blocked state");
      assert.equal(stored.task.attempts, 1, label + " changed attempts");
      assert.equal(stored.task.last_error, "approval_required", label + " changed blocker");
      assert.equal(stored.task.lease_owner, ctx.clientId, label + " changed owner");
      assert.equal(stored.task.lease_expires_at, leaseExpiresAt, label + " changed lease");
    };

    const claimNext = await ctx.call("/ax/v1/tasks/claim-next", {});
    assert.equal(claimNext.status, 404);
    assert.equal((await claimNext.json()).code, "no_claimable_task");
    await assertStillBlocked("claim-next");

    const claimExpected = await ctx.call("/ax/v1/tasks/" + taskId + "/claim-expected", {});
    assert.equal(claimExpected.status, 409);
    assert.equal((await claimExpected.json()).code, "task_not_claimable");
    await assertStillBlocked("claim-expected");

    const start = await ctx.call("/ax/v1/tasks/" + taskId + "/start", {});
    assert.equal(start.status, 409);
    assert.equal((await start.json()).code, "task_not_startable");
    await assertStillBlocked("start");

    const progressOpen = await ctx.call("/ax/v1/tasks/" + taskId + "/progress", { note: "alternate progress open" });
    assert.equal(progressOpen.status, 409);
    assert.equal((await progressOpen.json()).code, "task_not_running");
    await assertStillBlocked("progress open");

    fence = { readable: true, enabled: false };
    const claimClosed = await ctx.call("/ax/v1/tasks/" + taskId + "/claim", {});
    assert.equal(claimClosed.status, 503);
    assert.equal((await claimClosed.json()).code, "delivery_fenced");
    await assertStillBlocked("claim closed");

    const progressClosed = await ctx.call("/ax/v1/tasks/" + taskId + "/progress", { note: "alternate progress closed" });
    assert.equal(progressClosed.status, 503);
    assert.equal((await progressClosed.json()).code, "delivery_fenced");
    await assertStillBlocked("progress closed");

    const now = () => ctx.nowMs;
    const openFence = async () => ({ readable: true, enabled: true });
    const closedFence = async () => ({ readable: true, enabled: false });
    assert.equal((await deliveries.claimNextTask({ query: ctx.query, owner: ctx.clientId, now })).ok, false);
    assert.equal((await deliveries.claimExpectedTask({ query: ctx.query, taskId, owner: ctx.clientId, now })).ok, false);
    assert.equal((await deliveries.startTask({ query: ctx.query, taskId, owner: ctx.clientId, now })).ok, false);
    assert.equal((await deliveries.claimTask({ query: ctx.query, taskId, owner: ctx.clientId, now, fenceCheck: closedFence })).code, "delivery_fenced");
    assert.equal((await deliveries.recordProgress({ query: ctx.query, taskId, owner: ctx.clientId, now: () => new Date(ctx.nowMs).toISOString(), fenceCheck: closedFence })).code, "delivery_fenced");
    assert.equal((await deliveries.recordProgress({ query: ctx.query, taskId, owner: ctx.clientId, now: () => new Date(ctx.nowMs).toISOString(), fenceCheck: openFence })).code, "task_not_running");
    assert.equal((await deliveries.recordProgress({ query: ctx.query, taskId, owner: ctx.clientId, now: () => new Date(ctx.nowMs).toISOString() })).code, "delivery_fence_unavailable");
    await assertStillBlocked("direct helper checks");
  });
});
