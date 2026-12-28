import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { registerUniversalCommandRoutes } from "../../command-routes.mjs";
import { createBoundedScheduler, createMemorySchedulerStore } from "../../ax-bounded-scheduler.mjs";
import { createMemoryTickRuns } from "../../ax-tick-run-repository.mjs";
import { createSchedulerCompat } from "../../ax-scheduler-compat.mjs";
import { ownerVerifierFromEnv } from "../../ax-owner-attestation.mjs";
import {
  ACK_TTL_MS,
  acknowledgementFields,
  acknowledgementStatement,
  buildAcknowledgementProof,
  factsFromStatus
} from "../../ax-scheduler-overrun-ack.mjs";
import { createSchedulerOverrunAckRepository } from "../../d1-scheduler-overrun-ack-repository.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const TEST_OWNER_ATTESTATION_KEY = "m441-test-only-owner-attestation-key-0123456789";
export const TEST_OWNER_ID = "owner-phone";
export const TEST_OWNER_TOKEN = "m441-owner-device-token";
export const OTHER_OWNER_ID = "other-phone";
export const OTHER_OWNER_TOKEN = "m441-other-device-token";
export const BRIDGE_TOKEN = "m441-bridge-secret";
export const COMMAND_TOKEN = "m441-command-secret";
export const SCHEDULER_TOKEN = "m441-scheduler-secret";
export const TICK_ROUTE = "POST /ax/command/scheduler/tick";
export const quietLog = { log() {}, warn() {}, error() {} };

export const ownerHeaders = {
  "x-owner-device-id": TEST_OWNER_ID,
  "x-owner-device-token": TEST_OWNER_TOKEN
};
export const schedulerHeaders = { "x-scheduler-token": SCHEDULER_TOKEN };
export const ownerSchedulerHeaders = { ...schedulerHeaders, ...ownerHeaders };

export function makeTestOwnerVerifier({ now = () => Date.now(), env = null } = {}) {
  const verifier = ownerVerifierFromEnv({
    env: env || { HABITAT_OWNER_ATTESTATION_KEY: TEST_OWNER_ATTESTATION_KEY },
    now
  });
  assert.ok(verifier, "test owner verifier is configured");
  return verifier;
}

export function overrunFacts({ runId = "run_overrun", startedAt, finishedAt, maxTickDurationMs = 60_000 } = {}) {
  const end = finishedAt || new Date(Date.now() - 30_000).toISOString();
  const start = startedAt || new Date(Date.parse(end) - 90_000).toISOString();
  return { previousRunId: runId, previousStartedAt: start, previousFinishedAt: end, maxTickDurationMs, overrun: true, durationMs: 90_000 };
}

export function signOverrun(facts, { verifier, ownerDeviceId = TEST_OWNER_ID } = {}) {
  const activeVerifier = verifier || makeTestOwnerVerifier();
  const statement = acknowledgementStatement({
    previousRunId: facts.previousRunId,
    previousStartedAt: facts.previousStartedAt,
    previousFinishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    ownerDeviceId
  });
  const signed = activeVerifier.sign(acknowledgementFields({ previousRunId: facts.previousRunId, statement }));
  assert.equal(signed.ok, true, JSON.stringify(signed));
  return { acknowledgeOverrun: true, attestation: signed.attestation };
}

export function buildProofForRun({
  runId,
  startedAt,
  finishedAt,
  maxTickDurationMs,
  ownerDeviceId = TEST_OWNER_ID,
  nowMs = Date.now(),
  keyId = "owner-1"
}) {
  const issuedAt = new Date(nowMs).toISOString();
  const statement = acknowledgementStatement({
    previousRunId: runId,
    previousStartedAt: startedAt,
    previousFinishedAt: finishedAt,
    maxTickDurationMs,
    ownerDeviceId
  });
  return buildAcknowledgementProof({
    keyId,
    nonce: randomBytes(12).toString("hex"),
    ownerDeviceId,
    issuedAt,
    expiresAt: new Date(nowMs + ACK_TTL_MS).toISOString(),
    statement
  });
}

export function createSqliteAckDatabase() {
  const db = new DatabaseSync(":memory:");
  const sql = readFileSync(path.join(ROOT, "migrations", "0036_ax_scheduler_overrun_ack_nonces.sql"), "utf8");
  db.exec(sql);
  return db;
}

export function sqliteQuery(db) {
  return async (sql, params = []) => db.prepare(sql).all(...params);
}

export function createSqliteAckStore(db, counters = null) {
  const repository = createSchedulerOverrunAckRepository({ query: sqliteQuery(db) });
  return {
    async consumeAcknowledgement(record) {
      if (counters) counters.storeCalls += 1;
      const result = await repository.consumeAcknowledgement(record);
      if (counters && result.code === "overrun_ack_replayed") counters.storeReplay += 1;
      return result;
    }
  };
}

function makeApp() {
  const routes = new Map();
  return {
    routes,
    get(routePath, ...handlers) { routes.set("GET " + routePath, handlers); },
    post(routePath, ...handlers) { routes.set("POST " + routePath, handlers); }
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

/**
 * Full route -> compat -> bounded scheduler fixture. The route facts provider returns a frozen
 * snapshot by default so replay and concurrency tests are deterministic; pass frozenFacts:false to
 * use live bounded status. The default scheduler store is local SQLite with migration 0036 applied.
 */
export async function makeAckHarness({
  overrun = true,
  auditMode = "ok",
  controlState = "running",
  db = null,
  storeMode = "ok",
  missingScheduler = false,
  frozenFacts = true,
  fixedStatus = null,
  factsProvider = null,
  overrunTimes = null,
  overrunRunId = "tick_previous_overrun",
  ownerVerifier = null,
  routeNow = null,
  testKey = TEST_OWNER_ATTESTATION_KEY
} = {}) {
  const counters = {
    providerResolutions: 0,
    auditCalls: 0,
    lockAcquisitions: 0,
    ledgerBegins: 0,
    runOnceCalls: 0,
    deviceVerifications: 0,
    storeCalls: 0,
    storeReplay: 0
  };
  const auditEvents = [];
  const baseTickRuns = createMemoryTickRuns();
  if (overrun) {
    const times = overrunTimes || { startedAt: new Date(Date.now() - 120_000).toISOString(), finishedAt: new Date(Date.now() - 30_000).toISOString() };
    await baseTickRuns.begin({ runId: overrunRunId, startedAt: times.startedAt });
    await baseTickRuns.finish({
      runId: overrunRunId,
      outcome: "ok",
      finishedAt: times.finishedAt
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
  await baseStore.saveSettings({ enabled: true, intervalMs: 300_000, nowIso: new Date().toISOString() });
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
  const controlStateRef = { state: controlState };
  const controls = {
    async snapshot() {
      return { ok: true, state: controlStateRef.state, stoppedAt: controlStateRef.state === "stopped" ? new Date().toISOString() : null, limits: { ...limits } };
    },
    async setLimits(patch) {
      Object.assign(limits, patch);
      return { ok: true, limits: { ...limits } };
    },
    async emergencyStop() {
      controlStateRef.state = "stopped";
      return { ok: true, state: "stopped" };
    }
  };
  const audit = { mode: auditMode };
  if (audit.mode !== "missing") {
    controls.audit = async entry => {
      counters.auditCalls += 1;
      auditEvents.push(structuredClone(entry));
      if (audit.mode === "throw") throw new Error("synthetic audit outage");
      if (audit.mode === "reject") return Promise.reject(new Error("synthetic audit rejection"));
      if (audit.mode === "false") return { ok: false, code: "audit_failed" };
      if (audit.mode === "nonboolean") return true;
      return { ok: true };
    };
  }
  const scheduler = createBoundedScheduler({
    controls,
    tickRuns,
    store,
    settleGraceMs: 0,
    log: quietLog,
    runOnce: async () => {
      counters.runOnceCalls += 1;
      return { ok: true };
    }
  });
  const compat = createSchedulerCompat({ bounded: scheduler, legacy: null, intervalMs: 300_000, log: quietLog });
  const verifier = ownerVerifier || (testKey === null
    ? null
    : makeTestOwnerVerifier({ env: { HABITAT_OWNER_ATTESTATION_KEY: testKey } }));
  const statusBefore = await scheduler.status();
  let ackStore;
  if (storeMode === "missing") {
    ackStore = null;
  } else if (storeMode === "throw") {
    ackStore = { async consumeAcknowledgement() { counters.storeCalls += 1; throw new Error("synthetic store outage"); } };
  } else if (storeMode === "malformed") {
    ackStore = { async consumeAcknowledgement() { counters.storeCalls += 1; return { ok: false, code: "unexpected" }; } };
  } else if (storeMode === "unavailable") {
    ackStore = { async consumeAcknowledgement() { counters.storeCalls += 1; return { ok: false, code: "overrun_ack_replay_unavailable" }; } };
  } else if (db) {
    ackStore = createSqliteAckStore(db, counters);
  } else {
    const consumed = new Set();
    ackStore = {
      async consumeAcknowledgement(record) {
        counters.storeCalls += 1;
        if (record.nonce === "force-unavailable") return { ok: false, code: "overrun_ack_replay_unavailable" };
        if (consumed.has(record.nonce)) {
          counters.storeReplay += 1;
          return { ok: false, code: "overrun_ack_replayed" };
        }
        consumed.add(record.nonce);
        return { ok: true };
      }
    };
  }
  let factsSource = factsProvider;
  if (!factsSource) {
    if (fixedStatus) factsSource = () => fixedStatus;
    else if (frozenFacts) factsSource = () => statusBefore;
    else factsSource = () => scheduler.status();
  }
  const app = makeApp();
  registerUniversalCommandRoutes(app, {
    env: {
      HABITAT_AX_BRIDGE_TOKEN: BRIDGE_TOKEN,
      HABITAT_AX_COMMAND_TOKEN: COMMAND_TOKEN,
      AX_SCHEDULER_TOKEN: SCHEDULER_TOKEN
    },
    repository: memoryRepository(),
    registry: registry(),
    verifyDevice: async (token, deviceId) => {
      counters.deviceVerifications += 1;
      return token === TEST_OWNER_TOKEN && deviceId === TEST_OWNER_ID;
    },
    ownerDeviceIds: [TEST_OWNER_ID],
    controls,
    schedulerProvider: () => {
      counters.providerResolutions += 1;
      return missingScheduler ? null : compat;
    },
    ownerVerifier: verifier,
    schedulerAckStore: ackStore,
    schedulerAckFactsProvider: (...args) => factsSource(...args),
    now: routeNow || (() => Date.now()),
    log: quietLog
  });
  const initialFacts = factsFromStatus(statusBefore);
  return {
    counters,
    auditEvents,
    ownerVerifier: verifier,
    statusBefore,
    initialFacts,
    scheduler,
    compat,
    tickRuns,
    baseStore,
    controls,
    setAuditMode(mode) { audit.mode = mode; },
    setControlState(state) { controlStateRef.state = state; },
    setFactsProvider(provider) { factsSource = provider; },
    sign(ownerDeviceId = TEST_OWNER_ID) { return signOverrun(initialFacts, { verifier, ownerDeviceId }); },
    signFor(facts, ownerDeviceId = TEST_OWNER_ID) { return signOverrun(facts, { verifier, ownerDeviceId }); },
    request(options) { return invoke(app, tickRequest(options)); }
  };
}
