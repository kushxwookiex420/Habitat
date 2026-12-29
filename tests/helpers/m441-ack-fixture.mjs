import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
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
  ACK_OPERATION,
  ACK_TTL_MS,
  acknowledgementFields,
  acknowledgementStatement,
  buildAcknowledgementProof,
  controlEventIdFor,
  factsFromStatus,
  sha256Hex
} from "../../ax-scheduler-overrun-ack.mjs";
import { createSchedulerOverrunAckRepository } from "../../d1-scheduler-overrun-ack-repository.mjs";
import { CONTROL_EVENT_TABLE_SQL } from "../../ax-control-repository.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const TEST_OWNER_ATTESTATION_KEY = "m441-test-only-owner-attestation-key-0123456789";
export const TEST_OWNER_ID = "owner-phone";
export const TEST_OWNER_TOKEN = "m441-owner-device-token";
export const OTHER_OWNER_ID = "other-phone";
export const OTHER_OWNER_TOKEN = "m441-other-device-token";
export const BRIDGE_TOKEN = "m441-bridge-secret";
export const COMMAND_TOKEN = "m441-command-secret";
export const SCHEDULER_TOKEN = "m441-scheduler-secret";
export const ACK_ROUTE = "POST /ax/command/scheduler/overrun/acknowledge";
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
  const nonce = randomBytes(12).toString("hex");
  const statement = acknowledgementStatement({
    previousRunId: runId,
    previousStartedAt: startedAt,
    previousFinishedAt: finishedAt,
    maxTickDurationMs,
    ownerDeviceId
  });
  const proof = buildAcknowledgementProof({
    keyId,
    nonce,
    ownerDeviceId,
    issuedAt,
    expiresAt: new Date(nowMs + ACK_TTL_MS).toISOString(),
    statement
  });
  // Direct bounded-scheduler tests supply an already-claimed acknowledgement shape. The route
  // builds this shape from the durable 0037 claim, never from caller input.
  return {
    ...proof,
    operation: ACK_OPERATION,
    previousRunId: runId,
    previousStartedAt: startedAt,
    previousFinishedAt: finishedAt,
    maxTickDurationMs,
    acknowledgedAt: issuedAt,
    claimToken: "test-claim-" + randomUUID(),
    claimRunId: "test-claim-run-" + randomUUID(),
    claimedBy: "scheduler:tick",
    claimedAt: issuedAt
  };
}

export function createSqliteAckDatabase() {
  const db = new DatabaseSync(":memory:");
  const sql = readFileSync(path.join(ROOT, "migrations", "0036_ax_scheduler_overrun_ack_nonces.sql"), "utf8");
  db.exec(sql);
  return db;
}

export function applyClaimsMigration(db) {
  const sql = readFileSync(path.join(ROOT, "migrations", "0037_ax_scheduler_overrun_ack_claims.sql"), "utf8");
  db.exec(sql);
  return db;
}

export function applyConfirmationsMigration(db) {
  const sql = readFileSync(path.join(ROOT, "migrations", "0038_ax_scheduler_overrun_ack_confirmations.sql"), "utf8");
  db.exec(sql);
  return db;
}

export function createSqliteAckClaimsDatabase() {
  const db = applyConfirmationsMigration(applyClaimsMigration(createSqliteAckDatabase()));
  db.exec(CONTROL_EVENT_TABLE_SQL);
  return db;
}

export function sqliteQuery(db) {
  return async (sql, params = []) => db.prepare(sql).all(...params);
}

export function createSqliteAckStore(db, counters = null) {
  const repository = createSchedulerOverrunAckRepository({ query: sqliteQuery(db) });
  return {
    async beginAcknowledgement(record) {
      if (counters) counters.storeCalls += 1;
      const result = await repository.beginAcknowledgement(record);
      if (counters && result.code === "overrun_ack_replayed") counters.storeReplay += 1;
      return result;
    },
    async prepareAcknowledgementConfirmation(confirmation) {
      if (counters) counters.prepareCalls += 1;
      return repository.prepareAcknowledgementConfirmation(confirmation);
    },
    async getAcknowledgementConfirmation(confirmation) {
      if (counters) counters.getCalls += 1;
      return repository.getAcknowledgementConfirmation(confirmation);
    },
    async confirmAcknowledgement(confirmation) {
      if (counters) counters.confirmCalls += 1;
      return repository.confirmAcknowledgement(confirmation);
    },
    async claimAcknowledgement(request) {
      if (counters) counters.claimCalls += 1;
      const result = await repository.claimAcknowledgement(request);
      if (counters && result.code === "overrun_ack_replayed") counters.claimReplay += 1;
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

function requestFor(routePath, { headers = {}, body = {} } = {}) {
  return {
    method: "POST",
    path: routePath,
    originalUrl: routePath,
    headers,
    body,
    params: {}
  };
}

async function invoke(app, req) {
  const key = String(req.method || "POST") + " " + String(req.path || "");
  const handlers = app.routes.get(key);
  assert.ok(handlers, "route is registered: " + key);
  const res = responseRecorder();
  for (const handler of handlers) {
    let advanced = false;
    await handler(req, res, () => { advanced = true; });
    if (!advanced) break;
  }
  return res;
}

function memoryAckStore(counters) {
  const consumed = new Map();
  const confirmations = new Map();
  const claimed = new Map();
  const sameFacts = (record, request) =>
    record.previousRunId === request.previousRunId &&
    record.previousStartedAt === request.previousStartedAt &&
    record.previousFinishedAt === request.previousFinishedAt &&
    record.maxTickDurationMs === request.maxTickDurationMs;
  const isConfirmed = nonce => confirmations.get(nonce)?.state === "confirmed";
  function claimFailure(request) {
    const matching = [...consumed.values()].filter(record => sameFacts(record, request));
    if ([...claimed.values()].some(claim => sameFacts(claim, request))) return { ok: false, code: "overrun_ack_replayed" };
    const nowIso = new Date(request.nowMs).toISOString();
    const allowed = [...(request.allowedOwnerDeviceIds || [])];
    const eligible = matching.filter(record =>
      record.expiresAt > nowIso &&
      isConfirmed(record.nonce) &&
      allowed.includes(record.ownerDeviceId) &&
      !claimed.has(record.nonce));
    if (eligible.length > 0) return { ok: false, code: "overrun_ack_owner_required" };
    if (matching.some(record => record.expiresAt > nowIso && !isConfirmed(record.nonce))) {
      return { ok: false, code: "overrun_ack_confirmation_required" };
    }
    if (matching.some(record => record.expiresAt <= nowIso)) return { ok: false, code: "overrun_ack_expired" };
    if ([...consumed.values()].some(record => !matching.includes(record))) return { ok: false, code: "overrun_ack_binding_mismatch" };
    return { ok: false, code: "overrun_ack_required" };
  }
  return {
    async beginAcknowledgement(record) {
      counters.storeCalls += 1;
      if (record.nonce === "force-unavailable") return { ok: false, code: "overrun_ack_replay_unavailable" };
      if (consumed.has(record.nonce)) {
        counters.storeReplay += 1;
        return { ok: false, code: "overrun_ack_replayed" };
      }
      consumed.set(record.nonce, structuredClone(record));
      return { ok: true, nonce: record.nonce, ackKey: record.ackKey, state: "pending" };
    },
    async prepareAcknowledgementConfirmation(confirmation) {
      counters.prepareCalls = (counters.prepareCalls || 0) + 1;
      const record = consumed.get(confirmation?.nonce);
      if (!record || record.ackKey !== confirmation.ackKey || record.statementHash !== confirmation.statementHash) {
        return { ok: false, code: "overrun_ack_confirmation_unavailable" };
      }
      if (confirmations.has(record.nonce)) return { ok: false, code: "overrun_ack_replayed" };
      if (record.expiresAt <= confirmation.preparedAt) return { ok: false, code: "overrun_ack_expired" };
      const audit = structuredClone(confirmation.audit);
      confirmations.set(record.nonce, {
        nonce: record.nonce, ackKey: record.ackKey, statementHash: record.statementHash,
        state: "prepared", audit, preparedAt: confirmation.preparedAt,
        auditedAt: null, confirmedAt: null
      });
      return { ok: true, nonce: record.nonce, ackKey: record.ackKey, statementHash: record.statementHash, state: "prepared", preparedAt: confirmation.preparedAt, audit };
    },
    async getAcknowledgementConfirmation(confirmation) {
      counters.getCalls = (counters.getCalls || 0) + 1;
      const record = confirmations.get(confirmation?.nonce);
      if (!record) return { ok: false, code: "overrun_ack_confirmation_absent" };
      if (record.ackKey !== confirmation.ackKey || record.statementHash !== confirmation.statementHash) {
        return { ok: false, code: "overrun_ack_confirmation_unavailable" };
      }
      return { ok: true, ...structuredClone(record) };
    },
    async confirmAcknowledgement(confirmation) {
      counters.confirmCalls += 1;
      const record = consumed.get(confirmation?.nonce);
      const stored = confirmations.get(confirmation?.nonce);
      if (!record || !stored || record.ackKey !== confirmation.ackKey || record.statementHash !== confirmation.statementHash) {
        return { ok: false, code: "overrun_ack_confirmation_unavailable" };
      }
      if (stored.state === "confirmed") return { ok: false, code: "overrun_ack_replayed" };
      if (record.expiresAt <= confirmation.confirmedAt) return { ok: false, code: "overrun_ack_expired" };
      stored.state = "confirmed";
      stored.auditedAt = confirmation.confirmedAt;
      stored.confirmedAt = confirmation.confirmedAt;
      return { ok: true, nonce: record.nonce, ackKey: record.ackKey, statementHash: record.statementHash, confirmedAt: confirmation.confirmedAt, state: "confirmed" };
    },
    async claimAcknowledgement(request) {
      counters.claimCalls += 1;
      const matching = [...consumed.values()].filter(record =>
        record.previousRunId === request.previousRunId &&
        record.previousStartedAt === request.previousStartedAt &&
        record.previousFinishedAt === request.previousFinishedAt &&
        record.maxTickDurationMs === request.maxTickDurationMs);
      const allowed = [...(request.allowedOwnerDeviceIds || [])];
      const nowIso = new Date(request.nowMs).toISOString();
      const eligible = matching
        .filter(record => record.expiresAt > nowIso && isConfirmed(record.nonce) && allowed.includes(record.ownerDeviceId) && !claimed.has(record.nonce))
        .sort((a, b) => String(b.consumedAt).localeCompare(String(a.consumedAt)) || String(a.nonce).localeCompare(String(b.nonce)));
      if ([...claimed.values()].some(claim => sameFacts(claim, request))) return { ok: false, code: "overrun_ack_replayed" };
      if (eligible.length === 0) return claimFailure(request);
      const record = eligible[0];
      claimed.set(record.nonce, structuredClone(record));
      const statement = acknowledgementStatement({
        previousRunId: record.previousRunId,
        previousStartedAt: record.previousStartedAt,
        previousFinishedAt: record.previousFinishedAt,
        maxTickDurationMs: record.maxTickDurationMs,
        ownerDeviceId: record.ownerDeviceId
      });
      return {
        ok: true,
        acknowledgement: {
          ...structuredClone(record),
          statement,
          statementHash: sha256Hex(statement),
          acknowledgedAt: record.consumedAt,
          claimToken: request.claimToken,
          claimRunId: request.claimRunId,
          claimedBy: request.claimedBy,
          claimedAt: request.claimedAt
        }
      };
    }
  };
}

/**
 * Full route -> compat -> bounded scheduler fixture. The route facts provider returns a frozen
 * snapshot by default so replay and concurrency tests are deterministic; pass frozenFacts:false to
 * use live bounded status. Pass a SQLite database with 0036+0037+0038 applied for the real repository.
 */
export async function makeAckHarness({
  overrun = true,
  auditMode = "ok",
  controlState = "running",
  db = null,
  storeMode = "ok",
  wrapAckStore = null,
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
    storeReplay: 0,
    prepareCalls: 0,
    getCalls: 0,
    confirmCalls: 0,
    claimCalls: 0,
    claimReplay: 0
  };
  const auditEvents = [];
  const auditDedupeSeen = new Set();
  if (db) db.exec(CONTROL_EVENT_TABLE_SQL);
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
    const cleanAudit = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
    controls.audit = async entry => {
      counters.auditCalls += 1;
      if (audit.mode === "throw" || (audit.mode === "second-throw" && counters.auditCalls === 2)) throw new Error("synthetic audit outage");
      if (audit.mode === "reject" || (audit.mode === "second-reject" && counters.auditCalls === 2)) return Promise.reject(new Error("synthetic audit rejection"));
      if (audit.mode === "false" || (audit.mode === "second-false" && counters.auditCalls === 2)) return { ok: false, code: "audit_failed" };
      if (audit.mode === "nonboolean" || (audit.mode === "second-nonboolean" && counters.auditCalls === 2)) return true;
      const cleaned = {
        event: cleanAudit(entry?.event, 80),
        actor: cleanAudit(entry?.actor, 80) || "system",
        subject: entry?.subject === null || entry?.subject === undefined ? null : cleanAudit(entry.subject, 160),
        detail: entry?.detail === null || entry?.detail === undefined ? null : cleanAudit(entry.detail, 500),
        outcome: entry?.outcome === null || entry?.outcome === undefined ? null : cleanAudit(entry.outcome, 60)
      };
      const fallbackKey = [cleaned.event, cleaned.actor, cleaned.subject || "", cleaned.outcome || "", new Date().toISOString(), counters.auditCalls].join(":");
      const dedupeKey = cleanAudit(entry?.dedupeKey || fallbackKey, 160);
      const eventId = cleanAudit(entry?.eventId, 40) || controlEventIdFor(dedupeKey);
      if (auditDedupeSeen.has(dedupeKey)) return { ok: true, inserted: false, duplicate: true };
      if (db) {
        const inserted = db.prepare(
          "INSERT INTO habitat_ax_control_events (event_id, event, actor, subject, detail, outcome, dedupe_key, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(dedupe_key) DO NOTHING RETURNING event_id"
        ).all(eventId, cleaned.event, cleaned.actor, cleaned.subject, cleaned.detail, cleaned.outcome, dedupeKey, new Date().toISOString());
        if (!inserted.length) return { ok: true, inserted: false, duplicate: true };
      }
      auditDedupeSeen.add(dedupeKey);
      auditEvents.push(structuredClone({ ...entry, ...cleaned, eventId, dedupeKey }));
      return { ok: true, inserted: true, duplicate: false };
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
    ackStore = {
      async beginAcknowledgement() { counters.storeCalls += 1; throw new Error("synthetic store outage"); },
      async prepareAcknowledgementConfirmation() { counters.prepareCalls += 1; throw new Error("synthetic store outage"); },
      async getAcknowledgementConfirmation() { counters.getCalls += 1; throw new Error("synthetic store outage"); },
      async confirmAcknowledgement() { counters.confirmCalls += 1; throw new Error("synthetic store outage"); },
      async claimAcknowledgement() { counters.claimCalls += 1; throw new Error("synthetic store outage"); }
    };
  } else if (storeMode === "malformed") {
    ackStore = {
      async beginAcknowledgement() { counters.storeCalls += 1; return { ok: false, code: "unexpected" }; },
      async prepareAcknowledgementConfirmation() { counters.prepareCalls += 1; return { ok: false, code: "unexpected" }; },
      async getAcknowledgementConfirmation() { counters.getCalls += 1; return { ok: false, code: "unexpected" }; },
      async confirmAcknowledgement() { counters.confirmCalls += 1; return { ok: false, code: "unexpected" }; },
      async claimAcknowledgement() { counters.claimCalls += 1; return { ok: false, code: "unexpected" }; }
    };
  } else if (storeMode === "unavailable") {
    ackStore = {
      async beginAcknowledgement() { counters.storeCalls += 1; return { ok: false, code: "overrun_ack_replay_unavailable" }; },
      async prepareAcknowledgementConfirmation() { counters.prepareCalls += 1; return { ok: false, code: "overrun_ack_confirmation_unavailable" }; },
      async getAcknowledgementConfirmation() { counters.getCalls += 1; return { ok: false, code: "overrun_ack_confirmation_unavailable" }; },
      async confirmAcknowledgement() { counters.confirmCalls += 1; return { ok: false, code: "overrun_ack_confirmation_unavailable" }; },
      async claimAcknowledgement() { counters.claimCalls += 1; return { ok: false, code: "overrun_ack_claim_unavailable" }; }
    };
  } else if (storeMode === "begin-throw" || storeMode === "begin-fail" ||
             storeMode === "confirm-throw" || storeMode === "confirm-fail" || storeMode === "confirm-malformed") {
    ackStore = db ? createSqliteAckStore(db, counters) : memoryAckStore(counters);
    if (storeMode === "begin-throw") ackStore.beginAcknowledgement = async () => { counters.storeCalls += 1; throw new Error("synthetic begin outage"); };
    if (storeMode === "begin-fail") ackStore.beginAcknowledgement = async () => { counters.storeCalls += 1; return { ok: false, code: "overrun_ack_replay_unavailable" }; };
    if (storeMode === "confirm-throw") ackStore.confirmAcknowledgement = async () => { counters.confirmCalls += 1; throw new Error("synthetic confirm outage"); };
    if (storeMode === "confirm-fail") ackStore.confirmAcknowledgement = async () => { counters.confirmCalls += 1; return { ok: false, code: "overrun_ack_confirmation_unavailable" }; };
    if (storeMode === "confirm-malformed") ackStore.confirmAcknowledgement = async () => { counters.confirmCalls += 1; return { ok: true, state: "pending" }; };
  } else if (db) {
    ackStore = createSqliteAckStore(db, counters);
  } else {
    ackStore = memoryAckStore(counters);
  }
  if (typeof wrapAckStore === "function" && ackStore) wrapAckStore(ackStore, counters);
  let factsSource = factsProvider;
  if (!factsSource) {
    if (fixedStatus) factsSource = () => fixedStatus;
    else if (frozenFacts) factsSource = () => statusBefore;
    else factsSource = () => scheduler.status();
  }
  const nowRef = { fn: routeNow || (() => Date.now()) };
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
    now: (...args) => nowRef.fn(...args),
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
    db: db || null,
    setNow(fn) { nowRef.fn = fn; },
    sign(ownerDeviceId = TEST_OWNER_ID) { return signOverrun(initialFacts, { verifier, ownerDeviceId }); },
    signFor(facts, ownerDeviceId = TEST_OWNER_ID) { return signOverrun(facts, { verifier, ownerDeviceId }); },
    ackRequest(options) { return invoke(app, requestFor("/ax/command/scheduler/overrun/acknowledge", options)); },
    request(options) { return invoke(app, requestFor("/ax/command/scheduler/tick", options)); }
  };
}
