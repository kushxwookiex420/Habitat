import test from "node:test";
import assert from "node:assert/strict";
import {
  ACK_OPERATION,
  ACK_TTL_MS,
  ackKeyFor,
  acknowledgementAuditDedupeKey,
  acknowledgementFields,
  acknowledgementStatement,
  controlEventIdFor,
  factsFromStatus,
  sha256Hex,
  validateAcknowledgementProof
} from "../ax-scheduler-overrun-ack.mjs";
import {
  SCHEDULER_ACK_CLAIM_TABLE,
  SCHEDULER_ACK_TABLE,
  createSchedulerOverrunAckRepository
} from "../d1-scheduler-overrun-ack-repository.mjs";
import { createSchedulerCompat } from "../ax-scheduler-compat.mjs";
import {
  OTHER_OWNER_ID,
  SCHEDULER_TOKEN,
  TEST_OWNER_ID,
  buildProofForRun,
  createSqliteAckClaimsDatabase,
  createSqliteAckDatabase,
  makeAckHarness,
  overrunFacts,
  ownerHeaders,
  ownerSchedulerHeaders,
  schedulerHeaders,
  sqliteQuery
} from "./helpers/m441-ack-fixture.mjs";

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

function countRows(db, table = SCHEDULER_ACK_TABLE) {
  return db.prepare("SELECT COUNT(*) AS n FROM " + table).get().n;
}

function rowCount(db, table = SCHEDULER_ACK_TABLE) {
  return db.prepare("SELECT * FROM " + table).all();
}

function assertNoSideEffects(counters, label) {
  assert.deepEqual(
    {
      storeCalls: counters.storeCalls,
      providerResolutions: counters.providerResolutions,
      auditCalls: counters.auditCalls,
      lockAcquisitions: counters.lockAcquisitions,
      ledgerBegins: counters.ledgerBegins,
      runOnceCalls: counters.runOnceCalls,
      claimCalls: counters.claimCalls
    },
    { storeCalls: 0, providerResolutions: 0, auditCalls: 0, lockAcquisitions: 0, ledgerBegins: 0, runOnceCalls: 0, claimCalls: 0 },
    label
  );
}

test("M441-H01 facts and statement binding are strict and change with every field", () => {
  assert.deepEqual(factsFromStatus(null), { ok: false, code: "scheduler_status_unavailable" });
  assert.deepEqual(factsFromStatus({ ok: false, lastRun: null }), { ok: false, code: "scheduler_status_unavailable" });
  assert.deepEqual(factsFromStatus({ ok: true, lastRun: null, maxTickDurationMs: 60_000 }), { ok: true, overrun: false, lastRun: null });
  assert.equal(factsFromStatus({ ok: true, lastRun: { runId: "r", startedAt: new Date().toISOString(), finishedAt: null }, maxTickDurationMs: 60_000 }).overrun, false);
  assert.deepEqual(factsFromStatus({ ok: true, lastRun: null, maxTickDurationMs: 0 }), { ok: false, code: "scheduler_status_malformed" });
  assert.deepEqual(
    factsFromStatus({ ok: true, lastRun: { runId: "r", startedAt: new Date(Date.now() - 1_000).toISOString(), finishedAt: new Date(Date.now() - 2_000).toISOString() }, maxTickDurationMs: 60_000 }),
    { ok: false, code: "scheduler_status_malformed" }
  );

  const now = Date.parse("2026-12-27T12:00:00.000Z");
  const times = {
    previousRunId: "run_overrun",
    previousStartedAt: new Date(now - 120_000).toISOString(),
    previousFinishedAt: new Date(now - 30_000).toISOString(),
    maxTickDurationMs: 60_000,
    ownerDeviceId: TEST_OWNER_ID
  };
  const base = acknowledgementStatement(times);
  for (const key of Object.keys(times)) {
    const changed = { ...times };
    if (key === "maxTickDurationMs") changed.maxTickDurationMs = 50_000;
    else if (key === "previousStartedAt") changed.previousStartedAt = new Date(Date.parse(times.previousStartedAt) - 1_000).toISOString();
    else if (key === "previousFinishedAt") changed.previousFinishedAt = new Date(Date.parse(times.previousFinishedAt) + 1_000).toISOString();
    else changed[key] = times[key] + "_x";
    assert.notEqual(acknowledgementStatement(changed), base, key + " is bound into the statement");
  }
  const fields = acknowledgementFields({ previousRunId: times.previousRunId, statement: base });
  assert.equal(fields.operation, ACK_OPERATION);
  assert.equal(fields.statement, base);
  assert.equal(fields.key, "run_overrun");
  assert.equal(fields.kind, "scheduler-overrun");
  assert.equal(ackKeyFor("owner-1", "abcdef0123456789"), ackKeyFor("owner-1", "abcdef0123456789"));
  assert.notEqual(ackKeyFor("owner-1", "abcdef0123456789"), ackKeyFor("owner-1", "abcdef012345678a"));
  assert.match(sha256Hex(base), /^[a-f0-9]{64}$/);
});

test("M441-H02 proof validation rejects tamper, expiry, actor mismatch and malformed envelopes", () => {
  const now = Date.parse("2026-12-27T12:00:00.000Z");
  const facts = overrunFacts({
    runId: "run_overrun",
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
  const expected = {
    acknowledgedBy: "owner:" + TEST_OWNER_ID,
    previousRunId: facts.previousRunId,
    previousStartedAt: facts.previousStartedAt,
    previousFinishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    nowMs: now
  };
  assert.deepEqual(validateAcknowledgementProof(proof, expected), {
    ok: true,
    keyId: "owner-1",
    ownerDeviceId: TEST_OWNER_ID,
    ackKey: proof.ackKey
  });
  const code = (candidate, overrides = {}) => validateAcknowledgementProof(candidate, { ...expected, ...overrides }).code;
  assert.equal(code(null), "overrun_ack_owner_required");
  assert.equal(code(proof, { acknowledgedBy: null }), "overrun_ack_owner_required");
  assert.equal(code(proof, { acknowledgedBy: "owner:other-phone" }), "overrun_ack_binding_mismatch");
  assert.equal(code(proof, { ownerDeviceId: OTHER_OWNER_ID }), "overrun_ack_binding_mismatch");
  assert.equal(code(proof, { previousRunId: "run_changed" }), "overrun_ack_binding_mismatch");
  assert.equal(code(proof, { maxTickDurationMs: 50_000 }), "overrun_ack_binding_mismatch");
  assert.equal(code({ ...proof, ownerDeviceId: OTHER_OWNER_ID }), "overrun_ack_binding_mismatch");
  assert.equal(code({ ...proof, nonce: "bad" }), "overrun_ack_invalid_nonce");
  assert.equal(code({ ...proof, keyId: "" }), "overrun_ack_invalid");
  assert.equal(code({ ...proof, statement: proof.statement + "x" }), "overrun_ack_binding_mismatch");
  assert.equal(code({ ...proof, statementHash: "0".repeat(64) }), "overrun_ack_binding_mismatch");
  assert.equal(code({ ...proof, ackKey: "0".repeat(64) }), "overrun_ack_invalid");
  assert.equal(code({ ...proof, issuedAt: "not-a-time" }), "overrun_ack_invalid_time");
  assert.equal(code({ ...proof, expiresAt: proof.issuedAt }), "overrun_ack_expired");
  assert.equal(code({ ...proof, expiresAt: proof.issuedAt }, { nowMs: now - 1_000 }), "overrun_ack_invalid");
  assert.equal(code(proof, { nowMs: now + ACK_TTL_MS + 1 }), "overrun_ack_expired");
  assert.equal(validateAcknowledgementProof("not-an-object", expected).code, "overrun_ack_owner_required");
});

test("M441-H03 nonce repository is single-use, fail-closed and has no release path", async () => {
  const db = createSqliteAckClaimsDatabase();
  const query = sqliteQuery(db);
  const repo = createSchedulerOverrunAckRepository({ query });
  assert.deepEqual(await repo.verifySchema(), { ok: true, table: SCHEDULER_ACK_TABLE });
  assert.equal("releaseAcknowledgement" in repo, false);
  assert.equal("deleteAcknowledgement" in repo, false);
  assert.equal(Object.isFrozen(repo), true);

  const now = Date.parse("2026-12-27T12:00:00.000Z");
  const facts = overrunFacts({
    runId: "run_overrun",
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
  assert.deepEqual(await repo.beginAcknowledgement(record), { ok: true, nonce: proof.nonce, ackKey: proof.ackKey, state: "pending" });
  assert.deepEqual(await repo.beginAcknowledgement(record), { ok: false, code: "overrun_ack_replayed" });
  assert.equal(countRows(db), 1);
  assert.equal(countRows(db, "habitat_ax_scheduler_overrun_ack_confirmations"), 0, "pending acknowledgement is not confirmed yet");
  const dedupeKey = acknowledgementAuditDedupeKey(proof.ackKey);
  const audit = {
    eventId: controlEventIdFor(dedupeKey),
    dedupeKey,
    event: "scheduler.duration_exceeded_acknowledgement_confirmation_prepared",
    actor: "owner:" + TEST_OWNER_ID,
    subject: "scheduler",
    detail: "durable owner acknowledgement confirmation prepared audit",
    outcome: "prepared"
  };
  const preparedAt = new Date(now).toISOString();
  const prepared = await repo.prepareAcknowledgementConfirmation({
    nonce: proof.nonce, ackKey: proof.ackKey, statementHash: proof.statementHash,
    preparedAt, audit
  });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  assert.equal(prepared.state, "prepared");
  assert.equal(countRows(db, "habitat_ax_scheduler_overrun_ack_confirmations"), 1);
  // Prepared is not executable until the exact audit row is durable and finalization succeeds.
  assert.equal((await repo.confirmAcknowledgement({ nonce: proof.nonce, ackKey: proof.ackKey, statementHash: proof.statementHash, confirmedAt: preparedAt })).code, "overrun_ack_confirmation_unavailable");
  db.prepare(
    "INSERT INTO habitat_ax_control_events (event_id, event, actor, subject, detail, outcome, dedupe_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(audit.eventId, audit.event, audit.actor, audit.subject, audit.detail, audit.outcome, audit.dedupeKey, preparedAt);
  assert.deepEqual(await repo.confirmAcknowledgement({ nonce: proof.nonce, ackKey: proof.ackKey, statementHash: proof.statementHash, confirmedAt: new Date(now).toISOString() }), {
    ok: true, nonce: proof.nonce, ackKey: proof.ackKey, statementHash: proof.statementHash,
    confirmedAt: new Date(now).toISOString(), state: "confirmed"
  });
  assert.equal(countRows(db, "habitat_ax_scheduler_overrun_ack_confirmations"), 1);
  assert.deepEqual(await repo.confirmAcknowledgement({ nonce: proof.nonce, ackKey: proof.ackKey, statementHash: proof.statementHash, confirmedAt: new Date(now).toISOString() }), { ok: false, code: "overrun_ack_replayed" });

  assert.deepEqual(await repo.beginAcknowledgement({}), { ok: false, code: "overrun_ack_replay_unavailable" });
  assert.deepEqual(await repo.beginAcknowledgement(null), { ok: false, code: "overrun_ack_replay_unavailable" });
  assert.deepEqual(await repo.beginAcknowledgement({ ...record, operation: "other" }), { ok: false, code: "overrun_ack_replay_unavailable" });
  assert.deepEqual(await repo.beginAcknowledgement({ ...record, nonce: "new-nonce-0000000000", ackKey: "bad" }), { ok: false, code: "overrun_ack_replay_unavailable" });

  const broken = createSchedulerOverrunAckRepository({ query: async () => { throw new Error("db down"); } });
  assert.deepEqual(await broken.verifySchema(), { ok: false, code: "overrun_ack_replay_unavailable" });
  assert.deepEqual(await broken.verifyConfirmationSchema(), { ok: false, code: "overrun_ack_confirmation_unavailable" });
  assert.deepEqual(await broken.beginAcknowledgement(record), { ok: false, code: "overrun_ack_replay_unavailable" });
  assert.deepEqual(await broken.confirmAcknowledgement({ nonce: proof.nonce, ackKey: proof.ackKey, statementHash: proof.statementHash, confirmedAt: new Date(now).toISOString() }), { ok: false, code: "overrun_ack_confirmation_unavailable" });
  const noQuery = createSchedulerOverrunAckRepository();
  assert.deepEqual(await noQuery.beginAcknowledgement(record), { ok: false, code: "overrun_ack_replay_unavailable" });
  assert.deepEqual(await noQuery.confirmAcknowledgement({}), { ok: false, code: "overrun_ack_confirmation_unavailable" });

  const emptyDb = createSqliteAckDatabase();
  const emptyRepo = createSchedulerOverrunAckRepository({ query: sqliteQuery(emptyDb) });
  emptyDb.exec("DROP TABLE habitat_ax_scheduler_overrun_ack_nonces");
  assert.deepEqual(await emptyRepo.verifySchema(), { ok: false, code: "overrun_ack_replay_unavailable" });
});

test("M441-H04 concurrent nonce consumption in local SQLite admits exactly one", async () => {
  const db = createSqliteAckDatabase();
  const repo = createSchedulerOverrunAckRepository({ query: sqliteQuery(db) });
  const now = Date.parse("2026-12-27T12:00:00.000Z");
  const facts = overrunFacts({
    runId: "run_concurrent",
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
  const results = await Promise.all(Array.from({ length: 12 }, () => repo.beginAcknowledgement(record)));
  assert.equal(results.filter(result => result.ok === true).length, 1);
  assert.equal(results.filter(result => result.ok === false && result.code === "overrun_ack_replayed").length, 11);
  assert.equal(countRows(db), 1);
});

test("M441-C01 compat forwards the claimed acknowledgement unchanged to bounded tick on every attempt", async () => {
  const calls = [];
  let configured = 0;
  let first = true;
  const claimed = { claimToken: "claim-token", nonce: "abcdef0123456789", ackKey: "a".repeat(64) };
  const bounded = {
    async tick(options) {
      calls.push(structuredClone(options));
      if (first) {
        first = false;
        return { ok: false, ran: false, code: "disabled" };
      }
      return { ok: true, ran: true, runId: "run_forwarded" };
    },
    async status() { return { ok: true, lastRun: null }; },
    async configure() { configured += 1; return { ok: true }; }
  };
  const compat = createSchedulerCompat({
    bounded,
    legacy: { async tick() { throw new Error("legacy must not run"); } },
    autoEnable: true,
    authorizeEnable: async () => true,
    log: { log() {}, warn() {}, error() {} }
  });
  const result = await compat.tick({
    trigger: "owner-ack",
    claimedAcknowledgement: claimed
  });
  assert.equal(result.ok, true);
  assert.equal(result.ran, true);
  assert.equal(result.tickId, "run_forwarded");
  assert.equal(configured, 1);
  assert.equal(calls.length, 2, "the disabled retry forwards the same claimed acknowledgement");
  for (const call of calls) {
    assert.deepEqual(call, {
      trigger: "owner-ack",
      runId: null,
      claimedAcknowledgement: claimed
    });
  }
});

test("M441-R01 signed acknowledgement-only route persists with zero execution; a later tick runs once", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db });
  const body = h.sign();
  const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: { ...body, trigger: "owner:spoofed-other-phone" } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.acknowledged, true);
  assert.equal(res.body.ran, false);
  assert.deepEqual(
    {
      storeCalls: h.counters.storeCalls,
      confirmCalls: h.counters.confirmCalls,
      providerResolutions: h.counters.providerResolutions,
      auditCalls: h.counters.auditCalls,
      lockAcquisitions: h.counters.lockAcquisitions,
      ledgerBegins: h.counters.ledgerBegins,
      runOnceCalls: h.counters.runOnceCalls,
      claimCalls: h.counters.claimCalls
    },
    { storeCalls: 1, confirmCalls: 1, providerResolutions: 0, auditCalls: 2, lockAcquisitions: 0, ledgerBegins: 0, runOnceCalls: 0, claimCalls: 0 }
  );
  assert.equal(countRows(db), 1);
  assert.equal(countRows(db, "habitat_ax_scheduler_overrun_ack_confirmations"), 1);
  assert.equal(countRows(db, SCHEDULER_ACK_CLAIM_TABLE), 0);
  const [row] = rowCount(db);
  assert.equal(row.nonce, body.attestation.nonce);
  assert.equal(row.key_id, "owner-1");
  assert.equal(row.owner_device_id, TEST_OWNER_ID);
  assert.equal(row.operation, ACK_OPERATION);
  assert.equal(row.previous_run_id, "tick_previous_overrun");
  assert.equal(row.max_tick_duration_ms, 60_000);
  assert.equal(row.statement_hash, sha256Hex(acknowledgementStatement({
    previousRunId: h.statusBefore.lastRun.runId,
    previousStartedAt: h.statusBefore.lastRun.startedAt,
    previousFinishedAt: h.statusBefore.lastRun.finishedAt,
    maxTickDurationMs: h.statusBefore.maxTickDurationMs,
    ownerDeviceId: TEST_OWNER_ID
  })));
  for (const key of ["mac", "token", "body"]) assert.equal(key in row, false);
  assert.equal(h.auditEvents.length, 2);
  assert.equal(h.auditEvents[0].event, "scheduler.duration_exceeded_acknowledgement_attempted");
  assert.equal(h.auditEvents[0].outcome, "attempted");
  assert.equal(h.auditEvents[1].event, "scheduler.duration_exceeded_acknowledgement_confirmation_prepared");
  assert.equal(h.auditEvents[1].actor, "owner:" + TEST_OWNER_ID, "body trigger cannot become the audit actor");
  assert.equal(h.auditEvents[1].outcome, "prepared");
  assert.match(h.auditEvents[1].detail, /ackKey=[a-f0-9]{64}/);
  assert.match(h.auditEvents[1].detail, /keyId=owner-1/);
  assert.match(h.auditEvents[1].detail, /ownerDeviceId=owner-phone/);
  assert.equal(h.auditEvents[1].detail.includes(body.attestation.mac), false, "audit detail never contains the MAC");
  const responseText = JSON.stringify(res.body);
  assert.equal(responseText.includes(body.attestation.mac), false, "response never echoes the MAC");
  assert.equal(responseText.includes(body.attestation.statement), false, "response never echoes the signed statement");

  const tick = await h.request({ headers: schedulerHeaders, body: { trigger: "cron" } });
  assert.equal(tick.statusCode, 200, JSON.stringify(tick.body));
  assert.equal(tick.body.ran, true);
  assert.equal(h.counters.claimCalls, 1);
  assert.equal(h.counters.runOnceCalls, 1);
  assert.equal(h.counters.lockAcquisitions, 1);
  assert.equal(h.counters.ledgerBegins, 1);
  assert.equal(h.counters.providerResolutions, 1);
  assert.equal(countRows(db, SCHEDULER_ACK_CLAIM_TABLE), 1);
});

test("M441-R02 replay of a consumed proof is refused before persistence or execution", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db });
  const body = h.sign();
  const first = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(first.statusCode, 200);
  const second = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(second.statusCode, 409);
  assert.equal(second.body.ok, false);
  assert.equal(second.body.acknowledged, false);
  assert.equal(second.body.ran, false);
  assert.equal(second.body.code, "overrun_ack_replayed");
  assert.equal(h.counters.storeCalls, 2);
  assert.equal(h.counters.storeReplay, 1);
  assert.equal(h.counters.providerResolutions, 0);
  assert.equal(h.counters.runOnceCalls, 0);
  assert.equal(h.counters.lockAcquisitions, 0);
  assert.equal(h.counters.ledgerBegins, 0);
  assert.equal(countRows(db), 1);
});

test("M441-R03 concurrent acknowledgement requests with the same proof persist once", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db });
  const body = h.sign();
  const [a, b] = await Promise.all([
    h.ackRequest({ headers: ownerSchedulerHeaders, body }),
    h.ackRequest({ headers: ownerSchedulerHeaders, body })
  ]);
  const statuses = [a.statusCode, b.statusCode].sort((x, y) => x - y);
  assert.deepEqual(statuses, [200, 409]);
  const refused = a.statusCode === 409 ? a : b;
  assert.equal(refused.body.code, "overrun_ack_replayed");
  assert.equal(h.counters.storeCalls, 2);
  assert.equal(h.counters.storeReplay, 1);
  assert.equal(h.counters.runOnceCalls, 0);
  assert.equal(h.counters.providerResolutions, 0, "acknowledgement never resolves the provider");
  assert.equal(countRows(db), 1);
});

test("M441-R04 two distinct valid proofs persist, but one overrun yields at most one claim and execution", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db });
  const bodyA = h.sign();
  const bodyB = h.sign();
  assert.notEqual(bodyA.attestation.nonce, bodyB.attestation.nonce);
  const first = await h.ackRequest({ headers: ownerSchedulerHeaders, body: bodyA });
  const second = await h.ackRequest({ headers: ownerSchedulerHeaders, body: bodyB });
  assert.equal(first.statusCode, 200, JSON.stringify(first.body));
  assert.equal(second.statusCode, 200, JSON.stringify(second.body));
  assert.equal(countRows(db), 2, "both distinct nonces stay durably spent");
  assert.equal(h.counters.runOnceCalls, 0);

  const [x, y] = await Promise.all([
    h.request({ headers: schedulerHeaders, body: {} }),
    h.request({ headers: schedulerHeaders, body: {} })
  ]);
  const statuses = [x.statusCode, y.statusCode].sort((p, q) => p - q);
  assert.deepEqual(statuses, [200, 409]);
  const refused = x.statusCode === 409 ? x : y;
  assert.equal(refused.body.code, "overrun_ack_replayed", refused.body.code);
  assert.equal(h.counters.runOnceCalls, 1, "the second acknowledgement cannot start a second work run");
  assert.equal(h.counters.lockAcquisitions, 1);
  assert.equal(h.counters.ledgerBegins, 1);
  assert.equal(countRows(db, SCHEDULER_ACK_CLAIM_TABLE), 1, "only one acknowledgement claim exists for the overrun");
});

test("M441-R05 restart with the same database keeps the consumed nonce spent", async () => {
  const db = createSqliteAckClaimsDatabase();
  const overrunTimes = {
    startedAt: new Date(Date.now() - 120_000).toISOString(),
    finishedAt: new Date(Date.now() - 30_000).toISOString()
  };
  const firstProcess = await makeAckHarness({ db, overrunTimes });
  const body = firstProcess.sign();
  const accepted = await firstProcess.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(accepted.statusCode, 200);
  assert.equal(countRows(db), 1);

  const restartedProcess = await makeAckHarness({ db, overrunTimes });
  const replayed = await restartedProcess.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(replayed.statusCode, 409);
  assert.equal(replayed.body.code, "overrun_ack_replayed");
  assert.equal(restartedProcess.counters.storeCalls, 1);
  assert.equal(restartedProcess.counters.storeReplay, 1);
  assert.equal(restartedProcess.counters.providerResolutions, 0);
  assert.equal(restartedProcess.counters.runOnceCalls, 0);
  assert.equal(countRows(db), 1);
});

test("M441-F01 refusal and failure paths on the acknowledgement route stay fail-closed", async (t) => {
  await t.test("missing owner headers are rejected before any dependency", async () => {
    const h = await makeAckHarness();
    const res = await h.ackRequest({ headers: { "x-scheduler-token": SCHEDULER_TOKEN }, body: h.sign() });
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, "owner_required");
    assertNoSideEffects(h.counters, "owner headers required");
  });

  await t.test("missing attestation is refused before verifier, facts or store", async () => {
    const h = await makeAckHarness();
    const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: { acknowledgeOverrun: true } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, "overrun_ack_required");
    assertNoSideEffects(h.counters, "missing attestation");
  });

  await t.test("malformed attestation is refused before verifier, facts or store", async () => {
    const h = await makeAckHarness();
    const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: { acknowledgeOverrun: true, attestation: { v: 1 } } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, "overrun_ack_malformed");
    assertNoSideEffects(h.counters, "malformed attestation");
  });

  await t.test("missing verifier fails closed with no store write", async () => {
    const h = await makeAckHarness({ testKey: null });
    const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: { acknowledgeOverrun: true, attestation: { v: 1, keyId: "owner-1", nonce: "abcdef0123456789", mac: "0".repeat(64), issuedAt: new Date().toISOString(), statement: "x" } } });
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, "overrun_ack_owner_required");
    assertNoSideEffects(h.counters, "missing verifier");
  });

  await t.test("forged MAC is refused without consuming the nonce", async () => {
    const db = createSqliteAckClaimsDatabase();
    const h = await makeAckHarness({ db });
    const body = h.sign();
    body.attestation.mac = "0".repeat(64);
    const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, "overrun_ack_invalid");
    assertNoSideEffects(h.counters, "forged MAC");
    assert.equal(countRows(db), 0);
  });

  await t.test("facts provider failure is refused before store", async () => {
    const h = await makeAckHarness({ factsProvider: async () => { throw new Error("status down"); } });
    const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.sign() });
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, "overrun_ack_replay_unavailable");
    assertNoSideEffects(h.counters, "facts unavailable");
  });

  await t.test("non-overrun status is refused before store", async () => {
    const h = await makeAckHarness({ overrun: false });
    const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.signFor(overrunFacts()) });
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, "overrun_ack_not_applicable");
    assertNoSideEffects(h.counters, "not applicable");
  });

  await t.test("paused control plane still allows acknowledgement-only, then a resumed tick executes once", async () => {
    const db = createSqliteAckClaimsDatabase();
    const h = await makeAckHarness({ db, controlState: "paused" });
    const body = h.sign();
    const ack = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
    assert.equal(ack.statusCode, 200, JSON.stringify(ack.body));
    assert.equal(ack.body.acknowledged, true);
    assert.equal(ack.body.ran, false);
    assert.equal(h.counters.storeCalls, 1);
    assert.equal(h.counters.confirmCalls, 1);
    assert.equal(h.counters.auditCalls, 2);
    assert.equal(h.counters.providerResolutions, 0);
    assert.equal(h.counters.runOnceCalls, 0);
    assert.equal(h.counters.lockAcquisitions, 0);
    assert.equal(countRows(db), 1);

    const pausedTick = await h.request({ headers: schedulerHeaders, body: {} });
    assert.equal(pausedTick.statusCode, 409);
    assert.equal(pausedTick.body.code, "paused");
    assert.equal(h.counters.claimCalls, 0, "a paused tick does not claim the acknowledgement");
    assert.equal(h.counters.runOnceCalls, 0);

    h.setControlState("running");
    const resumed = await h.request({ headers: schedulerHeaders, body: {} });
    assert.equal(resumed.statusCode, 200, JSON.stringify(resumed.body));
    assert.equal(resumed.body.ran, true);
    assert.equal(h.counters.claimCalls, 1);
    assert.equal(h.counters.runOnceCalls, 1);
    assert.equal(countRows(db, SCHEDULER_ACK_CLAIM_TABLE), 1);
  });

  await t.test("missing store fails closed after fail-closed audit and before provider and execution", async () => {
    const h = await makeAckHarness({ storeMode: "missing" });
    const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.sign() });
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, "overrun_ack_replay_unavailable");
    assert.equal(h.counters.auditCalls, 1, "the attempt is audited fail-closed before persistence is tried");
    assert.equal(h.counters.storeCalls, 0);
    assert.equal(h.counters.providerResolutions, 0);
    assert.equal(h.counters.lockAcquisitions, 0);
    assert.equal(h.counters.ledgerBegins, 0);
    assert.equal(h.counters.runOnceCalls, 0);
  });

  await t.test("throwing, malformed and unavailable store results fail closed before provider", async () => {
    for (const storeMode of ["throw", "malformed", "unavailable"]) {
      const h = await makeAckHarness({ storeMode });
      const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.sign() });
      assert.equal(res.statusCode, 503, storeMode);
      assert.equal(res.body.code, "overrun_ack_replay_unavailable", storeMode);
      assert.equal(h.counters.storeCalls, 1, storeMode);
      assert.equal(h.counters.providerResolutions, 0, storeMode);
      assert.equal(h.counters.runOnceCalls, 0, storeMode);
    }
  });

  await t.test("audit failure keeps no acknowledgement persisted and a fresh proof recovers", async () => {
    const db = createSqliteAckClaimsDatabase();
    const h = await makeAckHarness({ db, auditMode: "throw" });
    const firstBody = h.sign();
    const failed = await h.ackRequest({ headers: ownerSchedulerHeaders, body: firstBody });
    assert.equal(failed.statusCode, 500);
    assert.equal(failed.body.code, "overrun_ack_audit_failed");
    assert.equal(h.counters.storeCalls, 0);
    assert.equal(h.counters.providerResolutions, 0);
    assert.equal(h.counters.auditCalls, 1);
    assert.equal(h.counters.lockAcquisitions, 0);
    assert.equal(h.counters.ledgerBegins, 0);
    assert.equal(h.counters.runOnceCalls, 0);
    assert.equal(countRows(db), 0);

    h.setAuditMode("ok");
    const fresh = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.sign() });
    assert.equal(fresh.statusCode, 200, JSON.stringify(fresh.body));
    assert.equal(fresh.body.acknowledged, true);
    assert.equal(h.counters.runOnceCalls, 0);
    assert.equal(h.counters.auditCalls, 3, "failed attempt audit plus fresh attempt and prepared-confirmation audits");
    assert.equal(countRows(db), 1);
  });

  await t.test("audit missing or non-affirmative is fail-closed too", async () => {
    for (const auditMode of ["missing", "false", "nonboolean", "reject"]) {
      const db = createSqliteAckClaimsDatabase();
      const h = await makeAckHarness({ db, auditMode });
      const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.sign() });
      assert.equal(res.statusCode, 500, auditMode);
      assert.equal(res.body.code, "overrun_ack_audit_failed", auditMode);
      assert.equal(h.counters.lockAcquisitions, 0, auditMode);
      assert.equal(h.counters.ledgerBegins, 0, auditMode);
      assert.equal(h.counters.runOnceCalls, 0, auditMode);
      assert.equal(countRows(db), 0, auditMode);
    }
  });
});

test("M441-F02 a proof bound to a previous run fails verification before store", async () => {
  const oldHarness = await makeAckHarness({
    overrunRunId: "tick_old_overrun",
    overrunTimes: {
      startedAt: new Date(Date.now() - 240_000).toISOString(),
      finishedAt: new Date(Date.now() - 150_000).toISOString()
    }
  });
  const body = oldHarness.sign();
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({
    db,
    overrunRunId: "tick_new_overrun",
    overrunTimes: {
      startedAt: new Date(Date.now() - 120_000).toISOString(),
      finishedAt: new Date(Date.now() - 10_000).toISOString()
    }
  });
  const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body });
  assert.equal(res.statusCode, 403, JSON.stringify(res.body));
  assert.ok(["overrun_ack_invalid", "overrun_ack_binding_mismatch"].includes(res.body.code), res.body.code);
  assert.equal(h.counters.storeCalls, 0, "a proof bound to another run is refused before nonce consumption");
  assert.equal(h.counters.providerResolutions, 0);
  assert.equal(h.counters.runOnceCalls, 0);
  assert.equal(countRows(db), 0);
});
