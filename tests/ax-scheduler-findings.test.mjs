import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { createSchedulerService } from "../ax-scheduler.mjs";
import { createMemorySchedulerRepository } from "../ax-scheduler-repository.mjs";
import { runningControls } from "./helpers/running-controls.mjs";
import {
  SCHEDULER_FINDING_LIMITS,
  SCHEDULER_FINDINGS_TABLE,
  createD1SchedulerFindingRepository,
  createQuerySchedulerFindingRepository,
  findingEvidenceId,
  sanitizeFindingKind,
  sanitizeFindingSeverity,
  sanitizeFindingTitle,
  sanitizeSchedulerFindings,
  sanitizeTickId
} from "../ax-scheduler-findings.mjs";

const MIGRATION = new URL("../migrations/0039_ax_scheduler_findings.sql", import.meta.url);
const NOW = Date.parse("2026-12-31T12:00:00.000Z");
const NOW_ISO = new Date(NOW).toISOString();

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

function countsByTick(db) {
  return db.prepare("SELECT tick_id, COUNT(*) AS n FROM " + SCHEDULER_FINDINGS_TABLE + " GROUP BY tick_id ORDER BY tick_id").all()
    .map(row => ({ tick_id: row.tick_id, n: Number(row.n) }));
}

// ------------------------------------------------------------------ sanitization

test("finding titles are sanitized: secrets, tokens, links, emails and long numbers are removed", () => {
  const raw = "Customer leak@example.com token=abc123 https://x.test/?token=1 Authorization: Bearer abcdefgh12345678 sk-LEAKCANARY123456 13800138000 " + "x".repeat(300);
  const title = sanitizeFindingTitle(raw);
  assert.ok(title.length <= SCHEDULER_FINDING_LIMITS.titleMax);
  for (const secret of ["leak@example.com", "abc123", "https://", "abcdefgh12345678", "sk-LEAKCANARY123456", "13800138000"]) {
    assert.equal(title.includes(secret), false, "title leaked " + secret);
  }
  assert.equal(title, "Scheduler finding", "untrusted free text is replaced, never stored");
  assert.equal(sanitizeFindingTitle(" Objective  has not\tadvanced "), "Objective has not advanced");
  assert.equal(sanitizeFindingTitle(""), "Scheduler finding");
  assert.equal(sanitizeFindingTitle("z".repeat(500)), "Scheduler finding");
  assert.ok(sanitizeFindingTitle("z".repeat(500)).length <= SCHEDULER_FINDING_LIMITS.titleMax);
});

test("finding titles remove hardened credential, payload, customer and raw-error patterns", () => {
  const cases = [
    ["check failed: Authorization: Basic dXNlcjpwYXNz key AIzaSyABCDEFGHIJKLMNOPQRSTUV1234567890", ["dXNlcjpwYXNz", "AIzaSyABCDEFGHIJKLMNOPQRSTUV1234567890"]],
    ['{"password":"hunter2","client_secret":"abcdef123456","apiKey":"XYZ987654321"}', ["hunter2", "abcdef123456", "XYZ987654321", "password", "client_secret", "apiKey"]],
    ['{"customer":"Jane Doe","notes":"private body text here"}', ["Jane Doe", "private body text here"]],
    ["payment 4111 1111 1111 1111 ssn 123-45-6789 host 10.0.0.5:5432", ["4111 1111 1111 1111", "123-45-6789", "10.0.0.5"]],
    ["connect ECONNREFUSED at Object.run (/srv/app/index.js:10:5)", ["ECONNREFUSED", "Object.run", "/srv/app/index.js"]],
    ["client_secret=abcdef123456 password: hunter2 cookie: sid=999 token=XYZ987654321", ["abcdef123456", "hunter2", "sid=999", "XYZ987654321"]],
    ["key -----BEGIN PRIVATE KEY-----MIIEvQIBADANBg-----END PRIVATE KEY----- mail leak@example.com", ["MIIEvQIBADANBg", "leak@example.com"]],
    ["Authorization: Basic abcdefghijkl", ["abcdefghijkl"]],
    ["Authorization: Digest username=admin, response=abcdef123456", ["username=admin", "abcdef123456"]],
    ["Cookie: sessionid=abcdef123456; csrftoken=zzz999", ["abcdef123456", "zzz999"]],
    ["my api key is ABCDEFGHIJKLMNOP", ["ABCDEFGHIJKLMNOP"]],
    ["password is hunter2", ["hunter2"]],
    ["pass: hunter2", ["hunter2"]],
    ["secret abcdefghijkl", ["abcdefghijkl"]],
    ["customer Alice Smith card 4111-1111-1111-1111", ["Alice Smith", "4111-1111-1111-1111"]],
    ["host payments-db.prod.local is down", ["payments-db.prod.local"]]
  ];
  for (const [raw, canaries] of cases) {
    const title = sanitizeFindingTitle(raw);
    assert.ok(title.length <= SCHEDULER_FINDING_LIMITS.titleMax);
    assert.equal(title, "Scheduler finding", "untrusted free text is replaced, never stored: " + raw);
    for (const canary of canaries) assert.equal(title.includes(canary), false, "title leaked " + canary + " from " + raw);
  }
  assert.equal(sanitizeFindingTitle("Objective has not advanced"), "Objective has not advanced");
  assert.equal(sanitizeFindingTitle("Approval expires soon"), "Approval expires soon");
  assert.equal(sanitizeFindingTitle("anything private here", 160, "check_failed"), "A verification check failed");
  assert.equal(sanitizeFindingTitle("anything private here", 160, "objective.stuck"), "Objective has not advanced");
  assert.equal(sanitizeFindingTitle("anything private here", 160, "unknown.kind"), "Scheduler finding");
  assert.equal(sanitizeFindingTitle("7 message(s) dead-lettered"), "7 message(s) dead-lettered");
  assert.equal(sanitizeFindingTitle("999999 message(s) dead-lettered"), "Scheduler finding");
});

test("finding timestamps are canonicalized and invalid timestamps are rejected", async () => {
  const overlong = sanitizeSchedulerFindings({ tickId: "tick_ab12", findings: [{ kind: "objective.stuck", severity: "high", title: "Objective has not advanced" }], recordedAt: "2026-12-31T12:00:00.4111111111111111Z" });
  assert.equal(overlong.ok, true);
  assert.equal(overlong.recordedAt, "2026-12-31T12:00:00.411Z");
  assert.equal(overlong.findings[0].recordedAt, "2026-12-31T12:00:00.411Z");
  for (const bad of ["2026-99-99T99:99:99Z", "2026-02-30T00:00:00Z", "2026-12-31T12:00:00+02:00", "not-a-date"]) {
    const invalid = sanitizeSchedulerFindings({ tickId: "tick_ab12", findings: [], recordedAt: bad });
    assert.equal(invalid.ok, false, bad);
    assert.equal(invalid.code, "invalid_recorded_at", bad);
  }
  const { db, query } = await migratedDatabase();
  const repo = createQuerySchedulerFindingRepository({ query });
  const refused = await repo.recordTick({ tickId: "tick_ab12", findings: [{ kind: "objective.stuck", severity: "high", title: "Objective has not advanced" }], recordedAt: "2026-99-99T99:99:99Z" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "invalid_recorded_at");
  assert.equal(refused.persistedCount, 0);
  const stored = db.prepare("SELECT COUNT(*) AS n FROM " + SCHEDULER_FINDINGS_TABLE).get().n;
  assert.equal(stored, 0);
  const retention = await repo.prune({ at: "2026-99-99T99:99:99Z" });
  assert.equal(retention.ok, false);
  assert.equal(retention.code, "invalid_retention_timestamp");
  db.close();
});

test("unknown kinds and arbitrary tick ids never reach finding evidence", async () => {
  const bad = sanitizeSchedulerFindings({ tickId: "tick_customer.alice.smith", findings: [{ kind: "customer_alice_smith", severity: "warning", title: "customer Alice Smith" }] });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "invalid_tick_id");
  assert.equal(sanitizeTickId("tick_customer_alice_smith"), null);
  const normalized = sanitizeSchedulerFindings({ tickId: "tick_abc123", findings: [{ kind: "customer_alice_smith", severity: "warning", title: "customer Alice Smith" }] });
  assert.equal(normalized.ok, true);
  assert.equal(normalized.findings[0].kind, "unknown.finding");
  assert.equal(normalized.findings[0].title, "Scheduler finding");
  assert.equal(JSON.stringify(normalized).includes("Alice"), false);
  const check = sanitizeSchedulerFindings({ tickId: "tick_abc123", findings: [{ kind: "check_failed", severity: "warning", title: "A verification check failed: secret-name" }] });
  assert.equal(check.findings[0].kind, "check_failed");
  assert.equal(check.findings[0].title, "A verification check failed");
  const { db, query } = await migratedDatabase();
  const repo = createQuerySchedulerFindingRepository({ query });
  const refused = await repo.recordTick({ tickId: "tick_customer.alice.smith", findings: [{ kind: "objective.stuck", severity: "high", title: "Objective has not advanced" }] });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "invalid_tick_id");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + SCHEDULER_FINDINGS_TABLE).get().n, 0);
  db.close();
});

test("finding kind and severity are normalized and bounded", () => {
  assert.equal(sanitizeFindingSeverity("critical"), "critical");
  assert.equal(sanitizeFindingSeverity("high"), "high");
  assert.equal(sanitizeFindingSeverity("warning"), "warning");
  assert.equal(sanitizeFindingSeverity("medium"), "warning");
  assert.equal(sanitizeFindingSeverity("low"), "warning");
  assert.equal(sanitizeFindingSeverity("nonsense"), "warning");
  assert.equal(sanitizeFindingKind("objective.stuck"), "objective.stuck");
  assert.equal(sanitizeFindingKind("improvement.failed"), "improvement.failed");
  assert.equal(sanitizeFindingKind("check_failed"), "check_failed");
  assert.equal(sanitizeFindingKind("Bad Kind!"), "unknown.finding");
  assert.ok(sanitizeFindingKind("a".repeat(300)).length <= SCHEDULER_FINDING_LIMITS.kindMax);
});

test("evidence keeps only type, severity, title, timestamp and tick correlation", () => {
  const outcome = sanitizeSchedulerFindings({
    tickId: "tick_abc123",
    recordedAt: "2026-12-31T12:00:00.000Z",
    findings: [{
      kind: "improvement.failed",
      severity: "high",
      title: "The improvement pass did not complete",
      detail: "RAW-DETAIL-SECRET",
      subject: "objective:obj_1",
      recommendation: "RECOMMENDATION-VALUE",
      evidence: ["EVIDENCE-VALUE"],
      message: "CUSTOMER-MESSAGE",
      body: "MESSAGE-BODY",
      rawError: "RAW-ERROR-TEXT",
      payload: { token: "PAYLOAD-TOKEN" },
      objectiveId: "obj_1"
    }]
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.findings.length, 1);
  const row = outcome.findings[0];
  assert.deepEqual(Object.keys(row).sort(), ["id", "kind", "recordedAt", "seq", "severity", "tickId", "title"]);
  assert.equal(row.tickId, "tick_abc123");
  assert.equal(row.seq, 0);
  assert.equal(row.kind, "improvement.failed");
  assert.equal(row.severity, "high");
  assert.equal(row.title, "The improvement pass did not complete");
  assert.equal(row.recordedAt, "2026-12-31T12:00:00.000Z");
  assert.equal(row.id, findingEvidenceId("tick_abc123", 0));
  assert.notEqual(findingEvidenceId("tick_abc123", 0), findingEvidenceId("tick_other", 0));
  const json = JSON.stringify(outcome);
  for (const privateValue of ["RAW-DETAIL-SECRET", "objective:obj_1", "RECOMMENDATION-VALUE", "EVIDENCE-VALUE", "CUSTOMER-MESSAGE", "MESSAGE-BODY", "RAW-ERROR-TEXT", "PAYLOAD-TOKEN"]) {
    assert.equal(json.includes(privateValue), false, "evidence contains private value " + privateValue);
  }
});

// ------------------------------------------------------------------ durable repository

test("durable finding evidence: the write is confirmed by a read-back in a local SQLite database", async () => {
  const { db, query } = await migratedDatabase();
  const repo = createQuerySchedulerFindingRepository({ query, now: () => "2026-12-31T12:05:00.000Z" });
  assert.deepEqual(await repo.initialize(), { ok: true });
  const findings = [
    { kind: "objective.stuck", severity: "high", title: "Objective has not advanced" },
    { kind: "approval.expired", severity: "warning", title: "Approval request expired" }
  ];
  const outcome = await repo.recordTick({ tickId: "tick_a", findings, recordedAt: "2026-12-31T12:00:00.000Z" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.allPersisted, true);
  assert.equal(outcome.attempted, 2);
  assert.equal(outcome.persistedCount, 2);
  assert.equal(outcome.verifiedCount, 2);
  assert.equal(outcome.code, null);
  const rows = db.prepare("SELECT id, tick_id, seq, kind, severity, title, recorded_at FROM " + SCHEDULER_FINDINGS_TABLE + " WHERE tick_id = ? ORDER BY seq").all("tick_a");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, findingEvidenceId("tick_a", 0));
  assert.equal(rows[0].tick_id, "tick_a");
  assert.equal(rows[0].kind, "objective.stuck");
  assert.equal(rows[0].severity, "high");
  assert.equal(rows[0].title, "Objective has not advanced");
  assert.equal(rows[0].recorded_at, "2026-12-31T12:00:00.000Z");
  assert.equal(rows[1].severity, "warning");
  const read = await repo.listForTick("tick_a");
  assert.equal(read.ok, true);
  assert.equal(read.findings.length, 2);
  db.close();
});

test("duplicate writes are idempotent and do not fork history", async () => {
  const { db, query } = await migratedDatabase();
  const repo = createQuerySchedulerFindingRepository({ query });
  const findings = [
    { kind: "objective.stuck", severity: "high", title: "Objective has not advanced" },
    { kind: "objective.stuck", severity: "high", title: "Objective has not advanced" },
    { kind: "approval.expired", severity: "warning", title: "Approval request expired" }
  ];
  const first = await repo.recordTick({ tickId: "tick_dup", findings, recordedAt: "2026-12-31T12:00:00.000Z" });
  const second = await repo.recordTick({ tickId: "tick_dup", findings, recordedAt: "2026-12-31T12:00:00.000Z" });
  assert.equal(first.ok, true);
  assert.equal(first.allPersisted, true);
  assert.equal(second.ok, true);
  assert.equal(second.allPersisted, true);
  assert.equal(second.attempted, 3);
  assert.equal(second.persistedCount, 3);
  const counts = countsByTick(db);
  assert.deepEqual(counts, [{ tick_id: "tick_dup", n: 3 }]);
  db.close();
});

test("an interrupted write never claims persistence and a retry completes without duplicates", async () => {
  const { db, query } = await migratedDatabase();
  const findings = Array.from({ length: 15 }, (_, index) => ({
    kind: "bulk.finding",
    severity: index < 2 ? "high" : "warning",
    title: "Bounded finding " + index
  }));
  let insertCalls = 0;
  let failOnce = true;
  const flakyQuery = async (sql, params = []) => {
    if (/^\s*INSERT/i.test(sql)) {
      insertCalls += 1;
      if (failOnce && insertCalls === 2) {
        failOnce = false;
        throw new Error("simulated connection drop");
      }
    }
    return query(sql, params);
  };
  const repo = createQuerySchedulerFindingRepository({ query: flakyQuery });
  const interrupted = await repo.recordTick({ tickId: "tick_flaky", findings, recordedAt: "2026-12-31T12:00:00.000Z" });
  assert.equal(interrupted.ok, false);
  assert.equal(interrupted.code, "finding_write_failed");
  assert.equal(interrupted.allPersisted, false);
  assert.equal(interrupted.persistedCount, 0, "a partial unverified write is not counted as persisted");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + SCHEDULER_FINDINGS_TABLE).get().n, 10, "the first chunk reached the database");

  const retried = await repo.recordTick({ tickId: "tick_flaky", findings, recordedAt: "2026-12-31T12:00:00.000Z" });
  assert.equal(retried.ok, true);
  assert.equal(retried.allPersisted, true);
  assert.equal(retried.persistedCount, 15);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + SCHEDULER_FINDINGS_TABLE).get().n, 15, "retry must not duplicate rows");
  const seqs = db.prepare("SELECT seq FROM " + SCHEDULER_FINDINGS_TABLE + " ORDER BY seq").all().map(row => Number(row.seq));
  assert.deepEqual(seqs, Array.from({ length: 15 }, (_, index) => index));
  db.close();
});

test("a failed read-back or a mismatched stored row is never reported as persisted", async () => {
  const { db, query } = await migratedDatabase();
  let failReadback = true;
  const readFailingQuery = async (sql, params = []) => {
    if (failReadback && /^\s*SELECT\s+id, tick_id, seq/.test(sql)) {
      failReadback = false;
      throw new Error("simulated read failure");
    }
    return query(sql, params);
  };
  const repo = createQuerySchedulerFindingRepository({ query: readFailingQuery });
  const failedRead = await repo.recordTick({ tickId: "tick_read", findings: [{ kind: "a.b", severity: "high", title: "Title" }], recordedAt: NOW_ISO });
  assert.equal(failedRead.ok, false);
  assert.equal(failedRead.code, "finding_readback_failed");
  assert.equal(failedRead.allPersisted, false);
  assert.equal(failedRead.persistedCount, 0);

  // Pre-existing row with the same id but different content: the insert is ignored and the read-back mismatch is reported.
  const tampered = createQuerySchedulerFindingRepository({ query });
  db.prepare("INSERT INTO " + SCHEDULER_FINDINGS_TABLE + " (id, tick_id, seq, kind, severity, title, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(findingEvidenceId("tick_tamper", 0), "tick_tamper", 0, "a.b", "high", "Different title", NOW_ISO);
  const mismatch = await tampered.recordTick({ tickId: "tick_tamper", findings: [{ kind: "a.b", severity: "high", title: "Expected title" }], recordedAt: NOW_ISO });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, "finding_readback_mismatch");
  assert.equal(mismatch.allPersisted, false);
  assert.equal(mismatch.persistedCount, 0);
  db.close();
});

test("retention removes old findings and keeps only the newest bounded number of ticks", async () => {
  const { db, query } = await migratedDatabase();
  const repo = createQuerySchedulerFindingRepository({ query });
  await repo.recordTick({ tickId: "tick_old", findings: [{ kind: "a.old", severity: "warning", title: "Old finding" }], recordedAt: "2026-01-01T00:00:00.000Z" });
  for (const tickId of ["tick_r1", "tick_r2", "tick_r3"]) {
    const outcome = await repo.recordTick({ tickId, findings: [{ kind: "a.new", severity: "warning", title: "Recent finding" }], recordedAt: "2026-12-31T11:00:00.000Z" });
    assert.equal(outcome.ok, true);
  }
  const pruned = await repo.prune({ at: "2026-12-31T12:00:00.000Z", retentionDays: 30, maxTicks: 2 });
  assert.equal(pruned.ok, true);
  assert.deepEqual(countsByTick(db), [
    { tick_id: "tick_r2", n: 1 },
    { tick_id: "tick_r3", n: 1 }
  ]);
  // Per-tick bound: at most 40 findings are stored and the rest are reported as omitted.
  const many = Array.from({ length: 45 }, (_, index) => ({ kind: "bulk.finding", severity: "warning", title: "Bulk " + index }));
  const capped = await repo.recordTick({ tickId: "tick_many", findings: many, recordedAt: "2026-12-31T11:59:00.000Z" });
  assert.equal(capped.ok, true);
  assert.equal(capped.attempted, SCHEDULER_FINDING_LIMITS.maxPerTick);
  assert.equal(capped.persistedCount, SCHEDULER_FINDING_LIMITS.maxPerTick);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + SCHEDULER_FINDINGS_TABLE + " WHERE tick_id = 'tick_many'").get().n, SCHEDULER_FINDING_LIMITS.maxPerTick);
  db.close();
});

test("table constraints bound record size, sequence and severity", async () => {
  const { db } = await migratedDatabase();
  const insert = db.prepare("INSERT INTO " + SCHEDULER_FINDINGS_TABLE + " (id, tick_id, seq, kind, severity, title, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  assert.doesNotThrow(() => insert.run("sf_ok", "tick_ok", 0, "kind", "warning", "Title", NOW_ISO));
  assert.throws(() => insert.run("sf_long_title", "tick_bad_title", 0, "kind", "warning", "t".repeat(161), NOW_ISO), /CHECK|constraint/i);
  assert.throws(() => insert.run("sf_bad_seq", "tick_bad_seq", 40, "kind", "warning", "Title", NOW_ISO), /CHECK|constraint/i);
  assert.throws(() => insert.run("sf_bad_sev", "tick_bad_sev", 0, "kind", "info", "Title", NOW_ISO), /CHECK|constraint/i);
  assert.throws(() => insert.run("sf_bad_kind", "tick_bad_kind", 0, "k".repeat(65), "warning", "Title", NOW_ISO), /CHECK|constraint/i);
  db.close();
});

test("a missing finding-evidence table fails closed and runtime code never creates it", async () => {
  const { db, query } = emptyDatabase();
  const repo = createQuerySchedulerFindingRepository({ query });
  const outcome = await repo.recordTick({ tickId: "tick_x", findings: [{ kind: "a.b", severity: "high", title: "Title" }], recordedAt: NOW_ISO });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "schema_missing");
  assert.equal(outcome.persistedCount, 0);
  assert.equal(outcome.allPersisted, false);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(SCHEDULER_FINDINGS_TABLE).n, 0, "runtime must not create the table");
  const pruned = await repo.prune({ at: NOW_ISO });
  assert.equal(pruned.ok, false);
  assert.equal(pruned.code, "schema_missing");
  db.close();
});

// ------------------------------------------------------------------ scheduler integration

test("the scheduler persists finding evidence without changing its tick record, status or limits", async () => {
  const { db, query } = await migratedDatabase();
  const objectives = {
    async list({ status } = {}) {
      if (status === "awaiting_approval") return [];
      return [{ id: "obj_stuck", status: "executing", updatedAt: "2026-12-31T10:00:00.000Z", createdAt: "2026-12-31T09:00:00.000Z" }];
    }
  };
  const ticks = createMemorySchedulerRepository();
  const service = createSchedulerService({
    controls: runningControls(),
    ticks,
    findingStore: createQuerySchedulerFindingRepository({ query }),
    objectives,
    now: () => NOW_ISO,
    nowMs: () => NOW,
    tickIntervalMs: 60_000
  });
  const outcome = await service.tick({ trigger: "manual" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.status, "degraded");
  assert.equal(outcome.detail, "1 finding(s), 1 high");
  assert.equal(outcome.findingEvidence.configured, true);
  assert.equal(outcome.findingEvidence.allPersisted, true);
  assert.equal(outcome.findingEvidence.attempted, 1);
  assert.equal(outcome.findingEvidence.persistedCount, 1);
  assert.equal(outcome.findingEvidence.code, null);
  assert.equal(outcome.findingEvidence.retention.ok, true);
  const rows = db.prepare("SELECT tick_id, seq, kind, severity, title, recorded_at FROM " + SCHEDULER_FINDINGS_TABLE + " WHERE tick_id = ?").all(outcome.tickId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tick_id, outcome.tickId);
  assert.equal(rows[0].kind, "objective.stuck");
  assert.equal(rows[0].severity, "high");
  assert.equal(rows[0].title, "Objective has not advanced");
  assert.equal(rows[0].recorded_at, NOW_ISO);
  // Existing scheduler record contents and lifecycle stay identical.
  const state = await ticks.status();
  assert.equal(state.lastDetail, "1 finding(s), 1 high");
  assert.equal(state.lastStatus, "degraded");
  assert.equal(state.lastTickId, outcome.tickId);
  assert.equal(state.lease, null);
  assert.equal(state.tickCount, 1);
  db.close();
});

test("a missing or failing finding store reports the limitation and leaves tick behavior unchanged", async () => {
  const objectives = {
    async list({ status } = {}) {
      if (status === "awaiting_approval") return [];
      return [{ id: "obj_stuck", status: "executing", updatedAt: "2026-12-31T10:00:00.000Z", createdAt: "2026-12-31T09:00:00.000Z" }];
    }
  };
  const tickOnce = async (findingStore) => {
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
    const outcome = await service.tick({ trigger: "manual" });
    return { outcome, state: await ticks.status() };
  };

  const baseline = await tickOnce(null);
  assert.equal(baseline.outcome.findingEvidence.configured, false);
  assert.equal(baseline.outcome.findingEvidence.allPersisted, false);
  assert.equal(baseline.outcome.findingEvidence.code, "finding_store_not_configured");

  const failing = await tickOnce({ async recordTick() { throw new Error("store down"); } });
  assert.equal(failing.outcome.ok, baseline.outcome.ok);
  assert.equal(failing.outcome.status, baseline.outcome.status);
  assert.equal(failing.outcome.detail, baseline.outcome.detail);
  assert.equal(failing.outcome.findings.length, baseline.outcome.findings.length);
  assert.equal(failing.outcome.findingEvidence.configured, true);
  assert.equal(failing.outcome.findingEvidence.allPersisted, false);
  assert.equal(failing.outcome.findingEvidence.code, "finding_evidence_unavailable");
  assert.equal(failing.state.lastDetail, baseline.state.lastDetail);
  assert.equal(failing.state.lastStatus, baseline.state.lastStatus);
  assert.equal(failing.state.lease, null);

  const mismatched = await tickOnce({
    async recordTick() {
      return { ok: false, code: "finding_readback_mismatch", attempted: 1, verifiedCount: 0, persistedCount: 0, allPersisted: false };
    }
  });
  assert.equal(mismatched.outcome.ok, baseline.outcome.ok);
  assert.equal(mismatched.outcome.status, baseline.outcome.status);
  assert.equal(mismatched.outcome.detail, baseline.outcome.detail);
  assert.equal(mismatched.outcome.findingEvidence.allPersisted, false);
  assert.equal(mismatched.outcome.findingEvidence.persistedCount, 0);
  assert.equal(mismatched.outcome.findingEvidence.code, "finding_readback_mismatch");
  assert.equal(mismatched.state.lastDetail, baseline.state.lastDetail);
});

test("a tick without findings stores no rows and reports empty verified evidence", async () => {
  const { db, query } = await migratedDatabase();
  const service = createSchedulerService({
    controls: runningControls(),
    ticks: createMemorySchedulerRepository(),
    findingStore: createQuerySchedulerFindingRepository({ query }),
    now: () => NOW_ISO,
    nowMs: () => NOW,
    tickIntervalMs: 60_000
  });
  const outcome = await service.tick();
  assert.equal(outcome.ok, true);
  assert.equal(outcome.findings.length, 0);
  assert.equal(outcome.findingEvidence.configured, true);
  assert.equal(outcome.findingEvidence.attempted, 0);
  assert.equal(outcome.findingEvidence.persistedCount, 0);
  assert.equal(outcome.findingEvidence.allPersisted, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + SCHEDULER_FINDINGS_TABLE).get().n, 0);
  db.close();
});

test("slow finding evidence is bounded by the tick deadline and reports an unverified timeout", async () => {
  const ticks = createMemorySchedulerRepository();
  let calls = 0;
  const slowStore = {
    recordTick() { calls += 1; return new Promise(() => {}); },
    async prune() { return { ok: true }; }
  };
  const service = createSchedulerService({
    controls: runningControls(),
    ticks,
    findingStore: slowStore,
    now: () => new Date().toISOString(),
    nowMs: () => Date.now(),
    tickIntervalMs: 60_000
  });
  const started = Date.now();
  const outcome = await service.tick({ trigger: "deadline-test", deadlineMs: Date.now() + 120 });
  const elapsed = Date.now() - started;
  assert.equal(calls, 1);
  assert.equal(outcome.ok, true, "a slow evidence store does not fail the tick");
  assert.equal(outcome.findingEvidence.configured, true);
  assert.equal(outcome.findingEvidence.allPersisted, false);
  assert.equal(outcome.findingEvidence.persistedCount, 0);
  assert.ok(["finding_evidence_timeout", "finding_store_skipped_deadline"].includes(outcome.findingEvidence.code), outcome.findingEvidence.code);
  assert.ok(elapsed < 1500, "tick returned in " + elapsed + "ms");
  const state = await ticks.status();
  assert.equal(state.lastStatus, outcome.status);
});

test("evidence persistence is skipped once the tick is stopped or aborted", async () => {
  let calls = 0;
  const store = {
    async recordTick() { calls += 1; return { ok: true, allPersisted: true, attempted: 1, verifiedCount: 1 }; },
    async prune() { return { ok: true }; }
  };
  const make = () => createSchedulerService({
    controls: runningControls(),
    ticks: createMemorySchedulerRepository(),
    findingStore: store,
    now: () => NOW_ISO,
    nowMs: () => NOW,
    tickIntervalMs: 60_000
  });
  const expired = await make().tick({ trigger: "deadline-test", deadlineMs: NOW - 1 });
  assert.equal(expired.ok, false);
  assert.equal(expired.code, "deadline_exceeded");
  const controller = new AbortController();
  controller.abort();
  const aborted = await make().tick({ trigger: "abort-test", signal: controller.signal });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.code, "advance_aborted");
  assert.equal(calls, 0, "the evidence store was not called after the tick stopped");
  for (const outcome of [expired, aborted]) {
    assert.equal(outcome.findingEvidence.configured, true);
    assert.equal(outcome.findingEvidence.allPersisted, false);
    assert.equal(outcome.findingEvidence.code, "finding_store_skipped");
  }
});

test("a bare process still resolves a timed-out evidence store instead of exiting unsettled", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const script = `
    import { createSchedulerService } from "./ax-scheduler.mjs";
    import { createMemorySchedulerRepository } from "./ax-scheduler-repository.mjs";
    import { runningControls } from "./tests/helpers/running-controls.mjs";
    const store = { recordTick() { return new Promise(() => {}); }, prune: async () => ({ ok: true }) };
    const service = createSchedulerService({
      controls: runningControls(),
      ticks: createMemorySchedulerRepository(),
      findingStore: store,
      now: () => new Date().toISOString(),
      nowMs: () => Date.now(),
      tickIntervalMs: 60000
    });
    const result = await service.tick({ trigger: "child", deadlineMs: Date.now() + 120 });
    console.log(JSON.stringify({ ok: result.ok, code: result.findingEvidence.code, allPersisted: result.findingEvidence.allPersisted }));
  `;
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: root, encoding: "utf8", timeout: 5000
  });
  const parsed = JSON.parse(output.trim().split("\n").pop());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.allPersisted, false);
  assert.ok(["finding_evidence_timeout", "finding_store_skipped_deadline"].includes(parsed.code), parsed.code);
});

test("the D1 adapter uses the D1 result envelope and verifies the stored row", async () => {
  const calls = [];
  const row = {
    id: findingEvidenceId("tick_d1", 0),
    tick_id: "tick_d1",
    seq: 0,
    kind: "autonomy.failed",
    severity: "high",
    title: "Autonomous pass failed",
    recorded_at: NOW_ISO
  };
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, sql: body.sql, params: body.params });
    let results = [];
    if (/sqlite_master/.test(body.sql)) results = [{ name: SCHEDULER_FINDINGS_TABLE }];
    else if (/^\s*SELECT\s+id, tick_id/.test(body.sql)) results = [row];
    return {
      ok: true,
      status: 200,
      async json() {
        return { success: true, result: [{ success: true, results }] };
      }
    };
  };
  const repo = createD1SchedulerFindingRepository({
    accountId: "e43f2644d05e76ecbcf537d67480d607",
    databaseId: "0fdf1ac9-65a3-4e83-8042-f3fa52282068",
    apiToken: "test-token",
    fetchImpl
  });
  const outcome = await repo.recordTick({ tickId: "tick_d1", findings: [{ kind: "autonomy.failed", severity: "high", title: "Autonomous pass failed" }], recordedAt: NOW_ISO });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.allPersisted, true);
  assert.equal(outcome.persistedCount, 1);
  assert.ok(calls.some(call => /INSERT INTO habitat_ax_scheduler_findings/.test(call.sql)));
  assert.ok(calls.some(call => /^\s*SELECT\s+id, tick_id/.test(call.sql)));
  assert.equal(JSON.stringify(calls).includes("test-token"), false, "the token never appears in the query log");
});
