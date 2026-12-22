import test from "node:test";
import assert from "node:assert/strict";
import { createShopifyReadAdapter } from "../drop-pilot-shopify-adapter.mjs";

const token = {
  access_token: "fixture-token",
  scope: "read_products,read_orders,read_inventory",
  shop: "2tanuk-yx.myshopify.com"
};
function vaultFor(value = token) {
  return { async get(key) { assert.equal(key, "shopify_tokens:2tanuk-yx.myshopify.com"); return value; } };
}
function response(data) {
  return { ok: true, async json() { return { data }; } };
}

test("Shopify adapter reads status and reports only read scopes", async () => {
  const adapter = createShopifyReadAdapter({ secretVault: vaultFor(), shop: "2tanuk-yx.myshopify.com" });
  assert.deepEqual(await adapter.readStatus(), {
    connected: true, scopesReady: true, accountLabel: "2tanuk-yx.myshopify.com"
  });
});

test("Shopify catalog uses bounded read-only GraphQL and allowlisted fields", async () => {
  const calls = [];
  const adapter = createShopifyReadAdapter({
    secretVault: vaultFor(), shop: "2tanuk-yx.myshopify.com",
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const body = JSON.parse(options.body);
      assert.match(body.query, /products\(/);
      assert.doesNotMatch(body.query, /mutation|customer|address|payment/i);
      return response({ products: { edges: [{ node: {
        id: "gid://shopify/Product/1", title: "Car Organizer", status: "ACTIVE",
        totalInventory: 12, vendor: "Supplier", onlineStoreUrl: "https://store.example/products/car-organizer",
        priceRangeV2: { minVariantPrice: { amount: "28.48", currencyCode: "USD" } }
      } }] } });
    }
  });
  const products = await adapter.readCatalog({ limit: 999 });
  assert.equal(products.length, 1);
  assert.equal(products[0].title, "Car Organizer");
  assert.equal(products[0].supplierCost, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.headers["X-Shopify-Access-Token"], "fixture-token");
  assert.equal(Object.keys(adapter).includes("publish"), false);
});

test("Shopify order report contains daily aggregates and no customer data", async () => {
  const adapter = createShopifyReadAdapter({
    secretVault: vaultFor(), shop: "2tanuk-yx.myshopify.com",
    now: () => new Date("2026-12-21T20:00:00.000Z"),
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      assert.match(body.query, /orders\(/);
      assert.doesNotMatch(body.query, /customer|email|address|lineItems/i);
      return response({ orders: { edges: [
        { node: { createdAt: "2026-12-20T10:00:00.000Z", totalPriceSet: { shopMoney: { amount: "28.48", currencyCode: "USD" } } } },
        { node: { createdAt: "2026-12-20T11:00:00.000Z", totalPriceSet: { shopMoney: { amount: "10.00", currencyCode: "USD" } } } }
      ] } });
    }
  });
  const metrics = await adapter.readPerformance();
  assert.deepEqual(metrics, [{
    date: "2026-12-20", views: null, clicks: null, orders: 2, revenue: 38.48, spend: 0, currency: "USD"
  }]);
});

test("missing token and missing read scope fail closed", async () => {
  const disconnected = createShopifyReadAdapter({ secretVault: vaultFor(null), shop: "2tanuk-yx.myshopify.com" });
  await assert.rejects(() => disconnected.readStatus(), /shopify_not_connected/);
  const missingScope = createShopifyReadAdapter({
    secretVault: vaultFor({ ...token, scope: "write_products" }),
    shop: "2tanuk-yx.myshopify.com"
  });
  await assert.rejects(() => missingScope.readCatalog(), /shopify_read_products_scope_missing/);
});
