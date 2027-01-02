import test from "node:test";
import assert from "node:assert/strict";
import {
  BRIDGE_TOKEN,
  COMMAND_TOKEN,
  OTHER_OWNER_ID,
  OTHER_OWNER_TOKEN,
  TEST_OWNER_ID,
  createSqliteAckClaimsDatabase,
  makeAckHarness,
  ownerHeaders,
  ownerSchedulerHeaders,
  schedulerHeaders
} from "./helpers/m441-ack-fixture.mjs";

/**
 * M437 regression coverage, updated for M465 acknowledgement/execution separation.
 *
 * These tests use the real acknowledgement-only route, the real tick route, the real bounded
 * scheduler, the real in-memory tick-run ledger and scheduler lease store. Every side-effect boundary
 * is counted. No network, database server, migration dispatch, deployment or secret is touched.
 */

function noExecution(counters, label) {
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

test("M437-01 normal scheduler-token tick remains compatible", async () => {
  const h = await makeAckHarness({ overrun: false });
  const res = await h.request({ headers: schedulerHeaders, body: { trigger: "cron" } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.ran, true);
  assert.equal(h.counters.providerResolutions, 1);
  assert.equal(h.counters.lockAcquisitions, 1);
  assert.equal(h.counters.ledgerBegins, 1);
  assert.equal(h.counters.runOnceCalls, 1);
  assert.equal(h.counters.ownerVerifierCalls || 0, 0);
});

test("M437-02 missing scheduler credentials are rejected", async () => {
  const h = await makeAckHarness({ overrun: false });
  const res = await h.request({ headers: {}, body: { trigger: "cron" } });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "scheduler_auth_required");
  noExecution(h.counters, "missing scheduler credentials refuse before every side effect");
});

test("M437-03 scheduler token alone cannot acknowledge an overrun", async () => {
  const h = await makeAckHarness({ overrun: true });
  const body = h.sign();
  const res = await h.ackRequest({ headers: schedulerHeaders, body });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "owner_required");
  noExecution(h.counters, "scheduler token alone cannot acknowledge an overrun");
  assert.equal(h.counters.storeCalls, 0);
  assert.equal(h.counters.auditCalls, 0);
});

test("M437-04 command token cannot approve an acknowledgement even with valid owner headers", async () => {
  const h = await makeAckHarness({ overrun: true });
  const res = await h.ackRequest({
    headers: { authorization: "Bearer " + COMMAND_TOKEN, ...ownerHeaders },
    body: h.sign()
  });
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, "command_token_cannot_approve");
  noExecution(h.counters, "command token cannot approve an overrun acknowledgement");
  assert.equal(h.counters.deviceVerifications, 0, "command token is rejected before device verification");
});

test("M437-05 bridge token without owner-device headers is rejected", async () => {
  const h = await makeAckHarness({ overrun: true });
  const res = await h.ackRequest({
    headers: { authorization: "Bearer " + BRIDGE_TOKEN },
    body: h.sign()
  });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "owner_required");
  noExecution(h.counters, "missing owner-device headers refuse before every side effect");
});

test("M437-06 invalid owner-device token is rejected", async () => {
  const h = await makeAckHarness({ overrun: true });
  const res = await h.ackRequest({
    headers: {
      ...schedulerHeaders,
      "x-owner-device-id": TEST_OWNER_ID,
      "x-owner-device-token": "invalid-owner-token"
    },
    body: h.sign()
  });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "owner_invalid");
  noExecution(h.counters, "invalid owner token refuses before every side effect");
  assert.equal(h.counters.deviceVerifications, 1);
});

test("M437-07 wrong token for the owner device is rejected", async () => {
  const h = await makeAckHarness({ overrun: true });
  const res = await h.ackRequest({
    headers: {
      ...schedulerHeaders,
      "x-owner-device-id": OTHER_OWNER_ID,
      "x-owner-device-token": OTHER_OWNER_TOKEN
    },
    body: h.sign()
  });
  assert.equal(res.statusCode, 401);
  assert.ok(["owner_invalid", "not_owner"].includes(res.body.code), res.body.code);
  noExecution(h.counters, "wrong owner device credential refuses before every side effect");
});

test("M437-08 owner device bound to another device-id attestation is rejected", async () => {
  const h = await makeAckHarness({ overrun: true });
  const res = await h.ackRequest({
    headers: ownerSchedulerHeaders,
    body: h.signFor(h.initialFacts, OTHER_OWNER_ID)
  });
  assert.equal(res.statusCode, 403);
  assert.ok(["overrun_ack_invalid", "overrun_ack_binding_mismatch"].includes(res.body.code), res.body.code);
  noExecution(h.counters, "mismatched owner binding refuses before every side effect");
  assert.equal(h.counters.storeCalls, 0);
});

test("M437-09 valid owner proof acknowledges only; a later tick executes exactly once", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ db });
  const res = await h.ackRequest({
    headers: ownerSchedulerHeaders,
    body: { acknowledgeOverrun: true, trigger: "owner-ack", attestation: h.sign().attestation }
  });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.acknowledged, true);
  assert.equal(res.body.confirmed, true);
  assert.equal(res.body.ran, false);
  noExecution(h.counters, "valid owner proof acknowledges with no execution");
  assert.equal(h.counters.auditCalls, 2, "attempt audit then prepared-confirmation audit");
  assert.equal(h.counters.storeCalls, 1);
  assert.equal(h.counters.confirmCalls, 1);
  assert.equal(h.counters.deviceVerifications, 1);
  assert.equal(h.auditEvents[0].event, "scheduler.duration_exceeded_acknowledgement_attempted");
  assert.equal(h.auditEvents[0].outcome, "attempted");
  assert.equal(h.auditEvents[1].event, "scheduler.duration_exceeded_acknowledgement_confirmation_prepared");
  assert.equal(h.auditEvents[1].outcome, "prepared");

  const tick = await h.request({ headers: schedulerHeaders, body: { trigger: "cron" } });
  assert.equal(tick.statusCode, 200, JSON.stringify(tick.body));
  assert.equal(tick.body.ok, true);
  assert.equal(tick.body.ran, true);
  assert.equal(h.counters.claimCalls, 1);
  assert.equal(h.counters.providerResolutions, 1);
  assert.equal(h.counters.lockAcquisitions, 1);
  assert.equal(h.counters.ledgerBegins, 1);
  assert.equal(h.counters.runOnceCalls, 1);
  assert.equal(h.counters.auditCalls, 3, "two acknowledgement audits plus tick execution audit");
});

test("M437-10 audit returns ok:false so no acknowledgement is persisted and no execution occurs", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ overrun: true, auditMode: "false", db });
  const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.sign() });
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.code, "overrun_ack_audit_failed");
  assert.equal(h.counters.storeCalls, 0);
  assert.equal(h.counters.auditCalls, 1);
  noExecution(h.counters, "audit {ok:false} refuses before persistence, lock, ledger and runOnce");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_scheduler_overrun_ack_nonces").get().n, 0);
});

test("M437-11 audit throws or rejects so no acknowledgement is persisted and no execution occurs", async () => {
  for (const auditMode of ["throw", "reject"]) {
    const h = await makeAckHarness({ overrun: true, auditMode });
    const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.sign() });
    assert.equal(res.body.code, "overrun_ack_audit_failed", auditMode + " audit refusal code");
    assert.equal(h.counters.storeCalls, 0);
    assert.equal(h.counters.auditCalls, 1);
    noExecution(h.counters, auditMode + " audit refuses before persistence, lock, ledger and runOnce");
  }
});

test("M437-12 audit function missing so no acknowledgement is persisted and no execution occurs", async () => {
  const h = await makeAckHarness({ overrun: true, auditMode: "missing" });
  const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.sign() });
  assert.equal(res.body.code, "overrun_ack_audit_failed");
  assert.equal(h.counters.auditCalls, 0);
  assert.equal(h.counters.storeCalls, 0);
  noExecution(h.counters, "missing audit refuses before persistence, lock, ledger and runOnce");
});

test("M437-13 non-affirmative audit values are refused fail-closed", async () => {
  for (const auditMode of ["false", "nonboolean", "reject", "throw", "missing"]) {
    const h = await makeAckHarness({ overrun: true, auditMode });
    const res = await h.ackRequest({ headers: ownerSchedulerHeaders, body: h.sign() });
    assert.equal(res.statusCode, 500, auditMode);
    assert.equal(res.body.code, "overrun_ack_audit_failed", auditMode);
    assert.equal(h.counters.storeCalls, 0, auditMode);
    noExecution(h.counters, auditMode + " never executes");
  }
});

test("M437-14 audit actor is the verified owner identity, not trigger or body", async () => {
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({ overrun: true, auditMode: "ok", db });
  const res = await h.ackRequest({
    headers: ownerSchedulerHeaders,
    body: {
      acknowledgeOverrun: true,
      trigger: "spoofed-trigger",
      actor: "owner:attacker",
      by: "owner:attacker",
      attestation: h.sign().attestation
    }
  });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const ackAudit = h.auditEvents.find(entry => entry.outcome === "prepared");
  assert.ok(ackAudit, "prepared-confirmation audit event was recorded");
  assert.equal(ackAudit.actor, "owner:" + TEST_OWNER_ID);
  assert.notEqual(ackAudit.actor, "spoofed-trigger");
  assert.notEqual(ackAudit.actor, "owner:attacker");
  noExecution(h.counters, "verified owner actor acknowledges without execution");
});

test("M437-15 non-boolean acknowledgement values never trigger owner acknowledgement or execution", async () => {
  for (const value of ["true", 1, 0, {}, [], false, null, undefined]) {
    const h = await makeAckHarness({ overrun: true });
    const res = await h.request({ headers: schedulerHeaders, body: { trigger: "cron", acknowledgeOverrun: value } });
    assert.equal(res.statusCode, 409, String(value) + " " + JSON.stringify(res.body));
    assert.equal(res.body.code, "overrun_ack_required", "non-boolean value: " + String(value));
    assert.equal(res.body.ran, false);
    assert.equal(h.counters.deviceVerifications, 0);
    assert.equal(h.counters.storeCalls, 0);
    assert.equal(h.counters.auditCalls, 0);
    noExecution(h.counters, "no acknowledgement and no execution for " + String(value));
  }
});
