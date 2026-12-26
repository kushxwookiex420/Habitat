import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";

import {
  HEARTBEAT_LABEL,
  HEARTBEAT_SCOPES,
  HEARTBEAT_PROVISION_CONFIRM,
  GITHUB_WRITER_IDS,
  WRITER_FENCE_KEYS,
  attemptControlledTick,
  evaluateContentAutonomousState,
  evaluateControlledTickPreconditions
} from "../ax-writer-inventory.mjs";
import { createWriterFenceStore } from "../ax-writer-fences.mjs";
import { createWriterControls } from "../ax-writer-controls.mjs";
import { createTaskSweeper } from "../ax-task-sweeper.mjs";
import { createGatewayRepository } from "../d1-gateway-repository.mjs";
import { createCockpitRepositoryFromQuery } from "../ax-cockpit-repository.mjs";
import {
  claimExpectedTask,
  claimNextTask,
  claimTask,
  githubIntakeStatus,
  promoteMissionTask,
  readTask,
  reconcilePreparedTasks,
  startTask,
  sweepExpiredLeases
} from "../ax-task-deliveries.mjs";
import { issueClientToken, registerAxGateway, resolveClientToken } from "../ax-gateway.mjs";
import { provisionHeartbeatClient } from "../scripts/ax-gateway-client.mjs";
import { evaluateArtifacts } from "../scripts/writer-readiness.mjs";

const NOW_ISO = "2026-12-26T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const FRESH_ISO = "2026-12-26T11:59:00.000Z";
const quiet = { log() {}, warn() {}, error() {} };
const openTaskFence = async () => ({ readable: true, enabled: true });
const closedTaskFence = async () => ({ readable: true, enabled: false });

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

function flagRepository() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE habitat_ax_control_flags (key TEXT PRIMARY KEY NOT NULL, value_json TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL)");
  const query = queryFrom(db);
  const repository = createCockpitRepositoryFromQuery({ query });
  return { db, query, repository };
}

function deliveryLedger({ withMissions = false } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  if (withMissions) {
    db.exec("CREATE TABLE habitat_ax_missions (id TEXT PRIMARY KEY NOT NULL, status TEXT NOT NULL, record_json TEXT NOT NULL, created_at TEXT, updated_at TEXT)");
  }
  return { db, query: queryFrom(db) };
}

// ---------------------------------------------------------------------- 1. content readback

const stoppedContent = Object.freeze({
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

function controlsWithContent(contentEngine) {
  const flags = flagRepository();
  const fences = createWriterFenceStore({ repository: flags.repository, now: () => NOW_ISO });
  return createWriterControls({
    fences,
    contentEngine,
    githubIntakeStatus: () => githubIntakeStatus({}),
    env: {},
    now: () => NOW_ISO,
    log: quiet
  });
}

test("content readback: missing, null, malformed, and throwing states are UNKNOWN and never stopped", async () => {
  const states = [
    null,
    { autonomousStatus: () => null },
    { autonomousStatus: () => ({ observed: false, source: "system_status" }) },
    { autonomousStatus: () => ({ observed: true, source: "system_status", timerRunning: false }) },
    { autonomousStatus: () => { throw new Error("readback failed"); } }
  ];
  for (const engine of states) {
    const status = await controlsWithContent(engine).status();
    assert.equal(status.controls.contentAutonomous.observed, false);
    assert.equal(status.controls.contentAutonomous.fenceReadable, false);
    assert.equal(evaluateContentAutonomousState(status.controls.contentAutonomous).known, false);
    assert.equal(evaluateContentAutonomousState(status.controls.contentAutonomous).stopped, false);
    assert.equal(status.inventory.fenced.includes("contentAutonomousScheduler"), false);
    assert.equal(status.inventory.fenced.includes("contentAutonomousRoute"), false);
    assert.ok(status.inventory.unknown.includes("contentAutonomousScheduler"));
    assert.ok(status.inventory.unknown.includes("contentAutonomousRoute"));
  }
});

test("content readback: engine-reported unreadable fence stays unknown and blocks readiness", async () => {
  const unavailable = { ...stoppedContent, fenceReadable: false, timerRunning: true };
  const status = await controlsWithContent({ autonomousStatus: () => unavailable }).status();
  assert.equal(status.controls.contentAutonomous.observed, true);
  assert.equal(status.controls.contentAutonomous.fenceReadable, false);
  const evaluation = evaluateContentAutonomousState(status.controls.contentAutonomous);
  assert.equal(evaluation.known, false);
  assert.equal(evaluation.stopped, false);
  assert.equal(evaluation.code, "content_autonomous_fence_unreadable");
  assert.equal(status.inventory.fenced.includes("contentAutonomousScheduler"), false);
  assert.equal(status.inventory.fenced.includes("contentAutonomousRoute"), false);
  assert.ok(status.inventory.unknown.includes("contentAutonomousScheduler"));
  assert.ok(status.inventory.unknown.includes("contentAutonomousRoute"));

  const fixture = greenArtifacts();
  fixture.status.components.writerControls.contentAutonomous = status.controls.contentAutonomous;
  const readiness = await evaluateFixture(fixture);
  assert.equal(readiness.ready, false);
  assert.equal(readiness.verdict, "NOT_READY");
  assert.notEqual(readiness.checks.contentAutonomousStoppedVerified, true);
});

test("content readback: valid stopped state is verified fenced, valid running state is unfenced", async () => {
  const stopped = await controlsWithContent({ autonomousStatus: () => stoppedContent }).status();
  assert.equal(stopped.controls.contentAutonomous.observed, true);
  assert.equal(stopped.controls.contentAutonomous.fenceReadable, true);
  assert.equal(stopped.inventory.fenced.includes("contentAutonomousScheduler"), true);
  assert.equal(stopped.inventory.fenced.includes("contentAutonomousRoute"), true);
  assert.equal(evaluateContentAutonomousState(stopped.controls.contentAutonomous).stopped, true);

  const running = await controlsWithContent({
    autonomousStatus: () => ({ ...stoppedContent, timerRunning: true, routeEnabled: true })
  }).status();
  assert.equal(running.controls.contentAutonomous.observed, true);
  assert.equal(running.inventory.unfenced.includes("contentAutonomousScheduler"), true);
  assert.equal(running.inventory.unfenced.includes("contentAutonomousRoute"), true);
  const evaluation = evaluateContentAutonomousState(running.controls.contentAutonomous);
  assert.equal(evaluation.known, true);
  assert.equal(evaluation.stopped, false);
});

// ---------------------------------------------------------------------- 2. readiness CLI

const completeTaskSweeper = Object.freeze({
  observed: true, source: "system_status", fenceReadable: true, configuredEnabled: true,
  fenceEnabled: false, effectiveEnabled: false, timerRunning: false, inFlight: false, lastCheckAt: NOW_ISO
});
const completeGithubIntake = Object.freeze({
  observed: true, source: "system_status", flagEnabled: true, configured: true, missing: [],
  fenceReadable: true, fenceEnabled: false, effectiveEnabled: false, routeMounted: true
});
const completeContentAutonomous = Object.freeze({
  observed: true, source: "system_status", configuredScheduler: true, inProcessRequested: true,
  routeTokenConfigured: true, fenceReadable: true, fenceEnabled: false, effectiveEnabled: false,
  timerRunning: false, routeEnabled: false
});

function greenArtifacts() {
  const status = {
    ok: true,
    runId: "run-m401-1",
    sourceIdentity: "habitat-staging-m401",
    generatedAt: FRESH_ISO,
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
  const readops = {
    ok: true,
    runId: "run-m401-1",
    sourceIdentity: "habitat-staging-m401",
    generatedAt: FRESH_ISO,
    data: {
      gateway: {
        clientCount: 1,
        clients: [{
          id: "gw-aaaaaaaaaaaa", label: HEARTBEAT_LABEL, scopes: "status:read events:write",
          revokedAt: null, expiresAt: null, lastUsedAt: null, createdAt: "2026-12-25T21:00:00.000Z"
        }],
        leaseOwners: []
      }
    }
  };
  const github = {
    ok: true,
    runId: "run-m401-1",
    sourceIdentity: "habitat-staging-m401",
    generatedAt: FRESH_ISO,
    writers: Object.fromEntries(GITHUB_WRITER_IDS.map(id => [id, { status: "fenced", evidence: "m401_fixture_" + id }]))
  };
  return { status, readops, github };
}

async function evaluateFixture({ status, readops, github }, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ax-m401-ready-"));
  const statusPath = join(dir, "status.json");
  const readopsPath = join(dir, "readops.json");
  const githubPath = join(dir, "github.json");
  try {
    writeFileSync(statusPath, status === undefined ? "{broken" : JSON.stringify(status));
    writeFileSync(readopsPath, readops === undefined ? "{broken" : JSON.stringify(readops));
    writeFileSync(githubPath, github === undefined ? "{broken" : JSON.stringify(github));
    return await evaluateArtifacts({ statusPath, readopsPath, githubPath, nowMs: NOW_MS, ...options });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("readiness CLI: fresh matching green artifacts are ready; stale/future/conflicting evidence is NOT_READY", async () => {
  const base = greenArtifacts();
  const green = await evaluateFixture(base);
  assert.equal(green.ready, true, JSON.stringify(green.blockers));
  assert.equal(green.verdict, "READY_FOR_OWNER_REVIEW");

  const stale = structuredClone(base);
  for (const artifact of [stale.status, stale.readops, stale.github]) artifact.generatedAt = "2026-12-26T11:00:00.000Z";
  const staleResult = await evaluateFixture(stale);
  assert.equal(staleResult.ready, false);
  assert.equal(staleResult.verdict, "NOT_READY");
  assert.ok(staleResult.blockers.includes("status_artifact_stale"));
  assert.ok(staleResult.blockers.includes("readops_artifact_stale"));
  assert.ok(staleResult.blockers.includes("github_artifact_stale"));

  const future = structuredClone(base);
  for (const artifact of [future.status, future.readops, future.github]) artifact.generatedAt = "2026-12-26T12:30:00.000Z";
  const futureResult = await evaluateFixture(future);
  assert.equal(futureResult.ready, false);
  assert.equal(futureResult.verdict, "NOT_READY");
  assert.ok(futureResult.blockers.includes("status_artifact_timestamp_in_future"));

  const conflicting = structuredClone(base);
  conflicting.readops.generatedAt = "2026-12-26T11:45:00.000Z";
  const conflictResult = await evaluateFixture(conflicting);
  assert.equal(conflictResult.ready, false);
  assert.equal(conflictResult.verdict, "NOT_READY");
  assert.ok(conflictResult.blockers.includes("artifact_timestamp_conflict"));
});

test("readiness CLI: missing or mismatched run IDs and source identities are rejected", async () => {
  const base = greenArtifacts();
  const missingRun = structuredClone(base);
  delete missingRun.readops.runId;
  const missingRunResult = await evaluateFixture(missingRun);
  assert.equal(missingRunResult.ready, false);
  assert.equal(missingRunResult.verdict, "NOT_READY");
  assert.ok(missingRunResult.blockers.includes("readops_artifact_run_id_missing"));

  const mismatchRun = structuredClone(base);
  mismatchRun.github.runId = "run-other";
  const mismatchRunResult = await evaluateFixture(mismatchRun);
  assert.equal(mismatchRunResult.ready, false);
  assert.equal(mismatchRunResult.verdict, "NOT_READY");
  assert.ok(mismatchRunResult.blockers.includes("artifact_run_id_mismatch"));

  const missingSource = structuredClone(base);
  delete missingSource.status.sourceIdentity;
  const missingSourceResult = await evaluateFixture(missingSource);
  assert.equal(missingSourceResult.ready, false);
  assert.equal(missingSourceResult.verdict, "NOT_READY");
  assert.ok(missingSourceResult.blockers.includes("status_artifact_source_identity_missing"));

  const mismatchSource = structuredClone(base);
  mismatchSource.readops.sourceIdentity = "other-staging";
  const mismatchSourceResult = await evaluateFixture(mismatchSource);
  assert.equal(mismatchSourceResult.ready, false);
  assert.equal(mismatchSourceResult.verdict, "NOT_READY");
  assert.ok(mismatchSourceResult.blockers.includes("artifact_source_identity_mismatch"));
});

test("readiness CLI: failed, incomplete, or unknown evidence returns NOT_READY", async () => {
  const base = greenArtifacts();
  const failed = structuredClone(base);
  failed.readops.ok = false;
  failed.readops.error = "delivery_state_mismatch";
  const failedResult = await evaluateFixture(failed);
  assert.equal(failedResult.ready, false);
  assert.equal(failedResult.verdict, "NOT_READY");
  assert.ok(failedResult.blockers.includes("readops_artifact_failed"));

  const noOk = structuredClone(base);
  delete noOk.readops.ok;
  const noOkResult = await evaluateFixture(noOk);
  assert.equal(noOkResult.ready, false);
  assert.equal(noOkResult.verdict, "NOT_READY");
  assert.ok(noOkResult.blockers.includes("readops_artifact_failed"));

  const malformedContent = structuredClone(base);
  malformedContent.status.components.writerControls.contentAutonomous = { observed: true, source: "system_status" };
  const malformedResult = await evaluateFixture(malformedContent);
  assert.equal(malformedResult.ready, false);
  assert.equal(malformedResult.verdict, "NOT_READY");
  assert.equal(malformedResult.checks.contentAutonomousStoppedVerified, null);

  const missingFile = structuredClone(base);
  const uuid = "missing.json";
  const dir = mkdtempSync(join(tmpdir(), "ax-m401-missing-"));
  try {
    const statusPath = join(dir, "status.json");
    const githubPath = join(dir, "github.json");
    writeFileSync(statusPath, JSON.stringify(missingFile.status));
    writeFileSync(githubPath, JSON.stringify(missingFile.github));
    const missingResult = await evaluateArtifacts({ statusPath, readopsPath: join(dir, uuid), githubPath, nowMs: NOW_MS });
    assert.equal(missingResult.ready, false);
    assert.equal(missingResult.verdict, "NOT_READY");
    assert.ok(missingResult.blockers.some(code => code.startsWith("readops_artifact_")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readiness CLI process returns NOT_READY for missing, stale, failed, and incomplete evidence", () => {
  const cli = fileURLToPath(new URL("../scripts/writer-readiness.mjs", import.meta.url));
  const run = args => {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    assert.equal(result.error, undefined);
    return { status: result.status, body: JSON.parse(result.stdout.trim()) };
  };
  const missing = run([]);
  assert.equal(missing.status, 1);
  assert.equal(missing.body.ready, false);
  assert.equal(missing.body.verdict, "NOT_READY");

  const dir = mkdtempSync(join(tmpdir(), "ax-m401-cli-"));
  try {
    const write = (name, value) => {
      const path = join(dir, name);
      writeFileSync(path, JSON.stringify(value));
      return path;
    };
    const argsFor = fixture => [
      "--status", write("status.json", fixture.status),
      "--readops", write("readops.json", fixture.readops),
      "--github", write("github.json", fixture.github)
    ];
    const fresh = () => {
      const fixture = greenArtifacts();
      const generatedAt = new Date().toISOString();
      for (const artifact of [fixture.status, fixture.readops, fixture.github]) artifact.generatedAt = generatedAt;
      return fixture;
    };

    const green = run(argsFor(fresh()));
    assert.equal(green.status, 0);
    assert.equal(green.body.ready, true, JSON.stringify(green.body.blockers));
    assert.equal(green.body.verdict, "READY_FOR_OWNER_REVIEW");

    const stale = fresh();
    const oldIso = new Date(Date.now() - 60 * 60_000).toISOString();
    for (const artifact of [stale.status, stale.readops, stale.github]) artifact.generatedAt = oldIso;
    const staleResult = run(argsFor(stale));
    assert.equal(staleResult.status, 1);
    assert.equal(staleResult.body.verdict, "NOT_READY");
    assert.ok(staleResult.body.blockers.includes("status_artifact_stale"));

    const failed = fresh();
    failed.readops.ok = false;
    const failedResult = run(argsFor(failed));
    assert.equal(failedResult.status, 1);
    assert.equal(failedResult.body.verdict, "NOT_READY");
    assert.ok(failedResult.body.blockers.includes("readops_artifact_failed"));

    const incomplete = fresh();
    delete incomplete.github.runId;
    const incompleteResult = run(argsFor(incomplete));
    assert.equal(incompleteResult.status, 1);
    assert.equal(incompleteResult.body.verdict, "NOT_READY");
    assert.ok(incompleteResult.body.blockers.includes("github_artifact_run_id_missing"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------- 3. heartbeat provisioning

function heartbeatEnv() {
  return { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), HABITAT_D1_API_TOKEN: "d1-test-token" };
}

async function heartbeatRepository() {
  const db = new DatabaseSync(":memory:");
  const query = queryFrom(db);
  const repository = createGatewayRepository({ query, now: () => NOW_ISO });
  await repository.initialize();
  return { db, query, repository };
}

test("heartbeat provisioning: unavailable or incomplete inventory is refused before any client is created", async () => {
  const env = heartbeatEnv();
  const created = [];
  const noInventory = { async createClient(client) { created.push(client); return {}; } };
  const missing = await provisionHeartbeatClient({ repository: noInventory, confirm: HEARTBEAT_PROVISION_CONFIRM, env, now: () => NOW_MS });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "heartbeat_client_inventory_unavailable");
  assert.equal(created.length, 0);

  const throwInventory = { async createClient(client) { created.push(client); }, async listClients() { throw new Error("inventory down"); } };
  const thrown = await provisionHeartbeatClient({ repository: throwInventory, confirm: HEARTBEAT_PROVISION_CONFIRM, env, now: () => NOW_MS });
  assert.equal(thrown.code, "heartbeat_client_inventory_unreadable");

  const partialInventory = {
    async createClient(client) { created.push(client); },
    async listClients() { return [{ id: "gw-111111111111", label: "partial" }]; }
  };
  const partial = await provisionHeartbeatClient({ repository: partialInventory, confirm: HEARTBEAT_PROVISION_CONFIRM, env, now: () => NOW_MS });
  assert.equal(partial.code, "heartbeat_client_inventory_incomplete");
  assert.equal(created.length, 0);
});

test("heartbeat provisioning: duplicate refusal still applies when inventory contains malformed rows", async () => {
  const { repository } = await heartbeatRepository();
  const env = heartbeatEnv();
  const first = await provisionHeartbeatClient({ repository, confirm: HEARTBEAT_PROVISION_CONFIRM, env, now: () => NOW_MS });
  assert.equal(first.ok, true, JSON.stringify(first));
  const wrapped = {
    ...repository,
    async listClients() {
      const rows = await repository.listClients();
      return [...rows, { id: "not-a-client" }];
    }
  };
  const duplicate = await provisionHeartbeatClient({ repository: wrapped, confirm: HEARTBEAT_PROVISION_CONFIRM, env, now: () => NOW_MS });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, "heartbeat_client_already_active");
  assert.equal((await repository.listClients()).length, 1);
});

test("heartbeat provisioning: post-provisioning identity and scope verification fails closed and revokes", async () => {
  const env = heartbeatEnv();
  let createdId = null;
  async function attempt(tamper) {
    const base = await heartbeatRepository();
    let listCalls = 0;
    let revoked = null;
    const wrapped = {
      ...base.repository,
      async createClient(client) {
        const row = await base.repository.createClient(client);
        createdId = row.id;
        return row;
      },
      async listClients() {
        listCalls += 1;
        const rows = await base.repository.listClients();
        return listCalls === 2 ? tamper(rows, createdId) : rows;
      },
      async revokeClient(id, options) {
        revoked = id;
        return base.repository.revokeClient(id, options);
      }
    };
    const result = await provisionHeartbeatClient({ repository: wrapped, confirm: HEARTBEAT_PROVISION_CONFIRM, env, now: () => NOW_MS });
    assert.equal(result.ok, false);
    assert.equal(result.token, undefined);
    return { result, revoked, base, createdId };
  }

  const badScope = await attempt((rows, id) => rows.map(row => row.id === id ? { ...row, scopes: [...row.scopes, "tasks:write"] } : row));
  assert.equal(badScope.result.code, "heartbeat_post_verify_scope_mismatch");
  assert.ok(badScope.createdId);
  assert.equal(badScope.revoked, badScope.createdId);

  const badIdentity = await attempt((rows, id) => rows.map(row => row.id === id ? { ...row, label: "not-heartbeat" } : row));
  assert.equal(badIdentity.result.code, "heartbeat_post_verify_identity_mismatch");
  assert.ok(badIdentity.revoked);

  const badHash = await attempt((rows, id) => rows.map(row => row.id === id ? { ...row, tokenHash: "0".repeat(64) } : row));
  assert.equal(badHash.result.code, "heartbeat_post_verify_identity_mismatch");
  assert.ok(badHash.revoked);

  const unreadable = await attempt(() => { throw new Error("post inventory down"); });
  assert.equal(unreadable.result.code, "heartbeat_post_verify_inventory_unreadable");
  assert.ok(unreadable.revoked);

  const duplicate = await attempt((rows, id) => {
    const row = rows.find(item => item.id === id);
    return [...rows, { ...row, id: "gw-bbbbbbbbbbbb", tokenHash: "1".repeat(64) }];
  });
  assert.equal(duplicate.result.code, "heartbeat_post_verify_duplicate_or_mismatch");
  assert.ok(duplicate.revoked);
});

test("heartbeat provisioning: success is independently verified and keeps least privilege", async () => {
  const { repository } = await heartbeatRepository();
  const env = heartbeatEnv();
  const issued = await provisionHeartbeatClient({ repository, confirm: HEARTBEAT_PROVISION_CONFIRM, env, now: () => NOW_MS });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  assert.equal(issued.verified, true);
  assert.equal(issued.label, HEARTBEAT_LABEL);
  assert.deepEqual(issued.scopes, HEARTBEAT_SCOPES);
  const clients = await repository.listClients();
  assert.equal(clients.length, 1);
  assert.equal(clients[0].id, issued.clientId);
  assert.deepEqual(clients[0].scopes, HEARTBEAT_SCOPES);
  assert.equal(JSON.stringify(clients).includes(issued.token), false);
  const auth = "Bearer " + issued.token;
  assert.equal((await resolveClientToken({ repository, authorization: auth, scope: "status:read", now: () => NOW_MS })).ok, true);
  assert.equal((await resolveClientToken({ repository, authorization: auth, scope: "events:write", now: () => NOW_MS })).ok, true);
  for (const scope of ["tasks:write", "missions:write", "workforce:admin", "pipeline:write"]) {
    const refused = await resolveClientToken({ repository, authorization: auth, scope, now: () => NOW_MS });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "gateway_scope_required");
  }
  const audit = await repository.listAudit({ limit: 10 });
  assert.equal(audit[0].path, "client:provision-heartbeat");
  assert.equal(JSON.stringify(audit).includes(issued.token), false);
});

// ---------------------------------------------------------------------- 4. controlled tick

function tickPreconditions() {
  return evaluateControlledTickPreconditions({
    gateAApproved: true,
    gateCApproved: true,
    preTickVerified: true,
    readiness: { ready: true, blockers: [] }
  });
}

test("controlled tick: overlapping calls run at most one scheduler tick", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const scheduler = {
    async tick() {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await gate;
        return { ok: true, ran: true };
      } finally {
        active -= 1;
      }
    }
  };
  const preconditions = tickPreconditions();
  const first = attemptControlledTick({ scheduler, preconditions });
  const second = await attemptControlledTick({ scheduler, preconditions });
  assert.equal(second.ok, false);
  assert.equal(second.ran, false);
  assert.equal(second.code, "controlled_tick_in_flight");
  assert.equal(calls, 1);
  release();
  const firstResult = await first;
  assert.equal(firstResult.ok, true);
  assert.equal(maxActive, 1);
  const third = await attemptControlledTick({ scheduler: { async tick() { return { ok: true, ran: true }; } }, preconditions });
  assert.equal(third.ok, true);
});

test("controlled tick: exceptions and failed ticks release the guard safely", async () => {
  const preconditions = tickPreconditions();
  const throwing = await attemptControlledTick({
    scheduler: { async tick() { throw new Error("tick exploded"); } },
    preconditions
  });
  assert.equal(throwing.ok, false);
  assert.equal(throwing.ran, false);
  assert.equal(throwing.code, "controlled_tick_failed");

  let ran = 0;
  const afterThrow = await attemptControlledTick({
    scheduler: { async tick() { ran += 1; return { ok: true, ran: true }; } },
    preconditions
  });
  assert.equal(afterThrow.ok, true);
  assert.equal(ran, 1);

  const reportedFailure = await attemptControlledTick({
    scheduler: { async tick() { return { ok: false, ran: false, code: "lock_held" }; } },
    preconditions
  });
  assert.equal(reportedFailure.ok, false);
  assert.equal(reportedFailure.code, "lock_held");
  const afterFailure = await attemptControlledTick({
    scheduler: { async tick() { ran += 1; return { ok: true, ran: true }; } },
    preconditions
  });
  assert.equal(afterFailure.ok, true);
  assert.equal(ran, 2);

  const rejectedPreconditions = await attemptControlledTick({
    scheduler: { async tick() { ran += 1; return { ok: true }; } },
    preconditions: { ok: false, blockers: ["gate_c_not_approved"] }
  });
  assert.equal(rejectedPreconditions.ok, false);
  assert.equal(rejectedPreconditions.code, "gate_c_not_approved");
});

test("controlled tick: a fresh module instance after restart has a clean guard and still serializes", async () => {
  const preconditions = tickPreconditions();
  // Simulates a process restart: module-level single-flight state is fresh.
  const fresh = await import(new URL("../ax-writer-inventory.mjs", import.meta.url).href + "?restart=" + Date.now());
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const scheduler = {
    async tick() {
      calls += 1;
      await gate;
      return { ok: true, ran: true };
    }
  };
  const first = fresh.attemptControlledTick({ scheduler, preconditions });
  const second = await fresh.attemptControlledTick({ scheduler, preconditions });
  assert.equal(second.code, "controlled_tick_in_flight");
  release();
  assert.equal((await first).ok, true);
  assert.equal(calls, 1);
});

// ---------------------------------------------------------------------- 5. delivery fencing

async function insertDelivery(query, { id, state = "blocked", missionId = null, lastError = null, attempts = 1, leaseOwner = null, leaseExpiresAt = null }) {
  await query(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) VALUES (?, 'github', ?, '332042516', 149, 'directive', '/habitat-task pinned', ?, ?, ?, ?, ?, ?, ?, ?)",
    [id, "delivery-" + id, state, attempts, leaseOwner, leaseExpiresAt, missionId, lastError, NOW_ISO, NOW_ISO]
  );
}

test("delivery fencing: direct promotion and explicit claim refuse while fenced and preserve the blocked row", async () => {
  const { query } = deliveryLedger({ withMissions: true });
  await query("INSERT INTO habitat_ax_missions (id, status, record_json, created_at, updated_at) VALUES ('msn_1', 'approved', ?, ?, ?)", [
    JSON.stringify({ id: "msn_1", status: "approved", approvals: [] }), NOW_ISO, NOW_ISO
  ]);
  await insertDelivery(query, { id: "blocked-1", missionId: "msn_1", lastError: "approval_required" });
  const before = await readTask({ query, taskId: "blocked-1" });

  for (const fenceCheck of [closedTaskFence, async () => ({ readable: false, enabled: false }), async () => { throw new Error("fence down"); }, null]) {
    const claim = await claimTask({ query, taskId: "blocked-1", owner: "worker-fenced", fenceCheck });
    assert.equal(claim.ok, false);
    assert.match(claim.code, /^delivery_fence/);
    const promoted = await promoteMissionTask({ query, taskId: "blocked-1", missionId: "msn_1", fenceCheck });
    assert.equal(promoted.ok, false);
    assert.match(promoted.code, /^delivery_fence/);
    const reconciled = await reconcilePreparedTasks({ query, fenceCheck });
    assert.equal(reconciled.ok, false);
    assert.match(reconciled.code, /^delivery_fence/);
    const after = await readTask({ query, taskId: "blocked-1" });
    assert.equal(after.task.state, "blocked");
    assert.equal(after.task.last_error, "approval_required");
    assert.equal(after.task.attempts, before.task.attempts);
    assert.equal(after.task.lease_owner, null);
  }

  const promoted = await promoteMissionTask({ query, taskId: "blocked-1", missionId: "msn_1", fenceCheck: openTaskFence });
  assert.equal(promoted.ok, true);
  assert.equal(promoted.state, "queued");
  const claimed = await claimTask({ query, taskId: "blocked-1", owner: "worker-enabled", fenceCheck: openTaskFence });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.state, "running");
});

test("delivery fencing: explicit claim handles duplicate execution and expired leases atomically", async () => {
  const { query } = deliveryLedger();
  await insertDelivery(query, { id: "blocked-race", state: "blocked" });
  const [first, second] = await Promise.all([
    claimTask({ query, taskId: "blocked-race", owner: "worker-a", fenceCheck: openTaskFence, now: () => NOW_MS }),
    claimTask({ query, taskId: "blocked-race", owner: "worker-b", fenceCheck: openTaskFence, now: () => NOW_MS })
  ]);
  assert.equal([first, second].filter(result => result.ok).length, 1);
  assert.equal([first, second].filter(result => !result.ok && result.code === "task_not_claimable").length, 1);
  const afterRace = await readTask({ query, taskId: "blocked-race" });
  assert.equal(afterRace.task.state, "running");
  assert.equal(afterRace.task.attempts, 2);

  await insertDelivery(query, { id: "expired-1", state: "queued" });
  const held = await claimTask({ query, taskId: "expired-1", owner: "worker-old", fenceCheck: openTaskFence, leaseMs: 1000, now: () => NOW_MS });
  assert.equal(held.ok, true);
  const swept = await sweepExpiredLeases({ query, now: () => new Date(NOW_MS + 5000).toISOString() });
  assert.deepEqual(swept.requeued, ["expired-1"]);
  const fenced = await claimTask({ query, taskId: "expired-1", owner: "worker-new", fenceCheck: closedTaskFence, leaseMs: 1000, now: () => NOW_MS + 5000 });
  assert.equal(fenced.ok, false);
  assert.equal(fenced.code, "delivery_fenced");
  assert.equal((await readTask({ query, taskId: "expired-1" })).task.state, "queued");

  const [reclaimA, reclaimB] = await Promise.all([
    claimTask({ query, taskId: "expired-1", owner: "worker-new-a", fenceCheck: openTaskFence, leaseMs: 1000, now: () => NOW_MS + 5000 }),
    claimTask({ query, taskId: "expired-1", owner: "worker-new-b", fenceCheck: openTaskFence, leaseMs: 1000, now: () => NOW_MS + 5000 })
  ]);
  assert.equal([reclaimA, reclaimB].filter(result => result.ok).length, 1);
  const afterReclaim = await readTask({ query, taskId: "expired-1" });
  assert.equal(afterReclaim.task.state, "running");
  assert.equal(afterReclaim.task.attempts, 3);
  assert.ok(["worker-new-a", "worker-new-b"].includes(afterReclaim.task.lease_owner));

  // An expired acknowledgment is also an explicit-claim path and obeys the fence.
  await insertDelivery(query, { id: "expired-ack", state: "queued" });
  const ack = await claimExpectedTask({ query, taskId: "expired-ack", owner: "worker-ack-old", leaseMs: 1000, now: () => NOW_MS });
  assert.equal(ack.ok, true);
  assert.equal(ack.state, "acknowledged");
  const ackFenced = await claimTask({ query, taskId: "expired-ack", owner: "worker-ack-new", fenceCheck: closedTaskFence, leaseMs: 1000, now: () => NOW_MS + 5000 });
  assert.equal(ackFenced.code, "delivery_fenced");
  assert.equal((await readTask({ query, taskId: "expired-ack" })).task.state, "acknowledged");
  const ackAllowed = await claimTask({ query, taskId: "expired-ack", owner: "worker-ack-new", fenceCheck: openTaskFence, leaseMs: 1000, now: () => NOW_MS + 5000 });
  assert.equal(ackAllowed.ok, true);
  assert.equal(ackAllowed.attempts, 2);
});

test("delivery fencing: sweeper path preserves pinned blocked delivery and alternate claim helpers skip it", async () => {
  const { query } = deliveryLedger({ withMissions: true });
  await query("INSERT INTO habitat_ax_missions (id, status, record_json, created_at, updated_at) VALUES ('msn_pinned', 'approved', ?, ?, ?)", [
    JSON.stringify({ id: "msn_pinned", status: "approved", approvals: [] }), NOW_ISO, NOW_ISO
  ]);
  await insertDelivery(query, { id: "pinned-blocked", missionId: null, lastError: "approval_required" });
  await insertDelivery(query, { id: "reconcilable", state: "blocked", missionId: "msn_pinned", lastError: "approval_required" });
  const flags = flagRepository();
  const store = createWriterFenceStore({ repository: flags.repository, now: () => NOW_ISO });
  let writerControls = null;
  const sweeper = createTaskSweeper({
    enabled: true,
    query,
    fenceCheck: async () => writerControls ? writerControls.checkTaskSweeperFence() : { readable: false, enabled: false },
    sweep: async ({ query: q, now: clock }) => {
      const leases = await sweepExpiredLeases({ query: q, now: clock });
      const prepared = await reconcilePreparedTasks({ query: q, now: clock, fenceCheck: openTaskFence });
      return { ...leases, prepared };
    },
    log: quiet,
    now: () => NOW_MS
  });
  writerControls = createWriterControls({ fences: store, taskSweeper: sweeper, env: {}, now: () => NOW_ISO, log: quiet });
  await writerControls.start();
  assert.equal((await sweeper.sweepOnce()).skipped, "fenced");
  assert.equal((await readTask({ query, taskId: "pinned-blocked" })).task.state, "blocked");
  assert.equal((await readTask({ query, taskId: "reconcilable" })).task.state, "blocked");

  assert.equal((await claimNextTask({ query, owner: "worker-next", now: () => NOW_MS })).code, "no_claimable_task");
  assert.equal((await claimExpectedTask({ query, taskId: "pinned-blocked", owner: "worker-exp", now: () => NOW_MS })).ok, false);
  assert.equal((await startTask({ query, taskId: "pinned-blocked", owner: "worker-start", now: () => NOW_MS })).ok, false);

  await writerControls.setFence({ writer: "taskSweeper", enabled: true, reason: "test", by: "owner" });
  await sweeper.sweepOnce();
  const pinned = await readTask({ query, taskId: "pinned-blocked" });
  assert.equal(pinned.task.state, "blocked");
  assert.equal(pinned.task.last_error, "approval_required");
  assert.equal((await readTask({ query, taskId: "reconcilable" })).task.state, "queued");
  sweeper.stop();
});

test("delivery fencing: gateway explicit claim route refuses fenced claims and succeeds only when enabled", async () => {
  const { db, query } = deliveryLedger();
  const gatewayRepository = createGatewayRepository({ query, now: () => NOW_ISO });
  await gatewayRepository.initialize();
  await insertDelivery(query, { id: "gw-blocked", state: "blocked" });
  const issued = await issueClientToken({ repository: gatewayRepository, label: "task-client", scopes: ["tasks:write"], now: () => NOW_ISO });
  assert.equal(issued.ok, true);
  const app = express();
  app.use(express.json({ limit: "64kb" }));
  let fence = { readable: true, enabled: false };
  registerAxGateway(app, {
    enabled: true,
    repository: gatewayRepository,
    taskSweeperFenceCheck: async () => fence,
    rateLimit: { windowMs: 60_000, max: 60 },
    now: () => NOW_MS,
    log: quiet
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  const claim = (nonce) => fetch(base + "/ax/v1/tasks/gw-blocked/claim", {
    method: "POST",
    headers: {
      authorization: "Bearer " + issued.token,
      "content-type": "application/json",
      "x-ax-nonce": nonce,
      "x-ax-timestamp": String(NOW_MS)
    },
    body: "{}"
  });
  try {
    const refused = await claim("m401-nonce-fenced-1");
    assert.equal(refused.status, 503);
    const refusedBody = await refused.json();
    assert.equal(refusedBody.code, "delivery_fenced");
    assert.equal((await readTask({ query, taskId: "gw-blocked" })).task.state, "blocked");

    fence = { readable: false, enabled: false };
    const unreadable = await claim("m401-nonce-unreadable-1");
    assert.equal(unreadable.status, 503);
    assert.equal((await unreadable.json()).code, "delivery_fence_unreadable");
    assert.equal((await readTask({ query, taskId: "gw-blocked" })).task.state, "blocked");

    fence = { readable: true, enabled: true };
    const allowed = await claim("m401-nonce-enabled-1");
    assert.equal(allowed.status, 200);
    const allowedBody = await allowed.json();
    assert.equal(allowedBody.ok, true);
    assert.equal((await readTask({ query, taskId: "gw-blocked" })).task.state, "running");
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
});
