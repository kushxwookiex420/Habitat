import test from "node:test";
import assert from "node:assert/strict";
import {
  ACK_CONFIRMATION_AUDIT_EVENT,
  ACK_CONFIRMATION_AUDIT_OUTCOME,
  ACK_OPERATION,
  ACK_TTL_MS,
  acknowledgementAuditDedupeKey,
  controlEventIdFor
} from "../ax-scheduler-overrun-ack.mjs";
import {
  SCHEDULER_ACK_CLAIM_TABLE,
  SCHEDULER_ACK_CONFIRMATION_TABLE,
  createSchedulerOverrunAckRepository
} from "../d1-scheduler-overrun-ack-repository.mjs";
import {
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

function auditFor(proof, detail = "m468 durable prepared-confirmation audit") {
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

function preparedAuditRows(db) {
  return db.prepare(
    "SELECT event, outcome, detail FROM " + CONTROL_EVENTS + " WHERE event = ? AND outcome = ?"
  ).all(ACK_CONFIRMATION_AUDIT_EVENT, ACK_CONFIRMATION_AUDIT_OUTCOME);
}

test("M468-01 finalization database failure after durable audit keeps the audit labeled prepared and recovers idempotently", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db });
  const body = h.sign();
  db.exec(
    "CREATE TRIGGER m468_fail_confirm BEFORE UPDATE ON " + CONFIRMATION_TABLE +
    " WHEN NEW.state = 'confirmed' BEGIN SELECT RAISE(ABORT, 'synthetic finalization database failure'); END"
  );
  const failed = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(failed.statusCode, 503, JSON.stringify(failed.body));
  assert.equal(failed.body.code, "overrun_ack_confirmation_unavailable");
  assert.equal(failed.body.acknowledged, false);
  assert.equal(failed.body.confirmed, false);
  assert.equal(failed.body.ran, false);
  assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "prepared");
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
  const durableAudit = preparedAuditRows(db);
  assert.equal(durableAudit.length, 1, "the prepared-confirmation audit is durable before finalization");
  assert.match(durableAudit[0].detail, /not yet confirmed/);
  assert.match(durableAudit[0].detail, /finalization pending/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + CONTROL_EVENTS + " WHERE outcome = 'acknowledged'").get().n, 0, "a failed finalization never leaves a completed-acknowledgement audit");
  assertNoExecution(h.counters, "failed finalization never executes");

  const tick = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(tick.statusCode, 409, JSON.stringify(tick.body));
  assert.equal(tick.body.code, "overrun_ack_confirmation_required");
  assert.equal(tick.body.ran, false);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
  assertNoExecution(h.counters, "prepared row with durable audit cannot execute before finalization");

  db.exec("DROP TRIGGER m468_fail_confirm");
  const retry = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(retry.statusCode, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.confirmed, true);
  assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "confirmed");
  assert.equal(preparedAuditRows(db).length, 1, "retry dedupes the prepared-confirmation audit");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + CONTROL_EVENTS + " WHERE outcome = 'acknowledged'").get().n, 0);
  const finalTick = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(finalTick.statusCode, 200, JSON.stringify(finalTick.body));
  assert.equal(h.counters.runOnceCalls, 1);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 1);
  const replay = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(replay.statusCode, 409);
  assert.equal(replay.body.code, "overrun_ack_replayed");
});

test("M468-02 expiry after the audit is durable but before finalization refuses confirmation and claim", async () => {
  const baseNow = Date.parse("2026-12-27T12:00:00.000Z");
  const verifier = makeTestOwnerVerifier({ now: () => baseNow });
  let clockCalls = 0;
  const routeNow = () => {
    clockCalls += 1;
    return clockCalls <= 2 ? baseNow : baseNow + ACK_TTL_MS + 1_001;
  };
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({
    db,
    ownerVerifier: verifier,
    routeNow,
    overrunTimes: {
      startedAt: new Date(baseNow - 120_000).toISOString(),
      finishedAt: new Date(baseNow - 30_000).toISOString()
    }
  });
  const body = h.sign();
  const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(res.statusCode, 403, JSON.stringify(res.body));
  assert.equal(res.body.code, "overrun_ack_expired");
  assert.equal(res.body.acknowledged, false);
  assert.equal(res.body.confirmed, false);
  assert.equal(res.body.ran, false);
  assert.equal(h.counters.prepareCalls, 1);
  assert.equal(h.counters.confirmCalls, 1, "finalization was attempted after the durable audit");
  assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "prepared");
  assert.equal(preparedAuditRows(db).length, 1, "prepared-confirmation audit became durable before expiry refused finalization");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + CONTROL_EVENTS + " WHERE outcome = 'acknowledged'").get().n, 0);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
  assertNoExecution(h.counters, "expired finalization never executes");

  const tick = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(tick.statusCode, 403, JSON.stringify(tick.body));
  assert.equal(tick.body.code, "overrun_ack_expired");
  assert.equal(tick.body.ran, false);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
  assertNoExecution(h.counters, "expired prepared acknowledgement cannot be claimed");

  const replay = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(replay.statusCode, 403, JSON.stringify(replay.body));
  assert.equal(replay.body.code, "overrun_ack_expired");
  assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "prepared");
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
  assertNoExecution(h.counters, "expired replay never executes");
});

test("M468-03 finalization and claim require the exact audit subject and detail, not only event identity", async () => {
  const db = createSqliteAckClaimsDatabase();
  const repo = createSchedulerOverrunAckRepository({ query: sqliteQuery(db) });
  const now = Date.parse("2026-12-27T12:00:00.000Z");
  const facts = overrunFacts({
    runId: "run_m468_binding",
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
  assert.equal((await repo.beginAcknowledgement(record)).ok, true);
  assert.equal((await repo.prepareAcknowledgementConfirmation({
    nonce: proof.nonce,
    ackKey: proof.ackKey,
    statementHash: proof.statementHash,
    preparedAt,
    audit
  })).ok, true);
  insertAuditRow(db, audit, preparedAt);
  const confirmation = {
    nonce: proof.nonce,
    ackKey: proof.ackKey,
    statementHash: proof.statementHash,
    confirmedAt: new Date(now + 500).toISOString()
  };
  const claim = {
    previousRunId: facts.previousRunId,
    previousStartedAt: facts.previousStartedAt,
    previousFinishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    allowedOwnerDeviceIds: [TEST_OWNER_ID],
    claimToken: "claim-m468-binding",
    claimRunId: "claim-m468-run",
    claimedBy: "scheduler:tick",
    claimedAt: new Date(now + 1_000).toISOString(),
    nowMs: now + 1_000
  };

  db.prepare("UPDATE " + CONTROL_EVENTS + " SET subject = ? WHERE dedupe_key = ?").run("other-subject", audit.dedupeKey);
  assert.deepEqual(await repo.confirmAcknowledgement(confirmation), { ok: false, code: "overrun_ack_confirmation_unavailable" });
  assert.deepEqual(await repo.claimAcknowledgement(claim), { ok: false, code: "overrun_ack_confirmation_required" });
  assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "prepared");

  db.prepare("UPDATE " + CONTROL_EVENTS + " SET subject = ?, detail = ? WHERE dedupe_key = ?").run(audit.subject, "different audit detail", audit.dedupeKey);
  assert.deepEqual(await repo.confirmAcknowledgement(confirmation), { ok: false, code: "overrun_ack_confirmation_unavailable" });
  assert.deepEqual(await repo.claimAcknowledgement(claim), { ok: false, code: "overrun_ack_confirmation_required" });
  assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "prepared");

  db.prepare("UPDATE " + CONTROL_EVENTS + " SET detail = ? WHERE dedupe_key = ?").run(audit.detail, audit.dedupeKey);
  assert.deepEqual(await repo.confirmAcknowledgement(confirmation), {
    ok: true,
    nonce: proof.nonce,
    ackKey: proof.ackKey,
    statementHash: proof.statementHash,
    confirmedAt: confirmation.confirmedAt,
    state: "confirmed"
  });
  const claimed = await repo.claimAcknowledgement(claim);
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  assert.equal(claimed.acknowledgement.nonce, proof.nonce);
  assert.deepEqual(await repo.claimAcknowledgement({ ...claim, claimToken: "claim-m468-binding-2", claimRunId: "claim-m468-run-2" }), { ok: false, code: "overrun_ack_replayed" });
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 1);
  db.close();
});

test("M468-04 claim selects a confirmed exact row when a newer nonce for the same facts is only prepared", async () => {
  const db = createSqliteAckClaimsDatabase();
  const repo = createSchedulerOverrunAckRepository({ query: sqliteQuery(db) });
  const now = Date.parse("2026-12-27T12:00:00.000Z");
  const facts = overrunFacts({
    runId: "run_m468_multi_nonce",
    startedAt: new Date(now - 120_000).toISOString(),
    finishedAt: new Date(now - 30_000).toISOString()
  });
  const olderProof = buildProofForRun({
    runId: facts.previousRunId,
    startedAt: facts.previousStartedAt,
    finishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    nowMs: now
  });
  const newerProof = buildProofForRun({
    runId: facts.previousRunId,
    startedAt: facts.previousStartedAt,
    finishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    nowMs: now
  });
  assert.notEqual(olderProof.nonce, newerProof.nonce);
  const olderAt = new Date(now).toISOString();
  const newerAt = new Date(now + 1_000).toISOString();
  assert.equal((await repo.beginAcknowledgement(makeRecord(facts, olderProof, olderAt))).ok, true);
  assert.equal((await repo.beginAcknowledgement(makeRecord(facts, newerProof, newerAt))).ok, true);

  const olderAudit = auditFor(olderProof, "m468 older confirmed exact audit");
  assert.equal((await repo.prepareAcknowledgementConfirmation({
    nonce: olderProof.nonce,
    ackKey: olderProof.ackKey,
    statementHash: olderProof.statementHash,
    preparedAt: olderAt,
    audit: olderAudit
  })).ok, true);
  insertAuditRow(db, olderAudit, olderAt);
  const olderConfirmed = await repo.confirmAcknowledgement({
    nonce: olderProof.nonce,
    ackKey: olderProof.ackKey,
    statementHash: olderProof.statementHash,
    confirmedAt: new Date(now + 500).toISOString()
  });
  assert.equal(olderConfirmed.ok, true, JSON.stringify(olderConfirmed));

  const newerAudit = auditFor(newerProof, "m468 newer prepared audit");
  assert.equal((await repo.prepareAcknowledgementConfirmation({
    nonce: newerProof.nonce,
    ackKey: newerProof.ackKey,
    statementHash: newerProof.statementHash,
    preparedAt: newerAt,
    audit: newerAudit
  })).ok, true);
  assert.equal(rowCount(db, CONTROL_EVENTS), 1, "the newer prepared row has no durable audit and is not confirmed");

  const claimed = await repo.claimAcknowledgement({
    previousRunId: facts.previousRunId,
    previousStartedAt: facts.previousStartedAt,
    previousFinishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    allowedOwnerDeviceIds: [TEST_OWNER_ID],
    claimToken: "claim-m468-multi",
    claimRunId: "claim-m468-multi-run",
    claimedBy: "scheduler:tick",
    claimedAt: new Date(now + 2_000).toISOString(),
    nowMs: now + 2_000
  });
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  assert.equal(claimed.acknowledgement.nonce, olderProof.nonce, "the confirmed exact row is claimed, not the newer unconfirmed row");
  assert.equal(claimed.acknowledgement.ackKey, olderProof.ackKey);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 1);
  const newerState = db.prepare("SELECT state FROM " + CONFIRMATION_TABLE + " WHERE nonce = ?").get(newerProof.nonce);
  assert.equal(newerState.state, "prepared");
  assert.deepEqual(await repo.claimAcknowledgement({
    previousRunId: facts.previousRunId,
    previousStartedAt: facts.previousStartedAt,
    previousFinishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    allowedOwnerDeviceIds: [TEST_OWNER_ID],
    claimToken: "claim-m468-multi-2",
    claimRunId: "claim-m468-multi-run-2",
    claimedBy: "scheduler:tick",
    claimedAt: new Date(now + 3_000).toISOString(),
    nowMs: now + 3_000
  }), { ok: false, code: "overrun_ack_replayed" });
  db.close();
});
