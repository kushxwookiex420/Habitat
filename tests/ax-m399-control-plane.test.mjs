import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import express from "express";

import {
  REQUIRED_WRITER_IDS,
  WRITER_INVENTORY_REQUIREMENTS,
  WRITER_FENCE_KEYS,
  HEARTBEAT_SCOPES,
  HEARTBEAT_LABEL,
  HEARTBEAT_PROVISION_CONFIRM,
  GATEWAY_WRITER_IDS,
  GITHUB_WRITER_IDS,
  buildWriterInventory,
  evaluateWriterInventory,
  evaluateGatewayInventory,
  evaluateTaskSweeperState,
  evaluateGithubIntakeState,
  evaluateContentAutonomousState,
  evaluateReadiness,
  evaluateControlledTickPreconditions,
  attemptControlledTick,
  validateHeartbeatScopes
} from "../ax-writer-inventory.mjs";
import { createWriterFenceStore } from "../ax-writer-fences.mjs";
import { createWriterControls } from "../ax-writer-controls.mjs";
import { createTaskSweeper } from "../ax-task-sweeper.mjs";
import {
  claimNextTask,
  githubIntakeStatus,
  intakeGithubEvent,
  readTask,
  reconcilePreparedTasks,
  sweepExpiredLeases,
  GITHUB_INTAKE_FLAG
} from "../ax-task-deliveries.mjs";
import { issueClientToken, registerAxGateway, resolveClientToken } from "../ax-gateway.mjs";
import { createGatewayRepository } from "../d1-gateway-repository.mjs";
import { createCockpitRepositoryFromQuery } from "../ax-cockpit-repository.mjs";
import { buildSystemStatus } from "../system-status.mjs";
import { registerContentEngine } from "../content-engine.mjs";
import { registerControlRoutes } from "../ax-control-routes.mjs";
import { createHeartbeatMonitor } from "../ax-heartbeat.mjs";
import { PRODUCTION_D1_DATABASE_ID } from "../staging-guard.mjs";
import { provisionHeartbeatClient } from "../scripts/ax-gateway-client.mjs";
import { evaluateArtifacts } from "../scripts/writer-readiness.mjs";

const NOW_ISO = "2026-12-25T21:40:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const quiet = { log() {}, warn() {}, error() {} };
const execFileAsync = promisify(execFile);

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

function deliveryLedger() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  return { db, query: queryFrom(db) };
}

function flagRepository() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE habitat_ax_control_flags (key TEXT PRIMARY KEY NOT NULL, value_json TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL)");
  const query = queryFrom(db);
  const repository = createCockpitRepositoryFromQuery({ query });
  return { db, query, repository };
}

function allObservations({ omit = [] } = {}) {
  const observations = {};
  for (const requirement of WRITER_INVENTORY_REQUIREMENTS) {
    if (omit.includes(requirement.id)) continue;
    observations[requirement.id] = {
      observed: true,
      source: requirement.source,
      control: requirement.control,
      statusReadback: requirement.statusSurface,
      fence: { status: "fenced", evidence: "m399-fixture-" + requirement.id }
    };
  }
  return observations;
}

const completeTaskSweeper = Object.freeze({
  observed: true,
  source: "system_status",
  fenceReadable: true,
  configuredEnabled: true,
  fenceEnabled: false,
  effectiveEnabled: false,
  timerRunning: false,
  inFlight: false,
  lastCheckAt: NOW_ISO
});
const completeGithubIntake = Object.freeze({
  observed: true,
  source: "system_status",
  flagEnabled: true,
  configured: true,
  missing: [],
  fenceReadable: true,
  fenceEnabled: false,
  effectiveEnabled: false,
  routeMounted: true
});
const completeContentAutonomous = Object.freeze({
  observed: true,
  source: "system_status",
  configuredScheduler: true,
  inProcessRequested: true,
  routeTokenConfigured: true,
  fenceReadable: true,
  fenceEnabled: false,
  effectiveEnabled: false,
  timerRunning: false,
  routeEnabled: false
});

function clientRows() {
  return [
    {
      id: "gw-88841b508c60",
      label: "staging-mission-client",
      scopes: "missions:read missions:write",
      revokedAt: "2026-12-25T20:00:00.000Z",
      expiresAt: null,
      lastUsedAt: "2026-12-25T19:00:00.000Z",
      createdAt: "2026-12-20T10:00:00.000Z"
    },
    {
      id: "gw-eb767b2460c3",
      label: "legacy-task-lease-owner",
      scopes: "tasks:write",
      revokedAt: "2026-12-25T20:05:00.000Z",
      expiresAt: null,
      lastUsedAt: "2026-12-12T20:17:20.706Z",
      createdAt: "2026-12-10T10:00:00.000Z"
    },
    {
      id: "gw-111111111111",
      label: "read-only-control-center",
      scopes: "status:read cockpit:read pipeline:read vision:read browser:read workforce:read",
      revokedAt: null,
      expiresAt: "2027-01-31T00:00:00.000Z",
      lastUsedAt: null,
      createdAt: "2026-12-15T10:00:00.000Z"
    },
    {
      id: "gw-222222222222",
      label: "expired-pipeline-writer",
      scopes: "pipeline:write",
      revokedAt: null,
      expiresAt: "2026-12-01T00:00:00.000Z",
      lastUsedAt: "2026-11-30T10:00:00.000Z",
      createdAt: "2026-11-01T10:00:00.000Z"
    },
    {
      id: "gw-333333333333",
      label: "revoked-browser-client",
      scopes: "browser:operate",
      revokedAt: "2026-12-25T20:10:00.000Z",
      expiresAt: null,
      lastUsedAt: null,
      createdAt: "2026-12-01T10:00:00.000Z"
    },
    {
      id: "gw-aaaaaaaaaaaa",
      label: HEARTBEAT_LABEL,
      scopes: "status:read events:write",
      revokedAt: null,
      expiresAt: null,
      lastUsedAt: null,
      createdAt: "2026-12-25T21:00:00.000Z"
    }
  ];
}

function gatewayReport() {
  const rows = clientRows();
  return {
    source: "staging-d1-read-ops",
    clientCount: rows.length,
    clients: rows,
    leaseOwners: [{ clientId: "gw-eb767b2460c3", deliveryCount: 1 }]
  };
}

function webhookPayload(directive = "m399 directive") {
  return {
    action: "created",
    repository: { full_name: "kushxwookiex420/Habitat" },
    sender: { id: 332042516, login: "kushxwookiex420" },
    issue: { number: 149 },
    comment: { body: "/habitat-task " + directive }
  };
}

function fakeControlApp() {
  const routes = [];
  return {
    routes,
    get(path, ...handlers) { routes.push({ method: "GET", path, handlers }); },
    post(path, ...handlers) { routes.push({ method: "POST", path, handlers }); }
  };
}

async function dispatch(app, method, path, { req = {}, params = {} } = {}) {
  const route = app.routes.find(item => item.method === method && item.path === path);
  assert.ok(route, "route not mounted: " + method + " " + path);
  let statusCode = 200;
  let body = null;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { body = value; return this; },
    set() { return this; },
    setHeader() { return this; }
  };
  const request = { headers: {}, query: {}, params, ...req };
  let index = 0;
  const next = async () => {
    const handler = route.handlers[index++];
    if (!handler) return;
    await handler(request, res, next);
  };
  await next();
  return { statusCode, body };
}

async function withGatewayServer({ gatewayRepository, query, fenceCheck, callback }) {
  const app = express();
  app.use(express.json({ limit: "64kb", verify: (req, _res, buffer) => { req.rawBody = buffer.toString("utf8"); } }));
  registerAxGateway(app, {
    enabled: true,
    repository: gatewayRepository,
    githubIntakeFenceCheck: fenceCheck,
    now: () => NOW_MS,
    log: quiet
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  try { return await callback(base, query); }
  finally { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}

test("1. every required writer is inventoried and runtime status fails closed", async () => {
  assert.equal(REQUIRED_WRITER_IDS.length, 26);
  assert.equal(WRITER_INVENTORY_REQUIREMENTS.some(item => item.id === "transientExecutionTimers"), true);
  const full = buildWriterInventory({ observations: allObservations() });
  assert.equal(full.ok, true, JSON.stringify(full));
  assert.equal(full.fenced.length, 26);

  const missingService = buildWriterInventory({ observations: allObservations({ omit: ["contentAutonomousScheduler"] }) });
  assert.equal(missingService.complete, false);
  assert.deepEqual(missingService.missing, ["contentAutonomousScheduler"]);

  const missingExternal = buildWriterInventory({ observations: allObservations({ omit: ["gatewayClients"] }) });
  assert.equal(missingExternal.complete, true);
  assert.equal(missingExternal.ok, false);
  assert.deepEqual(missingExternal.unknown, ["gatewayClients"]);

  const rawMissing = evaluateWriterInventory(WRITER_INVENTORY_REQUIREMENTS
    .filter(item => item.id !== "githubWebhookIntake")
    .map(item => ({ ...item, statusReadback: item.statusSurface, fence: { status: "fenced", evidence: "fixture" } })));
  assert.equal(rawMissing.ok, false);
  assert.deepEqual(rawMissing.missing, ["githubWebhookIntake"]);

  const flags = flagRepository();
  const fences = createWriterFenceStore({ repository: flags.repository, now: () => NOW_ISO });
  const sweeper = createTaskSweeper({ enabled: true, query: async () => [], fenceCheck: async () => ({ readable: true, enabled: false }), log: quiet });
  const contentEngine = {
    autonomousStatus: () => ({
      observed: true, source: "system_status", configuredScheduler: false, inProcessRequested: false,
      routeTokenConfigured: false, fenceReadable: true, fenceEnabled: false, effectiveEnabled: false,
      timerRunning: false, routeEnabled: false
    })
  };
  const writerControls = createWriterControls({
    fences,
    taskSweeper: sweeper,
    contentEngine,
    githubIntakeStatus: () => githubIntakeStatus({}),
    env: {},
    now: () => NOW_ISO,
    log: quiet
  });
  const status = await writerControls.status();
  assert.equal(typeof status.controls.taskSweeper.observed, "boolean");
  assert.equal(typeof status.controls.githubIntake.observed, "boolean");
  assert.equal(typeof status.controls.contentAutonomous.observed, "boolean");
  assert.equal(typeof status.controls.contentApiToken.configured, "boolean");
  assert.equal(status.controls.taskSweeper.fenceReadable, true);
  assert.equal(status.controls.taskSweeper.fenceEnabled, false);
  assert.equal(status.controls.taskSweeper.effectiveEnabled, false);
  assert.equal(status.controls.githubIntake.flagEnabled, false);
  assert.equal(status.controls.githubIntake.fenceReadable, true);
  assert.equal(status.controls.githubIntake.effectiveEnabled, false);
  assert.equal(status.controls.contentAutonomous.fenceReadable, true);
  assert.equal(status.controls.contentAutonomous.timerRunning, false);
  assert.equal(status.inventory.required.length, 26);
  assert.equal(status.inventory.ok, false, "external evidence and unwired internal writers keep readiness closed");
  assert.ok(status.inventory.unknown.includes("gatewayClients"));
  assert.ok(status.inventory.missing.length > 0, "missing service observations are omitted, never invented");

  const system = buildSystemStatus({ env: {}, now: NOW_MS, writerControls: status });
  assert.deepEqual(system.components.writerControls, status.controls);
  assert.deepEqual(system.components.writerInventory, status.inventory);
  const absent = buildSystemStatus({ env: {}, now: NOW_MS });
  assert.equal(absent.components.writerControls, null);
  assert.equal(absent.components.writerInventory.ok, false);
  assert.ok(absent.components.writerInventory.blockers.includes("writer_controls_unavailable"));
});

test("2. task-sweeper pause, resume, per-sweep fence recheck and overlap semantics", async () => {
  const flags = flagRepository();
  const fences = createWriterFenceStore({ repository: flags.repository, now: () => NOW_ISO });
  let sweepRuns = 0;
  let release;
  let gate = null;
  let writerControls = null;
  const sweeper = createTaskSweeper({
    enabled: true,
    query: async () => [],
    fenceCheck: async () => writerControls ? writerControls.checkTaskSweeperFence() : { readable: false, enabled: false },
    sweep: async () => {
      sweepRuns += 1;
      if (gate) await gate;
      return { ok: true };
    },
    log: quiet,
    now: () => NOW_MS
  });
  writerControls = createWriterControls({ fences, taskSweeper: sweeper, env: {}, now: () => NOW_ISO, log: quiet });

  sweeper.start();
  assert.equal(sweeper.running(), false, "no timer before the fence read");
  const started = await writerControls.start();
  assert.equal(started.ok, true);
  assert.equal(sweeper.running(), false, "absent fence row is default paused");
  assert.equal((await sweeper.sweepOnce()).skipped, "fenced");
  assert.equal(sweepRuns, 0);

  const resumed = await writerControls.setFence({ writer: "taskSweeper", enabled: true, reason: "owner test", by: "ax:bridge" });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.fence.key, WRITER_FENCE_KEYS.taskSweeper);
  assert.equal(resumed.fence.value.enabled, true);
  assert.equal(resumed.status.effectiveEnabled, true);
  assert.equal(sweeper.running(), true);
  assert.equal((await sweeper.status()).timerRunning, true);

  gate = new Promise(resolve => { release = resolve; });
  const first = sweeper.sweepOnce();
  const second = await sweeper.sweepOnce();
  assert.equal(second.skipped, "overlap");
  release();
  await first;
  gate = null;
  assert.equal(sweepRuns, 1, "concurrent sweeps never double-execute");

  // Out-of-band durable pause: the next sweep rechecks the fence before any query and stops the timer.
  await flags.repository.setFlag(WRITER_FENCE_KEYS.taskSweeper, { enabled: false, reason: "external pause" }, { by: "owner", at: NOW_ISO });
  const paused = await sweeper.sweepOnce();
  assert.equal(paused.skipped, "fenced");
  assert.equal(sweepRuns, 1);
  assert.equal(sweeper.running(), false);
  const pausedStatus = (await writerControls.status()).controls.taskSweeper;
  assert.equal(pausedStatus.fenceReadable, true);
  assert.equal(pausedStatus.fenceEnabled, false);
  assert.equal(pausedStatus.effectiveEnabled, false);
  assert.equal(pausedStatus.timerRunning, false);

  // A malformed row is unknown, not paused: no sweep and no timer.
  await flags.repository.setFlag(WRITER_FENCE_KEYS.taskSweeper, { enabled: "yes" }, { by: "owner", at: NOW_ISO });
  const malformed = await sweeper.sweepOnce();
  assert.equal(malformed.skipped, "fence_unknown");
  assert.equal(sweepRuns, 1);
  assert.equal(sweeper.running(), false);
  const malformedStatus = (await writerControls.status()).controls.taskSweeper;
  assert.equal(malformedStatus.fenceReadable, false);
  assert.equal(malformedStatus.effectiveEnabled, false);
  assert.equal(evaluateTaskSweeperState(malformedStatus).known, false);

  // A failed readback leaves runtime state unchanged and returns a machine code.
  let saved = null;
  const failingFences = {
    async set(key, value) {
      saved = { key, value };
      return { ok: true, fence: { key, value: { ...value }, updatedAt: NOW_ISO, updatedBy: "owner" } };
    },
    async read(key) { return { ok: false, readable: false, code: "writer_fence_read_failed", key }; }
  };
  const failSweeper = createTaskSweeper({ enabled: true, query: async () => [], fenceCheck: async () => ({ readable: false, enabled: false }), log: quiet });
  const failControls = createWriterControls({ fences: failingFences, taskSweeper: failSweeper, env: {}, now: () => NOW_ISO, log: quiet });
  const readbackFailure = await failControls.setFence({ writer: "taskSweeper", enabled: true, by: "owner" });
  assert.equal(readbackFailure.ok, false);
  assert.equal(readbackFailure.code, "writer_readback_unavailable");
  assert.equal(saved.key, WRITER_FENCE_KEYS.taskSweeper);
  assert.equal(failSweeper.running(), false, "a failed readback never starts the timer");

  // Safe rollback: pausing leaves a plain JSON row that a restarted process still reads as paused.
  const flags2 = flagRepository();
  const rollbackStore = createWriterFenceStore({ repository: flags2.repository, now: () => NOW_ISO });
  await rollbackStore.set(WRITER_FENCE_KEYS.taskSweeper, { enabled: false, reason: "rollback prep" }, { by: "owner", at: NOW_ISO });
  const row = flags2.db.prepare("SELECT value_json FROM habitat_ax_control_flags WHERE key = ?").get(WRITER_FENCE_KEYS.taskSweeper);
  assert.deepEqual(JSON.parse(row.value_json), { enabled: false, reason: "rollback prep" });
  const rollbackSweeper = createTaskSweeper({
    enabled: true,
    query: async () => [],
    fenceCheck: async () => {
      const read = await rollbackStore.read(WRITER_FENCE_KEYS.taskSweeper);
      return { readable: read.readable, enabled: read.readable && read.fence?.enabled === true };
    },
    log: quiet
  });
  await rollbackSweeper.sweepOnce();
  assert.equal(rollbackSweeper.running(), false);
});

test("3. GitHub webhook intake is double-gated, fenced before config/signature, and authenticated", async () => {
  const ledger = deliveryLedger();
  const gatewayRepository = createGatewayRepository({ query: ledger.query, now: () => NOW_ISO });
  await gatewayRepository.initialize();
  const flags = flagRepository();
  const fences = createWriterFenceStore({ repository: flags.repository, now: () => NOW_ISO });
  const writerControls = createWriterControls({
    fences,
    githubIntakeStatus: (env) => githubIntakeStatus(env),
    env: process.env,
    now: () => NOW_ISO,
    log: quiet
  });
  const saved = {
    secret: process.env.HABITAT_GITHUB_WEBHOOK_SECRET,
    actors: process.env.HABITAT_GITHUB_ACTOR_IDS,
    repo: process.env.HABITAT_GITHUB_REPO,
    issues: process.env.HABITAT_GITHUB_ISSUES,
    flag: process.env[GITHUB_INTAKE_FLAG]
  };
  const secret = "m399-webhook-secret";
  process.env.HABITAT_GITHUB_WEBHOOK_SECRET = secret;
  process.env.HABITAT_GITHUB_ACTOR_IDS = "332042516";
  process.env.HABITAT_GITHUB_REPO = "kushxwookiex420/Habitat";
  process.env.HABITAT_GITHUB_ISSUES = "149";
  delete process.env[GITHUB_INTAKE_FLAG];
  const count = async () => Number((await ledger.query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries"))[0].n);
  try {
    await withGatewayServer({
      gatewayRepository,
      fenceCheck: () => writerControls.checkGithubIntakeFence(),
      callback: async (base) => {
        const payload = webhookPayload();
        const raw = JSON.stringify(payload);
        const signature = "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
        const post = (body, sig = signature, delivery = "d1") => fetch(base + "/ax/v1/github/events", {
          method: "POST",
          headers: { "content-type": "application/json", "x-github-event": "issue_comment", "x-github-delivery": delivery, "x-hub-signature-256": sig },
          body
        });

        const off = await post(raw);
        assert.equal(off.status, 503);
        assert.equal((await off.json()).error, "intake_disabled");
        assert.equal(await count(), 0);

        process.env[GITHUB_INTAKE_FLAG] = "true";
        const defaultPaused = await post(raw);
        assert.equal(defaultPaused.status, 503);
        assert.equal((await defaultPaused.json()).error, "intake_fenced");
        assert.equal(await count(), 0);

        await flags.repository.setFlag(WRITER_FENCE_KEYS.githubIntake, { enabled: "yes" }, { by: "owner", at: NOW_ISO });
        const malformed = await post(raw);
        assert.equal(malformed.status, 503);
        assert.equal((await malformed.json()).error, "intake_fence_unreadable");
        assert.equal(await count(), 0);

        const enabled = await writerControls.setFence({ writer: "githubIntake", enabled: true, reason: "gate open", by: "owner" });
        assert.equal(enabled.ok, true);
        assert.equal(enabled.status.fenceReadable, true);
        assert.equal(enabled.status.effectiveEnabled, true);

        const forged = await post(raw, "sha256=" + "0".repeat(64));
        assert.equal(forged.status, 401);
        assert.equal(await count(), 0);

        const first = await post(raw);
        assert.equal(first.status, 202);
        const accepted = await first.json();
        assert.match(accepted.taskId, /^tsk_/);
        assert.equal(await count(), 1);

        const replay = await post(raw);
        assert.equal(replay.status, 202);
        const replayed = await replay.json();
        assert.equal(replayed.duplicate, true);
        assert.equal(replayed.taskId, accepted.taskId);
        assert.equal(await count(), 1, "a redelivery never inserts a second task");

        const unauthorizedPayload = JSON.stringify({ ...payload, sender: { id: 1, login: "kushxwookiex420" } });
        const unauthorizedSig = "sha256=" + createHmac("sha256", secret).update(unauthorizedPayload).digest("hex");
        const unauthorized = await post(unauthorizedPayload, unauthorizedSig, "d-actor");
        assert.equal(unauthorized.status, 403);
        assert.equal(await count(), 1);

        const closed = await writerControls.setFence({ writer: "githubIntake", enabled: false, reason: "close", by: "owner" });
        assert.equal(closed.ok, true);
        const fenced = await post(raw, signature, "d-after-close");
        assert.equal(fenced.status, 503);
        assert.equal((await fenced.json()).error, "intake_fenced");
        assert.equal(await count(), 1);

        const status = (await writerControls.status()).controls.githubIntake;
        assert.equal(status.flagEnabled, true);
        assert.equal(status.configured, true);
        assert.deepEqual(status.missing, []);
        assert.equal(status.fenceReadable, true);
        assert.equal(status.fenceEnabled, false);
        assert.equal(status.effectiveEnabled, false);
        assert.equal(status.routeMounted, true);
        assert.equal(evaluateGithubIntakeState(status).closed, true);
        assert.equal(JSON.stringify(status).includes(secret), false, "status never exposes the secret");
      }
    });
  } finally {
    for (const [key, value] of Object.entries({
      HABITAT_GITHUB_WEBHOOK_SECRET: saved.secret,
      HABITAT_GITHUB_ACTOR_IDS: saved.actors,
      HABITAT_GITHUB_REPO: saved.repo,
      HABITAT_GITHUB_ISSUES: saved.issues,
      [GITHUB_INTAKE_FLAG]: saved.flag
    })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("4. gateway client enumeration maps lease owners and revocation blocks writes", async () => {
  const db = new DatabaseSync(":memory:");
  const query = queryFrom(db);
  const repository = createGatewayRepository({ query, now: () => NOW_ISO });
  await repository.initialize();
  const readClient = await issueClientToken({ repository, label: "read-only-control-center", scopes: ["status:read", "cockpit:read"] });
  const missionClient = await issueClientToken({ repository, label: "staging-mission-client", scopes: ["missions:read", "missions:write"] });
  const taskClient = await issueClientToken({ repository, label: "legacy-task-lease-owner", scopes: ["tasks:write"] });
  const heartbeatClient = await issueClientToken({ repository, label: HEARTBEAT_LABEL, scopes: HEARTBEAT_SCOPES });

  const listReport = async () => {
    const rows = await repository.listClients();
    return {
      clientCount: rows.length,
      clients: rows.map(client => ({
        id: client.id, label: client.label, scopes: client.scopes,
        revokedAt: client.revokedAt, expiresAt: client.expiresAt,
        lastUsedAt: client.lastUsedAt, createdAt: client.createdAt
      })),
      leaseOwners: [{ clientId: taskClient.clientId, deliveryCount: 1 }]
    };
  };

  const before = await listReport();
  assert.equal(before.clients.length, 4);
  const beforeEval = evaluateGatewayInventory(before, { nowMs: NOW_MS });
  assert.equal(beforeEval.complete, true);
  assert.equal(beforeEval.activeBroadWriteClients.length, 2);
  assert.equal(beforeEval.heartbeatWriters.length, 1);
  assert.equal(beforeEval.leaseOwnersComplete, true);
  const taskRow = beforeEval.clients.find(client => client.id === taskClient.clientId);
  assert.equal(taskRow.leaseOwner, true);
  assert.equal(taskRow.leaseDeliveryCount, 1);
  assert.equal(taskRow.status, "active");

  const activeMission = await resolveClientToken({ repository, authorization: "Bearer " + missionClient.token, scope: "missions:write", now: () => NOW_MS });
  assert.equal(activeMission.ok, true, "an active scoped writer resolves before revocation");

  const revoked = await repository.revokeClient(missionClient.clientId, { at: NOW_ISO, reason: "owner gate A" });
  assert.equal(revoked.ok, true);
  const audit = await repository.listAudit({ limit: 50 });
  assert.ok(audit.some(entry => entry.path === "client:revoke" && entry.clientId === missionClient.clientId));

  const after = await listReport();
  assert.equal(after.clients.length, 4, "revoked rows remain visible for enumeration");
  const revokedRow = after.clients.find(client => client.id === missionClient.clientId);
  assert.equal(revokedRow.revokedAt, NOW_ISO);
  assert.equal((await resolveClientToken({ repository, authorization: "Bearer " + missionClient.token, scope: "missions:write", now: () => NOW_MS })).code, "gateway_client_revoked");
  assert.equal((await resolveClientToken({ repository, authorization: "Bearer " + missionClient.token, scope: "missions:write", now: () => NOW_MS })).status, 401);

  await repository.revokeClient(taskClient.clientId, { at: NOW_ISO, reason: "owner gate A" });
  const afterBoth = await listReport();
  const evaluated = evaluateGatewayInventory(afterBoth, { nowMs: NOW_MS });
  assert.equal(evaluated.ok, true, JSON.stringify(evaluated));
  assert.equal(evaluated.activeBroadWriteClients.length, 0);
  assert.equal(evaluated.heartbeatWriters.length, 1);
  const historicalOwner = evaluated.clients.find(client => client.id === taskClient.clientId);
  assert.equal(historicalOwner.status, "revoked");
  assert.equal(historicalOwner.leaseOwner, true);
  assert.equal(historicalOwner.leaseDeliveryCount, 1);
  assert.equal(evaluated.clients.find(client => client.id === readClient.clientId).active, true);
  assert.equal(evaluated.clients.find(client => client.id === heartbeatClient.clientId).heartbeatWriter, true);
});

test("5. heartbeat writer is least-privilege, separately identifiable and single-active", async () => {
  assert.equal(validateHeartbeatScopes(["status:read", "events:write"]).ok, true);
  assert.equal(validateHeartbeatScopes(["status:read", "events:write", "tasks:write"]).ok, false);
  assert.equal(validateHeartbeatScopes(["events:write"]).ok, false);
  assert.equal(validateHeartbeatScopes(["status:read", "events:write", "nope"]).code, "scope_unknown");

  const db = new DatabaseSync(":memory:");
  const query = queryFrom(db);
  const repository = createGatewayRepository({ query, now: () => NOW_ISO });
  await repository.initialize();
  const env = { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), HABITAT_D1_API_TOKEN: "d1-test-token" };

  assert.equal((await provisionHeartbeatClient({ repository, confirm: "wrong", env, now: () => NOW_MS })).code, "owner_approval_required");
  assert.equal((await provisionHeartbeatClient({ repository, confirm: HEARTBEAT_PROVISION_CONFIRM, env, databaseId: PRODUCTION_D1_DATABASE_ID, now: () => NOW_MS })).code, "production_database_refused");
  assert.equal((await provisionHeartbeatClient({ repository, confirm: HEARTBEAT_PROVISION_CONFIRM, env, databaseId: "11111111-1111-1111-1111-111111111111", now: () => NOW_MS })).code, "not_the_staging_database");
  assert.equal((await provisionHeartbeatClient({ repository, scopes: ["status:read", "events:write", "tasks:write"], confirm: HEARTBEAT_PROVISION_CONFIRM, env, now: () => NOW_MS })).ok, false);

  const issued = await provisionHeartbeatClient({
    repository,
    confirm: HEARTBEAT_PROVISION_CONFIRM,
    env,
    now: () => NOW_MS
  });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  assert.equal(issued.label, HEARTBEAT_LABEL);
  assert.deepEqual(issued.scopes, HEARTBEAT_SCOPES);
  assert.equal(issued.tokenShownOnce, true);

  const clients = await repository.listClients();
  assert.equal(clients.length, 1);
  assert.equal(clients[0].label, HEARTBEAT_LABEL);
  assert.deepEqual(clients[0].scopes, HEARTBEAT_SCOPES);
  assert.equal(clients[0].token, undefined);
  assert.match(clients[0].tokenHash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(clients).includes(issued.token), false);
  const audit = await repository.listAudit({ limit: 20 });
  assert.equal(audit[0].path, "client:provision-heartbeat");
  assert.equal(JSON.stringify(audit).includes(issued.token), false);

  const duplicate = await provisionHeartbeatClient({ repository, confirm: HEARTBEAT_PROVISION_CONFIRM, env, now: () => NOW_MS });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, "heartbeat_client_already_active");

  const auth = "Bearer " + issued.token;
  assert.equal((await resolveClientToken({ repository, authorization: auth, scope: "status:read", now: () => NOW_MS })).ok, true);
  assert.equal((await resolveClientToken({ repository, authorization: auth, scope: "events:write", now: () => NOW_MS })).ok, true);
  for (const scope of ["tasks:write", "missions:write", "workforce:admin", "pipeline:write"]) {
    const refused = await resolveClientToken({ repository, authorization: auth, scope, now: () => NOW_MS });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "gateway_scope_required");
    assert.equal(refused.status, 403);
  }

  // CLI refuses to print a token in CI.
  let ciFailure = null;
  try {
    await execFileAsync(process.execPath, ["scripts/ax-gateway-client.mjs", "provision-heartbeat", "--confirm", HEARTBEAT_PROVISION_CONFIRM], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, CI: "1" },
      timeout: 10_000
    });
  } catch (error) {
    ciFailure = error;
  }
  assert.ok(ciFailure, "CI run must fail closed");
  assert.equal(ciFailure.code, 1);
  assert.equal(String(ciFailure.stdout || "").trim(), "");
  assert.match(String(ciFailure.stderr || ""), /refusing_to_print_token_in_ci/);
});

test("6. unknown, missing and malformed writer states fail closed", async () => {
  const noRepository = createWriterFenceStore({ repository: null });
  const unavailable = await noRepository.read(WRITER_FENCE_KEYS.contentAutonomous);
  assert.equal(unavailable.readable, false);
  assert.equal(unavailable.code, "writer_fence_unavailable");

  const throwing = createWriterFenceStore({ repository: { async getFlag() { throw new Error("d1 down"); } } });
  const unreadable = await throwing.read(WRITER_FENCE_KEYS.githubIntake);
  assert.equal(unreadable.readable, false);
  assert.equal(unreadable.code, "writer_fence_read_failed");

  const flags = flagRepository();
  flags.db.exec("INSERT INTO habitat_ax_control_flags (key, value_json, updated_at, updated_by) VALUES ('writer.task_sweeper', 'not-json', '2026-12-25T00:00:00.000Z', 'owner')");
  const store = createWriterFenceStore({ repository: flags.repository, now: () => NOW_ISO });
  const malformedJson = await store.read(WRITER_FENCE_KEYS.taskSweeper);
  assert.equal(malformedJson.readable, false);
  assert.equal(malformedJson.code, "writer_fence_malformed");

  await flags.repository.setFlag(WRITER_FENCE_KEYS.githubIntake, { enabled: "true" }, { by: "owner", at: NOW_ISO });
  const malformedShape = await store.read(WRITER_FENCE_KEYS.githubIntake);
  assert.equal(malformedShape.readable, false);
  assert.equal(malformedShape.code, "writer_fence_malformed");
  await flags.repository.setFlag(WRITER_FENCE_KEYS.contentAutonomous, { enabled: 1 }, { by: "owner", at: NOW_ISO });

  const writerControls = createWriterControls({
    fences: store,
    env: {},
    githubIntakeStatus: () => githubIntakeStatus({}),
    now: () => NOW_ISO,
    log: quiet
  });
  const status = await writerControls.status();
  assert.equal(status.controls.taskSweeper.fenceReadable, false);
  assert.equal(status.controls.taskSweeper.fenceEnabled, false);
  assert.equal(status.controls.taskSweeper.effectiveEnabled, false);
  assert.equal(status.controls.taskSweeper.timerRunning, false);
  assert.equal(status.controls.githubIntake.fenceReadable, false);
  assert.equal(status.controls.githubIntake.effectiveEnabled, false);
  assert.equal(status.controls.contentAutonomous.fenceReadable, false);
  assert.equal(status.controls.contentAutonomous.fenceEnabled, false);
  assert.equal(status.controls.contentAutonomous.routeEnabled, false);
  assert.equal(evaluateTaskSweeperState(status.controls.taskSweeper).known, false);
  assert.equal(evaluateGithubIntakeState(status.controls.githubIntake).known, false);
  assert.equal(evaluateContentAutonomousState(status.controls.contentAutonomous).known, false);

  const readiness = evaluateReadiness({
    inventory: buildWriterInventory({ observations: allObservations() }),
    taskSweeper: status.controls.taskSweeper,
    githubIntake: status.controls.githubIntake,
    contentAutonomous: status.controls.contentAutonomous,
    gateway: gatewayReport(),
    nowMs: NOW_MS
  });
  assert.equal(readiness.ready, false);
  assert.equal(readiness.verdict, "UNKNOWN");
  assert.equal(readiness.checks.taskSweeperStoppedVerified, null);
  assert.equal(readiness.checks.githubWebhookIntakeClosedVerified, null);
  assert.equal(readiness.checks.contentAutonomousStoppedVerified, null);
});

test("7. no controlled tick runs while any writer is unverified or gates are missing", async () => {
  let ticks = 0;
  const scheduler = { async tick() { ticks += 1; return { ok: true, ran: true }; } };
  const green = evaluateReadiness({
    inventory: buildWriterInventory({ observations: allObservations() }),
    taskSweeper: completeTaskSweeper,
    githubIntake: completeGithubIntake,
    contentAutonomous: completeContentAutonomous,
    gateway: gatewayReport(),
    nowMs: NOW_MS
  });
  assert.equal(green.ready, true, JSON.stringify(green));
  assert.equal(green.verdict, "READY_FOR_OWNER_REVIEW");

  const allowed = await attemptControlledTick({
    scheduler,
    preconditions: evaluateControlledTickPreconditions({ gateAApproved: true, gateCApproved: true, preTickVerified: true, readiness: green })
  });
  assert.equal(allowed.ran, true);
  assert.equal(ticks, 1);

  const unknownReadiness = evaluateReadiness({
    inventory: buildWriterInventory({ observations: allObservations() }),
    taskSweeper: { ...completeTaskSweeper, fenceReadable: false },
    githubIntake: completeGithubIntake,
    contentAutonomous: completeContentAutonomous,
    gateway: gatewayReport(),
    nowMs: NOW_MS
  });
  assert.equal(unknownReadiness.ready, false);
  const unknownTick = await attemptControlledTick({
    scheduler,
    preconditions: evaluateControlledTickPreconditions({ gateAApproved: true, gateCApproved: true, preTickVerified: true, readiness: unknownReadiness })
  });
  assert.equal(unknownTick.ran, false);
  assert.equal(ticks, 1, "no controlled tick while a writer is unverified");

  const missingGate = await attemptControlledTick({
    scheduler,
    preconditions: evaluateControlledTickPreconditions({ gateAApproved: true, gateCApproved: false, preTickVerified: true, readiness: green })
  });
  assert.equal(missingGate.ran, false);
  assert.ok(missingGate.blockers.includes("gate_c_not_approved"));
  assert.equal(ticks, 1);

  const runningSweeper = evaluateReadiness({
    inventory: buildWriterInventory({ observations: allObservations() }),
    taskSweeper: { ...completeTaskSweeper, timerRunning: true },
    githubIntake: completeGithubIntake,
    contentAutonomous: completeContentAutonomous,
    gateway: gatewayReport(),
    nowMs: NOW_MS
  });
  assert.equal(runningSweeper.checks.taskSweeperStoppedVerified, false);
  assert.equal(runningSweeper.ready, false);
});

test("8. delivery preservation, duplicate-execution protection and pending heartbeat events", async () => {
  const ledger = deliveryLedger();
  const query = ledger.query;
  const now = () => NOW_ISO;
  const allow = { allowActorIds: [332042516], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149] };
  const intake = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: "m399-delivery-1", payload: webhookPayload("preserve"), ...allow, now });
  assert.equal(intake.ok, true);
  const replay = await intakeGithubEvent({ query, event: "issue_comment", deliveryId: "m399-delivery-1", payload: webhookPayload("preserve"), ...allow, now });
  assert.equal(replay.ok, true);
  assert.equal(replay.replay, true);
  assert.equal(replay.taskId, intake.taskId);
  const rows = await query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries");
  assert.equal(Number(rows[0].n), 1, "duplicate delivery creates no second execution row");

  await query(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) VALUES (?, 'github', 'pinned-delivery', '332042516', 149, 'directive', '/habitat-task pinned', 'blocked', 1, NULL, NULL, 'mission-pinned', 'approval_required', ?, ?)",
    ["pinned-blocked", NOW_ISO, NOW_ISO]
  );
  const pinnedBefore = await readTask({ query, taskId: "pinned-blocked" });
  assert.equal(pinnedBefore.task.state, "blocked");

  const flags = flagRepository();
  const fences = createWriterFenceStore({ repository: flags.repository, now: () => NOW_ISO });
  let writerControls = null;
  const sweeper = createTaskSweeper({
    enabled: true,
    query,
    fenceCheck: async () => writerControls ? writerControls.checkTaskSweeperFence() : { readable: false, enabled: false },
    sweep: async ({ query: q, now: clock }) => {
      const leases = await sweepExpiredLeases({ query: q, now: clock });
      const prepared = await reconcilePreparedTasks({ query: q, now: clock, fenceCheck: async () => writerControls ? writerControls.checkTaskSweeperFence() : { readable: false, enabled: false } });
      return { ...leases, prepared };
    },
    log: quiet,
    now: () => NOW_MS
  });
  writerControls = createWriterControls({ fences, taskSweeper: sweeper, env: {}, now: () => NOW_ISO, log: quiet });
  await writerControls.start();
  const pausedSweep = await sweeper.sweepOnce();
  assert.equal(pausedSweep.skipped, "fenced");
  const pinnedPaused = await readTask({ query, taskId: "pinned-blocked" });
  assert.equal(pinnedPaused.task.state, "blocked");
  assert.equal(pinnedPaused.task.last_error, "approval_required");

  await writerControls.setFence({ writer: "taskSweeper", enabled: true, reason: "test", by: "owner" });
  await sweeper.sweepOnce();
  const pinnedAfter = await readTask({ query, taskId: "pinned-blocked" });
  assert.equal(pinnedAfter.task.state, "blocked", "the pinned blocked delivery is preserved");
  assert.equal(pinnedAfter.task.last_error, "approval_required");
  const queuedAfter = await readTask({ query, taskId: intake.taskId });
  assert.equal(queuedAfter.task.state, "queued", "the queued delivery is not dropped by the sweeper");
  const claimed = await claimNextTask({ query, owner: "worker-m399", now: () => NOW_MS + 1 });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.taskId, intake.taskId);
  assert.equal(claimed.state, "acknowledged");
  const second = await claimNextTask({ query, owner: "worker-other", now: () => NOW_MS + 2 });
  assert.equal(second.ok, false, "one row is never handed to a second worker");
  assert.equal(second.code, "no_claimable_task");

  // Pending heartbeat events are not acknowledged, deleted or lost by fencing or bypass sweeps.
  let ackCalls = 0;
  const pending = [{ id: "evt_pending_1", kind: "mission_status" }, { id: "evt_pending_2", kind: "approval_pending" }];
  const heartbeatRepository = {
    async getState() { return null; },
    async saveState(state) { return state; },
    async counts() { return { pending: pending.length }; },
    async pendingEvents() { return pending.slice(); },
    async listEvents() { return pending.slice(); },
    async markAcknowledged() { ackCalls += 1; return { acknowledged: 0, requested: 0 }; }
  };
  const monitor = createHeartbeatMonitor({ repository: heartbeatRepository, now: () => NOW_MS, log: quiet });
  assert.equal((await monitor.status()).queue.pending, 2);
  await writerControls.setFence({ writer: "taskSweeper", enabled: false, reason: "fence", by: "owner" });
  await writerControls.start();
  await sweeper.sweepOnce();
  assert.equal(ackCalls, 0);
  assert.equal(pending.length, 2);
  assert.equal((await monitor.status()).queue.pending, 2);
});

test("9. content autonomous writer has no timer at registration and is fenced on timer and route", async () => {
  const saved = {
    interval: process.env.HABITAT_AUTONOMOUS_INTERVAL_MINUTES,
    inProcess: process.env.HABITAT_AUTONOMOUS_IN_PROCESS_SCHEDULER,
    schedulerToken: process.env.HABITAT_AUTONOMOUS_SCHEDULER_TOKEN,
    contentToken: process.env.HABITAT_CONTENT_API_TOKEN
  };
  process.env.HABITAT_AUTONOMOUS_INTERVAL_MINUTES = "60";
  process.env.HABITAT_AUTONOMOUS_IN_PROCESS_SCHEDULER = "true";
  process.env.HABITAT_AUTONOMOUS_SCHEDULER_TOKEN = "m399-scheduler-token";
  process.env.HABITAT_CONTENT_API_TOKEN = "m399-content-token";
  const app = express();
  app.use(express.json());
  const engine = registerContentEngine(app, {
    nowIso: () => new Date().toISOString(),
    makeTaskId: () => "task-m399-" + Math.random().toString(36).slice(2),
    taskStore: new Map(),
    workerRegistry: new Map(),
    brainChat: async () => ({ choices: [{ message: { content: "{}" } }] }),
    contentJobRepository: null,
    secretVault: null,
    authorizeRequest: null
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const run = () => fetch(base + "/content/autonomous-run", {
    method: "POST",
    headers: { "content-type": "application/json", "x-habitat-scheduler-token": "m399-scheduler-token", "x-habitat-scheduler-lease": "already-claimed" },
    body: JSON.stringify({ objective: "m399 fenced test", deferStagesToCaller: true })
  });
  try {
    const registered = engine.autonomousStatus();
    assert.equal(registered.timerRunning, false, "registration creates no timer");
    assert.equal(registered.effectiveEnabled, false);
    assert.equal(registered.routeEnabled, false);
    assert.equal(registered.fenceReadable, false);
    assert.equal((await run()).status, 503, "route is fenced before the fence read");

    const paused = engine.applyAutonomousFence(false);
    assert.equal(paused.fenceReadable, true);
    assert.equal(paused.fenceEnabled, false);
    assert.equal(paused.effectiveEnabled, false);
    assert.equal(paused.timerRunning, false);
    assert.equal(paused.routeEnabled, false);
    const pausedResponse = await run();
    assert.equal(pausedResponse.status, 503);
    assert.equal((await pausedResponse.json()).error, "content_autonomous_fenced");

    const enabled = engine.applyAutonomousFence(true);
    assert.equal(enabled.fenceReadable, true);
    assert.equal(enabled.fenceEnabled, true);
    assert.equal(enabled.effectiveEnabled, true);
    assert.equal(enabled.timerRunning, true);
    assert.equal(enabled.routeEnabled, true);

    const allowed = await run();
    const body = await allowed.json();
    assert.equal(allowed.status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.equal(body.autonomousRun.status, "STAGES_DELEGATED");

    assert.equal(JSON.stringify(engine.autonomousStatus()).includes("m399-scheduler-token"), false);
    assert.equal(JSON.stringify(engine.autonomousStatus()).includes("m399-content-token"), false);

    // Rollback: re-applying pause stops the timer and closes the route again.
    const rolledBack = engine.applyAutonomousFence(false);
    assert.equal(rolledBack.timerRunning, false);
    assert.equal(rolledBack.routeEnabled, false);
    assert.equal((await run()).status, 503);
  } finally {
    engine.applyAutonomousFence(false, { readable: false });
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    for (const [key, value] of Object.entries({
      HABITAT_AUTONOMOUS_INTERVAL_MINUTES: saved.interval,
      HABITAT_AUTONOMOUS_IN_PROCESS_SCHEDULER: saved.inProcess,
      HABITAT_AUTONOMOUS_SCHEDULER_TOKEN: saved.schedulerToken,
      HABITAT_CONTENT_API_TOKEN: saved.contentToken
    })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("10. owner writer-fence route requires auth and owner device, audits, and returns durable readback", async () => {
  const flags = flagRepository();
  const fences = createWriterFenceStore({ repository: flags.repository, now: () => NOW_ISO });
  const sweeper = createTaskSweeper({
    enabled: true,
    query: async () => [],
    fenceCheck: async () => {
      const read = await fences.read(WRITER_FENCE_KEYS.taskSweeper);
      return { readable: read.readable, enabled: read.readable && read.fence?.enabled === true };
    },
    log: quiet
  });
  const writerControls = createWriterControls({ fences, taskSweeper: sweeper, env: {}, now: () => NOW_ISO, log: quiet });
  await writerControls.start();
  const auditCalls = [];
  const controls = { async audit(entry) { auditCalls.push(entry); return { ok: true }; } };
  const requireAx = (req, res, next) => {
    if (req.headers?.authorization === "Bearer ax-ok") { req.axRole = "bridge"; return next(); }
    return res.status(401).json({ ok: false, code: "auth_required" });
  };
  const requireOwnerDevice = (req, res, next) => {
    if (req.headers?.["x-owner-device-token"] === "owner-ok") { req.ownerDeviceId = "device-owner"; return next(); }
    return res.status(403).json({ ok: false, code: "owner_required" });
  };
  const app = fakeControlApp();
  registerControlRoutes(app, { requireAx, requireOwnerDevice, controls, writerControls });

  const unauthenticated = await dispatch(app, "POST", "/ax/command/control/writer-fence", { req: { body: { writer: "taskSweeper", enabled: true } } });
  assert.equal(unauthenticated.statusCode, 401);
  assert.equal(auditCalls.length, 0);

  const noOwner = await dispatch(app, "POST", "/ax/command/control/writer-fence", {
    req: { headers: { authorization: "Bearer ax-ok" }, body: { writer: "taskSweeper", enabled: true } }
  });
  assert.equal(noOwner.statusCode, 403);
  assert.equal(sweeper.running(), false, "no timer change without the owner device");
  assert.equal(auditCalls.length, 0);

  const invalidWriter = await dispatch(app, "POST", "/ax/command/control/writer-fence", {
    req: { headers: { authorization: "Bearer ax-ok", "x-owner-device-token": "owner-ok" }, body: { writer: "unknown", enabled: true } }
  });
  assert.equal(invalidWriter.statusCode, 400);
  assert.equal(invalidWriter.body.code, "writer_invalid");

  const invalidEnabled = await dispatch(app, "POST", "/ax/command/control/writer-fence", {
    req: { headers: { authorization: "Bearer ax-ok", "x-owner-device-token": "owner-ok" }, body: { writer: "taskSweeper", enabled: "yes" } }
  });
  assert.equal(invalidEnabled.statusCode, 400);
  assert.equal(invalidEnabled.body.code, "writer_fence_enabled_invalid");

  const enabled = await dispatch(app, "POST", "/ax/command/control/writer-fence", {
    req: { headers: { authorization: "Bearer ax-ok", "x-owner-device-token": "owner-ok" }, body: { writer: "taskSweeper", enabled: true, reason: "owner enable", by: "spoofed-owner" } }
  });
  assert.equal(enabled.statusCode, 200, JSON.stringify(enabled.body));
  assert.equal(enabled.body.ok, true);
  assert.equal(enabled.body.action, "writer-fence");
  assert.equal(enabled.body.fence.key, WRITER_FENCE_KEYS.taskSweeper);
  assert.equal(enabled.body.fence.value.enabled, true);
  assert.equal(enabled.body.fence.updatedBy, "ax:bridge", "actor derives from auth, not body");
  assert.equal(enabled.body.status.effectiveEnabled, true);
  assert.equal(enabled.body.status.timerRunning, true);
  assert.equal(auditCalls.length, 1);
  assert.equal(auditCalls[0].event, "writer.fence.set");
  assert.equal(auditCalls[0].actor, "ax:bridge");
  assert.equal(sweeper.running(), true);

  const row = flags.db.prepare("SELECT value_json, updated_by FROM habitat_ax_control_flags WHERE key = ?").get(WRITER_FENCE_KEYS.taskSweeper);
  assert.deepEqual(JSON.parse(row.value_json), { enabled: true, reason: "owner enable" });
  assert.equal(row.updated_by, "ax:bridge");

  const disabled = await dispatch(app, "POST", "/ax/command/control/writer-fence", {
    req: { headers: { authorization: "Bearer ax-ok", "x-owner-device-token": "owner-ok" }, body: { writer: "taskSweeper", enabled: false, reason: "owner disable" } }
  });
  assert.equal(disabled.statusCode, 200);
  assert.equal(disabled.body.status.timerRunning, false);
  assert.equal(disabled.body.status.effectiveEnabled, false);
  assert.equal(sweeper.running(), false);

  const readbackFailureApp = fakeControlApp();
  registerControlRoutes(readbackFailureApp, {
    requireAx,
    requireOwnerDevice,
    controls,
    writerControls: { async setFence() { return { ok: false, code: "writer_readback_unavailable" }; } }
  });
  const readbackFailure = await dispatch(readbackFailureApp, "POST", "/ax/command/control/writer-fence", {
    req: { headers: { authorization: "Bearer ax-ok", "x-owner-device-token": "owner-ok" }, body: { writer: "taskSweeper", enabled: true } }
  });
  assert.equal(readbackFailure.statusCode, 503);
  assert.equal(readbackFailure.body.code, "writer_readback_unavailable");
});

test("11. owner readiness CLI merges sanitized artifacts and exits nonzero unless ready", async () => {
  const freshIso = new Date().toISOString();
  const runId = "m399-focused-test-run";
  const sourceIdentity = "habitat-staging-focused-test";
  const status = {
    ok: true,
    generatedAt: freshIso,
    runId,
    sourceIdentity,
    uptimeSeconds: 120,
    components: {
      backend: { state: "healthy" },
      gateway: { enabled: false },
      scheduler: { activelyTicking: false },
      heartbeat: { state: "disabled", enabled: false },
      mcpEvents: { enabled: false, configured: false },
      workforce: { enabled: false, running: false },
      workers: { execution: { configured: false, started: false, canExecute: false } },
      writerControls: {
        taskSweeper: completeTaskSweeper,
        githubIntake: completeGithubIntake,
        contentAutonomous: completeContentAutonomous,
        contentApiToken: { observed: true, source: "system_status", configured: false }
      }
    }
  };
  const readops = { ok: true, generatedAt: freshIso, runId, sourceIdentity, data: { gateway: gatewayReport() } };
  const github = {
    ok: true,
    generatedAt: freshIso,
    runId,
    sourceIdentity,
    writers: Object.fromEntries(GITHUB_WRITER_IDS.map(id => [id, { status: "fenced", evidence: "workflow_disabled_" + id }]))
  };
  const dir = mkdtempSync(join(tmpdir(), "ax-m399-readiness-"));
  const statusPath = join(dir, "status.json");
  const readopsPath = join(dir, "readops.json");
  const githubPath = join(dir, "github.json");
  try {
    writeFileSync(statusPath, JSON.stringify(status));
    writeFileSync(readopsPath, JSON.stringify(readops));
    writeFileSync(githubPath, JSON.stringify(github));

    const merged = await evaluateArtifacts({ statusPath, readopsPath, githubPath });
    assert.equal(merged.ready, true, JSON.stringify(merged));
    assert.equal(merged.verdict, "READY_FOR_OWNER_REVIEW");
    for (const value of Object.values(merged.checks)) assert.equal(value, true, JSON.stringify(merged.checks));
    assert.equal(merged.details.inventory.fenced.length, 26);
    assert.ok(GATEWAY_WRITER_IDS.every(id => merged.details.inventory.fenced.includes(id)));

    const cliRun = await execFileAsync(process.execPath, ["scripts/writer-readiness.mjs", "--status", statusPath, "--readops", readopsPath, "--github", githubPath], {
      cwd: new URL("..", import.meta.url),
      timeout: 10_000
    });
    const cliResult = JSON.parse(cliRun.stdout);
    assert.equal(cliResult.ready, true);
    assert.equal(cliResult.verdict, "READY_FOR_OWNER_REVIEW");
    assert.deepEqual(Object.keys(cliResult.checks).sort(), [
      "allWriterFencesVerified",
      "contentAutonomousStoppedVerified",
      "gatewayClientInventoryComplete",
      "gatewayLeaseOwnersVerified",
      "githubWebhookIntakeClosedVerified",
      "heartbeatWriterLeastPrivilegeVerified",
      "noUnapprovedGatewayWriteClients",
      "taskSweeperStoppedVerified",
      "writerInventoryComplete"
    ]);

    const unknownStatus = structuredClone(status);
    unknownStatus.components.writerControls.taskSweeper = { ...completeTaskSweeper, fenceReadable: false };
    writeFileSync(statusPath, JSON.stringify(unknownStatus));
    const bad = await evaluateArtifacts({ statusPath, readopsPath, githubPath });
    assert.equal(bad.ready, false);
    assert.notEqual(bad.verdict, "READY_FOR_OWNER_REVIEW");
    assert.equal(bad.checks.taskSweeperStoppedVerified, null);
    assert.ok(bad.blockers.length > 0);

    let cliFailure = null;
    try {
      await execFileAsync(process.execPath, ["scripts/writer-readiness.mjs", "--status", statusPath, "--readops", readopsPath, "--github", githubPath], {
        cwd: new URL("..", import.meta.url),
        timeout: 10_000
      });
    } catch (error) {
      cliFailure = error;
    }
    assert.ok(cliFailure, "unready artifacts must exit nonzero");
    assert.equal(cliFailure.code, 1);
    assert.equal(JSON.parse(cliFailure.stdout).ready, false);

    const missingReadops = await evaluateArtifacts({ statusPath, readopsPath: join(dir, "missing.json"), githubPath });
    assert.equal(missingReadops.ready, false);
    assert.ok(missingReadops.blockers.some(code => code.startsWith("readops_artifact_")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
