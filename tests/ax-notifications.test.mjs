import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createD1AxNotificationRepository } from "../d1-ax-notification-repository.mjs";
import {
  createNotificationService,
  normalizeNotification,
  notificationEventsForRun
} from "../ax-notifications.mjs";

/**
 * Notification events: idempotent recording, honest channel reporting and bounded delivery retries.
 * Storage is SQLite behind the D1 HTTP shape; no push provider is contacted or claimed.
 */

const quiet = { log() {}, warn() {}, error() {} };

function harness({ failFirst = 0 } = {}) {
  const db = new DatabaseSync(":memory:");
  const fetchImpl = async (_url, init = {}) => {
    const { sql, params = [] } = JSON.parse(init.body || "{}");
    const statement = db.prepare(sql);
    // Statements with RETURNING produce rows even though they are writes.
    const rows = /^\s*SELECT/i.test(sql) || /RETURNING/i.test(sql)
      ? statement.all(...params)
      : (statement.run(...params), []);
    return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: rows }] }) };
  };
  const repository = createD1AxNotificationRepository({
    accountId: "acct-notify",
    databaseId: "db-notify-0001",
    apiToken: "d1_token_notify_" + "x".repeat(10),
    fetchImpl
  });
  let failures = failFirst;
  const deliver = async () => {
    if (failures > 0) {
      failures -= 1;
      throw new Error("push endpoint refused the request");
    }
    return { ok: true, receiptId: "test-receipt" };
  };
  return { db, repository, service: createNotificationService({ repository, project: "habitat", log: quiet }), deliver };
}

test("recording is idempotent on the dedupe key", async () => {
  const { repository, service } = harness();
  await repository.initialize();
  const first = await service.record({
    type: "run.completed",
    runId: "run_1",
    severity: "info",
    title: "Mission completed",
    body: "Run run_1 completed."
  });
  assert.equal(first.ok, true);
  assert.equal(first.created, true);

  const second = await service.record({
    type: "run.completed",
    runId: "run_1",
    severity: "info",
    title: "Mission completed",
    body: "Run run_1 completed."
  });
  assert.equal(second.ok, true);
  assert.equal(second.created, false, "the same event must not be recorded twice");

  const listed = await service.list({});
  assert.equal(listed.notifications.length, 1);
});

test("inbox notifications are recorded, not reported as pushed", async () => {
  const { repository, service } = harness();
  await repository.initialize();
  await service.record({ type: "run.failed", runId: "run_2", severity: "critical", title: "Mission failed", body: "no evidence" });
  const listed = await service.list({});
  const note = listed.notifications[0];
  assert.equal(note.channel, "inbox");
  assert.equal(note.status, "recorded");
  assert.ok(note.deliveredAt, "inbox delivery is the durable row itself");
  assert.equal(note.attempts, 0);
});

test("external delivery retries safely and records each attempt", async () => {
  const { repository, service, deliver } = harness({ failFirst: 1 });
  await repository.initialize();
  await service.record({ type: "run.failed", runId: "run_3", channel: "external", title: "t", body: "b" });

  const first = await service.deliverPending({ deliver });
  assert.equal(first.delivered, 0);
  const pending = (await service.list({ status: "pending" })).notifications[0];
  assert.equal(pending.attempts, 1);
  assert.match(pending.lastError, /refused/);

  const second = await service.deliverPending({ deliver, now: new Date(Date.now() + 61_000).toISOString() });
  assert.equal(second.delivered, 1);
  const delivered = (await service.list({ status: "delivered" })).notifications[0];
  assert.equal(delivered.attempts, 2);
  assert.ok(delivered.deliveredAt);
});

test("a transport that reports failure without throwing is never recorded as delivered", async () => {
  const { repository, service } = harness();
  await repository.initialize();
  await service.record({ type: "run.failed", runId: "run_refused", channel: "external", title: "t", body: "b" });

  const refused = await service.deliverPending({ deliver: async () => ({ ok: false, code: "provider_rejected" }) });
  assert.equal(refused.delivered, 0);
  const pending = (await service.list({ status: "pending" })).notifications[0];
  assert.equal(pending.attempts, 1);
  assert.match(pending.lastError, /provider_rejected/);
  assert.equal(pending.deliveredAt, null);

  const accepted = await service.deliverPending({ deliver: async () => ({ ok: true, receipt: "msg_1" }), now: new Date(Date.now() + 61_000).toISOString() });
  assert.equal(accepted.delivered, 1);
  const delivered = (await service.list({ status: "delivered" })).notifications[0];
  assert.equal(delivered.attempts, 2);
  assert.ok(delivered.deliveredAt);
});

test("delivery stops at maxAttempts instead of retrying forever", async () => {
  const { repository, service } = harness({ failFirst: 10 });
  await repository.initialize();
  await service.record({ type: "run.failed", runId: "run_4", channel: "external", title: "t", body: "b" });

  const base = Date.now();
  for (const offset of [0, 61_000, 182_000]) {
    await service.deliverPending({ deliver: async () => { throw new Error("down"); }, maxAttempts: 3, now: new Date(base + offset).toISOString() });
  }
  const failed = (await service.list({ status: "failed" })).notifications[0];
  assert.equal(failed.attempts, 3, "attempts stop at the configured ceiling");
  const pending = (await service.list({ status: "pending" })).notifications;
  assert.equal(pending.length, 0);
});

test("with no transport configured, delivery is an honest no-op", async () => {
  const { repository, service } = harness();
  await repository.initialize();
  const result = await service.deliverPending({});
  assert.equal(result.ok, true);
  assert.equal(result.delivered, 0);
  assert.equal(result.reason, "no_external_transport_configured");
});

test("acknowledgement is recorded with its time", async () => {
  const { repository, service } = harness();
  await repository.initialize();
  const recorded = await service.record({ type: "run.recovery", runId: "run_5", title: "Recovered", body: "reconciled" });
  const ack = await service.acknowledge({ id: recorded.notification.id, by: "owner:device-1" });
  assert.equal(ack.ok, true);
  assert.equal(ack.notification.status, "acknowledged");
  assert.ok(ack.notification.acknowledgedAt);
});

test("event descriptors are derived from a settled run, including recovery", () => {
  const completed = notificationEventsForRun({
    id: "run_6",
    status: "completed",
    verified: true,
    objective: "report runtime health",
    evidence: ["runtime: ok"],
    recoveries: 1
  });
  assert.deepEqual(completed.map(event => event.type), ["run.completed", "run.recovery"]);
  assert.equal(completed[0].dedupeKey, "run:run_6:run.completed");

  assert.deepEqual(notificationEventsForRun({ id: "r", status: "needs_approval" }).map(e => e.type), ["run.needs_approval"]);
  assert.deepEqual(notificationEventsForRun({ id: "r", status: "budget_exceeded" }).map(e => e.type), ["run.budget_exceeded"]);
  assert.deepEqual(notificationEventsForRun({ id: "r", status: "running" }), []);
});

test("notification bodies redact credential shapes", () => {
  const normalized = normalizeNotification({
    type: "run.failed",
    title: "Failure",
    body: "upstream said sk-" + "a".repeat(28) + " and Bearer " + "b".repeat(24)
  });
  assert.equal(normalized.ok, true);
  assert.doesNotMatch(normalized.notification.body, /sk-a{10}/);
  assert.doesNotMatch(normalized.notification.body, /Bearer b{10}/);
  assert.match(normalized.notification.body, /\[redacted\]/);
});


test("concurrent dispatchers atomically claim a notification only once", async () => {
  const { repository, service } = harness();
  await repository.initialize();
  await service.record({ type: "run.failed", runId: "run_concurrent", channel: "external", title: "t", body: "b" });
  let calls = 0;
  let release;
  const barrier = new Promise((resolve) => { release = resolve; });
  const deliver = async () => {
    calls += 1;
    await barrier;
    return { ok: true, receiptId: "one-receipt" };
  };
  const first = service.deliverPending({ deliver });
  const second = service.deliverPending({ deliver });
  await new Promise((resolve) => setTimeout(resolve, 0));
  release();
  const results = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(results.reduce((sum, item) => sum + item.delivered, 0), 1);
  const rows = await service.list({ status: "delivered" });
  assert.equal(rows.notifications.length, 1);
});

test("ambiguous transport results never count as delivered", async () => {
  const { repository, service } = harness();
  await repository.initialize();
  await service.record({ type: "run.failed", runId: "run_ambiguous", channel: "external", title: "t", body: "b" });
  const result = await service.deliverPending({ deliver: async () => ({}) });
  assert.equal(result.delivered, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.uncertain, 1);
  const quarantined = (await service.list({ status: "failed" })).notifications[0];
  assert.equal(quarantined.attempts, 1);
  assert.match(quarantined.lastError, /delivery_result_ambiguous/);
});

test("retry backoff prevents immediate redispatch after a failed attempt", async () => {
  const { repository, service } = harness();
  await repository.initialize();
  await service.record({ type: "run.failed", runId: "run_backoff", channel: "external", title: "t", body: "b" });
  const base = Date.now();
  await service.deliverPending({ deliver: async () => { throw new Error("temporary"); }, now: new Date(base).toISOString() });
  let calls = 0;
  const early = await service.deliverPending({ deliver: async () => { calls += 1; return { ok: true }; }, now: new Date(base + 30_000).toISOString() });
  assert.equal(calls, 0);
  assert.equal(early.skipped, 1);
  const due = await service.deliverPending({ deliver: async () => { calls += 1; return { ok: true }; }, now: new Date(base + 61_000).toISOString() });
  assert.equal(calls, 1);
  assert.equal(due.delivered, 1);
});


test("an expired delivery lease is reclaimed once with the same idempotency key", async () => {
  const { repository, service } = harness();
  await repository.initialize();
  const created = await service.record({ type: "run.failed", runId: "run_stale_lease", channel: "external", title: "t", body: "b" });
  const firstAt = new Date(Date.now() - 10 * 60_000).toISOString();
  const pending = (await repository.list({ status: "pending", channel: "external" }))[0];
  const claim = await repository.claim({
    id: created.notification.id,
    now: firstAt,
    expectedStatus: "pending",
    expectedAttempts: 0,
    expectedUpdatedAt: pending.updatedAt,
    staleBefore: firstAt
  });
  assert.equal(claim.ok, true);
  let calls = 0;
  let key = null;
  const recovered = await service.deliverPending({
    now: new Date(Date.parse(firstAt) + 6 * 60_000).toISOString(),
    deliver: async (_notification, options) => {
      calls += 1;
      key = options.idempotencyKey;
      return { ok: true, receiptId: "recovered" };
    }
  });
  assert.equal(calls, 1);
  assert.equal(key, created.notification.id);
  assert.equal(recovered.delivered, 1);
  assert.equal((await repository.get(created.notification.id)).status, "delivered");
});

test("a lost delivery claim cannot mark a notification delivered", async () => {
  const { repository, service } = harness();
  await repository.initialize();
  const created = await service.record({ type: "run.failed", runId: "run_lost_claim", channel: "external", title: "t", body: "b" });
  const pending = (await repository.list({ status: "pending", channel: "external" }))[0];
  const claim = await repository.claim({
    id: created.notification.id,
    now: new Date().toISOString(),
    expectedStatus: "pending",
    expectedAttempts: 0,
    expectedUpdatedAt: pending.updatedAt
  });
  assert.equal(claim.ok, true);
  const lost = await repository.markDelivered({ id: created.notification.id, at: new Date().toISOString(), claimAt: "not-the-lease" });
  assert.equal(lost.ok, false);
  assert.equal((await repository.get(created.notification.id)).status, "delivering");
});


test("provider success followed by a database acknowledgement failure is reported as uncertain", async () => {
  const { repository } = harness();
  await repository.initialize();
  const created = await repository.create(normalizeNotification({
    type: "run.failed", project: "habitat", runId: "run_db_after_provider",
    channel: "external", title: "t", body: "b"
  }).notification);
  let calls = 0;
  const failingRepository = {
    ...repository,
    async markDelivered() { throw new Error("database acknowledgement unavailable"); }
  };
  const service = createNotificationService({ repository: failingRepository, project: "habitat", log: quiet });
  const result = await service.deliverPending({
    deliver: async (_notification, options) => {
      calls += 1;
      assert.equal(options.idempotencyKey, created.notification.id);
      return { ok: true, receiptId: "provider-accepted" };
    }
  });
  assert.equal(calls, 1);
  assert.equal(result.delivered, 0);
  assert.equal(result.uncertain, 1);
  assert.equal((await repository.get(created.notification.id)).status, "delivering");
});

test("failure-state persistence errors are contained and reported as uncertain", async () => {
  const { repository } = harness();
  await repository.initialize();
  const normalized = normalizeNotification({
    type: "run.failed", project: "habitat", runId: "run_failure_state_db",
    channel: "external", title: "t", body: "b"
  });
  await repository.create(normalized.notification);
  const failingRepository = {
    ...repository,
    async markFailed() { throw new Error("database failure-state write unavailable"); }
  };
  const service = createNotificationService({ repository: failingRepository, project: "habitat", log: quiet });
  const result = await service.deliverPending({ deliver: async () => { throw new Error("provider refused"); } });
  assert.equal(result.ok, false);
  assert.equal(result.uncertain, 1);
  assert.equal((await repository.get(normalized.notification.id)).status, "delivering");
});
