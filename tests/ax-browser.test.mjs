import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import express from "express";

import { createAxBrowser, checkTarget, classifyAction, redactObservation, browserEnabled, BROWSER_DEFAULT_ALLOWLIST } from "../ax-browser.mjs";
import { createAxBrowserRepositoryFromQuery } from "../d1-ax-browser-repository.mjs";
import { createSharedVision } from "../shared-vision.mjs";
import { createGatewayRepository } from "../d1-gateway-repository.mjs";
import { issueClientToken, registerAxGateway } from "../ax-gateway.mjs";

const quiet = { log() {}, warn() {}, info() {}, error() {} };
const NOW = Date.parse("2026-12-05T00:00:00.000Z");
const now = () => new Date(NOW).toISOString();

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

async function browserStorage() {
  const db = new DatabaseSync(":memory:");
  db.exec(await readFile(new URL("../migrations/0020_ax_browser.sql", import.meta.url), "utf8"));
  const repository = createAxBrowserRepositoryFromQuery({ query: queryFrom(db) });
  return { db, repository };
}

function fakeAdapter() {
  const calls = [];
  return {
    calls,
    async open({ sessionId, viewport }) { calls.push({ type: "open", sessionId, viewport }); return { ok: true }; },
    async goto({ url }) { calls.push({ type: "goto", url }); return { ok: true, observation: { url, title: "Example Domain", httpStatus: 200, consoleErrors: [], failedRequests: [], text: "hello" } }; },
    async act({ action }) { calls.push({ type: "act", kind: action.kind }); return { ok: true, observation: { url: "https://example.com/", title: "Example Domain", acted: action.kind } }; },
    async snapshot() { return { ok: true, summary: { url: "https://example.com/", title: "Example Domain" } }; },
    async screenshot() { return { ok: true, mime: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), summary: { url: "https://example.com/" } }; },
    async close({ sessionId }) { calls.push({ type: "close", sessionId }); return { ok: true }; }
  };
}

const ownerVerifier = {
  verify(statement, attestation) {
    if (/^owner-signed(?:-\\d+)?$/.test(attestation?.token || "") && attestation?.statement === statement.statement) return { ok: true, keyId: "owner-1" };
    return { ok: false, code: "owner_attestation_invalid" };
  }
};

test("the browser flag is off unless explicitly enabled", () => {
  assert.equal(browserEnabled({}), false);
  assert.equal(browserEnabled({ HABITAT_AX_BROWSER_ENABLED: "false" }), false);
  assert.equal(browserEnabled({ HABITAT_AX_BROWSER_ENABLED: "true" }), true);
});

test("domain policy allows allowlisted hosts and refuses everything else", () => {
  assert.equal(checkTarget("https://example.com/a", BROWSER_DEFAULT_ALLOWLIST).ok, true);
  assert.equal(checkTarget("https://www.example.com", ["example.com"]).ok, true);
  assert.equal(checkTarget("https://evil.test", BROWSER_DEFAULT_ALLOWLIST).code, "browser_domain_not_allowed");
  assert.equal(checkTarget("http://127.0.0.1:8080/", ["127.0.0.1"]).code, "browser_target_blocked");
  assert.equal(checkTarget("http://169.254.169.254/latest/meta-data", ["169.254.169.254"]).code, "browser_target_blocked");
  assert.equal(checkTarget("http://localhost/", ["localhost"]).code, "browser_target_blocked");
  assert.equal(checkTarget("file:///etc/passwd", BROWSER_DEFAULT_ALLOWLIST).code, "browser_scheme_blocked");
  assert.equal(checkTarget("https://user:pass@example.com", BROWSER_DEFAULT_ALLOWLIST).code, "browser_url_credentials_blocked");
  assert.equal(checkTarget("not a url", BROWSER_DEFAULT_ALLOWLIST).code, "browser_url_invalid");
});

test("consequential actions always require approval; ordinary reading does not", () => {
  assert.equal(classifyAction("click", { selector: "#search" }).requiresApproval, false);
  assert.equal(classifyAction("scroll", {}).requiresApproval, false);
  for (const kind of ["submit", "send", "purchase", "publish", "login", "accept", "delete"]) {
    const verdict = classifyAction(kind, {});
    assert.equal(verdict.requiresApproval, true, kind + " must require approval");
  }
  assert.equal(classifyAction("type", { selector: "input[type=password]" }).requiresApproval, true);
  assert.equal(classifyAction("type", { selector: "#card-number" }).requiresApproval, true);
  assert.equal(classifyAction("type", { selector: "#search", text: "coffee" }).requiresApproval, false);
  assert.equal(classifyAction("nonsense", {}).ok, false);
});

test("observations drop secret headers and token-like strings", () => {
  const cleaned = redactObservation({
    url: "https://example.com/",
    headers: { cookie: "session=abc", authorization: "Bearer zzzzzzzzzzzzzzzzzzzz" },
    cookie: "sid=1",
    text: "token axg_gw-abc123_" + "A".repeat(40)
  });
  assert.deepEqual(cleaned.headers, {});
  assert.equal(cleaned.cookie, undefined);
  assert.doesNotMatch(JSON.stringify(cleaned), /A{20,}|session=abc|sid=1/);
  assert.match(cleaned.text, /\[redacted\]/);
});

test("a session can navigate, capture and be closed, with every step audited", async () => {
  const { repository } = await browserStorage();
  const adapter = fakeAdapter();
  const browser = createAxBrowser({ repository, adapter, enabled: true, now, log: quiet });

  const created = await browser.createSession({ clientId: "gw-test", viewport: "desktop" });
  assert.equal(created.ok, true);
  const sessionId = created.session.id;

  const navigated = await browser.navigate({ sessionId, clientId: "gw-test", url: "https://example.com/" });
  assert.equal(navigated.ok, true);
  assert.equal(navigated.observation.title, "Example Domain");

  const captured = await browser.capture({ sessionId, clientId: "gw-test", kind: "screenshot" });
  assert.equal(captured.ok, true);
  assert.equal(captured.capture.mime, "image/png");
  const stored = await browser.getCapture({ captureId: captured.capture.id });
  assert.equal(stored.ok, true);
  assert.equal(Buffer.from(stored.capture.dataBase64, "base64").subarray(0, 4).toString("hex"), "89504e47");

  const history = await browser.history({ sessionId });
  assert.deepEqual(history.actions.map(item => item.kind).sort(), ["create", "navigate", "screenshot"].sort());

  const closed = await browser.closeSession({ sessionId });
  assert.equal(closed.ok, true);
  assert.equal((await browser.navigate({ sessionId, url: "https://example.com/" })).code, "browser_session_closed");
});

test("navigation outside the allowlist is refused before Chromium is asked", async () => {
  const { repository } = await browserStorage();
  const adapter = fakeAdapter();
  const browser = createAxBrowser({ repository, adapter, enabled: true, now, log: quiet });
  const { session } = await browser.createSession({ clientId: "gw-test" });
  const refused = await browser.navigate({ sessionId: session.id, url: "https://intranet.test/admin" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "browser_domain_not_allowed");
  assert.equal(adapter.calls.filter(call => call.type === "goto").length, 0);
  const history = await browser.history({ sessionId: session.id });
  assert.equal(history.actions.find(item => item.kind === "navigate").decision, "refused");
});

test("submitting, sending and purchasing are parked until the owner signs that exact action", async () => {
  const { repository } = await browserStorage();
  const adapter = fakeAdapter();
  const browser = createAxBrowser({ repository, adapter, enabled: true, now, log: quiet });
  const { session } = await browser.createSession({ clientId: "gw-test" });
  await browser.navigate({ sessionId: session.id, url: "https://example.com/" });

  const parked = await browser.act({ sessionId: session.id, kind: "purchase", selector: "#buy" });
  assert.equal(parked.ok, true);
  assert.equal(parked.parked, true);
  assert.equal(parked.requiresApproval, true);
  assert.match(parked.statement, /browser\.action v1/);
  assert.equal(adapter.calls.filter(call => call.type === "act").length, 0, "nothing executed before approval");

  const unsigned = await browser.approveAction({ approvalId: parked.approvalId, attestation: { token: "nope" }, verifier: ownerVerifier });
  assert.equal(unsigned.status, 403);

  const wrongStatement = await browser.approveAction({
    approvalId: parked.approvalId,
    attestation: { token: "owner-signed", statement: "something else" },
    verifier: ownerVerifier
  });
  assert.equal(wrongStatement.status, 403);

  const approved = await browser.approveAction({
    approvalId: parked.approvalId,
    attestation: { token: "owner-signed", statement: parked.statement },
    verifier: ownerVerifier
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.executed, true);
  assert.equal(adapter.calls.filter(call => call.type === "act").length, 1);

  const replay = await browser.approveAction({
    approvalId: parked.approvalId,
    attestation: { token: "owner-signed", statement: parked.statement },
    verifier: ownerVerifier
  });
  assert.equal(replay.code, "browser_approval_not_pending");
});

test("one session at a time by default, and typing a password needs approval", async () => {
  const { repository } = await browserStorage();
  const browser = createAxBrowser({ repository, adapter: fakeAdapter(), enabled: true, now, log: quiet });
  const first = await browser.createSession({ clientId: "gw-test" });
  assert.equal(first.ok, true);
  const second = await browser.createSession({ clientId: "gw-test" });
  assert.equal(second.code, "browser_session_limit");

  const typed = await browser.act({ sessionId: first.session.id, kind: "type", selector: "input[type=password]", text: "hunter2" });
  assert.equal(typed.parked, true);
  assert.equal(typed.reason, "sensitive_field");
});

test("without a flag or storage every operation refuses instead of degrading", async () => {
  const disabled = createAxBrowser({ enabled: false, repository: null, adapter: null, log: quiet });
  assert.equal((await disabled.createSession({ clientId: "x" })).code, "browser_disabled");
  const noStorage = createAxBrowser({ enabled: true, repository: null, adapter: fakeAdapter(), log: quiet });
  assert.equal((await noStorage.createSession({ clientId: "x" })).code, "browser_storage_unavailable");
  const noEngine = createAxBrowser({ enabled: true, repository: (await browserStorage()).repository, adapter: null, log: quiet });
  assert.equal((await noEngine.createSession({ clientId: "x" })).code, "browser_engine_unavailable");
});

test("Shared Vision projects browser sessions and captures without a session handle", async () => {
  const { repository } = await browserStorage();
  const adapter = fakeAdapter();
  const browser = createAxBrowser({ repository, adapter, enabled: true, now, log: quiet });
  const { session } = await browser.createSession({ clientId: "gw-test" });
  await browser.navigate({ sessionId: session.id, url: "https://example.com/" });
  await browser.capture({ sessionId: session.id, kind: "screenshot" });

  const vision = createSharedVision({ root: process.cwd(), dataDir: null, fetchImpl: null, browser: options => browser.observations(options) });
  const view = await vision.browser({ limit: 5 });
  assert.equal(view.available, true);
  assert.equal(view.sessions.length, 1);
  assert.equal(view.captures.length, 1);
  assert.equal(view.engine, "playwright");
  const summary = await vision.summary({ includeHealth: false });
  assert.equal(summary.browser.available, true);
  assert.equal(summary.browser.sessions, 1);
  assert.equal(summary.readOnly, true);
  assert.doesNotMatch(JSON.stringify(view), /cookie|authorization|axg_/i);
});

test("gateway browser routes enforce auth, scope and the no-token 401", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(await readFile(new URL("../migrations/0012_ax_gateway.sql", import.meta.url), "utf8"));
  const query = queryFrom(db);
  const gatewayRepository = createGatewayRepository({ query, now: () => NOW });
  await gatewayRepository.initialize();
  const { repository: browserRepository } = await browserStorage();
  const adapter = fakeAdapter();
  const browser = createAxBrowser({ repository: browserRepository, adapter, enabled: true, now, log: quiet });

  const vision = createSharedVision({ root: process.cwd(), dataDir: null, fetchImpl: null, browser: options => browser.observations(options) });
  const app = express();
  app.use(express.json({ limit: "64kb" }));
  registerAxGateway(app, { enabled: true, repository: gatewayRepository, browser, vision, ownerVerifier, now: () => NOW, log: quiet });
  const server = await new Promise(resolve => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  const base = "http://127.0.0.1:" + server.address().port;
  const nonce = () => ({ "x-ax-nonce": "n" + randomBytes(9).toString("hex"), "x-ax-timestamp": String(NOW) });
  try {
    assert.equal((await fetch(base + "/ax/v1/browser")).status, 401);

    const reader = await issueClientToken({ repository: gatewayRepository, label: "reader", scopes: ["browser:read", "vision:read"] });
    const operator = await issueClientToken({ repository: gatewayRepository, label: "operator", scopes: ["browser:read", "browser:operate", "browser:action"] });

    const readOnly = await fetch(base + "/ax/v1/browser/sessions", {
      method: "POST",
      headers: { authorization: "Bearer " + reader.token, "content-type": "application/json", ...nonce() },
      body: JSON.stringify({ viewport: "desktop" })
    });
    assert.equal(readOnly.status, 403);
    assert.equal((await readOnly.json()).code, "gateway_scope_required");

    const created = await fetch(base + "/ax/v1/browser/sessions", {
      method: "POST",
      headers: { authorization: "Bearer " + operator.token, "content-type": "application/json", ...nonce() },
      body: JSON.stringify({ viewport: "desktop" })
    });
    const createdBody = await created.json();
    assert.equal(created.status, 200, JSON.stringify(createdBody));
    const sessionId = createdBody.session.id;

    const navigate = await fetch(base + "/ax/v1/browser/sessions/" + sessionId + "/navigate", {
      method: "POST",
      headers: { authorization: "Bearer " + operator.token, "content-type": "application/json", ...nonce() },
      body: JSON.stringify({ url: "https://example.com/" })
    });
    assert.equal(navigate.status, 200, JSON.stringify(await navigate.json()));

    const blocked = await fetch(base + "/ax/v1/browser/sessions/" + sessionId + "/navigate", {
      method: "POST",
      headers: { authorization: "Bearer " + operator.token, "content-type": "application/json", ...nonce() },
      body: JSON.stringify({ url: "http://169.254.169.254/latest/meta-data" })
    });
    assert.equal(blocked.status, 403);
    assert.equal((await blocked.json()).code, "browser_target_blocked");

    const capture = await fetch(base + "/ax/v1/browser/sessions/" + sessionId + "/capture", {
      method: "POST",
      headers: { authorization: "Bearer " + operator.token, "content-type": "application/json", ...nonce() },
      body: JSON.stringify({ kind: "screenshot" })
    });
    const captureBody = await capture.json();
    assert.equal(capture.status, 200);
    const image = await fetch(base + "/ax/v1/browser/captures/" + captureBody.capture.id + "/screenshot", {
      headers: { authorization: "Bearer " + reader.token }
    });
    assert.equal(image.status, 200);
    assert.equal(image.headers.get("content-type"), "image/png");
    const bytes = Buffer.from(await image.arrayBuffer());
    assert.equal(bytes.subarray(0, 4).toString("hex"), "89504e47");

    const parked = await fetch(base + "/ax/v1/browser/sessions/" + sessionId + "/act", {
      method: "POST",
      headers: { authorization: "Bearer " + operator.token, "content-type": "application/json", ...nonce() },
      body: JSON.stringify({ kind: "send", selector: "#send" })
    });
    const parkedBody = await parked.json();
    assert.equal(parkedBody.parked, true);

    const unsigned = await fetch(base + "/ax/v1/browser/actions/" + parkedBody.approvalId + "/approve", {
      method: "POST",
      headers: { authorization: "Bearer " + operator.token, "content-type": "application/json", ...nonce() },
      body: JSON.stringify({ attestation: { token: "wrong" } })
    });
    assert.equal(unsigned.status, 403);

    const vision = await fetch(base + "/ax/v1/vision/browser", { headers: { authorization: "Bearer " + reader.token } });
    const visionBody = await vision.json();
    assert.equal(vision.status, 200);
    assert.equal(visionBody.available, true);
    assert.equal(visionBody.sessions.length, 1);
    assert.doesNotMatch(JSON.stringify(visionBody), /cookie|authorization|axg_/i);
  } finally {
    server.close();
    db.close();
  }
});

test("browser routes answer 503 when the capability is not attached", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(await readFile(new URL("../migrations/0012_ax_gateway.sql", import.meta.url), "utf8"));
  const gatewayRepository = createGatewayRepository({ query: queryFrom(db), now: () => NOW });
  await gatewayRepository.initialize();
  const app = express();
  app.use(express.json({ limit: "64kb" }));
  registerAxGateway(app, { enabled: true, repository: gatewayRepository, browser: null, now: () => NOW, log: quiet });
  const server = await new Promise(resolve => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  const base = "http://127.0.0.1:" + server.address().port;
  try {
    const issued = await issueClientToken({ repository: gatewayRepository, label: "reader", scopes: ["browser:read"] });
    const response = await fetch(base + "/ax/v1/browser", { headers: { authorization: "Bearer " + issued.token } });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, "browser_not_attached");
  } finally {
    server.close();
    db.close();
  }
});


test("two different owner approvals cannot execute the same consequential browser action twice", async () => {
  const { repository } = await browserStorage();
  const adapter = fakeAdapter();
  let releaseAction;
  const actionGate = new Promise(resolve => { releaseAction = resolve; });
  const originalAct = adapter.act.bind(adapter);
  adapter.act = async args => {
    await actionGate;
    return originalAct(args);
  };
  const browser = createAxBrowser({ repository, adapter, enabled: true, now, log: quiet });
  const { session } = await browser.createSession({ clientId: "gw-race" });
  await browser.navigate({ sessionId: session.id, url: "https://example.com/" });
  const parked = await browser.act({ sessionId: session.id, kind: "purchase", selector: "#buy" });
  assert.equal(parked.parked, true);

  const first = browser.approveAction({
    approvalId: parked.approvalId,
    attestation: { token: "owner-signed-1", statement: parked.statement },
    verifier: ownerVerifier
  });
  const second = browser.approveAction({
    approvalId: parked.approvalId,
    attestation: { token: "owner-signed-2", statement: parked.statement },
    verifier: ownerVerifier
  });

  const secondResult = await second;
  assert.equal(secondResult.ok, false);
  assert.equal(secondResult.code, "browser_approval_not_pending");
  releaseAction();
  const firstResult = await first;
  assert.equal(firstResult.ok, true, JSON.stringify(firstResult));
  assert.equal(adapter.calls.filter(call => call.type === "act").length, 1);
  assert.equal((await repository.getAction(parked.approvalId)).decision, "approved");
});
