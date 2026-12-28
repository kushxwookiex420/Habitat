import test from "node:test";
import assert from "node:assert/strict";
import { registerUniversalCommandRoutes } from "../command-routes.mjs";
import { createBoundedScheduler, createMemorySchedulerStore } from "../ax-bounded-scheduler.mjs";
import { createMemoryTickRuns } from "../ax-tick-run-repository.mjs";
import { ownerVerifierFromEnv } from "../ax-owner-attestation.mjs";
import { acknowledgementFields, acknowledgementStatement } from "../ax-scheduler-overrun-ack.mjs";

/**
 * M437 regression coverage for scheduler overrun authorization and fail-closed audit.
 *
 * These tests use the real command route, the real bounded scheduler, the real in-memory
 * tick-run ledger and scheduler lease store. Only the control plane is a fake, and every
 * side-effect boundary is counted. No network, database, migration, deployment or secret
 * is touched.
 */

const OWNER_ID = "owner-phone";
const OWNER_TOKEN = "owner-device-token";
const OTHER_ID = "other-phone";
const OTHER_TOKEN = "other-device-token";
const REVOKED_ID = "revoked-phone";
const REVOKED_TOKEN = "revoked-device-token";
const BRIDGE_TOKEN = "m437-bridge-secret";
const COMMAND_TOKEN = "m437-command-secret";
const SCHEDULER_TOKEN = "m437-scheduler-secret";
const TICK_ROUTE = "POST /ax/command/scheduler/tick";
const quiet = { log() {}, warn() {}, error() {} };
// Deterministic test-only key. It is not a real credential and is never used outside this test.
const TEST_OWNER_ATTESTATION_KEY = "m437-test-only-owner-attestation-key-0123456789";

const schedulerHeaders = { "x-scheduler-token": SCHEDULER_TOKEN };
const bridgeHeaders = { authorization: "Bearer " + BRIDGE_TOKEN };
const commandHeaders = { authorization: "Bearer " + COMMAND_TOKEN };
const ownerHeaders = {
  "x-owner-device-id": OWNER_ID,
  "x-owner-device-token": OWNER_TOKEN
};

function makeApp() {
  const routes = new Map();
  return {
    routes,
    get(path, ...handlers) { routes.set("GET " + path, handlers); },
    post(path, ...handlers) { routes.set("POST " + path, handlers); }
  };
}

function responseRecorder() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = String(value); }
  };
}

async function invoke(app, req) {
  const handlers = app.routes.get(TICK_ROUTE);
  assert.ok(handlers, "scheduler tick route is registered");
  const res = responseRecorder();
  for (const handler of handlers) {
    let advanced = false;
    await handler(req, res, () => { advanced = true; });
    if (!advanced) break;
  }
  return res;
}

function memoryRepository() {
  const rows = new Map();
  return {
    async initialize() {},
    async create(task) { rows.set(task.id, structuredClone(task)); return structuredClone(task); },
    async get(id) { const task = rows.get(id); return task ? structuredClone(task) : null; },
    async update(id, task) { rows.set(id, structuredClone(task)); return structuredClone(task); },
    async list() { return [...rows.values()].map(task => structuredClone(task)); }
  };
}

function registry() {
  return {
    get(name) {
      if (name !== "system.health") return null;
      return { name, roles: ["ax"], availability: { state: "available", detail: "local" } };
    },
    approvalRequiredFor() { return { required: false, known: true }; },
    summary() { return { ok: true, count: 1, tools: [{ name: "system.health" }] }; }
  };
}

function tickRequest({ headers = {}, body = {} } = {}) {
  return {
    method: "POST",
    path: "/ax/command/scheduler/tick",
    originalUrl: "/ax/command/scheduler/tick",
    headers,
    body,
    params: {}
  };
}

function assertRefusalCounts(counters, expected, label) {
  assert.deepEqual(
    {
      schedulerProviderResolutions: counters.providerResolutions,
      auditCalls: counters.auditCalls,
      lockAcquisitions: counters.lockAcquisitions,
      ledgerBegins: counters.ledgerBegins,
      runOnceCalls: counters.runOnceCalls
    },
    expected,
    label
  );
}

async function makeHarness({ overrun = true, auditMode = "ok" } = {}) {
  const counters = {
    providerResolutions: 0,
    auditCalls: 0,
    lockAcquisitions: 0,
    ledgerBegins: 0,
    runOnceCalls: 0,
    ownerVerifierCalls: 0,
    ackStoreCalls: 0
  };
  const auditEvents = [];

  const baseTickRuns = createMemoryTickRuns();
  if (overrun) {
    const startedAt = new Date(Date.now() - 120_000).toISOString();
    await baseTickRuns.begin({ runId: "tick_previous_overrun", startedAt });
    await baseTickRuns.finish({
      runId: "tick_previous_overrun",
      outcome: "ok",
      finishedAt: new Date(Date.parse(startedAt) + 90_000).toISOString()
    });
  }
  const tickRuns = {
    ...baseTickRuns,
    async begin(args) {
      counters.ledgerBegins += 1;
      return baseTickRuns.begin(args);
    }
  };

  const baseStore = createMemorySchedulerStore();
  await baseStore.saveSettings({
    enabled: true,
    intervalMs: 300_000,
    nowIso: new Date().toISOString()
  });
  const store = {
    ...baseStore,
    async acquire(args) {
      counters.lockAcquisitions += 1;
      return baseStore.acquire(args);
    }
  };

  const limits = {
    maxConcurrentTasks: 1,
    maxTaskDurationMs: 120_000,
    maxAttempts: 3,
    retryBackoffMs: 30_000,
    maxQueueSize: 100,
    maxTasksPerTick: 1,
    maxTickDurationMs: 60_000,
    failureThreshold: 5,
    staleWorkerMs: 120_000
  };
  const controls = {
    async snapshot() {
      return { ok: true, state: "running", stoppedAt: null, limits: { ...limits } };
    },
    async setLimits(patch) {
      Object.assign(limits, patch);
      return { ok: true, limits: { ...limits } };
    },
    async emergencyStop() {
      return { ok: true, state: "stopped" };
    }
  };
  if (auditMode !== "missing") {
    controls.audit = async entry => {
      counters.auditCalls += 1;
      auditEvents.push(structuredClone(entry));
      if (auditMode === "throw") throw new Error("synthetic audit outage");
      if (auditMode === "reject") return Promise.reject(new Error("synthetic audit rejection"));
      if (auditMode === "false") return { ok: false, code: "audit_failed" };
      if (auditMode === "nonboolean") return true;
      return { ok: true };
    };
  }

  const scheduler = createBoundedScheduler({
    controls,
    tickRuns,
    store,
    settleGraceMs: 0,
    log: quiet,
    runOnce: async () => {
      counters.runOnceCalls += 1;
      return { ok: true };
    }
  });

  const knownDevices = new Map([
    [OWNER_TOKEN, OWNER_ID],
    [OTHER_TOKEN, OTHER_ID],
    [REVOKED_TOKEN, REVOKED_ID]
  ]);
  const verifyDevice = async (token, deviceId) => {
    counters.ownerVerifierCalls += 1;
    if (token === REVOKED_TOKEN) return false;
    return knownDevices.get(token) === deviceId;
  };

  const ownerVerifier = ownerVerifierFromEnv({ env: { HABITAT_OWNER_ATTESTATION_KEY: TEST_OWNER_ATTESTATION_KEY } });
  assert.ok(ownerVerifier, "test owner verifier is configured");
  const consumedNonces = new Set();
  const schedulerAckStore = {
    async consumeAcknowledgement(record) {
      counters.ackStoreCalls += 1;
      if (consumedNonces.has(record.nonce)) return { ok: false, code: "overrun_ack_replayed" };
      consumedNonces.add(record.nonce);
      return { ok: true };
    }
  };

  const app = makeApp();
  registerUniversalCommandRoutes(app, {
    env: {
      HABITAT_AX_BRIDGE_TOKEN: BRIDGE_TOKEN,
      HABITAT_AX_COMMAND_TOKEN: COMMAND_TOKEN,
      AX_SCHEDULER_TOKEN: SCHEDULER_TOKEN
    },
    repository: memoryRepository(),
    registry: registry(),
    verifyDevice,
    ownerDeviceId: OWNER_ID,
    controls,
    schedulerProvider: () => {
      counters.providerResolutions += 1;
      return scheduler;
    },
    ownerVerifier,
    schedulerAckStore,
    schedulerAckFactsProvider: () => scheduler.status(),
    log: quiet
  });

  async function acknowledgement() {
    const status = await scheduler.status();
    const statement = acknowledgementStatement({
      previousRunId: status.lastRun.runId,
      previousStartedAt: status.lastRun.startedAt,
      previousFinishedAt: status.lastRun.finishedAt,
      maxTickDurationMs: status.maxTickDurationMs,
      ownerDeviceId: OWNER_ID
    });
    const signed = ownerVerifier.sign(acknowledgementFields({ previousRunId: status.lastRun.runId, statement }));
    assert.equal(signed.ok, true, "test acknowledgement signs");
    return signed.attestation;
  }

  return {
    counters,
    auditEvents,
    acknowledgement,
    request: options => invoke(app, tickRequest(options))
  };
}

test("M437-01 normal scheduler-token tick remains compatible", async () => {
  const h = await makeHarness({ overrun: false });
  const res = await h.request({ headers: schedulerHeaders, body: { trigger: "cron" } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.ran, true);
  assertRefusalCounts(h.counters, {
    schedulerProviderResolutions: 1,
    auditCalls: 0,
    lockAcquisitions: 1,
    ledgerBegins: 1,
    runOnceCalls: 1
  }, "normal tick resolves once and executes exactly once");
  assert.equal(h.counters.ownerVerifierCalls, 0, "normal tick does not require owner proof");
});

test("M437-02 missing scheduler credentials are rejected", async () => {
  const h = await makeHarness({ overrun: false });
  const res = await h.request({ headers: {}, body: { trigger: "cron" } });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "scheduler_auth_required");
  assertRefusalCounts(h.counters, {
    schedulerProviderResolutions: 0,
    auditCalls: 0,
    lockAcquisitions: 0,
    ledgerBegins: 0,
    runOnceCalls: 0
  }, "missing scheduler credentials refuse before every side effect");
});

test("M437-03 scheduler-token overrun acknowledgement without owner proof is rejected", async () => {
  const h = await makeHarness({ overrun: true });
  const res = await h.request({
    headers: schedulerHeaders,
    body: { trigger: "spoof", acknowledgeOverrun: true }
  });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "owner_required");
  assertRefusalCounts(h.counters, {
    schedulerProviderResolutions: 0,
    auditCalls: 0,
    lockAcquisitions: 0,
    ledgerBegins: 0,
    runOnceCalls: 0
  }, "scheduler token alone cannot acknowledge an overrun");
  assert.equal(h.counters.ownerVerifierCalls, 0);
});

test("M437-04 Ax command-token acknowledgement is rejected even with valid owner headers", async () => {
  const h = await makeHarness({ overrun: true });
  const res = await h.request({
    headers: { ...commandHeaders, ...schedulerHeaders, ...ownerHeaders },
    body: { acknowledgeOverrun: true, trigger: "owner-ack" }
  });
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, "command_token_cannot_approve");
  assertRefusalCounts(h.counters, {
    schedulerProviderResolutions: 0,
    auditCalls: 0,
    lockAcquisitions: 0,
    ledgerBegins: 0,
    runOnceCalls: 0
  }, "command token cannot approve an overrun acknowledgement");
  assert.equal(h.counters.ownerVerifierCalls, 0, "command token is rejected before device verification");
});

test("M437-05 missing owner-device headers are rejected", async () => {
  const h = await makeHarness({ overrun: true });
  const res = await h.request({
    headers: bridgeHeaders,
    body: { acknowledgeOverrun: true, trigger: "owner-ack" }
  });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "owner_required");
  assertRefusalCounts(h.counters, {
    schedulerProviderResolutions: 0,
    auditCalls: 0,
    lockAcquisitions: 0,
    ledgerBegins: 0,
    runOnceCalls: 0
  }, "missing owner-device headers refuse before every side effect");
});

test("M437-06 invalid owner-device token is rejected", async () => {
  const h = await makeHarness({ overrun: true });
  const res = await h.request({
    headers: {
      ...schedulerHeaders,
      "x-owner-device-id": OWNER_ID,
      "x-owner-device-token": "invalid-owner-token"
    },
    body: { acknowledgeOverrun: true, trigger: "owner-ack" }
  });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "owner_invalid");
  assertRefusalCounts(h.counters, {
    schedulerProviderResolutions: 0,
    auditCalls: 0,
    lockAcquisitions: 0,
    ledgerBegins: 0,
    runOnceCalls: 0
  }, "invalid owner token refuses before every side effect");
  assert.equal(h.counters.ownerVerifierCalls, 1);
});

test("M437-07 revoked device is rejected", async () => {
  const h = await makeHarness({ overrun: true });
  const res = await h.request({
    headers: {
      ...schedulerHeaders,
      "x-owner-device-id": REVOKED_ID,
      "x-owner-device-token": REVOKED_TOKEN
    },
    body: { acknowledgeOverrun: true, trigger: "owner-ack" }
  });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "owner_invalid");
  assertRefusalCounts(h.counters, {
    schedulerProviderResolutions: 0,
    auditCalls: 0,
    lockAcquisitions: 0,
    ledgerBegins: 0,
    runOnceCalls: 0
  }, "revoked device refuses before every side effect");
  assert.equal(h.counters.ownerVerifierCalls, 1);
});

test("M437-08 non-owner device is rejected", async () => {
  const h = await makeHarness({ overrun: true });
  const res = await h.request({
    headers: {
      ...schedulerHeaders,
      "x-owner-device-id": OTHER_ID,
      "x-owner-device-token": OTHER_TOKEN
    },
    body: { acknowledgeOverrun: true, trigger: "owner-ack" }
  });
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, "not_owner");
  assertRefusalCounts(h.counters, {
    schedulerProviderResolutions: 0,
    auditCalls: 0,
    lockAcquisitions: 0,
    ledgerBegins: 0,
    runOnceCalls: 0
  }, "non-owner device refuses before every side effect");
  assert.equal(h.counters.ownerVerifierCalls, 1);
});

test("M437-09 valid owner proof permits the acknowledgement path", async () => {
  const h = await makeHarness({ overrun: true });
  const attestation = await h.acknowledgement();
  const res = await h.request({
    headers: { ...schedulerHeaders, ...ownerHeaders },
    body: { acknowledgeOverrun: true, trigger: "owner-ack", attestation }
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.ran, true);
  assertRefusalCounts(h.counters, {
    schedulerProviderResolutions: 1,
    auditCalls: 1,
    lockAcquisitions: 1,
    ledgerBegins: 1,
    runOnceCalls: 1
  }, "valid owner proof permits exactly one audited acknowledgement tick");
  assert.equal(h.counters.ownerVerifierCalls, 1);
  assert.equal(h.auditEvents[0].event, "scheduler.duration_exceeded_acknowledged");
  assert.equal(h.auditEvents[0].outcome, "allowed");
  assert.match(h.auditEvents[0].detail, /ackKey=[0-9a-f]{64}/);
  assert.equal(h.auditEvents[0].detail.includes(attestation.mac), false, "audit detail never includes the MAC");
  assert.equal(h.counters.ackStoreCalls, 1);
});

test("M437-10 audit returns ok:false so no execution occurs", async () => {
  const h = await makeHarness({ overrun: true, auditMode: "false" });
  const attestation = await h.acknowledgement();
  const res = await h.request({
    headers: { ...schedulerHeaders, ...ownerHeaders },
    body: { acknowledgeOverrun: true, trigger: "owner-ack", attestation }
  });
  assert.equal(res.body.code, "overrun_ack_audit_failed");
  assertRefusalCounts(h.counters, {
    schedulerProviderResolutions: 1,
    auditCalls: 1,
    lockAcquisitions: 0,
    ledgerBegins: 0,
    runOnceCalls: 0
  }, "audit {ok:false} refuses before lock, ledger and runOnce");
});

test("M437-11 audit throws or rejects so no execution occurs", async () => {
  for (const auditMode of ["throw", "reject"]) {
    const h = await makeHarness({ overrun: true, auditMode });
    const attestation = await h.acknowledgement();
    const res = await h.request({
      headers: { ...schedulerHeaders, ...ownerHeaders },
      body: { acknowledgeOverrun: true, trigger: "owner-ack", attestation }
    });
    assert.equal(res.body.code, "overrun_ack_audit_failed", auditMode + " audit refusal code");
    assertRefusalCounts(h.counters, {
      schedulerProviderResolutions: 1,
      auditCalls: 1,
      lockAcquisitions: 0,
      ledgerBegins: 0,
      runOnceCalls: 0
    }, auditMode + " audit refuses before lock, ledger and runOnce");
  }
});

test("M437-12 audit function missing so no execution occurs", async () => {
  const h = await makeHarness({ overrun: true, auditMode: "missing" });
  const attestation = await h.acknowledgement();
  const res = await h.request({
    headers: { ...schedulerHeaders, ...ownerHeaders },
    body: { acknowledgeOverrun: true, trigger: "owner-ack", attestation }
  });
  assert.equal(res.body.code, "overrun_ack_audit_failed");
  assertRefusalCounts(h.counters, {
    schedulerProviderResolutions: 1,
    auditCalls: 0,
    lockAcquisitions: 0,
    ledgerBegins: 0,
    runOnceCalls: 0
  }, "missing audit refuses before lock, ledger and runOnce");
});

test("M437-13 audit succeeds with no more than one execution", async () => {
  const h = await makeHarness({ overrun: true, auditMode: "ok" });
  const attestation = await h.acknowledgement();
  const res = await h.request({
    headers: { ...schedulerHeaders, ...ownerHeaders },
    body: { acknowledgeOverrun: true, trigger: "owner-ack", attestation }
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(h.counters.runOnceCalls, 1, "runOnce executes exactly once");
  assert.equal(h.counters.ledgerBegins, 1, "the ledger begins once");
  assert.equal(h.counters.lockAcquisitions, 1, "the lease is acquired once");
  assert.ok(h.counters.runOnceCalls <= 1, "no duplicate execution");
  assert.equal(h.counters.auditCalls, 1);
});

test("M437-14 audit actor is the verified owner identity, not trigger or body", async () => {
  const h = await makeHarness({ overrun: true, auditMode: "ok" });
  const attestation = await h.acknowledgement();
  const res = await h.request({
    headers: { ...schedulerHeaders, ...ownerHeaders },
    body: {
      acknowledgeOverrun: true,
      trigger: "spoofed-trigger",
      actor: "owner:attacker",
      by: "owner:attacker",
      attestation
    }
  });
  assert.equal(res.statusCode, 200);
  const ackAudit = h.auditEvents.find(entry => entry.event === "scheduler.duration_exceeded_acknowledged");
  assert.ok(ackAudit, "acknowledgement audit event was recorded");
  assert.equal(ackAudit.actor, "owner:" + OWNER_ID);
  assert.notEqual(ackAudit.actor, "spoofed-trigger");
  assert.notEqual(ackAudit.actor, "owner:attacker");
  assertRefusalCounts(h.counters, {
    schedulerProviderResolutions: 1,
    auditCalls: 1,
    lockAcquisitions: 1,
    ledgerBegins: 1,
    runOnceCalls: 1
  }, "verified owner actor permits one audited execution");
});

test("M437-15 non-boolean acknowledgement values do not trigger owner acknowledgement", async () => {
  for (const value of ["true", 1, 0, {}, [], false, null, undefined]) {
    const h = await makeHarness({ overrun: true });
    const res = await h.request({
      headers: schedulerHeaders,
      body: { trigger: "cron", acknowledgeOverrun: value }
    });
    // Without owner headers, a value treated as a real acknowledgement would be refused with
    // owner_required before provider resolution. Instead it stays on the normal overrun refusal.
    assert.equal(res.body.code, "duration_exceeded", "non-boolean value: " + String(value));
    assert.equal(h.counters.ownerVerifierCalls, 0, "owner proof is not requested for " + String(value));
    assertRefusalCounts(h.counters, {
      schedulerProviderResolutions: 1,
      auditCalls: 1,
      lockAcquisitions: 0,
      ledgerBegins: 0,
      runOnceCalls: 0
    }, "non-boolean acknowledgement stays a normal overrun refusal: " + String(value));
  }
});
