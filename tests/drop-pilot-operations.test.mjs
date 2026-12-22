import test from "node:test";
import assert from "node:assert/strict";
import { DROP_PILOT_POLICY, runDropPilotReadOnlyCycle } from "../drop-pilot-operations.mjs";
const NOW = "2026-12-21T20:00:00.000Z";

test("unconfigured providers are not presented as connected", async () => {
  const result = await runDropPilotReadOnlyCycle({ now: () => NOW });
  assert.equal(result.ok, true);
  assert.equal(result.summary.connectedProviders, 0);
  assert.equal(result.providers.shopify.status, "not_configured");
  assert.equal(result.nextState, "monitoring_only_no_store_changes");
});
test("policy fixes zero spend and disables write-like capabilities", () => {
  assert.equal(DROP_PILOT_POLICY.spendCeilingUsd, 0);
  assert.equal(DROP_PILOT_POLICY.productionWrites, false);
  assert.equal(DROP_PILOT_POLICY.paidServices, false);
  assert.equal(DROP_PILOT_POLICY.publishAutomatically, false);
  assert.equal(DROP_PILOT_POLICY.supplierCommitments, false);
});
test("only injected read methods run and output fields are allowlisted", async () => {
  const calls = [];
  const result = await runDropPilotReadOnlyCycle({ now: () => NOW, providers: { shopify: {
    async readStatus() { calls.push("status"); return { connected: true, scopesReady: true, accessToken: "must-not-leak" }; },
    async readCatalog({ limit }) { calls.push("catalog:" + limit); return [{ id: "p1", title: "Desk Lamp", status: "ACTIVE", inventory: 4, price: "29.99", productUrl: "https://store.example/products/lamp", accessToken: "secret", raw: { secret: true } }]; },
    async readPerformance() { calls.push("performance"); return [{ views: 120, clicks: 8, orders: 1, revenue: 29.99, spend: 0, privateCustomerEmail: "hidden@example.com" }]; },
    publish: async () => { throw new Error("must never be called"); }
  } } });
  assert.deepEqual(calls, ["status", "catalog:250", "performance"]);
  assert.equal(result.providers.shopify.status, "read_ok");
  assert.equal(result.providers.shopify.catalog[0].title, "Desk Lamp");
  assert.equal("accessToken" in result.providers.shopify.catalog[0], false);
  assert.equal("raw" in result.providers.shopify.catalog[0], false);
  assert.equal("privateCustomerEmail" in result.providers.shopify.metrics[0], false);
});
test("catalog size is bounded and malformed payloads fail closed", async () => {
  const result = await runDropPilotReadOnlyCycle({ now: () => NOW, maxProducts: 2, providers: { shopify: {
    async readCatalog({ limit }) { return Array.from({ length: limit + 4 }, (_, i) => ({ id: String(i), title: "Item " + i })); }
  } } });
  assert.equal(result.providers.shopify.catalog.length, 2);
  const malformed = await runDropPilotReadOnlyCycle({ now: () => NOW, providers: { shopify: { async readCatalog() { return { products: [] }; } } } });
  assert.equal(malformed.providers.shopify.status, "read_failed");
  assert.equal(malformed.providers.shopify.error, "catalog_response_invalid");
});
test("provider failures are isolated and partial results are discarded", async () => {
  const result = await runDropPilotReadOnlyCycle({ now: () => NOW, providers: {
    shopify: { async readCatalog() { return [{ id: "partial" }]; }, async readPerformance() { throw Object.assign(new Error("token=secret"), { code: "provider_unavailable" }); } },
    metricool: { async readStatus() { return { connected: true }; } }
  } });
  assert.equal(result.ok, false);
  assert.equal(result.providers.shopify.status, "read_failed");
  assert.deepEqual(result.providers.shopify.catalog, []);
  assert.equal(result.providers.shopify.error, "provider_unavailable");
  assert.equal(result.providers.metricool.status, "read_ok");
  assert.deepEqual(result.summary.failedProviders, ["shopify"]);
});
test("invalid timestamps are refused", async () => {
  await assert.rejects(() => runDropPilotReadOnlyCycle({ now: () => "not-a-date" }), /valid cycle timestamp/);
});
