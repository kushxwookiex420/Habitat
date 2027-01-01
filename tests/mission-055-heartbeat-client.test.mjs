import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { createGatewayRepository } from "../d1-gateway-repository.mjs";
import {
  GATEWAY_CLIENT_ID_PATTERN,
  GATEWAY_TOKEN_HASH_PATTERN,
  hashToken,
  registerAxGateway,
  resolveClientToken,
  validGatewayClientCredential
} from "../ax-gateway.mjs";
import { registerDeviceCommandBridge } from "../device-command-bridge.mjs";
import { policyFor } from "../ax-route-policy.mjs";
import {
  PRODUCTION_D1_DATABASE_ID,
  STAGING_CLOUDFLARE_ACCOUNT_ID,
  STAGING_D1_DATABASE_ID
} from "../staging-identity.mjs";
import {
  HEARTBEAT_READ_CLIENT_LABEL,
  HEARTBEAT_READ_CLIENT_SCOPE,
  validateHeartbeatRegistration,
  validateHeartbeatStagingTarget
} from "../ax-mobile-heartbeat-client.mjs";

const STAGING_ENV = Object.freeze({
  HABITAT_ENVIRONMENT: "staging",
  CLOUDFLARE_ACCOUNT_ID: STAGING_CLOUDFLARE_ACCOUNT_ID,
  HABITAT_D1_DATABASE_ID: STAGING_D1_DATABASE_ID,
  HABITAT_GATEWAY_ENABLED: "true",
  HABITAT_AX_BRIDGE_TOKEN: "ax-secret-m055-test"
});
const quiet = { log() {}, warn() {}, error() {} };

function sha256(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

function phoneCredential() {
  const clientId = "gw-" + randomBytes(6).toString("hex");
  const secret = randomBytes(24).toString("base64url");
  const token = "axg_" + clientId + "_" + secret;
  return { clientId, secret, token, tokenHash: sha256(secret) };
}

function registrationBody(credential, overrides = {}) {
  return {
    clientId: credential.clientId,
    tokenHash: credential.tokenHash,
    label: HEARTBEAT_READ_CLIENT_LABEL,
    scopes: [HEARTBEAT_READ_CLIENT_SCOPE],
    ...overrides
  };
}

function makeApp() {
  const routes = new Map();
  return {
    routes,
    get(path, ...handlers) { routes.set("GET " + path, handlers); },
    post(path, ...handlers) { routes.set("POST " + path, handlers); },
    use() {}
  };
}

function responseRecorder() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this; }
  };
}

async function invoke(app, key, req = {}) {
  const handlers = app.routes.get(key);
  assert.ok(handlers, "route exists: " + key);
  const res = responseRecorder();
  const request = { method: key.split(" ")[0], headers: {}, query: {}, body: {}, params: {}, ...req };
  let index = 0;
  const next = () => { index += 1; };
  while (index < handlers.length) {
    let called = false;
    await handlers[index](request, res, () => { called = true; next(); });
    if (!called) break;
  }
  return res;
}

function memoryDeviceRepository() {
  const devices = new Map();
  const commands = new Map();
  const state = { touchCount: 0 };
  return {
    durable: true,
    state,
    async initialize() {},
    async registerDevice({ deviceId, tokenHash, createdAt }) {
      devices.set(deviceId, { tokenHash, createdAt, lastSeenAt: null, revoked: false });
    },
    async verifyDeviceToken(token, deviceId) {
      const row = devices.get(deviceId);
      return Boolean(row && !row.revoked && row.tokenHash === sha256(token));
    },
    async isDevicePaired(deviceId) {
      const row = devices.get(deviceId);
      return Boolean(row && !row.revoked);
    },
    async touchDevice(deviceId, seenAt) {
      state.touchCount += 1;
      const row = devices.get(deviceId);
      if (row && !row.revoked) row.lastSeenAt = seenAt;
    },
    async updateDeviceInfo(deviceId, seenAt, details) {
      const row = devices.get(deviceId);
      if (row && !row.revoked) {
        row.lastSeenAt = seenAt;
        row.deviceInfo = details;
      }
    },
    async listDevices() { return []; },
    async revokeDevice(deviceId) { const row = devices.get(deviceId); if (row) row.revoked = true; },
    async enqueue(row) { commands.set(row.id, structuredClone(row)); },
    async claimNext() { return null; },
    async complete() { return false; },
    async get() { return null; }
  };
}

function sqliteQuery(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

async function setup({ env = STAGING_ENV, gatewayRepository = null } = {}) {
  const store = memoryDeviceRepository();
  const deviceId = "android-m055-test";
  const deviceToken = "phone-token-" + randomBytes(32).toString("base64url");
  await store.registerDevice({ deviceId, tokenHash: sha256(deviceToken), createdAt: "2026-12-01T00:00:00.000Z" });
  let db = null;
  let repo = gatewayRepository;
  if (!repo) {
    db = new DatabaseSync(":memory:");
    repo = createGatewayRepository({ query: sqliteQuery(db), now: () => "2026-12-01T00:00:00.000Z" });
    await repo.initialize();
  }
  const app = makeApp();
  const bridge = registerDeviceCommandBridge(app, {
    env,
    repository: store,
    gatewayRepository: repo,
    log: quiet,
    fetchImpl: async () => { throw new Error("network disabled in Mission 055 tests"); }
  });
  await bridge.initialize();
  return {
    app,
    store,
    repo,
    deviceId,
    deviceToken,
    query: db ? sqliteQuery(db) : async () => { throw new Error("no test database"); },
    close() { try { db?.close(); } catch { /* already closed */ } }
  };
}

function postRegistration(h, body, { token = h.deviceToken, deviceId = h.deviceId, includeDeviceId = true } = {}) {
  return invoke(h.app, "POST /device/gateway-client", {
    headers: token ? { authorization: "Bearer " + token } : {},
    body: { ...(includeDeviceId ? { deviceId } : {}), ...body }
  });
}

function postRevoke(h, body, { token = h.deviceToken, deviceId = h.deviceId } = {}) {
  return invoke(h.app, "POST /device/gateway-client/revoke", {
    headers: token ? { authorization: "Bearer " + token } : {},
    body: { deviceId, ...body }
  });
}

async function captureConsole(run) {
  const original = { log: console.log, warn: console.warn, error: console.error };
  const lines = [];
  const push = (...args) => lines.push(args.map(value => typeof value === "string" ? value : String(value)).join(" "));
  console.log = push;
  console.warn = push;
  console.error = push;
  try {
    const result = await run();
    return { result, text: lines.join("\n") };
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
}

test("the new paired-device routes are classified in the authorization route policy", () => {
  for (const path of ["/device/gateway-client", "/device/gateway-client/revoke"]) {
    const policy = policyFor("POST", path);
    assert.equal(policy.level, "authenticated", path);
    assert.match(policy.reason, /paired device token/i);
  }
});

test("phone-generated credential registers hash-only, is idempotent, and passes resolveClientToken with only status:read", async t => {
  const h = await setup();
  t.after(() => h.close());
  const credential = phoneCredential();

  assert.equal(GATEWAY_CLIENT_ID_PATTERN.test(credential.clientId), true);
  assert.equal(GATEWAY_TOKEN_HASH_PATTERN.test(credential.tokenHash), true);
  assert.equal(validGatewayClientCredential({ clientId: credential.clientId, tokenHash: credential.tokenHash }), true);
  assert.equal(hashToken(credential.secret), credential.tokenHash);

  const registered = await postRegistration(h, registrationBody(credential));
  assert.equal(registered.statusCode, 201);
  assert.equal(registered.body.ok, true);
  assert.equal(registered.body.created, true);
  assert.equal(registered.body.idempotent, false);
  assert.deepEqual(registered.body.client.scopes, ["status:read"]);
  assert.equal(registered.body.client.label, HEARTBEAT_READ_CLIENT_LABEL);
  assert.equal(registered.body.client.state, "active");
  const responseText = JSON.stringify(registered.body);
  assert.equal(responseText.includes(credential.token), false);
  assert.equal(responseText.includes(credential.secret), false);
  assert.equal(responseText.includes(credential.tokenHash), false);
  assert.equal(responseText.includes("events:write"), false);
  assert.equal(Object.hasOwn(registered.body, "token"), false);
  assert.equal(Object.hasOwn(registered.body.client, "tokenHash"), false);

  const rows = await h.query("SELECT * FROM habitat_ax_gateway_clients");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, credential.clientId);
  assert.equal(rows[0].token_hash, credential.tokenHash);
  assert.equal(rows[0].scopes, "status:read");
  assert.equal(JSON.stringify(rows).includes(credential.token), false);

  const audit = await h.repo.listAudit({ limit: 20 });
  const registrationAudit = audit.find(entry => entry.path === "/device/gateway-client");
  assert.ok(registrationAudit);
  assert.equal(registrationAudit.outcome, "created");
  assert.equal(registrationAudit.status, 201);
  assert.equal(JSON.stringify(audit).includes(credential.token), false);
  assert.equal(JSON.stringify(audit).includes(credential.tokenHash), false);

  const retried = await postRegistration(h, registrationBody(credential));
  assert.equal(retried.statusCode, 200);
  assert.equal(retried.body.ok, true);
  assert.equal(retried.body.created, false);
  assert.equal(retried.body.idempotent, true);
  assert.equal((await h.query("SELECT COUNT(*) AS n FROM habitat_ax_gateway_clients"))[0].n, 1);

  const resolved = await resolveClientToken({
    repository: h.repo,
    authorization: "Bearer " + credential.token,
    scope: "status:read",
    now: () => Date.parse("2026-12-01T00:01:00.000Z")
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.client.id, credential.clientId);
  assert.deepEqual(resolved.client.scopes, ["status:read"]);

  const escalated = await resolveClientToken({
    repository: h.repo,
    authorization: "Bearer " + credential.token,
    scope: "events:write"
  });
  assert.equal(escalated.ok, false);
  assert.equal(escalated.code, "gateway_scope_required");
  assert.equal(escalated.status, 403);
});

test("registration uses paired-device authentication and preserves the paired device heartbeat", async t => {
  const h = await setup();
  t.after(() => h.close());
  const credential = phoneCredential();

  const missing = await postRegistration(h, registrationBody(credential), { token: null });
  assert.equal(missing.statusCode, 401);
  const wrong = await postRegistration(h, registrationBody(credential), { token: "wrong-device-token-" + "x".repeat(30) });
  assert.equal(wrong.statusCode, 401);
  const wrongDevice = await postRegistration(h, registrationBody(credential), { deviceId: "another-device" });
  assert.equal(wrongDevice.statusCode, 401);
  assert.equal((await h.query("SELECT COUNT(*) AS n FROM habitat_ax_gateway_clients"))[0].n, 0);

  const registered = await postRegistration(h, registrationBody(credential));
  assert.equal(registered.statusCode, 201);
  const heartbeat = await invoke(h.app, "POST /device/heartbeat", {
    headers: { authorization: "Bearer " + h.deviceToken },
    body: { deviceId: h.deviceId, details: { model: "Galaxy S26 Ultra", androidSdk: 35, batteryPercent: 88 } }
  });
  assert.equal(heartbeat.statusCode, 200);
  assert.equal(heartbeat.body.ok, true);
  assert.equal(heartbeat.body.deviceId, h.deviceId);
});

test("registration refuses scope escalation, arbitrary labels, unknown fields and malformed credential formats", async t => {
  const h = await setup();
  t.after(() => h.close());
  const credential = phoneCredential();

  const cases = [
    [registrationBody(credential, { scopes: ["status:read", "events:write"] }), "scope_not_permitted"],
    [registrationBody(credential, { scopes: ["events:write"] }), "scope_not_permitted"],
    [registrationBody(credential, { scopes: [] }), "scope_not_permitted"],
    [registrationBody(credential, { label: "chatgpt-heartbeat" }), "label_not_permitted"],
    [registrationBody(credential, { clientId: "gw-NOT-HEX" }), "invalid_client_id"],
    [registrationBody(credential, { tokenHash: credential.tokenHash.toUpperCase() }), "invalid_token_hash"],
    [registrationBody(credential, { tokenHash: "a".repeat(63) }), "invalid_token_hash"],
    [registrationBody(credential, { extra: "scope:events:write" }), "unexpected_field"]
  ];
  for (const [body, code] of cases) {
    const response = await postRegistration(h, body);
    assert.equal(response.statusCode, 400, code + " -> " + JSON.stringify(response.body));
    assert.equal(response.body.code, code);
    assert.equal(JSON.stringify(response.body).includes(credential.tokenHash), false);
  }
  const noBody = await invoke(h.app, "POST /device/gateway-client", {
    headers: { authorization: "Bearer " + h.deviceToken },
    query: { deviceId: h.deviceId },
    body: null
  });
  assert.equal(noBody.statusCode, 400);
  assert.equal(noBody.body.code, "invalid_request");
  assert.equal((await h.query("SELECT COUNT(*) AS n FROM habitat_ax_gateway_clients"))[0].n, 0);
  assert.equal((await h.repo.listAudit({ limit: 20 })).length, 0);

  assert.equal(validateHeartbeatRegistration(registrationBody(credential)).ok, true);
  assert.equal(validateHeartbeatRegistration(registrationBody(credential, { scopes: ["status:read", "missions:write"] })).code, "scope_not_permitted");
});

test("duplicate and conflicting clients are refused, and a revoked fixed-label client can be replaced", async t => {
  const h = await setup();
  t.after(() => h.close());
  const first = phoneCredential();
  const conflicting = phoneCredential();

  const created = await postRegistration(h, registrationBody(first));
  assert.equal(created.statusCode, 201);

  const labelConflict = await postRegistration(h, registrationBody(conflicting));
  assert.equal(labelConflict.statusCode, 409);
  assert.equal(labelConflict.body.code, "gateway_client_conflict");
  const idConflict = await postRegistration(h, registrationBody({ ...first, tokenHash: conflicting.tokenHash }));
  assert.equal(idConflict.statusCode, 409);
  const hashConflict = await postRegistration(h, registrationBody({ ...conflicting, clientId: "gw-" + "a".repeat(12), tokenHash: first.tokenHash }));
  assert.equal(hashConflict.statusCode, 409);
  assert.equal((await h.query("SELECT COUNT(*) AS n FROM habitat_ax_gateway_clients"))[0].n, 1);

  const revoked = await postRevoke(h, { label: HEARTBEAT_READ_CLIENT_LABEL });
  assert.equal(revoked.statusCode, 200);
  assert.equal(revoked.body.ok, true);
  assert.equal(revoked.body.revoked, true);
  assert.equal(revoked.body.client.state, "revoked");
  assert.equal(JSON.stringify(revoked.body).includes(first.tokenHash), false);
  assert.equal(JSON.stringify(revoked.body).includes(first.token), false);

  const again = await postRevoke(h, { label: HEARTBEAT_READ_CLIENT_LABEL });
  assert.equal(again.statusCode, 200);
  assert.equal(again.body.revoked, false);
  assert.equal(again.body.alreadyRevoked, true);
  const wrongLabel = await postRevoke(h, { label: "other-label" });
  assert.equal(wrongLabel.statusCode, 400);
  assert.equal(wrongLabel.body.code, "label_not_permitted");
  const noAuthRevoke = await postRevoke(h, { label: HEARTBEAT_READ_CLIENT_LABEL }, { token: null });
  assert.equal(noAuthRevoke.statusCode, 401);

  const revokedToken = await resolveClientToken({ repository: h.repo, authorization: "Bearer " + first.token, scope: "status:read" });
  assert.equal(revokedToken.ok, false);
  assert.equal(revokedToken.code, "gateway_client_revoked");
  assert.equal(revokedToken.status, 401);

  const replacement = phoneCredential();
  const replaced = await postRegistration(h, registrationBody(replacement));
  assert.equal(replaced.statusCode, 201);
  assert.equal(replaced.body.created, true);
  assert.equal((await h.query("SELECT COUNT(*) AS n FROM habitat_ax_gateway_clients WHERE revoked_at IS NULL"))[0].n, 1);
  assert.equal((await h.query("SELECT COUNT(*) AS n FROM habitat_ax_gateway_clients"))[0].n, 2);
  const replacementResolved = await resolveClientToken({ repository: h.repo, authorization: "Bearer " + replacement.token, scope: "status:read" });
  assert.equal(replacementResolved.ok, true);
  assert.equal(replacementResolved.client.id, replacement.clientId);

  const revokedRetry = await postRegistration(h, registrationBody(first));
  assert.equal(revokedRetry.statusCode, 409);
  assert.equal(revokedRetry.body.code, "gateway_client_revoked");
});

test("production and non-pinned identities are refused before any device or gateway write", async () => {
  const credential = phoneCredential();
  const cases = [
    [{ ...STAGING_ENV, HABITAT_ENVIRONMENT: "production" }, "staging_environment_required"],
    [{ ...STAGING_ENV, HABITAT_ENVIRONMENT: "" }, "staging_environment_required"],
    [{ ...STAGING_ENV, HABITAT_D1_DATABASE_ID: PRODUCTION_D1_DATABASE_ID }, "production_database_refused"],
    [{ ...STAGING_ENV, CLOUDFLARE_ACCOUNT_ID: "a".repeat(32) }, "staging_account_not_pinned"],
    [{ ...STAGING_ENV, HABITAT_D1_DATABASE_ID: "11111111-2222-3333-4444-555555555555" }, "staging_database_not_pinned"]
  ];
  for (const [env, code] of cases) {
    const h = await setup({ env });
    try {
      assert.equal(validateHeartbeatStagingTarget(env).code, code);
      const response = await postRegistration(h, registrationBody(credential));
      assert.equal(response.statusCode, 403, code + " -> " + JSON.stringify(response.body));
      assert.equal(response.body.code, code);
      assert.equal(h.store.state.touchCount, 0, "refusal must happen before device auth touch");
      assert.equal((await h.query("SELECT COUNT(*) AS n FROM habitat_ax_gateway_clients"))[0].n, 0);
      assert.equal((await h.repo.listAudit({ limit: 20 })).length, 0);
      assert.equal(JSON.stringify(response.body).includes(credential.tokenHash), false);
    } finally {
      h.close();
    }
  }
});

test("no raw token, secret or hash appears in application logs or error responses", async () => {
  const h = await setup();
  try {
    const credential = phoneCredential();
    const responses = [];
    const { text } = await captureConsole(async () => {
      responses.push(await postRegistration(h, registrationBody(credential), { token: null }));
      responses.push(await postRegistration(h, registrationBody(credential, { scopes: ["status:read", "events:write"] })));
      responses.push(await postRegistration(h, registrationBody(credential)));
      responses.push(await postRegistration(h, registrationBody(phoneCredential())));
    });
    assert.equal(text.includes(credential.token), false);
    assert.equal(text.includes(credential.secret), false);
    assert.equal(text.includes(credential.tokenHash), false);
    for (const response of responses) {
      const rendered = JSON.stringify(response.body);
      assert.equal(rendered.includes(credential.token), false);
      assert.equal(rendered.includes(credential.secret), false);
      assert.equal(rendered.includes(credential.tokenHash), false);
    }
  } finally {
    h.close();
  }

  const leaky = {
    async initialize() {},
    async registerFixedClient() {
      const credential = phoneCredential();
      throw new Error("private storage said " + credential.token + " " + credential.tokenHash);
    },
    async appendAudit() {},
    async getClientByLabel() { return null; },
    async revokeClient() { return { ok: false }; }
  };
  const failing = await setup({ gatewayRepository: leaky });
  try {
    const credential = phoneCredential();
    const { result, text } = await captureConsole(async () => {
      const response = await postRegistration(failing, registrationBody(credential));
      return response;
    });
    assert.equal(result.statusCode, 503);
    assert.equal(result.body.code, "gateway_registration_unavailable");
    assert.equal(text.includes("private storage said"), false);
    assert.equal(text.includes(credential.token), false);
    assert.equal(text.includes(credential.tokenHash), false);
    assert.equal(JSON.stringify(result.body).includes(credential.tokenHash), false);
  } finally {
    failing.close();
  }
});

test("the registered status:read phone client can GET heartbeat but cannot acknowledge events", async t => {
  const h = await setup();
  t.after(() => h.close());
  const credential = phoneCredential();
  const registered = await postRegistration(h, registrationBody(credential));
  assert.equal(registered.statusCode, 201);

  const reconnects = [];
  const app = express();
  app.use(express.json({ limit: "64kb" }));
  registerAxGateway(app, {
    enabled: true,
    repository: h.repo,
    heartbeat: {
      reconnect: async ({ clientId }) => {
        reconnects.push(clientId);
        return {
          trigger: "AX RECONNECT — HABITAT HEARTBEAT.",
          generatedAt: "2026-12-01T00:00:00.000Z",
          connection: "connected",
          missions: {},
          queued: [],
          delivery: { received: true, executed: false, verified: false }
        };
      }
    },
    rateLimit: { windowMs: 60_000, max: 60 },
    now: () => Date.parse("2026-12-01T00:01:00.000Z"),
    statusProvider: async () => ({}),
    log: quiet
  });
  const server = await new Promise(resolve => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  server.unref();
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;

  const heartbeat = await fetch(base + "/ax/v1/heartbeat", {
    headers: { authorization: "Bearer " + credential.token }
  });
  assert.equal(heartbeat.status, 200);
  const heartbeatBody = await heartbeat.json();
  assert.equal(heartbeatBody.ok, true);
  assert.deepEqual(reconnects, [credential.clientId]);
  assert.equal(JSON.stringify(heartbeatBody).includes(credential.token), false);
  assert.equal(JSON.stringify(heartbeatBody).includes(credential.tokenHash), false);

  const ack = await fetch(base + "/ax/v1/heartbeat/ack", {
    method: "POST",
    headers: { authorization: "Bearer " + credential.token, "content-type": "application/json" },
    body: JSON.stringify({ eventIds: ["evt_should_not_be_acked"] })
  });
  assert.equal(ack.status, 403);
  assert.equal((await ack.json()).code, "gateway_scope_required");
});
