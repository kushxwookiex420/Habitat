import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  ACK_CONFIRMATION_AUDIT_EVENT,
  ACK_CONFIRMATION_AUDIT_OUTCOME,
  ACK_OPERATION,
  ACK_TTL_MS,
  acknowledgementAuditDedupeKey,
  buildAcknowledgementProof,
  controlEventIdFor
} from "../ax-scheduler-overrun-ack.mjs";
import {
  SCHEDULER_ACK_CLAIM_TABLE,
  SCHEDULER_ACK_CONFIRMATION_TABLE,
  SCHEDULER_ACK_TABLE,
  createSchedulerOverrunAckRepository
} from "../d1-scheduler-overrun-ack-repository.mjs";
import { CONTROL_EVENT_TABLE_SQL } from "../ax-control-repository.mjs";
import {
  ACK_CONFIRMATION_COLUMNS,
  ACK_CONFIRMATION_TABLE,
  BASELINE_POST,
  BASELINE_PRE,
  evaluate0038Preflight
} from "../scripts/staging-preflight-0038.mjs";
import {
  ROOT,
  TEST_OWNER_ID,
  buildProofForRun,
  createSqliteAckClaimsDatabase,
  makeAckHarness,
  makeTestOwnerVerifier,
  overrunFacts,
  ownerSchedulerHeaders,
  schedulerHeaders,
  sqliteQuery
} from "./helpers/m441-ack-fixture.mjs";

const CONFIRMATION_TABLE = SCHEDULER_ACK_CONFIRMATION_TABLE;
const CONTROL_EVENTS = "habitat_ax_control_events";

function rowCount(db, table) {
  return db.prepare("SELECT COUNT(*) AS n FROM " + table).get().n;
}

function outcomes(h) {
  return h.auditEvents.map(entry => entry.outcome);
}

function assertNoExecution(counters, label) {
  assert.deepEqual(
    {
      providerResolutions: counters.providerResolutions,
      lockAcquisitions: counters.lockAcquisitions,
      ledgerBegins: counters.ledgerBegins,
      runOnceCalls: counters.runOnceCalls
    },
    { providerResolutions: 0, lockAcquisitions: 0, ledgerBegins: 0, runOnceCalls: 0 },
    label
  );
}

function makeRecord(facts, proof, consumedAt) {
  return {
    nonce: proof.nonce,
    ackKey: proof.ackKey,
    keyId: proof.keyId,
    ownerDeviceId: proof.ownerDeviceId,
    operation: ACK_OPERATION,
    previousRunId: facts.previousRunId,
    previousStartedAt: facts.previousStartedAt,
    previousFinishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    statementHash: proof.statementHash,
    issuedAt: proof.issuedAt,
    expiresAt: proof.expiresAt,
    consumedAt
  };
}

function auditFor(proof, detail = "m467 durable confirmation audit") {
  const dedupeKey = acknowledgementAuditDedupeKey(proof.ackKey);
  return {
    eventId: controlEventIdFor(dedupeKey),
    dedupeKey,
    event: ACK_CONFIRMATION_AUDIT_EVENT,
    actor: "owner:" + TEST_OWNER_ID,
    subject: "scheduler",
    detail,
    outcome: ACK_CONFIRMATION_AUDIT_OUTCOME
  };
}

function insertAuditRow(db, audit, createdAt) {
  db.prepare(
    "INSERT INTO " + CONTROL_EVENTS +
    " (event_id, event, actor, subject, detail, outcome, dedupe_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(audit.eventId, audit.event, audit.actor, audit.subject, audit.detail, audit.outcome, audit.dedupeKey, createdAt);
}

function claimRequest(facts, overrides = {}) {
  const now = Date.parse("2026-12-27T12:00:00.000Z");
  return {
    previousRunId: facts.previousRunId,
    previousStartedAt: facts.previousStartedAt,
    previousFinishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    allowedOwnerDeviceIds: [TEST_OWNER_ID],
    claimToken: "claim-m467-token",
    claimRunId: "claim-m467-run",
    claimedBy: "scheduler:tick",
    claimedAt: new Date(now + 1_000).toISOString(),
    nowMs: now + 1_000,
    ...overrides
  };
}

function repoFixture() {
  const db = createSqliteAckClaimsDatabase();
  const repo = createSchedulerOverrunAckRepository({ query: sqliteQuery(db) });
  const now = Date.parse("2026-12-27T12:00:00.000Z");
  const facts = overrunFacts({
    runId: "run_m467_repo",
    startedAt: new Date(now - 120_000).toISOString(),
    finishedAt: new Date(now - 30_000).toISOString()
  });
  const proof = buildProofForRun({
    runId: facts.previousRunId,
    startedAt: facts.previousStartedAt,
    finishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    nowMs: now
  });
  const record = makeRecord(facts, proof, new Date(now).toISOString());
  const audit = auditFor(proof);
  const preparedAt = new Date(now).toISOString();
  return { db, repo, now, facts, proof, record, audit, preparedAt };
}

test("M467-01 finalization is atomic with durable audit: prepared is never claimable and missing audit refuses confirmation", async () => {
  const { db, repo, now, facts, proof, record, audit, preparedAt } = repoFixture();
  assert.equal((await repo.beginAcknowledgement(record)).ok, true);
  const prepared = await repo.prepareAcknowledgementConfirmation({
    nonce: proof.nonce,
    ackKey: proof.ackKey,
    statementHash: proof.statementHash,
    preparedAt,
    audit
  });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  assert.equal(prepared.state, "prepared");
  assert.equal(rowCount(db, CONFIRMATION_TABLE), 1);
  assert.equal(rowCount(db, CONTROL_EVENTS), 0);
  assert.deepEqual(await repo.claimAcknowledgement(claimRequest(facts)), { ok: false, code: "overrun_ack_confirmation_required" });

  const confirmation = {
    nonce: proof.nonce,
    ackKey: proof.ackKey,
    statementHash: proof.statementHash,
    confirmedAt: new Date(now + 500).toISOString()
  };
  // No audit row yet: finalization must change nothing and stay fail-closed.
  assert.deepEqual(await repo.confirmAcknowledgement(confirmation), { ok: false, code: "overrun_ack_confirmation_unavailable" });
  assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "prepared");

  // An audit row for a different event/dedupe key does not satisfy the binding.
  db.prepare(
    "INSERT INTO " + CONTROL_EVENTS +
    " (event_id, event, actor, subject, detail, outcome, dedupe_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ctl_other", ACK_CONFIRMATION_AUDIT_EVENT, "owner:other", "scheduler", "other", ACK_CONFIRMATION_AUDIT_OUTCOME, "other:key", preparedAt);
  assert.deepEqual(await repo.confirmAcknowledgement(confirmation), { ok: false, code: "overrun_ack_confirmation_unavailable" });
  assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "prepared");
  db.prepare("DELETE FROM " + CONTROL_EVENTS).run();

  insertAuditRow(db, audit, preparedAt);
  const confirmed = await repo.confirmAcknowledgement(confirmation);
  assert.deepEqual(confirmed, {
    ok: true, nonce: proof.nonce, ackKey: proof.ackKey, statementHash: proof.statementHash,
    confirmedAt: confirmation.confirmedAt, state: "confirmed"
  });
  const row = db.prepare("SELECT * FROM " + CONFIRMATION_TABLE).get();
  assert.equal(row.state, "confirmed");
  assert.equal(row.audited_at, confirmation.confirmedAt);
  assert.equal(row.confirmed_at, confirmation.confirmedAt);
  assert.equal(row.audit_event_id, audit.eventId);
  assert.equal(row.audit_dedupe_key, audit.dedupeKey);
  const auditRow = db.prepare("SELECT * FROM " + CONTROL_EVENTS + " WHERE dedupe_key = ?").get(audit.dedupeKey);
  assert.equal(auditRow.event_id, audit.eventId);
  assert.equal(auditRow.event, ACK_CONFIRMATION_AUDIT_EVENT);
  assert.equal(auditRow.actor, "owner:" + TEST_OWNER_ID);
  assert.equal(auditRow.outcome, ACK_CONFIRMATION_AUDIT_OUTCOME);

  const claimed = await repo.claimAcknowledgement(claimRequest(facts));
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  assert.equal(claimed.acknowledgement.nonce, proof.nonce);
  assert.deepEqual(await repo.claimAcknowledgement(claimRequest(facts, { claimToken: "claim-second", claimRunId: "claim-run-second" })), { ok: false, code: "overrun_ack_replayed" });
  db.close();
});

test("M467-02 claim requires confirmed state AND durable audit; partial, audit-failed or expired rows are refused", async () => {
  // Prepared + audit durable but not finalized: not claimable.
  {
    const { db, repo, facts, proof, record, audit, preparedAt } = repoFixture();
    await repo.beginAcknowledgement(record);
    await repo.prepareAcknowledgementConfirmation({
      nonce: proof.nonce, ackKey: proof.ackKey, statementHash: proof.statementHash, preparedAt, audit
    });
    insertAuditRow(db, audit, preparedAt);
    assert.deepEqual(await repo.claimAcknowledgement(claimRequest(facts)), { ok: false, code: "overrun_ack_confirmation_required" });
    assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
    db.close();
  }
  // Confirmed state with its audit row deleted: not claimable.
  {
    const { db, repo, now, facts, proof, record, audit, preparedAt } = repoFixture();
    await repo.beginAcknowledgement(record);
    await repo.prepareAcknowledgementConfirmation({
      nonce: proof.nonce, ackKey: proof.ackKey, statementHash: proof.statementHash, preparedAt, audit
    });
    insertAuditRow(db, audit, preparedAt);
    await repo.confirmAcknowledgement({
      nonce: proof.nonce, ackKey: proof.ackKey, statementHash: proof.statementHash,
      confirmedAt: new Date(now + 500).toISOString()
    });
    db.prepare("DELETE FROM " + CONTROL_EVENTS + " WHERE dedupe_key = ?").run(audit.dedupeKey);
    assert.deepEqual(await repo.claimAcknowledgement(claimRequest(facts)), { ok: false, code: "overrun_ack_confirmation_required" });
    assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
    insertAuditRow(db, audit, preparedAt);
    const claimed = await repo.claimAcknowledgement(claimRequest(facts));
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    db.close();
  }
  // Confirmed row expired before claim: refused.
  {
    const { db, repo, now, facts, proof, record, audit, preparedAt } = repoFixture();
    await repo.beginAcknowledgement(record);
    await repo.prepareAcknowledgementConfirmation({
      nonce: proof.nonce, ackKey: proof.ackKey, statementHash: proof.statementHash, preparedAt, audit
    });
    insertAuditRow(db, audit, preparedAt);
    await repo.confirmAcknowledgement({
      nonce: proof.nonce, ackKey: proof.ackKey, statementHash: proof.statementHash,
      confirmedAt: new Date(now + 500).toISOString()
    });
    const expiredNow = now + ACK_TTL_MS + 10_000;
    assert.deepEqual(await repo.claimAcknowledgement(claimRequest(facts, {
      claimedAt: new Date(expiredNow).toISOString(), nowMs: expiredNow
    })), { ok: false, code: "overrun_ack_expired" });
    assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
    db.close();
  }
});

test("M467-03 preparation failure boundaries record only the attempt audit and persist nothing executable", async () => {
  for (const kind of ["throw", "fail", "malformed", "confirmed-shape"]) {
    const db = createSqliteAckClaimsDatabase();
    const h = await makeAckHarness({
      db,
      wrapAckStore(store, counters) {
        store.prepareAcknowledgementConfirmation = async () => {
          counters.prepareCalls += 1;
          if (kind === "throw") throw new Error("synthetic prepare crash");
          if (kind === "fail") return { ok: false, code: "overrun_ack_confirmation_unavailable" };
          if (kind === "malformed") return { ok: true, state: "confirmed" };
          return { ok: true, state: "prepared" };
        };
      }
    });
    const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.sign() });
    assert.equal(res.statusCode, 503, kind + " " + JSON.stringify(res.body));
    assert.equal(res.body.code, "overrun_ack_confirmation_unavailable", kind);
    assert.equal(res.body.acknowledged, false, kind);
    assert.equal(res.body.confirmed, false, kind);
    assert.equal(res.body.ran, false, kind);
    assert.equal(h.counters.storeCalls, 1, kind);
    assert.equal(h.counters.confirmCalls, 0, kind);
    assert.equal(h.counters.auditCalls, 1, kind + " records no prepared-confirmation audit");
    assert.deepEqual(outcomes(h), ["attempted"], kind);
    assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 1, kind);
    assert.equal(rowCount(db, CONFIRMATION_TABLE), 0, kind);
    assert.equal(rowCount(db, CONTROL_EVENTS), 1, kind + " only the attempt audit row");
    assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0, kind);
    assertNoExecution(h.counters, kind + " never executes");

    const tick = await h.request({ headers: schedulerHeaders, body: {} });
    assert.equal(tick.statusCode, 409, kind + " " + JSON.stringify(tick.body));
    assert.equal(tick.body.code, "overrun_ack_confirmation_required", kind);
    assert.equal(tick.body.ran, false, kind);
    assertNoExecution(h.counters, kind + " tick never executes");
  }
});

test("M467-04 post-prepare audit failure leaves prepared until an idempotent retry records one durable audit", async () => {
  for (const auditMode of ["second-false", "second-reject", "second-throw", "second-nonboolean"]) {
    const db = createSqliteAckClaimsDatabase();
    const h = await makeAckHarness({ db, auditMode });
    const body = h.sign();
    const first = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
    assert.equal(first.statusCode, 500, auditMode + " " + JSON.stringify(first.body));
    assert.equal(first.body.code, "overrun_ack_audit_failed", auditMode);
    assert.equal(first.body.confirmed, false, auditMode);
    assert.equal(h.counters.prepareCalls, 1, auditMode);
    assert.equal(h.counters.confirmCalls, 0, auditMode);
    assert.equal(rowCount(db, CONFIRMATION_TABLE), 1, auditMode);
    assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "prepared", auditMode);
    assert.equal(rowCount(db, CONTROL_EVENTS), 1, auditMode + " only attempt audit durable");
    assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0, auditMode);
    const tick = await h.request({ headers: schedulerHeaders, body: {} });
    assert.equal(tick.statusCode, 409, auditMode + " " + JSON.stringify(tick.body));
    assert.equal(tick.body.code, "overrun_ack_confirmation_required", auditMode);
    assertNoExecution(h.counters, auditMode + " pending audit failure cannot execute");

    const retry = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
    assert.equal(retry.statusCode, 200, auditMode + " " + JSON.stringify(retry.body));
    assert.equal(retry.body.confirmed, true, auditMode);
    assert.equal(h.counters.prepareCalls, 1, auditMode + " retry resumes the same prepared row");
    assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "confirmed", auditMode);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + CONTROL_EVENTS + " WHERE outcome = 'prepared'").get().n, 1, auditMode + " exactly one deduped prepared-confirmation audit");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + CONTROL_EVENTS + " WHERE outcome = 'attempted'").get().n, 2, auditMode + " one attempt audit per verified request");
    assert.equal(h.auditEvents.filter(entry => entry.outcome === "prepared").length, 1, auditMode);
    const finalTick = await h.request({ headers: schedulerHeaders, body: {} });
    assert.equal(finalTick.statusCode, 200, auditMode + " " + JSON.stringify(finalTick.body));
    assert.equal(h.counters.runOnceCalls, 1, auditMode);
    assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 1, auditMode);
    const replay = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
    assert.equal(replay.statusCode, 409, auditMode);
    assert.equal(replay.body.code, "overrun_ack_replayed", auditMode);
  }
});

test("M467-05 interruption after durable preparation resumes the same prepared confirmation on retry", async () => {
  const db = createSqliteAckClaimsDatabase();
  let crashed = false;
  const h = await makeAckHarness({
    db,
    wrapAckStore(store) {
      const realPrepare = store.prepareAcknowledgementConfirmation;
      store.prepareAcknowledgementConfirmation = async confirmation => {
        const result = await realPrepare(confirmation);
        if (!crashed) {
          crashed = true;
          throw new Error("synthetic process death after durable prepare");
        }
        return result;
      };
    }
  });
  const body = h.sign();
  const first = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(first.statusCode, 503, JSON.stringify(first.body));
  assert.equal(first.body.code, "overrun_ack_confirmation_unavailable");
  assert.equal(first.body.confirmed, false);
  assert.equal(h.counters.prepareCalls, 1);
  assert.equal(h.counters.confirmCalls, 0);
  assert.equal(h.counters.auditCalls, 1, "no prepared-confirmation audit before the interruption");
  assert.equal(rowCount(db, CONFIRMATION_TABLE), 1);
  assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "prepared");
  assert.equal(rowCount(db, CONTROL_EVENTS), 1, "only attempt audit");
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
  assertNoExecution(h.counters, "interrupted preparation never executes");
  const tick = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(tick.statusCode, 409);
  assert.equal(tick.body.code, "overrun_ack_confirmation_required");
  assertNoExecution(h.counters, "prepared interruption cannot be claimed");

  const retry = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(retry.statusCode, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.confirmed, true);
  assert.equal(h.counters.prepareCalls, 1, "retry does not prepare a second row");
  assert.equal(h.counters.storeReplay, 1, "same nonce is single-use but resumes prepared state");
  assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "confirmed");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + CONTROL_EVENTS + " WHERE outcome = 'prepared'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + CONTROL_EVENTS + " WHERE outcome = 'attempted'").get().n, 2);
  assert.equal(h.auditEvents.filter(entry => entry.outcome === "prepared").length, 1);
  const finalTick = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(finalTick.statusCode, 200, JSON.stringify(finalTick.body));
  assert.equal(h.counters.runOnceCalls, 1);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 1);
});

test("M467-06 interruption after durable audit before finalization retries with a deduped audit then confirms", async () => {
  const db = createSqliteAckClaimsDatabase();
  let crashes = 0;
  const h = await makeAckHarness({
    db,
    wrapAckStore(store) {
      const realConfirm = store.confirmAcknowledgement;
      store.confirmAcknowledgement = async confirmation => {
        if (crashes === 0) {
          crashes += 1;
          throw new Error("synthetic process death before durable finalization");
        }
        return realConfirm(confirmation);
      };
    }
  });
  const body = h.sign();
  const first = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(first.statusCode, 503, JSON.stringify(first.body));
  assert.equal(first.body.code, "overrun_ack_confirmation_unavailable");
  assert.equal(first.body.acknowledged, false);
  assert.equal(first.body.confirmed, false);
  assert.equal(h.counters.confirmCalls, 0, "interrupted before the store call");
  assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "prepared");
  assert.equal(rowCount(db, CONTROL_EVENTS), 2, "attempt audit and one durable prepared-confirmation audit");
  const ackAuditRows = db.prepare("SELECT COUNT(*) AS n FROM " + CONTROL_EVENTS + " WHERE outcome = 'prepared'").get().n;
  assert.equal(ackAuditRows, 1);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
  const tick = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(tick.statusCode, 409);
  assert.equal(tick.body.code, "overrun_ack_confirmation_required");
  assertNoExecution(h.counters, "prepared with durable audit is still not claimable before finalization");

  const retry = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(retry.statusCode, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.confirmed, true);
  assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "confirmed");
  assert.equal(h.auditEvents.filter(entry => entry.outcome === "prepared").length, 1, "retry audit is deduped");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + CONTROL_EVENTS + " WHERE outcome = 'prepared'").get().n, 1);
  const finalTick = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(finalTick.statusCode, 200, JSON.stringify(finalTick.body));
  assert.equal(h.counters.runOnceCalls, 1);
});

test("M467-07 interruption after durable finalization recovers as an already-confirmed single-use acknowledgement", async () => {
  const db = createSqliteAckClaimsDatabase();
  let crashed = false;
  const h = await makeAckHarness({
    db,
    wrapAckStore(store) {
      const realConfirm = store.confirmAcknowledgement;
      store.confirmAcknowledgement = async confirmation => {
        const result = await realConfirm(confirmation);
        if (!crashed) {
          crashed = true;
          throw new Error("synthetic response loss after durable finalization");
        }
        return result;
      };
    }
  });
  const body = h.sign();
  const first = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(first.statusCode, 503, JSON.stringify(first.body));
  assert.equal(first.body.code, "overrun_ack_confirmation_unavailable");
  assert.equal(first.body.confirmed, false, "response never claims confirmed on a failed call");
  assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "confirmed");
  assert.equal(rowCount(db, CONTROL_EVENTS), 2);
  const ackAuditRows = db.prepare("SELECT COUNT(*) AS n FROM " + CONTROL_EVENTS + " WHERE outcome = 'prepared'").get().n;
  assert.equal(ackAuditRows, 1);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);

  const replay = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(replay.statusCode, 409, JSON.stringify(replay.body));
  assert.equal(replay.body.code, "overrun_ack_replayed");
  assert.equal(h.auditEvents.filter(entry => entry.outcome === "prepared").length, 1);
  const tick = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(tick.statusCode, 200, JSON.stringify(tick.body));
  assert.equal(tick.body.ran, true);
  assert.equal(h.counters.runOnceCalls, 1);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 1);
  const secondTick = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(secondTick.statusCode, 409);
  assert.equal(secondTick.body.code, "overrun_ack_replayed");
  assert.equal(h.counters.runOnceCalls, 1);
});

test("M467-08 expiry between preparation and finalization refuses confirmation and claim and records no executable state", async () => {
  const baseNow = Date.parse("2026-12-27T12:00:00.000Z");
  const overrunTimes = {
    startedAt: new Date(baseNow - 120_000).toISOString(),
    finishedAt: new Date(baseNow - 30_000).toISOString()
  };
  const verifier = makeTestOwnerVerifier({ now: () => baseNow });
  let clockCalls = 0;
  const routeNow = () => {
    clockCalls += 1;
    return clockCalls <= 2 ? baseNow : baseNow + ACK_TTL_MS + 1_001;
  };
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db, ownerVerifier: verifier, routeNow, overrunTimes });
  const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.sign() });
  assert.equal(res.statusCode, 403, JSON.stringify(res.body));
  assert.equal(res.body.code, "overrun_ack_expired");
  assert.equal(res.body.acknowledged, false);
  assert.equal(res.body.confirmed, false);
  assert.equal(res.body.ran, false);
  assert.equal(h.counters.storeCalls, 1);
  assert.equal(h.counters.prepareCalls, 1);
  assert.equal(h.counters.confirmCalls, 1);
  assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "prepared");
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
  assertNoExecution(h.counters, "expired finalization never executes");

  const tick = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(tick.statusCode, 403, JSON.stringify(tick.body));
  assert.equal(tick.body.code, "overrun_ack_expired");
  assert.equal(tick.body.ran, false);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
  assertNoExecution(h.counters, "expired prepared acknowledgement cannot be claimed");
  const replay = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.sign() });
  assert.equal(replay.statusCode, 403, JSON.stringify(replay.body));
  assert.equal(replay.body.code, "overrun_ack_expired");
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
});

test("M467-09 concurrent retries of a prepared confirmation finalize once and allow exactly one claim", async () => {
  const db = createSqliteAckClaimsDatabase();
  let crashed = false;
  const h = await makeAckHarness({
    db,
    wrapAckStore(store) {
      const realPrepare = store.prepareAcknowledgementConfirmation;
      store.prepareAcknowledgementConfirmation = async confirmation => {
        const result = await realPrepare(confirmation);
        if (!crashed) {
          crashed = true;
          throw new Error("synthetic crash after prepare");
        }
        return result;
      };
    }
  });
  const body = h.sign();
  const first = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(first.statusCode, 503);
  assert.equal(rowCount(db, CONFIRMATION_TABLE), 1);
  const retries = await Promise.all([
    h.ackRequest({ headers: ownerSchedulerHeaders, body }),
    h.ackRequest({ headers: ownerSchedulerHeaders, body }),
    h.ackRequest({ headers: ownerSchedulerHeaders, body })
  ]);
  assert.equal(retries.filter(result => result.statusCode === 200 && result.body.confirmed === true).length, 1, JSON.stringify(retries.map(r => [r.statusCode, r.body.code])));
  assert.equal(retries.filter(result => result.statusCode === 409).length, 2);
  assert.equal(rowCount(db, CONFIRMATION_TABLE), 1);
  assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "confirmed");
  assert.equal(h.auditEvents.filter(entry => entry.outcome === "prepared").length, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + CONTROL_EVENTS + " WHERE outcome = 'prepared'").get().n, 1);
  const ticks = await Promise.all(Array.from({ length: 10 }, () => h.request({ headers: schedulerHeaders, body: {} })));
  assert.equal(ticks.filter(result => result.statusCode === 200 && result.body.ran === true).length, 1);
  assert.equal(h.counters.runOnceCalls, 1);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 1);
});

test("M467-10 migration 0038 schema enforces confirmation state and audit binding columns", async () => {
  const sql = readFileSync(path.join(ROOT, "migrations", "0038_ax_scheduler_overrun_ack_confirmations.sql"), "utf8");
  const statements = sql
    .split("\n")
    .filter(line => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map(statement => statement.trim())
    .filter(Boolean);
  assert.equal(statements.length, 2, "one table and one index");
  for (const statement of statements) {
    assert.match(statement, /^CREATE (?:UNIQUE )?(?:TABLE|INDEX) IF NOT EXISTS /);
    assert.doesNotMatch(statement, /\b(?:ALTER|DROP|INSERT|UPDATE|DELETE|REPLACE|ATTACH|VACUUM)\b/i);
  }
  const db = createSqliteAckClaimsDatabase();
  assert.deepEqual(db.prepare("PRAGMA table_info(" + CONFIRMATION_TABLE + ")").all().map(column => column.name), [...ACK_CONFIRMATION_COLUMNS]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(CONFIRMATION_TABLE).n, 1);
  const audit = auditFor({ ackKey: "a".repeat(64) });
  assert.throws(() => db.prepare(
    "INSERT INTO " + CONFIRMATION_TABLE + " (nonce, ack_key, statement_hash, state, audit_event_id, audit_dedupe_key, audit_event, audit_actor, audit_subject, audit_detail, audit_outcome, prepared_at) " +
    "VALUES (?, ?, ?, 'unknown', ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("abcdef0123456789", "a".repeat(64), "b".repeat(64), audit.eventId, audit.dedupeKey, audit.event, audit.actor, audit.subject, audit.detail, audit.outcome, "2026-12-27T12:00:00.000Z"), /CHECK/i);
  db.prepare(
    "INSERT INTO " + CONFIRMATION_TABLE + " (nonce, ack_key, statement_hash, state, audit_event_id, audit_dedupe_key, audit_event, audit_actor, audit_subject, audit_detail, audit_outcome, prepared_at) " +
    "VALUES (?, ?, ?, 'prepared', ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("abcdef0123456789", "a".repeat(64), "b".repeat(64), audit.eventId, audit.dedupeKey, audit.event, audit.actor, audit.subject, audit.detail, audit.outcome, "2026-12-27T12:00:00.000Z");
  assert.throws(() => db.prepare(
    "INSERT INTO " + CONFIRMATION_TABLE + " (nonce, ack_key, statement_hash, state, audit_event_id, audit_dedupe_key, audit_event, audit_actor, audit_subject, audit_detail, audit_outcome, prepared_at) " +
    "VALUES (?, ?, ?, 'prepared', ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("fedcba9876543210", "a".repeat(64), "b".repeat(64), "ctl_other0000000000000000", audit.dedupeKey, audit.event, audit.actor, audit.subject, audit.detail, audit.outcome, "2026-12-27T12:00:00.000Z"), /UNIQUE/i);
  assert.equal(db.prepare("PRAGMA index_list(" + CONFIRMATION_TABLE + ")").all().some(index => index.name === "habitat_ax_scheduler_overrun_ack_confirmations_confirmed_at"), true);
  db.exec(CONTROL_EVENT_TABLE_SQL);
  assert.deepEqual(BASELINE_PRE, { tables: 93, indexes: 115 });
  assert.deepEqual(BASELINE_POST, { tables: 94, indexes: 116 });
  const preObjects = [];
  for (const name of ["habitat_ax_tick_runs", "habitat_ax_acceptance_claims", "habitat_ax_tick_run_capabilities", SCHEDULER_ACK_TABLE, SCHEDULER_ACK_CLAIM_TABLE]) {
    preObjects.push({ type: "table", name });
  }
  for (const name of [
    "habitat_ax_tick_runs_lane_started", "habitat_ax_tick_runs_lane_outcome_started", "habitat_ax_acceptance_claims_mission",
    "habitat_ax_tick_run_capabilities_updated", "habitat_ax_scheduler_overrun_ack_ack_key",
    "habitat_ax_scheduler_overrun_ack_previous_run", "habitat_ax_scheduler_overrun_ack_expires",
    "habitat_ax_scheduler_overrun_ack_claims_token", "habitat_ax_scheduler_overrun_ack_claims_previous_run",
    "habitat_ax_scheduler_overrun_ack_claims_claimed_at"
  ]) preObjects.push({ type: "index", name });
  for (let i = 0; preObjects.filter(item => item.type === "table").length < 93; i += 1) preObjects.push({ type: "table", name: "table_filler_" + i });
  for (let i = 0; preObjects.filter(item => item.type === "index").length < 115; i += 1) preObjects.push({ type: "index", name: "index_filler_" + i });
  const postObjects = [...preObjects, { type: "table", name: ACK_CONFIRMATION_TABLE }, { type: "index", name: "habitat_ax_scheduler_overrun_ack_confirmations_confirmed_at" }];
  const columns = ACK_CONFIRMATION_COLUMNS.map(name => ({ name, type: "TEXT" }));
  assert.equal(evaluate0038Preflight({ mode: "pre", objects: preObjects }).ok, true);
  assert.equal(evaluate0038Preflight({ mode: "post", objects: postObjects, columns }).ok, true);
  assert.equal(evaluate0038Preflight({ mode: "post", objects: postObjects, columns: columns.slice(0, -1) }).code, "confirmation_columns_mismatch");
  db.close();
});
