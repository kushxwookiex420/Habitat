import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { createSchedulerService } from "../ax-scheduler.mjs";
import { createMemorySchedulerRepository } from "../ax-scheduler-repository.mjs";
import { runningControls } from "./helpers/running-controls.mjs";
import {
  SCHEDULER_EVIDENCE_STATUS_TABLE,
  SCHEDULER_FINDINGS_TABLE,
  createD1SchedulerFindingRepository,
  createQuerySchedulerFindingRepository,
  sanitizeEvidenceStatusCode,
  sanitizeSchedulerEvidenceStatus
} from "../ax-scheduler-findings.mjs";
import { createD1Query } from "../nexus-runtime.mjs";

const MIGRATION = new URL("../migrations/0039_ax_scheduler_findings.sql", import.meta.url);
const NOW_ISO = "2026-12-31T12:00:00.000Z";
const NOW = Date.parse(NOW_ISO);

async function migratedDatabase() {
  const db = new DatabaseSync(":memory:");
  db.exec(await readFile(MIGRATION, "utf8"));
  const query = async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) return statement.all(...params);
    statement.run(...params);
    return [];
  };
  return { db, query };
}

function emptyDatabase() {
  const db = new DatabaseSync(":memory:");
  const query = async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) return statement.all(...params);
    statement.run(...params);
    return [];
  };
  return { db, query };
}

function stuckObjectives() {
  return {
    async list({ status } = {}) {
      if (status === "awaiting_approval") return [];
      return [{ id: "obj_stuck", status: "executing", updatedAt: "2026-12-31T10:00:00.000Z", createdAt: "2026-12-31T09:00:00.000Z" }];
    }
  };
}

test("evidence persistence status is durable, sanitized, increments failures and resets on success", async () => {
  const { db, query } = await migratedDatabase();
  const repo = createQuerySchedulerFindingRepository({ query, now: () => NOW_ISO });
  const initial = await repo.readStatus();
  assert.equal(initial.ok, true);
  assert.equal(initial.present, false);
  const failed = await repo.recordStatus({ ok: false, code: "finding_readback_mismatch", tickId: "tick_a", recordedAt: NOW_ISO });
  assert.equal(failed.ok, true);
  assert.equal(failed.state, "failed");
  assert.equal(failed.code, "finding_readback_mismatch");
  assert.equal(failed.consecutiveFailures, 1);
  const second = await repo.recordStatus({ ok: false, code: "finding_write_failed", tickId: "tick_b", recordedAt: "2026-12-31T12:01:00.000Z" });
  assert.equal(second.ok, true);
  assert.equal(second.consecutiveFailures, 2);
  const read = await repo.readStatus();
  assert.equal(read.status.state, "failed");
  assert.equal(read.status.code, "finding_write_failed");
  assert.equal(read.status.tickId, "tick_b");
  assert.equal(read.status.consecutiveFailures, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + SCHEDULER_EVIDENCE_STATUS_TABLE).get().n, 1, "one bounded status row");
  const ok = await repo.recordStatus({ ok: true, tickId: "tick_c", recordedAt: "2026-12-31T12:02:00.000Z" });
  assert.equal(ok.ok, true);
  assert.equal(ok.state, "ok");
  assert.equal(ok.code, null);
  const cleared = await repo.readStatus();
  assert.equal(cleared.status.state, "ok");
  assert.equal(cleared.status.code, null);
  assert.equal(cleared.status.consecutiveFailures, 0);
  db.close();
});

test("evidence status codes and tampered rows are sanitized; constraints bound the row", async () => {
  assert.equal(sanitizeEvidenceStatusCode("finding_readback_mismatch"), "finding_readback_mismatch");
  assert.equal(sanitizeEvidenceStatusCode("Customer Alice token=abc123"), "unknown_code");
  assert.equal(sanitizeEvidenceStatusCode("UPPERCASE_CODE"), "unknown_code");
  const clean = sanitizeSchedulerEvidenceStatus({ state: "ok", code: null, tick_id: "tick_ab12", recorded_at: NOW_ISO, updated_at: NOW_ISO, consecutive_failures: 0 });
  assert.equal(clean.state, "ok");
  assert.equal(clean.tickId, "tick_ab12");
  const tampered = sanitizeSchedulerEvidenceStatus({ state: "weird", code: "Customer Alice token=abc123", tick_id: "tick_customer.alice", recorded_at: "not-a-date", updated_at: NOW_ISO, consecutive_failures: -5 });
  assert.equal(tampered.state, "unknown");
  assert.equal(tampered.code, "unknown_code");
  assert.equal(tampered.tickId, null);
  assert.equal(tampered.recordedAt, null);
  assert.equal(tampered.consecutiveFailures, 0);
  assert.equal(JSON.stringify({ clean, tampered }).includes("Alice"), false);

  const { db, query } = await migratedDatabase();
  const repo = createQuerySchedulerFindingRepository({ query });
  const weird = await repo.recordStatus({ ok: false, code: "Customer Alice token=abc123", tickId: "tick_customer.alice", recordedAt: NOW_ISO });
  assert.equal(weird.ok, true);
  assert.equal(weird.code, "unknown_code");
  assert.equal(weird.tickId, null);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + SCHEDULER_EVIDENCE_STATUS_TABLE + " WHERE code = ? AND tick_id IS NULL").get("unknown_code").n, 1);
  const insert = db.prepare("INSERT INTO " + SCHEDULER_EVIDENCE_STATUS_TABLE + " (id, state, code, tick_id, recorded_at, updated_at, consecutive_failures) VALUES (?, ?, ?, ?, ?, ?, ?)");
  assert.throws(() => insert.run("other", "ok", null, null, NOW_ISO, NOW_ISO, 0), /CHECK|constraint/i);
  assert.throws(() => db.prepare("UPDATE " + SCHEDULER_EVIDENCE_STATUS_TABLE + " SET state = 'weird' WHERE id = 'primary'").run(), /CHECK|constraint/i);
  assert.throws(() => db.prepare("UPDATE " + SCHEDULER_EVIDENCE_STATUS_TABLE + " SET consecutive_failures = -1 WHERE id = 'primary'").run(), /CHECK|constraint/i);
  db.close();
});

test("a missing status table reports schema_missing without creating DDL", async () => {
  const { db, query } = emptyDatabase();
  const repo = createQuerySchedulerFindingRepository({ query });
  const write = await repo.recordStatus({ ok: false, code: "finding_write_failed", tickId: "tick_x", recordedAt: NOW_ISO });
  assert.equal(write.ok, false);
  assert.equal(write.code, "schema_missing");
  const read = await repo.readStatus();
  assert.equal(read.ok, false);
  assert.equal(read.code, "schema_missing");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(SCHEDULER_EVIDENCE_STATUS_TABLE).n, 0);
  db.close();
});

test("a failed evidence write records durable owner-visible status and leaves tick behavior unchanged", async () => {
  const { db, query } = await migratedDatabase();
  const repo = createQuerySchedulerFindingRepository({ query, now: () => NOW_ISO });
  const objectives = stuckObjectives();
  const make = async findingStore => {
    const ticks = createMemorySchedulerRepository();
    const service = createSchedulerService({
      controls: runningControls(),
      ticks,
      findingStore,
      objectives,
      now: () => NOW_ISO,
      nowMs: () => NOW,
      tickIntervalMs: 60_000
    });
    return { outcome: await service.tick({ trigger: "manual" }), state: await ticks.status() };
  };
  const baseline = await make(null);
  const failingStore = {
    async recordTick() {
      return { ok: false, code: "finding_readback_mismatch", attempted: 1, verifiedCount: 0, persistedCount: 0, allPersisted: false };
    },
    recordStatus: args => repo.recordStatus(args),
    async prune() { return { ok: true }; }
  };
  const failing = await make(failingStore);
  assert.equal(failing.outcome.ok, baseline.outcome.ok);
  assert.equal(failing.outcome.status, baseline.outcome.status);
  assert.equal(failing.outcome.detail, baseline.outcome.detail);
  assert.equal(failing.outcome.findingEvidence.allPersisted, false);
  assert.equal(failing.outcome.findingEvidence.code, "finding_readback_mismatch");
  assert.equal(failing.outcome.findingEvidence.status.attempted, true);
  assert.equal(failing.outcome.findingEvidence.status.ok, true);
  assert.equal(failing.outcome.findingEvidence.status.state, "failed");
  const durable = await repo.readStatus();
  assert.equal(durable.ok, true);
  assert.equal(durable.status.state, "failed");
  assert.equal(durable.status.code, "finding_readback_mismatch");
  assert.equal(durable.status.consecutiveFailures, 1);
  assert.equal(failing.state.lastDetail, baseline.state.lastDetail);
  assert.equal(failing.state.lastStatus, baseline.state.lastStatus);

  const recovered = await make(repo);
  assert.equal(recovered.outcome.findingEvidence.allPersisted, true);
  assert.equal(recovered.outcome.findingEvidence.status.attempted, true);
  assert.equal(recovered.outcome.findingEvidence.status.ok, true);
  assert.equal(recovered.outcome.findingEvidence.status.state, "ok");
  const cleared = await repo.readStatus();
  assert.equal(cleared.status.state, "ok");
  assert.equal(cleared.status.code, null);
  assert.equal(cleared.status.consecutiveFailures, 0);
  db.close();
});

test("a throwing evidence store reports unavailable and records a durable failure when status can be written", async () => {
  const { db, query } = await migratedDatabase();
  const repo = createQuerySchedulerFindingRepository({ query, now: () => NOW_ISO });
  const store = {
    async recordTick() { throw new Error("raw error with token=LEAKCANARY123456"); },
    recordStatus: args => repo.recordStatus(args),
    async prune() { return { ok: true }; }
  };
  const service = createSchedulerService({
    controls: runningControls(),
    ticks: createMemorySchedulerRepository(),
    findingStore: store,
    now: () => NOW_ISO,
    nowMs: () => NOW,
    tickIntervalMs: 60_000
  });
  const outcome = await service.tick({ trigger: "manual" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.findingEvidence.code, "finding_evidence_unavailable");
  assert.equal(outcome.findingEvidence.status.state, "failed");
  const status = await repo.readStatus();
  assert.equal(status.status.code, "finding_evidence_unavailable");
  assert.equal(JSON.stringify(status).includes("LEAKCANARY"), false);
  const raw = db.prepare("SELECT * FROM " + SCHEDULER_EVIDENCE_STATUS_TABLE + " WHERE id = 'primary'").get();
  assert.equal(JSON.stringify(raw).includes("LEAKCANARY"), false);
  db.close();
});

test("a repository call refuses an aborted signal before any query is sent and stops between chunks", async () => {
  const { db, query } = await migratedDatabase();
  let inserts = 0;
  const counted = async (sql, params, options) => {
    if (/^\s*INSERT/i.test(sql)) inserts += 1;
    return query(sql, params, options);
  };
  const repo = createQuerySchedulerFindingRepository({ query: counted });
  const preAborted = new AbortController();
  preAborted.abort();
  const refused = await repo.recordTick({ tickId: "tick_aborted", findings: [{ kind: "objective.stuck", severity: "high", title: "Objective has not advanced" }], recordedAt: NOW_ISO, signal: preAborted.signal });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "finding_evidence_aborted");
  assert.equal(refused.persistedCount, 0);
  assert.equal(inserts, 0, "no write was sent after abort");

  const controller = new AbortController();
  const findings = Array.from({ length: 15 }, (_, index) => ({ kind: "bulk.finding", severity: "warning", title: "Bounded " + index }));
  const abortingQuery = async (sql, params, options) => {
    if (/^\s*INSERT/i.test(sql)) {
      inserts += 1;
      const result = await query(sql, params, options);
      controller.abort();
      return result;
    }
    return query(sql, params, options);
  };
  const secondRepo = createQuerySchedulerFindingRepository({ query: abortingQuery });
  const stopped = await secondRepo.recordTick({ tickId: "tick_abortchunk01", findings, recordedAt: NOW_ISO, signal: controller.signal });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.code, "finding_evidence_aborted");
  assert.equal(stopped.allPersisted, false, "a partial unverified write is never claimed");
  assert.equal(stopped.persistedCount, 0);
  assert.equal(inserts, 1, "the second chunk was not sent after abort");
  db.close();
});

test("the D1 adapter forwards the abort signal to fetch and stops the timed-out request", async () => {
  let insertStarted = false;
  let fetchSignal = null;
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    if (/sqlite_master/.test(body.sql)) {
      return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: [{ name: SCHEDULER_FINDINGS_TABLE }] }] }) };
    }
    if (/^\s*INSERT/i.test(body.sql)) {
      insertStarted = true;
      fetchSignal = options.signal;
      return await new Promise((resolve, reject) => {
        options.signal.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
    }
    return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: [] }] }) };
  };
  const repo = createD1SchedulerFindingRepository({
    accountId: "e43f2644d05e76ecbcf537d67480d607",
    databaseId: "0fdf1ac9-65a3-4e83-8042-f3fa52282068",
    apiToken: "test-token",
    fetchImpl
  });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  const started = Date.now();
  const outcome = await repo.recordTick({
    tickId: "tick_timeout",
    findings: [{ kind: "objective.stuck", severity: "high", title: "Objective has not advanced" }],
    recordedAt: NOW_ISO,
    signal: controller.signal
  });
  assert.equal(insertStarted, true);
  assert.ok(fetchSignal, "fetch received an abort signal");
  assert.equal(fetchSignal.aborted, true, "the in-flight D1 request was aborted");
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "finding_evidence_aborted");
  assert.equal(outcome.allPersisted, false);
  assert.ok(Date.now() - started < 1000, "the call settled promptly after abort");
});

test("createD1Query aborts a timed-out or externally aborted request and refuses before sending when aborted", async () => {
  const signals = [];
  const hangingFetch = async (url, options) => {
    signals.push(options.signal);
    return await new Promise((resolve, reject) => {
      // AbortSignal.timeout() deliberately does not keep Node's event loop alive. A real
      // fetch owns socket handles while pending; this mock must model that liveness explicitly.
      const keepAlive = setInterval(() => {}, 1000);
      options.signal.addEventListener("abort", () => {
        clearInterval(keepAlive);
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      }, { once: true });
    });
  };
  const client = createD1Query({
    accountId: "e43f2644d05e76ecbcf537d67480d607",
    databaseId: "0fdf1ac9-65a3-4e83-8042-f3fa52282068",
    apiToken: "test-token",
    fetchImpl: hangingFetch,
    timeoutMs: 30
  });
  await assert.rejects(() => client("SELECT 1"), error => {
    assert.equal(error.code, "d1_query_aborted");
    return true;
  });
  assert.equal(signals[0].aborted, true, "the timed-out HTTP request was aborted");

  const abortedController = new AbortController();
  abortedController.abort();
  const before = signals.length;
  await assert.rejects(() => client("SELECT 2", [], { signal: abortedController.signal }), error => error.code === "d1_query_aborted");
  assert.equal(signals.length, before, "no request is sent after pre-abort");
});

test("a timed-out scheduler evidence call aborts the in-flight store signal and ignores a late result", async () => {
  let capturedSignal = null;
  let abortedObserved = false;
  const slowStore = {
    recordTick({ signal } = {}) {
      capturedSignal = signal;
      return new Promise((resolve, reject) => {
        signal?.addEventListener("abort", () => {
          abortedObserved = true;
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
        setTimeout(() => resolve({ ok: true, allPersisted: true, attempted: 1, verifiedCount: 1 }), 200);
      });
    },
    async prune() { return { ok: true }; }
  };
  const service = createSchedulerService({
    controls: runningControls(),
    ticks: createMemorySchedulerRepository(),
    findingStore: slowStore,
    now: () => new Date().toISOString(),
    nowMs: () => Date.now(),
    tickIntervalMs: 60_000
  });
  const outcome = await service.tick({ trigger: "deadline-test", deadlineMs: Date.now() + 100 });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.findingEvidence.allPersisted, false);
  assert.equal(outcome.findingEvidence.code, "finding_evidence_timeout");
  assert.ok(capturedSignal, "the scheduler passed an abort signal to the store");
  assert.equal(capturedSignal.aborted, true, "the store call signal was aborted on timeout");
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(abortedObserved, true, "the in-flight call observed the abort");
});

test("status read-back verifies updated_at and the failure counter, not only state", async () => {
  const { db, query } = await migratedDatabase();
  const tamper = async (sql, params, options) => {
    if (/^\s*INSERT/i.test(sql) && /habitat_ax_scheduler_evidence_status/.test(sql)) {
      const result = await query(sql, params, options);
      db.prepare("UPDATE " + SCHEDULER_EVIDENCE_STATUS_TABLE + " SET consecutive_failures = 0 WHERE id = 'primary'").run();
      return result;
    }
    return query(sql, params, options);
  };
  const repo = createQuerySchedulerFindingRepository({ query: tamper });
  const result = await repo.recordStatus({ ok: false, code: "finding_write_failed", tickId: "tick_x", recordedAt: NOW_ISO });
  assert.equal(result.ok, false);
  assert.equal(result.code, "evidence_status_unverified", "a failed status row with a zero counter is rejected");

  const { db: db2, query: query2 } = await migratedDatabase();
  const stale = async (sql, params, options) => {
    if (/^\s*INSERT/i.test(sql) && /habitat_ax_scheduler_evidence_status/.test(sql)) {
      const result = await query2(sql, params, options);
      db2.prepare("UPDATE " + SCHEDULER_EVIDENCE_STATUS_TABLE + " SET updated_at = '2026-12-31T12:00:01.000Z' WHERE id = 'primary'").run();
      return result;
    }
    return query2(sql, params, options);
  };
  const repo2 = createQuerySchedulerFindingRepository({ query: stale });
  const staleResult = await repo2.recordStatus({ ok: false, code: "finding_write_failed", tickId: "tick_x", recordedAt: NOW_ISO });
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.code, "evidence_status_unverified", "a row with a different updated_at is not verified");
  db.close();
  db2.close();
});

test("a retention failure is reported as a durable failed status while tick behavior is unchanged", async () => {
  const { db, query } = await migratedDatabase();
  const repo = createQuerySchedulerFindingRepository({ query, now: () => NOW_ISO });
  const store = {
    async recordTick() { return { ok: true, attempted: 1, verifiedCount: 1, persistedCount: 1, allPersisted: true, findings: [] }; },
    recordStatus: args => repo.recordStatus(args),
    async prune() { return { ok: false, code: "finding_retention_failed" }; }
  };
  const service = createSchedulerService({
    controls: runningControls(),
    ticks: createMemorySchedulerRepository(),
    findingStore: store,
    now: () => NOW_ISO,
    nowMs: () => NOW,
    tickIntervalMs: 60_000
  });
  const outcome = await service.tick({ trigger: "retention-test" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.findingEvidence.allPersisted, true);
  assert.equal(outcome.findingEvidence.retention.ok, false);
  assert.equal(outcome.findingEvidence.retention.code, "finding_retention_failed");
  assert.equal(outcome.findingEvidence.status.state, "failed");
  assert.equal(outcome.findingEvidence.status.ok, true);
  const durable = await repo.readStatus();
  assert.equal(durable.status.state, "failed");
  assert.equal(durable.status.code, "finding_retention_failed");
  db.close();
});

test("a status write failure or timeout leaves the tick result and durable state honest", async () => {
  const { db, query } = await migratedDatabase();
  const repo = createQuerySchedulerFindingRepository({ query, now: () => NOW_ISO });
  const throwingStatus = {
    async recordTick() { return { ok: false, code: "finding_write_failed", attempted: 1, verifiedCount: 0, allPersisted: false }; },
    async recordStatus() { throw new Error("status store down token=LEAKCANARY999"); },
    async prune() { return { ok: true }; }
  };
  const service = createSchedulerService({
    controls: runningControls(),
    ticks: createMemorySchedulerRepository(),
    findingStore: throwingStatus,
    now: () => NOW_ISO,
    nowMs: () => NOW,
    tickIntervalMs: 60_000
  });
  const outcome = await service.tick({ trigger: "status-failure" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.findingEvidence.code, "finding_write_failed");
  assert.equal(outcome.findingEvidence.status.attempted, true);
  assert.equal(outcome.findingEvidence.status.ok, false);
  assert.equal(outcome.findingEvidence.status.code, "evidence_status_failed");
  assert.equal(JSON.stringify(outcome).includes("LEAKCANARY"), false);
  const unchanged = await repo.readStatus();
  assert.equal(unchanged.present, false, "a failed status write never claims a durable row");

  const slowStatus = {
    async recordTick() { return { ok: false, code: "finding_write_failed", attempted: 1, verifiedCount: 0, allPersisted: false }; },
    recordStatus({ signal }) {
      return new Promise((resolve, reject) => {
        signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
        setTimeout(() => resolve({ ok: true, state: "failed", consecutiveFailures: 1 }), 300);
      });
    },
    async prune() { return { ok: true }; }
  };
  const service2 = createSchedulerService({
    controls: runningControls(),
    ticks: createMemorySchedulerRepository(),
    findingStore: slowStatus,
    now: () => new Date().toISOString(),
    nowMs: () => Date.now(),
    tickIntervalMs: 60_000
  });
  const timed = await service2.tick({ trigger: "status-timeout", deadlineMs: Date.now() + 100 });
  assert.equal(timed.ok, true);
  assert.equal(timed.findingEvidence.allPersisted, false);
  assert.equal(timed.findingEvidence.code, "finding_write_failed");
  assert.equal(timed.findingEvidence.status.attempted, true);
  assert.equal(timed.findingEvidence.status.ok, false);
  assert.equal(timed.findingEvidence.status.code, "evidence_status_timeout");
  await new Promise(resolve => setTimeout(resolve, 30));
  db.close();
});

test("the D1 adapter round-trips recordStatus and readStatus through read-back", async () => {
  const { db } = await migratedDatabase();
  const fetchImpl = async (url, options) => {
    const { sql, params = [] } = JSON.parse(options.body);
    const statement = db.prepare(sql);
    const rows = /^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql) ? statement.all(...params) : (statement.run(...params), []);
    return { ok: true, status: 200, async json() { return { success: true, result: [{ results: rows }] }; } };
  };
  const repo = createD1SchedulerFindingRepository({
    accountId: "e43f2644d05e76ecbcf537d67480d607",
    databaseId: "0fdf1ac9-65a3-4e83-8042-f3fa52282068",
    apiToken: "test-token",
    fetchImpl,
    now: () => NOW_ISO
  });
  const written = await repo.recordStatus({ ok: false, code: "finding_readback_mismatch", tickId: "tick_d1test", recordedAt: NOW_ISO });
  assert.equal(written.ok, true);
  assert.equal(written.state, "failed");
  assert.equal(written.code, "finding_readback_mismatch");
  const read = await repo.readStatus();
  assert.equal(read.ok, true);
  assert.equal(read.present, true);
  assert.equal(read.status.code, "finding_readback_mismatch");
  assert.equal(read.status.consecutiveFailures, 1);
  db.close();
});
