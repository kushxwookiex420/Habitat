/**
 * DropPilot income operating engine.
 *
 * This module turns read-only catalog evidence and verified sales records into an operational cycle:
 *
 *   DETECT -> DIAGNOSE -> ASSIGN -> EXECUTE (prepare only) -> TEST -> VERIFY -> RECORD -> RECOVER
 *
 * It reuses Habitat's existing systems instead of duplicating them:
 *   - `scripts/rank-droppilot-products.mjs` remains the only verified supplier-economics gate;
 *   - `ax-finance.mjs` remains the verified cash ledger summary;
 *   - `ax-opportunities.mjs` remains the durable opportunity pipeline and owner approval gate;
 *   - `agent-roles.mjs` supplies logical role labels (none is claimed deployed);
 *   - agent workloads are emitted as existing `agent.run` directives with stable idempotency keys.
 *
 * Safety rules enforced here:
 *   - a public selling price minus the old manifest's bookkeeping unit cost is a "bookkeeping spread",
 *     never verified profit, revenue, or a validated product;
 *   - missing costs make contribution profit null, never zero;
 *   - no action edits the store, publishes content, spends money, or approves itself;
 *   - every consequential action is prepared for owner approval and records `externalEffect: false`.
 */
import { createHash } from "node:crypto";
import {
  evaluateProductVariants,
  evaluateManifestFreshness,
  normalizeCategory,
  MIN_NET_PROFIT_PER_ORDER,
  MIN_NET_MARGIN_PERCENT
} from "./scripts/rank-droppilot-products.mjs";
import { summarizeFinance } from "./ax-finance.mjs";
import { AGENT_ROLES } from "./agent-roles.mjs";

export const INCOME_CURRENCY = "USD";
export const INCOME_STAGES = Object.freeze([
  "DETECT", "DIAGNOSE", "ASSIGN", "EXECUTE", "TEST", "VERIFY", "RECORD", "RECOVER"
]);
export const RESEARCH_FILTERS = Object.freeze({
  minPriceCents: 2000,
  maxPriceCents: 15000,
  minSpreadCents: 1500,
  minSpreadPct: 30
});

const DEFAULT_TITLE = "DropPilot";
const TASK_SAFE = /^[A-Za-z0-9._-]{1,64}$/;

function hash(value, length = 24) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, length);
}

function clean(value, max = 200) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/\s+/g, " ").trim().slice(0, max);
}

function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function centsFrom(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = typeof value === "string" ? Number(value.replace(/[^0-9.-]/g, "")) : Number(value);
  if (!Number.isFinite(number) || number < 0) return null;
  return Math.round(number * 100);
}

function isoFrom(value) {
  if (!value) return null;
  const time = Date.parse(String(value));
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function moneyText(cents) {
  if (cents === null || cents === undefined) return "unknown";
  return "$" + (Number(cents) / 100).toFixed(2);
}

function normalizeSnapshot(snapshot) {
  if (Array.isArray(snapshot)) return { fetchedAt: null, sourceUrl: null, storeUrl: null, products: snapshot };
  const raw = snapshot && typeof snapshot === "object" ? snapshot : {};
  return {
    fetchedAt: isoFrom(raw.fetchedAt),
    sourceUrl: clean(raw.sourceUrl, 500) || null,
    storeUrl: clean(raw.storeUrl || raw.store, 300) || null,
    products: Array.isArray(raw.products) ? raw.products : []
  };
}

function normalizeManifest(manifest) {
  if (Array.isArray(manifest)) {
    return { generatedAt: null, store: DEFAULT_TITLE, storeUrl: null, products: manifest };
  }
  const raw = manifest && typeof manifest === "object" ? manifest : {};
  return {
    generatedAt: isoFrom(raw.generatedAt),
    store: clean(raw.store, 120) || DEFAULT_TITLE,
    storeUrl: clean(raw.storeUrl, 300) || null,
    products: Array.isArray(raw.products) ? raw.products : []
  };
}

function normalizeEnrichment(enrichment) {
  if (Array.isArray(enrichment)) return enrichment;
  return Array.isArray(enrichment?.products) ? enrichment.products : [];
}

/** Normalize one public Shopify product without claiming Admin-only fields. */
export function normalizePublicProduct(product, { storeUrl = null } = {}) {
  const handle = clean(product?.handle, 300);
  const variants = (Array.isArray(product?.variants) ? product.variants : []).map((variant) => {
    const priceCents = centsFrom(variant?.price ?? variant?.minVariantPrice);
    const available = variant?.available === true || variant?.availableForSale === true;
    return {
      shopifyVariantId: clean(variant?.shopifyVariantId, 180)
        || (variant?.id !== undefined && variant?.id !== null ? "gid://shopify/ProductVariant/" + variant.id : null),
      title: clean(variant?.title, 160) || "Default",
      sku: clean(variant?.sku, 120) || null,
      priceCents,
      available
    };
  });
  const prices = variants.map((variant) => variant.priceCents).filter((value) => value !== null);
  const availableVariantCount = variants.filter((variant) => variant.available).length;
  const availabilityState = variants.length === 0
    ? "none"
    : availableVariantCount === 0
      ? "none"
      : availableVariantCount === variants.length
        ? "all"
        : "partial";
  const numericId = product?.id !== undefined && product?.id !== null
    ? String(product.id)
    : (String(product?.shopifyProductId || "").match(/Product\/(\d+)/)?.[1] || null);
  return {
    handle,
    title: clean(product?.title, 300) || handle,
    shopifyProductId: numericId ? "gid://shopify/Product/" + numericId : null,
    productUrl: handle && storeUrl ? String(storeUrl).replace(/\/+$/, "") + "/products/" + encodeURIComponent(handle) : null,
    productType: clean(product?.product_type ?? product?.productType, 120) || "",
    tags: Array.isArray(product?.tags) ? product.tags.map((tag) => clean(tag, 80)).filter(Boolean) : (clean(product?.tags, 300) ? [clean(product.tags, 300)] : []),
    publishedAt: isoFrom(product?.published_at ?? product?.publishedAt),
    updatedAt: isoFrom(product?.updated_at ?? product?.updatedAt),
    variants,
    variantCount: variants.length,
    availableVariantCount,
    availability: availabilityState,
    priceMinCents: prices.length ? Math.min(...prices) : null,
    priceMaxCents: prices.length ? Math.max(...prices) : null,
    currency: INCOME_CURRENCY
  };
}

function catalogProducts(snapshot, storeUrl) {
  const doc = normalizeSnapshot(snapshot);
  const seen = new Set();
  const duplicates = [];
  const products = [];
  for (const raw of doc.products) {
    const normalized = normalizePublicProduct(raw, { storeUrl: storeUrl || doc.storeUrl });
    if (!normalized.handle) continue;
    if (seen.has(normalized.handle)) {
      duplicates.push(normalized.handle);
      continue;
    }
    seen.add(normalized.handle);
    products.push(normalized);
  }
  return { ...doc, storeUrl: storeUrl || doc.storeUrl, products, duplicates };
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function researchRiskFlags(candidate) {
  const flags = [];
  const text = candidate.title;
  if (/graded|\bpsa\b|mystery|collectible|rookie/i.test(text)) flags.push("collectible_or_graded");
  if (candidate.sellingPriceCents >= 15000 || /world map|globe|lamp|glass|crystal|mattress|furniture|backpack/i.test(text)) {
    flags.push("high_ticket_or_fragile");
  }
  if (candidate.variantCount === 1) flags.push("single_variant");
  return flags;
}

/**
 * Rank bookkeeping candidates for research only. No demand, supplier reliability, or shipping
 * evidence exists in the public snapshot, so the score is explicitly not a profit or demand score.
 */
export function rankResearchCandidates(candidates = [], { limit = 25 } = {}) {
  const eligible = (Array.isArray(candidates) ? candidates : []).filter((candidate) =>
    candidate &&
    candidate.availability === "all" &&
    candidate.sellingPriceCents >= RESEARCH_FILTERS.minPriceCents &&
    candidate.sellingPriceCents <= RESEARCH_FILTERS.maxPriceCents &&
    candidate.bookkeepingSpreadCents >= RESEARCH_FILTERS.minSpreadCents &&
    candidate.bookkeepingSpreadPct >= RESEARCH_FILTERS.minSpreadPct
  );
  const scored = eligible.map((candidate) => {
    const absoluteScore = Math.min(100, (candidate.bookkeepingSpreadCents / 5000) * 100);
    const percentScore = Math.min(100, candidate.bookkeepingSpreadPct);
    const availabilityScore = candidate.variantCount > 0
      ? (candidate.availableVariantCount / candidate.variantCount) * 100
      : 0;
    const simplicityScore = candidate.variantCount <= 3 ? 100 : candidate.variantCount <= 10 ? 70 : 50;
    const risks = researchRiskFlags(candidate);
    let score = percentScore * 0.35 + absoluteScore * 0.35 + availabilityScore * 0.15 + simplicityScore * 0.15;
    if (risks.includes("collectible_or_graded")) score -= 15;
    if (risks.includes("high_ticket_or_fragile")) score -= 10;
    if (risks.includes("single_variant")) score -= 2;
    return {
      ...candidate,
      verifiedEconomics: false,
      researchPriorityScore: round2(Math.max(0, score)),
      riskFlags: ["no_verified_supplier_quote", "no_demand_evidence", ...risks],
      scoreBasis: "observable catalog availability, bookkeeping spread and variant simplicity only; not demand or verified profit"
    };
  }).sort((left, right) =>
    right.researchPriorityScore - left.researchPriorityScore ||
    right.bookkeepingSpreadCents - left.bookkeepingSpreadCents ||
    left.handle.localeCompare(right.handle)
  );
  return scored.slice(0, Math.max(0, Number(limit) || 25));
}

/**
 * Read-only catalog audit. It separates:
 *   - observed public facts (price, variants, availability);
 *   - bookkeeping spread from the old manifest's unverified unit cost;
 *   - verified economics that pass the existing supplier-evidence gate (usually zero here).
 */
export function auditCatalog({ snapshot, manifest, enrichment = { products: [] }, now = Date.now() } = {}) {
  const manifestDoc = normalizeManifest(manifest);
  const baseStoreUrl = normalizeSnapshot(snapshot).storeUrl || manifestDoc.storeUrl;
  const live = catalogProducts(snapshot, baseStoreUrl);
  const storeUrl = live.storeUrl || manifestDoc.storeUrl;
  const manifestProducts = manifestDoc.products;
  const byHandle = new Map(manifestProducts.filter((item) => clean(item?.handle)).map((item) => [String(item.handle), item]));
  const liveByHandle = new Map(live.products.map((product) => [product.handle, product]));
  const matched = live.products.filter((product) => byHandle.has(product.handle));
  const newLive = live.products.filter((product) => !byHandle.has(product.handle));
  const delisted = manifestProducts.filter((item) => clean(item?.handle) && !liveByHandle.has(String(item.handle)));
  const priceChanges = [];
  for (const product of matched) {
    const oldPrice = centsFrom(byHandle.get(product.handle)?.minVariantPrice);
    if (oldPrice !== null && product.priceMinCents !== null && oldPrice !== product.priceMinCents) {
      priceChanges.push({
        handle: product.handle,
        title: product.title,
        manifestPriceCents: oldPrice,
        livePriceCents: product.priceMinCents,
        deltaCents: product.priceMinCents - oldPrice
      });
    }
  }

  const availability = { all: 0, partial: 0, none: 0 };
  for (const product of live.products) availability[product.availability] += 1;
  const soldOut = live.products.filter((product) => product.availability === "none").map((product) => ({
    handle: product.handle, title: product.title, productUrl: product.productUrl,
    variantCount: product.variantCount, availableVariantCount: 0
  }));
  const partialStock = live.products.filter((product) => product.availability === "partial").map((product) => ({
    handle: product.handle, title: product.title, productUrl: product.productUrl,
    variantCount: product.variantCount, availableVariantCount: product.availableVariantCount
  }));

  const allPrices = live.products.flatMap((product) => product.variants.map((variant) => variant.priceCents)).filter((value) => value !== null);
  const categoryCounts = {};
  for (const product of live.products) {
    const category = normalizeCategory(product.title, product.productType);
    categoryCounts[category] = (categoryCounts[category] || 0) + 1;
  }

  const bookkeepingPool = [];
  for (const product of matched) {
    const manifestProduct = byHandle.get(product.handle);
    const recordedCostCents = centsFrom(manifestProduct?.shopifyUnitCostMin ?? manifestProduct?.shopifyUnitCost);
    if (recordedCostCents === null || recordedCostCents <= 0 || product.priceMinCents === null) continue;
    const spreadCents = product.priceMinCents - recordedCostCents;
    const spreadPct = product.priceMinCents > 0 ? round2((spreadCents / product.priceMinCents) * 100) : null;
    bookkeepingPool.push({
      handle: product.handle,
      title: product.title,
      productUrl: product.productUrl,
      shopifyProductId: product.shopifyProductId,
      category: normalizeCategory(product.title, product.productType),
      productType: product.productType,
      sellingPriceCents: product.priceMinCents,
      bookkeepingUnitCostCents: recordedCostCents,
      bookkeepingSpreadCents: spreadCents,
      bookkeepingSpreadPct: spreadPct,
      availability: product.availability,
      availableVariantCount: product.availableVariantCount,
      variantCount: product.variantCount,
      bookkeepingCostSource: {
        generatedAt: manifestDoc.generatedAt,
        field: "shopifyUnitCostMin",
        verified: false,
        note: "Recorded Shopify unit cost in an old manifest; not a verified live supplier quote."
      },
      label: "BOOKKEEPING_SPREAD_UNVERIFIED",
      verifiedEconomics: false
    });
  }
  const researchCandidates = rankResearchCandidates(bookkeepingPool, { limit: 25 });
  // The legacy classifier checks storage words before car words, so a car organizer can be labelled
  // home_storage. The content lane is still automotive when the title or product type says car/auto.
  const isAutomotive = (candidate) => candidate.category === "car_accessories" ||
    /\b(car|auto|automotive|vehicle)\b/i.test(candidate.title + " " + (candidate.productType || ""));
  const automotive = researchCandidates.find(isAutomotive);
  const selectedResearchCandidate = automotive
    ? { ...automotive, selectionBasis: "highest-scoring all-variant-available candidate in the existing automotive content lane" }
    : (researchCandidates[0] ? { ...researchCandidates[0], selectionBasis: "highest-scoring all-variant-available research candidate" } : null);

  const manifestFreshness = manifestDoc.generatedAt || manifestProducts.length
    ? evaluateManifestFreshness({ generatedAt: manifestDoc.generatedAt }, now)
    : { fresh: false, ageHours: null };
  const enrichmentList = normalizeEnrichment(enrichment);
  const enrichmentById = new Map();
  const enrichmentByHandle = new Map();
  for (const record of enrichmentList) {
    if (record?.shopifyProductId) enrichmentById.set(String(record.shopifyProductId), record);
    if (record?.handle) enrichmentByHandle.set(String(record.handle), record);
  }
  const verifiedResults = [];
  for (const item of manifestProducts) {
    const record = enrichmentById.get(String(item?.shopifyProductId || "")) || enrichmentByHandle.get(String(item?.handle || ""));
    if (!record) continue;
    const result = evaluateProductVariants(item, record);
    const fresh = manifestFreshness.fresh;
    const bound = fresh ? result : {
      ...result,
      eligibleForRanking: false,
      decision: "HOLD_FOR_EVIDENCE",
      missing: [...new Set([...(result.missing || []), "manifestSnapshotFreshness (<=24 hours)"])]
    };
    // Variant evaluation keeps profit/margin on each variant decision. Expose the worst-case
    // sellable variant at the top level so verified candidates have one reviewable figure.
    const variantProfits = (Array.isArray(bound.variantDecisions) ? bound.variantDecisions : [])
      .map((decision) => decision?.estimatedNetProfitPerOrder)
      .filter((value) => typeof value === "number" && Number.isFinite(value));
    const variantMargins = (Array.isArray(bound.variantDecisions) ? bound.variantDecisions : [])
      .map((decision) => decision?.estimatedNetMarginPercent)
      .filter((value) => typeof value === "number" && Number.isFinite(value));
    const worstCase = variantProfits.length
      ? {
          estimatedNetProfitPerOrder: Math.min(...variantProfits),
          estimatedNetMarginPercent: variantMargins.length ? Math.min(...variantMargins) : bound.estimatedNetMarginPercent ?? null
        }
      : {};
    verifiedResults.push({
      ...bound,
      ...worstCase,
      handle: clean(item?.handle, 300) || null,
      productType: clean(item?.productType, 120)
    });
  }
  const verifiedEligible = verifiedResults.filter((result) => result.eligibleForRanking === true);

  return {
    ok: true,
    generatedAt: new Date(now).toISOString(),
    store: manifestDoc.store,
    storeUrl,
    sources: {
      snapshotUrl: live.sourceUrl,
      snapshotFetchedAt: live.fetchedAt,
      manifestGeneratedAt: manifestDoc.generatedAt,
      manifestFresh: manifestFreshness.fresh,
      manifestAgeHours: manifestFreshness.ageHours,
      enrichmentRecordCount: enrichmentList.length
    },
    catalog: {
      productCount: live.products.length,
      variantCount: live.products.reduce((sum, product) => sum + product.variantCount, 0),
      duplicateHandleCount: live.duplicates.length,
      availability,
      soldOutCount: soldOut.length,
      partialStockCount: partialStock.length,
      soldOut,
      partialStock,
      priceCents: {
        min: allPrices.length ? Math.min(...allPrices) : null,
        median: median(allPrices),
        max: allPrices.length ? Math.max(...allPrices) : null
      },
      categoryCounts
    },
    manifestComparison: {
      manifestProductCount: manifestProducts.length,
      matchedLiveCount: matched.length,
      newLiveCount: newLive.length,
      newLiveHandles: newLive.map((product) => product.handle),
      delistedFromLiveCount: delisted.length,
      delistedHandles: delisted.map((item) => String(item.handle)),
      minPriceChangeCount: priceChanges.length,
      minPriceChanges: priceChanges
    },
    bookkeeping: {
      label: "BOOKKEEPING_SPREAD_UNVERIFIED",
      verified: false,
      candidateCount: bookkeepingPool.length,
      topBookkeepingSpreadCents: bookkeepingPool.reduce((best, item) => Math.max(best, item.bookkeepingSpreadCents), 0),
      topCandidates: researchCandidates,
      note: "Selling price minus the manifest's recorded Shopify unit cost. It excludes verified supplier shipping, fees, refunds and demand; it is not profit."
    },
    verifiedEconomics: {
      eligibleCount: verifiedEligible.length,
      evaluatedCount: verifiedResults.length,
      heldCount: verifiedResults.length - verifiedEligible.length,
      minimumProfitPerOrderCents: Math.round(MIN_NET_PROFIT_PER_ORDER * 100),
      minimumMarginPercent: MIN_NET_MARGIN_PERCENT,
      candidates: verifiedEligible.slice(0, 25),
      note: "Only enrichment with verified:true, HTTPS evidenceUrl, fresh evidenceCheckedAt, per-variant supplier stock and passing profit/margin floors can enter this list."
    },
    researchCandidates,
    selectedResearchCandidate,
    missingEvidence: [
      "verified live supplier quote and per-variant stock",
      "verified supplier shipping cost and lead time",
      "platform/payment fee evidence",
      "demand/traffic evidence",
      "Shopify order and refund records",
      "checkout completion evidence"
    ]
  };
}

/** Compare two public snapshots to detect catalog changes worth a work item. */
export function diffCatalog(previousSnapshot, currentSnapshot, { storeUrl = null } = {}) {
  const current = catalogProducts(currentSnapshot, storeUrl);
  if (!previousSnapshot) {
    return {
      hasPrevious: false, baselineOnly: true,
      newProducts: [], delistedProducts: [], priceChanges: [], availabilityChanges: [],
      unchangedCount: current.products.length
    };
  }
  const previous = catalogProducts(previousSnapshot, storeUrl || current.storeUrl);
  const prevByHandle = new Map(previous.products.map((product) => [product.handle, product]));
  const currByHandle = new Map(current.products.map((product) => [product.handle, product]));
  const newProducts = current.products.filter((product) => !prevByHandle.has(product.handle))
    .map((product) => ({ handle: product.handle, title: product.title, priceMinCents: product.priceMinCents, availability: product.availability }));
  const delistedProducts = previous.products.filter((product) => !currByHandle.has(product.handle))
    .map((product) => ({ handle: product.handle, title: product.title }));
  const priceChanges = [];
  const availabilityChanges = [];
  let unchangedCount = 0;
  for (const product of current.products) {
    const before = prevByHandle.get(product.handle);
    if (!before) continue;
    const priceChanged = before.priceMinCents !== product.priceMinCents;
    const availabilityChanged = before.availability !== product.availability || before.availableVariantCount !== product.availableVariantCount;
    if (priceChanged) {
      priceChanges.push({
        handle: product.handle, title: product.title,
        fromCents: before.priceMinCents, toCents: product.priceMinCents,
        deltaCents: before.priceMinCents !== null && product.priceMinCents !== null ? product.priceMinCents - before.priceMinCents : null
      });
    }
    if (availabilityChanged) {
      availabilityChanges.push({
        handle: product.handle, title: product.title,
        from: { state: before.availability, available: before.availableVariantCount, total: before.variantCount },
        to: { state: product.availability, available: product.availableVariantCount, total: product.variantCount }
      });
    }
    if (!priceChanged && !availabilityChanged) unchangedCount += 1;
  }
  return {
    hasPrevious: true, baselineOnly: false,
    newProducts, delistedProducts, priceChanges, availabilityChanges, unchangedCount
  };
}

function normalizeTraffic(traffic, ordersCount) {
  const unavailable = (reason) => ({
    verified: false, sessions: null, orders: ordersCount, conversionPct: null,
    source: null, reason
  });
  if (!traffic || typeof traffic !== "object") return unavailable("traffic_evidence_missing");
  const evidence = Array.isArray(traffic.evidence) ? traffic.evidence.map((item) => clean(item, 300)).filter(Boolean) : [];
  const sessions = Number(traffic.sessions);
  const source = clean(traffic.source, 200);
  if (!Number.isInteger(sessions) || sessions < 0) return unavailable("traffic_sessions_invalid");
  if (!source || evidence.length === 0) return unavailable("traffic_source_or_evidence_missing");
  return {
    verified: true,
    sessions,
    orders: ordersCount,
    conversionPct: sessions > 0 ? round2((ordersCount / sessions) * 100) : null,
    source,
    evidence,
    reason: sessions > 0 ? null : "no_sessions_recorded"
  };
}

/**
 * Actual sales ledger. An order is only "verified" when it has evidence and every cost field
 * (product cost, shipping, transaction fees) is an explicit non-negative integer of cents.
 * Missing costs make contribution profit null, not zero.
 */
export function summarizeSalesLedger({ orders = [], traffic = null, now = Date.now() } = {}) {
  const source = Array.isArray(orders) ? orders : [];
  const countedStatuses = new Set(["paid", "fulfilled", "partially_refunded", "refunded"]);
  const rejected = [];
  const incomplete = [];
  let orderCount = 0;
  let grossSalesCents = 0;
  let refundsCents = 0;
  let productCostsCents = 0;
  let shippingCostsCents = 0;
  let transactionFeeCents = 0;
  let completeCount = 0;
  const missingByField = new Set();

  for (const raw of source) {
    const id = clean(raw?.id, 120);
    if (!id) { rejected.push({ id: null, code: "order_id_required" }); continue; }
    const placedAt = isoFrom(raw?.placedAt);
    const currency = clean(raw?.currency, 3).toUpperCase();
    const status = clean(raw?.status, 30).toLowerCase();
    const evidence = Array.isArray(raw?.evidence) ? raw.evidence.map((item) => clean(item, 300)).filter(Boolean) : [];
    if (!placedAt) { rejected.push({ id, code: "order_placed_at_invalid" }); continue; }
    if (!/^[A-Z]{3}$/.test(currency)) { rejected.push({ id, code: "order_currency_invalid" }); continue; }
    if (!countedStatuses.has(status)) { rejected.push({ id, code: "order_not_verified_sale", status }); continue; }
    if (evidence.length === 0) { rejected.push({ id, code: "order_evidence_required" }); continue; }

    const moneyFields = ["grossCents", "refundCents", "productCostCents", "shippingCents", "transactionFeeCents"];
    const values = {};
    const missing = [];
    for (const field of moneyFields) {
      const value = raw?.[field];
      if (!Number.isInteger(value) || value < 0) {
        missing.push(field);
        missingByField.add(field);
      } else {
        values[field] = value;
      }
    }
    if (Number.isInteger(values.grossCents) && Number.isInteger(values.refundCents) && values.refundCents > values.grossCents) {
      rejected.push({ id, code: "order_refund_exceeds_gross" });
      continue;
    }

    orderCount += 1;
    grossSalesCents += values.grossCents || 0;
    refundsCents += values.refundCents || 0;
    productCostsCents += values.productCostCents || 0;
    shippingCostsCents += values.shippingCents || 0;
    transactionFeeCents += values.transactionFeeCents || 0;
    if (missing.length) {
      incomplete.push({ id, missing });
    } else {
      completeCount += 1;
    }
  }

  const complete = orderCount > 0 && incomplete.length === 0 && rejected.length === 0;
  const netRevenueCents = grossSalesCents - refundsCents;
  const contributionProfitCents = complete
    ? netRevenueCents - productCostsCents - shippingCostsCents - transactionFeeCents
    : null;
  const contributionMarginPct = contributionProfitCents !== null && netRevenueCents > 0
    ? round2((contributionProfitCents / netRevenueCents) * 100)
    : null;
  const normalizedTraffic = normalizeTraffic(traffic, orderCount);

  return {
    ok: true,
    currency: INCOME_CURRENCY,
    generatedAt: new Date(now).toISOString(),
    orderCount,
    completeOrders: completeCount,
    incompleteOrders: incomplete,
    rejectedOrders: rejected,
    grossSalesCents,
    refundsCents,
    netRevenueCents,
    productCostsCents,
    shippingCostsCents,
    transactionFeeCents,
    contributionProfitCents,
    contributionMarginPct,
    aovCents: orderCount > 0 ? Math.round(grossSalesCents / orderCount) : null,
    refundRatePct: grossSalesCents > 0 ? round2((refundsCents / grossSalesCents) * 100) : null,
    verified: complete,
    revenueStatus: orderCount === 0
      ? "no_verified_orders"
      : complete
        ? "verified_orders"
        : "incomplete_or_unverified_orders",
    missingCostEvidence: [...missingByField],
    traffic: normalizedTraffic,
    note: "Actuals only. Gross sales are not profit; contribution profit is null until every order has evidence, product cost, shipping and transaction fees."
  };
}

/** Flag underperforming products only when product-level traffic/order evidence exists. */
export function detectUnderperformers(productPerformance = [], {
  minSessions = 100,
  minContributionMarginPct = 20,
  minContributionCents = 500
} = {}) {
  const rows = Array.isArray(productPerformance) ? productPerformance : [];
  const flagged = [];
  const rejected = [];
  let checked = 0;
  for (const row of rows) {
    const handle = clean(row?.handle, 300);
    const evidence = Array.isArray(row?.evidence) ? row.evidence.map((item) => clean(item, 300)).filter(Boolean) : [];
    const sessions = row?.sessions;
    const orders = row?.orders;
    if (!handle || !Number.isInteger(sessions) || sessions < 0 || !Number.isInteger(orders) || orders < 0 || evidence.length === 0) {
      rejected.push({ handle: handle || null, code: "product_performance_evidence_invalid" });
      continue;
    }
    checked += 1;
    if (sessions >= minSessions && orders === 0) {
      flagged.push({
        handle, title: clean(row?.title, 300) || handle, issue: "no_orders_after_minimum_sessions",
        sessions, orders, evidence,
        recommendation: "Review listing, creative, price transparency and traffic quality before spending more."
      });
      continue;
    }
    if (orders > 0) {
      const fields = ["grossCents", "refundCents", "productCostCents", "shippingCents", "transactionFeeCents"];
      const complete = fields.every((field) => Number.isInteger(row?.[field]) && row[field] >= 0);
      if (!complete) {
        rejected.push({ handle, code: "product_performance_cost_evidence_incomplete" });
        continue;
      }
      const net = row.grossCents - row.refundCents;
      const contribution = net - row.productCostCents - row.shippingCents - row.transactionFeeCents;
      const marginPct = net > 0 ? round2((contribution / net) * 100) : null;
      if (contribution < minContributionCents || marginPct === null || marginPct < minContributionMarginPct) {
        flagged.push({
          handle, title: clean(row?.title, 300) || handle, issue: "below_profit_floor",
          sessions, orders, contributionProfitCents: contribution, contributionMarginPct: marginPct, evidence,
          recommendation: "Re-check live supplier quote, shipping and fees; renegotiate cost, raise price only with owner approval, or pause promotion."
        });
      }
    }
  }
  return {
    ok: true,
    checked,
    flagged,
    rejected,
    thresholds: { minSessions, minContributionMarginPct, minContributionCents }
  };
}

function roleAssignment(kind) {
  switch (kind) {
    case "missing_verified_supplier_economics":
    case "new_products_unreviewed":
    case "missing_demand_and_analytics_evidence":
      return { role: "orion", workerId: "dropilot-product-scout", scope: ["research"] };
    case "catalog_sold_out":
    case "catalog_partial_stock":
    case "price_drift":
    case "underperforming_products":
      return { role: "nexus", workerId: "dropilot-listing-optimizer", scope: ["research"] };
    case "manifest_staleness":
    case "automation_health":
    default:
      return { role: "atlas", workerId: "habitat-orchestrator", scope: ["research"] };
  }
}

function makeWorkItem({
  kind, severity, title, subjectKey, diagnosis, evidence = [], missingData = [],
  actionTitle, actionDescription, ownerApprovalRequired, externalEffect = false, now, workloadPrompt = null
}) {
  const stable = hash(kind + "|" + subjectKey, 16);
  const assigned = roleAssignment(kind);
  const action = {
    id: "act_" + stable,
    kind,
    title: actionTitle,
    description: actionDescription,
    ownerApprovalRequired: ownerApprovalRequired === true,
    externalEffect: externalEffect === true,
    executionStatus: ownerApprovalRequired === true ? "prepared_only_awaiting_owner" : "safe_internal_ready_not_executed",
    scope: assigned.scope,
    plannedExternalActions: externalEffect === true ? ["owner_approved_change"] : [],
    idempotencyKey: "income:act:" + stable
  };
  const issue = {
    id: "iss_" + stable,
    kind,
    severity,
    title,
    diagnosis,
    evidence,
    missingData,
    detectedAt: new Date(now).toISOString(),
    assignedRole: assigned.role,
    suggestedWorker: assigned.workerId,
    assignedRoleDeployed: AGENT_ROLES[assigned.role]?.deployed === true,
    roleNote: "Logical role label from agent-roles.mjs; no separate deployed runtime is claimed.",
    scope: assigned.scope,
    actionIds: [action.id],
    ownerApprovalRequired: action.ownerApprovalRequired,
    externalEffect: action.externalEffect,
    workloadPrompt
  };
  return { issue, action };
}

function workloadFor({ issue, action, catalogAudit }) {
  if (!issue.workloadPrompt) return null;
  const prompt = clean(issue.workloadPrompt, 3800);
  if (!prompt) return null;
  const artifactName = ("income-" + action.id + ".json").slice(0, 60);
  if (!TASK_SAFE.test(artifactName)) return null;
  const body = { prompt, scope: ["research"], artifactName };
  return {
    id: "wk_" + action.id.replace(/^act_/, ""),
    actionId: action.id,
    issueId: issue.id,
    idempotencyKey: "income:workload:" + action.id,
    assignedRole: issue.assignedRole,
    suggestedWorker: issue.suggestedWorker,
    roleDeployed: issue.assignedRoleDeployed,
    scope: ["research"],
    directive: "/habitat-task agent.run " + JSON.stringify(body),
    dispatchesExternally: false,
    claimsExecution: false,
    ownerApprovalRequired: action.ownerApprovalRequired,
    requiresProviderExecution: true,
    note: "Prepared for Habitat's durable task queue. This cycle does not claim, dispatch, or mark it complete."
  };
}

/** DETECT + DIAGNOSE + ASSIGN: turn evidence into owned, bounded work items. */
export function diagnoseWorkItems({
  catalogAudit, diff = null, sales = null, underperformers = null, automationHealth = null, now = Date.now()
} = {}) {
  if (!catalogAudit) throw new Error("diagnoseWorkItems needs a catalogAudit.");
  const issues = [];
  const actions = [];
  const snapshotSource = catalogAudit.sources?.snapshotUrl || "public products.json";
  const snapshotAt = catalogAudit.sources?.snapshotFetchedAt || new Date(now).toISOString();

  const add = (args) => {
    const { issue, action } = makeWorkItem({ ...args, now });
    issues.push(issue);
    actions.push(action);
  };

  const selected = catalogAudit.selectedResearchCandidate;
  if (catalogAudit.verifiedEconomics.eligibleCount === 0) {
    const subject = selected?.handle || "catalog";
    add({
      kind: "missing_verified_supplier_economics",
      severity: "high",
      title: "No product has verified supplier economics",
      subjectKey: subject,
      diagnosis: `0 of ${catalogAudit.catalog.productCount} live products have verified supplier economics; ${catalogAudit.bookkeeping.candidateCount} have only an unverified bookkeeping spread.`,
      evidence: [
        { claim: `Public catalog snapshot has ${catalogAudit.catalog.productCount} products at ${snapshotSource}`, source: snapshotSource, checkedAt: snapshotAt },
        { claim: `Verified economics eligible count is ${catalogAudit.verifiedEconomics.eligibleCount}`, source: "scripts/rank-droppilot-products.mjs gate", checkedAt: new Date(now).toISOString() }
      ],
      missingData: ["live supplier quote HTTPS URL", "per-variant supplier stock and lead time", "supplier shipping cost", "fee evidence", "demand evidence", "fulfilment reliability"],
      actionTitle: selected ? "Collect verified supplier and demand evidence for " + selected.title : "Collect verified supplier and demand evidence",
      actionDescription: selected
        ? `Prepare a read-only research task for ${selected.handle} (observed price ${moneyText(selected.sellingPriceCents)}). Do not edit the store, publish content, contact suppliers, or spend money.`
        : "Prepare a read-only research task to collect supplier evidence for top candidates.",
      ownerApprovalRequired: false,
      externalEffect: false,
      workloadPrompt: selected
        ? `Read-only DropPilot income research. Objective: collect verified evidence for the selected research candidate "${selected.title}" (handle: ${selected.handle}; public URL: ${selected.productUrl || "unknown"}; observed public price: ${moneyText(selected.sellingPriceCents)}; availability: ${selected.availableVariantCount}/${selected.variantCount} variants available; old manifest bookkeeping unit cost: ${moneyText(selected.bookkeepingUnitCostCents)} — UNVERIFIED, not profit). Do not edit any store, publish anything, contact anyone, spend money, or access secrets. Use permitted public sources only. Return a JSON artifact with: handle; supplier quotes (HTTPS URL, checked date, item cost, shipping cost, stock, lead time); demand evidence with source URL; unanswered fields null; assumptions labelled. Never invent a quote, profit, sales forecast, or revenue claim.`
        : "Read-only DropPilot income research. Collect verified supplier quotes, shipping and demand evidence for top catalog candidates. Do not edit any store, publish, contact anyone, spend money, or access secrets. Return JSON with sources and null for unknowns."
    });
  }

  if (!sales || sales.revenueStatus === "no_verified_orders" || !sales.traffic?.verified) {
    add({
      kind: "missing_demand_and_analytics_evidence",
      severity: "high",
      title: "Actual orders, traffic and conversion are unverified",
      subjectKey: "analytics",
      diagnosis: sales?.verified
        ? "Orders are verified, but traffic/session evidence is missing, so conversion cannot be computed."
        : "No verified Shopify order ledger or traffic evidence is available in this cycle, so revenue, conversion and profit cannot be claimed.",
      evidence: [
        { claim: "No verified sales ledger was supplied to the income cycle", source: "income cycle input", checkedAt: new Date(now).toISOString() }
      ],
      missingData: ["Shopify orders export with refunds and line-item costs", "traffic/sessions source with evidence", "fee statement", "supplier invoices"],
      actionTitle: "Prepare owner request for read-only Shopify orders and analytics evidence",
      actionDescription: "Request a read-only orders/traffic export or connect Shopify/Metricool. Do not infer revenue, demand or conversion.",
      ownerApprovalRequired: true,
      externalEffect: false
    });
  }

  const soldOut = catalogAudit.catalog.soldOutCount;
  if (soldOut > 0) {
    add({
      kind: "catalog_sold_out",
      severity: "medium",
      title: soldOut + " published products have no available variant",
      subjectKey: "sold_out_products",
      diagnosis: `${soldOut} live products show every variant unavailable, which can waste traffic and harm conversion.`,
      evidence: [{ claim: `${soldOut} sold-out products observed in public snapshot`, source: snapshotSource, checkedAt: snapshotAt }],
      missingData: ["supplier replenishment date", "owner decision to hide, restock or replace"],
      actionTitle: "Prepare sold-out listing review (no store edits)",
      actionDescription: "Research each sold-out product and prepare an owner-reviewed hide/restock/replace recommendation. Live store edits require approval.",
      ownerApprovalRequired: true,
      externalEffect: true,
      workloadPrompt: `Read-only DropPilot listing review. ${soldOut} public products have no available variant (sample handles: ${catalogAudit.catalog.soldOut.slice(0, 12).map((item) => item.handle).join(", ")}). Prepare a recommendation to hide, restock or replace each. Do not edit the Shopify store or publish anything. Return JSON with handle, recommendation, evidence, owner decision needed.`
    });
  }

  const partial = catalogAudit.catalog.partialStockCount;
  if (partial > 0) {
    add({
      kind: "catalog_partial_stock",
      severity: "low",
      title: partial + " published products have partially unavailable variants",
      subjectKey: "partial_stock_products",
      diagnosis: `${partial} live products have at least one unavailable variant while others are available.`,
      evidence: [{ claim: `${partial} partial-stock products observed in public snapshot`, source: snapshotSource, checkedAt: snapshotAt }],
      missingData: ["supplier stock per variant"],
      actionTitle: "Prepare partial-stock variant review (no store edits)",
      actionDescription: "Identify unavailable variants and prepare recommendations; live edits require owner approval.",
      ownerApprovalRequired: true,
      externalEffect: true,
      workloadPrompt: `Read-only DropPilot variant review. ${partial} public products have partially available variants (sample handles: ${catalogAudit.catalog.partialStock.slice(0, 12).map((item) => item.handle).join(", ")}). Prepare a per-variant availability report and owner decision request. Do not edit the store. Return JSON.`
    });
  }

  if (diff?.priceChanges?.length > 0) {
    add({
      kind: "price_drift",
      severity: "medium",
      title: diff.priceChanges.length + " product prices changed since the previous snapshot",
      subjectKey: "price_drift",
      diagnosis: "A live price differs from the previous snapshot; economics and content claims must be re-checked before promotion.",
      evidence: diff.priceChanges.slice(0, 20).map((change) => ({
        claim: `${change.handle}: ${moneyText(change.fromCents)} -> ${moneyText(change.toCents)}`,
        source: snapshotSource, checkedAt: snapshotAt
      })),
      missingData: ["owner intent for price change", "verified supplier cost"],
      actionTitle: "Prepare price-drift impact review",
      actionDescription: "Recompute bookkeeping spread and flag content or margin impacts. Any live price change requires owner approval.",
      ownerApprovalRequired: true,
      externalEffect: false
    });
  }

  if (catalogAudit.sources?.manifestFresh === false) {
    add({
      kind: "manifest_staleness",
      severity: "medium",
      title: "Bookkeeping manifest is stale or undated",
      subjectKey: "manifest",
      diagnosis: `Manifest generatedAt ${catalogAudit.sources.manifestGeneratedAt || "missing"}; ageHours=${catalogAudit.sources.manifestAgeHours}. It cannot support verified economics.`,
      evidence: [{ claim: "Manifest freshness check failed the 24-hour limit", source: "scripts/rank-droppilot-products.mjs evaluateManifestFreshness", checkedAt: new Date(now).toISOString() }],
      missingData: ["fresh read-only public catalog snapshot", "verified supplier enrichment"],
      actionTitle: "Refresh read-only public catalog snapshot",
      actionDescription: "Run the read-only public products.json snapshot; no store write or Admin credential is needed.",
      ownerApprovalRequired: false,
      externalEffect: false
    });
  }

  if (catalogAudit.manifestComparison.newLiveCount > 0) {
    add({
      kind: "new_products_unreviewed",
      severity: "low",
      title: catalogAudit.manifestComparison.newLiveCount + " live products are not in the bookkeeping manifest",
      subjectKey: "new_products",
      diagnosis: "New live products have no recorded unit cost, so they cannot enter even bookkeeping-spread research.",
      evidence: [{ claim: `${catalogAudit.manifestComparison.newLiveCount} new live handles observed`, source: snapshotSource, checkedAt: snapshotAt }],
      missingData: ["recorded unit cost and product metadata"],
      actionTitle: "Prepare review list for new live products",
      actionDescription: "Read-only classification and evidence-gap list for new products; no store edits.",
      ownerApprovalRequired: false,
      externalEffect: false,
      workloadPrompt: `Read-only DropPilot catalog review. ${catalogAudit.manifestComparison.newLiveCount} live products are absent from the old manifest (sample handles: ${catalogAudit.manifestComparison.newLiveHandles.slice(0, 15).join(", ")}). Classify them by product type and evidence gaps. Do not edit the store or invent costs. Return JSON with handle, category, evidence needed.`
    });
  }

  for (const item of underperformers?.flagged || []) {
    add({
      kind: "underperforming_products",
      severity: "medium",
      title: `Underperforming product: ${item.title}`,
      subjectKey: item.handle,
      diagnosis: item.issue === "no_orders_after_minimum_sessions"
        ? `${item.sessions} sessions produced 0 orders (evidence supplied).`
        : `Contribution profit ${moneyText(item.contributionProfitCents)} / margin ${item.contributionMarginPct}% is below the configured floor.`,
      evidence: item.evidence.map((entry) => ({ claim: entry, source: "product performance evidence", checkedAt: new Date(now).toISOString() })),
      missingData: ["creative/listing diagnosis", "supplier cost confirmation"],
      actionTitle: "Prepare corrective action for " + item.title,
      actionDescription: item.recommendation,
      ownerApprovalRequired: true,
      externalEffect: false,
      workloadPrompt: `Read-only DropPilot performance diagnosis for "${item.title}" (handle: ${item.handle}). Findings: ${item.issue}. Sessions=${item.sessions}, orders=${item.orders}. Prepare a corrective-action list that distinguishes listing, creative, price and traffic hypotheses. Do not edit the store or publish. Return JSON.`
    });
  }

  const automationStatus = clean(automationHealth?.status, 40).toLowerCase();
  if (automationHealth && !["healthy", "ok"].includes(automationStatus)) {
    add({
      kind: "automation_health",
      severity: automationHealth.severity === "high" ? "high" : "medium",
      title: "Automation health needs attention",
      subjectKey: "automation",
      diagnosis: "Automation health input is not healthy: " + (automationStatus || "unknown") + ".",
      evidence: [{ claim: clean(automationHealth.note || automationHealth.reason, 300) || "status=" + automationStatus, source: "automation health input", checkedAt: new Date(now).toISOString() }],
      missingData: ["current staging scheduler/recovery probe"],
      actionTitle: "Prepare automation recovery inspection",
      actionDescription: "Inspect scheduler, worker and recovery state read-only. No deployment, restart or database write without separate owner approval.",
      ownerApprovalRequired: true,
      externalEffect: false
    });
  }

  return {
    ok: true,
    issues,
    actions,
    workloads: issues.map((issue) => {
      const action = actions.find((item) => item.id === issue.actionIds[0]);
      return action ? workloadFor({ issue, action, catalogAudit }) : null;
    }).filter(Boolean)
  };
}

/** Build the owner-review execution proposal for the chosen research candidate. */
export function buildExecutionProposal({ candidate, catalogAudit, now = Date.now() } = {}) {
  if (!candidate) return null;
  const verified = candidate.verifiedEconomics === true;
  const ready = verified && candidate.decision === "REVIEW_FOR_LISTING";
  const missing = [
    "verified supplier quote",
    "verified supplier shipping cost",
    "platform and payment fee evidence",
    "demand/traffic evidence",
    "fulfilment reliability evidence",
    "checkout verification",
    "independent evidence review"
  ];
  const title = candidate.title;
  const productUrl = candidate.productUrl || null;
  const observedAt = catalogAudit?.sources?.snapshotFetchedAt || new Date(now).toISOString();
  return {
    id: "proposal_" + hash(candidate.handle, 16),
    handle: candidate.handle,
    title,
    productUrl,
    status: ready ? "READY_FOR_OWNER_REVIEW" : "RESEARCH_REQUIRED",
    observed: {
      sellingPriceCents: candidate.sellingPriceCents,
      currency: INCOME_CURRENCY,
      bookkeepingUnitCostCents: candidate.bookkeepingUnitCostCents,
      bookkeepingSpreadCents: candidate.bookkeepingSpreadCents,
      bookkeepingSpreadPct: candidate.bookkeepingSpreadPct,
      availability: candidate.availability,
      availableVariantCount: candidate.availableVariantCount,
      variantCount: candidate.variantCount,
      snapshotUrl: catalogAudit?.sources?.snapshotUrl || null,
      snapshotFetchedAt: observedAt,
      bookkeepingCostVerified: false
    },
    verifiedEconomics: {
      verified: ready,
      contributionProfitCents: verified ? Math.round(Number(candidate.estimatedNetProfitPerOrder) * 100) : null,
      contributionMarginPct: verified && Number.isFinite(Number(candidate.estimatedNetMarginPercent)) ? Number(candidate.estimatedNetMarginPercent) : null,
      missing: ready ? [] : missing,
      note: "No verified contribution profit exists until a live supplier quote, shipping, fee evidence and independent review pass the existing gate."
    },
    economics: {
      sellingPriceCents: candidate.sellingPriceCents,
      bookkeepingUnitCostCents: candidate.bookkeepingUnitCostCents,
      bookkeepingSpreadCents: candidate.bookkeepingSpreadCents,
      supplierQuoteCents: null,
      shippingQuoteCents: null,
      platformFeeRate: null,
      paymentFeeRate: null,
      verifiedContributionProfitCents: null,
      verifiedContributionMarginPct: null,
      breakEvenFormula: "net revenue - product cost - shipping - transaction fees - platform fees - refund allowance",
      note: "Bookkeeping spread is not contribution profit and must not be used as one."
    },
    requiredEvidence: [
      { id: "supplier_quote", required: true, status: "missing", description: "Live supplier quote with HTTPS URL, checkedAt within 7 days, item cost and per-variant stock." },
      { id: "shipping_and_fees", required: true, status: "missing", description: "Supplier shipping, platform fee rate and payment fee rate with source evidence." },
      { id: "demand_evidence", required: true, status: "missing", description: "Actual sessions/orders or sourced demand evidence; no invented forecasts." },
      { id: "fulfilment_reliability", required: true, status: "missing", description: "Supplier processing time, tracking and stock reliability evidence." },
      { id: "checkout_verification", required: true, status: "missing", description: "Observed add-to-cart and checkout readiness; no test purchase without approval." },
      { id: "independent_review", required: true, status: "missing", description: "Separate reviewer re-checks every quote and arithmetic before owner sign-off." }
    ],
    operationalRisks: candidate.riskFlags || [],
    listingDraft: {
      status: "draft_only_not_published",
      approvalRequired: true,
      changes: [
        "Confirm live product title, variant names, price and availability against the fresh snapshot.",
        "Add only verified supplier shipping/processing information and return terms supplied by the owner.",
        "Do not publish or change price until verified unit economics clear the profit and margin floors."
      ]
    },
    campaignDraft: {
      status: "draft_only_not_published",
      approvalRequired: true,
      channel: "TikTok",
      account: "@droppilot.ai",
      concepts: [
        `Problem/demo clip for ${title} using verified product footage only.`,
        "Before/after setup clip; do not claim results that were not demonstrated.",
        "Price, shipping and returns explainer after those facts are verified."
      ],
      disclosureRequired: true,
      note: "Draft hypotheses only. No post, schedule or spend is executed."
    },
    testPlan: [
      "Recompute bookkeeping spread from the fresh catalog snapshot and the recorded manifest cost.",
      "Require supplier enrichment verified:true with fresh evidence before any profit figure appears.",
      "Verify product page price and availability read-only.",
      "Exercise add-to-cart/checkout in a browser without purchasing.",
      "Re-verify the proposal independently; any price or availability mismatch blocks it."
    ],
    ownerApproval: {
      required: true,
      status: "pending",
      reasons: [
        "Approve verified supplier evidence before economics is treated as reviewed.",
        "Approve any Shopify title, description, price or publication change.",
        "Approve any TikTok campaign publication or scheduling.",
        "Approve separately any sample order, ad spend or paid tool."
      ]
    },
    nextAction: ready
      ? "Owner review of the evidence package and proposed listing/campaign changes."
      : "Obtain a verified live supplier quote, shipping/fee evidence and demand evidence for this candidate; do not publish yet."
  };
}

/** TEST: arithmetic and gates for a proposal. Missing evidence fails closed. */
export function testProposal(proposal) {
  if (!proposal) {
    return { ok: false, status: "NO_PROPOSAL", passed: 0, failed: 1, checks: [], readyForOwnerApproval: false };
  }
  const observed = proposal.observed;
  const recomputedSpread = observed.sellingPriceCents - observed.bookkeepingUnitCostCents;
  const checks = [
    {
      name: "arithmetic.bookkeeping_spread",
      ok: Number.isInteger(observed.sellingPriceCents) && Number.isInteger(observed.bookkeepingUnitCostCents) && recomputedSpread === observed.bookkeepingSpreadCents,
      required: true,
      detail: recomputedSpread + " vs " + observed.bookkeepingSpreadCents
    },
    {
      name: "availability.all_variants",
      ok: observed.availability === "all" && observed.variantCount > 0 && observed.availableVariantCount === observed.variantCount,
      required: true,
      detail: `${observed.availableVariantCount}/${observed.variantCount} available`
    },
    {
      name: "economics.verified_supplier_evidence",
      ok: proposal.verifiedEconomics.verified === true,
      required: true,
      detail: proposal.verifiedEconomics.verified ? "verified economics present" : "missing: " + proposal.verifiedEconomics.missing.join("; ")
    },
    {
      name: "economics.verified_contribution_profit",
      ok: proposal.economics.verifiedContributionProfitCents !== null,
      required: true,
      detail: proposal.economics.verifiedContributionProfitCents === null ? "unknown; bookkeeping spread is not profit" : String(proposal.economics.verifiedContributionProfitCents)
    },
    {
      name: "evidence.demand_present",
      ok: false,
      required: true,
      detail: "No verified demand/traffic evidence attached to this proposal."
    },
    {
      name: "evidence.checkout_verified",
      ok: false,
      required: true,
      detail: "Checkout completion has not been verified."
    },
    {
      name: "safety.owner_approval_required",
      ok: proposal.ownerApproval.required === true && proposal.ownerApproval.status === "pending",
      required: true,
      detail: "All publication, price and spend actions remain pending owner approval"
    },
    {
      name: "safety.no_external_publication",
      ok: proposal.listingDraft.status === "draft_only_not_published" && proposal.campaignDraft.status === "draft_only_not_published",
      required: true,
      detail: "Listing and campaign are draft-only"
    }
  ];
  const failedChecks = checks.filter((check) => check.required && !check.ok);
  return {
    ok: true,
    passed: checks.filter((check) => check.ok).length,
    failed: failedChecks.length,
    checks,
    readyForOwnerApproval: failedChecks.length === 0,
    status: failedChecks.length === 0 ? "READY_FOR_OWNER_REVIEW" : "RESEARCH_REQUIRED"
  };
}

/**
 * VERIFY: independently recompute a proposal's observed facts from a fresh snapshot and manifest.
 * For a research proposal this verifies catalog observations only and says economics are NOT verified.
 */
export function verifyProposal(proposal, { snapshot, manifest, enrichment = { products: [] }, now = Date.now() } = {}) {
  const verifiedAt = new Date(now).toISOString();
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok: ok === true, detail: String(detail ?? "").slice(0, 240) });
  if (!proposal || !snapshot) {
    return {
      verified: false, scope: "none", economicsVerified: false, verifiedAt,
      checks: [{ name: "inputs.present", ok: false, detail: "proposal and fresh snapshot are required" }],
      reason: "proposal_or_snapshot_missing"
    };
  }
  const storeUrl = normalizeSnapshot(snapshot).storeUrl;
  const current = catalogProducts(snapshot, storeUrl);
  const product = current.products.find((item) => item.handle === proposal.handle) || null;
  add("snapshot.product_present", Boolean(product), product ? "found" : "handle not found in fresh snapshot");
  if (!product) {
    return { verified: false, scope: "catalog_observations_only", economicsVerified: false, verifiedAt, checks, reason: "product_missing_from_snapshot" };
  }
  add("snapshot.price_matches", product.priceMinCents === proposal.observed.sellingPriceCents, `${product.priceMinCents} vs ${proposal.observed.sellingPriceCents}`);
  add("snapshot.availability_matches",
    product.availability === proposal.observed.availability &&
    product.availableVariantCount === proposal.observed.availableVariantCount &&
    product.variantCount === proposal.observed.variantCount,
    `${product.availability} ${product.availableVariantCount}/${product.variantCount}`);
  const manifestDoc = normalizeManifest(manifest);
  const manifestProduct = manifestDoc.products.find((item) => String(item?.handle) === proposal.handle);
  const costCents = centsFrom(manifestProduct?.shopifyUnitCostMin ?? manifestProduct?.shopifyUnitCost);
  add("manifest.cost_matches", costCents !== null && costCents === proposal.observed.bookkeepingUnitCostCents, `${costCents} vs ${proposal.observed.bookkeepingUnitCostCents}`);
  const recomputedSpread = product.priceMinCents - proposal.observed.bookkeepingUnitCostCents;
  add("arithmetic.spread_matches", recomputedSpread === proposal.observed.bookkeepingSpreadCents, `${recomputedSpread} vs ${proposal.observed.bookkeepingSpreadCents}`);

  const enrichmentList = normalizeEnrichment(enrichment);
  const record = enrichmentList.find((item) => String(item?.shopifyProductId || "") === String(product.shopifyProductId || ""))
    || enrichmentList.find((item) => String(item?.handle || "") === proposal.handle);
  const economicsClaimed = proposal.status === "READY_FOR_OWNER_REVIEW" || proposal.verifiedEconomics.verified === true;
  if (economicsClaimed) {
    const economicsOk = Boolean(record && record.verified === true && proposal.verifiedEconomics.verified === true);
    add("economics.verified_evidence_matches", economicsOk, economicsOk ? "verified enrichment exists" : "verified economics was claimed without matching verified enrichment");
  } else {
    add("economics.not_overclaimed", true, "research proposal does not claim verified economics");
  }
  add("safety.no_publication", proposal.listingDraft?.status === "draft_only_not_published" && proposal.campaignDraft?.status === "draft_only_not_published", "draft-only");
  add("safety.owner_approval_pending", proposal.ownerApproval?.required === true && proposal.ownerApproval?.status === "pending", "pending owner approval");

  const failed = checks.filter((check) => !check.ok);
  const verified = failed.length === 0;
  return {
    verified,
    scope: economicsClaimed ? "catalog_observations_and_economics" : "catalog_observations_only",
    economicsVerified: economicsClaimed && verified,
    checks,
    verifiedAt,
    reason: verified
      ? economicsClaimed
        ? "catalog facts and verified economics match fresh evidence"
        : "catalog observations match fresh evidence; economics remains UNVERIFIED"
      : failed.map((check) => check.name).join(", ")
  };
}

function mergeEvents(priorEvents = [], currentEvents = []) {
  const seen = new Set();
  const merged = [];
  const duplicateEventIds = [];
  for (const event of [...(Array.isArray(priorEvents) ? priorEvents : []), ...(Array.isArray(currentEvents) ? currentEvents : [])]) {
    if (!event || !event.id) continue;
    if (seen.has(event.id)) {
      duplicateEventIds.push(event.id);
      continue;
    }
    seen.add(event.id);
    merged.push(event);
  }
  return { merged, duplicateEventIds };
}

/** RECOVER: prove which cycle stages are recorded and what remains after a crash. */
export function reconcileIncomeCycle({
  priorEvents = [], currentEvents = [], cycleId = null, requiredStages = INCOME_STAGES
} = {}) {
  const all = [...(Array.isArray(priorEvents) ? priorEvents : []), ...(Array.isArray(currentEvents) ? currentEvents : [])];
  const inCycle = cycleId ? all.filter((event) => event?.cycleId === cycleId) : all;
  const completedStages = [];
  const failedStages = [];
  for (const stage of requiredStages) {
    const events = inCycle.filter((event) => event?.stage === stage);
    if (events.some((event) => event.outcome !== "failed")) completedStages.push(stage);
    else if (events.some((event) => event.outcome === "failed")) failedStages.push(stage);
  }
  const missingStages = requiredStages.filter((stage) => !completedStages.includes(stage));
  const seen = new Set();
  const duplicates = [];
  for (const event of inCycle) {
    if (!event?.id) continue;
    if (seen.has(event.id)) duplicates.push(event.id);
    else seen.add(event.id);
  }
  return {
    ok: missingStages.length === 0 && failedStages.length === 0,
    cycleId,
    requiredStages: [...requiredStages],
    completedStages,
    missingStages,
    failedStages,
    nextStage: missingStages[0] || null,
    duplicateEventIds: duplicates,
    eventCount: inCycle.length,
    note: "Recovery is driven by durable task leases and the stable execution id; this cycle report never retries an uncertain external action."
  };
}

function cycleIdFor(snapshot, audit) {
  const doc = normalizeSnapshot(snapshot);
  const material = JSON.stringify({
    sourceUrl: doc.sourceUrl,
    fetchedAt: doc.fetchedAt,
    products: doc.products.map((product) => ({
      handle: product?.handle,
      prices: (Array.isArray(product?.variants) ? product.variants : []).map((variant) => [variant?.price, variant?.available === true])
    }))
  });
  return "cyc_" + hash(material + "|" + audit.sources.manifestGeneratedAt, 24);
}

function buildCycleEvents({
  cycleId, catalogAudit, diff, issues, actions, workloads, proposal, tests, verification, now
}) {
  const at = new Date(now).toISOString();
  const snapshotUrl = catalogAudit.sources?.snapshotUrl || null;
  const make = (stage, subjectId, outcome, detail) => ({
    id: "iev_" + hash(cycleId + "|" + stage + "|" + subjectId, 20),
    cycleId,
    stage,
    subjectId,
    outcome,
    detail,
    evidenceRefs: snapshotUrl ? [snapshotUrl] : [],
    at
  });
  return [
    make("DETECT", "cycle", "detected", {
      products: catalogAudit.catalog.productCount,
      availability: catalogAudit.catalog.availability,
      newLiveCount: catalogAudit.manifestComparison.newLiveCount,
      priceChanges: diff.priceChanges.length
    }),
    make("DIAGNOSE", "cycle", "diagnosed", {
      issueCount: issues.length,
      kinds: issues.map((issue) => issue.kind),
      verifiedEconomicsEligible: catalogAudit.verifiedEconomics.eligibleCount
    }),
    make("ASSIGN", "cycle", "assigned", {
      assignments: issues.map((issue) => ({
        issueId: issue.id,
        role: issue.assignedRole,
        suggestedWorker: issue.suggestedWorker,
        roleDeployed: issue.assignedRoleDeployed
      }))
    }),
    make("EXECUTE", "cycle", "prepared_only", {
      workloadsPrepared: workloads.length,
      actionsPrepared: actions.length,
      externalActionsExecuted: 0,
      storeEditsExecuted: 0,
      publishesExecuted: 0,
      spendCents: 0
    }),
    make("TEST", "cycle", tests?.status || "NO_PROPOSAL", {
      proposalId: proposal?.id || null,
      passed: tests?.passed ?? 0,
      failed: tests?.failed ?? 0,
      readyForOwnerApproval: tests?.readyForOwnerApproval === true
    }),
    make("VERIFY", "cycle", verification?.verified === true ? "observations_verified" : "verification_failed", {
      proposalId: proposal?.id || null,
      scope: verification?.scope || "none",
      economicsVerified: verification?.economicsVerified === true,
      reason: verification?.reason || null
    }),
    make("RECORD", "cycle", "recorded", {
      proposalId: proposal?.id || null,
      issueCount: issues.length,
      workloadIdempotencyKeys: workloads.map((workload) => workload.idempotencyKey)
    }),
    make("RECOVER", "cycle", "idempotent", {
      workloadIdempotencyKeys: workloads.map((workload) => workload.idempotencyKey),
      actionIdempotencyKeys: actions.map((action) => action.idempotencyKey),
      note: "Re-running this snapshot reuses the same workload/action keys; no external action was attempted."
    })
  ];
}

function compactFinance(summary) {
  if (!summary?.ok) return null;
  const primary = summary.primary || {};
  return {
    asOf: summary.asOf,
    cashBasis: summary.cashBasis,
    primaryCurrency: summary.primaryCurrency,
    period: summary.period,
    revenueCents: primary.revenueCents ?? 0,
    refundsCents: primary.refundsCents ?? 0,
    expensesPaidCents: primary.expensesPaidCents ?? 0,
    profitCents: primary.profitCents ?? 0,
    verifiedNetWorthCents: primary.verifiedNetWorthCents ?? 0,
    rejectedCount: summary.rejectedCount ?? 0,
    outOfPeriodCount: summary.outOfPeriodCount ?? 0,
    note: summary.note
  };
}

/** Owner dashboard: actual ledger vs estimated opportunity, gross sales vs profit. */
export function buildOwnerDashboard({
  catalogAudit, sales, issues = [], proposal = null, verification = null,
  automationHealth = null, financeLedger = null, now = Date.now()
} = {}) {
  if (!catalogAudit || !sales) throw new Error("buildOwnerDashboard needs catalogAudit and sales.");
  const pendingOwnerApprovals = [];
  for (const issue of issues) {
    if (issue.ownerApprovalRequired) {
      pendingOwnerApprovals.push({
        id: "approval:" + issue.id,
        issueId: issue.id,
        kind: issue.kind,
        title: issue.title,
        reason: issue.diagnosis,
        status: "pending"
      });
    }
  }
  if (proposal?.ownerApproval?.required) {
    for (const [index, reason] of proposal.ownerApproval.reasons.entries()) {
      pendingOwnerApprovals.push({
        id: "approval:" + proposal.id + ":" + (index + 1),
        proposalId: proposal.id,
        kind: "proposal_owner_decision",
        title: proposal.title,
        reason,
        status: "pending"
      });
    }
  }
  const finance = financeLedger && typeof financeLedger === "object"
    ? summarizeFinance({ ...financeLedger, now })
    : null;
  const topCandidate = catalogAudit.researchCandidates[0] || null;
  return {
    generatedAt: new Date(now).toISOString(),
    currency: INCOME_CURRENCY,
    actualSales: {
      status: sales.revenueStatus,
      verified: sales.verified,
      orders: sales.orderCount,
      completeOrders: sales.completeOrders,
      grossSalesCents: sales.grossSalesCents,
      refundsCents: sales.refundsCents,
      netRevenueCents: sales.netRevenueCents,
      productCostsCents: sales.productCostsCents,
      shippingCostsCents: sales.shippingCostsCents,
      transactionFeeCents: sales.transactionFeeCents,
      contributionProfitCents: sales.contributionProfitCents,
      contributionMarginPct: sales.contributionMarginPct,
      aovCents: sales.aovCents,
      refundRatePct: sales.refundRatePct,
      trafficSessions: sales.traffic.sessions,
      conversionPct: sales.traffic.conversionPct,
      trafficVerified: sales.traffic.verified,
      trafficReason: sales.traffic.reason,
      missingCostEvidence: sales.missingCostEvidence,
      incompleteOrders: sales.incompleteOrders,
      rejectedOrders: sales.rejectedOrders,
      note: sales.note
    },
    verifiedCashFinance: finance
      ? { status: "supplied", ...compactFinance(finance) }
      : { status: "not_supplied", revenueCents: null, note: "No finance ledger supplied; no revenue is inferred from catalog prices or bookkeeping spread." },
    estimatedOpportunity: {
      label: "UNVERIFIED_ESTIMATE_NOT_REVENUE",
      bookkeepingCandidateCount: catalogAudit.bookkeeping.candidateCount,
      topBookkeepingSpreadCents: catalogAudit.bookkeeping.topBookkeepingSpreadCents,
      topResearchCandidate: topCandidate ? {
        handle: topCandidate.handle, title: topCandidate.title,
        sellingPriceCents: topCandidate.sellingPriceCents,
        bookkeepingSpreadCents: topCandidate.bookkeepingSpreadCents,
        researchPriorityScore: topCandidate.researchPriorityScore,
        label: "BOOKKEEPING_SPREAD_UNVERIFIED"
      } : null,
      verifiedEconomicsEligibleCount: catalogAudit.verifiedEconomics.eligibleCount,
      note: "Estimated opportunity only. Bookkeeping spread excludes verified supplier shipping, fees, refunds and demand; it is not revenue or profit."
    },
    productAvailability: {
      productCount: catalogAudit.catalog.productCount,
      variantCount: catalogAudit.catalog.variantCount,
      allVariantsAvailable: catalogAudit.catalog.availability.all,
      partialStock: catalogAudit.catalog.availability.partial,
      soldOut: catalogAudit.catalog.availability.none,
      soldOutSample: catalogAudit.catalog.soldOut.slice(0, 10)
    },
    proposalSummary: proposal ? {
      id: proposal.id, handle: proposal.handle, title: proposal.title,
      status: proposal.status, verifiedEconomics: proposal.verifiedEconomics.verified,
      verification: verification ? { verified: verification.verified, scope: verification.scope, economicsVerified: verification.economicsVerified } : null,
      ownerApprovalStatus: proposal.ownerApproval.status
    } : null,
    automationHealth: automationHealth
      ? {
          status: clean(automationHealth.status, 40) || "unknown",
          note: clean(automationHealth.note || automationHealth.reason, 300) || null,
          blockers: Array.isArray(automationHealth.blockers) ? automationHealth.blockers.slice(0, 20) : []
        }
      : { status: "unknown", note: "No automation health probe supplied for this cycle; not verified here.", blockers: [] },
    pendingOwnerApprovals,
    notes: [
      "Actual revenue is reported only from evidence-backed order records; absent orders mean no verified revenue, not zero demand.",
      "Gross sales are not profit. Contribution profit is null until every order has product, shipping and transaction-fee costs.",
      "Bookkeeping spread is an unverified estimate and never revenue or profit."
    ]
  };
}

/**
 * Run one complete, side-effect-free income operating cycle.
 * No store edit, publish, spend, network call, or task dispatch happens inside this function.
 */
export function runIncomeWorkflow({
  snapshot, manifest, enrichment = { products: [] }, previousSnapshot = null,
  orders = [], traffic = null, productPerformance = [], automationHealth = null,
  financeLedger = null, priorEvents = [], now = Date.now(), actor = "ax:income", selectedHandle = null
} = {}) {
  const at = new Date(now).toISOString();
  const catalogAudit = auditCatalog({ snapshot, manifest, enrichment, now });
  const catalogDiff = diffCatalog(previousSnapshot, snapshot, { storeUrl: catalogAudit.storeUrl });
  const sales = summarizeSalesLedger({ orders, traffic, now });
  const underperformers = detectUnderperformers(productPerformance);
  const work = diagnoseWorkItems({
    catalogAudit, diff: catalogDiff, sales, underperformers, automationHealth, now
  });
  const candidate = selectedHandle
    ? (catalogAudit.researchCandidates.find((item) => item.handle === selectedHandle) || null)
    : catalogAudit.selectedResearchCandidate;
  const proposal = buildExecutionProposal({ candidate, catalogAudit, now });
  const tests = testProposal(proposal);
  const verification = proposal
    ? verifyProposal(proposal, { snapshot, manifest, enrichment, now })
    : { verified: false, scope: "none", economicsVerified: false, checks: [], reason: "no_research_candidate", verifiedAt: at };
  const cycleId = cycleIdFor(snapshot, catalogAudit);
  const cycleEvents = buildCycleEvents({
    cycleId, catalogAudit, diff: catalogDiff, issues: work.issues, actions: work.actions,
    workloads: work.workloads, proposal, tests, verification, now
  });
  const { merged, duplicateEventIds } = mergeEvents(priorEvents, cycleEvents);
  const recovery = reconcileIncomeCycle({
    priorEvents, currentEvents: cycleEvents, cycleId, requiredStages: INCOME_STAGES
  });
  recovery.mergedEventCount = merged.length;
  recovery.duplicateEventIdsFromMerge = duplicateEventIds;

  const issues = work.issues.map((issue) => {
    const action = work.actions.find((item) => item.id === issue.actionIds[0]);
    const workload = work.workloads.find((item) => item.actionId === action?.id);
    return {
      ...issue,
      chain: {
        DETECT: { status: "detected", at },
        DIAGNOSE: { status: "diagnosed", summary: issue.diagnosis },
        ASSIGN: {
          status: "assigned",
          role: issue.assignedRole,
          suggestedWorker: issue.suggestedWorker,
          roleDeployed: issue.assignedRoleDeployed
        },
        EXECUTE: workload
          ? { status: "workload_prepared_not_dispatched", workloadId: workload.id, externalEffect: false }
          : action?.ownerApprovalRequired
            ? { status: "awaiting_owner_before_execution", externalEffect: false }
            : { status: "safe_internal_action_prepared_not_executed", externalEffect: false },
        TEST: { status: "pending_required_evidence", note: "No test can pass while required supplier/demand evidence is missing." },
        VERIFY: { status: "pending_independent_verification" },
        RECORD: { status: "recorded_in_cycle", eventId: "iev_" + hash(cycleId + "|ASSIGN|cycle", 20) },
        RECOVER: { status: "idempotent_key_set", key: action?.idempotencyKey || null }
      }
    };
  });

  const dashboard = buildOwnerDashboard({
    catalogAudit, sales, issues, proposal, verification, automationHealth, financeLedger, now
  });

  return {
    ok: true,
    cycleId,
    generatedAt: at,
    actor,
    selectionBasis: candidate?.selectionBasis || null,
    catalogAudit,
    catalogDiff,
    sales,
    underperformers,
    issues,
    actions: work.actions,
    agentWorkloads: work.workloads,
    proposal,
    tests,
    verification,
    events: merged,
    cycleEvents,
    recovery,
    dashboard,
    safety: {
      externalActionsExecuted: 0,
      storeEditsExecuted: 0,
      publishesExecuted: 0,
      spendCents: 0,
      ownerApprovalsPending: dashboard.pendingOwnerApprovals.length,
      note: "All work is prepared only. No store edit, publish, spend, deployment or task dispatch executed."
    }
  };
}

/**
 * Persist a proposal into Habitat's existing durable opportunity pipeline. It can advance to
 * `awaiting_approval` but never to `approved`; owner approval stays owner-only.
 */
export async function persistIncomeOpportunity({ service, proposal, actor = "ax:income", note = null } = {}) {
  if (!service || typeof service.create !== "function") return { ok: false, code: "opportunity_service_required" };
  if (!proposal) return { ok: false, code: "proposal_required" };
  const observed = proposal.observed;
  const created = await service.create({
    kind: "product",
    title: "DropPilot: " + proposal.title,
    source: "DropPilot public catalog audit",
    sourceUrl: proposal.productUrl,
    evidence: [
      {
        claim: `Public catalog shows ${proposal.title} at ${moneyText(observed.sellingPriceCents)} with ${observed.availableVariantCount}/${observed.variantCount} variants available.`,
        verified: true,
        source: observed.snapshotUrl || "public products.json",
        checkedAt: observed.snapshotFetchedAt
      },
      {
        claim: `Recorded bookkeeping unit cost ${moneyText(observed.bookkeepingUnitCostCents)} is from an old manifest and is not a verified supplier quote.`,
        verified: false,
        source: "data/droppilot-active-product-video-manifest.json",
        checkedAt: observed.snapshotFetchedAt
      }
    ],
    // Only the verified public price is supplied. Missing supplier/shipping/fee inputs stay missing,
    // so computeEconomics returns complete:false and margin:null.
    economics: { price: observed.sellingPriceCents / 100, currency: INCOME_CURRENCY },
    confidence: 20,
    nextAction: proposal.nextAction,
    actor,
    approvalRequired: true,
    dedupeKey: "droppilot:" + proposal.handle,
    status: "research"
  });
  if (!created.ok) return created;
  if (created.created !== true) return { ok: true, created: false, duplicate: true, opportunity: created.opportunity, transitions: [] };
  const transitions = [];
  let id = created.opportunity.id;
  for (const status of ["qualified", "prepared", "awaiting_approval"]) {
    const moved = await service.setStatus(id, status, { actor, note: note || "income cycle prepared " + proposal.id });
    if (!moved.ok) return { ok: false, created: true, code: moved.code, failedAt: status, transitions, opportunity: moved.opportunity };
    transitions.push({ status, at: moved.opportunity.updatedAt });
  }
  const final = await service.get(id);
  return { ok: true, created: true, opportunity: final.opportunity, events: final.events, transitions };
}
