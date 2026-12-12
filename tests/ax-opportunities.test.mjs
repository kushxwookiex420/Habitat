import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import express from "express";

import {
  createOpportunityRepositoryFromQuery,
  createOpportunityService,
  computeEconomics
} from "../ax-opportunities.mjs";
import { createGatewayRepository } from "../d1-gateway-repository.mjs";
import { issueClientToken, registerAxGateway } from "../ax-gateway.mjs";

const quiet = { log() {}, warn() {}, info() {}, error() {} };
const NOW = Date.parse("2026-12-05T02:00:00.000Z");
const at = () => new Date(NOW).toISOString();

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

async function pipelineStorage() {
  const db = new DatabaseSync(":memory:");
  db.exec(await readFile(new URL("../migrations/0022_ax_opportunities.sql", import.meta.url), "utf8"));
  const repository = createOpportunityRepositoryFromQuery({ query: queryFrom(db) });
  return { db, repository, service: createOpportunityService({ repository, iso: at, now: () => NOW }) };
}

const prospect = (overrides = {}) => ({
  kind: "website_demo",
  title: "Riverside Dental — no mobile layout",
  source: "manual research",
  sourceUrl: "https://example-dentist.test",
  evidence: [{ claim: "viewport meta missing on all pages", verified: true, source: "fetched HTML 2026-12-05", checkedAt: at() }],
  economics: { supplierCost: 0, shipping: 0, fees: 0, price: 1200 },
  confidence: 70,
  nextAction: "build a one-page demo",
  actor: "nexus:research-1",
  ...overrides
});

test("migration 0022 creates the pipeline tables and verifySchema reports a missing one", async () => {
  const { db, repository } = await pipelineStorage();
  assert.equal((await repository.verifySchema()).ok, true);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name);
  assert.ok(tables.includes("habitat_ax_opportunities"));
  assert.ok(tables.includes("habitat_ax_opportunity_events"));
  const missing = await createOpportunityRepositoryFromQuery({ query: queryFrom(new DatabaseSync(":memory:")) }).verifySchema();
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing, ["habitat_ax_opportunities", "habitat_ax_opportunity_events"]);
});

test("economics are arithmetic and an incomplete record is never treated as profitable", () => {
  const full = computeEconomics({ supplierCost: 8, shipping: 3.5, fees: 2.35, price: 29.99 });
  assert.equal(full.complete, true);
  assert.equal(full.totalCost, 13.85);
  assert.equal(full.margin, 16.14);
  assert.equal(full.viable, true);
  const incomplete = computeEconomics({ supplierCost: 8, price: 29.99 });
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.margin, null, "a missing input must not read as zero cost");
  assert.equal(incomplete.viable, false);
  const loss = computeEconomics({ supplierCost: 10, shipping: 5, fees: 2, price: 12 });
  assert.equal(loss.margin, -5);
  assert.equal(loss.viable, false);
});

test("an opportunity is stored, deduplicated and retrievable after the repository is rebuilt", async () => {
  const { db, repository, service } = await pipelineStorage();
  const created = await service.create(prospect());
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.created, true);
  assert.equal(created.opportunity.status, "research");
  assert.equal(created.opportunity.economics.margin, 1200);
  assert.equal(created.opportunity.evidence.length, 1);

  const duplicate = await service.create(prospect({ actor: "ax" }));
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.opportunity.id, created.opportunity.id);

  const total = db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_opportunities").all()[0].n;
  assert.equal(total, 1);

  // A process restart keeps nothing in memory: a new repository over the same database must read it.
  const rebuilt = createOpportunityService({ repository: createOpportunityRepositoryFromQuery({ query: queryFrom(db) }), iso: at });
  const readBack = await rebuilt.get(created.opportunity.id);
  assert.equal(readBack.ok, true);
  assert.equal(readBack.opportunity.title, prospect().title);
  assert.equal(readBack.opportunity.dedupeKey, created.opportunity.dedupeKey);
  assert.ok(readBack.events.length >= 1);
});

test("required fields are refused before anything is written", async () => {
  const { db, service } = await pipelineStorage();
  assert.equal((await service.create(prospect({ kind: "vibes" }))).code, "opportunity_kind_invalid");
  assert.equal((await service.create(prospect({ title: "  " }))).code, "opportunity_title_required");
  assert.equal((await service.create(prospect({ source: null }))).code, "opportunity_source_required");
  assert.equal((await service.create(prospect({ actor: "intruder" }))).code, "opportunity_actor_invalid");
  assert.equal((await service.create(prospect({ evidence: "not-a-list" }))).code, "opportunity_evidence_invalid");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_opportunities").all()[0].n, 0);
});

test("qualification requires a verified observation, and transitions follow the pipeline edges", async () => {
  const { service } = await pipelineStorage();
  const unverified = await service.create(prospect({
    title: "Unverified lead",
    evidence: [{ claim: "site looked broken", verified: false, source: "guess", checkedAt: at() }]
  }));
  const refused = await service.setStatus(unverified.opportunity.id, "qualified", { actor: "ax" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "opportunity_evidence_unverified");

  const created = await service.create(prospect());
  const skipped = await service.setStatus(created.opportunity.id, "approved", { actor: "owner" });
  assert.equal(skipped.code, "opportunity_transition_invalid");

  const qualified = await service.setStatus(created.opportunity.id, "qualified", { actor: "ax" });
  assert.equal(qualified.ok, true, JSON.stringify(qualified));
  assert.equal((await service.setStatus(created.opportunity.id, "prepared", { actor: "nexus:dev" })).ok, true);
  assert.equal((await service.setStatus(created.opportunity.id, "awaiting_approval", { actor: "ax" })).ok, true);

  const selfApproved = await service.setStatus(created.opportunity.id, "approved", { actor: "ax" });
  assert.equal(selfApproved.ok, false);
  assert.equal(selfApproved.code, "opportunity_owner_approval_required");

  const approved = await service.setStatus(created.opportunity.id, "approved", { actor: "owner:phone" });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(approved.opportunity.approvedBy, "owner:phone");
  assert.equal((await service.setStatus(created.opportunity.id, "contacted", { actor: "ax" })).code, "opportunity_owner_approval_required");
});

test("the summary counts approval load and only sums complete economics", async () => {
  const { service } = await pipelineStorage();
  const a = await service.create(prospect({ title: "A" }));
  await service.create(prospect({ title: "B", economics: { supplierCost: 5, price: 20 } }));
  await service.setStatus(a.opportunity.id, "qualified", { actor: "ax" });
  await service.setStatus(a.opportunity.id, "prepared", { actor: "ax" });
  await service.setStatus(a.opportunity.id, "awaiting_approval", { actor: "ax" });
  const summary = await service.summary();
  assert.equal(summary.total, 2);
  assert.equal(summary.statuses.awaiting_approval, 1);
  assert.equal(summary.statuses.research, 1);
  assert.equal(summary.awaitingApproval, 1);
  assert.equal(summary.measuredEconomics, 1, "only the record with complete costs contributes");
  assert.equal(summary.pipelineMargin, 1200);
});

test("gateway pipeline routes enforce auth, scope and owner approval", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(await readFile(new URL("../migrations/0012_ax_gateway.sql", import.meta.url), "utf8"));
  const gatewayRepository = createGatewayRepository({ query: queryFrom(db), now: () => NOW });
  await gatewayRepository.initialize();
  const { service } = await pipelineStorage();

  const app = express();
  app.use(express.json({ limit: "64kb" }));
  registerAxGateway(app, {
    enabled: true,
    repository: gatewayRepository,
    pipeline: service,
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
    assert.equal((await fetch(base + "/ax/v1/opportunities")).status, 401);

    const reader = await issueClientToken({ repository: gatewayRepository, label: "reader", scopes: ["pipeline:read"] });
    const writer = await issueClientToken({ repository: gatewayRepository, label: "writer", scopes: ["pipeline:read", "pipeline:write"] });
    const owner = await issueClientToken({ repository: gatewayRepository, label: "owner", scopes: ["pipeline:read", "pipeline:write", "pipeline:approve"] });

    const forbidden = await fetch(base + "/ax/v1/opportunities", { method: "POST", headers: headers(reader.token), body: JSON.stringify(prospect()) });
    assert.equal(forbidden.status, 403);

    const createdResponse = await fetch(base + "/ax/v1/opportunities", { method: "POST", headers: headers(writer.token), body: JSON.stringify(prospect()) });
    const created = await createdResponse.json();
    assert.equal(createdResponse.status, 201, JSON.stringify(created));
    const id = created.opportunity.id;
    assert.equal(created.opportunity.economics.margin, 1200);

    // A writer naming itself "owner" is still attributed to ax, so approval stays out of reach.
    const escalate = await fetch(base + "/ax/v1/opportunities/" + id + "/status", {
      method: "POST", headers: headers(writer.token), body: JSON.stringify({ status: "approved", actor: "owner:phone" })
    });
    assert.equal(escalate.status, 409, "approved is not reachable straight from research");

    for (const status of ["qualified", "prepared", "awaiting_approval"]) {
      const step = await fetch(base + "/ax/v1/opportunities/" + id + "/status", { method: "POST", headers: headers(writer.token), body: JSON.stringify({ status, actor: "owner:phone" }) });
      assert.equal(step.status, 200, status);
    }
    const approvalAttempt = await fetch(base + "/ax/v1/opportunities/" + id + "/status", { method: "POST", headers: headers(writer.token), body: JSON.stringify({ status: "approved", actor: "owner:phone" }) });
    assert.equal(approvalAttempt.status, 403);
    assert.equal((await approvalAttempt.json()).code, "opportunity_owner_approval_required");

    const approved = await fetch(base + "/ax/v1/opportunities/" + id + "/status", { method: "POST", headers: headers(owner.token), body: JSON.stringify({ status: "approved", actor: "owner:phone", note: "approved for demo build" }) });
    const approvedBody = await approved.json();
    assert.equal(approved.status, 200, JSON.stringify(approvedBody));
    assert.equal(approvedBody.opportunity.approvedBy, "owner:phone");

    const list = await fetch(base + "/ax/v1/opportunities?status=approved", { headers: { authorization: "Bearer " + reader.token } });
    const listBody = await list.json();
    assert.equal(listBody.count, 1);
    const summary = await fetch(base + "/ax/v1/opportunities/summary", { headers: { authorization: "Bearer " + reader.token } });
    assert.equal((await summary.json()).awaitingApproval, 0);
    const detail = await fetch(base + "/ax/v1/opportunities/" + id, { headers: { authorization: "Bearer " + reader.token } });
    assert.ok((await detail.json()).events.length >= 5);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
