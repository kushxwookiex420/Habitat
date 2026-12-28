import test from "node:test";
import assert from "node:assert/strict";
import {
  ACK_OPERATION,
  ACK_TTL_MS,
  ackKeyFor,
  acknowledgementFields,
  acknowledgementStatement,
  factsFromStatus,
  sha256Hex,
  validateAcknowledgementProof
} from "../ax-scheduler-overrun-ack.mjs";
import { createSchedulerOverrunAckRepository } from "../d1-scheduler-overrun-ack-repository.mjs";
import { createSchedulerCompat } from "../ax-scheduler-compat.mjs";
import {
  OTHER_OWNER_ID,
  SCHEDULER_TOKEN,
  TEST_OWNER_ID,
  buildProofForRun,
  createSqliteAckDatabase,
  makeAckHarness,
  overrunFacts,
  ownerSchedulerHeaders,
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

function countRows(db) {
  return db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_scheduler_overrun_ack_nonces").get().n;
}

function rowCount(db) {
  return db.prepare("SELECT * FROM habitat_ax_scheduler_overrun_ack_nonces").all();
}

function assertNoSideEffects(counters, label) {
  assert.deepEqual(
    {
      storeCalls: counters.storeCalls,
      providerResolutions: counters.providerResolutions,
      auditCalls: counters.auditCalls,
      lockAcquisitions: counters.lockAcquisitions,
      ledgerBegins: counters.ledgerBegins,
      runOnceCalls: counters.runOnceCalls
    },
    { storeCalls: 0, providerResolutions: 0, auditCalls: 0, lockAcquisitions: 0, ledgerBegins: 0, runOnceCalls: 0 },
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
  const future = buildProofForRun({
    runId: facts.previousRunId,
    startedAt: facts.previousStartedAt,
    finishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    nowMs: now + 60_001
  });
  assert.equal(code(future), "overrun_ack_invalid_time");
  assert.equal(code({ ...proof, expiresAt: new Date(Date.parse(proof.issuedAt) + ACK_TTL_MS + 1).toISOString() }), "overrun_ack_invalid");
  assert.equal(validateAcknowledgementProof("not-an-object", expected).code, "overrun_ack_owner_required");
});

test("M441-H03 nonce repository is single-use, fail-closed and has no release path", async () => {
  const db = createSqliteAckDatabase();
  const query = sqliteQuery(db);
  const repo = createSchedulerOverrunAckRepository({ query });
  assert.deepEqual(await repo.verifySchema(), { ok: true, table: "habitat_ax_scheduler_overrun_ack_nonces" });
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
  assert.deepEqual(await repo.consumeAcknowledgement(record), { ok: true, nonce: proof.nonce, ackKey: proof.ackKey });
  assert.deepEqual(await repo.consumeAcknowledgement(record), { ok: false, code: "overrun_ack_replayed" });
  assert.equal(countRows(db), 1);

  assert.deepEqual(await repo.consumeAcknowledgement({}), { ok: false, code: "overrun_ack_replay_unavailable" });
  assert.deepEqual(await repo.consumeAcknowledgement(null), { ok: false, code: "overrun_ack_replay_unavailable" });
  assert.deepEqual(await repo.consumeAcknowledgement({ ...record, operation: "other" }), { ok: false, code: "overrun_ack_replay_unavailable" });
  assert.deepEqual(await repo.consumeAcknowledgement({ ...record, nonce: "new-nonce-0000000000", ackKey: "bad" }), { ok: false, code: "overrun_ack_replay_unavailable" });

  const broken = createSchedulerOverrunAckRepository({ query: async () => { throw new Error("db down"); } });
  assert.deepEqual(await broken.verifySchema(), { ok: false, code: "overrun_ack_replay_unavailable" });
  assert.deepEqual(await broken.consumeAcknowledgement(record), { ok: false, code: "overrun_ack_replay_unavailable" });
  const noQuery = createSchedulerOverrunAckRepository();
  assert.deepEqual(await noQuery.consumeAcknowledgement(record), { ok: false, code: "overrun_ack_replay_unavailable" });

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
  const results = await Promise.all(Array.from({ length: 12 }, () => repo.consumeAcknowledgement(record)));
  assert.equal(results.filter(result => result.ok === true).length, 1);
  assert.equal(results.filter(result => result.ok === false && result.code === "overrun_ack_replayed").length, 11);
  assert.equal(countRows(db), 1);
});

test("M441-C01 compat forwards actor and proof unchanged to bounded tick on every attempt", async () => {
  const calls = [];
  let configured = 0;
  let first = true;
  const proof = { keyId: "owner-1", nonce: "abcdef0123456789", ackKey: "a".repeat(64) };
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
    acknowledgeOverrun: true,
    acknowledgedBy: "owner:" + TEST_OWNER_ID,
    overrunAcknowledgement: proof
  });
  assert.equal(result.ok, true);
  assert.equal(result.ran, true);
  assert.equal(result.tickId, "run_forwarded");
  assert.equal(configured, 1);
  assert.equal(calls.length, 2, "the disabled retry forwards the same acknowledgement contract");
  for (const call of calls) {
    assert.deepEqual(call, {
      trigger: "owner-ack",
      acknowledgeOverrun: true,
      acknowledgedBy: "owner:" + TEST_OWNER_ID,
      overrunAcknowledgement: proof
    });
  }
});

test("M441-R01 signed acknowledgement through route, compat, bounded scheduler and SQLite runs once", async () => {
  const db = createSqliteAckDatabase();
  const h = await makeAckHarness({ db });
  const body = h.sign();
  const res = await h.request({ headers: ownerSchedulerHeaders, body: { ...body, trigger: "owner:spoofed-other-phone" } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.ran, true);
  assert.deepEqual(
    {
      storeCalls: h.counters.storeCalls,
      providerResolutions: h.counters.providerResolutions,
      auditCalls: h.counters.auditCalls,
      lockAcquisitions: h.counters.lockAcquisitions,
      ledgerBegins: h.counters.ledgerBegins,
      runOnceCalls: h.counters.runOnceCalls
    },
    { storeCalls: 1, providerResolutions: 1, auditCalls: 1, lockAcquisitions: 1, ledgerBegins: 1, runOnceCalls: 1 }
  );
  assert.equal(countRows(db), 1);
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
  assert.equal("mac" in row, false);
  assert.equal("token" in row, false);
  assert.equal("body" in row, false);
  assert.equal(h.auditEvents.length, 1);
  assert.equal(h.auditEvents[0].event, "scheduler.duration_exceeded_acknowledged");
  assert.equal(h.auditEvents[0].actor, "owner:" + TEST_OWNER_ID, "body trigger cannot become the audit actor");
  assert.equal(h.auditEvents[0].outcome, "allowed");
  assert.match(h.auditEvents[0].detail, /ackKey=[a-f0-9]{64}/);
  assert.match(h.auditEvents[0].detail, /keyId=owner-1/);
  assert.match(h.auditEvents[0].detail, /ownerDeviceId=owner-phone/);
  assert.equal(h.auditEvents[0].detail.includes(body.attestation.mac), false, "audit detail never contains the MAC");
  const responseText = JSON.stringify(res.body);
  assert.equal(responseText.includes(body.attestation.mac), false, "response never echoes the MAC");
  assert.equal(responseText.includes(body.attestation.statement), false, "response never echoes the signed statement");
});

test("M441-R02 replay of a consumed proof is refused before provider, audit or execution", async () => {
  const db = createSqliteAckDatabase();
  const h = await makeAckHarness({ db });
  const body = h.sign();
  const first = await h.request({ headers: ownerSchedulerHeaders, body });
  assert.equal(first.statusCode, 200);
  const second = await h.request({ headers: ownerSchedulerHeaders, body });
  assert.equal(second.statusCode, 409);
  assert.equal(second.body.ok, false);
  assert.equal(second.body.ran, false);
  assert.equal(second.body.code, "overrun_ack_replayed");
  assert.equal(h.counters.storeCalls, 2);
  assert.equal(h.counters.storeReplay, 1);
  assert.equal(h.counters.providerResolutions, 1);
  assert.equal(h.counters.auditCalls, 1);
  assert.equal(h.counters.runOnceCalls, 1);
  assert.equal(h.counters.lockAcquisitions, 1);
  assert.equal(h.counters.ledgerBegins, 1);
  assert.equal(countRows(db), 1);
});

test("M441-R03 concurrent requests with the same proof execute at most once", async () => {
  const db = createSqliteAckDatabase();
  const h = await makeAckHarness({ db });
  const body = h.sign();
  const [a, b] = await Promise.all([
    h.request({ headers: ownerSchedulerHeaders, body }),
    h.request({ headers: ownerSchedulerHeaders, body })
  ]);
  const statuses = [a.statusCode, b.statusCode].sort((x, y) => x - y);
  assert.deepEqual(statuses, [200, 409]);
  const refused = a.statusCode === 409 ? a : b;
  assert.equal(refused.body.code, "overrun_ack_replayed");
  assert.equal(h.counters.storeCalls, 2);
  assert.equal(h.counters.storeReplay, 1);
  assert.equal(h.counters.runOnceCalls, 1);
  assert.equal(h.counters.auditCalls, 1);
  assert.equal(h.counters.providerResolutions, 1, "replay is refused before provider resolution");
  assert.equal(countRows(db), 1);
});

test("M441-R04 concurrent requests with different valid proofs for one overrun execute at most once", async () => {
  const db = createSqliteAckDatabase();
  const h = await makeAckHarness({ db });
  const bodyA = h.sign();
  const bodyB = h.sign();
  assert.notEqual(bodyA.attestation.nonce, bodyB.attestation.nonce);
  const [a, b] = await Promise.all([
    h.request({ headers: ownerSchedulerHeaders, body: bodyA }),
    h.request({ headers: ownerSchedulerHeaders, body: bodyB })
  ]);
  const statuses = [a.statusCode, b.statusCode].sort((x, y) => x - y);
  assert.deepEqual(statuses, [200, 409]);
  const refused = a.statusCode === 409 ? a : b;
  assert.ok(["overlap", "tick_overlap", "overrun_ack_not_applicable", "overrun_ack_binding_mismatch"].includes(refused.body.code), refused.body.code);
  assert.equal(h.counters.runOnceCalls, 1, "the second proof cannot start a second work run");
  assert.ok(h.counters.auditCalls >= 1 && h.counters.auditCalls <= 2, "only valid acknowledgement audits may occur");
  assert.equal(h.counters.storeCalls, 2);
  assert.equal(countRows(db), 2, "both distinct nonces stay spent once presented");
});

test("M441-R05 restart with the same database keeps the consumed nonce spent", async () => {
  const db = createSqliteAckDatabase();
  const overrunTimes = {
    startedAt: new Date(Date.now() - 120_000).toISOString(),
    finishedAt: new Date(Date.now() - 30_000).toISOString()
  };
  const firstProcess = await makeAckHarness({ db, overrunTimes });
  const body = firstProcess.sign();
  const accepted = await firstProcess.request({ headers: ownerSchedulerHeaders, body });
  assert.equal(accepted.statusCode, 200);
  assert.equal(countRows(db), 1);

  const restartedProcess = await makeAckHarness({ db, overrunTimes });
  const replayed = await restartedProcess.request({ headers: ownerSchedulerHeaders, body });
  assert.equal(replayed.statusCode, 409);
  assert.equal(replayed.body.code, "overrun_ack_replayed");
  assert.equal(restartedProcess.counters.storeCalls, 1);
  assert.equal(restartedProcess.counters.storeReplay, 1);
  assert.equal(restartedProcess.counters.providerResolutions, 0);
  assert.equal(restartedProcess.counters.auditCalls, 0);
  assert.equal(restartedProcess.counters.runOnceCalls, 0);
  assert.equal(countRows(db), 1);
});

test("M441-F01 refusal and failure paths consume no side effect before the replay boundary", async (t) => {
  await t.test("missing owner headers are rejected before any dependency", async () => {
    const h = await makeAckHarness();
    const res = await h.request({ headers: { "x-scheduler-token": SCHEDULER_TOKEN }, body: h.sign() });
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, "owner_required");
    assertNoSideEffects(h.counters, "owner headers required");
  });

  await t.test("missing attestation is refused before verifier, facts or store", async () => {
    const h = await makeAckHarness();
    const res = await h.request({ headers: ownerSchedulerHeaders, body: { acknowledgeOverrun: true } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, "overrun_ack_required");
    assertNoSideEffects(h.counters, "missing attestation");
  });

  await t.test("malformed attestation is refused before verifier, facts or store", async () => {
    const h = await makeAckHarness();
    const res = await h.request({ headers: ownerSchedulerHeaders, body: { acknowledgeOverrun: true, attestation: { v: 1 } } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, "overrun_ack_malformed");
    assertNoSideEffects(h.counters, "malformed attestation");
  });

  await t.test("missing verifier fails closed with no store write", async () => {
    const h = await makeAckHarness({ testKey: null });
    const res = await h.request({ headers: ownerSchedulerHeaders, body: { acknowledgeOverrun: true, attestation: { v: 1, keyId: "owner-1", nonce: "abcdef0123456789", mac: "0".repeat(64), issuedAt: new Date().toISOString(), statement: "x" } } });
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, "overrun_ack_owner_required");
    assertNoSideEffects(h.counters, "missing verifier");
  });

  await t.test("forged MAC is refused without consuming the nonce", async () => {
    const db = createSqliteAckDatabase();
    const h = await makeAckHarness({ db });
    const body = h.sign();
    body.attestation.mac = "0".repeat(64);
    const res = await h.request({ headers: ownerSchedulerHeaders, body });
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, "overrun_ack_invalid");
    assertNoSideEffects(h.counters, "forged MAC");
    assert.equal(countRows(db), 0);
  });

  await t.test("facts provider failure is refused before store", async () => {
    const h = await makeAckHarness({ factsProvider: async () => { throw new Error("status down"); } });
    const body = h.sign();
    const res = await h.request({ headers: ownerSchedulerHeaders, body });
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, "overrun_ack_replay_unavailable");
    assertNoSideEffects(h.counters, "facts unavailable");
  });

  await t.test("non-overrun status is refused before store", async () => {
    const h = await makeAckHarness({ overrun: false });
    const body = h.signFor(overrunFacts());
    const res = await h.request({ headers: ownerSchedulerHeaders, body });
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, "overrun_ack_not_applicable");
    assertNoSideEffects(h.counters, "not applicable");
  });

  await t.test("paused control plane refuses without burning the nonce, then a retry succeeds", async () => {
    const db = createSqliteAckDatabase();
    const h = await makeAckHarness({ db, controlState: "paused" });
    const body = h.sign();
    const paused = await h.request({ headers: ownerSchedulerHeaders, body });
    assert.equal(paused.statusCode, 409);
    assert.equal(paused.body.code, "paused");
    assertNoSideEffects(h.counters, "paused skips store and scheduler");
    assert.equal(countRows(db), 0);
    h.setControlState("running");
    const resumed = await h.request({ headers: ownerSchedulerHeaders, body });
    assert.equal(resumed.statusCode, 200, JSON.stringify(resumed.body));
    assert.equal(resumed.body.ran, true);
    assert.equal(h.counters.storeCalls, 1);
    assert.equal(h.counters.runOnceCalls, 1);
    assert.equal(countRows(db), 1);
  });

  await t.test("missing store fails closed before provider", async () => {
    const h = await makeAckHarness({ storeMode: "missing" });
    const res = await h.request({ headers: ownerSchedulerHeaders, body: h.sign() });
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, "overrun_ack_replay_unavailable");
    assertNoSideEffects(h.counters, "missing store");
  });

  await t.test("throwing, malformed and unavailable store results fail closed before provider", async () => {
    for (const storeMode of ["throw", "malformed", "unavailable"]) {
      const h = await makeAckHarness({ storeMode });
      const res = await h.request({ headers: ownerSchedulerHeaders, body: h.sign() });
      assert.equal(res.statusCode, 503, storeMode);
      assert.equal(res.body.code, "overrun_ack_replay_unavailable", storeMode);
      assert.equal(h.counters.storeCalls, 1, storeMode);
      assert.equal(h.counters.providerResolutions, 0, storeMode);
      assert.equal(h.counters.auditCalls, 0, storeMode);
      assert.equal(h.counters.runOnceCalls, 0, storeMode);
    }
  });

  await t.test("missing scheduler after nonce consumption leaves it spent and refuses retry", async () => {
    const db = createSqliteAckDatabase();
    const h = await makeAckHarness({ db, missingScheduler: true });
    const body = h.sign();
    const first = await h.request({ headers: ownerSchedulerHeaders, body });
    assert.equal(first.statusCode, 503);
    assert.equal(first.body.code, "scheduler_not_configured");
    assert.equal(h.counters.storeCalls, 1);
    assert.equal(h.counters.providerResolutions, 1);
    assert.equal(h.counters.auditCalls, 0);
    assert.equal(h.counters.runOnceCalls, 0);
    assert.equal(countRows(db), 1);
    const second = await h.request({ headers: ownerSchedulerHeaders, body });
    assert.equal(second.statusCode, 409);
    assert.equal(second.body.code, "overrun_ack_replayed");
    assert.equal(h.counters.storeReplay, 1);
    assert.equal(h.counters.providerResolutions, 1, "retry does not resolve the provider");
    assert.equal(countRows(db), 1);
  });

  await t.test("audit failure keeps the nonce spent, executes nothing, and fresh proof recovers", async () => {
    const db = createSqliteAckDatabase();
    const h = await makeAckHarness({ db, auditMode: "throw" });
    const firstBody = h.sign();
    const failed = await h.request({ headers: ownerSchedulerHeaders, body: firstBody });
    assert.equal(failed.statusCode, 500);
    assert.equal(failed.body.code, "overrun_ack_audit_failed");
    assert.equal(h.counters.storeCalls, 1);
    assert.equal(h.counters.providerResolutions, 1);
    assert.equal(h.counters.auditCalls, 1);
    assert.equal(h.counters.lockAcquisitions, 0);
    assert.equal(h.counters.ledgerBegins, 0);
    assert.equal(h.counters.runOnceCalls, 0);
    assert.equal(countRows(db), 1);

    const replaySame = await h.request({ headers: ownerSchedulerHeaders, body: firstBody });
    assert.equal(replaySame.statusCode, 409);
    assert.equal(replaySame.body.code, "overrun_ack_replayed");
    assert.equal(countRows(db), 1);

    h.setAuditMode("ok");
    const fresh = await h.request({ headers: ownerSchedulerHeaders, body: h.sign() });
    assert.equal(fresh.statusCode, 200, JSON.stringify(fresh.body));
    assert.equal(fresh.body.ran, true);
    assert.equal(h.counters.runOnceCalls, 1);
    assert.equal(h.counters.auditCalls, 2);
    assert.equal(countRows(db), 2);
  });

  await t.test("audit missing or non-affirmative is fail-closed too", async () => {
    for (const auditMode of ["missing", "false", "nonboolean", "reject"]) {
      const db = createSqliteAckDatabase();
      const h = await makeAckHarness({ db, auditMode });
      const res = await h.request({ headers: ownerSchedulerHeaders, body: h.sign() });
      assert.equal(res.statusCode, 500, auditMode);
      assert.equal(res.body.code, "overrun_ack_audit_failed", auditMode);
      assert.equal(h.counters.lockAcquisitions, 0, auditMode);
      assert.equal(h.counters.ledgerBegins, 0, auditMode);
      assert.equal(h.counters.runOnceCalls, 0, auditMode);
      assert.equal(countRows(db), 1, auditMode);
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
  const db = createSqliteAckDatabase();
  const h = await makeAckHarness({
    db,
    overrunRunId: "tick_new_overrun",
    overrunTimes: {
      startedAt: new Date(Date.now() - 120_000).toISOString(),
      finishedAt: new Date(Date.now() - 10_000).toISOString()
    }
  });
  const res = await h.request({ headers: ownerSchedulerHeaders, body });
  assert.equal(res.statusCode, 403, JSON.stringify(res.body));
  assert.ok(["overrun_ack_invalid", "overrun_ack_binding_mismatch"].includes(res.body.code), res.body.code);
  assert.equal(h.counters.storeCalls, 0, "a proof bound to another run is refused before nonce consumption");
  assert.equal(h.counters.providerResolutions, 0);
  assert.equal(h.counters.runOnceCalls, 0);
  assert.equal(countRows(db), 0);
});
