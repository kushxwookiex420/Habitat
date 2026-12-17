import test from "node:test";
import assert from "node:assert/strict";
import { runningControls } from "./helpers/running-controls.mjs";
import { applyMissionTransitionMigration } from "./helpers/mission-transition-fixture.mjs";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import express from "express";
import { createWorkforceRepository } from "../d1-workforce-repository.mjs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createGatewayRepository } from "../d1-gateway-repository.mjs";
import { runGatewaySmoke } from "../scripts/ax-gateway-smoke.mjs";
import { createDurableWorkforce } from "../ax-durable-workforce.mjs";
import { createMissionRuntime } from "../ax-mission-runtime.mjs";
import { createOwnerAttestation } from "../ax-owner-attestation.mjs";
import { approvalSigningFields } from "../ax-mission-policy.mjs";
import { issueClientToken, registerAxGateway } from "../ax-gateway.mjs";
import { createHeartbeatRepository } from "../d1-heartbeat-repository.mjs";
import { createHeartbeatMonitor } from "../ax-heartbeat.mjs";
import { validateSubmission, reserveSubmission } from "../ax-chatgpt-contract.mjs";
import { claimNextTask, completeTask, readTask, recordProgress, reconcilePreparedTasks, startTask, sweepExpiredLeases } from "../ax-task-deliveries.mjs";

const quiet = { log() {}, warn() {}, error() {} };
const NOW = Date.parse("2026-11-24T18:00:00.000Z");
const now = () => NOW;
const SECRET = "owner-attestation-test-secret-0123456789";

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

const executors = {
  "coder-adapter": async ({ task }) => ({ result: { status: "completed", evidence: ["done " + task.id], tests: { ran: 1, passed: 1, failed: 0 } } }),
  "verifier-adapter": async () => ({ ok: true, evidence: ["independent 1/1"], tests: { ran: 1, passed: 1, failed: 0 } })
};

async function harness({ gatewayEnabled = true, rateLimit = { windowMs: 60_000, max: 60 }, executors: executorOverride = null, ciVerifier = null, wrapRuntime = null } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  const query = queryFrom(db);
  const missionStore = createMissionRepository({ query, now });
  await missionStore.initialize();
  applyMissionTransitionMigration(db);
  const workforceRepo = createWorkforceRepository({ query, now });
  const workforce = createDurableWorkforce({
    repository: workforceRepo,
    adapters: [
      { id: "coder-adapter", kind: "coding", execute: async () => ({}), health: async () => ({ status: "healthy" }) },
      { id: "verifier-adapter", kind: "verification", execute: async () => ({}) }
    ],
    now,
    log: quiet
  });
  await workforce.hydrate();
  await workforce.registerAgent({ id: "coder.one", specialty: "coding", adapterId: "coder-adapter", capabilities: ["coding", "tests"], permissions: { allowed: ["coding", "tests"], denied: [] }, availability: { maxConcurrent: 2 } });
  await workforce.registerAgent({ id: "verifier.one", specialty: "verification", adapterId: "verifier-adapter", capabilities: ["verification"], permissions: { allowed: ["verification"], denied: [] }, availability: { maxConcurrent: 2 } });

  const gatewayRepo = createGatewayRepository({ query, now });
  await gatewayRepo.initialize();
  await query("CREATE TABLE IF NOT EXISTS habitat_ax_chatgpt_submissions (client_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, payload_hash TEXT NOT NULL, mission_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY (client_id, idempotency_key))");
  await query("CREATE INDEX IF NOT EXISTS habitat_ax_chatgpt_submissions_mission ON habitat_ax_chatgpt_submissions (mission_id)");
  await query("CREATE TABLE IF NOT EXISTS habitat_ax_acceptance_claims (claim_key TEXT NOT NULL PRIMARY KEY, mission_id TEXT NOT NULL, client_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, claim_token TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL)");
  const ownerVerifier = createOwnerAttestation({ secret: SECRET, now: () => NOW });
  const heartbeatRepository = createHeartbeatRepository({ query, now });
  await heartbeatRepository.initialize();
  const heartbeat = createHeartbeatMonitor({
    repository: heartbeatRepository,
    missionRuntime: { missions: async ({ limit } = {}) => missionRuntime.missions({ limit }) },
    statusProvider: async () => ({ version: "0.8.6", commit: "test", components: { identity: { name: "Ax" } } }),
    now,
    log: quiet
  });
  const missionRuntime = createMissionRuntime({
    controls: runningControls(),
    env: { HABITAT_MISSIONS_ENABLED: "true", CLOUDFLARE_ACCOUNT_ID: "a", HABITAT_D1_DATABASE_ID: "d", HABITAT_D1_API_TOKEN: "t" },
    query,
    repository: missionStore,
    workforce,
    executors: executorOverride || executors,
    verifierAgentId: "verifier.one",
    ownerVerifier,
    now: () => new Date(NOW).toISOString(),
    log: quiet
  });
  await missionRuntime.initialize();
  const exposedRuntime = wrapRuntime ? wrapRuntime(missionRuntime) : missionRuntime;

  const app = express();
  app.use(express.json({ limit: "64kb", verify: (req, _res, buffer) => { req.rawBody = buffer.toString("utf8"); } }));
  registerAxGateway(app, {
    enabled: gatewayEnabled,
    repository: gatewayRepo,
    missionRuntime: exposedRuntime,
    heartbeat,
    ownerVerifier,
    ciVerifier,
    rateLimit,
    now,
    log: quiet,
    statusProvider: async () => ({
      version: "0.8.6",
      commit: "test",
      uptimeSeconds: 1,
      components: {
        identity: { state: "persistent", name: "Ax", digest: "a".repeat(64), persisted: true, providerIndependent: true },
        workforce: { state: "disabled", enabled: false },
        missions: { state: "running", enabled: true },
        storage: { state: "ready" },
        workers: { execution: { state: "unavailable" } }
      }
    })
  });
  const server = await new Promise(resolve => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  // A failed assertion must not keep the runner alive waiting for a socket that is never closed.
  server.unref();
  const base = "http://127.0.0.1:" + server.address().port;
  return { db, query, missionStore, gatewayRepo, missionRuntime: exposedRuntime, heartbeat, heartbeatRepository, ownerVerifier, server, base };
}

async function client(harness, scopes = ["status:read", "missions:read", "missions:create", "missions:write", "missions:approve", "recovery:write", "events:write"], expiresAt = null) {
  const issued = await issueClientToken({ repository: harness.gatewayRepo, label: "ChatGPT", scopes, expiresAt, now: () => new Date(NOW).toISOString() });
  assert.equal(issued.ok, true);
  return issued;
}

function nonce() {
  return { "x-ax-nonce": "n" + NOW.toString(36) + Math.random().toString(36).slice(2), "x-ax-timestamp": String(NOW) };
}

test("the gateway is disabled by default and returns 503 without checking a token", async () => {
  const h = await harness({ gatewayEnabled: false });
  const response = await fetch(h.base + "/ax/v1/status");
  assert.equal(response.status, 503);
  assert.equal((await fetch(h.base + "/ax/v1/openapi.json")).status, 503);
  const body = await response.json();
  assert.equal(body.code, "gateway_disabled");
  h.server.close();
  h.db.close();
});

test("authentication rejects missing, malformed and unknown tokens without leaking details", async () => {
  const h = await harness();
  assert.equal((await fetch(h.base + "/ax/v1/status")).status, 401);
  assert.equal((await fetch(h.base + "/ax/v1/status", { headers: { authorization: "Bearer nope" } })).status, 401);
  assert.equal((await fetch(h.base + "/ax/v1/status", { headers: { authorization: "Bearer axg_gw-abcdef_" + "x".repeat(40) } })).status, 401);
  h.server.close();
  h.db.close();
});

test("the mission credential scopes cannot create a mission outside the acceptance claim", async () => {
  const h = await harness();
  const issued = await client(h, ["missions:read", "missions:write"]);
  const response = await fetch(h.base + "/ax/v1/missions", {
    method: "POST",
    headers: { authorization: "Bearer " + issued.token, "content-type": "application/json", ...nonce() },
    body: JSON.stringify({ objective: "Bypass the acceptance claim", acceptanceCriteria: ["It must not work"] })
  });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).code, "gateway_scope_required");
  const missions = await h.query("SELECT COUNT(*) AS n FROM habitat_ax_missions");
  assert.equal(Number(missions[0].n), 0, "the general intake created no mission");
  h.server.close();
  h.db.close();
});

test("scopes are least-privilege: a read-only client cannot submit a mission", async () => {
  const h = await harness();
  const issued = await client(h, ["status:read"]);
  const response = await fetch(h.base + "/ax/v1/missions", {
    method: "POST",
    headers: { authorization: "Bearer " + issued.token, "content-type": "application/json", ...nonce() },
    body: JSON.stringify({ objective: "Do a thing", acceptanceCriteria: ["It is done"] })
  });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).code, "gateway_scope_required");
  h.server.close();
  h.db.close();
});

test("status is readable and contains no credential", async () => {
  const h = await harness();
  const issued = await client(h, ["status:read"]);
  const response = await fetch(h.base + "/ax/v1/status", { headers: { authorization: "Bearer " + issued.token } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.identity.name, "Ax");
  assert.equal(body.delivery.received, true);
  const text = JSON.stringify(body);
  assert.doesNotMatch(text, /axg_|Bearer|owner-attestation-test/);
  h.server.close();
  h.db.close();
});

test("recovery:write alone cannot advance missions through the recover endpoint", async () => {
  const h = await harness();
  const issued = await client(h, ["recovery:write"]);
  const response = await fetch(h.base + "/ax/v1/recover", {
    method: "POST",
    headers: { authorization: "Bearer " + issued.token, ...nonce() }
  });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).code, "gateway_scope_required");
  const audit = await h.gatewayRepo.listAudit({ limit: 20 });
  assert.ok(audit.some(entry => entry.path === "/ax/v1/recover" && entry.status === 403));
  h.server.close();
  h.db.close();
});

test("ChatGPT flow: submit mission, acknowledge, recover, retrieve verified result", async () => {
  const h = await harness();
  const issued = await client(h);
  const headers = { authorization: "Bearer " + issued.token, "content-type": "application/json" };

  const submitted = await fetch(h.base + "/ax/v1/missions", {
    method: "POST",
    headers: { ...headers, ...nonce(), "idempotency-key": "chatgpt-test-1" },
    body: JSON.stringify({ objective: "Add a health check endpoint.", acceptanceCriteria: ["Health returns 200"] })
  });
  assert.equal(submitted.status, 202);
  const accepted = await submitted.json();
  assert.equal(accepted.delivery.received, true);
  assert.equal(accepted.delivery.executed, false);
  assert.match(accepted.missionId, /^msn_/);

  const before = await (await fetch(h.base + "/ax/v1/missions/" + accepted.missionId, { headers })).json();
  assert.equal(before.delivery.executed, false);
  assert.equal(before.mission.status, "planned");

  const recovered = await fetch(h.base + "/ax/v1/recover", { method: "POST", headers: { ...headers, ...nonce() } });
  assert.equal(recovered.status, 200);

  const after = await (await fetch(h.base + "/ax/v1/missions/" + accepted.missionId, { headers })).json();
  assert.equal(after.mission.status, "completed");
  assert.equal(after.delivery.verified, true);
  assert.equal(after.mission.tasks[0].status, "completed");

  const list = await (await fetch(h.base + "/ax/v1/missions", { headers })).json();
  assert.equal(list.count, 1);
  const audit = await (await fetch(h.base + "/ax/v1/audit", { headers })).json();
  assert.ok(audit.entries.some(entry => entry.path === "/ax/v1/missions" && entry.status === 202));
  h.server.close();
  h.db.close();
});

test("a duplicate submission with the same Idempotency-Key returns the same mission", async () => {
  const h = await harness();
  const issued = await client(h);
  const headers = { authorization: "Bearer " + issued.token, "content-type": "application/json" };
  const send = () => fetch(h.base + "/ax/v1/missions", {
    method: "POST",
    headers: { ...headers, ...nonce(), "idempotency-key": "same-request" },
    body: JSON.stringify({ objective: "Duplicate test", acceptanceCriteria: ["Once only"] })
  }).then(response => response.json());
  const first = await send();
  const second = await send();
  assert.equal(second.missionId, first.missionId);
  assert.equal(second.duplicate, true);
  h.server.close();
  h.db.close();
});

test("a duplicate mission submission never re-executes completed work", async () => {
  const h = await harness();
  const issued = await client(h);
  const headers = { authorization: "Bearer " + issued.token, "content-type": "application/json" };
  const submit = () => fetch(h.base + "/ax/v1/missions", {
    method: "POST",
    headers: { ...headers, ...nonce(), "idempotency-key": "mission-execution-once" },
    body: JSON.stringify({ objective: "Execute once", acceptanceCriteria: ["One execution"] })
  }).then(response => response.json());

  const first = await submit();
  await fetch(h.base + "/ax/v1/recover", { method: "POST", headers: { ...headers, ...nonce() } });
  const completed = await (await fetch(h.base + "/ax/v1/missions/" + first.missionId, { headers })).json();
  assert.equal(completed.mission.status, "completed");
  assert.equal(completed.delivery.verified, true);
  const taskCount = completed.mission.tasks.length;
  assert.ok(taskCount > 0);
  assert.ok(completed.mission.tasks.every(task => task.status === "completed"));

  const duplicate = await submit();
  assert.equal(duplicate.missionId, first.missionId);
  assert.equal(duplicate.duplicate, true);
  await fetch(h.base + "/ax/v1/recover", { method: "POST", headers: { ...headers, ...nonce() } });
  const after = await (await fetch(h.base + "/ax/v1/missions/" + first.missionId, { headers })).json();
  assert.equal(after.mission.status, "completed");
  assert.equal(after.mission.tasks.length, taskCount);
  assert.ok(after.mission.tasks.every(task => task.status === "completed"));
  assert.equal((await h.missionRuntime.missions({ limit: 10 })).missions.length, 1, "only one mission exists");
  h.server.close();
  h.db.close();
});

test("a replayed nonce is refused even when the body changes", async () => {
  const h = await harness();
  const issued = await client(h);
  const reuse = nonce();
  const headers = { authorization: "Bearer " + issued.token, "content-type": "application/json", ...reuse };
  const first = await fetch(h.base + "/ax/v1/missions", {
    method: "POST", headers, body: JSON.stringify({ objective: "First", acceptanceCriteria: ["a"] })
  });
  assert.equal(first.status, 202);
  const second = await fetch(h.base + "/ax/v1/missions", {
    method: "POST", headers, body: JSON.stringify({ objective: "Second", acceptanceCriteria: ["b"] })
  });
  assert.equal(second.status, 409);
  assert.equal((await second.json()).code, "gateway_nonce_replayed");
  h.server.close();
  h.db.close();
});

test("POST without a nonce or with a stale timestamp is rejected", async () => {
  const h = await harness();
  const issued = await client(h);
  const headers = { authorization: "Bearer " + issued.token, "content-type": "application/json" };
  const noNonce = await fetch(h.base + "/ax/v1/missions", { method: "POST", headers, body: JSON.stringify({ objective: "x", acceptanceCriteria: ["y"] }) });
  assert.equal(noNonce.status, 400);
  const stale = await fetch(h.base + "/ax/v1/missions", {
    method: "POST",
    headers: { ...headers, ...nonce(), "x-ax-timestamp": String(NOW - 60 * 60 * 1000) },
    body: JSON.stringify({ objective: "x", acceptanceCriteria: ["y"] })
  });
  assert.equal(stale.status, 400);
  assert.equal((await stale.json()).code, "gateway_timestamp_invalid");
  h.server.close();
  h.db.close();
});

test("expired and revoked clients are refused", async () => {
  const h = await harness();
  const expired = await client(h, ["status:read"], new Date(NOW - 1000).toISOString());
  assert.equal((await fetch(h.base + "/ax/v1/status", { headers: { authorization: "Bearer " + expired.token } })).status, 401);

  const live = await client(h, ["status:read"]);
  await h.gatewayRepo.revokeClient(live.clientId, { at: new Date(NOW).toISOString(), reason: "test" });
  const response = await fetch(h.base + "/ax/v1/status", { headers: { authorization: "Bearer " + live.token } });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).code, "gateway_client_revoked");
  h.server.close();
  h.db.close();
});

test("rate limiting is per client", async () => {
  const h = await harness({ rateLimit: { windowMs: 60_000, max: 2 } });
  const issued = await client(h, ["status:read"]);
  const headers = { authorization: "Bearer " + issued.token };
  assert.equal((await fetch(h.base + "/ax/v1/status", { headers })).status, 200);
  assert.equal((await fetch(h.base + "/ax/v1/status", { headers })).status, 200);
  assert.equal((await fetch(h.base + "/ax/v1/status", { headers })).status, 429);
  h.server.close();
  h.db.close();
});

test("approval requires a signed owner attestation and cannot be self-issued by the client", async () => {
  const h = await harness();
  const issued = await client(h);
  const headers = { authorization: "Bearer " + issued.token, "content-type": "application/json" };

  const submitted = await (await fetch(h.base + "/ax/v1/missions", {
    method: "POST",
    headers: { ...headers, ...nonce() },
    body: JSON.stringify({ objective: "Deploy the service to production.", acceptanceCriteria: ["It is deployed"] })
  })).json();
  await fetch(h.base + "/ax/v1/recover", { method: "POST", headers: { ...headers, ...nonce() } });
  const pending = await (await fetch(h.base + "/ax/v1/missions/" + submitted.missionId, { headers })).json();
  assert.equal(pending.mission.status, "approval_required");

  const unsigned = await fetch(h.base + "/ax/v1/missions/" + submitted.missionId + "/decision", {
    method: "POST", headers: { ...headers, ...nonce() }, body: JSON.stringify({ decision: "approve" })
  });
  assert.equal(unsigned.status, 403);

  // Sign what the engine will verify: the persisted record, not a presentation projection.
  const pendingRecord = (await h.missionStore.get(submitted.missionId)).record;
  const signed = h.ownerVerifier.sign(approvalSigningFields({
    mission: pendingRecord, approval: pendingRecord.approvals[0], decision: "approve", owner: "owner"
  }));
  const approved = await fetch(h.base + "/ax/v1/missions/" + submitted.missionId + "/decision", {
    method: "POST",
    headers: { ...headers, ...nonce() },
    body: JSON.stringify({ decision: "approve", attestation: signed.attestation, reason: "Checked the evidence." })
  });
  assert.equal(approved.status, 200);
  // A signature releases the gate; completion still requires executed, independently verified tasks.
  assert.equal((await approved.json()).status, "running");
  h.server.close();
  h.db.close();
});

test("the heartbeat endpoint returns the reconnect trigger with current context", async () => {
  const h = await harness();
  const issued = await client(h, ["status:read"]);
  const response = await fetch(h.base + "/ax/v1/heartbeat", { headers: { authorization: "Bearer " + issued.token } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.trigger, "AX RECONNECT — HABITAT HEARTBEAT.");
  assert.equal(body.delivery.received, true);
  assert.equal(body.delivery.executed, false);
  assert.ok(Array.isArray(body.missions.active));
  assert.ok(Array.isArray(body.queued));
  h.server.close();
  h.db.close();
});

test("heartbeat acknowledgement needs its own scope and is idempotent", async () => {
  const h = await harness();
  await h.missionRuntime.intake({ objective: "Heartbeat ack test", acceptanceCriteria: ["Event queued"] }, { idempotencyKey: "heartbeat-ack" });
  await h.heartbeat.beat();
  const pending = await h.heartbeatRepository.pendingEvents({});
  assert.ok(pending.length >= 1);
  const ids = [pending[0].id];

  const reader = await client(h, ["status:read"]);
  const denied = await fetch(h.base + "/ax/v1/heartbeat/ack", {
    method: "POST",
    headers: { authorization: "Bearer " + reader.token, "content-type": "application/json", ...nonce() },
    body: JSON.stringify({ eventIds: ids })
  });
  assert.equal(denied.status, 403);

  const writer = await client(h, ["events:write"]);
  const first = await fetch(h.base + "/ax/v1/heartbeat/ack", {
    method: "POST",
    headers: { authorization: "Bearer " + writer.token, "content-type": "application/json", ...nonce() },
    body: JSON.stringify({ eventIds: ids })
  });
  assert.equal(first.status, 200);
  assert.equal((await first.json()).acknowledged, 1);
  const second = await fetch(h.base + "/ax/v1/heartbeat/ack", {
    method: "POST",
    headers: { authorization: "Bearer " + writer.token, "content-type": "application/json", ...nonce() },
    body: JSON.stringify({ eventIds: ids })
  });
  assert.equal(second.status, 200);
  assert.equal((await second.json()).duplicate, true);
  h.server.close();
  h.db.close();
});

test("the acceptance runner performs the ChatGPT sequence end to end over HTTP", async () => {
  const h = await harness();
  const issued = await client(h);
  const result = await runGatewaySmoke({ baseUrl: h.base, token: issued.token, now: () => NOW, pollDelayMs: 5, pollAttempts: 10 });
  assert.equal(result.ok, true, JSON.stringify(result.steps));
  assert.equal(result.triggerSeen, true);
  assert.equal(result.missionStatus, "completed");
  assert.equal(result.verified, true);
  assert.ok(result.followUpMissionId);
  assert.equal(result.steps.filter(step => !step.ok).length, 0);
  h.server.close();
  h.db.close();
});

test("rate limiting is shared across gateway repository instances on one database", async () => {
  const h = await harness();
  const at = NOW;
  const repoA = createGatewayRepository({ query: h.query, now: () => new Date(at).toISOString() });
  const repoB = createGatewayRepository({ query: h.query, now: () => new Date(at).toISOString() });
  assert.equal((await repoA.consumeRateLimit({ clientId: "shared-client", windowMs: 60_000, max: 2, at })).ok, true);
  assert.equal((await repoB.consumeRateLimit({ clientId: "shared-client", windowMs: 60_000, max: 2, at })).ok, true);
  const third = await repoB.consumeRateLimit({ clientId: "shared-client", windowMs: 60_000, max: 2, at });
  assert.equal(third.ok, false);
  assert.equal(third.shared, true);
  assert.equal(third.count, 3);
  h.server.close();
  h.db.close();
});

test("the OpenAPI document is served for Action import", async () => {
  const h = await harness();
  const response = await fetch(h.base + "/ax/v1/openapi.json");
  assert.equal(response.status, 200);
  const spec = await response.json();
  assert.equal(spec.openapi, "3.1.0");
  assert.ok(spec.paths["/ax/v1/missions"]);
  h.server.close();
  h.db.close();
});

test("gateway: an approval releases only the action it was signed for, and tampering is refused", async () => {
  const calls = { byTask: {}, total: 0 };
  const spyExecutors = {
    "coder-adapter": async ({ task }) => {
      calls.total += 1;
      calls.byTask[task.id] = (calls.byTask[task.id] || 0) + 1;
      return { result: { status: "completed", evidence: ["spy:" + task.id], tests: { ran: 1, passed: 1, failed: 0 } } };
    },
    "verifier-adapter": async () => ({ ok: true, evidence: ["independent 1/1"], tests: { ran: 1, passed: 1, failed: 0 } })
  };
  const h = await harness({ executors: spyExecutors });
  try {
    const issued = await client(h);
    const headers = { authorization: "Bearer " + issued.token, "content-type": "application/json" };
    const deploy = {
      id: "d1",
      title: "Deploy release 4.2.0 to production",
      requires: ["coding"],
      criteria: [1],
      dependsOn: ["t1"],
      approvalRequired: true,
      action: "deploy release 4.2.0",
      target: "staging",
      params: { region: "iad", replicas: 2 }
    };
    const submitted = await (await fetch(h.base + "/ax/v1/missions", {
      method: "POST",
      headers: { ...headers, ...nonce() },
      body: JSON.stringify({
        objective: "Deploy release 4.2.0 to production after analysis",
        acceptanceCriteria: ["Repository analysed", "Release prepared"],
        tasks: [
          { id: "t1", title: "Analyse the repository", requires: ["coding"], criteria: [0] },
          deploy
        ]
      })
    })).json();
    assert.equal(submitted.missionId?.startsWith("msn_"), true, JSON.stringify(submitted));

    const parked = await (await fetch(h.base + "/ax/v1/recover", { method: "POST", headers: { ...headers, ...nonce() } })).json();
    assert.equal(parked.ok, true);
    const afterPark = await (await fetch(h.base + "/ax/v1/missions/" + submitted.missionId, { headers })).json();
    assert.equal(afterPark.mission.status, "approval_required");
    assert.equal(calls.byTask.t1, 1, "the read-only task ran");
    assert.equal(calls.byTask.d1 || 0, 0, "the consequential task did not run before approval");

    // A bare decision answers the mission signal only; it must not approve the task too.
    const signFor = async (taskId, decision = "approve") => {
      const mission = (await h.missionStore.get(submitted.missionId)).record;
      const approval = mission.approvals.find((item) => (taskId ? item.taskId === taskId : !item.taskId));
      return h.ownerVerifier.sign(approvalSigningFields({ mission, approval, decision, owner: "owner" }));
    };
    const bare = await (await fetch(h.base + "/ax/v1/missions/" + submitted.missionId + "/decision", {
      method: "POST", headers: { ...headers, ...nonce() },
      body: JSON.stringify({ decision: "approve", attestation: (await signFor(null)).attestation, reason: "Checked the evidence." })
    })).json();
    assert.equal(bare.status, "running", JSON.stringify(bare));
    const afterBare = await (await fetch(h.base + "/ax/v1/missions/" + submitted.missionId, { headers })).json();
    assert.equal(afterBare.mission.approvals.find((item) => item.taskId === "d1").status, "pending",
      "one signature did not authorise the task");
    await fetch(h.base + "/ax/v1/recover", { method: "POST", headers: { ...headers, ...nonce() } });
    assert.equal(calls.byTask.d1 || 0, 0);

    // Approve the task explicitly, then tamper with the persisted parameters.
    const signed = await (await fetch(h.base + "/ax/v1/missions/" + submitted.missionId + "/decision", {
      method: "POST", headers: { ...headers, ...nonce() },
      body: JSON.stringify({ decision: "approve", taskId: "d1", attestation: (await signFor("d1")).attestation, reason: "Checked the evidence." })
    })).json();
    assert.equal(signed.status, "running", JSON.stringify(signed));
    const loaded = await h.missionStore.get(submitted.missionId);
    const record = loaded.record;
    record.tasks.find((task) => task.id === "d1").params = { region: "iad", replicas: 9 };
    assert.equal((await h.missionStore.save(record, loaded.version)).ok, true);

    await fetch(h.base + "/ax/v1/recover", { method: "POST", headers: { ...headers, ...nonce() } });
    const final = await (await fetch(h.base + "/ax/v1/missions/" + submitted.missionId, { headers })).json();
    const task = final.mission.tasks.find((item) => item.id === "d1");
    assert.equal(task.status, "blocked");
    assert.equal(task.error, "approval_action_changed");
    assert.equal(calls.byTask.d1 || 0, 0, "the gateway path never invoked the executor for the tampered task");
    assert.notEqual(final.mission.status, "completed");
  } finally {
    h.server.close();
    h.db.close();
  }
});


async function completeAsWorker(h, token, taskId, body) {
  return fetch(h.base + "/ax/v1/tasks/" + taskId + "/complete", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json", ...nonce() },
    body: JSON.stringify(body)
  });
}

async function runningTask(h, missionKey = "mission020_verify_01") {
  const issued = await client(h);
  const submitted = await (await postChatgpt(h, issued.token, chatgptSubmission(missionKey))).json();
  const worker = await client(h, ["tasks:write"]);
  const claimed = await claimNextTask({ query: h.query, owner: worker.clientId, now });
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  const started = await startTask({ query: h.query, taskId: claimed.taskId, owner: worker.clientId, now });
  assert.equal(started.ok, true, JSON.stringify(started));
  return { taskId: submitted.taskId, worker };
}

const verifiedEvidence = (commit) => ({
  repository: "kushxwookiex420/Habitat",
  commitSha: commit,
  runId: 4242,
  workflow: ".github/workflows/ax-pr-checks.yml",
  workflowName: "AX PR checks",
  conclusion: "success",
  verifiedAt: new Date(NOW).toISOString()
});

test("ci.status completion stores verifier evidence, not the worker's text", async () => {
  const h = await harness({ ciVerifier: async ({ commit }) => ({ ok: true, evidence: verifiedEvidence(commit) }) });
  try {
    const { taskId, worker } = await runningTask(h);
    const response = await completeAsWorker(h, worker.token, taskId, { outcome: "completed", evidence: "forged: all green" });
    const payload = await response.clone().json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    const stored = await readTask({ query: h.query, taskId });
    assert.equal(stored.task.state, "completed");
    assert.equal(stored.task.last_error, null, "a completed task is not labelled as an error");
    const evidence = stored.task.evidence;
    assert.equal(evidence.runId, 4242);
    assert.equal(evidence.commitSha, chatgptSubmission().delivery.commit);
    assert.equal(JSON.stringify(evidence).includes("forged"), false);

    const replay = await completeAsWorker(h, worker.token, taskId, { outcome: "completed", evidence: "again" });
    assert.equal(replay.status, 200);
    const body = await replay.json();
    assert.equal(body.replay, true);
    assert.equal(JSON.stringify((await readTask({ query: h.query, taskId })).task.evidence).includes("again"), false,
      "a replay does not rewrite evidence");
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("a completed task replays during a verifier outage without losing its proof", async () => {
  let calls = 0;
  const h = await harness({ ciVerifier: async ({ commit }) => {
    calls += 1;
    if (calls > 1) throw new Error("github down");
    return { ok: true, evidence: verifiedEvidence(commit) };
  } });
  try {
    const { taskId, worker } = await runningTask(h, "mission020_verify_05");
    assert.equal((await completeAsWorker(h, worker.token, taskId, { outcome: "completed", evidence: "forged" })).status, 200);
    const replay = await completeAsWorker(h, worker.token, taskId, { outcome: "completed", evidence: "again" });
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).replay, true);
    assert.equal(calls, 1, "the replay did not call the network");
    assert.equal(JSON.stringify((await readTask({ query: h.query, taskId })).task.evidence).includes("forged"), false);
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("a failed or mismatched run leaves the task running", async () => {
  const h = await harness({ ciVerifier: async () => ({ ok: false, code: "ci_run_not_successful", runId: 9 }) });
  try {
    const { taskId, worker } = await runningTask(h, "mission020_verify_02");
    const response = await completeAsWorker(h, worker.token, taskId, { outcome: "completed", evidence: "success" });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, "ci_run_not_successful");
    assert.equal((await readTask({ query: h.query, taskId })).task.state, "running");
    const retry = await completeAsWorker(h, worker.token, taskId, { outcome: "completed", evidence: "success" });
    assert.equal(retry.status, 409, "a retry is safe and still not completed");
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("a verifier outage blocks completion and leaves work retryable", async () => {
  const h = await harness({ ciVerifier: async () => ({ ok: false, code: "ci_verifier_unavailable" }) });
  try {
    const { taskId, worker } = await runningTask(h, "mission020_verify_03");
    const response = await completeAsWorker(h, worker.token, taskId, { outcome: "completed", evidence: "success" });
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.retryable, true);
    assert.equal((await readTask({ query: h.query, taskId })).task.state, "running");
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("a crash after verification leaves work retryable, not falsely completed", async () => {
  let calls = 0;
  const h = await harness({ ciVerifier: async ({ commit }) => { calls += 1; return { ok: true, evidence: verifiedEvidence(commit) }; } });
  try {
    const { taskId, worker } = await runningTask(h, "mission020_verify_06");
    // The lease dies after the worker verified but before it persisted completion.
    await h.query("UPDATE habitat_ax_task_deliveries SET lease_expires_at = ? WHERE delivery_id = ?", ["2026-11-24T17:59:00.000Z", taskId]);
    const crashed = await completeAsWorker(h, worker.token, taskId, { outcome: "completed", evidence: "success" });
    assert.equal(crashed.status, 409);
    assert.equal((await readTask({ query: h.query, taskId })).task.state, "running", "no false completion");

    const swept = await sweepExpiredLeases({ query: h.query, now: () => new Date(NOW).toISOString() });
    assert.deepEqual(swept.requeued, [taskId]);
    const reclaimed = await claimNextTask({ query: h.query, owner: worker.clientId, now });
    assert.equal(reclaimed.ok, true);
    assert.equal((await startTask({ query: h.query, taskId, owner: worker.clientId, now })).ok, true);
    const retried = await completeAsWorker(h, worker.token, taskId, { outcome: "completed", evidence: "success" });
    assert.equal(retried.status, 200);
    assert.equal(calls, 2, "the retry verified the same commit again");
    assert.equal((await readTask({ query: h.query, taskId })).task.state, "completed");
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("without an attached verifier a ci.status task cannot complete", async () => {
  const h = await harness();
  try {
    const { taskId, worker } = await runningTask(h, "mission020_verify_04");
    const response = await completeAsWorker(h, worker.token, taskId, { outcome: "completed", evidence: "success" });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, "ci_verification_unavailable");
    assert.equal((await readTask({ query: h.query, taskId })).task.state, "running");
  } finally {
    h.server.close();
    h.db.close();
  }
});

function chatgptSubmission(key = "mission020_key_0001", objective = "Complete a verified Habitat milestone", commit = "a46f6dc27eaf0205e1b36a429613534350ed1432") {
  return {
    idempotencyKey: key,
    spec: { objective, acceptanceCriteria: ["The mission is persisted and can be read back."] },
    delivery: { kind: "ci.status", commit }
  };
}

async function postChatgpt(h, token, body) {
  return fetch(h.base + "/ax/v1/chatgpt/missions", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

test("ChatGPT route accepts without nonce, replays the original mission and rejects changed payloads", async () => {
  const h = await harness();
  try {
    const issued = await client(h);
    const body = chatgptSubmission();
    const firstResponse = await postChatgpt(h, issued.token, body);
    assert.equal(firstResponse.status, 202);
    const first = await firstResponse.json();
    assert.equal(first.duplicate, false);
    const before = await h.missionRuntime.mission(first.missionId);
    assert.equal(before.ok, true);

    const replayResponse = await postChatgpt(h, issued.token, body);
    assert.equal(replayResponse.status, 202);
    const replay = await replayResponse.json();
    assert.equal(replay.duplicate, true);
    assert.equal(replay.missionId, first.missionId);
    const after = await h.missionRuntime.mission(first.missionId);
    assert.deepEqual(after.mission, before.mission);

    const conflictResponse = await postChatgpt(h, issued.token, chatgptSubmission(body.idempotencyKey, "A materially different mission objective"));
    assert.equal(conflictResponse.status, 409);
    assert.equal((await conflictResponse.json()).code, "idempotency_conflict");

    const audit = await h.gatewayRepo.listAudit({ limit: 20 });
    assert.ok(audit.some(entry => entry.clientId === issued.clientId && entry.path === "/ax/v1/chatgpt/missions" && entry.status === 202));
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("ChatGPT route still requires authentication and missions:write", async () => {
  const h = await harness();
  try {
    assert.equal((await postChatgpt(h, "", chatgptSubmission())).status, 401);
    const readOnly = await client(h, ["status:read"]);
    const refused = await postChatgpt(h, readOnly.token, chatgptSubmission("mission020_readonly_01"));
    assert.equal(refused.status, 403);
    assert.equal((await refused.json()).code, "gateway_scope_required");
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("a ChatGPT submission creates exactly one linked task and the worker can complete it", async () => {
  const h = await harness();
  try {
    const issued = await client(h);
    const body = chatgptSubmission("mission020_bridge_0001");
    const first = await (await postChatgpt(h, issued.token, body)).json();
    assert.equal(first.taskId?.startsWith("tsk_"), true, JSON.stringify(first));

    const rows = async () => h.query("SELECT delivery_id, mission_id, directive, state FROM habitat_ax_task_deliveries");
    let tasks = await rows();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].delivery_id, first.taskId);
    assert.equal(tasks[0].mission_id, first.missionId);
    assert.equal(tasks[0].state, "queued");
    assert.match(tasks[0].directive, /^\/habitat-task ci\.status a46f6dc2/);

    const replay = await (await postChatgpt(h, issued.token, body)).json();
    assert.equal(replay.taskId, first.taskId);
    assert.equal(replay.duplicate, true);
    tasks = await rows();
    assert.equal(tasks.length, 1, "a replay must not create a second task");

    const claimed = await claimNextTask({ query: h.query, owner: "worker-1", now: () => NOW });
    assert.equal(claimed.taskId, first.taskId);
    assert.equal(claimed.state, "acknowledged");
    assert.equal((await startTask({ query: h.query, taskId: first.taskId, owner: "worker-1", now: () => NOW })).state, "running");
    assert.equal((await recordProgress({ query: h.query, taskId: first.taskId, owner: "worker-1", note: "ci.status started", now: () => new Date(NOW).toISOString() })).ok, true);
    // A different owner cannot close the task.
    assert.equal((await completeTask({ query: h.query, taskId: first.taskId, owner: "worker-2", state: "completed", evidence: "forged", now: () => new Date(NOW).toISOString() })).code, "task_not_completable");
    assert.equal((await completeTask({ query: h.query, taskId: first.taskId, owner: "worker-1", state: "completed", evidence: "ci.status a46f6dc2: Habitat CI=success", now: () => new Date(NOW).toISOString() })).ok, true);
    const read = await readTask({ query: h.query, taskId: first.taskId });
    assert.equal(read.task.state, "completed");
    assert.match(read.task.last_error, /Habitat CI=success/);
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("concurrent ChatGPT submissions create one mission and one task", async () => {
  const h = await harness();
  try {
    const issued = await client(h);
    const body = chatgptSubmission("mission020_bridge_concurrent_01");
    const responses = await Promise.all(Array.from({ length: 8 }, () => postChatgpt(h, issued.token, body)));
    assert.ok(responses.every(response => response.status === 202));
    const results = await Promise.all(responses.map(response => response.json()));
    assert.equal(new Set(results.map(result => result.missionId)).size, 1);
    assert.equal(new Set(results.map(result => result.taskId)).size, 1);
    const rows = await h.query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries");
    assert.equal(Number(rows[0].n), 1);
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("an unsupported delivery is refused before a mission or task exists", async () => {
  const h = await harness();
  try {
    const issued = await client(h);
    const body = chatgptSubmission("mission020_bridge_unsupported_01");
    body.delivery = { kind: "deploy", commit: "a46f6dc2" };
    const response = await postChatgpt(h, issued.token, body);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "delivery_kind_unsupported");
    assert.equal((await h.missionRuntime.missions({ limit: 10 })).missions.length, 0);
    const rows = await h.query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries");
    assert.equal(Number(rows[0].n), 0);
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("a mission with a pending approval does not queue its task", async () => {
  const h = await harness();
  try {
    const issued = await client(h);
    const body = chatgptSubmission("mission020_bridge_approval_01");
    body.spec.objective = "Deploy release 4.2.0 to production after analysis";
    body.spec.acceptanceCriteria = ["Release prepared"];
    const response = await postChatgpt(h, issued.token, body);
    assert.equal(response.status, 202);
    const accepted = await response.json();
    assert.ok(accepted.taskId, "the mission stays linked to its task");
    assert.equal(accepted.delivery.state, "blocked");
    assert.ok(accepted.approvals.some(item => item.status === "pending"));
    const rows = await h.query("SELECT state FROM habitat_ax_task_deliveries");
    assert.deepEqual(rows.map(row => row.state), ["blocked"], "no task may bypass an open approval");
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("a task insert failure writes no mission, and the retry creates one mission and one task", async () => {
  const h = await harness();
  try {
    const issued = await client(h);
    const body = chatgptSubmission("mission020_bridge_recovery_01");
    await h.query("DROP TABLE habitat_ax_task_deliveries");
    const failed = await postChatgpt(h, issued.token, body);
    assert.equal(failed.status, 503);
    const failure = await failed.json();
    assert.equal(failure.code, "chatgpt_task_storage_unavailable");
    assert.equal((await h.missionRuntime.missions({ limit: 10 })).missions.length, 0, "no mission exists without its task intent");

    h.db.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
    const retried = await (await postChatgpt(h, issued.token, body)).json();
    assert.ok(retried.missionId);
    assert.ok(retried.taskId);
    const rows = await h.query("SELECT COUNT(*) AS n, MIN(mission_id) AS mission_id, MIN(state) AS state FROM habitat_ax_task_deliveries");
    assert.equal(Number(rows[0].n), 1);
    assert.equal(rows[0].mission_id, retried.missionId);
    assert.equal(rows[0].state, "queued");
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("a rejected mission never queues work on replay", async () => {
  const h = await harness();
  try {
    const issued = await client(h);
    const body = chatgptSubmission("mission020_bridge_rejected_01");
    body.spec.objective = "Deploy release 4.2.0 to production after analysis";
    body.spec.acceptanceCriteria = ["Release prepared"];
    const first = await (await postChatgpt(h, issued.token, body)).json();
    assert.equal(first.delivery.state, "blocked");

    const loaded = await h.missionStore.get(first.missionId);
    const waiting = await h.missionStore.transition({ ...loaded.record, status: "approval_required" }, loaded.version, {
      type: "execute", actor: "gateway", reason: "approval_required"
    });
    assert.equal(waiting.ok, true, JSON.stringify(waiting));
    const pending = await h.missionStore.get(first.missionId);
    const record = pending.record;
    const approval = record.approvals[0];
    assert.ok(approval, "the mission has an approval to reject");
    const nonceValue = "gw-reject-" + approval.id;
    approval.status = "rejected";
    approval.decision = "rejected";
    approval.decidedBy = "owner";
    approval.decidedAt = new Date(NOW).toISOString();
    approval.signed = { nonce: nonceValue };
    h.db.prepare(
      "INSERT INTO habitat_ax_approval_nonces (nonce, mission_id, approval_id, decision, consumed_at, status) VALUES (?, ?, ?, 'reject', ?, 'consumed')"
    ).run(nonceValue, first.missionId, approval.id, new Date(NOW).toISOString());
    const moved = await h.missionStore.transition({ ...record, status: "rejected" }, pending.version, {
      type: "owner_approval", actor: "owner", reason: "owner_rejected",
      authority: { kind: "owner_attestation", verified: true, actor: "owner", nonce: nonceValue, approvalId: approval.id },
      evidence: { approvalId: approval.id, decision: "reject", nonce: nonceValue },
      event: { type: "mission.rejected", payload: { by: "owner", approvalId: approval.id, nonce: nonceValue } }
    });
    assert.equal(moved.ok, true, JSON.stringify(moved));

    const replay = await (await postChatgpt(h, issued.token, body)).json();
    assert.equal(replay.taskId, first.taskId);
    assert.equal(replay.delivery.state, "blocked");
    const rows = await h.query("SELECT state FROM habitat_ax_task_deliveries");
    assert.deepEqual(rows.map(row => row.state), ["blocked"], "a rejected mission cannot obtain work");
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("an approved mission queues its blocked task on replay", async () => {
  const h = await harness();
  try {
    const issued = await client(h);
    const body = chatgptSubmission("mission020_bridge_approved_01");
    body.spec.objective = "Deploy release 4.2.0 to production after analysis";
    body.spec.acceptanceCriteria = ["Release prepared"];
    const first = await (await postChatgpt(h, issued.token, body)).json();
    assert.equal(first.delivery.state, "blocked");

    const loaded = await h.missionStore.get(first.missionId);
    const waiting = await h.missionStore.transition({ ...loaded.record, status: "approval_required" }, loaded.version, {
      type: "execute", actor: "gateway", reason: "approval_required"
    });
    assert.equal(waiting.ok, true, JSON.stringify(waiting));
    const pending = await h.missionStore.get(first.missionId);
    const record = pending.record;
    const approval = record.approvals[0];
    assert.ok(approval, "the mission has an approval to approve");
    const nonceValue = "gw-approve-" + approval.id;
    approval.status = "approved";
    approval.decision = "approved";
    approval.decidedBy = "owner";
    approval.decidedAt = new Date(NOW).toISOString();
    approval.signed = { nonce: nonceValue };
    h.db.prepare(
      "INSERT INTO habitat_ax_approval_nonces (nonce, mission_id, approval_id, decision, consumed_at, status) VALUES (?, ?, ?, 'approve', ?, 'consumed')"
    ).run(nonceValue, first.missionId, approval.id, new Date(NOW).toISOString());
    const moved = await h.missionStore.transition({ ...record, status: "running" }, pending.version, {
      type: "owner_approval", actor: "owner", reason: "owner_approved",
      authority: { kind: "owner_attestation", verified: true, actor: "owner", nonce: nonceValue, approvalId: approval.id },
      evidence: { approvalId: approval.id, decision: "approve", nonce: nonceValue },
      event: { type: "mission.approved", payload: { by: "owner", approvalId: approval.id, nonce: nonceValue } }
    });
    assert.equal(moved.ok, true, JSON.stringify(moved));

    const replay = await (await postChatgpt(h, issued.token, body)).json();
    assert.equal(replay.taskId, first.taskId);
    assert.equal(replay.delivery.state, "queued");
    const rows = await h.query("SELECT state FROM habitat_ax_task_deliveries");
    assert.deepEqual(rows.map(row => row.state), ["queued"], "approval recovery makes the task claimable");
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("the reconciler promotes a prepared task once its mission is executable", async () => {
  const h = await harness();
  try {
    const at = new Date(NOW).toISOString();
    await h.query(
      "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES ('msn_ready', 'habitat', 'planned', 1, ?, ?, ?)",
      [JSON.stringify({ id: "msn_ready", status: "planned", version: 1, approvals: [] }), at, at]
    );
    await h.query(
      "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, mission_id, created_at, updated_at) " +
      "VALUES ('tsk_ready', 'chatgpt', 'chatgpt:c:ready', 'c', NULL, 'ci.status', '/habitat-task ci.status a46f6dc2', 'prepared', 'msn_ready', ?, ?)",
      [at, at]
    );
    const reconciled = await reconcilePreparedTasks({ query: h.query, now: () => at });
    assert.deepEqual(reconciled.promoted, ["tsk_ready"]);
    assert.equal((await h.query("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = 'tsk_ready'"))[0].state, "queued");
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("a prepared task whose mission was never promoted becomes terminal, not stranded", async () => {
  const h = await harness();
  try {
    const old = new Date(NOW - 60 * 60_000).toISOString();
    await h.query(
      "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, mission_id, created_at, updated_at) " +
      "VALUES ('tsk_orphan', 'chatgpt', 'chatgpt:c:k', 'c', NULL, 'ci.status', '/habitat-task ci.status a46f6dc2', 'prepared', NULL, ?, ?)",
      [old, old]
    );
    const reconciled = await reconcilePreparedTasks({ query: h.query, now: () => new Date(NOW).toISOString(), maxAgeMs: 15 * 60_000 });
    assert.deepEqual(reconciled.expired, ["tsk_orphan"]);
    const row = (await h.query("SELECT state, last_error FROM habitat_ax_task_deliveries WHERE delivery_id = 'tsk_orphan'"))[0];
    assert.equal(row.state, "timed_out");
    assert.equal(row.last_error, "mission_not_promoted");
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("concurrent ChatGPT submissions converge, and a second client cannot claim the same commit", async () => {
  const h = await harness();
  try {
    const firstClient = await client(h);
    const secondClient = await client(h);
    const body = chatgptSubmission("mission020_concurrent_01");
    // A caller-supplied identity must never select the reservation owner.
    body.clientId = secondClient.clientId;
    const responses = await Promise.all(Array.from({ length: 8 }, () => postChatgpt(h, firstClient.token, body)));
    assert.ok(responses.every(response => response.status === 202));
    const results = await Promise.all(responses.map(response => response.json()));
    assert.equal(new Set(results.map(result => result.missionId)).size, 1);
    const ownerRows = await h.query(
      "SELECT client_id FROM habitat_ax_chatgpt_submissions WHERE idempotency_key = ?",
      [body.idempotencyKey]
    );
    assert.equal(ownerRows[0].client_id, firstClient.clientId, "authenticated identity owns the reservation, not the body field");

    // One commit is one acceptance. The other client is refused without learning the mission id.
    const isolatedResponse = await postChatgpt(h, secondClient.token, body);
    assert.equal(isolatedResponse.status, 409);
    const isolated = await isolatedResponse.json();
    assert.ok(["acceptance_claim_conflict", "acceptance_claim_pending"].includes(isolated.code), JSON.stringify(isolated));
    assert.equal(isolated.missionId, undefined);
    assert.equal(isolated.taskId, undefined);
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("two clients submitting one commit create one mission, one task and one claim", async () => {
  const h = await harness();
  try {
    const firstClient = await client(h);
    const secondClient = await client(h);
    const firstBody = chatgptSubmission("mission020_commit_claim_a");
    const secondBody = chatgptSubmission("mission020_commit_claim_b");
    const responses = await Promise.all([
      postChatgpt(h, firstClient.token, firstBody),
      postChatgpt(h, secondClient.token, secondBody)
    ]);
    const winners = responses.filter(response => response.status === 202);
    const losers = responses.filter(response => response.status === 409);
    assert.equal(winners.length, 1, JSON.stringify(await Promise.all(responses.map(response => response.clone().json()))));
    assert.equal(losers.length, 1);
    const loser = await losers[0].json();
    assert.ok(["acceptance_claim_conflict", "acceptance_claim_pending"].includes(loser.code), JSON.stringify(loser));
    assert.equal(loser.missionId, undefined);
    assert.equal(loser.taskId, undefined);

    const missions = await h.query("SELECT COUNT(*) AS n FROM habitat_ax_missions");
    assert.equal(Number(missions[0].n), 1);
    const tasks = await h.query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries");
    assert.equal(Number(tasks[0].n), 1);
    const claims = await h.query("SELECT COUNT(*) AS n FROM habitat_ax_acceptance_claims");
    assert.equal(Number(claims[0].n), 1);

    const winnerIndex = responses.findIndex(response => response.status === 202);
    const winnerBody = winnerIndex === 0 ? firstBody : secondBody;
    const winnerToken = winnerIndex === 0 ? firstClient.token : secondClient.token;
    const retry = await postChatgpt(h, winnerToken, winnerBody);
    assert.equal(retry.status, 202);
    assert.equal((await retry.json()).duplicate, true);

    // The same client cannot start a second mission for the same commit with a fresh key.
    const sameClientNewKey = await postChatgpt(h, winnerToken, chatgptSubmission(winnerBody.idempotencyKey + "_2"));
    assert.equal(sameClientNewKey.status, 409);
    assert.equal((await sameClientNewKey.json()).code, "acceptance_claim_conflict");

    // A different commit is a different acceptance, not a global block.
    const otherCommit = await postChatgpt(h, secondClient.token, chatgptSubmission("mission020_commit_claim_c", "Complete a different verified milestone", "b".repeat(40)));
    assert.equal(otherCommit.status, 202);
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("an interrupted claim is pending, then recoverable by one takeover", async () => {
  const h = await harness();
  try {
    const issued = await client(h);
    const commit = "d".repeat(40);
    const body = chatgptSubmission("mission020_claim_recovery_01", "Recover an interrupted acceptance", commit);
    const claimKey = "ci.status:" + commit;
    await h.query(
      "INSERT INTO habitat_ax_acceptance_claims (claim_key, mission_id, client_id, idempotency_key, claim_token, generation, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)",
      [claimKey, "msn_interrupted_claim", "gw_disconnected", "interrupted_key_0001", "interrupted_token_0001", new Date(NOW).toISOString()]
    );

    const pending = await postChatgpt(h, issued.token, body);
    assert.equal(pending.status, 409);
    assert.equal((await pending.json()).code, "acceptance_claim_pending");
    assert.equal(Number((await h.query("SELECT COUNT(*) AS n FROM habitat_ax_missions"))[0].n), 0, "a fresh claim reserves nothing");

    await h.query(
      "UPDATE habitat_ax_acceptance_claims SET created_at = ? WHERE claim_key = ?",
      [new Date(NOW - 16 * 60_000).toISOString(), claimKey]
    );
    const recovered = await postChatgpt(h, issued.token, body);
    assert.equal(recovered.status, 202, JSON.stringify(await recovered.clone().json()));
    const result = await recovered.json();
    assert.equal(Number((await h.query("SELECT COUNT(*) AS n FROM habitat_ax_missions"))[0].n), 1);
    const claim = (await h.query("SELECT client_id, mission_id, claim_token, generation FROM habitat_ax_acceptance_claims WHERE claim_key = ?", [claimKey]))[0];
    assert.equal(claim.client_id, issued.clientId, "the new owner holds the claim");
    assert.equal(claim.mission_id, result.missionId);
    assert.equal(Number(claim.generation), 2, "takeover increments the fence generation");
    assert.notEqual(claim.claim_token, "interrupted_token_0001", "takeover replaces the fence token");
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("a stale claim owner cannot create a mission after a takeover", async () => {
  let mutate = null;
  const h = await harness({
    wrapRuntime: (runtime) => ({
      ...runtime,
      async intake(spec, options) {
        if (mutate) {
          const run = mutate;
          mutate = null;
          await run();
        }
        return runtime.intake(spec, options);
      }
    })
  });
  try {
    const issued = await client(h);
    const body = chatgptSubmission("mission020_stale_claim_01");
    mutate = () => h.query(
      "UPDATE habitat_ax_acceptance_claims SET claim_token = 'stale_replaced_token', generation = generation + 1"
    );
    const response = await postChatgpt(h, issued.token, body);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, "acceptance_claim_lost");
    const missions = await h.query("SELECT COUNT(*) AS n FROM habitat_ax_missions");
    assert.equal(Number(missions[0].n), 0, "the stale owner did not create a mission");
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("ChatGPT route resumes after mission creation but before reservation attachment", async () => {
  const h = await harness();
  try {
    const issued = await client(h);
    const body = chatgptSubmission("mission020_recovery_01");
    const validated = validateSubmission(body);
    assert.equal(validated.ok, true);
    const reservation = await reserveSubmission({
      query: h.query,
      clientId: issued.clientId,
      idempotencyKey: validated.idempotencyKey,
      payloadHash: validated.payloadHash,
      now: () => new Date(NOW).toISOString()
    });
    assert.equal(reservation.ok, true);
    assert.equal(reservation.missionId, null);

    // Mirror the route's canonical intake spec, including the external delivery task, so this
    // interruption fixture represents the same payload the real request had already submitted.
    const missionSpec = {
      ...validated.spec,
      tasks: [{
        id: "delivery",
        title: "Complete the verified " + String(body.delivery.kind) + " delivery",
        external: true,
        criteria: (validated.spec.acceptanceCriteria || []).map((_, index) => index)
      }]
    };
    const createdBeforeInterruption = await h.missionRuntime.intake(missionSpec, {
      submittedBy: "gateway:" + issued.clientId,
      idempotencyKey: "chatgpt:" + issued.clientId + ":" + validated.idempotencyKey
    });
    assert.equal(createdBeforeInterruption.ok, true);
    const missionBefore = await h.missionRuntime.mission(createdBeforeInterruption.missionId);

    // Simulate process interruption: the mission exists, but the reservation row still has mission_id=NULL.
    const response = await postChatgpt(h, issued.token, body);
    assert.equal(response.status, 202);
    const resumed = await response.json();
    assert.equal(resumed.missionId, createdBeforeInterruption.missionId);
    assert.equal(resumed.duplicate, true);
    const missionAfter = await h.missionRuntime.mission(resumed.missionId);
    assert.deepEqual(missionAfter.mission, missionBefore.mission);

    const rows = await h.query(
      "SELECT mission_id FROM habitat_ax_chatgpt_submissions WHERE client_id = ? AND idempotency_key = ?",
      [issued.clientId, validated.idempotencyKey]
    );
    assert.equal(rows[0].mission_id, createdBeforeInterruption.missionId);
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("ChatGPT OpenAPI endpoint exposes only the four approved paths", async () => {
  const h = await harness();
  try {
    const response = await fetch(h.base + "/ax/v1/chatgpt/openapi.json");
    assert.equal(response.status, 200);
    const schema = await response.json();
    assert.equal(Object.keys(schema.paths).length, 4);
    assert.ok(schema.paths["/ax/v1/chatgpt/missions"]);
    assert.equal(schema.paths["/ax/v1/browser"], undefined);
  } finally {
    h.server.close();
    h.db.close();
  }
});


test("ChatGPT route fails closed with 503 when the reservation migration is absent", async () => {
  const h = await harness();
  try {
    const issued = await client(h);
    await h.query("DROP TABLE habitat_ax_chatgpt_submissions");
    const response = await postChatgpt(h, issued.token, chatgptSubmission("mission020_schema_missing_01"));
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, "chatgpt_submission_storage_unavailable");
    const listed = await h.missionRuntime.missions({ limit: 10 });
    assert.equal(listed.missions.length, 0, "no mission intake occurs without the reservation store");
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("github intake verifies the exact bytes and creates exactly one queued task", async () => {
  const { createHmac } = await import("node:crypto");
  const { readFileSync } = await import("node:fs");
  const h = await harness();
  h.db.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  const WEBHOOK_SECRET = "gateway-intake-test-secret";
  const saved = {
    HABITAT_GITHUB_WEBHOOK_SECRET: process.env.HABITAT_GITHUB_WEBHOOK_SECRET,
    HABITAT_GITHUB_ACTOR_IDS: process.env.HABITAT_GITHUB_ACTOR_IDS,
    HABITAT_GITHUB_REPO: process.env.HABITAT_GITHUB_REPO,
    HABITAT_GITHUB_ISSUES: process.env.HABITAT_GITHUB_ISSUES
  };
  process.env.HABITAT_GITHUB_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.HABITAT_GITHUB_ACTOR_IDS = "332042516";
  process.env.HABITAT_GITHUB_REPO = "kushxwookiex420/Habitat";
  process.env.HABITAT_GITHUB_ISSUES = "149";
  try {
    const payload = {
      action: "created",
      repository: { full_name: "kushxwookiex420/Habitat" },
      sender: { id: 332042516, login: "kushxwookiex420" },
      issue: { number: 149 },
      comment: { body: "/habitat-task run the migration guard tests" }
    };
    const raw = JSON.stringify(payload);
    const signature = "sha256=" + createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex");
    const call = (body, sig, delivery) => fetch(h.base + "/ax/v1/github/events", {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "issue_comment", "x-github-delivery": delivery, "x-hub-signature-256": sig },
      body
    });

    const forged = await call(raw, "sha256=" + "0".repeat(64), "delivery-forged");
    assert.equal(forged.status, 401, "a forged signature is rejected over the raw bytes");

    const first = await call(raw, signature, "delivery-1");
    assert.equal(first.status, 202);
    const accepted = await first.json();
    assert.equal(accepted.duplicate, false);
    assert.match(accepted.taskId, /^tsk_/);

    const replay = await call(raw, signature, "delivery-1");
    assert.equal(replay.status, 202);
    const replayed = await replay.json();
    assert.equal(replayed.duplicate, true);
    assert.equal(replayed.taskId, accepted.taskId, "the same delivery never creates a second task");

    const unauthorized = await call(JSON.stringify({ ...payload, sender: { id: 1, login: "kushxwookiex420" } }),
      "sha256=" + createHmac("sha256", WEBHOOK_SECRET).update(JSON.stringify({ ...payload, sender: { id: 1, login: "kushxwookiex420" } })).digest("hex"), "delivery-2");
    assert.equal(unauthorized.status, 403, "authorization uses the numeric id, not the login");

    const issued = await client(h, ["tasks:write"]);
    const claim = await fetch(h.base + "/ax/v1/tasks/" + accepted.taskId + "/claim", {
      method: "POST", headers: { authorization: "Bearer " + issued.token, "content-type": "application/json", ...nonce() }, body: "{}"
    });
    assert.equal(claim.status, 200);
    const claimed = await claim.json();
    assert.equal(claimed.state, "running");

    const status = await fetch(h.base + "/ax/v1/tasks/" + accepted.taskId, {
      headers: { authorization: "Bearer " + issued.token }
    });
    assert.equal(status.status, 200);
    const read = await status.json();
    assert.equal(read.task.state, "running");
    assert.equal(read.task.lease_owner, issued.clientId);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    h.server.close();
  }
});

test("the OpenAPI contract documents every registered task route", async () => {
  const { OPENAPI } = await import("../ax-gateway.mjs");
  const expected = {
    "/ax/v1/github/events": ["post"],
    "/ax/v1/tasks": ["get"],
    "/ax/v1/tasks/claim-next": ["post"],
    "/ax/v1/tasks/{id}/start": ["post"],
    "/ax/v1/tasks/{id}": ["get"],
    "/ax/v1/tasks/{id}/claim": ["post"],
    "/ax/v1/tasks/{id}/claim-expected": ["post"],
    "/ax/v1/tasks/{id}/progress": ["post"],
    "/ax/v1/tasks/{id}/renew": ["post"],
    "/ax/v1/tasks/{id}/complete": ["post"]
  };
  for (const [path, methods] of Object.entries(expected)) {
    assert.ok(OPENAPI.paths[path], path + " is documented");
    for (const method of methods) assert.ok(OPENAPI.paths[path][method], path + " " + method + " is documented");
  }
  assert.equal(OPENAPI.paths["/ax/v1/github/events"].post.parameters.length, 3);
});

test("claim-next acknowledges, then only its authenticated lease owner can start execution", async () => {
  const { readFileSync } = await import("node:fs");
  const h = await harness();
  try {
    h.db.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
    await h.query(
      "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, created_at, updated_at) VALUES (?, 'github', ?, ?, ?, ?, ?, 'queued', ?, ?)",
      ["tsk_gateway_start", "gateway-start-1", "332042516", 149, "directive", "test task", new Date(NOW).toISOString(), new Date(NOW).toISOString()]
    );
    const owner = await client(h, ["tasks:write"]);
    const other = await client(h, ["tasks:write"]);
    const post = (token, path) => fetch(h.base + path, {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json", ...nonce() },
      body: "{}"
    });
    const claim = await post(owner.token, "/ax/v1/tasks/claim-next");
    assert.equal(claim.status, 200);
    const acknowledged = await claim.json();
    assert.equal(acknowledged.taskId, "tsk_gateway_start");
    assert.equal(acknowledged.state, "acknowledged");

    const wrongOwner = await post(other.token, "/ax/v1/tasks/tsk_gateway_start/start");
    assert.equal(wrongOwner.status, 409);

    const start = await post(owner.token, "/ax/v1/tasks/tsk_gateway_start/start");
    assert.equal(start.status, 200);
    assert.equal((await start.json()).state, "running");

    const replay = await post(owner.token, "/ax/v1/tasks/tsk_gateway_start/start");
    assert.equal(replay.status, 409);

    const read = await fetch(h.base + "/ax/v1/tasks/tsk_gateway_start", {
      headers: { authorization: "Bearer " + owner.token }
    });
    assert.equal(read.status, 200);
    const task = await read.json();
    assert.equal(task.task.state, "running");
    assert.equal(task.task.lease_owner, owner.clientId);
    assert.equal(task.task.attempts, 1);
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("claim-expected is authenticated, atomic between two workers, and never acknowledges another task", async () => {
  const { readFileSync } = await import("node:fs");
  const h = await harness();
  try {
    h.db.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
    const at = new Date(NOW).toISOString();
    await h.query(
      "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, created_at, updated_at) VALUES (?, 'github', ?, ?, ?, ?, ?, 'queued', ?, ?)",
      ["tsk_expected", "claim-expected-1", "332042516", 149, "directive", "test expected", at, at]
    );
    await h.query(
      "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, created_at, updated_at) VALUES (?, 'github', ?, ?, ?, ?, ?, 'queued', ?, ?)",
      ["tsk_other", "claim-expected-2", "332042516", 149, "directive", "test other", at, at]
    );
    const workerA = await client(h, ["tasks:write"]);
    const workerB = await client(h, ["tasks:write"]);
    const readonly = await client(h, ["status:read"]);
    const post = (token, taskId) => fetch(h.base + "/ax/v1/tasks/" + taskId + "/claim-expected", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json", ...nonce() },
      body: "{}"
    });

    assert.equal((await fetch(h.base + "/ax/v1/tasks/tsk_expected/claim-expected", { method: "POST", body: "{}" })).status, 401);
    assert.equal((await post(readonly.token, "tsk_expected")).status, 403);

    const [first, second] = await Promise.all([
      post(workerA.token, "tsk_expected"),
      post(workerB.token, "tsk_expected")
    ]);
    const statuses = [first.status, second.status].sort();
    assert.deepEqual(statuses, [200, 409], "exactly one concurrent claimant wins");
    const winner = first.status === 200 ? workerA.clientId : workerB.clientId;
    const expected = await readTask({ query: h.query, taskId: "tsk_expected" });
    assert.equal(expected.task.state, "acknowledged");
    assert.equal(expected.task.lease_owner, winner);
    const other = await readTask({ query: h.query, taskId: "tsk_other" });
    assert.equal(other.task.state, "queued", "a different task must not be acknowledged as a side effect");
  } finally {
    h.server.close();
    h.db.close();
  }
});

test("the GitHub webhook documents signature auth instead of the global bearer", async () => {
  const { OPENAPI } = await import("../ax-gateway.mjs");
  assert.deepEqual(OPENAPI.paths["/ax/v1/github/events"].post.security, [], "the intake route has no bearer requirement");
  assert.deepEqual(OPENAPI.security, [{ bearerAuth: [] }], "other routes keep the global bearer requirement");
  assert.ok(OPENAPI.components.securitySchemes.bearerAuth, "the bearer scheme still exists for the rest of the API");
});

test("the real webhook route admits a delivery exactly once and preserves its contract", async () => {
  const { createHmac } = await import("node:crypto");
  const { readFileSync } = await import("node:fs");
  const h = await harness();
  h.db.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  h.db.exec(readFileSync(new URL("../docs/proposals/0027_ax_wake_admissions.sql", import.meta.url), "utf8"));
  const WEBHOOK_SECRET = "gateway-admission-test-secret";
  const saved = {
    HABITAT_GITHUB_WEBHOOK_SECRET: process.env.HABITAT_GITHUB_WEBHOOK_SECRET,
    HABITAT_GITHUB_ACTOR_IDS: process.env.HABITAT_GITHUB_ACTOR_IDS,
    HABITAT_GITHUB_REPO: process.env.HABITAT_GITHUB_REPO,
    HABITAT_GITHUB_ISSUES: process.env.HABITAT_GITHUB_ISSUES
  };
  process.env.HABITAT_GITHUB_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.HABITAT_GITHUB_ACTOR_IDS = "332042516";
  process.env.HABITAT_GITHUB_REPO = "kushxwookiex420/Habitat";
  process.env.HABITAT_GITHUB_ISSUES = "149";
  try {
    const payload = {
      action: "created", repository: { full_name: "kushxwookiex420/Habitat" },
      sender: { id: 332042516, login: "kushxwookiex420" }, issue: { number: 149 },
      comment: { body: "/habitat-task admit me exactly once" }
    };
    const raw = JSON.stringify(payload);
    const signature = "sha256=" + createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex");
    const call = (delivery) => fetch(h.base + "/ax/v1/github/events", {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "issue_comment", "x-github-delivery": delivery, "x-hub-signature-256": signature },
      body: raw
    });
    const count = async (table) => Number((await h.query("SELECT COUNT(*) AS n FROM " + table))[0].n);

    const first = await call("admission-delivery-1");
    assert.equal(first.status, 202);
    const accepted = await first.json();
    assert.equal(accepted.duplicate, false);
    assert.match(accepted.taskId, /^tsk_/);
    assert.equal(accepted.admission, undefined, "an admitted delivery keeps the documented body");
    assert.equal(await count("habitat_ax_task_deliveries"), 1);
    assert.equal(await count("habitat_ax_wake_admissions"), 1);
    const admitted = await h.query("SELECT task_id, state FROM habitat_ax_wake_admissions");
    assert.equal(admitted[0].task_id, accepted.taskId, "the admission is linked to the task the route returned");
    assert.equal(admitted[0].state, "admitted");

    const replay = await call("admission-delivery-1");
    assert.equal(replay.status, 202);
    const replayed = await replay.json();
    assert.equal(replayed.duplicate, true);
    assert.equal(replayed.taskId, accepted.taskId);
    assert.equal(await count("habitat_ax_task_deliveries"), 1);
    assert.equal(await count("habitat_ax_wake_admissions"), 1, "a replay never creates a second admission");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    h.server.close();
  }
});
