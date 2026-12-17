import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { createMissionRepository, OWNER_TRANSITION_CLAIM_STALE_MS } from "../d1-mission-repository.mjs";
import { createMissionEngine } from "../ax-mission-engine.mjs";
import { createMissionRuntime, validateMissionOwnerVerifierConfiguration } from "../ax-mission-runtime.mjs";
import { createMissionService } from "../mission-runtime.mjs";
import { createWorkforceRuntime } from "../ax-workforce-runtime.mjs";
import { createWorkforceRepository } from "../d1-workforce-repository.mjs";
import { createWorkforceV1Repository } from "../d1-workforce-v1-repository.mjs";
import { createOwnerAttestation, validateOwnerVerifier } from "../ax-owner-attestation.mjs";
import { approvalSigningFields } from "../ax-mission-policy.mjs";
import { registerUniversalCommandRoutes } from "../command-routes.mjs";
import { registerAxGateway, issueClientToken } from "../ax-gateway.mjs";
import { createGatewayRepository } from "../d1-gateway-repository.mjs";
import { runningControls } from "./helpers/running-controls.mjs";
import { withMissionMetadataGuardSuspended } from "./helpers/mission-transition-fixture.mjs";

const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const AT = new Date(NOW).toISOString();
const quiet = { log() {}, warn() {}, error() {} };
const OWNER_SECRET = "m197-owner-attestation-secret-0123456789";
const OWNER_DEVICE = { deviceId: "owner-1", token: "m197-owner-device-token" };
const ALL_MIGRATIONS = readdirSync(new URL("../migrations/", import.meta.url))
  .filter((name) => name.endsWith(".sql")).sort();
const MIGRATION_0044 = readFileSync(new URL("../migrations/0044_ax_approval_recovery_event_integrity.sql", import.meta.url), "utf8");

function execQuery(db, sql, params = []) {
  const statement = db.prepare(String(sql));
  const text = String(sql).trim().toUpperCase();
  if (text.startsWith("SELECT") || text.includes("RETURNING")) return statement.all(...params);
  statement.run(...params);
  return [];
}

function makeDb(names = ALL_MIGRATIONS) {
  const db = new DatabaseSync(":memory:");
  for (const name of names) db.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  return db;
}

function approvalTask(id = "delivery", action = "deploy release 9.7.0") {
  return {
    id, title: action, action, target: "production", params: { region: "iad", replicas: 2 },
    status: "pending", criteria: [0], dependsOn: [], approvalRequired: true, external: false,
    evidence: [], verificationEvidence: []
  };
}

function approvalRecord(id = "apr_m197", taskId = "delivery", overrides = {}) {
  return {
    id, taskId, status: "pending", action: "deploy release 9.7.0", target: "production",
    params: { region: "iad", replicas: 2 }, expiresAt: new Date(NOW + 10 * 60_000).toISOString(),
    ...overrides
  };
}

function missionRecord(id, status = "planned", { approvals = [], tasks = undefined } = {}) {
  return {
    id, project: "habitat", objective: "Mission 197 approval recovery probe", status, version: 1,
    createdAt: AT, updatedAt: AT, approvals,
    acceptanceCriteria: [{ statement: "The invariant holds." }],
    tasks: tasks || [approvalTask()]
  };
}

function snapshot(db, id) {
  const has = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(name));
  const row = db.prepare("SELECT status, version, record_json FROM habitat_ax_missions WHERE id = ?").get(id) || null;
  return {
    row,
    record: row ? JSON.parse(row.record_json) : null,
    events: db.prepare("SELECT type, payload_json FROM habitat_ax_mission_events WHERE mission_id = ? ORDER BY seq").all(id)
      .map((event) => ({ type: event.type, payload: JSON.parse(event.payload_json) })),
    ledger: has("habitat_ax_mission_transitions")
      ? db.prepare("SELECT transition_id, transition_type, expected_version, consumed_at, consumed_version, event_payload_json FROM habitat_ax_mission_transitions WHERE mission_id = ? ORDER BY expected_version").all(id)
      : [],
    nonces: db.prepare("SELECT nonce, approval_id, status, decision FROM habitat_ax_approval_nonces WHERE mission_id = ? ORDER BY nonce").all(id),
    outbox: has("habitat_ax_mission_intake_outbox")
      ? db.prepare("SELECT operation_id, mission_id, event_type, payload_json, payload_digest, state FROM habitat_ax_mission_intake_outbox WHERE mission_id = ?").all(id)
        .map((item) => ({ ...item, payload: JSON.parse(item.payload_json) }))
      : []
  };
}

function setupEngine(db, { query = null, now = () => AT, ownerVerifier = null } = {}) {
  const q = query || (async (sql, params = []) => execQuery(db, sql, params));
  const store = createMissionRepository({ query: q, now });
  const verifier = ownerVerifier || createOwnerAttestation({ secret: OWNER_SECRET, now: () => NOW });
  const workforce = { assign: async () => ({ ok: false }), agents: () => [], agent: () => null };
  const engine = createMissionEngine({
    controls: runningControls(), store, workforce, ownerVerifier: verifier,
    verifyOwnerDevice: async (deviceId, token) => deviceId === OWNER_DEVICE.deviceId && token === OWNER_DEVICE.token,
    ownerDeviceIds: [OWNER_DEVICE.deviceId], now, log: quiet
  });
  return { query: q, store, engine, ownerVerifier: verifier };
}

const sign = (ownerVerifier, mission, approval, decision) => ownerVerifier.sign(
  approvalSigningFields({ mission, approval, decision, owner: "owner" })
).attestation;

async function createWithApproval(store, id, status = "approval_required", approval = approvalRecord("apr_" + id)) {
  const record = missionRecord(id, status, { approvals: [approval] });
  const created = await store.create(record);
  assert.equal(created.created, true, JSON.stringify(created));
  return { record, approval };
}

function makeApp() {
  const routes = new Map();
  const compile = (pattern) => {
    const names = [];
    const regex = new RegExp("^" + pattern.replace(/:[A-Za-z0-9_]+/g, (match) => {
      names.push(match.slice(1));
      return "([^/]+)";
    }) + "$");
    return { regex, names };
  };
  return {
    routes,
    get(pattern, ...handlers) { routes.set("GET " + pattern, { ...compile(pattern), handlers }); },
    post(pattern, ...handlers) { routes.set("POST " + pattern, { ...compile(pattern), handlers }); }
  };
}

async function invoke(app, method, path, { headers = {}, body = null, params = {}, query = {} } = {}) {
  const url = new URL(path, "http://127.0.0.1");
  let entry = null;
  let match = null;
  for (const [key, candidate] of app.routes) {
    if (key.split(" ")[0] !== method) continue;
    const found = candidate.regex.exec(url.pathname);
    if (found) { entry = candidate; match = found; break; }
  }
  assert.ok(entry, "registered route: " + method + " " + path);
  const routeParams = { ...params };
  entry.names.forEach((name, index) => { routeParams[name] = decodeURIComponent(match[index + 1]); });
  const req = {
    method, path: url.pathname, originalUrl: path, headers: { ...headers }, params: routeParams,
    query: { ...Object.fromEntries(url.searchParams.entries()), ...query }, body, ip: "127.0.0.1"
  };
  const res = {
    statusCode: 200, body: null, headers: {},
    status(code) { this.statusCode = code; return this; },
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; return this; },
    json(payload) { this.body = payload; return this; }
  };
  let index = 0;
  const next = async () => {
    if (index >= entry.handlers.length) return;
    const handler = entry.handlers[index];
    index += 1;
    return handler(req, res, next);
  };
  await next();
  return res;
}

// ---------------------------------------------------------------------------------------------
// M196-NEW-01: crash recovery at every transaction boundary.
// ---------------------------------------------------------------------------------------------

test("M197-NEW-01 crash boundaries recover atomically, fence stale callers, and never release an uncertain nonce", async () => {
  const boundaries = [
    {
      name: "before nonce consumption",
      hook: (sql) => /^\s*INSERT\s+INTO\s+habitat_ax_approval_nonces/i.test(sql) ? "before" : null,
      expect: { nonce: 0, ledger: 0, events: 0 }
    },
    {
      name: "after nonce reservation",
      hook: (sql) => /^\s*INSERT\s+INTO\s+habitat_ax_approval_nonces/i.test(sql) ? "after" : null,
      expect: { nonce: 1, ledger: 0, events: 0 }
    },
    {
      name: "before ledger insertion",
      hook: (sql) => /^\s*INSERT\s+INTO\s+habitat_ax_mission_transitions/i.test(sql) ? "before" : null,
      expect: { nonce: 1, ledger: 0, events: 0 }
    },
    {
      name: "after ledger insertion",
      hook: (sql) => /^\s*INSERT\s+INTO\s+habitat_ax_mission_transitions/i.test(sql) ? "after" : null,
      expect: { nonce: 1, ledger: 1, events: 0 }
    }
  ];

  for (const boundary of boundaries) {
    const db = makeDb();
    try {
      let armed = true;
      const query = async (sql, params = []) => {
        const action = armed ? boundary.hook(String(sql)) : null;
        if (action === "before") throw new Error("m197_injected_" + boundary.name);
        const rows = execQuery(db, sql, params);
        if (action === "after") throw new Error("m197_injected_" + boundary.name);
        return rows;
      };
      const { store, engine, ownerVerifier } = setupEngine(db, { query });
      const { record, approval } = await createWithApproval(store, "msn_m197_" + boundary.name.replace(/\W+/g, "_"));
      const sig = sign(ownerVerifier, record, approval, "approve");
      const failed = await engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
        attestation: sig, reason: "crash boundary"
      });
      if (failed.ok === true) {
        // The repository proved the exact same operation from durable nonce state and resumed it.
        assert.equal(boundary.name, "after nonce reservation", boundary.name);
        assert.equal(failed.recovered, undefined, boundary.name);
      } else {
        const afterFailure = snapshot(db, record.id);
        assert.equal(afterFailure.row.status, "approval_required", boundary.name);
        assert.equal(afterFailure.row.version, 1, boundary.name);
        assert.equal(afterFailure.events.length, boundary.expect.events, boundary.name);
        assert.equal(afterFailure.ledger.length, boundary.expect.ledger, boundary.name);
        assert.equal(afterFailure.nonces.length, boundary.expect.nonce, boundary.name);
        if (boundary.expect.ledger === 1) assert.equal(afterFailure.ledger[0].consumed_at, null, boundary.name);

        // Simulate a fresh process: a new verifier instance has an empty in-process replay cache.
        armed = false;
        const restarted = setupEngine(db);
        const retried = await restarted.engine.approve({
          missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
          attestation: sig, reason: "retry after crash"
        });
        assert.equal(retried.ok, true, boundary.name + " retry: " + JSON.stringify(retried));
      }
      const final = snapshot(db, record.id);
      assert.equal(final.row.status, "running", boundary.name);
      assert.equal(final.row.version, 2, boundary.name);
      assert.equal(final.events.filter((event) => event.type === "mission.approved").length, 1, boundary.name);
      assert.equal(final.ledger.length, 1, boundary.name);
      assert.notEqual(final.ledger[0].consumed_at, null, boundary.name);
      assert.equal(final.nonces.length, 1, boundary.name);
      assert.equal(final.nonces[0].status, "consumed", boundary.name);
      armed = false;
      const replay = await setupEngine(db).engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
        attestation: sig, reason: "replay after committed outcome"
      });
      assert.equal(replay.ok, true, boundary.name + " replay: " + JSON.stringify(replay));
      assert.equal(replay.replay, true, boundary.name);
      assert.equal(replay.recovered, true, boundary.name);
      assert.equal(replay.alreadyDecided, true, boundary.name);
      assert.equal(replay.status, "running", boundary.name);
      assert.deepEqual(snapshot(db, record.id), final, boundary.name);
    } finally {
      db.close();
    }
  }

  // Before mission update: a caught failure cleans the pending claim and releases the proven-rollback nonce.
  {
    const db = makeDb();
    try {
      let armed = true;
      const query = async (sql, params = []) => {
        if (armed && /^\s*UPDATE\s+habitat_ax_missions/i.test(String(sql))) throw new Error("m197_update_before_apply");
        return execQuery(db, sql, params);
      };
      const { store, engine, ownerVerifier } = setupEngine(db, { query });
      const { record, approval } = await createWithApproval(store, "msn_m197_before_update");
      const sig = sign(ownerVerifier, record, approval, "approve");
      const failed = await engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
        attestation: sig, reason: "before mission update"
      });
      assert.equal(failed.ok, false);
      const state = snapshot(db, record.id);
      assert.equal(state.row.status, "approval_required");
      assert.equal(state.events.length, 0);
      assert.equal(state.ledger.length, 0);
      assert.equal(state.nonces.length, 0);
      armed = false;
      const retry = await engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
        attestation: sign(ownerVerifier, record, approval, "approve"), reason: "fresh signature retry"
      });
      assert.equal(retry.ok, true, JSON.stringify(retry));
      assert.equal(snapshot(db, record.id).row.status, "running");
    } finally {
      db.close();
    }
  }

  // Hard crash after ledger insertion: cleanup itself fails, so the pending claim and consumed nonce remain.
  // The same operation resumes; a competing operation is fenced until the stale window, then replaces it.
  {
    const db = makeDb();
    try {
      let clock = NOW;
      let armed = true;
      const query = async (sql, params = []) => {
        const text = String(sql);
        if (armed && /^\s*UPDATE\s+habitat_ax_missions/i.test(text)) throw new Error("m197_hard_crash_update");
        if (armed && /^\s*DELETE\s+FROM\s+habitat_ax_mission_transitions/i.test(text)) throw new Error("m197_hard_crash_cleanup");
        return execQuery(db, sql, params);
      };
      const { store, engine, ownerVerifier } = setupEngine(db, { query, now: () => new Date(clock).toISOString() });
      const { record, approval } = await createWithApproval(store, "msn_m197_hard_crash");
      const sig = sign(ownerVerifier, record, approval, "approve");
      const failed = await engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
        attestation: sig, reason: "hard crash"
      });
      assert.equal(failed.ok, false);
      assert.equal(failed.code, "approval_outcome_uncertain");
      assert.equal(failed.uncertain, true);
      const crashed = snapshot(db, record.id);
      assert.equal(crashed.row.status, "approval_required");
      assert.equal(crashed.ledger.length, 1);
      assert.equal(crashed.ledger[0].consumed_at, null);
      assert.equal(crashed.nonces.length, 1);
      assert.equal(crashed.nonces[0].status, "consumed");

      // A different operation immediately is fenced out; the old nonce stays consumed.
      armed = false;
      const competing = await engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
        attestation: sign(ownerVerifier, record, approval, "approve"), reason: "competing operation"
      });
      assert.equal(competing.ok, false);
      assert.equal(competing.code, "mission_transition_conflict");
      const fenced = snapshot(db, record.id);
      assert.equal(fenced.row.status, "approval_required");
      assert.equal(fenced.ledger.length, 1);
      assert.equal(fenced.nonces.filter((item) => item.status === "consumed").length, 1);

      // Same operation resumes its exact pending claim in a fresh process.
      const restarted = setupEngine(db, { now: () => new Date(clock).toISOString() });
      const resumed = await restarted.engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
        attestation: sig, reason: "same operation resume"
      });
      assert.equal(resumed.ok, true, JSON.stringify(resumed));
      const committed = snapshot(db, record.id);
      assert.equal(committed.row.status, "running");
      assert.equal(committed.events.filter((event) => event.type === "mission.approved").length, 1);
      assert.equal(committed.ledger.length, 1);
      assert.notEqual(committed.ledger[0].consumed_at, null);
      assert.equal(committed.nonces.length, 1);
      assert.equal(committed.nonces[0].status, "consumed");
    } finally {
      db.close();
    }
  }

  // Stale-window replacement: after the claim is stale, a different operation replaces it and commits once.
  {
    const db = makeDb();
    try {
      let clock = NOW;
      let armed = true;
      const query = async (sql, params = []) => {
        const text = String(sql);
        if (armed && /^\s*UPDATE\s+habitat_ax_missions/i.test(text)) throw new Error("m197_stale_update");
        if (armed && /^\s*DELETE\s+FROM\s+habitat_ax_mission_transitions/i.test(text)) throw new Error("m197_stale_cleanup");
        return execQuery(db, sql, params);
      };
      const { store, engine, ownerVerifier } = setupEngine(db, { query, now: () => new Date(clock).toISOString() });
      const { record, approval } = await createWithApproval(store, "msn_m197_stale_claim");
      const oldSig = sign(ownerVerifier, record, approval, "approve");
      const failed = await engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
        attestation: oldSig, reason: "stale claim"
      });
      assert.equal(failed.code, "approval_outcome_uncertain");
      armed = false;
      clock += OWNER_TRANSITION_CLAIM_STALE_MS + 1_000;
      const freshSig = sign(ownerVerifier, record, approval, "approve");
      const replaced = await engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
        attestation: freshSig, reason: "stale replacement"
      });
      assert.equal(replaced.ok, true, JSON.stringify(replaced));
      const final = snapshot(db, record.id);
      assert.equal(final.row.status, "running");
      assert.equal(final.events.filter((event) => event.type === "mission.approved").length, 1);
      assert.equal(final.events[0].payload.nonce, freshSig.nonce);
      assert.equal(final.ledger.length, 1);
      assert.notEqual(final.ledger[0].consumed_at, null);
      assert.equal(final.nonces.find((item) => item.nonce === oldSig.nonce).status, "consumed");
      assert.equal(final.nonces.find((item) => item.nonce === freshSig.nonce).status, "consumed");
    } finally {
      db.close();
    }
  }

  // After mission update / during commit / after commit before response: the statement committed.
  {
    const db = makeDb();
    try {
      let armed = true;
      const query = async (sql, params = []) => {
        const text = String(sql);
        if (armed && /^\s*UPDATE\s+habitat_ax_missions/i.test(text)) {
          execQuery(db, sql, params);
          throw new Error("m197_transport_lost_after_commit");
        }
        return execQuery(db, sql, params);
      };
      const { store, engine, ownerVerifier } = setupEngine(db, { query });
      const { record, approval } = await createWithApproval(store, "msn_m197_after_commit");
      const sig = sign(ownerVerifier, record, approval, "approve");
      const result = await engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
        attestation: sig, reason: "commit then transport loss"
      });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.recovered, true);
      const state = snapshot(db, record.id);
      assert.equal(state.row.status, "running");
      assert.equal(state.events.filter((event) => event.type === "mission.approved").length, 1);
      assert.equal(state.ledger.length, 1);
      assert.notEqual(state.ledger[0].consumed_at, null);
      assert.equal(state.nonces.length, 1);
      assert.equal(state.nonces[0].status, "consumed");
    } finally {
      db.close();
    }
  }

  // During readback after commit: the outcome is uncertain, the nonce stays spent, and reconciliation proves it.
  {
    const db = makeDb();
    try {
      let armed = true;
      const query = async (sql, params = []) => {
        const text = String(sql);
        if (armed && /^\s*UPDATE\s+habitat_ax_missions/i.test(text)) {
          execQuery(db, sql, params);
          throw new Error("m197_commit_then_readback_lost");
        }
        if (armed && /^\s*SELECT\s+seq,\s*type,\s*payload_json\s+FROM\s+habitat_ax_mission_events/i.test(text)) {
          throw new Error("m197_readback_unavailable");
        }
        return execQuery(db, sql, params);
      };
      const { store, engine, ownerVerifier } = setupEngine(db, { query });
      const { record, approval } = await createWithApproval(store, "msn_m197_readback");
      const sig = sign(ownerVerifier, record, approval, "approve");
      const result = await engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
        attestation: sig, reason: "readback lost"
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, "approval_outcome_uncertain");
      assert.equal(result.uncertain, true);
      assert.ok(result.operationId);
      const committed = snapshot(db, record.id);
      assert.equal(committed.row.status, "running");
      assert.equal(committed.events.filter((event) => event.type === "mission.approved").length, 1);
      assert.equal(committed.ledger.length, 1);
      assert.equal(committed.nonces.length, 1);
      assert.equal(committed.nonces[0].status, "consumed");
      armed = false;
      const reconciled = await store.reconcileApproval({
        missionId: record.id, approvalId: approval.id, nonce: sig.nonce, decision: "approve"
      });
      assert.equal(reconciled.ok, true);
      assert.equal(reconciled.committed, true);
      assert.equal(reconciled.resolved, true);
      assert.equal(reconciled.nonceStatus, "consumed");
      assert.equal(reconciled.eventDurable, true);
    } finally {
      db.close();
    }
  }

  // Before event insertion: the trigger aborts the whole mission statement; retry succeeds once.
  {
    const db = makeDb();
    try {
      const { store, engine, ownerVerifier } = setupEngine(db);
      const { record, approval } = await createWithApproval(store, "msn_m197_before_event");
      const sig = sign(ownerVerifier, record, approval, "approve");
      db.exec("CREATE TRIGGER m197_event_abort BEFORE INSERT ON habitat_ax_mission_events WHEN NEW.type = 'mission.approved' BEGIN SELECT RAISE(ABORT, 'm197_injected_event_failure'); END");
      const failed = await engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
        attestation: sig, reason: "before event"
      });
      assert.equal(failed.ok, false);
      const state = snapshot(db, record.id);
      assert.equal(state.row.status, "approval_required");
      assert.equal(state.events.length, 0);
      assert.equal(state.ledger.length, 0);
      assert.equal(state.nonces.length, 0);
      db.exec("DROP TRIGGER m197_event_abort");
      const retry = await engine.approve({
        missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
        attestation: sign(ownerVerifier, record, approval, "approve"), reason: "after event failure"
      });
      assert.equal(retry.ok, true, JSON.stringify(retry));
      assert.equal(snapshot(db, record.id).events.filter((event) => event.type === "mission.approved").length, 1);
    } finally {
      db.close();
    }
  }
});

// ---------------------------------------------------------------------------------------------
// M196-NEW-02: production owner-verifier wiring and startup validation.
// ---------------------------------------------------------------------------------------------

test("M197-NEW-02 owner verifier is wired through the production workforce runtime and fails closed", async () => {
  const validVerifier = createOwnerAttestation({ secret: OWNER_SECRET, now: () => NOW });
  assert.equal(validateOwnerVerifier(null).code, "owner_verifier_missing");
  assert.equal(validateOwnerVerifier({}).code, "owner_verifier_invalid");
  assert.equal(validateOwnerVerifier(validVerifier).ok, true);
  assert.equal(validateMissionOwnerVerifierConfiguration({ env: {}, ownerVerifier: null }).ok, true);
  assert.equal(validateMissionOwnerVerifierConfiguration({ env: { HABITAT_MISSIONS_ENABLED: "true" }, ownerVerifier: null }).code, "owner_verifier_missing");
  assert.equal(validateMissionOwnerVerifierConfiguration({ env: { HABITAT_WORKFORCE_ENABLED: "true" }, ownerVerifier: {} }).code, "owner_verifier_invalid");
  assert.equal(validateMissionOwnerVerifierConfiguration({ env: { HABITAT_MISSIONS_ENABLED: "true" }, ownerVerifier: validVerifier }).ok, true);

  const db = makeDb();
  try {
    const query = async (sql, params = []) => execQuery(db, sql, params);
    await createWorkforceRepository({ query, now: () => AT }).initialize();
    await createWorkforceV1Repository({ query, now: () => AT }).initialize();
    const missionStore = createMissionRepository({ query, now: () => AT });
    await missionStore.initialize();
    const env = {
      HABITAT_WORKFORCE_ENABLED: "true",
      CLOUDFLARE_ACCOUNT_ID: "acct",
      HABITAT_D1_DATABASE_ID: "db",
      HABITAT_D1_API_TOKEN: "token"
    };
    const runtime = createWorkforceRuntime({
      env, query, ownerVerifier: validVerifier, controls: runningControls(),
      verifyOwnerDevice: async (deviceId, token) => deviceId === OWNER_DEVICE.deviceId && token === OWNER_DEVICE.token,
      now: () => AT, log: quiet, startHeartbeatOnInitialize: false,
      artifactsDir: ".scratch/m197-test-artifacts"
    });
    const status = await runtime.initialize();
    assert.equal(status.state, "initialized", JSON.stringify(status));
    const service = runtime.missionService();
    assert.ok(service, "mission service was composed by the workforce runtime");
    assert.equal(service.status().ownerVerifierConfigured, true);

    const createMission = async (id, approvals = [approvalRecord("apr_" + id)], tasks = [approvalTask()]) => {
      const record = missionRecord(id, "approval_required", { approvals, tasks });
      const created = await missionStore.create(record);
      assert.equal(created.created, true, JSON.stringify(created));
      return record;
    };

    const validMission = await createMission("msn_m197_wired");
    const validSig = sign(validVerifier, validMission, validMission.approvals[0], "approve");
    const approved = await service.approve({
      missionId: validMission.id, decision: "approve", by: "owner", approvalId: validMission.approvals[0].id,
      attestation: validSig, reason: "wired owner approval"
    });
    assert.equal(approved.ok, true, JSON.stringify(approved));
    assert.equal(approved.status, "running");

    const invalidMission = await createMission("msn_m197_invalid");
    const invalidSig = sign(validVerifier, invalidMission, invalidMission.approvals[0], "approve");
    const invalid = await service.approve({
      missionId: invalidMission.id, decision: "approve", by: "owner", approvalId: invalidMission.approvals[0].id,
      attestation: { ...invalidSig, mac: "0".repeat(64) }, reason: "invalid"
    });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, "owner_attestation_invalid");

    const missing = await service.approve({
      missionId: invalidMission.id, decision: "approve", by: "owner", approvalId: invalidMission.approvals[0].id,
      attestation: null, reason: "missing"
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "owner_attestation_required");

    const expiredApproval = approvalRecord("apr_msn_m197_expired", "delivery", { expiresAt: new Date(NOW - 1_000).toISOString() });
    const expiredMission = await createMission("msn_m197_expired", [expiredApproval]);
    const expiredSig = sign(validVerifier, expiredMission, expiredApproval, "approve");
    const expired = await service.approve({
      missionId: expiredMission.id, decision: "approve", by: "owner", approvalId: expiredApproval.id,
      attestation: expiredSig, reason: "expired"
    });
    assert.equal(expired.ok, false);
    assert.equal(expired.code, "approval_expired");

    const secondApproval = approvalRecord("apr_msn_m197_replay_second", "second");
    const replayMission = await createMission(
      "msn_m197_replay",
      [approvalRecord("apr_msn_m197_replay"), secondApproval],
      [approvalTask(), approvalTask("second", "second action")]
    );
    const replaySig = sign(validVerifier, replayMission, replayMission.approvals[0], "approve");
    const first = await service.approve({
      missionId: replayMission.id, decision: "approve", by: "owner", approvalId: replayMission.approvals[0].id,
      attestation: replaySig, reason: "first decision"
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    const replay = await service.approve({
      missionId: replayMission.id, decision: "approve", by: "owner", approvalId: replayMission.approvals[0].id,
      attestation: replaySig, reason: "replayed decision"
    });
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replay, true);
    assert.equal(replay.recovered, true);
    assert.equal(replay.alreadyDecided, true);
    assert.equal(replay.status, "running");

    // Fallback runtime: valid verifier works; missing verifier fails closed; attached service mismatch is refused.
    const fallbackStore = createMissionRepository({ query, now: () => AT });
    const fallbackWorkforce = { assign: async () => ({ ok: false }), agents: () => [], agent: () => null };
    const fallback = createMissionRuntime({
      env: { HABITAT_MISSIONS_ENABLED: "true", CLOUDFLARE_ACCOUNT_ID: "acct", HABITAT_D1_DATABASE_ID: "db", HABITAT_D1_API_TOKEN: "token" },
      repository: fallbackStore, workforce: fallbackWorkforce, ownerVerifier: validVerifier,
      controls: runningControls(), now: () => AT, log: quiet
    });
    const fallbackStatus = await fallback.initialize();
    assert.equal(fallbackStatus.state, "initialized", JSON.stringify(fallbackStatus));
    assert.equal(fallbackStatus.ownerVerifierConfigured, true);
    const fallbackMission = await createMission("msn_m197_fallback");
    const fallbackSig = sign(validVerifier, fallbackMission, fallbackMission.approvals[0], "approve");
    const fallbackApproved = await fallback.approve({
      missionId: fallbackMission.id, decision: "approve", by: "owner", approvalId: fallbackMission.approvals[0].id,
      attestation: fallbackSig, reason: "fallback approval"
    });
    assert.equal(fallbackApproved.ok, true, JSON.stringify(fallbackApproved));

    const noVerifier = createMissionRuntime({
      env: { HABITAT_MISSIONS_ENABLED: "true", CLOUDFLARE_ACCOUNT_ID: "acct", HABITAT_D1_DATABASE_ID: "db", HABITAT_D1_API_TOKEN: "token" },
      repository: fallbackStore, workforce: fallbackWorkforce, ownerVerifier: null,
      controls: runningControls(), now: () => AT, log: quiet
    });
    const noVerifierStatus = await noVerifier.initialize();
    assert.equal(noVerifierStatus.state, "initialized");
    assert.equal(noVerifierStatus.ownerVerifierConfigured, false);
    const noVerifierMission = await createMission("msn_m197_no_verifier");
    const noVerifierAttempt = await noVerifier.approve({
      missionId: noVerifierMission.id, decision: "approve", by: "owner", approvalId: noVerifierMission.approvals[0].id,
      attestation: sign(validVerifier, noVerifierMission, noVerifierMission.approvals[0], "approve"), reason: "no verifier"
    });
    assert.equal(noVerifierAttempt.ok, false);
    assert.equal(noVerifierAttempt.code, "owner_attestation_not_configured");

    const mismatched = createMissionRuntime({
      env: { HABITAT_MISSIONS_ENABLED: "true", CLOUDFLARE_ACCOUNT_ID: "acct", HABITAT_D1_DATABASE_ID: "db", HABITAT_D1_API_TOKEN: "token" },
      service: {
        engine: { intake: async () => ({ ok: false }), recover: async () => ({ ok: false }), status: async () => ({ total: 0, byStatus: {} }) },
        store: fallbackStore, workforce: fallbackWorkforce, status: () => ({ ownerVerifierConfigured: false })
      },
      ownerVerifier: validVerifier, controls: runningControls(), now: () => AT, log: quiet
    });
    const mismatchedStatus = await mismatched.initialize();
    assert.equal(mismatchedStatus.state, "owner_verifier_not_wired");
    assert.equal(mismatchedStatus.ownerVerifierConfigured, false);

    await assert.rejects(
      () => createMissionService({ workforce: fallbackWorkforce, query, ownerVerifier: {}, now: () => AT, log: quiet }),
      /ownerVerifier must expose verify/
    );
    runtime.shutdown();
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------------------------
// M196-NEW-03: payload-bound intake outbox.
// ---------------------------------------------------------------------------------------------

test("M197-NEW-03 intake outbox binds canonical payloads, rejects conflicts, and verifies durable event equality", async () => {
  const db = makeDb();
  try {
    const { store, engine } = setupEngine(db);
    const specA = {
      project: "habitat", objective: "Mission 197 outbox integrity", acceptanceCriteria: ["Planned event matches mission"],
      tasks: [{ id: "t1", title: "Inspect", requires: ["engineering"], criteria: [0] }]
    };
    const specB = {
      ...specA,
      tasks: [
        { id: "t1", title: "Inspect", requires: ["engineering"], criteria: [0] },
        { id: "t2", title: "Verify", requires: ["testing"], dependsOn: ["t1"], criteria: [0] }
      ]
    };
    const first = await engine.intake(specA, { idempotencyKey: "m197-outbox-key" });
    assert.equal(first.ok, true, JSON.stringify(first));
    const missionId = first.missionId;
    const initial = snapshot(db, missionId);
    assert.equal(initial.outbox.length, 1);
    assert.equal(initial.outbox[0].state, "emitted");
    assert.equal(initial.outbox[0].payload.tasks, 1);
    assert.equal(initial.events.filter((event) => event.type === "mission.planned").length, 1);
    assert.deepEqual(initial.events.find((event) => event.type === "mission.planned").payload, initial.outbox[0].payload);

    const replay = await engine.intake(specA, { idempotencyKey: "m197-outbox-key" });
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replay, true);
    assert.equal(replay.missionId, missionId);
    assert.equal(replay.mission.tasks.length, 1);
    assert.equal(snapshot(db, missionId).events.filter((event) => event.type === "mission.planned").length, 1);

    const conflict = await engine.intake(specB, { idempotencyKey: "m197-outbox-key" });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, "mission_intake_payload_conflict");
    assert.equal(snapshot(db, missionId).row.record_json.includes("\"t2\""), false);

    // A failed first insert leaves the pending outbox row; a changed retry conflicts and the original retry succeeds.
    db.exec("CREATE TRIGGER m197_block_mission_insert BEFORE INSERT ON habitat_ax_missions BEGIN SELECT RAISE(ABORT, 'm197_intake_transport_loss'); END");
    const pendingSpecA = { ...specA, objective: "Mission 197 pending outbox", idempotencyKey: "m197-pending-key" };
    const pendingSpecB = { ...pendingSpecA, tasks: specB.tasks };
    const pendingFirst = await engine.intake(pendingSpecA, { idempotencyKey: "m197-pending-key" });
    assert.equal(pendingFirst.ok, false);
    const pendingId = pendingFirst.missionId || db.prepare("SELECT mission_id FROM habitat_ax_mission_intake_outbox WHERE operation_id LIKE 'intake:%' AND state = 'pending' ORDER BY created_at DESC LIMIT 1").get().mission_id;
    const pendingOutbox = db.prepare("SELECT operation_id, mission_id, payload_json, payload_digest, state FROM habitat_ax_mission_intake_outbox WHERE mission_id = ?").all(pendingId);
    assert.equal(pendingOutbox.length, 1);
    assert.equal(pendingOutbox[0].state, "pending");
    db.exec("DROP TRIGGER m197_block_mission_insert");
    const pendingConflict = await engine.intake(pendingSpecB, { idempotencyKey: "m197-pending-key" });
    assert.equal(pendingConflict.ok, false);
    assert.equal(pendingConflict.code, "mission_intake_payload_conflict");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_missions WHERE id = ?").get(pendingId).n, 0);
    const pendingRetry = await engine.intake(pendingSpecA, { idempotencyKey: "m197-pending-key" });
    assert.equal(pendingRetry.ok, true, JSON.stringify(pendingRetry));
    const pendingFinal = snapshot(db, pendingId);
    assert.equal(pendingFinal.row.status, "planned");
    assert.equal(pendingFinal.record.tasks.length, 1);
    assert.equal(pendingFinal.events.find((event) => event.type === "mission.planned").payload.tasks, 1);
    assert.equal(pendingFinal.outbox[0].state, "emitted");

    // Durable event payload tampering is detected on replay; the caller's requested payload is not returned as stored.
    db.prepare("UPDATE habitat_ax_mission_events SET payload_json = ? WHERE mission_id = ? AND type = 'mission.planned'")
      .run(JSON.stringify({ tasks: 99, milestones: 1, approvals: 0 }), missionId);
    const tampered = await engine.intake(specA, { idempotencyKey: "m197-outbox-key" });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.code, "mission_intake_payload_conflict");
  } finally {
    db.close();
  }
});

test("M197-NEW-03 concurrent intake requests preserve one durable payload and reject a conflicting payload", async () => {
  const db = makeDb();
  try {
    const { engine } = setupEngine(db);
    const specA = {
      project: "habitat", objective: "Mission 197 concurrent outbox", acceptanceCriteria: ["One durable mission"],
      tasks: [{ id: "t1", title: "Inspect", requires: ["engineering"], criteria: [0] }]
    };
    const specB = {
      ...specA,
      tasks: [
        { id: "t1", title: "Inspect", requires: ["engineering"], criteria: [0] },
        { id: "t2", title: "Verify", requires: ["testing"], dependsOn: ["t1"], criteria: [0] }
      ]
    };
    const same = await Promise.all([
      engine.intake(specA, { idempotencyKey: "m197-concurrent-same" }),
      engine.intake(specA, { idempotencyKey: "m197-concurrent-same" })
    ]);
    assert.equal(same.every((result) => result.ok === true), true, JSON.stringify(same));
    assert.equal(same.filter((result) => result.replay === false).length, 1, JSON.stringify(same));
    const sameId = same[0].missionId;
    const sameState = snapshot(db, sameId);
    assert.equal(sameState.events.filter((event) => event.type === "mission.planned").length, 1);
    assert.equal(sameState.outbox.length, 1);
    assert.equal(sameState.outbox[0].state, "emitted");
    assert.equal(sameState.record.tasks.length, 1);

    const different = await Promise.all([
      engine.intake(specA, { idempotencyKey: "m197-concurrent-different" }),
      engine.intake(specB, { idempotencyKey: "m197-concurrent-different" })
    ]);
    assert.equal(different.filter((result) => result.ok === true).length, 1, JSON.stringify(different));
    assert.equal(different.filter((result) => result.code === "mission_intake_payload_conflict").length, 1, JSON.stringify(different));
    const winner = different.find((result) => result.ok === true);
    const differentState = snapshot(db, winner.missionId);
    const planned = differentState.events.find((event) => event.type === "mission.planned");
    assert.equal(planned.payload.tasks, differentState.record.tasks.length);
    assert.equal(planned.payload.tasks, differentState.outbox[0].payload.tasks);
    assert.equal(differentState.outbox.length, 1);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------------------------
// M196-NEW-04: approval identity uniqueness and single-row revocation.
// ---------------------------------------------------------------------------------------------

test("M197-NEW-04 approval identifiers are validated, unique, and revocation is single-row and correlated", async () => {
  const db = makeDb();
  try {
    const { store, engine, ownerVerifier } = setupEngine(db);
    for (const badId of ["", "   ", null, 42, "has space"]) {
      const bad = missionRecord("msn_m197_bad_id_" + String(badId).replace(/\W+/g, "_"), "approval_required", {
        approvals: [approvalRecord(badId)]
      });
      const created = await store.create(bad);
      assert.equal(created.created, false, "bad approval id rejected: " + String(badId));
      assert.equal(created.code, "mission_approval_id_invalid");
    }
    const duplicate = missionRecord("msn_m197_dup_ids", "approval_required", {
      approvals: [approvalRecord("apr_same"), approvalRecord("apr_same", "other")],
      tasks: [approvalTask(), approvalTask("other", "other action")]
    });
    const duplicateCreated = await store.create(duplicate);
    assert.equal(duplicateCreated.created, false);
    assert.equal(duplicateCreated.code, "mission_approval_id_duplicate");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_missions WHERE id = ?").get(duplicate.id).n, 0);

    // Direct SQL cannot insert or update duplicate approval ids, and cannot replace the mission row.
    assert.throws(() => db.prepare(
      "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', 'approval_required', 1, ?, ?, ?)"
    ).run("msn_m197_sql_dup", JSON.stringify(duplicate), AT, AT), /mission_approval_id_duplicate/);
    const { record, approval } = await createWithApproval(store, "msn_m197_sql_update");
    const loaded = await store.get(record.id);
    const duplicatedRecord = {
      ...loaded.record,
      approvals: [loaded.record.approvals[0], { ...loaded.record.approvals[0], taskId: "other" }]
    };
    assert.throws(() => db.prepare(
      "UPDATE habitat_ax_missions SET version = version + 1, record_json = json_set(?, '$.version', version + 1) WHERE id = ?"
    ).run(JSON.stringify(duplicatedRecord), record.id), /mission_approval_id_duplicate|mission_approval_metadata_immutable/);
    assert.throws(() => db.prepare(
      "INSERT OR REPLACE INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', 'approval_required', 1, ?, ?, ?)"
    ).run(record.id, JSON.stringify(loaded.record), AT, AT), /mission_delete_forbidden|mission_identity_conflict|mission_approval/);
    assert.throws(() => db.prepare(
      "INSERT INTO habitat_ax_mission_approval_ids (mission_id, approval_id, created_at) VALUES (?, ?, ?)"
    ).run(record.id, approval.id, AT), /mission_approval_id_duplicate/);

    // Concurrent creation of the same mission and approval identity yields one durable row.
    const concurrentRecord = missionRecord("msn_m197_concurrent_create", "approval_required", {
      approvals: [approvalRecord("apr_concurrent")]
    });
    const concurrentCreated = await Promise.all([store.create(concurrentRecord), store.create(concurrentRecord)]);
    assert.equal(concurrentCreated.filter((result) => result.created === true).length, 1, JSON.stringify(concurrentCreated));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_missions WHERE id = ?").get(concurrentRecord.id).n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_mission_approval_ids WHERE mission_id = ?").get(concurrentRecord.id).n, 1);

    // Concurrent approval of one approval emits one event and consumes one nonce.
    const race = await createWithApproval(store, "msn_m197_concurrent_approve");
    const raceLoaded = await store.get(race.record.id);
    const signatures = [0, 1].map(() => sign(ownerVerifier, raceLoaded.record, raceLoaded.record.approvals[0], "approve"));
    const approvals = await Promise.all(signatures.map((attestation) => engine.approve({
      missionId: race.record.id, decision: "approve", by: "owner", approvalId: race.approval.id,
      attestation, reason: "concurrent approval"
    })));
    assert.equal(approvals.filter((result) => result.ok === true).length, 1, JSON.stringify(approvals));
    const raceState = snapshot(db, race.record.id);
    assert.equal(raceState.events.filter((event) => event.type === "mission.approved").length, 1);
    assert.equal(raceState.ledger.length, 1);
    assert.equal(raceState.nonces.filter((item) => item.status === "consumed").length, 1);

    // Revocation by task id is ambiguous when two approvals share the task; nothing changes.
    const ambiguous = missionRecord("msn_m197_ambiguous_revoke", "approval_required", {
      approvals: [approvalRecord("apr_a", "shared"), approvalRecord("apr_b", "shared")],
      tasks: [approvalTask("shared", "shared action")]
    });
    assert.equal((await store.create(ambiguous)).created, true);
    const ambiguousResult = await engine.revoke({
      missionId: ambiguous.id, taskId: "shared", reason: "ambiguous", ownerDevice: OWNER_DEVICE
    });
    assert.equal(ambiguousResult.ok, false);
    assert.equal(ambiguousResult.code, "approval_ambiguous");
    assert.equal(snapshot(db, ambiguous.id).row.version, 1);
    assert.equal(snapshot(db, ambiguous.id).events.length, 0);

    // Direct SQL multi-row revocation is rejected by the database guard.
    const bothRevoked = {
      ...ambiguous,
      approvals: ambiguous.approvals.map((item) => ({
        ...item, status: "revoked", decision: "revoked", revokedAt: AT, revokedBy: "owner:owner-1", revokeReason: "bulk"
      }))
    };
    assert.throws(() => db.prepare(
      "UPDATE habitat_ax_missions SET version = version + 1, record_json = json_set(?, '$.version', version + 1) WHERE id = ?"
    ).run(JSON.stringify(bothRevoked), ambiguous.id), /mission_approval_revocation_ambiguous/);

    // Legacy duplicate ids injected behind the guards fail closed at the engine boundary.
    const legacy = await createWithApproval(store, "msn_m197_legacy_dup");
    await withMissionMetadataGuardSuspended(db, async () => {
      const current = db.prepare("SELECT record_json FROM habitat_ax_missions WHERE id = ?").get(legacy.record.id);
      const parsed = JSON.parse(current.record_json);
      parsed.approvals = [parsed.approvals[0], { ...parsed.approvals[0], taskId: "other" }];
      db.prepare("UPDATE habitat_ax_missions SET record_json = ? WHERE id = ?").run(JSON.stringify(parsed), legacy.record.id);
    });
    const legacyRevoke = await engine.revoke({
      missionId: legacy.record.id, approvalId: legacy.approval.id, reason: "legacy duplicate", ownerDevice: OWNER_DEVICE
    });
    assert.equal(legacyRevoke.ok, false);
    assert.equal(legacyRevoke.code, "mission_approval_id_duplicate");

    // Successful revocation emits exactly one correlated event and replay is a no-op.
    const single = await createWithApproval(store, "msn_m197_single_revoke");
    const singleSig = sign(ownerVerifier, single.record, single.approval, "approve");
    assert.equal((await engine.approve({
      missionId: single.record.id, decision: "approve", by: "owner", approvalId: single.approval.id,
      attestation: singleSig, reason: "approve before revoke"
    })).ok, true);
    const revoked = await engine.revoke({
      missionId: single.record.id, approvalId: single.approval.id, reason: "single revoke", ownerDevice: OWNER_DEVICE
    });
    assert.equal(revoked.ok, true, JSON.stringify(revoked));
    const revokedState = snapshot(db, single.record.id);
    const revokeEvents = revokedState.events.filter((event) => event.type === "mission.approval_revoked");
    assert.equal(revokeEvents.length, 1);
    assert.equal(revokeEvents[0].payload.approvalId, single.approval.id);
    assert.equal(revokedState.nonces[0].status, "revoked");
    const replay = await engine.revoke({
      missionId: single.record.id, approvalId: single.approval.id, reason: "replay", ownerDevice: OWNER_DEVICE
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.replay, true);
    assert.deepEqual(snapshot(db, single.record.id), revokedState);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------------------------
// M196-NEW-05: revocation nonce failure and replay.
// ---------------------------------------------------------------------------------------------

test("M197-NEW-05 revocation nonce failure is atomic, recoverable, and never reports false success", async () => {
  const db = makeDb();
  try {
    const { store, engine, ownerVerifier } = setupEngine(db);
    const { record, approval } = await createWithApproval(store, "msn_m197_revoke_nonce");
    const sig = sign(ownerVerifier, record, approval, "approve");
    assert.equal((await engine.approve({
      missionId: record.id, decision: "approve", by: "owner", approvalId: approval.id,
      attestation: sig, reason: "approve before revoke"
    })).ok, true);
    const before = snapshot(db, record.id);
    assert.equal(before.nonces[0].status, "consumed");

    // Inject a failure in the nonce status update inside the metadata trigger.
    db.exec("CREATE TRIGGER m197_nonce_revoke_failure BEFORE UPDATE ON habitat_ax_approval_nonces WHEN NEW.status = 'revoked' BEGIN SELECT RAISE(ABORT, 'm197_injected_nonce_revoke_failure'); END");
    const failed = await engine.revoke({
      missionId: record.id, approvalId: approval.id, reason: "nonce write fails", ownerDevice: OWNER_DEVICE
    });
    assert.equal(failed.ok, false);
    const afterFailure = snapshot(db, record.id);
    assert.equal(afterFailure.row.status, before.row.status);
    assert.equal(afterFailure.row.version, before.row.version);
    assert.equal(afterFailure.events.filter((event) => event.type === "mission.approval_revoked").length, 0);
    assert.equal(afterFailure.record.approvals[0].status, "approved");
    assert.equal(afterFailure.nonces[0].status, "consumed");
    db.exec("DROP TRIGGER m197_nonce_revoke_failure");

    const revoked = await engine.revoke({
      missionId: record.id, approvalId: approval.id, reason: "retry after nonce failure", ownerDevice: OWNER_DEVICE
    });
    assert.equal(revoked.ok, true, JSON.stringify(revoked));
    const afterRevoke = snapshot(db, record.id);
    assert.equal(afterRevoke.record.approvals[0].status, "revoked");
    assert.equal(afterRevoke.events.filter((event) => event.type === "mission.approval_revoked").length, 1);
    assert.equal(afterRevoke.nonces[0].status, "revoked");

    // A missing nonce row is not accepted as a successful revocation.
    const missing = await createWithApproval(store, "msn_m197_revoke_missing_nonce");
    const missingSig = sign(ownerVerifier, missing.record, missing.approval, "approve");
    assert.equal((await engine.approve({
      missionId: missing.record.id, decision: "approve", by: "owner", approvalId: missing.approval.id,
      attestation: missingSig, reason: "approve before missing nonce"
    })).ok, true);
    db.prepare("DELETE FROM habitat_ax_approval_nonces WHERE mission_id = ?").run(missing.record.id);
    const missingResult = await engine.revoke({
      missionId: missing.record.id, approvalId: missing.approval.id, reason: "missing nonce", ownerDevice: OWNER_DEVICE
    });
    assert.equal(missingResult.ok, false);
    assert.equal(missingResult.code, "approval_nonce_revoke_not_durable");

    // Ambiguous commit after revocation: retry resolves the committed outcome without repeating revocation.
    const ambiguous = await createWithApproval(store, "msn_m197_revoke_ambiguous_commit");
    const ambiguousSig = sign(ownerVerifier, ambiguous.record, ambiguous.approval, "approve");
    assert.equal((await engine.approve({
      missionId: ambiguous.record.id, decision: "approve", by: "owner", approvalId: ambiguous.approval.id,
      attestation: ambiguousSig, reason: "approve before ambiguous revoke"
    })).ok, true);
    let armed = true;
    const flakyQuery = async (sql, params = []) => {
      const text = String(sql);
      if (armed && /^\s*UPDATE\s+habitat_ax_missions/i.test(text)) {
        execQuery(db, sql, params);
        throw new Error("m197_revoke_transport_lost_after_commit");
      }
      return execQuery(db, sql, params);
    };
    const flaky = setupEngine(db, { query: flakyQuery });
    const uncertain = await flaky.engine.revoke({
      missionId: ambiguous.record.id, approvalId: ambiguous.approval.id, reason: "ambiguous revoke", ownerDevice: OWNER_DEVICE
    });
    if (uncertain.ok === true) {
      assert.equal(uncertain.recovered, true, JSON.stringify(uncertain));
    } else {
      assert.equal(uncertain.code, "approval_outcome_uncertain");
      assert.equal(uncertain.uncertain, true);
    }
    const committed = snapshot(db, ambiguous.record.id);
    assert.equal(committed.record.approvals[0].status, "revoked");
    assert.equal(committed.events.filter((event) => event.type === "mission.approval_revoked").length, 1);
    assert.equal(committed.nonces[0].status, "revoked");
    armed = false;
    const replay = await engine.revoke({
      missionId: ambiguous.record.id, approvalId: ambiguous.approval.id, reason: "retry after ambiguous commit", ownerDevice: OWNER_DEVICE
    });
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replay, true);
    assert.deepEqual(snapshot(db, ambiguous.record.id), committed);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------------------------
// M196-NEW-06: response and log redaction.
// ---------------------------------------------------------------------------------------------

test("M197-NEW-06 approval, revocation, readback, decision, and error responses never expose authorization internals", async () => {
  const TOKEN = "owner_auth_" + "r".repeat(28);
  const SECRET_MAC = "SECRET_MAC_VALUE_123";
  const SECRET_STATEMENT = "SECRET_STATEMENT_VALUE_456";
  const SECRET_NONCE = "SECRET_NONCE_VALUE_789";
  const SECRET_SIG = "SECRET_SIGNATURE_VALUE_000";
  const mission = {
    id: "msn_m197_redact", project: "habitat", objective: "Redaction probe", status: "approval_required",
    acceptanceCriteria: [{ statement: "No internals" }], createdAt: AT, updatedAt: AT,
    approvals: [{
      id: "apr_redact", taskId: "delivery", status: "pending", decision: null, reason: "owner",
      action: "deploy", target: "production", expiresAt: AT,
      fingerprint: "SECRET_FINGERPRINT", params: { secret: "SECRET_PARAMS" },
      signed: { v: 1, keyId: "SECRET_KEY", issuedAt: AT, nonce: SECRET_NONCE, mac: SECRET_MAC, statement: SECRET_STATEMENT }
    }],
    tasks: [{ id: "delivery", title: "Deploy", status: "pending", evidence: ["done"], verificationEvidence: [] }]
  };
  const events = [{
    seq: 1, at: AT, type: "mission.approved", approvalId: "apr_redact", nonce: SECRET_NONCE,
    statement: SECRET_STATEMENT, mac: SECRET_MAC, nested: { signature: SECRET_SIG, nonce: SECRET_NONCE }
  }];
  let failApprove = false;
  const service = {
    get: async () => mission,
    events: async () => events,
    approve: async () => {
      if (failApprove) throw new Error(`approval failed mac=${SECRET_MAC} statement=${SECRET_STATEMENT} nonce=${SECRET_NONCE}`);
      return { ok: true, status: "running", mission, approvalId: "apr_redact", operationId: "ap_redacted" };
    },
    revoke: async () => ({ ok: true, revoked: ["apr_redact"], approvalId: "apr_redact", mission })
  };
  const app = makeApp();
  registerUniversalCommandRoutes(app, {
    env: { HABITAT_AX_BRIDGE_TOKEN: TOKEN, HABITAT_OWNER_DEVICE_IDS: "owner-1" },
    verifyDevice: async (token, deviceId) => token === OWNER_DEVICE.token && deviceId === OWNER_DEVICE.deviceId,
    missionProvider: () => service,
    controls: { snapshot: async () => ({ ok: true, state: "running", limits: {} }), audit: async () => ({ ok: true }) }
  });
  const authHeaders = {
    authorization: "Bearer " + TOKEN,
    "x-owner-device-id": OWNER_DEVICE.deviceId,
    "x-owner-device-token": OWNER_DEVICE.token
  };
  const assertNoSecrets = (value, label) => {
    const text = JSON.stringify(value);
    for (const secret of [SECRET_MAC, SECRET_STATEMENT, SECRET_NONCE, SECRET_SIG, "SECRET_FINGERPRINT", "SECRET_PARAMS", "SECRET_KEY"]) {
      assert.equal(text.includes(secret), false, label + " leaked " + secret);
    }
  };

  const read = await invoke(app, "GET", "/ax/missions/msn_m197_redact", { headers: { authorization: "Bearer " + TOKEN } });
  assert.equal(read.statusCode, 200);
  assertNoSecrets(read.body, "mission readback");
  assert.equal(read.body.mission.approvals[0].id, "apr_redact");
  assert.equal(read.body.mission.approvals[0].signed, undefined);
  assert.equal(read.body.mission.approvals[0].fingerprint, undefined);
  assertNoSecrets(read.body.events, "mission events");

  const approved = await invoke(app, "POST", "/ax/missions/msn_m197_redact/approve", {
    headers: authHeaders,
    body: { decision: "approve", approvalId: "apr_redact", attestation: { mac: SECRET_MAC, nonce: SECRET_NONCE, statement: SECRET_STATEMENT } }
  });
  assert.equal(approved.statusCode, 200);
  assertNoSecrets(approved.body, "approve response");
  assert.equal(approved.body.mission.approvals[0].signed, undefined);

  const revoked = await invoke(app, "POST", "/ax/missions/msn_m197_redact/revoke", {
    headers: authHeaders,
    body: { approvalId: "apr_redact", reason: "redaction revoke" }
  });
  assert.equal(revoked.statusCode, 200);
  assertNoSecrets(revoked.body, "revoke response");

  failApprove = true;
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  try {
    const failed = await invoke(app, "POST", "/ax/missions/msn_m197_redact/approve", {
      headers: authHeaders,
      body: { decision: "approve", approvalId: "apr_redact", attestation: { mac: SECRET_MAC } }
    });
    assert.equal(failed.statusCode, 502);
    assertNoSecrets(failed.body, "error response");
  } finally {
    console.error = originalError;
  }
  const logText = logged.join("\n");
  for (const secret of [SECRET_MAC, SECRET_STATEMENT, SECRET_NONCE]) {
    assert.equal(logText.includes(secret), false, "diagnostic log leaked " + secret);
  }
});

test("M197-NEW-06 gateway mission readback and decision responses redact approval internals", async () => {
  const SECRET_MAC = "GATEWAY_SECRET_MAC";
  const SECRET_STATEMENT = "GATEWAY_SECRET_STATEMENT";
  const SECRET_NONCE = "GATEWAY_SECRET_NONCE";
  const mission = {
    id: "msn_m197_gw_redact", status: "running", objective: "Gateway redaction", createdAt: AT, updatedAt: AT,
    approvals: [{
      id: "apr_gw", taskId: "delivery", status: "approved", decision: "approved", reason: "owner",
      signed: { mac: SECRET_MAC, statement: SECRET_STATEMENT, nonce: SECRET_NONCE, keyId: "SECRET_KEY" }
    }],
    tasks: [{ id: "delivery", status: "pending", approvalRequired: true, evidence: [], verificationEvidence: [] }]
  };
  const db = makeDb();
  try {
    const query = async (sql, params = []) => execQuery(db, sql, params);
    const repository = createGatewayRepository({ query, now: () => AT });
    await repository.initialize();
    const issued = await issueClientToken({
      repository, label: "M197", scopes: ["status:read", "missions:read", "missions:approve", "missions:write"], now: () => AT
    });
    assert.equal(issued.ok, true);
    const app = makeApp();
    registerAxGateway(app, {
      enabled: true, repository, ownerVerifier: { verify: () => ({ ok: true }) },
      missionRuntime: {
        mission: async () => ({ ok: true, mission }),
        missions: async () => ({ ok: true, missions: [mission] }),
        approve: async () => ({ ok: true, status: "running", mission, approvalId: "apr_gw" }),
        tick: async () => ({ ok: true, recovered: 0, results: [] })
      },
      now: () => NOW, log: quiet,
      statusProvider: async () => ({ components: { identity: { persisted: true } } })
    });
    const headers = {
      authorization: "Bearer " + issued.token,
      "x-ax-nonce": "n" + "a".repeat(20),
      "x-ax-timestamp": String(NOW)
    };
    const read = await invoke(app, "GET", "/ax/v1/missions/msn_m197_gw_redact", { headers });
    assert.equal(read.statusCode, 200, JSON.stringify(read.body));
    const readText = JSON.stringify(read.body);
    for (const secret of [SECRET_MAC, SECRET_STATEMENT, SECRET_NONCE, "SECRET_KEY"]) {
      assert.equal(readText.includes(secret), false, "gateway readback leaked " + secret);
    }
    assert.equal(read.body.mission.approvals[0].signed, undefined);

    const decided = await invoke(app, "POST", "/ax/v1/missions/msn_m197_gw_redact/decision", {
      headers: { ...headers, "x-ax-nonce": "n" + "b".repeat(20) },
      body: { decision: "approve", attestation: { mac: SECRET_MAC, statement: SECRET_STATEMENT, nonce: SECRET_NONCE } }
    });
    assert.equal(decided.statusCode, 200, JSON.stringify(decided.body));
    const decidedText = JSON.stringify(decided.body);
    for (const secret of [SECRET_MAC, SECRET_STATEMENT, SECRET_NONCE]) {
      assert.equal(decidedText.includes(secret), false, "gateway decision leaked " + secret);
    }
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------------------------
// M196-NEW-07: gateway delivery lifecycle states.
// ---------------------------------------------------------------------------------------------

test("M197-NEW-07 gateway reports approval acceptance, preparation, dispatch, execution and completion separately", async () => {
  const db = makeDb();
  try {
    const query = async (sql, params = []) => execQuery(db, sql, params);
    const repository = createGatewayRepository({ query, now: () => AT });
    await repository.initialize();
    const issued = await issueClientToken({
      repository, label: "M197 lifecycle", scopes: ["status:read", "missions:read", "missions:approve", "missions:write"], now: () => AT
    });
    assert.equal(issued.ok, true);
    let current = null;
    const app = makeApp();
    registerAxGateway(app, {
      enabled: true, repository, ownerVerifier: { verify: () => ({ ok: true }) },
      missionRuntime: {
        mission: async () => ({ ok: true, mission: current }),
        missions: async () => ({ ok: true, missions: current ? [current] : [] }),
        approve: async () => {
          current = {
            ...current, status: "running",
            approvals: current.approvals.map((item) => ({ ...item, status: "approved", decision: "approved" }))
          };
          return { ok: true, status: "running", mission: current, approvalId: "apr_life" };
        },
        tick: async () => ({ ok: true, recovered: 0, results: [] })
      },
      now: () => NOW, log: quiet,
      statusProvider: async () => ({ components: { identity: { persisted: true } } })
    });
    const headers = {
      authorization: "Bearer " + issued.token,
      "x-ax-nonce": "n" + "c".repeat(20),
      "x-ax-timestamp": String(NOW)
    };
    const getMission = async () => {
      const response = await invoke(app, "GET", "/ax/v1/missions/msn_m197_life", { headers });
      assert.equal(response.statusCode, 200, JSON.stringify(response.body));
      return response.body;
    };
    const baseMission = (overrides = {}) => ({
      id: "msn_m197_life", status: "planned", objective: "Lifecycle", createdAt: AT, updatedAt: AT,
      approvals: [{ id: "apr_life", taskId: "delivery", status: "pending" }],
      tasks: [{ id: "delivery", status: "pending", approvalRequired: true, evidence: [], verificationEvidence: [] }],
      ...overrides
    });

    current = baseMission();
    let body = await getMission();
    assert.deepEqual(body.delivery, {
      received: true, approvalAccepted: false, deliveryPrepared: true, deliveryDispatched: false,
      executionStarted: false, executionCompleted: false, executed: false, verified: false
    });

    // Decision alone accepts the approval; it does not claim dispatch or execution.
    const decided = await invoke(app, "POST", "/ax/v1/missions/msn_m197_life/decision", {
      headers: { ...headers, "x-ax-nonce": "n" + "d".repeat(20) },
      body: { decision: "approve", attestation: { v: 1, keyId: "k", issuedAt: AT, nonce: "n".repeat(24), mac: "m" } }
    });
    assert.equal(decided.statusCode, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.delivery.approvalAccepted, true);
    assert.equal(decided.body.delivery.deliveryPrepared, true);
    assert.equal(decided.body.delivery.deliveryDispatched, false);
    assert.equal(decided.body.delivery.executionStarted, false);
    assert.equal(decided.body.delivery.executionCompleted, false);
    assert.equal(decided.body.delivery.executed, false);
    body = await getMission();
    assert.equal(body.delivery.approvalAccepted, true);
    assert.equal(body.delivery.executed, false);

    current = baseMission({
      status: "running",
      approvals: [{ id: "apr_life", taskId: "delivery", status: "approved", decision: "approved" }],
      tasks: [{ id: "delivery", status: "pending", approvalRequired: true, assignmentId: "asn_1", attempts: 1, evidence: [], verificationEvidence: [] }]
    });
    body = await getMission();
    assert.equal(body.delivery.deliveryDispatched, true);
    assert.equal(body.delivery.executionStarted, false);
    assert.equal(body.delivery.executed, false);

    current = baseMission({
      status: "running",
      approvals: [{ id: "apr_life", taskId: "delivery", status: "approved", decision: "approved" }],
      tasks: [{ id: "delivery", status: "running", approvalRequired: true, assignmentId: "asn_1", attempts: 1, evidence: [], verificationEvidence: [] }]
    });
    body = await getMission();
    assert.equal(body.delivery.deliveryDispatched, true);
    assert.equal(body.delivery.executionStarted, true);
    assert.equal(body.delivery.executed, true);
    assert.equal(body.delivery.executionCompleted, false);
    assert.equal(body.delivery.verified, false);

    current = baseMission({
      status: "completed",
      approvals: [{ id: "apr_life", taskId: "delivery", status: "approved", decision: "approved" }],
      tasks: [{ id: "delivery", status: "completed", approvalRequired: true, assignmentId: "asn_1", attempts: 1, evidence: ["done"], verificationEvidence: ["verified"] }]
    });
    body = await getMission();
    assert.equal(body.delivery.executionStarted, true);
    assert.equal(body.delivery.executionCompleted, true);
    assert.equal(body.delivery.executed, true);
    assert.equal(body.delivery.verified, true);

    const status = await invoke(app, "GET", "/ax/v1/status", { headers });
    assert.equal(status.statusCode, 200, JSON.stringify(status.body));
    assert.equal(status.body.delivery.executed, false);
    assert.equal(status.body.delivery.executionStarted, false);

    current = baseMission();
    const recovered = await invoke(app, "POST", "/ax/v1/recover", {
      headers: { ...headers, "x-ax-nonce": "n" + "e".repeat(20) }
    });
    assert.equal(recovered.statusCode, 200, JSON.stringify(recovered.body));
    assert.equal(recovered.body.delivery.executed, false);
    assert.equal(recovered.body.delivery.executionStarted, false);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Migration fresh/upgrade and rollback compatibility.
// ---------------------------------------------------------------------------------------------

test("M197 migration 0044 is additive, idempotent on an upgraded database, and enforces new constraints", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    for (const name of [
      "0002_habitat_command_tasks.sql", "0011_ax_missions.sql", "0017_ax_approval_nonces.sql",
      "0030_ax_mission_graph.sql", "0042_ax_mission_transition_security.sql", "0043_ax_approval_lifecycle_integrity.sql"
    ]) db.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
    const legacyRecord = missionRecord("msn_m197_upgrade", "planned", {
      approvals: [approvalRecord("apr_upgrade")], tasks: []
    });
    db.prepare("INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(legacyRecord.id, legacyRecord.project, legacyRecord.status, 1, JSON.stringify(legacyRecord), AT, AT);
    db.prepare("INSERT INTO habitat_ax_mission_outbox (operation_id, mission_id, event_type, payload_json, state, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("intake:msn_m197_upgrade:mission.planned", legacyRecord.id, "mission.planned",
        JSON.stringify({ tasks: 0, milestones: 0, approvals: 1 }), "pending", AT);
    db.exec(MIGRATION_0044);
    db.exec(MIGRATION_0044);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_mission_approval_ids WHERE mission_id = ?").get(legacyRecord.id).n, 1);
    const legacyOutbox = db.prepare("SELECT payload_digest, state FROM habitat_ax_mission_intake_outbox WHERE mission_id = ?").get(legacyRecord.id);
    assert.equal(legacyOutbox.payload_digest, "legacy-unbound");
    assert.equal(legacyOutbox.state, "pending");
    assert.throws(() => db.prepare("INSERT INTO habitat_ax_mission_approval_ids (mission_id, approval_id, created_at) VALUES (?, ?, ?)")
      .run(legacyRecord.id, "apr_upgrade", AT), /mission_approval_id_duplicate/);
    assert.throws(() => db.prepare("INSERT INTO habitat_ax_mission_intake_outbox (operation_id, mission_id, event_type, payload_json, payload_digest, state, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)")
      .run("intake:bad", "msn_bad", "mission.planned", "{}", "legacy-unbound", AT), /mission_outbox_payload_digest_invalid/);
  } finally {
    db.close();
  }
});
