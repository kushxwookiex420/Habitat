import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ACK_CONFIRMATION_AUDIT_EVENT,
  ACK_CONFIRMATION_AUDIT_OUTCOME,
  ACK_OPERATION,
  ACK_TTL_MS,
  acknowledgementAuditDedupeKey,
  acknowledgementStatement,
  buildAcknowledgementProof,
  controlEventIdFor
} from "../ax-scheduler-overrun-ack.mjs";
import {
  SCHEDULER_ACK_CLAIM_TABLE,
  SCHEDULER_ACK_CONFIRMATION_INDEXES,
  SCHEDULER_ACK_CONFIRMATION_TABLE,
  SCHEDULER_ACK_TABLE,
  createSchedulerOverrunAckRepository
} from "../d1-scheduler-overrun-ack-repository.mjs";
import { CONFIRMATION, evaluateStagingGate } from "../scripts/staging-d1-0038-gate.mjs";
import {
  ACK_CONFIRMATION_COLUMNS,
  ACK_CONFIRMATION_INDEXES,
  ACK_CONFIRMATION_TABLE,
  BASELINE_POST,
  BASELINE_PRE,
  PRIOR_REQUIRED_INDEXES,
  PRIOR_REQUIRED_TABLES,
  evaluate0038Preflight,
  runStaging0038Preflight
} from "../scripts/staging-preflight-0038.mjs";
import {
  schedulerAckClaimRollbackStatements,
  schedulerAckConfirmationRollbackStatements,
  schedulerAckRollbackStatements
} from "../scripts/migration-rollback-check.mjs";
import { runStagingMigration } from "../scripts/staging-migrate.mjs";
import {
  OTHER_OWNER_ID,
  ROOT,
  TEST_OWNER_ID,
  applyClaimsMigration,
  buildProofForRun,
  createSqliteAckClaimsDatabase,
  createSqliteAckDatabase,
  makeAckHarness,
  makeTestOwnerVerifier,
  overrunFacts,
  ownerSchedulerHeaders,
  schedulerHeaders,
  sqliteQuery
} from "./helpers/m441-ack-fixture.mjs";

const CONFIRMATION_TABLE = SCHEDULER_ACK_CONFIRMATION_TABLE;
const CONFIRMATION_INDEXES = SCHEDULER_ACK_CONFIRMATION_INDEXES;
const MIGRATION_0038 = "0038_ax_scheduler_overrun_ack_confirmations.sql";
const ACCOUNT = "e43f2644d05e76ecbcf537d67480d607";
const STAGING = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
const PRODUCTION = "3a906029-bc64-4e2a-b648-163e34a2d502";
const TOKEN = "m466-fake-d1-token-not-a-credential";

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

test("M466-01 state transitions are attempted audit -> pending persist -> prepared-confirmation audit -> confirmation -> tick exactly once", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db });
  const body = h.sign();
  const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.acknowledged, true);
  assert.equal(res.body.confirmed, true);
  assert.equal(res.body.ran, false);
  assert.equal(typeof res.body.confirmedAt, "string");
  assert.deepEqual(outcomes(h), ["attempted", "prepared"]);
  assert.equal(h.auditEvents[0].event, "scheduler.duration_exceeded_acknowledgement_attempted");
  assert.equal(h.auditEvents[1].event, ACK_CONFIRMATION_AUDIT_EVENT);
  assert.equal(h.auditEvents[1].outcome, ACK_CONFIRMATION_AUDIT_OUTCOME);
  assert.equal(h.counters.storeCalls, 1);
  assert.equal(h.counters.confirmCalls, 1);
  assert.equal(h.counters.auditCalls, 2);
  assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 1);
  assert.equal(rowCount(db, CONFIRMATION_TABLE), 1);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
  const [nonceRow] = db.prepare("SELECT * FROM " + SCHEDULER_ACK_TABLE).all();
  const [confirmation] = db.prepare("SELECT * FROM " + CONFIRMATION_TABLE).all();
  assert.equal(confirmation.nonce, nonceRow.nonce);
  assert.equal(confirmation.ack_key, nonceRow.ack_key);
  assert.equal(confirmation.statement_hash, nonceRow.statement_hash);
  assert.equal(confirmation.confirmed_at, res.body.confirmedAt);
  assertNoExecution(h.counters, "acknowledgement route never executes");

  const tick = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(tick.statusCode, 200, JSON.stringify(tick.body));
  assert.equal(tick.body.ran, true);
  assert.equal(h.counters.runOnceCalls, 1);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 1);
  assert.deepEqual(h.auditEvents.map(entry => entry.outcome), ["attempted", "prepared", "allowed"]);
});

test("M466-02 attempt audit failure persists nothing and records no prepared-confirmation audit", async () => {
  for (const auditMode of ["missing", "false", "nonboolean", "throw", "reject"]) {
    const db = createSqliteAckClaimsDatabase();
    const h = await makeAckHarness({ db, auditMode });
    const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.sign() });
    assert.equal(res.statusCode, 500, auditMode);
    assert.equal(res.body.code, "overrun_ack_audit_failed", auditMode);
    assert.equal(res.body.acknowledged, false, auditMode);
    assert.equal(res.body.confirmed, false, auditMode);
    assert.equal(res.body.ran, false, auditMode);
    assert.equal(h.counters.storeCalls, 0, auditMode + " has no pending persistence");
    assert.equal(h.counters.confirmCalls, 0, auditMode + " has no confirmation persistence");
    assert.equal(h.auditEvents.some(entry => entry.outcome === "prepared"), false, auditMode + " records no prepared-confirmation audit");
    assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 0, auditMode);
    assert.equal(rowCount(db, CONFIRMATION_TABLE), 0, auditMode);
    assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0, auditMode);
    assertNoExecution(h.counters, auditMode + " executes nothing");
    const tick = await h.request({ headers: schedulerHeaders, body: {} });
    assert.equal(tick.statusCode, 409, auditMode + " tick remains refused");
    assert.equal(tick.body.ran, false, auditMode);
    assertNoExecution(h.counters, auditMode + " tick executes nothing");
  }
});

test("M466-03 pending persistence failure records only the attempt audit and leaves no executable acknowledgement", async () => {
  for (const storeMode of ["missing", "throw", "malformed", "unavailable", "begin-throw", "begin-fail"]) {
    const db = createSqliteAckClaimsDatabase();
    const h = await makeAckHarness({ db, storeMode });
    const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.sign() });
    assert.equal(res.statusCode, 503, storeMode + " " + JSON.stringify(res.body));
    assert.equal(res.body.code, "overrun_ack_replay_unavailable", storeMode);
    assert.equal(res.body.acknowledged, false, storeMode);
    assert.equal(res.body.confirmed, false, storeMode);
    assert.equal(res.body.ran, false, storeMode);
    assert.equal(h.auditEvents.some(entry => entry.outcome === "prepared"), false, storeMode + " records no prepared-confirmation audit");
    assert.deepEqual(outcomes(h), auditModeExpected(storeMode), storeMode);
    assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 0, storeMode);
    assert.equal(rowCount(db, CONFIRMATION_TABLE), 0, storeMode);
    assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0, storeMode);
    assertNoExecution(h.counters, storeMode + " ack route executes nothing");
    const tick = await h.request({ headers: schedulerHeaders, body: {} });
    assert.equal(tick.body.ran, false, storeMode);
    assert.equal(h.counters.runOnceCalls, 0, storeMode);
    assert.equal(h.counters.lockAcquisitions, 0, storeMode);
    assert.equal(h.counters.ledgerBegins, 0, storeMode);
  }
});

function auditModeExpected(storeMode) {
  return storeMode === "missing" || storeMode === "throw" || storeMode === "malformed" || storeMode === "unavailable" || storeMode === "begin-throw" || storeMode === "begin-fail"
    ? ["attempted"]
    : [];
}

test("M466-04 replay after confirmation is refused with no second prepared-confirmation audit and still one claim maximum", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db });
  const body = h.sign();
  const first = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(first.statusCode, 200);
  const second = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(second.statusCode, 409, JSON.stringify(second.body));
  assert.equal(second.body.code, "overrun_ack_replayed");
  assert.equal(second.body.acknowledged, false);
  assert.equal(second.body.confirmed, false);
  assert.equal(second.body.ran, false);
  assert.deepEqual(outcomes(h), ["attempted", "prepared", "attempted"]);
  assert.equal(h.auditEvents.filter(entry => entry.outcome === "prepared").length, 1);
  assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 1);
  assert.equal(rowCount(db, CONFIRMATION_TABLE), 1);
  assert.equal(h.counters.storeCalls, 2);
  assert.equal(h.counters.confirmCalls, 1);
  assert.equal(h.counters.storeReplay, 1);
  assertNoExecution(h.counters, "replay never executes");

  const tick = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(tick.statusCode, 200);
  assert.equal(tick.body.ran, true);
  const tickReplay = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(tickReplay.statusCode, 409, JSON.stringify(tickReplay.body));
  assert.equal(tickReplay.body.code, "overrun_ack_replayed");
  assert.equal(h.counters.runOnceCalls, 1);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 1);
});

test("M466-05 prepared-confirmation audit failure after prepared persistence leaves the acknowledgement non-executable until an idempotent retry succeeds", async () => {
  for (const auditMode of ["second-false", "second-reject", "second-throw", "second-nonboolean"]) {
    const db = createSqliteAckClaimsDatabase();
    const h = await makeAckHarness({ db, auditMode });
    const body = h.sign();
    const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
    assert.equal(res.statusCode, 500, auditMode + " " + JSON.stringify(res.body));
    assert.equal(res.body.code, "overrun_ack_audit_failed", auditMode);
    assert.equal(res.body.acknowledged, false, auditMode);
    assert.equal(res.body.confirmed, false, auditMode);
    assert.equal(res.body.ran, false, auditMode);
    assert.equal(h.counters.storeCalls, 1, auditMode);
    assert.equal(h.counters.prepareCalls, 1, auditMode);
    assert.equal(h.counters.confirmCalls, 0, auditMode + " never confirms without a durable prepared-confirmation audit");
    assert.equal(h.counters.auditCalls, 2, auditMode);
    assert.deepEqual(outcomes(h), ["attempted"], auditMode + " records no prepared-confirmation audit");
    assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 1, auditMode + " pending nonce stays spent");
    assert.equal(rowCount(db, CONFIRMATION_TABLE), 1, auditMode + " only a non-executable prepared row exists");
    assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "prepared");
    assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0, auditMode);
    assertNoExecution(h.counters, auditMode + " ack route executes nothing");

    const tick = await h.request({ headers: schedulerHeaders, body: {} });
    assert.equal(tick.statusCode, 409, auditMode + " " + JSON.stringify(tick.body));
    assert.equal(tick.body.code, "overrun_ack_confirmation_required", auditMode);
    assert.equal(tick.body.ran, false, auditMode);
    assertNoExecution(h.counters, auditMode + " tick cannot execute a pending acknowledgement");

    // The same signed proof resumes the exact prepared state; the audit is idempotent by dedupe key.
    const retry = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
    assert.equal(retry.statusCode, 200, auditMode + " " + JSON.stringify(retry.body));
    assert.equal(retry.body.confirmed, true, auditMode);
    assert.equal(rowCount(db, CONFIRMATION_TABLE), 1, auditMode);
    assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "confirmed", auditMode);
    assert.equal(h.auditEvents.filter(entry => entry.outcome === "prepared").length, 1, auditMode);
    const finalTick = await h.request({ headers: schedulerHeaders, body: {} });
    assert.equal(finalTick.statusCode, 200, auditMode + " " + JSON.stringify(finalTick.body));
    assert.equal(h.counters.runOnceCalls, 1, auditMode);
    assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 1, auditMode);
  }
});

test("M466-06 confirmation finalization failure leaves the acknowledgement prepared, non-executable and recoverable", async () => {
  for (const storeMode of ["confirm-fail", "confirm-throw", "confirm-malformed"]) {
    const db = createSqliteAckClaimsDatabase();
    const h = await makeAckHarness({ db, storeMode });
    const body = h.sign();
    const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
    assert.equal(res.statusCode, 503, storeMode + " " + JSON.stringify(res.body));
    assert.equal(res.body.code, "overrun_ack_confirmation_unavailable", storeMode);
    assert.equal(res.body.acknowledged, false, storeMode);
    assert.equal(res.body.confirmed, false, storeMode);
    assert.equal(res.body.ran, false, storeMode);
    assert.equal(h.counters.storeCalls, 1, storeMode);
    assert.equal(h.counters.prepareCalls, 1, storeMode);
    assert.equal(h.counters.confirmCalls, 1, storeMode);
    assert.equal(h.counters.auditCalls, 2, storeMode);
    assert.deepEqual(outcomes(h), ["attempted", "prepared"], storeMode);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_control_events WHERE event = ? AND outcome = ?").get(ACK_CONFIRMATION_AUDIT_EVENT, ACK_CONFIRMATION_AUDIT_OUTCOME).n, 1, storeMode + " durable prepared-confirmation audit");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_control_events WHERE outcome = 'acknowledged'").get().n, 0, storeMode + " no audit claims a completed acknowledgement");
    assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 1, storeMode);
    assert.equal(rowCount(db, CONFIRMATION_TABLE), 1, storeMode);
    assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "prepared", storeMode);
    assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0, storeMode);
    assertNoExecution(h.counters, storeMode + " ack route executes nothing");

    const tick = await h.request({ headers: schedulerHeaders, body: {} });
    assert.equal(tick.statusCode, 409, storeMode + " " + JSON.stringify(tick.body));
    assert.equal(tick.body.code, "overrun_ack_confirmation_required", storeMode);
    assert.equal(tick.body.ran, false, storeMode);
    assertNoExecution(h.counters, storeMode + " tick cannot execute an unconfirmed acknowledgement");

    const replay = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
    assert.equal(replay.statusCode, 503, storeMode);
    assert.equal(replay.body.code, "overrun_ack_confirmation_unavailable", storeMode);
    assert.equal(rowCount(db, CONFIRMATION_TABLE), 1, storeMode);
    assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "prepared", storeMode);
    assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0, storeMode);
    assert.equal(h.auditEvents.filter(entry => entry.outcome === "prepared").length, 1, storeMode + " only the one post-persistence audit");
    assert.equal(h.counters.runOnceCalls, 0, storeMode);
  }
});

test("M466-07 expiry between pending persistence and durable confirmation refuses confirmation and claim", async () => {
  const baseNow = Date.parse("2026-12-27T12:00:00.000Z");
  const overrunTimes = {
    startedAt: new Date(baseNow - 120_000).toISOString(),
    finishedAt: new Date(baseNow - 30_000).toISOString()
  };
  const verifier = makeTestOwnerVerifier({ now: () => baseNow });
  let clockCalls = 0;
  const routeNow = () => {
    clockCalls += 1;
    return clockCalls === 1 ? baseNow : baseNow + ACK_TTL_MS + 1_001;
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
  assert.equal(h.counters.confirmCalls, 0, "no finalization after expiry at preparation");
  assert.equal(h.counters.auditCalls, 1, "no prepared-confirmation audit when preparation is expired");
  assert.deepEqual(outcomes(h), ["attempted"]);
  assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 1);
  assert.equal(rowCount(db, CONFIRMATION_TABLE), 0);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
  assertNoExecution(h.counters, "expired-confirmation ack route executes nothing");

  const tick = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(tick.statusCode, 403, JSON.stringify(tick.body));
  assert.equal(tick.body.code, "overrun_ack_expired");
  assert.equal(tick.body.ran, false);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
  assertNoExecution(h.counters, "expired pending acknowledgement cannot be claimed");
});

test("M466-08 confirmation is bound to the exact pending nonce, ack key and statement hash; pending is not claimable", async () => {
  const db = createSqliteAckClaimsDatabase();
  const repo = createSchedulerOverrunAckRepository({ query: sqliteQuery(db) });
  const now = Date.parse("2026-12-27T12:00:00.000Z");
  const facts = overrunFacts({
    runId: "run_m466_binding",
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
  const claimRequest = (overrides = {}) => ({
    previousRunId: facts.previousRunId,
    previousStartedAt: facts.previousStartedAt,
    previousFinishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    allowedOwnerDeviceIds: [TEST_OWNER_ID],
    claimToken: "claim-m466-token",
    claimRunId: "claim-m466-run",
    claimedBy: "scheduler:tick",
    claimedAt: new Date(now + 1_000).toISOString(),
    nowMs: now + 1_000,
    ...overrides
  });
  assert.deepEqual(await repo.beginAcknowledgement(record), { ok: true, nonce: proof.nonce, ackKey: proof.ackKey, state: "pending" });
  const dedupeKey = acknowledgementAuditDedupeKey(proof.ackKey);
  const audit = {
    eventId: controlEventIdFor(dedupeKey),
    dedupeKey,
    event: ACK_CONFIRMATION_AUDIT_EVENT,
    actor: "owner:" + TEST_OWNER_ID,
    subject: "scheduler",
    detail: "m466 binding test durable confirmation prepared audit",
    outcome: ACK_CONFIRMATION_AUDIT_OUTCOME
  };
  const preparedAt = new Date(now).toISOString();
  const confirmation = {
    nonce: proof.nonce,
    ackKey: proof.ackKey,
    statementHash: proof.statementHash,
    preparedAt,
    audit
  };
  const finalConfirmation = {
    nonce: proof.nonce,
    ackKey: proof.ackKey,
    statementHash: proof.statementHash,
    confirmedAt: new Date(now + 500).toISOString()
  };
  assert.deepEqual(await repo.claimAcknowledgement(claimRequest()), { ok: false, code: "overrun_ack_confirmation_required" });
  assert.deepEqual(await repo.prepareAcknowledgementConfirmation({ ...confirmation, ackKey: "0".repeat(64) }), { ok: false, code: "overrun_ack_confirmation_unavailable" });
  assert.deepEqual(await repo.prepareAcknowledgementConfirmation({ ...confirmation, statementHash: "0".repeat(64) }), { ok: false, code: "overrun_ack_confirmation_unavailable" });
  assert.deepEqual(await repo.prepareAcknowledgementConfirmation({ ...confirmation, nonce: "abcdef0123456789" }), { ok: false, code: "overrun_ack_confirmation_unavailable" });
  const prepared = await repo.prepareAcknowledgementConfirmation(confirmation);
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  assert.equal(prepared.state, "prepared");
  assert.equal(rowCount(db, CONFIRMATION_TABLE), 1);
  assert.deepEqual(await repo.claimAcknowledgement(claimRequest()), { ok: false, code: "overrun_ack_confirmation_required" });
  // Prepared state cannot finalize without its exact durable audit row.
  assert.deepEqual(await repo.confirmAcknowledgement(finalConfirmation), { ok: false, code: "overrun_ack_confirmation_unavailable" });
  db.prepare(
    "INSERT INTO habitat_ax_control_events (event_id, event, actor, subject, detail, outcome, dedupe_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(audit.eventId, audit.event, audit.actor, audit.subject, audit.detail, audit.outcome, audit.dedupeKey, preparedAt);
  assert.deepEqual(await repo.confirmAcknowledgement({ ...finalConfirmation, ackKey: "0".repeat(64) }), { ok: false, code: "overrun_ack_confirmation_unavailable" });
  assert.deepEqual(await repo.confirmAcknowledgement({ ...finalConfirmation, statementHash: "0".repeat(64) }), { ok: false, code: "overrun_ack_confirmation_unavailable" });
  assert.deepEqual(await repo.confirmAcknowledgement({ ...finalConfirmation, nonce: "abcdef0123456789" }), { ok: false, code: "overrun_ack_confirmation_unavailable" });
  assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "prepared");

  assert.deepEqual(await repo.confirmAcknowledgement(finalConfirmation), {
    ok: true, nonce: proof.nonce, ackKey: proof.ackKey, statementHash: proof.statementHash,
    confirmedAt: finalConfirmation.confirmedAt, state: "confirmed"
  });
  assert.deepEqual(await repo.confirmAcknowledgement(finalConfirmation), { ok: false, code: "overrun_ack_replayed" });
  const claimed = await repo.claimAcknowledgement(claimRequest());
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  assert.equal(claimed.acknowledgement.nonce, proof.nonce);
  assert.equal(claimed.acknowledgement.ackKey, proof.ackKey);
  assert.equal(claimed.acknowledgement.statementHash, proof.statementHash);
  assert.equal(claimed.acknowledgement.claimToken, "claim-m466-token");
  assert.deepEqual(await repo.claimAcknowledgement(claimRequest({ claimToken: "claim-m466-token-2", claimRunId: "claim-m466-run-2" })), { ok: false, code: "overrun_ack_replayed" });
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 1);

  // Fail closed when the 0038 confirmation table is absent: pending cannot confirm or become claimable.
  const partialDb = applyClaimsMigration(createSqliteAckDatabase());
  const partial = createSchedulerOverrunAckRepository({ query: sqliteQuery(partialDb) });
  assert.deepEqual(await partial.beginAcknowledgement(record), { ok: true, nonce: proof.nonce, ackKey: proof.ackKey, state: "pending" });
  assert.deepEqual(await partial.prepareAcknowledgementConfirmation(confirmation), { ok: false, code: "overrun_ack_confirmation_unavailable" });
  assert.deepEqual(await partial.confirmAcknowledgement(finalConfirmation), { ok: false, code: "overrun_ack_confirmation_unavailable" });
  assert.deepEqual(await partial.claimAcknowledgement(claimRequest()), { ok: false, code: "overrun_ack_claim_unavailable" });
  assert.equal(await partial.verifyConfirmationSchema().then(result => result.code), "overrun_ack_confirmation_unavailable");
});

test("M466-09 concurrent identical acknowledgement requests produce exactly one confirmation and one prepared-confirmation audit", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db });
  const body = h.sign();
  const results = await Promise.all([
    h.ackRequest({ headers: ownerSchedulerHeaders, body }),
    h.ackRequest({ headers: ownerSchedulerHeaders, body })
  ]);
  assert.deepEqual(results.map(result => result.statusCode).sort((a, b) => a - b), [200, 409]);
  const refused = results.find(result => result.statusCode === 409);
  assert.equal(refused.body.code, "overrun_ack_replayed");
  assert.equal(h.auditEvents.filter(entry => entry.outcome === "prepared").length, 1);
  assert.equal(h.auditEvents.filter(entry => entry.outcome === "attempted").length, 2);
  assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 1);
  assert.equal(rowCount(db, CONFIRMATION_TABLE), 1);
  assert.ok(h.counters.confirmCalls >= 1 && h.counters.confirmCalls <= 2, "at most one confirming update per request");
  assert.equal(db.prepare("SELECT state FROM " + CONFIRMATION_TABLE).get().state, "confirmed");
  assertNoExecution(h.counters, "concurrent acknowledgement never executes");

  const ticks = await Promise.all(Array.from({ length: 10 }, () => h.request({ headers: schedulerHeaders, body: {} })));
  assert.equal(ticks.filter(result => result.statusCode === 200 && result.body.ran === true).length, 1);
  assert.equal(h.counters.runOnceCalls, 1);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 1);
});

test("M466-10 wrong owner and tampered attestation never persist, confirm or audit", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db });
  const body = h.sign();
  const wrongOwner = await h.ackRequest({
    headers: { ...schedulerHeaders, "x-owner-device-id": OTHER_OWNER_ID, "x-owner-device-token": "m441-other-device-token" },
    body
  });
  assert.equal(wrongOwner.statusCode, 401, JSON.stringify(wrongOwner.body));
  assert.equal(h.counters.storeCalls, 0);
  assert.equal(h.counters.auditCalls, 0);
  const tampered = structuredClone(body);
  tampered.attestation.mac = "0".repeat(64);
  const bad = await h.ackRequest({ headers: ownerSchedulerHeaders, body: tampered });
  assert.equal(bad.statusCode, 403, JSON.stringify(bad.body));
  assert.equal(bad.body.code, "overrun_ack_invalid");
  assert.equal(h.counters.storeCalls, 0);
  assert.equal(h.counters.auditCalls, 0);
  assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 0);
  assert.equal(rowCount(db, CONFIRMATION_TABLE), 0);
  assertNoExecution(h.counters, "refused acknowledgements never execute");
});

test("MIG-0038-01 migration is additive, idempotent and enforced by SQLite", () => {
  const sql = readFileSync(path.join(ROOT, "migrations", MIGRATION_0038), "utf8");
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
  const columns = db.prepare("PRAGMA table_info(" + ACK_CONFIRMATION_TABLE + ")").all();
  assert.deepEqual(columns.map(column => column.name), [...ACK_CONFIRMATION_COLUMNS]);
  assert.equal(columns.find(column => column.name === "nonce").pk, 1);
  const objects = db.prepare("SELECT type, name FROM sqlite_master WHERE name LIKE 'habitat_ax_scheduler_overrun_ack%' ORDER BY type, name").all();
  assert.ok(objects.some(item => item.type === "table" && item.name === ACK_CONFIRMATION_TABLE));
  assert.ok(objects.some(item => item.type === "index" && item.name === ACK_CONFIRMATION_INDEXES[0]));
  db.exec(sql);
  assert.equal(rowCount(db, CONFIRMATION_TABLE), 0, "re-applying CREATE IF NOT EXISTS is harmless");
  const insert = db.prepare(
    "INSERT INTO " + ACK_CONFIRMATION_TABLE + " (" + ACK_CONFIRMATION_COLUMNS.join(", ") + ") " +
    "VALUES (" + ACK_CONFIRMATION_COLUMNS.map(() => "?").join(", ") + ")"
  );
  const row = [
    "abcdef0123456789", "a".repeat(64), "b".repeat(64), "prepared",
    "ctl_0123456789abcdef01234567", ACK_CONFIRMATION_AUDIT_EVENT + ":" + "a".repeat(64),
    ACK_CONFIRMATION_AUDIT_EVENT, "owner:test", "scheduler", "detail", ACK_CONFIRMATION_AUDIT_OUTCOME,
    "2026-12-27T12:00:00.000Z", null, null
  ];
  insert.run(...row);
  assert.throws(() => insert.run("abcdef0123456789", "c".repeat(64), "d".repeat(64), ...row.slice(3)), /UNIQUE|PRIMARY KEY/i);
  assert.equal(rowCount(db, CONFIRMATION_TABLE), 1);
  assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 0, "0038 does not create nonce rows");
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
  db.close();
});

test("MIG-0038-02 rollback drops only 0038 after claims before nonces and is repeatable", () => {
  const statements = schedulerAckConfirmationRollbackStatements();
  assert.deepEqual(statements, [
    "DROP INDEX IF EXISTS habitat_ax_scheduler_overrun_ack_confirmations_confirmed_at",
    "DROP TABLE IF EXISTS habitat_ax_scheduler_overrun_ack_confirmations"
  ]);
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE unrelated_keep_me (id INTEGER PRIMARY KEY)");
  db.exec(readFileSync(path.join(ROOT, "migrations", "0036_ax_scheduler_overrun_ack_nonces.sql"), "utf8"));
  db.exec(readFileSync(path.join(ROOT, "migrations", "0037_ax_scheduler_overrun_ack_claims.sql"), "utf8"));
  db.exec(readFileSync(path.join(ROOT, "migrations", MIGRATION_0038), "utf8"));
  for (const statement of statements) db.exec(statement);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?").get(ACK_CONFIRMATION_TABLE).n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?").get(ACK_CONFIRMATION_INDEXES[0]).n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?").get(SCHEDULER_ACK_CLAIM_TABLE).n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?").get(SCHEDULER_ACK_TABLE).n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?").get("unrelated_keep_me").n, 1);
  for (const statement of statements) assert.doesNotThrow(() => db.exec(statement), "rollback is repeatable");
  for (const statement of schedulerAckClaimRollbackStatements()) db.exec(statement);
  for (const statement of schedulerAckRollbackStatements()) db.exec(statement);
  db.close();
});

test("MIG-0038-03 owner gate, pure preflight and read-only preflight are fixed to 0038", async () => {
  const valid = {
    ACTOR: "OwnerName",
    OWNER: "ownername",
    CONFIRM: CONFIRMATION,
    TARGET: STAGING,
    PRODUCTION,
    ACCOUNT,
    TOKEN
  };
  assert.equal(CONFIRMATION, "apply-0038-staging");
  assert.deepEqual(evaluateStagingGate(valid), { ok: true, execute: true, code: "authorized", reasons: [] });
  assert.equal(evaluateStagingGate({ ...valid, ACTOR: "someone-else" }).code, "owner_dispatch_required");
  assert.equal(evaluateStagingGate({ ...valid, CONFIRM: "apply-0037-staging" }).code, "confirmation_required");
  assert.equal(evaluateStagingGate({ ...valid, CONFIRM: "apply-0038-staging " }).execute, false);
  assert.equal(evaluateStagingGate({ ...valid, TARGET: PRODUCTION }).code, "staging_target_equals_production");
  assert.equal(JSON.stringify(evaluateStagingGate(valid)).includes(TOKEN), false);
  assert.deepEqual(BASELINE_PRE, { tables: 93, indexes: 115 });
  assert.deepEqual(BASELINE_POST, { tables: 94, indexes: 116 });

  const preObjects = () => {
    const objects = new Map();
    for (const name of PRIOR_REQUIRED_TABLES) objects.set("table:" + name, { type: "table", name });
    for (const name of PRIOR_REQUIRED_INDEXES) objects.set("index:" + name, { type: "index", name });
    for (let i = [...objects.keys()].filter(key => key.startsWith("table:")).length; i < BASELINE_PRE.tables; i += 1) {
      objects.set("table:habitat_m466_filler_table_" + i, { type: "table", name: "habitat_m466_filler_table_" + i });
    }
    for (let i = [...objects.keys()].filter(key => key.startsWith("index:")).length; i < BASELINE_PRE.indexes; i += 1) {
      objects.set("index:habitat_m466_filler_index_" + i, { type: "index", name: "habitat_m466_filler_index_" + i });
    }
    return [...objects.values()];
  };
  const postObjects = () => [
    ...preObjects(),
    { type: "table", name: ACK_CONFIRMATION_TABLE },
    ...ACK_CONFIRMATION_INDEXES.map(name => ({ type: "index", name }))
  ];
  const postColumns = () => ACK_CONFIRMATION_COLUMNS.map(name => ({ name, type: "TEXT" }));

  const pre = evaluate0038Preflight({ mode: "pre", objects: preObjects() });
  assert.equal(pre.ok, true, JSON.stringify(pre));
  assert.deepEqual(pre.counts, { tables: 93, indexes: 115, objects: 208 });
  assert.equal(pre.confirmation.tablePresent, false);
  const post = evaluate0038Preflight({ mode: "post", objects: postObjects(), columns: postColumns() });
  assert.equal(post.ok, true, JSON.stringify(post));
  assert.deepEqual(post.counts, { tables: 94, indexes: 116, objects: 210 });
  assert.equal(post.confirmation.tablePresent, true);
  assert.equal(post.confirmation.columnsPresent, true);

  const preWithConfirmation = [...preObjects(), { type: "table", name: ACK_CONFIRMATION_TABLE }, ...ACK_CONFIRMATION_INDEXES.map(name => ({ type: "index", name }))];
  assert.equal(evaluate0038Preflight({ mode: "pre", objects: preWithConfirmation }).code, "confirmation_schema_already_present");
  const missingPrior = preObjects().filter(item => !(item.type === "table" && item.name === SCHEDULER_ACK_CLAIM_TABLE));
  assert.equal(evaluate0038Preflight({ mode: "pre", objects: missingPrior }).code, "required_schema_missing");
  const missingIndex = postObjects().filter(item => !(item.type === "index" && item.name === ACK_CONFIRMATION_INDEXES[0]));
  missingIndex.push({ type: "index", name: "habitat_m466_replacement_index" });
  assert.equal(evaluate0038Preflight({ mode: "post", objects: missingIndex, columns: postColumns() }).code, "confirmation_indexes_missing");
  assert.equal(evaluate0038Preflight({ mode: "post", objects: postObjects(), columns: postColumns().slice(1) }).code, "confirmation_columns_mismatch");
  assert.equal(evaluate0038Preflight({ mode: "other", objects: preObjects() }).code, "mode_not_allowed");

  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, method: options.method || "GET", body });
    const sql = String(body?.sql || "");
    const rows = sql.includes("pragma_table_info") ? postColumns() : postObjects();
    return new Response(JSON.stringify({ success: true, result: [{ results: rows, success: true }] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };
  const report = await runStaging0038Preflight({
    env: {
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      HABITAT_D1_API_TOKEN: TOKEN,
      STAGING_D1_DATABASE_ID: STAGING,
      PRODUCTION_D1_DATABASE_ID: PRODUCTION
    },
    fetchImpl,
    mode: "post"
  });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.readOnly, true);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.method, "POST");
    assert.match(call.body.sql, /^SELECT /);
  }
  const text = JSON.stringify(report);
  for (const value of [STAGING, PRODUCTION, ACCOUNT, TOKEN]) assert.equal(text.includes(value), false);
  assert.equal(report.target.environment, "staging");
});

test("MIG-0038-04 workflow is manual-only, owner-gated, fixed to 0038 and limited to staging branch", () => {
  const workflow = readFileSync(path.join(ROOT, ".github", "workflows", "staging-d1-0038-overrun-ack-confirmations.yml"), "utf8");
  assert.match(workflow, /^name: Staging D1 migration 0038 only/m);
  assert.match(workflow, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^\s+push:/m);
  assert.doesNotMatch(workflow, /^\s+schedule:/m);
  assert.doesNotMatch(workflow, /^\s+pull_request:/m);
  assert.match(workflow, /^permissions:\n  contents: read$/m);
  assert.match(workflow, /^concurrency:\n  group: habitat-staging-d1-operations\n  cancel-in-progress: false$/m);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/staging\/integration'/);
  assert.match(workflow, /node scripts\/staging-d1-0038-gate\.mjs/);
  assert.match(workflow, /SCOPE_FROM: "0038"/);
  assert.match(workflow, /SCOPE_EXPECT: "0038_ax_scheduler_overrun_ack_confirmations\.sql"/);
  assert.match(workflow, /node scripts\/staging-preflight-0038\.mjs --mode pre/);
  assert.match(workflow, /STAGING_MIGRATE_FROM: "0038"/);
  assert.match(workflow, /STAGING_MIGRATE_EXPECT: "0038_ax_scheduler_overrun_ack_confirmations\.sql"/);
  assert.match(workflow, /\.applied == \["0038_ax_scheduler_overrun_ack_confirmations\.sql"\]/);
  assert.match(workflow, /node scripts\/staging-preflight-0038\.mjs --mode post/);
  assert.match(workflow, /actions\/upload-artifact@v4/);
  assert.doesNotMatch(workflow, /0034_|0035_|0036_|0037_/);
  assert.doesNotMatch(workflow, /wrangler|render deploy|npx convex/i);
  assert.equal(workflow.includes("HABITAT_STAGING_D1_DATABASE_ID"), true);
  assert.equal(workflow.includes("secrets.HABITAT_D1_API_TOKEN"), true);
});

test("MIG-0038-05 staging migrate applies only 0038 under its exact scope and refuses unstated or mismatched scopes", async () => {
  const env = () => ({
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    HABITAT_D1_API_TOKEN: TOKEN,
    STAGING_D1_DATABASE_ID: STAGING,
    PRODUCTION_D1_DATABASE_ID: PRODUCTION
  });
  let refusalFetchCalls = 0;
  const neverFetch = async () => { refusalFetchCalls += 1; throw new Error("must not be called"); };
  for (const item of [
    { env: { ...env(), STAGING_MIGRATE_FROM: "0038" }, pattern: /STAGING_MIGRATE_EXPECT=0038_ax_scheduler_overrun_ack_confirmations\.sql/ },
    { env: { ...env(), STAGING_MIGRATE_FROM: "0038", STAGING_MIGRATE_EXPECT: "0037_ax_scheduler_overrun_ack_claims.sql" }, pattern: /not the authorised/ },
    { env: { ...env(), STAGING_MIGRATE_FROM: "0038", STAGING_MIGRATE_EXPECT: "0038_ax_scheduler_overrun_ack_confirmations.sql,0039_extra.sql" }, pattern: /not the authorised/ }
  ]) {
    const report = await runStagingMigration({ env: item.env, fetchImpl: neverFetch, rootDir: ROOT });
    assert.equal(report.ok, false, JSON.stringify(report));
    assert.equal(report.code, "scope_violation");
    assert.match(report.error, item.pattern);
  }
  assert.equal(refusalFetchCalls, 0, "scope refusals make no network request");

  const { EXPECTED_TABLES, EXPECTED_INDEXES } = await import("../scripts/staging-migrate.mjs");
  const { P1_TABLES } = await import("../scripts/migration-rollback-check.mjs");
  const objects = new Set();
  for (const name of P1_TABLES) objects.add("table:" + name);
  for (const name of EXPECTED_TABLES) if (name !== ACK_CONFIRMATION_TABLE) objects.add("table:" + name);
  for (const name of EXPECTED_INDEXES) if (!ACK_CONFIRMATION_INDEXES.includes(name)) objects.add("index:" + name);
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    if ((options.method || "GET") === "GET") {
      calls.push({ method: "GET", url });
      return { ok: true, status: 200, json: async () => ({ success: true, result: { bookmark: "0000001a-00000000-0000-0000-0000-000000000000" } }) };
    }
    const sql = JSON.parse(options.body).sql;
    calls.push({ method: "POST", sql });
    for (const statement of sql.split(";")) {
      const table = statement.match(/CREATE TABLE IF NOT EXISTS\s+(\w+)/i);
      if (table) objects.add("table:" + table[1]);
      const index = statement.match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS\s+(\w+)/i);
      if (index) objects.add("index:" + index[1]);
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        result: [{ results: [...objects].map(entry => { const [type, name] = entry.split(":"); return { type, name }; }) }]
      })
    };
  };
  const report = await runStagingMigration({
    env: { ...env(), STAGING_MIGRATE_FROM: "0038", STAGING_MIGRATE_EXPECT: MIGRATION_0038 },
    fetchImpl,
    rootDir: ROOT
  });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.fromMigration, "0038");
  assert.deepEqual(report.applied, [MIGRATION_0038]);
  assert.deepEqual(report.missingTables, []);
  assert.deepEqual(report.missingIndexes, []);
  const ddl = calls.filter(call => call.method === "POST" && /CREATE (?:UNIQUE )?INDEX|CREATE TABLE/i.test(call.sql || ""));
  assert.equal(ddl.length, 1, "only the 0038 migration batch is applied");
});
