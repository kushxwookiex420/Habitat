import { normalizeShopDomain, SHOPIFY_SCOPES } from "./shopify-oauth.mjs";

const API_VERSION = "2026-07";
const MAX_PAGE_SIZE = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

function safeShop(value) {
  const shop = normalizeShopDomain(value);
  if (!shop) throw new Error("shop_domain_invalid");
  return shop;
}
function tokenScopes(token) {
  return String(token?.scope || "").split(/[ ,]+/).filter(Boolean);
}
function safeDate(value) {
  const parsed = Date.parse(String(value || ""));
  if (!Number.isFinite(parsed)) throw new Error("date_invalid");
  return new Date(parsed).toISOString();
}

/**
 * Read-only Shopify Admin GraphQL adapter. It requests product and order aggregates only;
 * no customer, address, payment, fulfilment, mutation, or write scope is used.
 */
export function createShopifyReadAdapter({ secretVault, shop, fetchImpl = fetch, now = () => new Date() } = {}) {
  const domain = safeShop(shop);
  if (!secretVault || typeof secretVault.get !== "function") throw new Error("durable_shopify_vault_required");

  async function credentials() {
    const token = await secretVault.get("shopify_tokens:" + domain);
    if (!token?.access_token) throw Object.assign(new Error("shopify_not_connected"), { code: "shopify_not_connected" });
    return { token, scopes: tokenScopes(token) };
  }

  async function graphql(query, variables = {}) {
    const { token, scopes } = await credentials();
    if (!scopes.includes("read_products")) throw Object.assign(new Error("shopify_read_products_scope_missing"), { code: "shopify_read_products_scope_missing" });
    const response = await fetchImpl("https://" + domain + "/admin/api/" + API_VERSION + "/graphql.json", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": String(token.access_token)
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(15000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || (Array.isArray(payload.errors) && payload.errors.length)) {
      throw Object.assign(new Error("shopify_graphql_read_failed"), { code: "shopify_graphql_read_failed" });
    }
    return payload?.data || {};
  }

  return Object.freeze({
    async readStatus() {
      const { token, scopes } = await credentials();
      return {
        connected: true,
        scopesReady: SHOPIFY_SCOPES.filter(scope => scope.startsWith("read_")).every(scope => scopes.includes(scope)),
        accountLabel: domain
      };
    },

    async readCatalog({ limit = MAX_PAGE_SIZE } = {}) {
      const bounded = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(Number(limit) || MAX_PAGE_SIZE)));
      const data = await graphql(
        "query DropPilotCatalog($first: Int!) { products(first: $first, sortKey: UPDATED_AT, reverse: true) { edges { node { id title status totalInventory vendor onlineStoreUrl priceRangeV2 { minVariantPrice { amount currencyCode } } } } } }",
        { first: bounded }
      );
      const edges = data?.products?.edges;
      if (!Array.isArray(edges)) throw Object.assign(new Error("shopify_catalog_shape_invalid"), { code: "shopify_catalog_shape_invalid" });
      return edges.map(({ node }) => ({
        id: node?.id,
        title: node?.title,
        status: node?.status,
        inventory: node?.totalInventory,
        price: node?.priceRangeV2?.minVariantPrice?.amount,
        currency: node?.priceRangeV2?.minVariantPrice?.currencyCode,
        productUrl: node?.onlineStoreUrl,
        supplier: node?.vendor || null,
        supplierCost: null,
        shippingCost: null,
        evidenceCheckedAt: null
      }));
    },

    async readPerformance() {
      const { scopes } = await credentials();
      if (!scopes.includes("read_orders")) {
        throw Object.assign(new Error("shopify_read_orders_scope_missing"), { code: "shopify_read_orders_scope_missing" });
      }
      const end = new Date(now()).getTime();
      if (!Number.isFinite(end)) throw new Error("shopify_clock_invalid");
      const since = new Date(end - 30 * DAY_MS).toISOString();
      const data = await graphql(
        "query DropPilotOrderTotals($first: Int!, $query: String!) { orders(first: $first, sortKey: CREATED_AT, reverse: true, query: $query) { edges { node { createdAt totalPriceSet { shopMoney { amount currencyCode } } } } } }",
        { first: MAX_PAGE_SIZE, query: "created_at:>=" + since }
      );
      const edges = data?.orders?.edges;
      if (!Array.isArray(edges)) throw Object.assign(new Error("shopify_orders_shape_invalid"), { code: "shopify_orders_shape_invalid" });
      const daily = new Map();
      for (const edge of edges) {
        const createdAt = safeDate(edge?.node?.createdAt);
        const date = createdAt.slice(0, 10);
        const money = edge?.node?.totalPriceSet?.shopMoney || {};
        const revenue = Number(money.amount);
        if (!Number.isFinite(revenue)) continue;
        const row = daily.get(date) || { date, views: null, clicks: null, orders: 0, revenue: 0, spend: 0, currency: String(money.currencyCode || "USD") };
        row.orders += 1;
        row.revenue = Math.round((row.revenue + revenue) * 100) / 100;
        daily.set(date, row);
      }
      return [...daily.values()].sort((a, b) => a.date.localeCompare(b.date));
    }
  });
}
