import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { registerAxGateway } from "../ax-gateway.mjs";
import { createGatewayRepository } from "../d1-gateway-repository.mjs";
import { createMissionRepository, MISSION_TRANSITION_TRIGGERS } from "../d1-mission-repository.mjs";
import { createMissionEngine } from "../ax-mission-engine.mjs";
import { createMissionRuntime } from "../ax-mission-runtime.mjs";
import { createMissionGraphRuntime } from "../ax-mission-graph-runtime.mjs";
import { createMissionPipeline } from "../mission-pipeline.mjs";
import { runningControls } from "./helpers/running-controls.mjs";
import { forceMissionStatus } from "./helpers/mission-transition-fixture.mjs";
import { objectiveDigest } from "../ax-mission-graph.mjs";
import {
  MISSION_STATUSES, ACTIVE_MISSION_STATES, isCanonicalMissionStatus, validateExpectedVersion, validateMissionTransition
} from "../ax-mission-transition-policy.mjs";

// Mission 191: adversarial regression matrix against the complete real migration chain,
// including migration 0042. No hand-written schema, fake trigger, or fake column is used.
const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const AT = new Date(NOW).toISOString();
const REAL_FETCH = globalThis.fetch;
const OWNER_SECRET = "m".repeat(48);
const MISSION_ID = "msn_m191_attack";
const LEASE_TOKEN = "lease_" + "c".repeat(32);
const PROBE_EVIDENCE = { kind: "bridge.probe", status: "completed", sideEffects: [] };
const COMMIT = "d".repeat(40);
const quiet = { log() {}, warn() {}, error() {} };
const MIGRATIONS = readdirSync(new URL("../migrations/", import.meta.url))
  .filter(name => name.endsWith(".sql")).sort();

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
  token = LEASE_TOKEN, fencing = 7, lastError = null
} = {}) {
  seedSeq += 1;
  db.prepare(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) " +
      "VALUES (?, 'github', ?, '1', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(deliveryId, "gh-m191-" + seedSeq + "-" + deliveryId.slice(-10), kind, directive, state, attempts, leaseOwner, leaseExpiresAt, missionId, lastError, AT, AT);
  db.prepare("UPDATE habitat_ax_task_leases SET lease_token = ?, fencing_version = ?, updated_at = ? WHERE delivery_id = ?")
    .run(token, fencing, AT, deliveryId);
  db.prepare("INSERT OR IGNORE INTO habitat_ax_task_lifecycle (delivery_id, delivery_attempts, manual_recoveries, updated_at) VALUES (?, ?, 0, ?)")
    .run(deliveryId, Math.max(0, attempts), AT);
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

async function createMission(store, {
  id = MISSION_ID, status = "planned", tasks = [{ id: "delivery", title: "Delivery", external: true, status: "pending", criteria: [0], dependsOn: [], approvalRequired: false, tests: { ran: 1, passed: 1, failed: 0 }, evidence: [], verificationEvidence: [] }],
  objective = "Mission 191 transition boundary"
} = {}) {
  const record = {
    id, project: "habitat", objective, status, version: 1, createdAt: AT, updatedAt: AT,
    acceptanceCriteria: [{ statement: "The transition boundary holds." }],
    approvals: [], tasks
  };
  const created = await store.create(record);
  assert.equal(created.created, true, "fixture mission created: " + JSON.stringify(created));
  return (await store.get(id)).record;
}

async function setup() {
  const db = new DatabaseSync(":memory:");
  for (const name of MIGRATIONS) db.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  const query = async (sql, params = []) => execQuery(db, sql, params);
  const store = createMissionRepository({ query, now: () => AT });
  const workforce = { assign: async () => ({ ok: false }), agents: () => [], agent: () => null };
  const engine = createMissionEngine({ controls: runningControls(), store, workforce, now: () => AT, log: quiet });
  const runtime = createMissionRuntime({
    env: { HABITAT_MISSIONS_ENABLED: "true", CLOUDFLARE_ACCOUNT_ID: "a", HABITAT_D1_DATABASE_ID: "d", HABITAT_D1_API_TOKEN: "t" },
    query, repository: store, service: { engine, store, workforce }, now: () => AT, log: quiet
  });
  const initialized = await runtime.initialize();
  assert.equal(initialized.state, "initialized", JSON.stringify(initialized));

  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const tokens = {};
  const insertClient = db.prepare("INSERT INTO habitat_ax_gateway_clients (id, label, token_hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)");
  for (const [key, id, scopes] of [
    ["write", "m191-write", "tasks:write"],
    ["missionsWrite", "m191-missions-write", "missions:write"],
    ["missionsRead", "m191-missions-read", "missions:read"]
  ]) {
    const secret = randomBytes(24).toString("base64url");
    tokens[key] = `axg_${id}_${secret}`;
    insertClient.run(id, "m191 " + key, hash(secret), scopes, AT);
  }
  const gatewayRepo = createGatewayRepository({ query, now: () => AT });
  const app = express();
  app.use(express.json({ limit: "64kb" }));
  registerAxGateway(app, {
    enabled: true, repository: gatewayRepo, missionRuntime: runtime,
    ciVerifier: async ({ commit }) => ({ ok: true, evidence: { repository: "kushxwookiex420/Habitat", commitSha: commit, runId: 990191, workflow: ".github/workflows/ax-pr-checks.yml", conclusion: "success" } }),
    rateLimit: { windowMs: 60_000, max: 5000 }, now: () => NOW, log: quiet
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const port = server.address().port;
  let requestCounter = 0;
  const request = async (token, method, requestPath, body = undefined) => {
    requestCounter += 1;
    const headers = {
      "content-type": "application/json",
      "x-ax-timestamp": String(NOW),
      "x-ax-nonce": "m191-" + String(requestCounter).padStart(4, "0") + "-" + randomBytes(4).toString("hex")
    };
    if (token) headers.authorization = "Bearer " + token;
    const response = await REAL_FETCH(`http://127.0.0.1:${port}${requestPath}`, {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    let parsed = null;
    try { parsed = await response.json(); } catch { parsed = null; }
    return { status: response.status, body: parsed };
  };
  const startWorker = async (id) => {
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
  return {
    db, query, store, engine, runtime, tokens, request, startWorker,
    close: async () => {
      const closed = new Promise(resolve => server.close(resolve));
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      await closed;
      db.close();
    }
  };
}

function snapshot(db) {
  return {
    mission: missionRow(db),
    record: missionRecord(db),
    events: missionEvents(db),
    ledger: db.prepare("SELECT transition_id, mission_id, from_status, to_status, expected_version, consumed_at FROM habitat_ax_mission_transitions ORDER BY transition_id").all(),
    tasks: db.prepare("SELECT delivery_id, state, attempts, mission_id FROM habitat_ax_task_deliveries ORDER BY delivery_id").all()
  };
}

test("M191 canonical policy is the single status source and rejects phantom statuses", () => {
  assert.deepEqual([...MISSION_STATUSES].sort(), ["approval_required", "blocked", "completed", "failed", "planned", "rejected", "running", "verification_failed"]);
  assert.deepEqual([...ACTIVE_MISSION_STATES].sort(), ["planned", "running"]);
  for (const status of MISSION_STATUSES) {
    assert.equal(isCanonicalMissionStatus(status), true, "canonical " + status);
    assert.equal(validateMissionTransition({ type: "execute", from: "planned", to: status, actor: "test", reason: "canonical_probe", evidence: { proof: true } }).ok, ["running", "blocked", "verification_failed", "approval_required", "completed", "failed"].includes(status));
  }
  for (const status of ["queued", "working", "approved", "cancelled", "superseded", "", " completed", "COMPLETED", null, undefined, 1, {}]) {
    assert.equal(isCanonicalMissionStatus(status), false, "phantom rejected: " + String(status));
    assert.equal(validateMissionTransition({ type: "execute", from: "planned", to: status, actor: "test" }).code, "mission_status_invalid");
    assert.equal(validateMissionTransition({ type: "execute", from: status, to: "running", actor: "test" }).code, "mission_status_invalid");
  }
});

test("M191-01/02 recover refuses blocked -> running and blocked -> completed with a durable CI delivery", async () => {
  const scenarios = [
    { label: "bridge.probe", kind: "bridge.probe", directive: "bridge.probe", lastError: null },
    { label: "ci.status", kind: "ci.status", directive: "/habitat-task ci.status " + COMMIT, lastError: JSON.stringify({ conclusion: "success", commitSha: COMMIT }) }
  ];
  for (const scenario of scenarios) {
    const h = await setup();
    try {
      const record = await createMission(h.store);
      const blocked = await h.store.transition({ ...record, status: "blocked" }, 1, {
        type: "execute", actor: "fixture", reason: "blocked_fixture", evidence: { fixture: true }
      });
      assert.equal(blocked.ok, true, JSON.stringify(blocked));
      seedTask(h.db, { deliveryId: "tsk_m191_recover", missionId: MISSION_ID, kind: scenario.kind, directive: scenario.directive, state: "completed", lastError: scenario.lastError });
      const before = snapshot(h.db);
      const res = await h.request(h.tokens.missionsWrite, "POST", "/ax/v1/recover");
      assert.notEqual(res.status, 500, scenario.label + " " + JSON.stringify(res.body));
      const after = snapshot(h.db);
      assert.equal(after.mission.status, "blocked", scenario.label + " remains blocked");
      assert.equal(after.mission.version, 2, scenario.label + " version unchanged");
      assert.equal(after.events.length, before.events.length, scenario.label + " no event");
      assert.equal(after.record.tasks[0].status, "pending", scenario.label + " task not advanced");
      assert.equal(after.tasks.find(row => row.delivery_id === "tsk_m191_recover").state, "completed", scenario.label + " delivery preserved");
      assert.equal(after.ledger.length, before.ledger.length, scenario.label + " no new transition");
      const second = await h.request(h.tokens.missionsWrite, "POST", "/ax/v1/recover");
      assert.notEqual(second.status, 500);
      assert.equal(missionRow(h.db).status, "blocked");
    } finally { await h.close(); }
  }
});

test("M191-03/04 generic save refuses blocked -> completed and caller-supplied allowedStatuses", async () => {
  const h = await setup();
  try {
    const record = await createMission(h.store);
    const blocked = await h.store.transition({ ...record, status: "blocked" }, 1, { type: "execute", actor: "fixture", reason: "blocked_fixture" });
    assert.equal(blocked.ok, true);
    // Generic save refuses any status change and never accepts an authorization hint from the caller.
    const direct = await h.store.save({ ...blocked.record, status: "completed" }, blocked.version, { allowedStatuses: ["completed"] });
    assert.equal(direct.ok, false);
    assert.equal(direct.code, "mission_transition_required");
    const allowedOnly = await h.store.save({ ...blocked.record }, blocked.version, { allowedStatuses: ["blocked"] });
    assert.equal(allowedOnly.ok, false);
    assert.equal(allowedOnly.code, "mission_transition_required");
    assert.equal(allowedOnly.detail, "allowedStatuses_removed");
    assert.equal(missionRow(h.db).status, "blocked");
    assert.equal(missionRow(h.db).version, 2);
    assert.equal(missionEvents(h.db).length, 0);
  } finally { await h.close(); }
});

test("M191-05/06 direct engine execute refuses blocked, cancelled, superseded and cannot complete them", async () => {
  for (const source of ["blocked", "cancelled", "superseded", "rejected", "completed"]) {
    const h = await setup();
    try {
      if (source === "blocked") {
        const record = await createMission(h.store);
        const moved = await h.store.transition({ ...record, status: "blocked" }, 1, { type: "execute", actor: "fixture", reason: "blocked_fixture" });
        assert.equal(moved.ok, true);
      } else if (source === "rejected" || source === "completed") {
        // O-02 denies initial terminal creation. Use a canonical planned mission and a guarded
        // fixture transition to represent a legacy terminal row, without inventing a bypass.
        const denied = await h.store.create({
          id: "msn_m191_denied_" + source, project: "habitat", objective: "O-02 denial", status: source, version: 1,
          createdAt: AT, updatedAt: AT, acceptanceCriteria: [], approvals: [], tasks: []
        });
        assert.equal(denied.created, false);
        assert.equal(denied.code, "mission_initial_status_not_allowed");
        const created = await createMission(h.store);
        forceMissionStatus(h.db, created.id, source, { bumpVersion: true });
      } else {
        const record = await createMission(h.store);
        let current = record;
        // Legacy noncanonical rows can be simulated only with raw SQL on a schema without 0042.
        // With 0042 the insert/update guards refuse them outright, which is the stronger result.
        assert.equal(["cancelled", "superseded"].includes(source), true);
        const before = snapshot(h.db);
        const forged = await h.store.transition({ ...current, status: source }, 1, { type: "execute", actor: "fixture", reason: "forge" });
        assert.equal(forged.ok, false);
        assert.equal(forged.code, "mission_status_invalid");
        assert.deepEqual(snapshot(h.db), before);
        continue;
      }
      const before = snapshot(h.db);
      const direct = await h.engine.execute(MISSION_ID);
      if (["rejected", "completed"].includes(source)) {
        assert.equal(direct.skipped, true, source + " is skipped without work: " + JSON.stringify(direct));
      } else {
        assert.equal(direct.ok, false, source + " " + JSON.stringify(direct));
        assert.equal(direct.code, "mission_not_active", source + " " + JSON.stringify(direct));
      }
      const attach = await h.engine.attachExternalOutcome({ missionId: MISSION_ID, taskId: "delivery", evidence: [JSON.stringify(PROBE_EVIDENCE)], by: "attacker" });
      assert.equal(attach.ok, false, source + " " + JSON.stringify(attach));
      const after = snapshot(h.db);
      assert.equal(after.mission.status, before.mission.status, source + " status unchanged");
      assert.equal(after.mission.version, before.mission.version, source + " version unchanged");
      assert.equal(after.record.tasks[0].status, before.record.tasks[0].status, source + " task unchanged");
      assert.equal(after.events.length, before.events.length, source + " events unchanged");
    } finally { await h.close(); }
  }
});

test("M191-07 mission graph runtime cannot advance or complete a blocked mission", async () => {
  const h = await setup();
  try {
    const record = await createMission(h.store, { tasks: [], objective: "Graph blocked attack" });
    const blocked = await h.store.transition({ ...record, status: "blocked" }, 1, { type: "execute", actor: "fixture", reason: "blocked_fixture" });
    assert.equal(blocked.ok, true);
    let graphTouched = false;
    const graph = {
      get: async (id) => ({ id, objectiveDigest: objectiveDigest(record.objective) }),
      tasks: async () => { graphTouched = true; return [{ missionTaskId: "gt1", taskKey: "t1", state: "verified" }]; },
      transitionTask: async () => { graphTouched = true; return { changed: true }; }
    };
    const commands = { get: async () => ({ ok: false }), cancel: async () => ({ ok: false }) };
    const verifier = { verify: async () => ({ ok: false }) };
    const runtime = createMissionGraphRuntime({ graph, missions: h.store, commands, verifier, now: () => AT, log: quiet });
    const before = snapshot(h.db);
    const advanced = await runtime.advance(MISSION_ID);
    assert.equal(advanced.ok, false);
    assert.equal(advanced.code, "mission_not_active");
    const cancelled = await runtime.cancel(MISSION_ID, { by: "attacker", reason: "bypass" });
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.code, "mission_not_active");
    assert.equal(graphTouched, false, "blocked mission reaches no graph task mutation");
    assert.deepEqual(snapshot(h.db), before);
  } finally { await h.close(); }
});

test("M191-08 legacy pipeline repair path refuses a blocked mission without state change", async () => {
  const h = await setup();
  try {
    const record = await createMission(h.store, {
      tasks: [{ id: "delivery", title: "Delivery", external: true, status: "failed", error: "verification_failed", criteria: [0], dependsOn: [], approvalRequired: false, attempts: 1, tests: { ran: 1, passed: 1, failed: 0 }, evidence: [], verificationEvidence: [] }]
    });
    const blocked = await h.store.transition({ ...record, status: "blocked" }, 1, { type: "execute", actor: "fixture", reason: "blocked_fixture" });
    assert.equal(blocked.ok, true);
    // Force the pipeline into its old repair branch (advance reports failed) for a blocked mission.
    const trickMissions = {
      intake: async () => ({ ok: true }),
      get: async (id) => h.store.get(id),
      advance: async () => ({ ok: true, missions: { results: [{ ok: true, status: "failed", tasks: [] }] } })
    };
    const pipeline = createMissionPipeline({ missions: trickMissions, store: h.store, workforce: { agents: () => [] }, now: () => AT, log: quiet, maxRounds: 2, maxRepairs: 2 });
    const before = snapshot(h.db);
    const run = await pipeline.run(MISSION_ID, { maxRounds: 2 });
    assert.equal(run.status, "blocked", JSON.stringify(run));
    assert.deepEqual(snapshot(h.db), before, "no status, version, task or event changed");
    const directRepair = await h.store.transition({ ...before.record, status: "running" }, 2, {
      type: "repair", actor: "mission-pipeline", reason: "blocked_repair_attack", evidence: { attack: true }
    });
    assert.equal(directRepair.ok, false);
    assert.equal(directRepair.code, "mission_transition_not_allowed");
    assert.deepEqual(snapshot(h.db), before);
  } finally { await h.close(); }
});

test("M191-09 noncanonical statuses are rejected by repository, database and engine helper", async () => {
  const h = await setup();
  try {
    const record = await createMission(h.store);
    const before = snapshot(h.db);
    for (const status of ["queued", "working", "approved", "cancelled", "superseded", "", " completed", "COMPLETED", null, undefined]) {
      const moved = await h.store.transition({ ...record, status }, 1, { type: "execute", actor: "attacker", reason: "phantom" });
      assert.equal(moved.ok, false, "transition phantom " + String(status));
      assert.equal(moved.code, "mission_status_invalid", String(status));
      const saved = await h.store.save({ ...record, status }, 1);
      assert.equal(saved.ok, false, "save phantom " + String(status));
      assert.equal(saved.code, "mission_status_invalid", String(status));
    }
    for (const status of ["queued", "working", "approved", "cancelled"]) {
      assert.throws(() => {
        h.db.prepare("INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', ?, 1, ?, ?, ?)")
          .run("bad_" + status, status, JSON.stringify({ id: "bad_" + status, status, version: 1 }), AT, AT);
      }, /mission_status_invalid/, "database rejects " + status);
    }
    for (const status of MISSION_STATUSES) {
      const id = "canonical_" + status;
      const made = await h.store.create({
        id, project: "habitat", objective: "Canonical probe", status, version: 1, createdAt: AT, updatedAt: AT,
        acceptanceCriteria: [{ statement: "canonical" }], approvals: [], tasks: []
      });
      if (["completed", "rejected"].includes(status)) {
        assert.equal(made.created, false, "O-02 rejects initial " + status);
        assert.equal(made.code, "mission_initial_status_not_allowed");
        assert.throws(() => {
          h.db.prepare("INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', ?, 1, ?, ?, ?)")
            .run("raw_" + status, status, JSON.stringify({ id: "raw_" + status, status, version: 1 }), AT, AT);
        }, /mission_initial_status_not_allowed/, "database rejects initial " + status);
      } else {
        assert.equal(made.created, true, "canonical accepted " + status + " " + JSON.stringify(made));
      }
    }
    const after = snapshot(h.db);
    assert.equal(after.mission.status, before.mission.status);
    assert.equal(after.mission.version, before.mission.version);
    assert.equal(after.events.length, before.events.length);
  } finally { await h.close(); }
});

test("M191-10 strict expected-version validation rejects every coercible or malformed value at repository, gateway and direct engine", async () => {
  const invalid = ["", "1", "1.0", " 1 ", true, false, null, undefined, 0, -1, -1.5, 1.5, NaN, Infinity, -Infinity, {}, [], "NaN", "Infinity"];
  for (const value of invalid) {
    const checked = validateExpectedVersion(value);
    assert.equal(checked.ok, false, "policy rejects " + String(value));
    assert.equal(checked.code, "mission_version_invalid");
  }
  for (const value of [1, 2, 100]) assert.deepEqual(validateExpectedVersion(value), { ok: true, version: value });
  assert.equal(validateExpectedVersion("1").ok, false, "string 1 is not coerced");

  const h = await setup();
  try {
    const record = await createMission(h.store);
    const before = snapshot(h.db);
    for (const value of invalid) {
      const saved = await h.store.save(record, value);
      assert.equal(saved.ok, false, "save " + String(value));
      assert.equal(saved.code, "mission_version_invalid", "save code " + String(value));
      const moved = await h.store.transition({ ...record, status: "running" }, value, { type: "execute", actor: "test", reason: "strict_version" });
      assert.equal(moved.ok, false, "transition " + String(value));
      assert.equal(moved.code, "mission_version_invalid", "transition code " + String(value));
    }
    assert.deepEqual(snapshot(h.db), before, "repository version attacks changed nothing");

    // Gateway: malformed fencingVersion values on /tasks/:id/complete must not complete or advance.
    const moved = await h.store.transition({ ...record, status: "running" }, 1, { type: "execute", actor: "fixture", reason: "running_fixture" });
    assert.equal(moved.ok, true);
    const run = await h.startWorker("tsk_m191_versions");
    const beforeGateway = snapshot(h.db);
    const base = {
      outcome: "completed", evidence: PROBE_EVIDENCE, leaseToken: run.leaseToken, receipt: run.receipt,
      idempotencyKey: run.idempotencyKey, attemptNo: run.attemptNo, fencingVersion: run.fencingVersion
    };
    for (const value of ["", "1", "1.0", " 1 ", true, null, -1, 1.5, "NaN", "Infinity", {}]) {
      const response = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${run.taskId}/complete`, { ...base, fencingVersion: value });
      assert.ok(response.status >= 400, "gateway rejects fencingVersion " + String(value) + " " + JSON.stringify(response.body));
    }
    assert.deepEqual(snapshot(h.db), beforeGateway, "gateway version attacks changed nothing");

    // Direct engine: a stale mission version cannot be completed; strict policy rejects non-string actor too.
    const stale = await h.engine.attachExternalOutcome({ missionId: MISSION_ID, taskId: "delivery", evidence: [JSON.stringify(PROBE_EVIDENCE)], by: "test" });
    assert.equal(stale.ok, true, "legitimate completion from running succeeds");
    assert.equal(stale.missionStatus, "completed");
    const replay = await h.store.transition({ ...(await h.store.get(MISSION_ID)).record, status: "running" }, 1, { type: "execute", actor: "stale-worker", reason: "stale" });
    assert.equal(replay.ok, false);
    assert.equal(replay.code, "mission_not_active");
    assert.equal(missionRow(h.db).status, "completed");
  } finally { await h.close(); }
});

test("M191-11/12 completion event failure rolls back atomically, retry is deterministic and emits exactly one completion event", async () => {
  const h = await setup();
  try {
    const record = await createMission(h.store);
    const running = await h.store.transition({ ...record, status: "running" }, 1, { type: "execute", actor: "fixture", reason: "running_fixture" });
    assert.equal(running.ok, true);
    const before = snapshot(h.db);
    // Failure injection on the real mission-events table: the completion event insert aborts.
    h.db.exec("CREATE TRIGGER m191_inject_event_failure BEFORE INSERT ON habitat_ax_mission_events WHEN NEW.type = 'mission.completed' BEGIN SELECT RAISE(ABORT, 'mission_event_injected_failure'); END");
    const failed = await h.engine.attachExternalOutcome({ missionId: MISSION_ID, taskId: "delivery", evidence: [JSON.stringify(PROBE_EVIDENCE)], by: "test" });
    assert.equal(failed.ok, false, JSON.stringify(failed));
    assert.equal(failed.code, "mission_completion_event_not_durable");
    assert.equal(failed.statePersisted, false);
    const afterFailure = snapshot(h.db);
    assert.equal(afterFailure.mission.status, "running", "mission status rolled back");
    assert.equal(afterFailure.mission.version, before.mission.version, "mission version rolled back");
    assert.equal(afterFailure.record.tasks[0].status, "pending", "task state rolled back");
    assert.deepEqual(afterFailure.record.tasks[0].evidence, before.record.tasks[0].evidence, "task evidence rolled back");
    assert.equal(afterFailure.events.length, before.events.length, "no partial event");
    const pending = h.db.prepare("SELECT transition_type, consumed_at FROM habitat_ax_mission_transitions WHERE mission_id = ? AND expected_version = ?").get(MISSION_ID, before.mission.version);
    assert.ok(pending, "ledger row exists pending for deterministic retry");
    assert.equal(pending.consumed_at, null, "failed transition did not consume its authorization");

    // The failure is never reported as success and the mission is not represented as completed.
    const detailBeforeRetry = await h.request(h.tokens.missionsRead, "GET", `/ax/v1/missions/${MISSION_ID}`);
    assert.equal(detailBeforeRetry.status, 200);
    assert.equal(detailBeforeRetry.body.mission?.status ?? detailBeforeRetry.body.status, "running");

    h.db.exec("DROP TRIGGER m191_inject_event_failure");
    const retried = await h.engine.attachExternalOutcome({ missionId: MISSION_ID, taskId: "delivery", evidence: [JSON.stringify(PROBE_EVIDENCE)], by: "test" });
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.missionStatus, "completed");
    assert.equal(retried.completionEventDurable, true);
    const eventsAfter = missionEvents(h.db);
    assert.equal(eventsAfter.filter(event => event.type === "mission.completed").length, 1, "exactly one completion event");
    assert.equal(eventsAfter.filter(event => event.type === "task.external_verified").length, 1, "exactly one task event");
    const consumed = h.db.prepare("SELECT consumed_version FROM habitat_ax_mission_transitions WHERE mission_id = ? AND expected_version = ?").get(MISSION_ID, before.mission.version);
    assert.equal(consumed.consumed_version, before.mission.version + 1);

    // Duplicate delivery/retry is a read-only replay and cannot duplicate events or bump version.
    const afterSuccess = snapshot(h.db);
    const duplicate = await h.engine.attachExternalOutcome({ missionId: MISSION_ID, taskId: "delivery", evidence: [JSON.stringify(PROBE_EVIDENCE)], by: "retry" });
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.replay, true);
    assert.deepEqual(snapshot(h.db), afterSuccess, "duplicate completion leaves state and events unchanged");
  } finally { await h.close(); }
});

test("M191-13 concurrent transitions with the same expected version yield one winner and one truthful refusal", async () => {
  const h = await setup();
  try {
    const record = await createMission(h.store);
    const running = await h.store.transition({ ...record, status: "running" }, 1, { type: "execute", actor: "fixture", reason: "running_fixture" });
    assert.equal(running.ok, true);
    const current = (await h.store.get(MISSION_ID)).record;
    const [first, second] = await Promise.all([
      h.store.transition({ ...current, status: "completed" }, 2, {
        type: "execute", actor: "racer-a", reason: "race_complete", evidence: { racer: "a" },
        event: { type: "mission.completed", payload: { racer: "a" } }
      }),
      h.store.transition({ ...current, status: "failed" }, 2, {
        type: "execute", actor: "racer-b", reason: "race_fail", evidence: { racer: "b" }
      })
    ]);
    const successes = [first, second].filter(item => item.ok === true);
    const refused = [first, second].filter(item => item.ok === false);
    assert.equal(successes.length, 1, JSON.stringify([first, second]));
    assert.equal(refused.length, 1, JSON.stringify([first, second]));
    assert.equal(refused[0].statePersisted, undefined);
    const row = missionRow(h.db);
    assert.equal(row.version, 3, "one transition only");
    assert.equal(["completed", "failed"].includes(row.status), true);
    const ledger = h.db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_mission_transitions WHERE mission_id = ? AND expected_version = 2").get(MISSION_ID);
    assert.equal(ledger.n, 1, "one ledger row for the contested version");
    const events = missionEvents(h.db);
    assert.equal(events.filter(event => event.type === "mission.completed").length, row.status === "completed" ? 1 : 0);
  } finally { await h.close(); }
});

test("M191-14/15 stale worker and stale delivery cannot transition or advance a blocked mission; owner recovery is not an ordinary path", async () => {
  const h = await setup();
  try {
    const record = await createMission(h.store);
    const running = await h.store.transition({ ...record, status: "running" }, 1, { type: "execute", actor: "fixture", reason: "running_fixture" });
    assert.equal(running.ok, true);
    const run = await h.startWorker("tsk_m191_stale");
    const blocked = await h.store.transition({ ...(await h.store.get(MISSION_ID)).record, status: "blocked" }, 2, { type: "execute", actor: "fixture", reason: "blocked_fixture" });
    assert.equal(blocked.ok, true);
    const before = snapshot(h.db);

    // Stale worker completion through the gateway.
    const complete = await h.request(h.tokens.write, "POST", `/ax/v1/tasks/${run.taskId}/complete`, {
      outcome: "completed", evidence: PROBE_EVIDENCE, leaseToken: run.leaseToken, fencingVersion: run.fencingVersion,
      receipt: run.receipt, idempotencyKey: run.idempotencyKey, attemptNo: run.attemptNo
    });
    assert.equal(complete.status, 409, JSON.stringify(complete.body));
    assert.equal(complete.body.code, "mission_not_active");
    assert.deepEqual(snapshot(h.db), before, "stale worker complete changed nothing");

    // Stale delivery advancement through the runtime.
    seedTask(h.db, { deliveryId: "tsk_m191_stale_delivery", missionId: MISSION_ID, kind: "bridge.probe", directive: "bridge.probe", state: "completed" });
    const deliveryBefore = snapshot(h.db);
    const advanced = await h.runtime.recordDeliveryOutcome({ missionId: MISSION_ID, taskId: "delivery", deliveryId: "tsk_m191_stale_delivery", evidence: [JSON.stringify(PROBE_EVIDENCE)] });
    assert.equal(advanced.ok, false, JSON.stringify(advanced));
    assert.equal(advanced.code, "mission_not_active");
    assert.deepEqual(snapshot(h.db), deliveryBefore, "stale delivery changed nothing");

    // No owner-recovery transition type is implemented. Every attempted owner bypass is refused.
    const attempts = [
      { type: "owner_recovery", actor: "owner", authority: { kind: "owner_attestation", verified: true, actor: "owner" }, reason: "owner_recovery", evidence: { owner: true } },
      { type: "execute", actor: "owner", authority: { kind: "owner_attestation", verified: true, actor: "owner" }, reason: "owner_execute", evidence: { owner: true } },
      { type: "owner_approval", actor: "owner", authority: { kind: "owner_attestation", verified: true, actor: "owner" }, reason: "owner_approval", evidence: { owner: true } }
    ];
    for (const options of attempts) {
      const tryRecover = await h.store.transition({ ...(await h.store.get(MISSION_ID)).record, status: "running" }, 3, options);
      assert.equal(tryRecover.ok, false, JSON.stringify(tryRecover));
      assert.equal(["mission_transition_type_invalid", "mission_transition_not_allowed", "mission_not_active"].includes(tryRecover.code), true, JSON.stringify(tryRecover));
    }
    assert.deepEqual(snapshot(h.db), deliveryBefore, "owner recovery refusals changed nothing");
  } finally { await h.close(); }
});

test("M191-16 missing mission and malformed transition requests fail closed without mutation", async () => {
  const h = await setup();
  try {
    const missingSave = await h.store.save({ id: "msn_missing", project: "habitat", status: "planned", version: 1 }, 1);
    assert.equal(missingSave.ok, false);
    assert.equal(missingSave.code, "mission_missing");
    const missingTransition = await h.store.transition({ id: "msn_missing", project: "habitat", status: "completed", version: 1 }, 1, {
      type: "execute", actor: "test", reason: "missing", evidence: { proof: true }, event: { type: "mission.completed", payload: {} }
    });
    assert.equal(missingTransition.ok, false);
    assert.equal(missingTransition.code, "mission_missing");

    const record = await createMission(h.store);
    const before = snapshot(h.db);
    const malformed = [
      await h.store.transition(record, 1, {}),
      await h.store.transition(record, 1, { type: "execute", actor: "", reason: "no_actor" }),
      await h.store.transition(record, 1, { type: "execute", actor: "   ", reason: "blank_actor" }),
      await h.store.transition(record, 1, { type: "explode", actor: "test", reason: "bad_type" }),
      await h.store.transition(record, 1, { type: "execute", actor: "test", reason: "" }),
      await h.store.transition({ ...record, status: "completed" }, 1, { type: "execute", actor: "test", reason: "missing_completion_event" }),
      await h.store.transition(record, 1, { type: "execute", actor: "test", reason: "bad_event", event: { type: "", payload: {} } })
    ];
    for (const result of malformed) assert.equal(result.ok, false, JSON.stringify(result));
    assert.deepEqual(snapshot(h.db), before, "malformed requests changed nothing");

    const res = await h.request(h.tokens.missionsRead, "GET", "/ax/v1/missions/msn_missing");
    assert.equal(res.status, 404);
  } finally { await h.close(); }
});

test("M191-17 legitimate authorized transitions still succeed through the same boundary", async () => {
  const h = await setup();
  try {
    const record = await createMission(h.store);
    const running = await h.store.transition({ ...record, status: "running" }, 1, { type: "execute", actor: "mission-engine", reason: "start" });
    assert.equal(running.ok, true, JSON.stringify(running));
    assert.equal(running.version, 2);
    const metadata = await h.store.save({ ...running.record, objective: "Mission 191 transition boundary (updated)" }, 2);
    assert.equal(metadata.ok, true, JSON.stringify(metadata));
    assert.equal(metadata.version, 3);
    assert.equal(metadata.record.status, "running");
    const completed = await h.store.transition({ ...metadata.record, status: "completed" }, 3, {
      type: "external_outcome", actor: "mission-engine", reason: "verified_delivery", evidence: { proof: true },
      event: { type: "task.external_verified", payload: { taskId: "delivery" } },
      extraEvent: { type: "mission.completed", payload: { tasks: 1 } }
    });
    assert.equal(completed.ok, true, JSON.stringify(completed));
    assert.equal(completed.version, 4);
    const events = missionEvents(h.db).map(event => event.type);
    assert.deepEqual(events, ["task.external_verified", "mission.completed"]);
    const terminal = await h.store.transition({ ...completed.record, status: "planned" }, 4, { type: "execute", actor: "attacker", reason: "reactivate" });
    assert.equal(terminal.ok, false);
    assert.equal(terminal.code, "mission_not_active");

    // Bounded failed -> running repair is the only non-execute ordinary repair, and blocked is still refused.
    await createMission(h.store, { id: "msn_m191_repair", tasks: [] });
    const r1 = await h.store.transition({ ...(await h.store.get("msn_m191_repair")).record, status: "failed" }, 1, { type: "execute", actor: "fixture", reason: "fail_fixture" });
    assert.equal(r1.ok, true, JSON.stringify(r1));
    const repair = await h.store.transition({ ...r1.record, status: "running" }, 2, { type: "repair", actor: "mission-pipeline", reason: "bounded_repair", evidence: { attempt: 1 } });
    assert.equal(repair.ok, true, JSON.stringify(repair));

    // Owner approval is a distinct transition requiring a pending approval, a consumed nonce and
    // verified owner attestation authority.
    const ownerNonce = "a".repeat(24);
    const ownerApproval = {
      id: "apr_1", taskId: null, status: "pending", decision: null, action: "deploy release 9.0.0",
      target: "production", params: { region: "iad" }, fingerprint: "fp_owner",
      expiresAt: "2026-12-16T12:10:00.000Z"
    };
    const ownerCreate = await h.store.create({
      id: "msn_m191_owner", project: "habitat", objective: "Owner approval probe", status: "approval_required", version: 1,
      createdAt: AT, updatedAt: AT, acceptanceCriteria: [{ statement: "owner approval" }], approvals: [ownerApproval], tasks: []
    });
    assert.equal(ownerCreate.created, true, JSON.stringify(ownerCreate));
    const noAuthority = await h.store.transition({ ...(await h.store.get("msn_m191_owner")).record, status: "running" }, 1, {
      type: "owner_approval", actor: "owner", reason: "missing_authority"
    });
    assert.equal(noAuthority.ok, false);
    assert.equal(noAuthority.code, "owner_attestation_required");
    const consumed = await h.store.consumeNonce({
      nonce: ownerNonce, keyId: "k1", missionId: "msn_m191_owner", approvalId: "apr_1", taskId: null,
      decision: "approve", issuedAt: AT, expiresAt: ownerApproval.expiresAt
    });
    assert.equal(consumed.ok, true);
    const currentOwner = (await h.store.get("msn_m191_owner")).record;
    const nextOwner = {
      ...currentOwner, status: "running",
      approvals: [{
        ...ownerApproval, status: "approved", decision: "approved", decidedAt: AT, decidedBy: "owner", grantedAt: AT,
        signed: { v: 1, keyId: "k1", issuedAt: AT, nonce: ownerNonce, mac: "m".repeat(64), statement: "approve" }
      }]
    };
    const approved = await h.store.transition(nextOwner, 1, {
      type: "owner_approval", actor: "owner", reason: "owner_approved",
      authority: { kind: "owner_attestation", verified: true, actor: "owner", keyId: "k1", nonce: ownerNonce, approvalId: "apr_1", statement: "approve" },
      evidence: { approvalId: "apr_1", decision: "approve", nonce: ownerNonce },
      event: { type: "mission.approved", payload: { by: "owner", approvalId: "apr_1", nonce: ownerNonce } }
    });
    assert.equal(approved.ok, true, JSON.stringify(approved));
    assert.equal(approved.record.status, "running");
  } finally { await h.close(); }
});

test("M191-18 direct SQL bypasses are blocked by migration 0042; consumed ledger is immutable; forged-ledger limitation is documented", async () => {
  const h = await setup();
  try {
    const present = h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN (" + MISSION_TRANSITION_TRIGGERS.map(() => "?").join(",") + ")").all(...MISSION_TRANSITION_TRIGGERS).map(row => row.name);
    assert.equal(present.length, MISSION_TRANSITION_TRIGGERS.length, "all 0042 triggers installed by the migration chain");
    const record = await createMission(h.store);
    const before = snapshot(h.db);
    // Direct UPDATE without ledger authorization.
    assert.throws(() => {
      h.db.prepare("UPDATE habitat_ax_missions SET status = 'completed', version = 2, record_json = json_set(record_json, '$.status', 'completed', '$.version', 2) WHERE id = ?").run(MISSION_ID);
    }, /mission_transition_denied/);
    // Direct UPDATE to noncanonical.
    assert.throws(() => {
      h.db.prepare("UPDATE habitat_ax_missions SET status = 'queued', version = 2, record_json = json_set(record_json, '$.status', 'queued', '$.version', 2) WHERE id = ?").run(MISSION_ID);
    }, /mission_status_invalid/);
    // Metadata update with skipped/unchanged version.
    assert.throws(() => {
      h.db.prepare("UPDATE habitat_ax_missions SET record_json = json_set(record_json, '$.objective', 'tampered') WHERE id = ?").run(MISSION_ID);
    }, /mission_version_invalid/);
    assert.deepEqual(snapshot(h.db), before, "direct SQL attacks changed nothing");

    // A legitimate transition consumes the ledger; the consumed row cannot be edited or deleted.
    const completed = await h.store.transition({ ...record, status: "completed" }, 1, {
      type: "execute", actor: "test", reason: "legit_complete", evidence: { proof: true },
      event: { type: "mission.completed", payload: { legit: true } }
    });
    assert.equal(completed.ok, true);
    assert.throws(() => {
      h.db.prepare("UPDATE habitat_ax_mission_transitions SET to_status = 'failed' WHERE mission_id = ?").run(MISSION_ID);
    }, /mission_transition_immutable/);
    assert.throws(() => {
      h.db.prepare("DELETE FROM habitat_ax_mission_transitions WHERE mission_id = ?").run(MISSION_ID);
    }, /mission_transition_audit_immutable/);

    // Documented DB limitation: a principal with arbitrary SQL write access can insert a forged ledger
    // row and bypass application signature verification. SQLite/D1 triggers cannot authenticate callers.
    await createMission(h.store, { id: "msn_m191_forged", tasks: [] });
    h.db.prepare(
      "INSERT INTO habitat_ax_mission_transitions (transition_id, mission_id, from_status, to_status, expected_version, next_version, transition_type, actor, authority_json, reason, evidence_json, event_type, event_payload_json, created_at) " +
      "VALUES ('forged_1', 'msn_m191_forged', 'planned', 'running', 1, 2, 'execute', 'direct-sql-attacker', '{}', 'forged', '{}', NULL, NULL, ?)"
    ).run(AT);
    h.db.prepare("UPDATE habitat_ax_missions SET status = 'running', version = 2, record_json = json_set(record_json, '$.status', 'running', '$.version', 2) WHERE id = 'msn_m191_forged'").run();
    assert.equal(missionRow(h.db, "msn_m191_forged").status, "running", "forged ledger limitation is real and documented");
  } finally { await h.close(); }
});

test.after(() => { globalThis.fetch = REAL_FETCH; });
