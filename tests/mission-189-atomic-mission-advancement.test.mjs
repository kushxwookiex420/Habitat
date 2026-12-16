import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { registerAxGateway } from "../ax-gateway.mjs";
import { createGatewayRepository } from "../d1-gateway-repository.mjs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createMissionEngine } from "../ax-mission-engine.mjs";
import { createMissionRuntime } from "../ax-mission-runtime.mjs";
import { createOwnerAttestation } from "../ax-owner-attestation.mjs";

// Mission 189: atomic mission advancement regression suite. Uses the real migration chain,
// real SQLite repository and real mission runtime/engine. Deterministic query hooks replace sleeps.
const NOW = Date.now();
const AT = new Date(NOW).toISOString();
const REAL_FETCH = globalThis.fetch;
const OWNER_SECRET = "y".repeat(48);
const MISSION_ID = "msn_m189_atomic";
const LEASE_TOKEN = "lease_" + "a".repeat(32);
const PROBE_EVIDENCE = { kind: "bridge.probe", status: "completed", sideEffects: [] };
const COMMIT = "b".repeat(40);
const quiet = { log() {}, warn() {}, error() {} };
const MIGRATIONS = [
  "0011_ax_missions.sql",
  "0012_ax_gateway.sql",
  "0014_ax_gateway_rate_limits.sql",
  "0025_ax_task_deliveries.sql",
  "0036_ax_lease_clock.sql",
  "0037_ax_ack_reconciliations.sql",
  "0038_ax_execution_bridge.sql",
  "0039_ax_execution_bridge_hardening.sql",
  "0040_ax_execution_bridge_escalation.sql",
  "0041_ax_task_recoveries.sql"
];

process.env.HABITAT_OWNER_ATTESTATION_KEY = OWNER_SECRET;
delete process.env.HABITAT_OWNER_ATTESTATION_KEYS;
delete process.env.HABITAT_OWNER_ATTESTATION_REVOKED_KEYS;

function execQuery(db, sql, params = []) {
  const statement = db.prepare(String(sql));
  const text = String(sql).trim().toUpperCase();
  if (text.startsWith("SELECT") || text.includes("RETURNING")) return statement.all(...params);
  statement.run(...params);
  return [];
}

let seedSeq = 0;
function seedTask(db, {
  deliveryId, missionId = MISSION_ID, kind = "bridge.probe", directive = "bridge.probe",
  state = "queued", attempts = 0, leaseOwner = null, leaseExpiresAt = null,
  token = LEASE_TOKEN, fencing = 7, attempt = null, lastError = null
} = {}) {
  seedSeq += 1;
  db.prepare(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) " +
      "VALUES (?, 'github', ?, '1', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(deliveryId, "gh-m189-" + seedSeq + "-" + deliveryId.slice(-10), kind, directive, state, attempts, leaseOwner, leaseExpiresAt, missionId, lastError, AT, AT);
  db.prepare("UPDATE habitat_ax_task_leases SET lease_token = ?, fencing_version = ?, updated_at = ? WHERE delivery_id = ?")
    .run(token, fencing, AT, deliveryId);
  db.prepare("INSERT OR IGNORE INTO habitat_ax_task_lifecycle (delivery_id, delivery_attempts, manual_recoveries, updated_at) VALUES (?, ?, 0, ?)")
    .run(deliveryId, Math.max(0, attempts), AT);
  if (attempt) {
    db.prepare(
      "INSERT INTO habitat_ax_task_execution_attempts (delivery_id, attempt_no, lease_owner, idempotency_key, status, evidence, started_at, finished_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(deliveryId, attempt.attemptNo, attempt.leaseOwner, attempt.idempotencyKey, attempt.status,
      attempt.evidence ?? null, AT, attempt.finishedAt ?? null, AT);
  }
}

function missionRow(db, id = MISSION_ID) {
  return db.prepare("SELECT * FROM habitat_ax_missions WHERE id = ?").get(id) || null;
}

function missionRecord(db, id = MISSION_ID) {
  const row = missionRow(db, id);
  return row ? JSON.parse(row.record_json) : null;
}

function missionEvents(db, id = MISSION_ID) {
  return db.prepare("SELECT type, payload_json FROM habitat_ax_mission_events WHERE mission_id = ? ORDER BY seq").all(id);
}

function taskRow(db, taskId) {
  return db.prepare("SELECT * FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(taskId) || null;
}

function leaseRow(db, taskId) {
  return db.prepare("SELECT lease_token, fencing_version FROM habitat_ax_task_leases WHERE delivery_id = ?").get(taskId);
}

function setMissionStatus(db, status, { bumpVersion = false } = {}) {
  const at = new Date(Date.now() + 5).toISOString();
  if (bumpVersion) {
    db.prepare(
      "UPDATE habitat_ax_missions SET status = ?, version = version + 1, " +
        "record_json = json_set(record_json, '$.status', ?, '$.version', version + 1, '$.updatedAt', ?), updated_at = ? WHERE id = ?"
    ).run(status, status, at, at, MISSION_ID);
  } else {
    db.prepare(
      "UPDATE habitat_ax_missions SET status = ?, record_json = json_set(record_json, '$.status', ?, '$.updatedAt', ?), updated_at = ? WHERE id = ?"
    ).run(status, status, at, at, MISSION_ID);
  }
}

function createDoubleRuntime(db) {
  const calls = { reads: 0, outcome: 0, failure: 0 };
  const load = (id) => {
    const row = missionRow(db, id);
    if (!row) return null;
    const record = JSON.parse(row.record_json);
    record.id = row.id;
    record.status = row.status;
    return record;
  };
  const persist = (record) => {
    const next = Number(missionRow(db, record.id)?.version || 1) + 1;
    const at = new Date(NOW + 1000).toISOString();
    db.prepare("UPDATE habitat_ax_missions SET status = ?, version = ?, record_json = ?, updated_at = ? WHERE id = ?")
      .run(record.status, next, JSON.stringify({ ...record, version: next, updatedAt: at }), at, record.id);
    return load(record.id);
  };
  return {
    calls,
    async mission(id) {
      calls.reads += 1;
      const record = load(id);
      return record ? { ok: true, mission: record } : { ok: false, code: "mission_not_found" };
    },
    async recordDeliveryOutcome({ missionId, taskId, deliveryId, evidence = [] } = {}) {
      calls.outcome += 1;
      const record = load(missionId);
      if (!record) return { ok: false, code: "mission_not_found" };
      const task = record.tasks.find((item) => item.id === taskId);
      if (!task) return { ok: false, code: "task_not_found" };
      if (task.status === "completed") return { ok: true, replay: true, mission: record, missionStatus: record.status };
      task.status = "completed";
      task.evidence = [...(task.evidence || []), ...evidence];
      record.status = "completed";
      return { ok: true, replay: false, mission: persist(record), missionStatus: "completed", deliveryId };
    },
    async recordDeliveryFailure({ missionId, taskId, evidence = [], code = "failed" } = {}) {
      calls.failure += 1;
      const record = load(missionId);
      if (!record) return { ok: false, code: "mission_not_found" };
      const task = record.tasks.find((item) => item.id === taskId);
      if (!task) return { ok: false, code: "task_not_found" };
      if (task.status === "failed") return { ok: true, replay: true, mission: record, missionStatus: record.status };
      task.status = "failed";
      task.error = code;
      task.evidence = [...(task.evidence || []), ...evidence];
      record.status = "failed";
      return { ok: true, replay: false, mission: persist(record), missionStatus: "failed" };
    }
  };
}

async function setup({ missionRuntime = null, doubleRuntime = false, taskId = null } = {}) {
  const previousFetch = globalThis.fetch;
  let activeHook = null;
  const db = new DatabaseSync(":memory:");
  for (const name of MIGRATIONS) db.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  const query = async (sql, params = []) => {
    if (activeHook) {
      const result = await activeHook({ sql: String(sql), params, db, exec: () => execQuery(db, sql, params) });
      if (result !== undefined) return result;
    }
    return execQuery(db, sql, params);
  };
  const record = {
    id: MISSION_ID, status: "planned", version: 1, createdAt: AT, updatedAt: AT,
    tasks: [{ id: "delivery", external: true, status: "pending", criteria: [0] }],
    approvals: []
  };
  db.prepare("INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', 'planned', 1, ?, ?, ?)")
    .run(MISSION_ID, JSON.stringify(record), AT, AT);

  const store = createMissionRepository({ query, now: () => AT });
  await store.initialize();
  const workforce = { assign: async () => ({ ok: false }), agents: () => [], agent: () => null };
  const engine = createMissionEngine({ store, workforce, now: () => AT, log: quiet });
  let runtime = missionRuntime || (doubleRuntime ? createDoubleRuntime(db) : null);
  if (!runtime) {
    runtime = createMissionRuntime({
      env: { HABITAT_MISSIONS_ENABLED: "true", CLOUDFLARE_ACCOUNT_ID: "a", HABITAT_D1_DATABASE_ID: "d", HABITAT_D1_API_TOKEN: "t" },
      query, repository: store, service: { engine, store, workforce }, now: () => AT, log: quiet
    });
    const initialized = await runtime.initialize();
    if (initialized.state !== "initialized") throw new Error("mission runtime did not initialize: " + JSON.stringify(initialized));
  }

  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const tokens = {};
  const insertClient = db.prepare("INSERT INTO habitat_ax_gateway_clients (id, label, token_hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)");
  for (const [key, id, scopes] of [
    ["write", "test-write", "tasks:write"],
    ["read", "test-read", "tasks:read"],
    ["missionsWrite", "test-missions-write", "missions:write"]
  ]) {
    const secret = randomBytes(24).toString("base64url");
    tokens[key] = `axg_${id}_${secret}`;
    insertClient.run(id, "m189 " + key, hash(secret), scopes, AT);
  }
  const repository = createGatewayRepository({ query, now: () => AT });
  const owner = createOwnerAttestation({ secret: OWNER_SECRET, now: () => NOW });
  const app = express();
  app.use(express.json());
  registerAxGateway(app, {
    enabled: true, repository, ownerVerifier: owner, missionRuntime: runtime,
    ciVerifier: async ({ commit }) => ({ ok: true, evidence: { repository: "kushxwookiex420/Habitat", commitSha: commit, runId: 990001, workflow: ".github/workflows/ax-pr-checks.yml", conclusion: "success" } }),
    rateLimit: { windowMs: 60_000, max: 5000 }, now: () => NOW, log: quiet
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = server.address().port;
  let requestCounter = 0;
  const request = async (token, method, requestPath, body = undefined) => {
    requestCounter += 1;
    const headers = {
      "content-type": "application/json",
      "x-ax-timestamp": String(NOW),
      "x-ax-nonce": "m189-" + String(requestCounter).padStart(4, "0") + "-" + randomBytes(4).toString("hex")
    };
    if (token) headers.authorization = "Bearer " + token;
    const response = await REAL_FETCH(`http://127.0.0.1:${port}${requestPath}`, {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    let parsed = null;
    try { parsed = await response.json(); } catch { parsed = null; }
    return { status: response.status, body: parsed };
  };
  if (taskId) seedTask(db, { deliveryId: taskId, missionId: MISSION_ID });
  const startWorker = async (id = taskId || "tsk_m189_" + randomBytes(4).toString("hex")) => {
    if (!taskRow(db, id)) seedTask(db, { deliveryId: id, missionId: MISSION_ID });
    const delivered = await request(tokens.write, "POST", `/ax/v1/tasks/${id}/deliver`, { leaseMs: 60_000 });
    assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
    const acked = await request(tokens.write, "POST", `/ax/v1/tasks/${id}/acknowledge`, { receipt: delivered.body.receipt, leaseToken: delivered.body.leaseToken, leaseMs: 60_000 });
    assert.equal(acked.status, 200, JSON.stringify(acked.body));
    const started = await request(tokens.write, "POST", `/ax/v1/tasks/${id}/acknowledge-start`, { receipt: delivered.body.receipt, leaseToken: acked.body.leaseToken });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const lease = leaseRow(db, id);
    const attempt = db.prepare("SELECT attempt_no, idempotency_key FROM habitat_ax_task_execution_attempts WHERE delivery_id = ? ORDER BY attempt_no DESC LIMIT 1").get(id);
    return { taskId: id, receipt: delivered.body.receipt, leaseToken: lease.lease_token, fencingVersion: lease.fencing_version, attemptNo: Number(attempt.attempt_no), idempotencyKey: attempt.idempotency_key };
  };
  const complete = (run, extra = {}) => request(tokens.write, "POST", `/ax/v1/tasks/${run.taskId}/complete`, {
    outcome: "completed", evidence: PROBE_EVIDENCE, leaseToken: run.leaseToken,
    fencingVersion: run.fencingVersion, receipt: run.receipt, idempotencyKey: run.idempotencyKey,
    attemptNo: run.attemptNo, ...extra
  });
  return {
    db, query, request, tokens, runtime, engine, store, startWorker, complete,
    setHook(fn) { activeHook = fn; },
    close: async () => {
      const closed = new Promise((resolve) => server.close(resolve));
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      await closed;
      globalThis.fetch = previousFetch;
      db.close();
    }
  };
}

function blockAtProof(h, status = "blocked") {
  let fired = false;
  h.setHook(async ({ sql, exec, db }) => {
    const rows = exec();
    if (!fired && /^SELECT status FROM habitat_ax_missions WHERE id = \? LIMIT 1$/.test(sql.trim())) {
      fired = true;
      setMissionStatus(db, status, { bumpVersion: true });
    }
    return rows;
  });
  return () => fired;
}

function wrapStore(store, hooks = {}) {
  return {
    async get(id) {
      const value = await store.get(id);
      if (hooks.afterGet) await hooks.afterGet(id, value);
      return value;
    },
    async save(record, expectedVersion, options) { return store.save(record, expectedVersion, options); },
    async transition(record, expectedVersion, options) { return store.transition(record, expectedVersion, options); },
    async appendEvent(missionId, type, payload) { return store.appendEvent(missionId, type, payload); }
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

test("M189-01 original race with runtime double: blocked mission is never overwritten and runtime is not called", async () => {
  const h = await setup({ doubleRuntime: true });
  try {
    const run = await h.startWorker("tsk_m189_double_race");
    const fired = blockAtProof(h, "blocked");
    const res = await h.complete(run);
    assert.equal(fired(), true, "the proof read was reached");
    assert.ok(res.status >= 400, "completion must be rejected: " + res.status + " " + JSON.stringify(res.body));
    assert.equal(res.body.code, "mission_not_active");
    const row = missionRow(h.db);
    assert.equal(row.status, "blocked", "blocked mission wins");
    assert.equal(row.version, 2, "newer mission version is preserved");
    assert.equal(h.runtime.calls.outcome, 0, "runtime outcome must not be called for an inactive mission");
    assert.equal(h.runtime.calls.failure, 0);
    const record = missionRecord(h.db);
    assert.equal(record.tasks[0].status, "pending", "mission task is not partially completed");
    assert.equal(missionEvents(h.db).length, 0, "no mission event claims an advancement");
  } finally { await h.close(); }
});

test("M189-02 original race with real runtime and engine: blocked after proof stays blocked with no events", async () => {
  const h = await setup();
  try {
    const run = await h.startWorker("tsk_m189_real_race");
    const fired = blockAtProof(h, "blocked");
    const res = await h.complete(run);
    assert.equal(fired(), true);
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.code, "mission_not_active");
    const row = missionRow(h.db);
    assert.equal(row.status, "blocked");
    assert.equal(row.version, 2);
    const record = missionRecord(h.db);
    assert.equal(record.tasks[0].status, "pending");
    assert.equal(record.tasks[0].evidence, undefined);
    assert.equal(missionEvents(h.db).length, 0);
    assert.equal(taskRow(h.db, run.taskId).state, "completed", "the delivery write that happened before the mission race stays durable");
  } finally { await h.close(); }
});

test("M189-03 engine atomic guard rejects mission blocked between load and persist without a version bump", async () => {
  const h = await setup();
  try {
    let injected = false;
    h.setHook(async ({ sql, exec, db }) => {
      if (!injected && String(sql).startsWith("UPDATE habitat_ax_missions SET status = ?")) {
        injected = true;
        setMissionStatus(db, "blocked", { bumpVersion: false });
      }
      return exec();
    });
    const result = await h.engine.attachExternalOutcome({ missionId: MISSION_ID, taskId: "delivery", evidence: [JSON.stringify(PROBE_EVIDENCE)], by: "test" });
    assert.equal(injected, true);
    assert.equal(result.ok, false);
    assert.equal(result.code, "mission_not_active");
    assert.equal(result.statePersisted, false);
    assert.equal(missionRow(h.db).status, "blocked");
    assert.equal(missionRow(h.db).version, 1);
    assert.equal(missionRecord(h.db).tasks[0].status, "pending");
    assert.equal(missionEvents(h.db).length, 0);
  } finally { await h.close(); }
});

test("M189-04 engine atomic guard rejects a status and version change between load and persist", async () => {
  const h = await setup();
  try {
    let injected = false;
    h.setHook(async ({ sql, exec, db }) => {
      if (!injected && String(sql).startsWith("UPDATE habitat_ax_missions SET status = ?")) {
        injected = true;
        setMissionStatus(db, "blocked", { bumpVersion: true });
      }
      return exec();
    });
    const result = await h.engine.attachExternalOutcome({ missionId: MISSION_ID, taskId: "delivery", evidence: [JSON.stringify(PROBE_EVIDENCE)], by: "test" });
    assert.equal(injected, true);
    assert.equal(result.ok, false);
    assert.equal(result.code, "mission_not_active");
    assert.equal(missionRow(h.db).status, "blocked");
    assert.equal(missionRow(h.db).version, 2);
    assert.equal(missionRecord(h.db).tasks[0].status, "pending");
    assert.equal(missionEvents(h.db).length, 0);
  } finally { await h.close(); }
});

test("M189-05 engine rejects stale active mission version changes without overwriting the newer row", async () => {
  const h = await setup();
  try {
    let injected = false;
    h.setHook(async ({ sql, exec, db }) => {
      if (!injected && String(sql).startsWith("UPDATE habitat_ax_missions SET status = ?")) {
        injected = true;
        const at = new Date(Date.now() + 5).toISOString();
        db.prepare(
          "UPDATE habitat_ax_missions SET version = version + 1, " +
            "record_json = json_set(record_json, '$.version', version + 1, '$.updatedAt', ?), updated_at = ? WHERE id = ?"
        ).run(at, at, MISSION_ID);
      }
      return exec();
    });
    const result = await h.engine.attachExternalOutcome({ missionId: MISSION_ID, taskId: "delivery", evidence: [JSON.stringify(PROBE_EVIDENCE)], by: "test" });
    assert.equal(injected, true);
    assert.equal(result.ok, false);
    assert.equal(result.code, "mission_state_persist_failed");
    assert.equal(result.persistenceCode, "mission_conflict");
    assert.equal(missionRow(h.db).status, "planned", "newer active row is not overwritten");
    assert.equal(missionRow(h.db).version, 2);
    assert.equal(missionRecord(h.db).tasks[0].status, "pending");
    assert.equal(missionEvents(h.db).length, 0);
  } finally { await h.close(); }
});

test("M189-06 completion and cancellation races with blocking serialize against the atomic guard", async () => {
  for (const status of ["blocked", "cancelled", "rejected", "superseded"]) {
    const h = await setup();
    try {
      const entered = deferred();
      const release = deferred();
      const store = wrapStore(h.store, {
        afterGet: async () => {
          if (!entered.done) {
            entered.done = true;
            entered.resolve();
            await release.promise;
          }
        }
      });
      const engine = createMissionEngine({ store, workforce: { assign: async () => ({ ok: false }) }, now: () => AT, log: quiet });
      const pending = engine.attachExternalOutcome({ missionId: MISSION_ID, taskId: "delivery", evidence: [JSON.stringify(PROBE_EVIDENCE)], by: "test" });
      await entered.promise;
      const loaded = await h.store.get(MISSION_ID);
      assert.equal(loaded.version, 1);
      let blockedSave;
      if (status === "blocked") {
        // Blocking an active mission is a valid transition through the explicit boundary.
        blockedSave = await h.store.transition({ ...loaded.record, status }, loaded.version, {
          type: "execute", actor: "test", reason: "race_fixture", evidence: { fixture: true }
        });
      } else {
        // Legacy noncanonical rows cannot be created through the transition policy. Simulate a corrupt
        // historical row directly, as an attacker with raw SQL could have done before migration 0042.
        setMissionStatus(h.db, status, { bumpVersion: true });
        blockedSave = { ok: true };
      }
      assert.equal(blockedSave.ok, true, JSON.stringify(blockedSave));
      release.resolve();
      const result = await pending;
      assert.equal(result.ok, false, status);
      assert.ok(
        status === "blocked" ? result.code === "mission_not_active" : ["mission_not_active", "mission_status_invalid"].includes(result.code),
        status + " " + JSON.stringify(result)
      );
      const row = missionRow(h.db);
      assert.equal(row.status, status);
      assert.equal(row.version, 2, status + " newer version preserved");
      assert.equal(missionRecord(h.db).tasks[0].status, "pending");
      assert.equal(missionEvents(h.db).length, 0);
    } finally { await h.close(); }
  }
});

test("M189-07 failure callback racing with mission inactivation is rejected without overwriting blocked", async () => {
  const h = await setup();
  try {
    const run = await h.startWorker("tsk_m189_failure_race");
    const fired = blockAtProof(h, "blocked");
    const res = await h.complete(run, { outcome: "failed", evidence: "ci.status rejected: workflow is not allowed" });
    assert.equal(fired(), true);
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.code, "mission_not_active");
    const row = missionRow(h.db);
    assert.equal(row.status, "blocked");
    assert.equal(row.version, 2);
    assert.equal(missionRecord(h.db).tasks[0].status, "pending");
    assert.equal(missionEvents(h.db).length, 0);
  } finally { await h.close(); }
});

test("M189-08 inactive mission statuses refuse fresh completion before mutation", async () => {
  for (const status of ["blocked", "cancelled", "rejected", "superseded"]) {
    const h = await setup();
    try {
      const run = await h.startWorker("tsk_m189_pre_" + status);
      setMissionStatus(h.db, status, { bumpVersion: true });
      const before = taskRow(h.db, run.taskId).state;
      const res = await h.complete(run);
      assert.equal(res.status, 409, status + " " + JSON.stringify(res.body));
      assert.equal(res.body.code, "mission_not_active", status);
      assert.equal(missionRow(h.db).status, status);
      assert.equal(missionRow(h.db).version, 2);
      assert.equal(taskRow(h.db, run.taskId).state, before, "task is not completed on an inactive mission");
      assert.equal(missionEvents(h.db).length, 0);
    } finally { await h.close(); }
  }
});

test("M189-09 missing mission refuses fresh completion and leaves the task running", async () => {
  const h = await setup();
  try {
    const run = await h.startWorker("tsk_m189_missing");
    h.db.prepare("DELETE FROM habitat_ax_missions WHERE id = ?").run(MISSION_ID);
    const res = await h.complete(run);
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.code, "mission_not_found");
    assert.equal(taskRow(h.db, run.taskId).state, "running");
    assert.equal(missionRow(h.db), null);
  } finally { await h.close(); }
});

test("M189-10 replay of a completed task cannot advance a mission inactivated after its proof read", async () => {
  const h = await setup();
  try {
    const run = await h.startWorker("tsk_m189_replay_race");
    const first = await h.complete(run);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(missionRow(h.db).status, "completed");
    assert.equal(missionEvents(h.db).length, 2, "one task event and one mission completion event");
    const fired = blockAtProof(h, "cancelled");
    const replay = await h.complete(run);
    assert.equal(fired(), true);
    assert.equal(replay.status, 409, JSON.stringify(replay.body));
    assert.equal(replay.body.code, "mission_not_active");
    const row = missionRow(h.db);
    assert.equal(row.status, "cancelled");
    assert.equal(row.version, 3, "the completed version plus the cancellation version is preserved");
    assert.equal(missionEvents(h.db).length, 2, "rejected replay emits no event");
  } finally { await h.close(); }
});

test("M189-11 replay is refused for every inactive mission status at proof time", async () => {
  for (const status of ["blocked", "cancelled", "rejected", "superseded"]) {
    const h = await setup();
    try {
      const run = await h.startWorker("tsk_m189_replay_" + status);
      const first = await h.complete(run);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      setMissionStatus(h.db, status, { bumpVersion: true });
      const eventCount = missionEvents(h.db).length;
      const replay = await h.complete(run);
      assert.equal(replay.status, 409, status + " " + JSON.stringify(replay.body));
      assert.equal(replay.body.code, "mission_not_active", status);
      assert.equal(missionRow(h.db).status, status);
      assert.equal(missionEvents(h.db).length, eventCount);
    } finally { await h.close(); }
  }
});

test("M189-12 direct engine replay/failed callbacks fail closed for inactive missions", async () => {
  for (const status of ["blocked", "cancelled", "superseded"]) {
    const h = await setup();
    try {
      setMissionStatus(h.db, status, { bumpVersion: false });
      const completion = await h.engine.attachExternalOutcome({ missionId: MISSION_ID, taskId: "delivery", evidence: [JSON.stringify(PROBE_EVIDENCE)], by: "test" });
      assert.equal(completion.ok, false, status + " " + JSON.stringify(completion));
      assert.equal(completion.code, "mission_not_active", status);
      const failure = await h.engine.attachExternalOutcome({ missionId: MISSION_ID, taskId: "delivery", status: "failed", evidence: ["no"], code: "ci_failed", by: "test" });
      assert.equal(failure.ok, false, status + " " + JSON.stringify(failure));
      assert.equal(failure.code, "mission_not_active", status);
      assert.equal(missionRow(h.db).status, status);
      assert.equal(missionRow(h.db).version, 1);
      assert.equal(missionRecord(h.db).tasks[0].status, "pending");
      assert.equal(missionEvents(h.db).length, 0);
    } finally { await h.close(); }
  }
  const h = await setup();
  try {
    // First complete the mission task normally, then inactivate the mission. A duplicate completion
    // callback for the already-completed task must still fail closed and preserve the newer record.
    const first = await h.engine.attachExternalOutcome({ missionId: MISSION_ID, taskId: "delivery", evidence: [JSON.stringify(PROBE_EVIDENCE)], by: "test" });
    assert.equal(first.ok, true);
    assert.equal(first.missionStatus, "completed");
    const eventCount = missionEvents(h.db).length;
    setMissionStatus(h.db, "blocked", { bumpVersion: true });
    const direct = await h.engine.attachExternalOutcome({ missionId: MISSION_ID, taskId: "delivery", evidence: [JSON.stringify(PROBE_EVIDENCE)], by: "replay" });
    assert.equal(direct.ok, false);
    assert.equal(direct.code, "mission_not_active", JSON.stringify(direct));
    assert.equal(missionRow(h.db).status, "blocked");
    assert.equal(missionRow(h.db).version, 3);
    assert.equal(missionEvents(h.db).length, eventCount);
  } finally { await h.close(); }
});

test("M189-15 inactive mission statuses refuse fresh failure completion before mutation", async () => {
  for (const status of ["blocked", "cancelled", "rejected", "superseded"]) {
    const h = await setup();
    try {
      const run = await h.startWorker("tsk_m189_fail_pre_" + status);
      setMissionStatus(h.db, status, { bumpVersion: true });
      const res = await h.complete(run, { outcome: "failed", evidence: "ci.status rejected: workflow is not allowed" });
      assert.equal(res.status, 409, status + " " + JSON.stringify(res.body));
      assert.equal(res.body.code, "mission_not_active", status);
      assert.equal(missionRow(h.db).status, status);
      assert.equal(missionRow(h.db).version, 2);
      assert.equal(taskRow(h.db, run.taskId).state, "running", "failure callback does not mutate an inactive-mission task");
      assert.equal(missionRecord(h.db).tasks[0].status, "pending");
      assert.equal(missionEvents(h.db).length, 0);
    } finally { await h.close(); }
  }
});

test("M189-13 two concurrent current completion callbacks serialize: one advance, one refusal, retry is a read-only replay", async () => {
  const h = await setup();
  try {
    const loaded = deferred();
    let loadedCount = 0;
    const store = wrapStore(h.store, {
      afterGet: async () => {
        loadedCount += 1;
        if (loadedCount === 2) loaded.resolve();
        await loaded.promise;
      }
    });
    const engine = createMissionEngine({ store, workforce: { assign: async () => ({ ok: false }) }, now: () => AT, log: quiet });
    const first = engine.attachExternalOutcome({ missionId: MISSION_ID, taskId: "delivery", evidence: [JSON.stringify(PROBE_EVIDENCE)], by: "test-1" });
    const second = engine.attachExternalOutcome({ missionId: MISSION_ID, taskId: "delivery", evidence: [JSON.stringify(PROBE_EVIDENCE)], by: "test-2" });
    const results = await Promise.all([first, second]);
    assert.equal(results.filter((result) => result.ok === true).length, 1, JSON.stringify(results));
    const refused = results.find((result) => result.ok === false);
    assert.ok(["mission_not_active", "mission_conflict"].includes(refused.code) || refused.code === "mission_state_persist_failed", JSON.stringify(refused));
    assert.equal(missionRow(h.db).status, "completed");
    assert.equal(missionRow(h.db).version, 2, "mission advanced once");
    assert.equal(missionEvents(h.db).filter((event) => event.type === "mission.completed").length, 1, "one completion event");
    assert.equal(missionRecord(h.db).tasks[0].evidence.length, 1, "proof recorded once");
    const retry = await h.engine.attachExternalOutcome({ missionId: MISSION_ID, taskId: "delivery", evidence: [JSON.stringify(PROBE_EVIDENCE)], by: "retry" });
    assert.equal(retry.ok, true);
    assert.equal(retry.replay, true);
    assert.equal(missionEvents(h.db).filter((event) => event.type === "mission.completed").length, 1);
  } finally { await h.close(); }
});

test("M189-14 reconciliation race with mission inactivation does not advance or overwrite the mission", async () => {
  const h = await setup();
  try {
    seedTask(h.db, {
      deliveryId: "tsk_m189_reconcile", missionId: MISSION_ID, kind: "ci.status",
      directive: "/habitat-task ci.status " + COMMIT, state: "completed",
      lastError: JSON.stringify({ conclusion: "success", commitSha: COMMIT })
    });
    let fired = false;
    h.setHook(async ({ sql, exec, db }) => {
      const rows = exec();
      if (!fired && /^SELECT d\.delivery_id, d\.mission_id/.test(sql.trim())) {
        fired = true;
        setMissionStatus(db, "blocked", { bumpVersion: true });
      }
      return rows;
    });
    const report = await h.runtime.reconcileDeliveryOutcomes({ limit: 5 });
    assert.equal(fired, true);
    assert.equal(report.scanned, 1, JSON.stringify(report));
    assert.equal(report.advanced, 0);
    assert.equal(report.failed, 1);
    assert.equal(report.findings[0].code, "mission_not_active");
    assert.equal(missionRow(h.db).status, "blocked");
    assert.equal(missionRow(h.db).version, 2);
    assert.equal(missionRecord(h.db).tasks[0].status, "pending");
    assert.equal(missionEvents(h.db).length, 0);
  } finally { await h.close(); }
});

test("M189-16 stale mission version conflict is a truthful refusal and a deterministic retry advances once", async () => {
  const h = await setup();
  try {
    const run = await h.startWorker("tsk_m189_version_race");
    let injected = false;
    h.setHook(async ({ sql, exec, db }) => {
      if (!injected && String(sql).startsWith("UPDATE habitat_ax_missions SET status = ?")) {
        injected = true;
        const at = new Date(Date.now() + 5).toISOString();
        db.prepare(
          "UPDATE habitat_ax_missions SET version = version + 1, " +
            "record_json = json_set(record_json, '$.version', version + 1, '$.updatedAt', ?), updated_at = ? WHERE id = ?"
        ).run(at, at, MISSION_ID);
      }
      return exec();
    });
    const conflicted = await h.complete(run);
    assert.equal(injected, true);
    assert.equal(conflicted.status, 502, JSON.stringify(conflicted.body));
    assert.equal(conflicted.body.ok, false);
    assert.equal(conflicted.body.code, "mission_state_persist_failed");
    assert.equal(missionRow(h.db).status, "planned");
    assert.equal(missionRow(h.db).version, 2, "newer active version is not overwritten");
    assert.equal(missionRecord(h.db).tasks[0].status, "pending");
    assert.equal(missionEvents(h.db).length, 0);
    assert.equal(taskRow(h.db, run.taskId).state, "completed", "the delivery write stays durable for retry");

    const retried = await h.complete(run);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(retried.body.replay, true);
    assert.equal(retried.body.missionStatus, "completed");
    assert.equal(missionRow(h.db).status, "completed");
    assert.equal(missionRow(h.db).version, 3);
    assert.equal(missionEvents(h.db).filter((event) => event.type === "mission.completed").length, 1);
    assert.equal(missionRecord(h.db).tasks[0].status, "completed");
  } finally { await h.close(); }
});
