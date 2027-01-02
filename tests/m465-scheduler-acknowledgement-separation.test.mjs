import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ACK_OPERATION,
  ACK_TTL_MS,
  acknowledgementFields,
  acknowledgementStatement,
  buildAcknowledgementProof,
  validateClaimedAcknowledgement
} from "../ax-scheduler-overrun-ack.mjs";
import {
  SCHEDULER_ACK_CLAIM_INDEXES,
  SCHEDULER_ACK_CLAIM_TABLE,
  SCHEDULER_ACK_TABLE,
  createSchedulerOverrunAckRepository
} from "../d1-scheduler-overrun-ack-repository.mjs";
import {
  CONFIRMATION,
  evaluateStagingGate
} from "../scripts/staging-d1-0037-gate.mjs";
import {
  ACK_CLAIM_COLUMNS,
  ACK_CLAIM_INDEXES,
  ACK_CLAIM_TABLE,
  BASELINE_POST,
  BASELINE_PRE,
  evaluate0037Preflight,
  runStaging0037Preflight
} from "../scripts/staging-preflight-0037.mjs";
import { runStagingMigration } from "../scripts/staging-migrate.mjs";
import {
  schedulerAckClaimRollbackStatements,
  schedulerAckRollbackStatements
} from "../scripts/migration-rollback-check.mjs";
import {
  ACK_ROUTE,
  OTHER_OWNER_ID,
  OTHER_OWNER_TOKEN,
  ROOT,
  SCHEDULER_TOKEN,
  TEST_OWNER_ATTESTATION_KEY,
  TEST_OWNER_ID,
  createSqliteAckClaimsDatabase,
  createSqliteAckDatabase,
  makeAckHarness,
  makeTestOwnerVerifier,
  overrunFacts,
  ownerHeaders,
  ownerSchedulerHeaders,
  schedulerHeaders,
  sqliteQuery
} from "./helpers/m441-ack-fixture.mjs";

const MIGRATION_0037 = "0037_ax_scheduler_overrun_ack_claims.sql";
const ACCOUNT = "e43f2644d05e76ecbcf537d67480d607";
const STAGING = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
const PRODUCTION = "3a906029-bc64-4e2a-b648-163e34a2d502";
const TOKEN = "m465-fake-d1-token-not-a-credential";

function rowCount(db, table) {
  return db.prepare("SELECT COUNT(*) AS n FROM " + table).get().n;
}

function claimRows(db) {
  return db.prepare("SELECT * FROM " + SCHEDULER_ACK_CLAIM_TABLE).all();
}

function assertAckOnlyNoExecution(counters, label) {
  assert.deepEqual(
    {
      providerResolutions: counters.providerResolutions,
      lockAcquisitions: counters.lockAcquisitions,
      ledgerBegins: counters.ledgerBegins,
      runOnceCalls: counters.runOnceCalls,
      claimCalls: counters.claimCalls
    },
    { providerResolutions: 0, lockAcquisitions: 0, ledgerBegins: 0, runOnceCalls: 0, claimCalls: 0 },
    label
  );
}

test("SEP-01 acknowledgement-only route persists and audits with zero scheduler executions, locks or ledger starts", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db });
  const body = h.sign();
  const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: { ...body, trigger: "owner:spoof" } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.acknowledged, true);
  assert.equal(res.body.ran, false);
  assert.equal(res.body.code, "overrun_ack_acknowledged");
  assertAckOnlyNoExecution(h.counters, "acknowledgement-only request never resolves or starts the scheduler");
  assert.equal(h.counters.storeCalls, 1);
  assert.equal(h.counters.confirmCalls, 1);
  assert.equal(h.counters.auditCalls, 2);
  assert.equal(h.counters.deviceVerifications, 1);
  assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 1, "acknowledgement is persisted durably");
  assert.equal(rowCount(db, "habitat_ax_scheduler_overrun_ack_confirmations"), 1, "confirmation is persisted durably");
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0, "acknowledgement does not claim itself");
  const [attemptAudit, audit] = h.auditEvents;
  assert.equal(attemptAudit.event, "scheduler.duration_exceeded_acknowledgement_attempted");
  assert.equal(attemptAudit.outcome, "attempted");
  assert.equal(audit.event, "scheduler.duration_exceeded_acknowledgement_confirmation_prepared");
  assert.equal(audit.outcome, "prepared");
  assert.equal(audit.actor, "owner:" + TEST_OWNER_ID);
  assert.match(audit.detail, /no scheduler execution/);
  assert.match(audit.detail, /ackKey=[0-9a-f]{64}/);
  assert.equal(audit.detail.includes(body.attestation.mac), false, "audit detail never contains the MAC");
  const [row] = db.prepare("SELECT * FROM " + SCHEDULER_ACK_TABLE).all();
  assert.equal(row.nonce, body.attestation.nonce);
  assert.equal(row.owner_device_id, TEST_OWNER_ID);
  assert.equal(row.operation, ACK_OPERATION);
  assert.equal(row.max_tick_duration_ms, 60_000);
  const text = JSON.stringify(res.body);
  assert.equal(text.includes(body.attestation.mac), false, "response never echoes the MAC");
  assert.equal(text.includes(body.attestation.statement), false);
});

test("SEP-02 a later authorized tick atomically claims the acknowledgement exactly once and executes once", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db });
  const body = h.sign();
  const ack = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(ack.statusCode, 200, JSON.stringify(ack.body));
  assert.equal(h.counters.runOnceCalls, 0);

  const tick = await h.request({ headers: schedulerHeaders, body: { trigger: "cron" } });
  assert.equal(tick.statusCode, 200, JSON.stringify(tick.body));
  assert.equal(tick.body.ok, true);
  assert.equal(tick.body.ran, true);
  assert.equal(h.counters.claimCalls, 1, "the tick claimed the acknowledgement once");
  assert.equal(h.counters.providerResolutions, 1, "scheduler resolves only on the tick path");
  assert.equal(h.counters.lockAcquisitions, 1);
  assert.equal(h.counters.ledgerBegins, 1);
  assert.equal(h.counters.runOnceCalls, 1);
  assert.equal(h.counters.auditCalls, 3, "attempt audit, prepared-confirmation audit and tick execution audit");
  assert.equal(claimRows(db).length, 1, "one durable claim row exists");
  const [claim] = claimRows(db);
  assert.equal(claim.nonce, body.attestation.nonce);
  assert.equal(claim.ack_key, h.auditEvents[0].detail.match(/ackKey=([0-9a-f]{64})/)[1]);
  assert.equal(claim.claimed_by, "scheduler:tick");
  assert.equal(claim.operation, ACK_OPERATION);
  assert.equal(claim.owner_device_id, TEST_OWNER_ID);
  assert.equal("mac" in claim, false);
  const tickAudit = h.auditEvents.find(entry => entry.outcome === "allowed");
  assert.ok(tickAudit, "execution audit was recorded");
  assert.equal(tickAudit.event, "scheduler.duration_exceeded_acknowledged");
  assert.match(tickAudit.detail, /claimToken=/);
  assert.equal(tickAudit.detail.includes(body.attestation.mac), false);

  const replay = await h.request({ headers: schedulerHeaders, body: { trigger: "cron" } });
  assert.equal(replay.statusCode, 409, JSON.stringify(replay.body));
  assert.equal(replay.body.ok, false);
  assert.equal(replay.body.ran, false);
  assert.equal(replay.body.code, "overrun_ack_replayed");
  assert.equal(h.counters.runOnceCalls, 1, "a second tick cannot execute on the spent acknowledgement");
  assert.equal(h.counters.lockAcquisitions, 1);
  assert.equal(h.counters.ledgerBegins, 1);
  assert.equal(h.counters.providerResolutions, 1, "a replayed claim refuses before scheduler resolution");
  assert.equal(claimRows(db).length, 1, "still exactly one claim");
});

test("SEP-03 a tick that carries acknowledgeOverrun is refused before any dependency or side effect", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db });
  const body = h.sign();
  const res = await h.request({
    headers: ownerSchedulerHeaders,
    body: { acknowledgeOverrun: true, attestation: body.attestation, trigger: "owner-ack" }
  });
  assert.equal(res.statusCode, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, "overrun_ack_route_required");
  assert.equal(res.body.ran, false);
  assert.equal(h.counters.providerResolutions, 0);
  assert.equal(h.counters.deviceVerifications, 0);
  assert.equal(h.counters.auditCalls, 0);
  assert.equal(h.counters.storeCalls, 0);
  assert.equal(h.counters.claimCalls, 0);
  assert.equal(h.counters.lockAcquisitions, 0);
  assert.equal(h.counters.ledgerBegins, 0);
  assert.equal(h.counters.runOnceCalls, 0);
  assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 0);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
});

test("SEP-04 replay of the acknowledgement proof on the acknowledgement route is refused", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db });
  const body = h.sign();
  const first = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(first.statusCode, 200);
  const second = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(second.statusCode, 409);
  assert.equal(second.body.code, "overrun_ack_replayed");
  assert.equal(second.body.acknowledged, false);
  assert.equal(second.body.ran, false);
  assert.equal(h.counters.storeCalls, 2);
  assert.equal(h.counters.storeReplay, 1);
  assertAckOnlyNoExecution(h.counters, "replay never starts the scheduler");
  assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 1);
});

test("SEP-05 concurrent acknowledgement proofs of the same overrun persist once and a tick executes at most once", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db });
  const body = h.sign();
  const results = await Promise.all([
    h.ackRequest({ headers: ownerSchedulerHeaders, body }),
    h.ackRequest({ headers: ownerSchedulerHeaders, body })
  ]);
  assert.deepEqual(results.map(result => result.statusCode).sort((a, b) => a - b), [200, 409]);
  assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 1);
  assertAckOnlyNoExecution(h.counters, "concurrent acknowledgements never execute");

  const tickResults = await Promise.all(Array.from({ length: 10 }, () =>
    h.request({ headers: schedulerHeaders, body: { trigger: "cron" } })
  ));
  const ok = tickResults.filter(result => result.statusCode === 200 && result.body.ok === true);
  assert.equal(ok.length, 1, "exactly one concurrent tick claims and executes");
  assert.equal(tickResults.filter(result => result.statusCode === 409).length, 9);
  assert.equal(h.counters.runOnceCalls, 1);
  assert.equal(h.counters.claimCalls, 10);
  assert.equal(h.counters.providerResolutions, 1);
  assert.equal(h.counters.lockAcquisitions, 1);
  assert.equal(h.counters.ledgerBegins, 1);
  assert.equal(claimRows(db).length, 1);
});

test("SEP-06 expired attestation is refused on the acknowledgement route with no persistence", async () => {
  const baseNow = Date.now();
  const verifier = makeTestOwnerVerifier({ now: () => baseNow });
  const facts = overrunFacts({
    runId: "tick_previous_overrun",
    startedAt: new Date(baseNow - 120_000).toISOString(),
    finishedAt: new Date(baseNow - 30_000).toISOString()
  });
  const statement = acknowledgementStatement({
    previousRunId: facts.previousRunId,
    previousStartedAt: facts.previousStartedAt,
    previousFinishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    ownerDeviceId: TEST_OWNER_ID
  });
  const signed = verifier.sign(acknowledgementFields({ previousRunId: facts.previousRunId, statement }));
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({
    db,
    ownerVerifier: verifier,
    routeNow: () => baseNow + ACK_TTL_MS + 1_000,
    overrunTimes: { startedAt: facts.previousStartedAt, finishedAt: facts.previousFinishedAt }
  });
  const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: { attestation: signed.attestation } });
  assert.equal(res.statusCode, 403, JSON.stringify(res.body));
  assert.equal(res.body.code, "overrun_ack_expired");
  assertAckOnlyNoExecution(h.counters, "expired acknowledgement never executes");
  assert.equal(h.counters.storeCalls, 0);
  assert.equal(h.counters.auditCalls, 0);
  assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 0);
});

test("SEP-07 a persisted acknowledgement expired at tick time cannot be claimed", async () => {
  const db = createSqliteAckClaimsDatabase();
  const baseNow = Date.parse("2026-12-27T12:00:00.000Z");
  const overrunTimes = {
    startedAt: new Date(baseNow - 120_000).toISOString(),
    finishedAt: new Date(baseNow - 30_000).toISOString()
  };
  const verifier = makeTestOwnerVerifier({ now: () => baseNow });
  const h = await makeAckHarness({ db, ownerVerifier: verifier, routeNow: () => baseNow, overrunTimes });
  const body = h.sign();
  const ack = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(ack.statusCode, 200, JSON.stringify(ack.body));
  h.setNow(() => baseNow + ACK_TTL_MS + 1_000);
  const tick = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(tick.statusCode, 403, JSON.stringify(tick.body));
  assert.equal(tick.body.code, "overrun_ack_expired");
  assert.equal(tick.body.ran, false);
  assert.equal(h.counters.providerResolutions, 0);
  assert.equal(h.counters.lockAcquisitions, 0);
  assert.equal(h.counters.ledgerBegins, 0);
  assert.equal(h.counters.runOnceCalls, 0);
  assert.equal(claimRows(db).length, 0);
});

test("SEP-08 stale overrun facts are refused at acknowledgement and at claim time", async () => {
  const db = createSqliteAckClaimsDatabase();
  const oldTimes = {
    startedAt: new Date(Date.now() - 240_000).toISOString(),
    finishedAt: new Date(Date.now() - 150_000).toISOString()
  };
  const oldHarness = await makeAckHarness({ overrunRunId: "tick_old", overrunTimes: oldTimes });
  const oldBody = oldHarness.sign();
  const newTimes = {
    startedAt: new Date(Date.now() - 120_000).toISOString(),
    finishedAt: new Date(Date.now() - 10_000).toISOString()
  };
  const h = await makeAckHarness({ db, overrunRunId: "tick_new", overrunTimes: newTimes });
  const staleAck = await h.ackRequest({ headers: ownerSchedulerHeaders, body: oldBody });
  assert.equal(staleAck.statusCode, 403, JSON.stringify(staleAck.body));
  assert.ok(["overrun_ack_invalid", "overrun_ack_binding_mismatch"].includes(staleAck.body.code), staleAck.body.code);
  assert.equal(h.counters.storeCalls, 0, "stale signed proof is refused before persistence");
  assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 0);

  // Acknowledge a real overrun, then move the scheduler's fresh facts before the tick.
  const ackBody = h.sign();
  const ack = await h.ackRequest({ headers: ownerSchedulerHeaders, body: ackBody });
  assert.equal(ack.statusCode, 200, JSON.stringify(ack.body));
  const freshTimes = {
    startedAt: new Date(Date.now() - 180_000).toISOString(),
    finishedAt: new Date(Date.now() - 30_000).toISOString()
  };
  const freshStatus = {
    ok: true,
    maxTickDurationMs: 60_000,
    lastRun: { runId: "tick_changed", startedAt: freshTimes.startedAt, finishedAt: freshTimes.finishedAt, outcome: "ok" }
  };
  h.setFactsProvider(() => freshStatus);
  const tick = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(tick.statusCode, 409, JSON.stringify(tick.body));
  assert.equal(tick.body.code, "overrun_ack_binding_mismatch");
  assert.equal(tick.body.ran, false);
  assert.equal(h.counters.providerResolutions, 0);
  assert.equal(h.counters.lockAcquisitions, 0);
  assert.equal(h.counters.ledgerBegins, 0);
  assert.equal(h.counters.runOnceCalls, 0);
  assert.equal(claimRows(db).length, 0);
});

test("SEP-09 wrong owner, invalid signature and command token are refused before persistence or execution", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db });
  const body = h.sign();

  const nonOwner = await h.ackRequest({
    headers: { ...schedulerHeaders, "x-owner-device-id": OTHER_OWNER_ID, "x-owner-device-token": OTHER_OWNER_TOKEN },
    body
  });
  assert.equal(nonOwner.statusCode, 401, JSON.stringify(nonOwner.body));
  assert.ok(["owner_invalid", "not_owner"].includes(nonOwner.body.code), nonOwner.body.code);
  assert.equal(h.counters.storeCalls, 0);
  assert.equal(h.counters.auditCalls, 0);

  const wrongBinding = h.signFor(h.initialFacts, OTHER_OWNER_ID);
  const bound = await h.ackRequest({ headers: ownerSchedulerHeaders, body: wrongBinding });
  assert.equal(bound.statusCode, 403, JSON.stringify(bound.body));
  assert.ok(["overrun_ack_invalid", "overrun_ack_binding_mismatch"].includes(bound.body.code), bound.body.code);
  assert.equal(h.counters.storeCalls, 0);

  const forged = structuredClone(body);
  forged.attestation.mac = "0".repeat(64);
  const badMac = await h.ackRequest({ headers: ownerSchedulerHeaders, body: forged });
  assert.equal(badMac.statusCode, 403, JSON.stringify(badMac.body));
  assert.equal(badMac.body.code, "overrun_ack_invalid");
  assert.equal(h.counters.storeCalls, 0);

  const commandToken = await h.ackRequest({
    headers: { authorization: "Bearer " + "m441-command-secret", ...ownerHeaders },
    body
  });
  assert.equal(commandToken.statusCode, 403, JSON.stringify(commandToken.body));
  assert.equal(commandToken.body.code, "command_token_cannot_approve");
  assert.equal(h.counters.deviceVerifications, 3, "command token is rejected before device verification");
  assertAckOnlyNoExecution(h.counters, "refused acknowledgements never execute");
  assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 0);
  assert.equal(rowCount(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
});

test("SEP-10 audit failure on the acknowledgement route is fail-closed with no persistence or execution", async () => {
  for (const auditMode of ["missing", "false", "nonboolean", "throw", "reject"]) {
    const db = createSqliteAckClaimsDatabase();
    const h = await makeAckHarness({ db, auditMode });
    const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.sign() });
    assert.equal(res.statusCode, 500, auditMode + " " + JSON.stringify(res.body));
    assert.equal(res.body.code, "overrun_ack_audit_failed", auditMode);
    assert.equal(res.body.acknowledged, false);
    assert.equal(res.body.ran, false);
    assert.equal(h.counters.storeCalls, 0, auditMode + " persists nothing");
    assertAckOnlyNoExecution(h.counters, auditMode + " audit refusal never executes");
    assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 0, auditMode);
  }
});

test("SEP-11 audit failure after claim blocks execution and leaves the claim spent", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db });
  const acked = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.sign() });
  assert.equal(acked.statusCode, 200, JSON.stringify(acked.body));
  h.setAuditMode("throw");
  const tick = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(tick.statusCode, 500, JSON.stringify(tick.body));
  assert.equal(tick.body.code, "overrun_ack_audit_failed");
  assert.equal(tick.body.ran, false);
  assert.equal(h.counters.providerResolutions, 1);
  assert.equal(h.counters.lockAcquisitions, 0, "audit failure refuses before lock");
  assert.equal(h.counters.ledgerBegins, 0, "audit failure refuses before ledger");
  assert.equal(h.counters.runOnceCalls, 0, "audit failure refuses before work");
  assert.equal(claimRows(db).length, 1, "the claim remains spent, not reopened");

  const retry = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(retry.statusCode, 409, JSON.stringify(retry.body));
  assert.equal(retry.body.code, "overrun_ack_replayed");
  assert.equal(h.counters.runOnceCalls, 0);
  assert.equal(claimRows(db).length, 1);
});

test("SEP-12 database failure on acknowledgement or claim fails closed without execution", async () => {
  for (const storeMode of ["missing", "throw", "malformed", "unavailable"]) {
    const h = await makeAckHarness({ storeMode });
    const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.sign() });
    assert.equal(res.statusCode, 503, storeMode + " " + JSON.stringify(res.body));
    assert.equal(res.body.code, "overrun_ack_replay_unavailable", storeMode);
    assert.equal(res.body.acknowledged, false);
    assertAckOnlyNoExecution(h.counters, storeMode + " ack store failure never executes");
  }

  for (const storeMode of ["missing", "throw", "malformed", "unavailable"]) {
    const h = await makeAckHarness({ storeMode });
    const res = await h.request({ headers: schedulerHeaders, body: {} });
    assert.equal(res.statusCode, 503, storeMode + " " + JSON.stringify(res.body));
    assert.equal(res.body.code, "overrun_ack_claim_unavailable", storeMode);
    assert.equal(res.body.ran, false);
    assert.equal(h.counters.providerResolutions, 0);
    assert.equal(h.counters.lockAcquisitions, 0);
    assert.equal(h.counters.ledgerBegins, 0);
    assert.equal(h.counters.runOnceCalls, 0);
  }

  const db = createSqliteAckClaimsDatabase();
  const repo = createSchedulerOverrunAckRepository({ query: async () => { throw new Error("d1 down"); } });
  assert.deepEqual(await repo.verifySchema(), { ok: false, code: "overrun_ack_replay_unavailable" });
  assert.equal((await repo.verifyClaimSchema()).ok, false);
  const failedClaim = await repo.claimAcknowledgement({
    previousRunId: "run",
    previousStartedAt: new Date(Date.now() - 120_000).toISOString(),
    previousFinishedAt: new Date(Date.now() - 30_000).toISOString(),
    maxTickDurationMs: 60_000,
    allowedOwnerDeviceIds: [TEST_OWNER_ID],
    claimToken: "claim-token",
    claimRunId: "claim-run",
    claimedBy: "scheduler:tick",
    nowMs: Date.now()
  });
  assert.deepEqual(failedClaim, { ok: false, code: "overrun_ack_claim_unavailable" });
  const noQuery = createSchedulerOverrunAckRepository();
  assert.equal((await noQuery.claimAcknowledgement({})).code, "overrun_ack_claim_unavailable");
  assert.equal((await noQuery.beginAcknowledgement({})).code, "overrun_ack_replay_unavailable");
  assert.equal((await noQuery.confirmAcknowledgement({})).code, "overrun_ack_confirmation_unavailable");
  assert.deepEqual(await repo.verifyConfirmationSchema(), { ok: false, code: "overrun_ack_confirmation_unavailable" });
  assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 0);
});

test("SEP-13 claim validation rejects unclaimed, tampered, stale and expired claims", () => {
  const now = Date.parse("2026-12-27T12:00:00.000Z");
  const facts = overrunFacts({
    runId: "run_over",
    startedAt: new Date(now - 120_000).toISOString(),
    finishedAt: new Date(now - 30_000).toISOString()
  });
  const statement = acknowledgementStatement({
    previousRunId: facts.previousRunId,
    previousStartedAt: facts.previousStartedAt,
    previousFinishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    ownerDeviceId: TEST_OWNER_ID
  });
  const proof = buildAcknowledgementProof({
    keyId: "owner-1",
    nonce: "abcdef0123456789",
    ownerDeviceId: TEST_OWNER_ID,
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ACK_TTL_MS).toISOString(),
    statement
  });
  const fresh = {
    previousRunId: facts.previousRunId,
    previousStartedAt: facts.previousStartedAt,
    previousFinishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    nowMs: now
  };
  const claimed = {
    ...proof,
    operation: ACK_OPERATION,
    previousRunId: facts.previousRunId,
    previousStartedAt: facts.previousStartedAt,
    previousFinishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    claimToken: "claim-token-1",
    claimRunId: "claim-run-1",
    claimedBy: "scheduler:tick",
    claimedAt: new Date(now).toISOString()
  };
  assert.equal(validateClaimedAcknowledgement(claimed, fresh).ok, true);
  assert.equal(validateClaimedAcknowledgement(null, fresh).code, "overrun_ack_claim_required");
  assert.equal(validateClaimedAcknowledgement({ ...claimed, claimToken: "" }, fresh).code, "overrun_ack_claim_invalid");
  assert.equal(validateClaimedAcknowledgement({ ...claimed, operation: "other" }, fresh).code, "overrun_ack_claim_invalid");
  assert.equal(validateClaimedAcknowledgement({ ...claimed, claimedAt: "bad" }, fresh).code, "overrun_ack_claim_invalid_time");
  assert.equal(validateClaimedAcknowledgement(claimed, { ...fresh, previousRunId: "run_other" }).code, "overrun_ack_binding_mismatch");
  assert.equal(validateClaimedAcknowledgement(claimed, { ...fresh, maxTickDurationMs: 50_000 }).code, "overrun_ack_binding_mismatch");
  assert.equal(validateClaimedAcknowledgement({ ...claimed, ownerDeviceId: OTHER_OWNER_ID }, fresh).code, "overrun_ack_binding_mismatch");
  assert.equal(validateClaimedAcknowledgement(claimed, { ...fresh, nowMs: now + ACK_TTL_MS + 1 }).code, "overrun_ack_expired");
});

test("MIG-0037-01 migration is additive, idempotent and enforced by SQLite", async () => {
  const sql = readFileSync(path.join(ROOT, "migrations", MIGRATION_0037), "utf8");
  const statements = sql
    .split("\n")
    .filter(line => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map(statement => statement.trim())
    .filter(Boolean);
  assert.equal(statements.length, 4, "one table and three indexes");
  for (const statement of statements) {
    assert.match(statement, /^CREATE (?:UNIQUE )?(?:TABLE|INDEX) IF NOT EXISTS /);
    assert.doesNotMatch(statement, /\b(?:ALTER|DROP|INSERT|UPDATE|DELETE|REPLACE|ATTACH|VACUUM)\b/i);
  }
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(path.join(ROOT, "migrations", "0036_ax_scheduler_overrun_ack_nonces.sql"), "utf8"));
  db.exec(sql);
  const columns = db.prepare("PRAGMA table_info(" + ACK_CLAIM_TABLE + ")").all();
  assert.deepEqual(columns.map(column => column.name), [...ACK_CLAIM_COLUMNS]);
  assert.equal(columns.length, 17);
  assert.equal(columns.find(column => column.name === "nonce").pk, 1);
  const objects = db.prepare("SELECT type, name FROM sqlite_master WHERE name LIKE 'habitat_ax_scheduler_overrun_ack%' ORDER BY type, name").all();
  assert.deepEqual(objects.filter(item => item.type === "table").map(item => item.name).sort(), [SCHEDULER_ACK_TABLE, ACK_CLAIM_TABLE].sort());
  assert.deepEqual(objects.filter(item => item.type === "index").map(item => item.name).sort(), [
    "habitat_ax_scheduler_overrun_ack_ack_key",
    "habitat_ax_scheduler_overrun_ack_previous_run",
    "habitat_ax_scheduler_overrun_ack_expires",
    ...ACK_CLAIM_INDEXES
  ].sort());
  db.exec(sql);
  assert.equal(rowCount(db, ACK_CLAIM_TABLE), 0, "re-applying CREATE IF NOT EXISTS is harmless");

  const insert = db.prepare(
    "INSERT INTO " + ACK_CLAIM_TABLE + " (" + ACK_CLAIM_COLUMNS.join(", ") + ") VALUES (" +
    ACK_CLAIM_COLUMNS.map(() => "?").join(", ") + ")"
  );
  const valid = [
    "abcdef0123456789", "a".repeat(64), "owner-1", TEST_OWNER_ID, ACK_OPERATION,
    "run-1", "2026-12-27T11:58:00.000Z", "2026-12-27T11:59:30.000Z", 60000,
    "b".repeat(64), "2026-12-27T12:00:00.000Z", "2026-12-27T12:05:00.000Z",
    "2026-12-27T12:00:01.000Z", "claim-token-1", "claim-run-1", "scheduler:tick", "2026-12-27T12:00:02.000Z"
  ];
  assert.doesNotThrow(() => insert.run(...valid));
  assert.throws(() => insert.run(...valid), /UNIQUE|PRIMARY KEY/i);
  assert.throws(() => insert.run("abcdef012345678a", ...valid.slice(1, 4), "other.operation", ...valid.slice(5)), /CHECK constraint/i);
  assert.throws(() => insert.run("abcdef012345678b", ...valid.slice(1, 8), 0, ...valid.slice(9)), /CHECK constraint/i);
  assert.throws(() => insert.run("abcdef012345678c", ...valid.slice(1, 13), "claim-token-1", ...valid.slice(14)), /UNIQUE/i);
  assert.equal(rowCount(db, ACK_CLAIM_TABLE), 1);

  const repo = createSchedulerOverrunAckRepository({ query: sqliteQuery(db), now: () => "2026-12-27T12:00:02.000Z" });
  assert.deepEqual(await repo.verifyClaimSchema(), { ok: true, table: ACK_CLAIM_TABLE, indexes: [...SCHEDULER_ACK_CLAIM_INDEXES] });
  assert.equal("releaseAcknowledgement" in repo, false);
  assert.equal("deleteAcknowledgement" in repo, false);
  assert.equal("releaseClaim" in repo, false);
  assert.equal(Object.isFrozen(repo), true);
});

test("MIG-0037-02 rollback drops only 0037 objects, leaves 0036 intact, and is repeatable", () => {
  const statements = schedulerAckClaimRollbackStatements();
  assert.deepEqual(statements, [
    "DROP INDEX IF EXISTS habitat_ax_scheduler_overrun_ack_claims_token",
    "DROP INDEX IF EXISTS habitat_ax_scheduler_overrun_ack_claims_previous_run",
    "DROP INDEX IF EXISTS habitat_ax_scheduler_overrun_ack_claims_claimed_at",
    "DROP TABLE IF EXISTS habitat_ax_scheduler_overrun_ack_claims"
  ]);
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE unrelated_keep_me (id INTEGER PRIMARY KEY)");
  db.exec(readFileSync(path.join(ROOT, "migrations", "0036_ax_scheduler_overrun_ack_nonces.sql"), "utf8"));
  db.exec(readFileSync(path.join(ROOT, "migrations", MIGRATION_0037), "utf8"));
  for (const statement of statements) db.exec(statement);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?").get(ACK_CLAIM_TABLE).n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?").get(SCHEDULER_ACK_TABLE).n, 1);
  for (const statement of statements) assert.doesNotThrow(() => db.exec(statement), "rollback is repeatable");
  for (const statement of schedulerAckRollbackStatements()) db.exec(statement);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?").get(SCHEDULER_ACK_TABLE).n, 0);
  db.close();
});

test("MIG-0037-03 owner-only staging gate requires owner dispatch, exact phrase and distinct target", () => {
  const valid = {
    ACTOR: "OwnerName",
    OWNER: "ownername",
    CONFIRM: CONFIRMATION,
    TARGET: STAGING,
    PRODUCTION,
    ACCOUNT,
    TOKEN
  };
  assert.equal(CONFIRMATION, "apply-0037-staging");
  assert.deepEqual(evaluateStagingGate(valid), { ok: true, execute: true, code: "authorized", reasons: [] });
  assert.deepEqual(evaluateStagingGate({ ...valid, ACTOR: "someone-else" }), { ok: false, execute: false, code: "owner_dispatch_required", reasons: ["owner_dispatch_required"] });
  assert.deepEqual(evaluateStagingGate({ ...valid, CONFIRM: "apply-0036-staging" }), { ok: true, execute: false, code: "confirmation_required", reasons: [] });
  assert.deepEqual(evaluateStagingGate({ ...valid, CONFIRM: "apply-0037-staging " }), { ok: true, execute: false, code: "confirmation_required", reasons: [] });
  assert.deepEqual(evaluateStagingGate({ ...valid, CONFIRM: "APPLY-0037-STAGING" }), { ok: true, execute: false, code: "confirmation_required", reasons: [] });
  assert.equal(evaluateStagingGate({ ...valid, TARGET: PRODUCTION }).code, "staging_target_equals_production");
  assert.equal(evaluateStagingGate({ ...valid, TARGET: "bad" }).code, "staging_database_id_missing_or_malformed");
  assert.equal(evaluateStagingGate({ ...valid, PRODUCTION: "" }).code, "production_database_id_missing_or_malformed");
  assert.equal(evaluateStagingGate({ ...valid, ACCOUNT: "short" }).code, "cloudflare_account_id_missing_or_malformed");
  assert.equal(evaluateStagingGate({ ...valid, TOKEN: "" }).code, "d1_api_token_missing");
  assert.equal(JSON.stringify(evaluateStagingGate(valid)).includes(TOKEN), false);
});

test("MIG-0037-04 preflight accepts exact pre/post schemas, rejects drift, and stays read-only", async () => {
  const priorTables = [
    { type: "table", name: "habitat_ax_tick_runs" },
    { type: "table", name: "habitat_ax_acceptance_claims" },
    { type: "table", name: "habitat_ax_tick_run_capabilities" },
    { type: "table", name: SCHEDULER_ACK_TABLE }
  ];
  const priorIndexes = [
    "habitat_ax_tick_runs_lane_started",
    "habitat_ax_tick_runs_lane_outcome_started",
    "habitat_ax_acceptance_claims_mission",
    "habitat_ax_tick_run_capabilities_updated",
    "habitat_ax_scheduler_overrun_ack_ack_key",
    "habitat_ax_scheduler_overrun_ack_previous_run",
    "habitat_ax_scheduler_overrun_ack_expires"
  ].map(name => ({ type: "index", name }));
  const preObjects = () => {
    const objects = [...priorTables, ...priorIndexes];
    for (let i = objects.filter(o => o.type === "table").length; i < BASELINE_PRE.tables; i += 1) {
      objects.push({ type: "table", name: "habitat_m465_filler_table_" + i });
    }
    for (let i = objects.filter(o => o.type === "index").length; i < BASELINE_PRE.indexes; i += 1) {
      objects.push({ type: "index", name: "habitat_m465_filler_index_" + i });
    }
    return objects;
  };
  const postObjects = () => [
    ...preObjects(),
    { type: "table", name: ACK_CLAIM_TABLE },
    ...ACK_CLAIM_INDEXES.map(name => ({ type: "index", name }))
  ];
  const postColumns = () => ACK_CLAIM_COLUMNS.map((name, index) => ({
    name,
    type: index === 8 ? "INTEGER" : "TEXT"
  }));

  const pre = evaluate0037Preflight({ mode: "pre", objects: preObjects() });
  assert.equal(pre.ok, true, JSON.stringify(pre));
  assert.deepEqual(pre.counts, { tables: 92, indexes: 112, objects: 204 });
  assert.equal(pre.claim.tablePresent, false);
  const post = evaluate0037Preflight({ mode: "post", objects: postObjects(), columns: postColumns() });
  assert.equal(post.ok, true, JSON.stringify(post));
  assert.deepEqual(post.counts, { tables: 93, indexes: 115, objects: 208 });
  assert.equal(post.expected.tables, BASELINE_POST.tables);
  assert.equal(post.claim.tablePresent, true);
  assert.equal(post.claim.columnsPresent, true);

  const preWithClaim = [...preObjects(), { type: "table", name: ACK_CLAIM_TABLE }, ...ACK_CLAIM_INDEXES.map(name => ({ type: "index", name }))];
  assert.equal(evaluate0037Preflight({ mode: "pre", objects: preWithClaim }).code, "claim_schema_already_present");
  const missingPrior = preObjects().filter(item => !(item.type === "table" && item.name === SCHEDULER_ACK_TABLE));
  assert.equal(evaluate0037Preflight({ mode: "pre", objects: missingPrior }).code, "required_schema_missing");
  const missingIndex = postObjects().filter(item => !(item.type === "index" && item.name === ACK_CLAIM_INDEXES[0]));
  missingIndex.push({ type: "index", name: "habitat_m465_replacement_index" });
  assert.equal(evaluate0037Preflight({ mode: "post", objects: missingIndex, columns: postColumns() }).code, "claim_indexes_missing");
  assert.equal(evaluate0037Preflight({ mode: "post", objects: postObjects(), columns: postColumns().slice(1) }).code, "claim_columns_mismatch");
  assert.equal(evaluate0037Preflight({ mode: "post", objects: postObjects(), columns: [] }).code, "claim_columns_mismatch");
  assert.equal(evaluate0037Preflight({ mode: "other", objects: preObjects() }).code, "mode_not_allowed");
  assert.equal(evaluate0037Preflight({ mode: "pre", objects: "bad" }).code, "schema_malformed");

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
  const report = await runStaging0037Preflight({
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

test("MIG-0037-05 workflow is manual-only, owner-gated, fixed to 0037 and limited to staging branch", () => {
  const workflow = readFileSync(path.join(ROOT, ".github", "workflows", "staging-d1-0037-overrun-ack-claims.yml"), "utf8");
  assert.match(workflow, /^name: Staging D1 migration 0037 only/m);
  assert.match(workflow, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^\s+push:/m);
  assert.doesNotMatch(workflow, /^\s+schedule:/m);
  assert.doesNotMatch(workflow, /^\s+pull_request:/m);
  assert.match(workflow, /^permissions:\n  contents: read$/m);
  assert.match(workflow, /^concurrency:\n  group: habitat-staging-d1-operations\n  cancel-in-progress: false$/m);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/staging\/integration'/);
  assert.match(workflow, /node scripts\/staging-d1-0037-gate\.mjs/);
  assert.match(workflow, /SCOPE_FROM: "0037"/);
  assert.match(workflow, /SCOPE_EXPECT: "0037_ax_scheduler_overrun_ack_claims\.sql"/);
  assert.match(workflow, /node scripts\/staging-preflight-0037\.mjs --mode pre/);
  assert.match(workflow, /STAGING_MIGRATE_FROM: "0037"/);
  assert.match(workflow, /STAGING_MIGRATE_EXPECT: "0037_ax_scheduler_overrun_ack_claims\.sql"/);
  assert.match(workflow, /\.applied == \["0037_ax_scheduler_overrun_ack_claims\.sql"\]/);
  assert.match(workflow, /node scripts\/staging-preflight-0037\.mjs --mode post/);
  assert.match(workflow, /actions\/upload-artifact@v4/);
  assert.doesNotMatch(workflow, /0034_|0035_|0036_/);
  assert.doesNotMatch(workflow, /wrangler|render deploy|npx convex/i);
  assert.equal(workflow.includes("HABITAT_STAGING_D1_DATABASE_ID"), true);
  assert.equal(workflow.includes("secrets.HABITAT_D1_API_TOKEN"), true);
});

test("MIG-0037-06 staging migrate applies only 0037 under its exact scope and refuses unstated or mismatched scopes", async () => {
  const env = () => ({
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    HABITAT_D1_API_TOKEN: TOKEN,
    STAGING_D1_DATABASE_ID: STAGING,
    PRODUCTION_D1_DATABASE_ID: PRODUCTION
  });
  let fetchCalls = 0;
  const neverFetch = async () => { fetchCalls += 1; throw new Error("must not be called"); };
  for (const item of [
    { env: { ...env(), STAGING_MIGRATE_FROM: "0037" }, pattern: /STAGING_MIGRATE_EXPECT=0037_ax_scheduler_overrun_ack_claims\.sql/ },
    { env: { ...env(), STAGING_MIGRATE_FROM: "0037", STAGING_MIGRATE_EXPECT: "0036_ax_scheduler_overrun_ack_nonces.sql" }, pattern: /not the authorised/ },
    { env: { ...env(), STAGING_MIGRATE_FROM: "0037", STAGING_MIGRATE_EXPECT: "0037_ax_scheduler_overrun_ack_claims.sql,0038_extra.sql" }, pattern: /not the authorised/ }
  ]) {
    const report = await runStagingMigration({ env: item.env, fetchImpl: neverFetch, rootDir: ROOT });
    assert.equal(report.ok, false, JSON.stringify(report));
    assert.equal(report.code, "scope_violation");
    assert.match(report.error, item.pattern);
  }
  assert.equal(fetchCalls, 0, "scope refusals make no network request");

  // Real local SQLite migration check: 0036 then 0037 are additive and idempotent.
  const db = createSqliteAckDatabase();
  assert.doesNotThrow(() => db.exec(readFileSync(path.join(ROOT, "migrations", MIGRATION_0037), "utf8")));
  assert.equal(rowCount(db, SCHEDULER_ACK_TABLE), 0);
  assert.equal(rowCount(db, ACK_CLAIM_TABLE), 0);
  assert.ok(readFileSync(path.join(ROOT, "migrations", MIGRATION_0037), "utf8").includes("CREATE TABLE IF NOT EXISTS " + ACK_CLAIM_TABLE));

  // A simulated 0037-only run applies exactly one file when 0036 is present and production is distinct.
  const objects = new Set();
  const tables = [
    "habitat_ax_tick_runs", "habitat_ax_acceptance_claims", "habitat_ax_tick_run_capabilities",
    "habitat_ax_scheduler_overrun_ack_nonces", "habitat_ax_scheduler_overrun_ack_claims",
    ...Object.keys({})
  ];
  // Build a schema satisfying the migration preflight using the same simulator shape as staging-migrate tests.
  const { EXPECTED_TABLES, EXPECTED_INDEXES } = await import("../scripts/staging-migrate.mjs");
  const { P1_TABLES } = await import("../scripts/migration-rollback-check.mjs");
  for (const name of [...P1_TABLES, ...EXPECTED_TABLES]) objects.add("table:" + name);
  for (const name of EXPECTED_INDEXES) objects.add("index:" + name);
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
    env: { ...env(), STAGING_MIGRATE_FROM: "0037", STAGING_MIGRATE_EXPECT: MIGRATION_0037 },
    fetchImpl,
    rootDir: ROOT
  });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.fromMigration, "0037");
  assert.deepEqual(report.applied, [MIGRATION_0037]);
  assert.deepEqual(report.missingTables, []);
  assert.deepEqual(report.missingIndexes, []);
  const ddl = calls.filter(call => call.method === "POST" && /CREATE (?:UNIQUE )?INDEX|CREATE TABLE/i.test(call.sql || ""));
  assert.equal(ddl.length, 1, "only the 0037 migration batch is applied");
});
