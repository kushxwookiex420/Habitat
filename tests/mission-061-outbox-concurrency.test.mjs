import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

import { createD1AxNotificationRepository } from "../d1-ax-notification-repository.mjs";
import { createNotificationService } from "../ax-notifications.mjs";

/**
 * Mission 061 — concurrency-safe notification outbox.
 *
 * The repository and service are the production implementations. Storage is SQLite behind the same
 * D1 HTTP shape; this is a concurrency-capable durable simulation, not live D1 proof. No transport is
 * configured outside these tests and nothing leaves the process.
 */

const quiet = { log() {}, warn() {}, error() {} };
const T0 = Date.parse("2026-12-08T02:00:00.000Z");

function harness({ wrapRepository = null } = {}) {
  const db = new DatabaseSync(":memory:");
  const fetchImpl = async (_url, init = {}) => {
    const { sql, params = [] } = JSON.parse(init.body || "{}");
    const statement = db.prepare(sql);
    const rows = /^\s*SELECT/i.test(sql) || /RETURNING/i.test(sql)
      ? statement.all(...params)
      : (statement.run(...params), []);
    return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: rows }] }) };
  };
  const repository = createD1AxNotificationRepository({
    accountId: "acct-notify", databaseId: "db-061", apiToken: "d1_token_061_" + "x".repeat(10), fetchImpl
  });
  let clock = T0;
  const now = () => new Date(clock).toISOString();
  const base = { repository, project: "habitat", log: quiet, now };
  const service = createNotificationService(base);
  const wrapped = wrapRepository ? wrapRepository(repository) : null;
  const wrappedService = wrapped ? createNotificationService({ ...base, repository: wrapped }) : service;
  return {
    db, repository, service, wrappedService,
    advance: (ms) => { clock += ms; },
    now
  };
}

async function record(service, key) {
  const stored = await service.record({ type: "run.failed", runId: key, channel: "external", title: "t", body: "b" });
  assert.equal(stored.ok, true, stored.code);
  return stored.notification;
}

test("two concurrent dispatchers: exactly one claims and calls the transport", async () => {
  const h = harness();
  await h.repository.initialize();
  const notification = await record(h.service, "run_concurrent");
  let calls = 0;
  const deliver = async () => { calls += 1; await delay(15); return { ok: true }; };
  const [a, b] = await Promise.all([
    h.service.deliverPending({ deliver }),
    h.service.deliverPending({ deliver })
  ]);
  assert.equal(calls, 1, "the transport must be invoked exactly once");
  assert.equal(a.delivered + b.delivered, 1);
  assert.equal((await h.repository.get(notification.id)).status, "delivered");
});

test("a second dispatcher cannot steal a live claim", async () => {
  const h = harness();
  await h.repository.initialize();
  const notification = await record(h.service, "run_live_claim");
  const claim = await h.repository.claim({ id: notification.id, now: h.now() });
  assert.equal(claim.claimed, true);
  let calls = 0;
  const result = await h.service.deliverPending({ deliver: async () => { calls += 1; return { ok: true }; } });
  assert.equal(calls, 0);
  assert.equal(result.delivered, 0);
  assert.equal((await h.repository.get(notification.id)).status, "delivering");
});

test("an expired claim is recovered after the lease, not before", async () => {
  const h = harness();
  await h.repository.initialize();
  const notification = await record(h.service, "run_expired_claim");
  await h.repository.claim({ id: notification.id, now: h.now() });
  h.advance(60_000);
  const early = await h.repository.reclaimStale({ project: "habitat", now: h.now(), leaseMs: 120_000 });
  assert.equal(early.reclaimed, 0, "an unexpired claim is never stolen");
  h.advance(61_000);
  let calls = 0;
  const result = await h.service.deliverPending({ deliver: async () => { calls += 1; return { ok: true }; } });
  assert.equal(result.reclaimed, 1);
  assert.equal(calls, 1);
  assert.equal(result.delivered, 1);
  assert.equal((await h.repository.get(notification.id)).id, notification.id);
});

test("a dispatcher that loses its claim during delivery reports uncertainty, not delivery", async () => {
  const h = harness();
  await h.repository.initialize();
  const notification = await record(h.service, "run_lost_claim");
  const result = await h.service.deliverPending({
    deliver: async () => {
      // Another owner settles the row while the transport is running.
      h.db.prepare("UPDATE habitat_ax_notifications SET attempts = attempts + 1 WHERE id = ?").run(notification.id);
      return { ok: true };
    }
  });
  assert.equal(result.delivered, 0);
  assert.equal(result.uncertain, 1);
  assert.notEqual((await h.repository.get(notification.id)).status, "delivered");
});

test("retry backoff prevents an early resend and allows a due retry", async () => {
  const h = harness();
  await h.repository.initialize();
  const notification = await record(h.service, "run_backoff");
  let calls = 0;
  const deliver = async () => { calls += 1; throw new Error("push endpoint refused the request"); };
  await h.service.deliverPending({ deliver });
  assert.equal(calls, 1);
  const pending = await h.repository.get(notification.id);
  assert.equal(pending.status, "pending");
  assert.equal(pending.attempts, 1);

  h.advance(30_000);
  const early = await h.service.deliverPending({ deliver });
  assert.equal(calls, 1, "a row inside its backoff window is not selected");
  assert.equal(early.delivered, 0);

  h.advance(31_000);
  await h.service.deliverPending({ deliver });
  assert.equal(calls, 2);
});

test("retry exhaustion becomes failed and preserves redacted evidence", async () => {
  const h = harness();
  await h.repository.initialize();
  const notification = await record(h.service, "run_exhaust");
  const deliver = async () => { throw new Error("Bearer sk-live-abcdef1234567890 rejected"); };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await h.service.deliverPending({ deliver, maxAttempts: 3 });
    h.advance(200_000);
  }
  const row = await h.repository.get(notification.id);
  assert.equal(row.status, "failed");
  assert.equal(row.attempts, 3);
  assert.ok(row.lastError);
  assert.equal(/sk-live-abcdef1234567890/.test(row.lastError), false, "the credential must be redacted");
  assert.equal(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/.test(row.lastError), false);
});

test("an ambiguous transport result is not marked delivered", async () => {
  for (const result of [true, "ok", { delivered: false }, {}]) {
    const h = harness();
    await h.repository.initialize();
    const notification = await record(h.service, "run_ambiguous_" + Math.random().toString(16).slice(2));
    const outcome = await h.service.deliverPending({ deliver: async () => result });
    assert.equal(outcome.delivered, 0, JSON.stringify(result));
    const row = await h.repository.get(notification.id);
    assert.notEqual(row.status, "delivered");
    assert.match(row.lastError, /transport_result_ambiguous/);
  }
});

test("transport success followed by a persistence failure is uncertain, not delivered", async () => {
  const h = harness({
    wrapRepository: (repository) => Object.freeze({
      ...repository,
      completeClaim: async () => { throw new Error("D1 unavailable after transport"); },
      get: (...args) => repository.get(...args)
    })
  });
  await h.repository.initialize();
  const notification = await record(h.service, "run_persist_fail");
  const result = await h.wrappedService.deliverPending({ deliver: async () => ({ ok: true, receipt: "msg_1" }) });
  assert.equal(result.delivered, 0);
  assert.equal(result.uncertain, 1);
  assert.notEqual((await h.repository.get(notification.id)).status, "delivered");
});

test("a claim update that persists nothing is not a delivery", async () => {
  const h = harness({
    wrapRepository: (repository) => Object.freeze({
      ...repository,
      completeClaim: async () => ({ ok: true, notification: null })
    })
  });
  await h.repository.initialize();
  const notification = await record(h.service, "run_silent_persist");
  const result = await h.wrappedService.deliverPending({ deliver: async () => ({ ok: true }) });
  assert.equal(result.delivered, 0);
  assert.equal(result.uncertain, 1);
  assert.notEqual((await h.repository.get(notification.id)).status, "delivered");
});

test("notification identity is stable across retries and travels as the idempotency key", async () => {
  const h = harness();
  await h.repository.initialize();
  const notification = await record(h.service, "run_idempotent");
  const seen = [];
  let fail = true;
  const deliver = async (item) => {
    seen.push(item.idempotencyKey);
    if (fail) { fail = false; throw new Error("transient"); }
    return { ok: true };
  };
  await h.service.deliverPending({ deliver });
  h.advance(61_000);
  await h.service.deliverPending({ deliver });
  assert.deepEqual(seen, [notification.id, notification.id]);
});

test("no credential appears in stored error text", async () => {
  const h = harness();
  await h.repository.initialize();
  const notification = await record(h.service, "run_redaction");
  await h.service.deliverPending({ deliver: async () => { throw new Error("api key sk-proj-1234567890abcdef and token ghp_abcdefghijklmnopqrstuvwxyz"); } });
  const row = await h.repository.get(notification.id);
  assert.equal(/sk-proj-1234567890abcdef/.test(row.lastError), false);
  assert.equal(/ghp_abcdefghijklmnopqrstuvwxyz/.test(row.lastError), false);
  assert.ok(row.lastError.length > 0);
});