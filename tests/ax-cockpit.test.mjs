import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import express from "express";

import { createCockpitRepositoryFromQuery } from "../ax-cockpit-repository.mjs";
import { createConsultService, createOpenAiProvider, CONSULT_MAX_DEPTH } from "../ax-consult.mjs";
import { createWorkSession } from "../ax-work-session.mjs";
import { createSupervisor, evaluateSignals } from "../ax-supervisor.mjs";
import { createGatewayRepository } from "../d1-gateway-repository.mjs";
import { issueClientToken, registerAxGateway } from "../ax-gateway.mjs";

const quiet = { log() {}, warn() {}, info() {}, error() {} };
const NOW = Date.parse("2026-12-05T00:00:00.000Z");
const at = () => new Date(NOW).toISOString();

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

async function cockpitStorage() {
  const db = new DatabaseSync(":memory:");
  db.exec(await readFile(new URL("../migrations/0021_ax_cockpit.sql", import.meta.url), "utf8"));
  const repository = createCockpitRepositoryFromQuery({ query: queryFrom(db) });
  return { db, repository };
}

function fakeProvider({ delayMs = 0, text = "Use a lease per task and assert the retry budget.", fail = false } = {}) {
  const calls = [];
  return {
    id: "fake",
    model: "fake-1",
    configured: true,
    calls,
    async call({ prompt, context, signal }) {
      calls.push({ prompt, context });
      if (delayMs) await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("consult_timeout")); }, { once: true });
      });
      if (fail) throw new Error("provider_down");
      return { text, model: "fake-1", usage: { total_tokens: 10 } };
    }
  };
}

test("migration 0021 creates every cockpit table and verifySchema reports a missing one", async () => {
  const { db, repository } = await cockpitStorage();
  const schema = await repository.verifySchema();
  assert.equal(schema.ok, true);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name);
  for (const name of ["habitat_ax_consults", "habitat_ax_work_sessions", "habitat_ax_session_checkpoints", "habitat_ax_session_decisions", "habitat_ax_session_facts", "habitat_ax_supervisor_incidents", "habitat_ax_control_flags"]) {
    assert.ok(tables.includes(name), name);
  }
  const empty = createCockpitRepositoryFromQuery({ query: queryFrom(new DatabaseSync(":memory:")) });
  const missing = await empty.verifySchema();
  assert.equal(missing.ok, false);
  assert.equal(missing.missing.length, 7);
});

test("no provider configured: the consultation is recorded as unconfigured and nothing is charged", async () => {
  const { repository } = await cockpitStorage();
  const service = createConsultService({ repository, providers: [], iso: at, log: quiet });
  assert.equal(service.status().configured, false);
  assert.match(service.status().cost, /\$0/);
  const result = await service.submit({ clientId: "gw", kind: "architecture_review", prompt: "Review the lease design", origin: "ax" });
  assert.equal(result.ok, false);
  assert.equal(result.status, 503);
  assert.equal(result.code, "consult_provider_unconfigured");
  const stored = await repository.getConsult(result.consultId);
  assert.equal(stored.status, "unconfigured");
  assert.equal(stored.attempts, 0);
});

test("a consultation is asynchronous, stored and retrievable, and never invents an answer", async () => {
  const { repository } = await cockpitStorage();
  const provider = fakeProvider();
  const completed = [];
  const service = createConsultService({ repository, providers: [provider], iso: at, onComplete: async consult => completed.push(consult), log: quiet });
  const submitted = await service.submit({ clientId: "gw", kind: "code_review", prompt: "Review the diff", origin: "nexus", context: { files: ["server.mjs"] } });
  assert.equal(submitted.status, 202);
  assert.equal(submitted.consult.status, "queued");
  await service.drain();
  const finished = await service.get(submitted.consult.id);
  assert.equal(finished.consult.status, "completed");
  assert.match(finished.consult.response.text, /lease per task/);
  assert.equal(finished.consult.response.model, "fake-1");
  assert.equal(finished.consult.attempts, 1);
  assert.equal(completed.length, 1);
  assert.deepEqual(provider.calls[0].context.files, ["server.mjs"]);
  assert.equal((await service.list({ limit: 5 })).count, 1);
});

test("a hanging provider times out, retries a bounded number of times, then fails honestly", async () => {
  const { repository } = await cockpitStorage();
  const provider = fakeProvider({ delayMs: 5000 });
  const service = createConsultService({ repository, providers: [provider], iso: at, timeoutMs: 30, maxAttempts: 2, log: quiet });
  const submitted = await service.submit({ clientId: "gw", kind: "debugging", prompt: "Why does it hang?", origin: "ax" });
  assert.equal(submitted.status, 202);
  await service.drain();
  const finished = await service.get(submitted.consult.id);
  assert.equal(finished.consult.status, "failed");
  assert.equal(finished.consult.error, "consult_timeout");
  assert.equal(finished.consult.attempts, 2);
  assert.equal(provider.calls.length, 2);
});

test("the depth guard blocks recursive AI-to-AI invocation", async () => {
  const { repository } = await cockpitStorage();
  const provider = fakeProvider();
  const service = createConsultService({ repository, providers: [provider], iso: at, maxDepth: CONSULT_MAX_DEPTH, log: quiet });
  const blocked = await service.submit({ clientId: "gw", kind: "analysis", prompt: "Ask another model", origin: "chatgpt", depth: CONSULT_MAX_DEPTH });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.code, "consult_depth_exceeded");
  assert.equal(provider.calls.length, 0);
  const allowed = await service.submit({ clientId: "gw", kind: "analysis", prompt: "Ask once", origin: "ax", depth: CONSULT_MAX_DEPTH - 1 });
  assert.equal(allowed.status, 202);
  await service.drain();
});

test("invalid origin, kind, prompt and actor are refused before storage", async () => {
  const { repository } = await cockpitStorage();
  const service = createConsultService({ repository, providers: [fakeProvider()], iso: at, log: quiet });
  assert.equal((await service.submit({ clientId: "gw", kind: "analysis", prompt: "x", origin: "router" })).code, "consult_origin_invalid");
  assert.equal((await service.submit({ clientId: "gw", kind: "vibes", prompt: "x", origin: "ax" })).code, "consult_kind_invalid");
  assert.equal((await service.submit({ clientId: "gw", kind: "analysis", prompt: "  ", origin: "ax" })).code, "consult_prompt_required");
  assert.equal((await service.submit({ clientId: "gw", kind: "analysis", prompt: "x".repeat(8001), origin: "ax" })).code, "consult_prompt_too_long");
  const sessions = createWorkSession({ repository, iso: at });
  const created = await sessions.ensure({ actor: "ax" });
  assert.equal((await sessions.checkpoint({ sessionId: created.session.id, actor: "intruder", summary: "nope" })).code, "session_actor_invalid");
});

test("checkpoints are append-only and the latest projection keeps decisions and facts apart", async () => {
  const { repository } = await cockpitStorage();
  const sessions = createWorkSession({ repository, iso: at, now: () => NOW });
  const created = await sessions.ensure({ actor: "owner", title: "Cockpit build", project: "habitat" });
  assert.equal(created.ok, true);

  const first = await sessions.checkpoint({ sessionId: created.session.id, actor: "ax", summary: "Phase A complete", priorities: ["Phase B"], verifiedFacts: ["1437 tests pass"] });
  const second = await sessions.checkpoint({ sessionId: created.session.id, actor: "nexus:dev-1", summary: "Phase C in progress", blockers: ["hosting RAM"] });
  assert.equal(first.checkpoint.sequence, 1);
  assert.equal(second.checkpoint.sequence, 2);

  const decision = await sessions.addDecision({ sessionId: created.session.id, actor: "owner", decision: "Keep browser flag off", rationale: "512 MB host" });
  await sessions.addDecision({ sessionId: created.session.id, actor: "owner", decision: "Browser flag stays off until a 1 GB host", supersedes: decision.decision.id });
  assert.equal((await sessions.addFact({ sessionId: created.session.id, actor: "ax", statement: "Chromium needs ~550 MB", verified: true })).code, "session_fact_source_required");
  await sessions.addFact({ sessionId: created.session.id, actor: "ax", statement: "Lean profile is ~273 MB", verified: true, source: "local live check" });
  await sessions.addFact({ sessionId: created.session.id, actor: "ax", statement: "Staging may fit the lean profile" });

  const latest = await sessions.latest({ sessionId: created.session.id });
  assert.equal(latest.context.summary, "Phase C in progress");
  assert.deepEqual(latest.context.blockers, ["hosting RAM"]);
  assert.equal(latest.context.decisions.length, 2);
  assert.deepEqual(latest.context.verifiedFacts, ["Lean profile is ~273 MB"]);
  assert.deepEqual(latest.context.assumptions, ["Staging may fit the lean profile"]);

  const history = await sessions.history({ sessionId: created.session.id });
  assert.equal(history.checkpoints.length, 2);
  assert.equal(history.checkpoints[0].sequence, 1);
  assert.match(history.note, /Append-only/);
});

test("automatic checkpoints are rate-limited but a manual one always lands", async () => {
  const { repository } = await cockpitStorage();
  const sessions = createWorkSession({ repository, iso: at, now: () => NOW });
  const { session } = await sessions.ensure({ actor: "owner" });
  const auto = await sessions.autoCheckpoint({ sessionId: session.id, milestone: "first", minIntervalMs: 60000 });
  assert.equal(auto.ok, true);
  const skipped = await sessions.autoCheckpoint({ sessionId: session.id, milestone: "second", minIntervalMs: 60000 });
  assert.equal(skipped.skipped, true);
  const manual = await sessions.checkpoint({ sessionId: session.id, actor: "owner", summary: "Owner checkpoint" });
  assert.equal(manual.ok, true);
  assert.equal(manual.checkpoint.sequence, 2);
});

test("supervision deduplicates a repeated problem, escalates severity and resolves recovery", async () => {
  const { repository } = await cockpitStorage();
  let signals = {
    habitat: { checked: true, reachable: false, httpStatus: 503 },
    approvals: { pending: 2 },
    phone: { everSeen: false }
  };
  const notifications = [];
  const supervisor = createSupervisor({ repository, collectSignals: async () => signals, notify: async event => notifications.push(event), iso: at, now: () => NOW, log: quiet });

  const first = await supervisor.scan();
  assert.equal(first.ok, true);
  assert.equal(first.created, 2);
  const second = await supervisor.scan();
  assert.equal(second.created, 0);
  assert.equal(second.repeated, 2);
  const open = await repository.listIncidents({ status: "open" });
  assert.equal(open.length, 2, "a repeated problem must not create a second row");
  assert.equal(open.find(item => item.fingerprint === "habitat:offline").occurrences, 2);
  assert.equal(notifications.filter(event => event.type === "incident_opened").length, 2);

  // A warning that becomes critical is escalated, not silently upgraded.
  signals = { ...signals, approvals: { pendingCritical: 1 } };
  const third = await supervisor.scan();
  assert.equal(third.escalated, 1);
  assert.equal(notifications.filter(event => event.type === "incident_escalated").length, 1);

  signals = { habitat: { checked: true, reachable: true, commit: "abc1234" }, phone: { everSeen: false } };
  const fourth = await supervisor.scan();
  assert.equal(fourth.resolved, 2);
  assert.equal((await supervisor.status()).open, 0);
  assert.equal(notifications.filter(event => event.type === "incident_resolved").length, 2);
});

test("the emergency stop halts supervision and new consultations until the owner clears it", async () => {
  const { repository } = await cockpitStorage();
  const supervisor = createSupervisor({ repository, collectSignals: async () => ({}), iso: at, now: () => NOW, log: quiet });
  const stopped = await supervisor.stop({ by: "owner:phone", reason: "runaway" });
  assert.equal(stopped.stopped, true);

  const scan = await supervisor.scan();
  assert.equal(scan.stopped, true);
  assert.equal(scan.scanned, false);

  const service = createConsultService({ repository, providers: [fakeProvider()], iso: at, log: quiet });
  const refused = await service.submit({ clientId: "gw", kind: "analysis", prompt: "do work", origin: "ax" });
  assert.equal(refused.code, "cockpit_emergency_stop");
  assert.equal(refused.status, 423);

  await supervisor.resume({ by: "owner:phone" });
  assert.equal((await service.submit({ clientId: "gw", kind: "analysis", prompt: "resume work", origin: "ax" })).status, 202);
  await service.drain();
});

test("a failed signal collection is reported, never treated as health", async () => {
  const { repository } = await cockpitStorage();
  const supervisor = createSupervisor({ repository, collectSignals: async () => { throw new Error("boom"); }, iso: at, log: quiet });
  const result = await supervisor.scan();
  assert.equal(result.ok, false);
  assert.equal(result.code, "supervisor_signals_failed");
});

test("evaluateSignals is deterministic and only reports observed signals", () => {
  const findings = evaluateSignals({ habitat: { checked: false } }, { now: NOW });
  assert.deepEqual(findings, []);
  const offline = evaluateSignals({ habitat: { checked: true, reachable: false } }, { now: NOW });
  assert.equal(offline.length, 1);
  assert.equal(offline[0].severity, "critical");
  assert.equal(offline[0].fingerprint, "habitat:offline");
  const stale = evaluateSignals({ phone: { everSeen: true, lastHeartbeatAt: new Date(NOW - 31 * 60000).toISOString() } }, { now: NOW });
  assert.equal(stale[0].severity, "warning");
  const security = evaluateSignals({ security: { unauthorizedAttempts: 3 } }, { now: NOW });
  assert.equal(security[0].severity, "critical");
});

test("the OpenAI provider is inert without a key and model, and sends no request", async () => {
  let called = 0;
  const fetchImpl = async () => { called++; throw new Error("must not be called"); };
  const unconfigured = createOpenAiProvider({ apiKey: "", model: "", fetchImpl });
  assert.equal(unconfigured.configured, false);
  await assert.rejects(unconfigured.call({ prompt: "x", context: {}, signal: undefined }), /openai_not_configured/);
  assert.equal(called, 0);

  const configured = createOpenAiProvider({ apiKey: "test-key-not-real", model: "test-model", fetchImpl: async (url, init) => {
    called++;
    assert.equal(url, "https://api.openai.com/v1/chat/completions");
    assert.match(init.headers.Authorization, /^Bearer test-key/);
    return { ok: true, json: async () => ({ model: "test-model", choices: [{ message: { content: "answer" } }], usage: { total_tokens: 5 } }) };
  } });
  const result = await configured.call({ prompt: "review", context: { a: 1 } });
  assert.equal(result.text, "answer");
  assert.equal(called, 1);
});

test("gateway cockpit routes enforce auth, scope and the emergency stop", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(await readFile(new URL("../migrations/0012_ax_gateway.sql", import.meta.url), "utf8"));
  const gatewayRepository = createGatewayRepository({ query: queryFrom(db), now: () => NOW });
  await gatewayRepository.initialize();
  const { repository } = await cockpitStorage();
  const consults = createConsultService({ repository, providers: [], iso: at, log: quiet });
  const sessions = createWorkSession({ repository, iso: at, now: () => NOW });
  const supervisor = createSupervisor({ repository, collectSignals: async () => ({ habitat: { checked: true, reachable: true } }), iso: at, now: () => NOW, log: quiet });

  const app = express();
  app.use(express.json({ limit: "64kb" }));
  registerAxGateway(app, {
    enabled: true,
    repository: gatewayRepository,
    cockpit: { repository, consults, sessions, supervisor },
    ownerVerifier: null,
    now: () => NOW,
    log: quiet
  });
  const server = await new Promise(resolve => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  const base = "http://127.0.0.1:" + server.address().port;
  const headers = token => ({ authorization: "Bearer " + token, "content-type": "application/json", "x-ax-nonce": "n" + randomBytes(12).toString("hex"), "x-ax-timestamp": String(NOW) });
  try {
    assert.equal((await fetch(base + "/ax/v1/cockpit")).status, 401);

    const reader = await issueClientToken({ repository: gatewayRepository, label: "reader", scopes: ["cockpit:read"] });
    const writer = await issueClientToken({ repository: gatewayRepository, label: "writer", scopes: ["cockpit:read", "cockpit:write"] });
    const operator = await issueClientToken({ repository: gatewayRepository, label: "operator", scopes: ["cockpit:read", "cockpit:operate"] });

    assert.equal((await fetch(base + "/ax/v1/supervisor/scan", { method: "POST", headers: headers(reader.token) })).status, 403);

    const session = await fetch(base + "/ax/v1/session", { method: "POST", headers: headers(writer.token), body: JSON.stringify({ title: "Gateway session", actor: "ax" }) });
    const sessionBody = await session.json();
    assert.equal(session.status, 200, JSON.stringify(sessionBody));
    const sessionId = sessionBody.session.id;

    const checkpoint = await fetch(base + "/ax/v1/session/checkpoints", {
      method: "POST",
      headers: headers(writer.token),
      body: JSON.stringify({ sessionId, actor: "nexus:dev", summary: "Gateway checkpoint", priorities: ["finish cockpit"] })
    });
    assert.equal(checkpoint.status, 201);

    const readSession = await fetch(base + "/ax/v1/session?sessionId=" + encodeURIComponent(sessionId), { headers: { authorization: "Bearer " + reader.token } });
    const readBody = await readSession.json();
    assert.equal(readBody.context.summary, "Gateway checkpoint");

    const consult = await fetch(base + "/ax/v1/consult", {
      method: "POST",
      headers: headers(writer.token),
      body: JSON.stringify({ kind: "architecture_review", prompt: "review", origin: "ax", sessionId })
    });
    assert.equal(consult.status, 503);
    assert.equal((await consult.json()).code, "consult_provider_unconfigured");

    const scan = await fetch(base + "/ax/v1/supervisor/scan", { method: "POST", headers: headers(operator.token) });
    assert.equal(scan.status, 200);
    assert.equal((await scan.json()).scanned, true);

    const stop = await fetch(base + "/ax/v1/supervisor/stop", { method: "POST", headers: headers(operator.token), body: JSON.stringify({ reason: "gateway test" }) });
    assert.equal(stop.status, 200);
    const stopped = await fetch(base + "/ax/v1/supervisor/scan", { method: "POST", headers: headers(operator.token) });
    assert.equal((await stopped.json()).stopped, true);

    const summary = await fetch(base + "/ax/v1/cockpit", { headers: { authorization: "Bearer " + reader.token } });
    const summaryBody = await summary.json();
    assert.equal(summaryBody.cockpit.ai.configured, false);
    assert.equal(summaryBody.cockpit.supervision.stopped, true);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
