/**
 * DropPilot operations read cycle.
 * Provider adapters are injected and expose read methods only. This module intentionally has no
 * publish, product-write, price-write, inventory-write, order-fulfilment or payment methods.
 * It can run with fixtures before any live credentials or provider connection exists.
 */
export const DROP_PILOT_POLICY = Object.freeze({
  mode: "read_only", spendCeilingUsd: 0, productionWrites: false,
  paidServices: false, publishAutomatically: false, supplierCommitments: false
});
const PROVIDERS = Object.freeze(["shopify", "tiktokShop", "metricool"]);
const MAX_PRODUCTS = 250;
const MAX_METRICS = 100;
function iso(value) {
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}
function boundedText(value, max = 240) {
  return typeof value === "string" ? value.replace(/[\r\n\t]/g, " ").trim().slice(0, max) : null;
}
function finiteNumber(value) {
  const number = Number(value);
  return value !== null && value !== undefined && value !== "" && Number.isFinite(number) ? number : null;
}
function safeProduct(product) {
  if (!product || typeof product !== "object" || Array.isArray(product)) return null;
  return {
    id: boundedText(product.id, 160), title: boundedText(product.title, 180),
    status: boundedText(product.status, 40), inventory: finiteNumber(product.inventory),
    price: finiteNumber(product.price), currency: boundedText(product.currency, 8),
    productUrl: boundedText(product.productUrl, 1000), supplier: boundedText(product.supplier, 120),
    supplierCost: finiteNumber(product.supplierCost), shippingCost: finiteNumber(product.shippingCost),
    evidenceCheckedAt: iso(product.evidenceCheckedAt)
  };
}
function safeMetrics(metrics) {
  if (!Array.isArray(metrics)) return [];
  return metrics.slice(0, MAX_METRICS).map(item => ({
    date: iso(item?.date), views: finiteNumber(item?.views), clicks: finiteNumber(item?.clicks),
    orders: finiteNumber(item?.orders), revenue: finiteNumber(item?.revenue),
    spend: finiteNumber(item?.spend), productId: boundedText(item?.productId, 160),
    postId: boundedText(item?.postId, 160)
  }));
}
async function readProvider(name, adapter, nowIso, maxProducts) {
  if (!adapter || typeof adapter !== "object") {
    return { provider: name, status: "not_configured", fetchedAt: null, catalog: [], metrics: [], error: "read_adapter_missing" };
  }
  const methods = ["readStatus", "readCatalog", "readPerformance"];
  if (!methods.some(method => typeof adapter[method] === "function")) {
    return { provider: name, status: "not_configured", fetchedAt: null, catalog: [], metrics: [], error: "read_methods_missing" };
  }
  const result = { provider: name, status: "partial", fetchedAt: nowIso, connection: null, catalog: [], metrics: [], error: null };
  try {
    if (typeof adapter.readStatus === "function") {
      const status = await adapter.readStatus();
      result.connection = { connected: status?.connected === true, scopesReady: status?.scopesReady === true, accountLabel: boundedText(status?.accountLabel, 120) };
    }
    if (typeof adapter.readCatalog === "function") {
      const catalog = await adapter.readCatalog({ limit: maxProducts });
      if (!Array.isArray(catalog)) throw new Error("catalog_response_invalid");
      result.catalog = catalog.slice(0, maxProducts).map(safeProduct).filter(Boolean);
    }
    if (typeof adapter.readPerformance === "function") {
      const metrics = await adapter.readPerformance();
      if (!Array.isArray(metrics)) throw new Error("performance_response_invalid");
      result.metrics = safeMetrics(metrics);
    }
    result.status = result.connection?.connected === false ? "disconnected" : "read_ok";
  } catch (error) {
    result.status = "read_failed";
    const code = String(error?.code || "provider_read_failed");
    result.error = /^[a-z0-9_.-]{1,80}$/i.test(code) ? code : "provider_read_failed";
    result.catalog = [];
    result.metrics = [];
  }
  return result;
}
/** Bounded collection cycle; output is allowlisted and never copies raw provider payloads. */
export async function runDropPilotReadOnlyCycle({ providers = {}, now = () => new Date().toISOString(), maxProducts = MAX_PRODUCTS } = {}) {
  const at = iso(typeof now === "function" ? now() : now);
  if (!at) throw new Error("A valid cycle timestamp is required.");
  const limit = Math.max(1, Math.min(MAX_PRODUCTS, Math.floor(Number(maxProducts) || MAX_PRODUCTS)));
  const results = {};
  for (const name of PROVIDERS) results[name] = await readProvider(name, providers[name], at, limit);
  const connected = PROVIDERS.filter(name => results[name].connection?.connected === true);
  const failed = PROVIDERS.filter(name => ["read_failed", "disconnected"].includes(results[name].status));
  return {
    ok: failed.length === 0, generatedAt: at, mode: DROP_PILOT_POLICY.mode,
    policy: { ...DROP_PILOT_POLICY }, providers: results,
    summary: {
      configuredProviders: PROVIDERS.filter(name => results[name].status !== "not_configured").length,
      connectedProviders: connected.length, failedProviders: failed,
      catalogProducts: PROVIDERS.reduce((sum, name) => sum + results[name].catalog.length, 0),
      performanceRows: PROVIDERS.reduce((sum, name) => sum + results[name].metrics.length, 0)
    },
    nextState: "monitoring_only_no_store_changes"
  };
}
