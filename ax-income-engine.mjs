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
const OWNER_APPROVAL_REASONS = Object.freeze([
  "Approve verified supplier evidence before economics is treated as reviewed.",
  "Approve any Shopify title, description, price or publication change.",
  "Approve any TikTok campaign publication or scheduling.",
  "Approve separately any sample order, ad spend or paid tool."
]);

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

/** Stable JSON so cycle identity does not depend on object key order. */
function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + stableStringify(value[key])).join(",") + "}";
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
  if (Number.isFinite(candidate.inventorySnapshot) && candidate.inventorySnapshot <= 1) flags.push("single_unit_shopify_inventory");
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
    if (risks.includes("single_unit_shopify_inventory")) score -= 10;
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
/** Bind manifest variant prices and availability to the fresh live snapshot, strictly by variant id. */
function bindManifestItemToLive(item, liveProduct) {
  if (!liveProduct) return { item: null, complete: false, reason: "live_snapshot_product_missing" };
  const variants = Array.isArray(item?.variants) ? item.variants : [];
  if (variants.length === 0) return { item: null, complete: false, reason: "live_snapshot_variant_binding_incomplete" };
  const liveById = new Map((Array.isArray(liveProduct.variants) ? liveProduct.variants : [])
    .filter((variant) => variant?.shopifyVariantId)
    .map((variant) => [String(variant.shopifyVariantId), variant]));
  const boundVariants = [];
  for (const variant of variants) {
    const id = String(variant?.shopifyVariantId ?? variant?.id ?? "");
    const liveVariant = liveById.get(id);
    if (!liveVariant || liveVariant.priceCents === null) {
      return { item: null, complete: false, reason: "live_snapshot_variant_binding_incomplete" };
    }
    boundVariants.push({
      ...variant,
      price: liveVariant.priceCents / 100,
      availableForSale: liveVariant.available === true
    });
  }
  const prices = boundVariants.map((variant) => Number(variant.price)).filter(Number.isFinite);
  return {
    item: {
      ...item,
      minVariantPrice: prices.length ? Math.min(...prices) : null,
      variants: boundVariants
    },
    complete: true,
    reason: null
  };
}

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
      inventorySnapshot: Number.isFinite(Number(manifestProduct?.totalInventory)) ? Number(manifestProduct.totalInventory) : null,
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
    const handle = clean(item?.handle, 300) || null;
    const liveProduct = handle ? liveByHandle.get(handle) : null;
    const liveBinding = bindManifestItemToLive(item, liveProduct);
    const result = liveBinding.complete
      ? evaluateProductVariants(liveBinding.item, record)
      : {
          shopifyProductId: item?.shopifyProductId ?? null,
          title: item?.title ?? "",
          productUrl: liveProduct?.productUrl ?? null,
          eligibleForRanking: false,
          decision: "HOLD_FOR_EVIDENCE",
          missing: [liveBinding.reason],
          variantDecisions: []
        };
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
    const manifestVariantIds = new Set((Array.isArray(item?.variants) ? item.variants : [])
      .map((variant) => String(variant?.shopifyVariantId ?? variant?.id ?? ""))
      .filter(Boolean));
    const supplierStockValues = (Array.isArray(record?.variants) ? record.variants : [])
      .filter((variant) => manifestVariantIds.size === 0 || manifestVariantIds.has(String(variant?.shopifyVariantId)))
      .map((variant) => Number(variant?.supplierStockQuantity))
      .filter((value) => Number.isFinite(value));
    const minSupplierStock = supplierStockValues.length
      ? Math.min(...supplierStockValues)
      : (Number.isFinite(Number(record?.supplierStockQuantity)) ? Number(record.supplierStockQuantity) : null);
    const recordedCostCents = centsFrom(item?.shopifyUnitCostMin ?? item?.shopifyUnitCost);
    const sellingPriceCents = liveProduct?.priceMinCents ?? null;
    const spreadCents = recordedCostCents !== null && sellingPriceCents !== null ? sellingPriceCents - recordedCostCents : null;
    const inventorySnapshot = Number.isFinite(Number(item?.totalInventory)) ? Number(item.totalInventory) : null;
    const riskFlags = [];
    if (minSupplierStock !== null && minSupplierStock <= 1) riskFlags.push("single_unit_supplier_stock");
    if (inventorySnapshot !== null && inventorySnapshot <= 1) riskFlags.push("single_unit_shopify_inventory");
    verifiedResults.push({
      ...bound,
      ...worstCase,
      handle,
      title: clean(bound.title, 300) || liveProduct?.title || handle,
      productUrl: bound.productUrl || liveProduct?.productUrl || null,
      productType: clean(item?.productType, 120),
      sellingPriceCents,
      availability: liveProduct?.availability ?? null,
      availableVariantCount: liveProduct?.availableVariantCount ?? null,
      variantCount: liveProduct?.variantCount ?? null,
      inventorySnapshot,
      bookkeepingUnitCostCents: recordedCostCents,
      bookkeepingSpreadCents: spreadCents,
      bookkeepingSpreadPct: spreadCents !== null && sellingPriceCents > 0 ? round2((spreadCents / sellingPriceCents) * 100) : null,
      verifiedEconomics: bound.eligibleForRanking === true,
      riskFlags,
      supplierEvidence: {
        supplierCostCents: centsFrom(record?.supplierCost),
        shippingCostCents: centsFrom(record?.shippingCost),
        otherPerOrderCostsCents: centsFrom(record?.otherPerOrderCosts),
        platformFeeRate: Number(record?.platformFeeRate),
        paymentFeeRate: Number(record?.paymentFeeRate),
        supplierReliabilityScore: Number.isFinite(Number(record?.supplierReliabilityScore)) ? Number(record.supplierReliabilityScore) : null,
        demandScore: Number.isFinite(Number(record?.demandScore)) ? Number(record.demandScore) : null,
        demoScore: Number.isFinite(Number(record?.demoScore)) ? Number(record.demoScore) : null,
        minSupplierStockQuantity: minSupplierStock,
        evidenceUrl: clean(record?.evidenceUrl, 500) || null,
        evidenceCheckedAt: isoFrom(record?.evidenceCheckedAt),
        variants: (Array.isArray(record?.variants) ? record.variants : []).map((variant) => ({
          shopifyVariantId: clean(variant?.shopifyVariantId, 180) || null,
          supplierCostCents: centsFrom(variant?.supplierCost),
          supplierStockQuantity: Number.isFinite(Number(variant?.supplierStockQuantity)) ? Number(variant.supplierStockQuantity) : null
        }))
      }
    });
  }
  const verifiedEligible = verifiedResults
    .filter((result) => result.eligibleForRanking === true && result.sellingPriceCents !== null && result.availability === "all")
    .sort((left, right) => (Number(right.estimatedNetProfitPerOrder) || 0) - (Number(left.estimatedNetProfitPerOrder) || 0) || String(left.handle).localeCompare(String(right.handle)));
  const selectedVerifiedCandidate = verifiedEligible[0]
    ? {
        ...verifiedEligible[0],
        selectionBasis: "highest worst-case verified contribution profit among fresh enrichment candidates that passed the supplier gate"
      }
    : null;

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
    selectedVerifiedCandidate,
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
  const orderCount = Number.isInteger(ordersCount) && ordersCount >= 0 ? ordersCount : null;
  if (!traffic || typeof traffic !== "object") return unavailable("traffic_evidence_missing");
  const evidence = Array.isArray(traffic.evidence) ? traffic.evidence.map((item) => clean(item, 300)).filter(Boolean) : [];
  const sessions = Number(traffic.sessions);
  const source = clean(traffic.source, 200);
  if (!Number.isInteger(sessions) || sessions < 0) return unavailable("traffic_sessions_invalid");
  if (!source || evidence.length === 0) return unavailable("traffic_source_or_evidence_missing");
  return {
    verified: true,
    sessions,
    orders: orderCount,
    conversionPct: sessions > 0 && orderCount !== null ? round2((orderCount / sessions) * 100) : null,
    source,
    evidence,
    reason: sessions > 0 ? null : "no_sessions_recorded"
  };
}

/**
 * Actual sales ledger. An order is only "verified" when it has evidence and every cost field
 * (product cost, shipping, transaction fees) is an explicit non-negative integer of cents.
 * Missing costs make contribution profit null, not zero. An absent orders dataset is reported as
 * not supplied (null totals), distinct from an explicitly supplied empty export (zero orders).
 */
export function summarizeSalesLedger({ orders = null, traffic = null, now = Date.now() } = {}) {
  const supplied = Array.isArray(orders);
  const source = supplied ? orders : [];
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
  const seenOrderIds = new Set();
  const duplicateOrderIds = [];

  if (!supplied) {
    return {
      ok: true,
      currency: INCOME_CURRENCY,
      generatedAt: new Date(now).toISOString(),
      ordersSupplied: false,
      orderCount: null,
      completeOrders: null,
      incompleteOrders: [],
      rejectedOrders: [],
      duplicateOrderIds: [],
      grossSalesCents: null,
      refundsCents: null,
      netRevenueCents: null,
      productCostsCents: null,
      shippingCostsCents: null,
      transactionFeeCents: null,
      contributionProfitCents: null,
      contributionMarginPct: null,
      aovCents: null,
      refundRatePct: null,
      verified: false,
      revenueStatus: "orders_not_supplied",
      missingCostEvidence: [],
      traffic: normalizeTraffic(traffic, null),
      note: "No Shopify orders dataset was supplied. Sales, costs and profit are unknown (null), not zero."
    };
  }

  for (const raw of source) {
    const id = clean(raw?.id, 120);
    if (!id) { rejected.push({ id: null, code: "order_id_required" }); continue; }
    if (seenOrderIds.has(id)) {
      duplicateOrderIds.push(id);
      rejected.push({ id, code: "order_id_duplicate" });
      continue;
    }
    seenOrderIds.add(id);
    const placedAt = isoFrom(raw?.placedAt);
    const currency = clean(raw?.currency, 3).toUpperCase();
    const status = clean(raw?.status, 30).toLowerCase();
    const evidence = Array.isArray(raw?.evidence) ? raw.evidence.map((item) => clean(item, 300)).filter(Boolean) : [];
    if (!placedAt) { rejected.push({ id, code: "order_placed_at_invalid" }); continue; }
    if (!/^[A-Z]{3}$/.test(currency)) { rejected.push({ id, code: "order_currency_invalid" }); continue; }
    if (currency !== INCOME_CURRENCY) {
      rejected.push({ id, code: "order_currency_unsupported", currency, expectedCurrency: INCOME_CURRENCY });
      continue;
    }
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
    ordersSupplied: true,
    orderCount,
    completeOrders: completeCount,
    incompleteOrders: incomplete,
    rejectedOrders: rejected,
    duplicateOrderIds,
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

  if (!sales || sales.revenueStatus === "no_verified_orders" || sales.revenueStatus === "orders_not_supplied" || !sales.traffic?.verified) {
    add({
      kind: "missing_demand_and_analytics_evidence",
      severity: "high",
      title: "Actual orders, traffic and conversion are unverified",
      subjectKey: "analytics",
      diagnosis: sales?.verified
        ? "Orders are verified, but traffic/session evidence is missing, so conversion cannot be computed."
        : sales?.revenueStatus === "orders_not_supplied"
          ? "No Shopify orders dataset was supplied to this cycle, so sales are unknown, not zero; revenue, conversion and profit cannot be claimed."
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

function normalizeDemandEvidence({ handle, productPerformance = [] } = {}) {
  const row = (Array.isArray(productPerformance) ? productPerformance : []).find((item) =>
    clean(item?.handle, 300) === handle &&
    Array.isArray(item?.evidence) && item.evidence.map((entry) => clean(entry, 300)).filter(Boolean).length > 0 &&
    Number.isInteger(item?.sessions) && item.sessions >= 0 &&
    Number.isInteger(item?.orders) && item.orders >= 0
  );
  if (!row) {
    return {
      verified: false,
      reason: "no_product_level_sessions_orders_evidence",
      note: "Demand is not inferred from catalog prices, enrichment scores or absent data."
    };
  }
  return {
    verified: true,
    sessions: row.sessions,
    orders: row.orders,
    source: "product_performance_evidence",
    evidence: row.evidence.map((entry) => clean(entry, 300)).filter(Boolean).slice(0, 10),
    checkedAt: isoFrom(row.checkedAt) || null,
    note: "Supplied product-level performance evidence; the engine does not independently audit it."
  };
}

function normalizeCheckoutEvidence({ handle, checkoutEvidence = null } = {}) {
  if (!checkoutEvidence || typeof checkoutEvidence !== "object" || clean(checkoutEvidence.handle, 300) !== handle) {
    return {
      verified: false,
      reason: checkoutEvidence ? "checkout_evidence_handle_mismatch" : "checkout_evidence_missing",
      note: "Checkout completion is not inferred from catalog availability."
    };
  }
  const evidence = Array.isArray(checkoutEvidence.evidence)
    ? checkoutEvidence.evidence.map((entry) => clean(entry, 300)).filter(Boolean)
    : [];
  const addToCart = checkoutEvidence.addToCart === true;
  const checkoutReached = checkoutEvidence.checkoutReached === true;
  const verified = checkoutEvidence.verified === true && addToCart && checkoutReached && evidence.length > 0;
  return {
    verified,
    addToCart,
    checkoutReached,
    source: clean(checkoutEvidence.source, 200) || null,
    evidence: evidence.slice(0, 10),
    checkedAt: isoFrom(checkoutEvidence.checkedAt) || null,
    reason: verified ? null : "checkout_evidence_incomplete_or_unverified",
    note: "Observed add-to-cart and checkout readiness only; no test purchase is performed."
  };
}

/** Build the owner-review execution proposal for the chosen candidate (verified path first). */
export function buildExecutionProposal({
  candidate, catalogAudit, productPerformance = [], checkoutEvidence = null, now = Date.now()
} = {}) {
  if (!candidate) return null;
  const verified = candidate.verifiedEconomics === true;
  const ready = verified && candidate.decision === "REVIEW_FOR_LISTING";
  const supplier = candidate.supplierEvidence || {};
  const demand = normalizeDemandEvidence({ handle: candidate.handle, productPerformance });
  const checkout = normalizeCheckoutEvidence({ handle: candidate.handle, checkoutEvidence });
  const fulfilment = {
    verified: verified === true && Number.isFinite(Number(supplier.supplierReliabilityScore)),
    supplierReliabilityScore: verified ? supplier.supplierReliabilityScore ?? null : null,
    minSupplierStockQuantity: verified ? supplier.minSupplierStockQuantity ?? null : null,
    evidenceUrl: verified ? supplier.evidenceUrl ?? null : null,
    evidenceCheckedAt: verified ? supplier.evidenceCheckedAt ?? null : null,
    note: verified
      ? "Supplier reliability and stock come from the verified enrichment record; independent review is still required."
      : "No verified supplier reliability evidence."
  };
  const missing = [];
  if (!verified) missing.push("verified supplier quote", "verified supplier shipping cost", "platform and payment fee evidence");
  if (!verified || Number(supplier.minSupplierStockQuantity) <= 1) missing.push("dependable supplier stock (more than one unit)");
  if (!demand.verified) missing.push("demand/traffic evidence");
  if (!checkout.verified) missing.push("checkout verification");
  if (!fulfilment.verified) missing.push("fulfilment reliability evidence");
  const verifiedProfitCents = verified && Number.isFinite(Number(candidate.estimatedNetProfitPerOrder))
    ? Math.round(Number(candidate.estimatedNetProfitPerOrder) * 100)
    : null;
  const verifiedMarginPct = verified && Number.isFinite(Number(candidate.estimatedNetMarginPercent))
    ? Number(candidate.estimatedNetMarginPercent)
    : null;
  const title = candidate.title;
  const productUrl = candidate.productUrl || null;
  const observedAt = catalogAudit?.sources?.snapshotFetchedAt || new Date(now).toISOString();
  const inventorySnapshot = Number.isFinite(Number(candidate.inventorySnapshot)) ? Number(candidate.inventorySnapshot) : null;
  if (inventorySnapshot === null || inventorySnapshot <= 1) missing.push("dependable Shopify inventory (more than one unit)");
  const evidenceStatus = (ok) => (ok ? "verified" : "missing");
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
      inventorySnapshot,
      bookkeepingCostVerified: false
    },
    verifiedEconomics: {
      verified: ready,
      contributionProfitCents: ready ? verifiedProfitCents : null,
      contributionMarginPct: ready ? verifiedMarginPct : null,
      minSupplierStockQuantity: verified ? supplier.minSupplierStockQuantity ?? null : null,
      evidenceUrl: verified ? supplier.evidenceUrl ?? null : null,
      evidenceCheckedAt: verified ? supplier.evidenceCheckedAt ?? null : null,
      missing: ready && demand.verified && checkout.verified && fulfilment.verified && inventorySnapshot !== null && inventorySnapshot > 1 ? [] : missing,
      note: "No verified contribution profit exists until a live supplier quote, shipping, fee evidence and the existing profit/margin gate pass."
    },
    economics: {
      sellingPriceCents: candidate.sellingPriceCents,
      bookkeepingUnitCostCents: candidate.bookkeepingUnitCostCents,
      bookkeepingSpreadCents: candidate.bookkeepingSpreadCents,
      supplierQuoteCents: ready ? supplier.supplierCostCents ?? null : null,
      shippingQuoteCents: ready ? supplier.shippingCostCents ?? null : null,
      otherPerOrderCostsCents: ready ? supplier.otherPerOrderCostsCents ?? null : null,
      platformFeeRate: ready ? supplier.platformFeeRate ?? null : null,
      paymentFeeRate: ready ? supplier.paymentFeeRate ?? null : null,
      verifiedContributionProfitCents: ready ? verifiedProfitCents : null,
      verifiedContributionMarginPct: ready ? verifiedMarginPct : null,
      verified: ready,
      evidenceUrl: ready ? supplier.evidenceUrl ?? null : null,
      evidenceCheckedAt: ready ? supplier.evidenceCheckedAt ?? null : null,
      breakEvenFormula: "net revenue - product cost - shipping - other per-order costs - transaction fees - platform fees - refund allowance",
      note: "Bookkeeping spread is not contribution profit and must not be used as one."
    },
    evidence: { demand, checkout, fulfilment },
    requiredEvidence: [
      { id: "supplier_quote", required: true, status: evidenceStatus(ready), description: "Live supplier quote with HTTPS URL, checkedAt within 7 days, item cost and per-variant stock." },
      { id: "supplier_stock", required: true, status: evidenceStatus(verified && Number(supplier.minSupplierStockQuantity) > 1 && inventorySnapshot !== null && inventorySnapshot > 1), description: "More than one unit in supplier stock and snapshot inventory; a single available unit is not a dependable offer." },
      { id: "shipping_and_fees", required: true, status: evidenceStatus(ready && Number.isFinite(Number(supplier.platformFeeRate)) && Number.isFinite(Number(supplier.paymentFeeRate))), description: "Supplier shipping, platform fee rate and payment fee rate with source evidence." },
      { id: "demand_evidence", required: true, status: evidenceStatus(demand.verified), description: "Actual product-level sessions/orders evidence; no invented forecasts." },
      { id: "fulfilment_reliability", required: true, status: evidenceStatus(fulfilment.verified), description: "Supplier reliability evidence and stock; independent review still required." },
      { id: "checkout_verification", required: true, status: evidenceStatus(checkout.verified), description: "Observed add-to-cart and checkout readiness; no test purchase without approval." },
      { id: "independent_review", required: true, status: "pending_owner_review", description: "Separate reviewer re-checks every quote and arithmetic before owner sign-off." }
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
      reasons: [...OWNER_APPROVAL_REASONS]
    },
    nextAction: ready
      ? "Owner review of the evidence package and proposed listing/campaign changes."
      : "Obtain a verified live supplier quote, shipping/fee evidence and demand evidence for this candidate; do not publish yet."
  };
}

function evidenceRecordMatches(actual, expected) {
  if (!actual || !expected || typeof actual !== "object" || typeof expected !== "object") return false;
  if (actual.verified !== expected.verified) return false;
  if ((actual.sessions ?? null) !== (expected.sessions ?? null)) return false;
  if ((actual.orders ?? null) !== (expected.orders ?? null)) return false;
  if ((actual.source ?? null) !== (expected.source ?? null)) return false;
  if ((actual.checkedAt ?? null) !== (expected.checkedAt ?? null)) return false;
  if ((actual.addToCart ?? null) !== (expected.addToCart ?? null)) return false;
  if ((actual.checkoutReached ?? null) !== (expected.checkoutReached ?? null)) return false;
  const left = Array.isArray(actual.evidence) ? actual.evidence : [];
  const right = Array.isArray(expected.evidence) ? expected.evidence : [];
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** TEST: arithmetic and gates for a proposal. Missing evidence fails closed. */
export function testProposal(proposal, { productPerformance = [], checkoutEvidence = null } = {}) {
  if (!proposal) {
    return { ok: false, status: "NO_PROPOSAL", passed: 0, failed: 1, checks: [], readyForOwnerApproval: false };
  }
  const observed = proposal.observed;
  const recomputedSpread = observed.sellingPriceCents - observed.bookkeepingUnitCostCents;
  const expectedDemand = normalizeDemandEvidence({ handle: proposal.handle, productPerformance });
  const expectedCheckout = normalizeCheckoutEvidence({ handle: proposal.handle, checkoutEvidence });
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
      name: "stock.dependable_inventory",
      ok: Number.isFinite(observed.inventorySnapshot) && observed.inventorySnapshot > 1,
      required: true,
      detail: observed.inventorySnapshot === null || observed.inventorySnapshot === undefined
        ? "unit count unknown; one unit is not a dependable offer"
        : `${observed.inventorySnapshot} unit(s) in Shopify snapshot`
    },
    {
      name: "economics.fee_rates_valid",
      ok: typeof proposal.economics?.platformFeeRate === "number" && Number.isFinite(proposal.economics.platformFeeRate) && proposal.economics.platformFeeRate >= 0 && proposal.economics.platformFeeRate < 1 &&
        typeof proposal.economics?.paymentFeeRate === "number" && Number.isFinite(proposal.economics.paymentFeeRate) && proposal.economics.paymentFeeRate >= 0 && proposal.economics.paymentFeeRate < 1,
      required: true,
      detail: `platform ${proposal.economics?.platformFeeRate}, payment ${proposal.economics?.paymentFeeRate}`
    },
    {
      name: "economics.profit_floor",
      ok: proposal.economics?.verified === true && Number.isInteger(proposal.economics.verifiedContributionProfitCents) && proposal.economics.verifiedContributionProfitCents >= Math.round(MIN_NET_PROFIT_PER_ORDER * 100),
      required: true,
      detail: `profit ${proposal.economics?.verifiedContributionProfitCents} cents vs minimum ${Math.round(MIN_NET_PROFIT_PER_ORDER * 100)} cents`
    },
    {
      name: "economics.margin_floor",
      ok: proposal.economics?.verified === true && Number.isFinite(proposal.economics.verifiedContributionMarginPct) && proposal.economics.verifiedContributionMarginPct >= MIN_NET_MARGIN_PERCENT,
      required: true,
      detail: `margin ${proposal.economics?.verifiedContributionMarginPct}% vs minimum ${MIN_NET_MARGIN_PERCENT}%`
    },
    {
      name: "economics.verified_supplier_evidence",
      ok: proposal.verifiedEconomics.verified === true,
      required: true,
      detail: proposal.verifiedEconomics.verified ? "verified economics present" : "missing: " + proposal.verifiedEconomics.missing.join("; ")
    },
    {
      name: "economics.dependable_supplier_stock",
      ok: proposal.verifiedEconomics.verified === true && Number(proposal.verifiedEconomics.minSupplierStockQuantity) > 1,
      required: true,
      detail: proposal.verifiedEconomics.minSupplierStockQuantity === null || proposal.verifiedEconomics.minSupplierStockQuantity === undefined
        ? "no verified supplier stock; one unit is not a dependable offer"
        : `${proposal.verifiedEconomics.minSupplierStockQuantity} supplier unit(s)`
    },
    {
      name: "economics.verified_contribution_profit",
      ok: proposal.economics.verifiedContributionProfitCents !== null,
      required: true,
      detail: proposal.economics.verifiedContributionProfitCents === null ? "unknown; bookkeeping spread is not profit" : String(proposal.economics.verifiedContributionProfitCents)
    },
    {
      name: "evidence.demand_present",
      ok: expectedDemand.verified === true && proposal.evidence?.demand?.verified === true && evidenceRecordMatches(proposal.evidence?.demand, expectedDemand),
      required: true,
      detail: expectedDemand.verified === true && evidenceRecordMatches(proposal.evidence?.demand, expectedDemand)
        ? `${expectedDemand.sessions} sessions / ${expectedDemand.orders} orders supplied`
        : proposal.evidence?.demand?.verified === true
          ? "Proposal demand evidence does not match the supplied product performance records."
          : "No verified product-level demand/traffic evidence attached to this proposal."
    },
    {
      name: "evidence.fulfilment_present",
      ok: proposal.evidence?.fulfilment?.verified === true && Number(proposal.evidence.fulfilment.minSupplierStockQuantity) > 1,
      required: true,
      detail: proposal.evidence?.fulfilment?.verified === true
        ? `supplier reliability score ${proposal.evidence.fulfilment.supplierReliabilityScore}; stock ${proposal.evidence.fulfilment.minSupplierStockQuantity}`
        : "No verified supplier reliability evidence."
    },
    {
      name: "evidence.checkout_verified",
      ok: expectedCheckout.verified === true && proposal.evidence?.checkout?.verified === true && evidenceRecordMatches(proposal.evidence?.checkout, expectedCheckout) && expectedCheckout.addToCart === true && expectedCheckout.checkoutReached === true,
      required: true,
      detail: expectedCheckout.verified === true && evidenceRecordMatches(proposal.evidence?.checkout, expectedCheckout)
        ? "add-to-cart and checkout readiness evidence supplied"
        : proposal.evidence?.checkout?.verified === true
          ? "Proposal checkout evidence does not match the supplied checkout records."
          : "Checkout completion has not been verified."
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
export function verifyProposal(proposal, { snapshot, manifest, enrichment = { products: [] }, productPerformance = [], checkoutEvidence = null, now = Date.now() } = {}) {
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
  const snapshotDoc = normalizeSnapshot(snapshot);
  const storeUrl = snapshotDoc.storeUrl;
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
  const recomputedSpreadPct = product.priceMinCents > 0 ? round2((recomputedSpread / product.priceMinCents) * 100) : null;
  add("arithmetic.spread_matches", recomputedSpread === proposal.observed.bookkeepingSpreadCents, `${recomputedSpread} vs ${proposal.observed.bookkeepingSpreadCents}`);
  const manifestInventory = Number.isFinite(Number(manifestProduct?.totalInventory)) ? Number(manifestProduct.totalInventory) : null;
  add("manifest.inventory_snapshot_matches", proposal.observed.inventorySnapshot === manifestInventory, `${manifestInventory} vs ${proposal.observed.inventorySnapshot}`);
  const duplicatedCatalogFieldsMatch =
    proposal.economics?.sellingPriceCents === product.priceMinCents &&
    proposal.economics?.bookkeepingUnitCostCents === costCents &&
    proposal.economics?.bookkeepingSpreadCents === recomputedSpread &&
    proposal.observed?.bookkeepingSpreadPct === recomputedSpreadPct;
  add("catalog.duplicated_fields_match", duplicatedCatalogFieldsMatch, duplicatedCatalogFieldsMatch ? "duplicated catalog/economics fields match fresh manifest and snapshot" : "a duplicated catalog/economics field does not match fresh manifest and snapshot");
  const expectedDemand = normalizeDemandEvidence({ handle: proposal.handle, productPerformance });
  const expectedCheckout = normalizeCheckoutEvidence({ handle: proposal.handle, checkoutEvidence });
  add("evidence.demand_matches_source", evidenceRecordMatches(proposal.evidence?.demand, expectedDemand), evidenceRecordMatches(proposal.evidence?.demand, expectedDemand) ? "demand evidence matches supplied product performance" : "demand evidence does not match supplied product performance");
  add("evidence.checkout_matches_source", evidenceRecordMatches(proposal.evidence?.checkout, expectedCheckout), evidenceRecordMatches(proposal.evidence?.checkout, expectedCheckout) ? "checkout evidence matches supplied checkout records" : "checkout evidence does not match supplied checkout records");

  const enrichmentList = normalizeEnrichment(enrichment);
  const record = enrichmentList.find((item) => String(item?.shopifyProductId || "") === String(product.shopifyProductId || ""))
    || enrichmentList.find((item) => String(item?.handle || "") === proposal.handle);
  const summaryVerified = proposal.verifiedEconomics?.verified === true;
  const readyStatus = proposal.status === "READY_FOR_OWNER_REVIEW";
  const economicsClaimed = readyStatus || summaryVerified || proposal.economics?.verified === true;
  const expectedTitle = summaryVerified
    ? (manifestProduct?.title || product.title || proposal.handle)
    : (product.title || proposal.handle);
  const expectedProductUrl = summaryVerified
    ? (manifestProduct?.productUrl || product.productUrl || null)
    : (product.productUrl || null);
  const provenanceMatches =
    proposal.title === expectedTitle &&
    proposal.productUrl === expectedProductUrl &&
    proposal.observed?.snapshotUrl === (snapshotDoc.sourceUrl || null) &&
    proposal.observed?.snapshotFetchedAt === (snapshotDoc.fetchedAt || null) &&
    proposal.observed?.currency === INCOME_CURRENCY &&
    proposal.observed?.bookkeepingCostVerified === false;
  add("proposal.provenance_matches", provenanceMatches, provenanceMatches ? "title, URL, snapshot source/time and currency match fresh evidence" : "title, URL, snapshot source/time or currency does not match fresh evidence");
  const safetyFieldsMatch = proposal.listingDraft?.approvalRequired === true &&
    proposal.campaignDraft?.approvalRequired === true &&
    proposal.campaignDraft?.disclosureRequired === true &&
    Array.isArray(proposal.ownerApproval?.reasons) &&
    proposal.ownerApproval.reasons.length === OWNER_APPROVAL_REASONS.length &&
    proposal.ownerApproval.reasons.every((reason, index) => reason === OWNER_APPROVAL_REASONS[index]);
  add("proposal.safety_fields_match", safetyFieldsMatch, safetyFieldsMatch ? "draft approval, disclosure and owner-reason fields match the generated contract" : "a draft approval, disclosure or owner-reason field does not match the generated contract");
  if (economicsClaimed) {
    const manifestFreshness = evaluateManifestFreshness({ generatedAt: manifestDoc.generatedAt }, now);
    add("manifest.freshness", manifestFreshness.fresh === true, manifestFreshness.fresh ? "manifest is fresh" : `manifest is stale or undated (age ${manifestFreshness.ageHours ?? "unknown"}h)`);
    const manifestActive = String(manifestProduct?.status || "").trim().toUpperCase() === "ACTIVE";
    add("manifest.product_active", manifestActive, manifestActive ? "manifest product is ACTIVE" : `manifest product status is ${String(manifestProduct?.status || "missing")}, not ACTIVE`);
    add("manifest.dependable_inventory", manifestInventory !== null && manifestInventory > 1, manifestInventory !== null && manifestInventory > 1 ? `${manifestInventory} units in manifest snapshot` : "manifest inventory is missing or one unit; one unit is not a dependable offer");
    const evidenceTime = Date.parse(record?.evidenceCheckedAt ?? "");
    const evidenceFresh = Number.isFinite(evidenceTime) && now - evidenceTime >= -5 * 60 * 1000 && now - evidenceTime <= 7 * 24 * 60 * 60 * 1000;
    const baseEvidenceOk = Boolean(record && record.verified === true && /^https:\/\//i.test(String(record.evidenceUrl || "")) && evidenceFresh && manifestProduct && proposal.verifiedEconomics.verified === true);
    add("economics.verified_evidence_matches", baseEvidenceOk, baseEvidenceOk ? "verified fresh enrichment exists" : "verified economics was claimed without matching fresh verified enrichment");
    const evidenceReferenceMatches = baseEvidenceOk &&
      String(record.evidenceUrl || "") === String(proposal.economics.evidenceUrl || "") &&
      isoFrom(record.evidenceCheckedAt) === proposal.economics.evidenceCheckedAt;
    add("economics.evidence_reference_matches", evidenceReferenceMatches, evidenceReferenceMatches ? "quote URL and checked date match fresh enrichment" : "proposal quote URL or checked date does not match fresh enrichment");
    const feeRateValid = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value < 1;
    const feeRatesValid = feeRateValid(record?.platformFeeRate) && feeRateValid(record?.paymentFeeRate);
    add("economics.fee_rates_valid", baseEvidenceOk && feeRatesValid, feeRatesValid ? `fee rates are in range (${record.platformFeeRate}, ${record.paymentFeeRate})` : "platform or payment fee rate is missing or outside [0, 1)");
    const supplierOk = baseEvidenceOk &&
      centsFrom(record.supplierCost) === proposal.economics.supplierQuoteCents &&
      centsFrom(record.shippingCost) === proposal.economics.shippingQuoteCents &&
      centsFrom(record.otherPerOrderCosts) === proposal.economics.otherPerOrderCostsCents &&
      Number(record.platformFeeRate) === proposal.economics.platformFeeRate &&
      Number(record.paymentFeeRate) === proposal.economics.paymentFeeRate;
    add("economics.supplier_evidence_matches", supplierOk, supplierOk ? "supplier cost, shipping and fee inputs match fresh enrichment" : "proposal supplier inputs do not match fresh enrichment");
    const reliability = Number(record.supplierReliabilityScore);
    const reliabilityMatches = baseEvidenceOk && typeof record.supplierReliabilityScore === "number" && Number.isFinite(record.supplierReliabilityScore) && record.supplierReliabilityScore >= 0 && record.supplierReliabilityScore <= 100 &&
      record.supplierReliabilityScore === proposal.evidence?.fulfilment?.supplierReliabilityScore && proposal.evidence?.fulfilment?.verified === true;
    add("economics.supplier_reliability_matches", reliabilityMatches, reliabilityMatches ? `supplier reliability score ${record.supplierReliabilityScore} matches fresh enrichment` : "proposal fulfilment reliability does not match fresh enrichment");
    const fulfilmentEvidenceMatches = baseEvidenceOk &&
      String(proposal.evidence?.fulfilment?.evidenceUrl || "") === String(record.evidenceUrl || "") &&
      proposal.evidence?.fulfilment?.evidenceCheckedAt === isoFrom(record.evidenceCheckedAt);
    add("evidence.fulfilment_reference_matches", fulfilmentEvidenceMatches, fulfilmentEvidenceMatches ? "fulfilment quote URL and checked date match fresh enrichment" : "proposal fulfilment quote URL or checked date does not match fresh enrichment");
    const enrichmentVariants = Array.isArray(record?.variants) ? record.variants : [];
    const manifestVariantIds = new Set((Array.isArray(manifestProduct.variants) ? manifestProduct.variants : [])
      .map((variant) => String(variant?.shopifyVariantId ?? variant?.id ?? ""))
      .filter(Boolean));
    const stockValues = enrichmentVariants
      .filter((variant) => manifestVariantIds.size === 0 || manifestVariantIds.has(String(variant?.shopifyVariantId)))
      .map((variant) => Number(variant?.supplierStockQuantity))
      .filter(Number.isFinite);
    const minSupplierStock = stockValues.length
      ? Math.min(...stockValues)
      : (Number.isFinite(Number(record?.supplierStockQuantity)) ? Number(record.supplierStockQuantity) : null);
    const stockMatches = baseEvidenceOk && minSupplierStock !== null && minSupplierStock > 1 &&
      minSupplierStock === Number(proposal.verifiedEconomics.minSupplierStockQuantity) &&
      Number(proposal.evidence?.fulfilment?.minSupplierStockQuantity) === minSupplierStock;
    add("economics.supplier_stock_matches", stockMatches, stockMatches ? `minimum supplier stock ${minSupplierStock} matches fresh enrichment` : "proposal supplier stock does not match fresh enrichment");
    const manifestVariants = Array.isArray(manifestProduct.variants) ? manifestProduct.variants : [];
    const gateVariantInputsValid = manifestVariants.length > 0 && manifestVariants.every((variant) => {
      const variantId = variant.shopifyVariantId ?? variant.id ?? null;
      const variantRecord = enrichmentVariants.find((entry) => String(entry.shopifyVariantId) === String(variantId));
      const variantCost = variantRecord?.supplierCost ?? variant.supplierCost ?? record.supplierCost;
      return Boolean(variantRecord) &&
        typeof variantRecord.supplierStockQuantity === "number" && Number.isFinite(variantRecord.supplierStockQuantity) && variantRecord.supplierStockQuantity > 1 &&
        (variantRecord.supplierCost === undefined || (typeof variantRecord.supplierCost === "number" && Number.isFinite(variantRecord.supplierCost) && variantRecord.supplierCost >= 0)) &&
        typeof variantCost === "number" && Number.isFinite(variantCost) && variantCost >= 0;
    });
    const gateInputsValid = baseEvidenceOk &&
      typeof record.supplierCost === "number" && Number.isFinite(record.supplierCost) && record.supplierCost >= 0 &&
      typeof record.shippingCost === "number" && Number.isFinite(record.shippingCost) && record.shippingCost >= 0 &&
      typeof record.otherPerOrderCosts === "number" && Number.isFinite(record.otherPerOrderCosts) && record.otherPerOrderCosts >= 0 &&
      feeRatesValid &&
      typeof record.demandScore === "number" && Number.isFinite(record.demandScore) && record.demandScore >= 0 && record.demandScore <= 100 &&
      typeof record.demoScore === "number" && Number.isFinite(record.demoScore) && record.demoScore >= 0 && record.demoScore <= 100 &&
      typeof record.supplierReliabilityScore === "number" && Number.isFinite(record.supplierReliabilityScore) && record.supplierReliabilityScore >= 0 && record.supplierReliabilityScore <= 100 &&
      gateVariantInputsValid;
    add("economics.gate_inputs_valid", gateInputsValid, gateInputsValid ? "supplier gate inputs are strict numbers within bounds" : "a supplier gate input is missing, a numeric string, or outside its allowed bounds");
    let liveVariantBindingOk = false;
    let profitCents = null;
    let marginPct = null;
    if (baseEvidenceOk && supplierOk && reliabilityMatches && stockMatches && gateInputsValid && Array.isArray(manifestProduct.variants) && manifestProduct.variants.length > 0) {
      const liveVariants = new Map(product.variants
        .filter((variant) => variant?.shopifyVariantId)
        .map((variant) => [String(variant.shopifyVariantId), variant]));
      const variantProfits = [];
      const variantMargins = [];
      let allBound = true;
      for (const variant of manifestProduct.variants) {
        const variantId = variant.shopifyVariantId ?? variant.id ?? null;
        const liveVariant = liveVariants.get(String(variantId));
        const variantRecord = enrichmentVariants.find((entry) => String(entry.shopifyVariantId) === String(variantId));
        if (!liveVariant || liveVariant.priceCents === null || liveVariant.available !== true || !variantRecord) {
          allBound = false;
          break;
        }
        const variantStock = variantRecord.supplierStockQuantity;
        const variantCost = variantRecord.supplierCost ?? record.supplierCost;
        if (typeof variantStock !== "number" || !Number.isFinite(variantStock) || variantStock <= 1 || typeof variantCost !== "number" || !Number.isFinite(variantCost) || variantCost < 0) {
          allBound = false;
          break;
        }
        const price = liveVariant.priceCents / 100;
        const supplierCost = variantCost;
        const shipping = record.shippingCost;
        const other = record.otherPerOrderCosts;
        const fees = price * (record.platformFeeRate + record.paymentFeeRate);
        if (![price, supplierCost, shipping, other, fees].every(Number.isFinite)) {
          allBound = false;
          break;
        }
        const profit = price - supplierCost - shipping - other - fees;
        variantProfits.push(profit);
        variantMargins.push(round2((profit / price) * 100));
      }
      liveVariantBindingOk = allBound && variantProfits.length === manifestProduct.variants.length && variantMargins.length === manifestProduct.variants.length;
      if (liveVariantBindingOk) {
        profitCents = Math.round(Math.min(...variantProfits) * 100);
        marginPct = Math.min(...variantMargins);
      }
    }
    add("economics.live_snapshot_variants_match", liveVariantBindingOk, liveVariantBindingOk ? "live variant prices and availability are bound, with per-variant supplier stock" : "live snapshot price/availability/supplier stock binding is incomplete");
    const liveBound = manifestProduct ? bindManifestItemToLive(manifestProduct, product) : { complete: false, item: null };
    const gate = liveBound.complete ? evaluateProductVariants(liveBound.item, record) : null;
    const gateDecisions = Array.isArray(gate?.variantDecisions) ? gate.variantDecisions : [];
    const gateProfits = gateDecisions.map((decision) => decision?.estimatedNetProfitPerOrder).filter((value) => typeof value === "number" && Number.isFinite(value));
    const gateMargins = gateDecisions.map((decision) => decision?.estimatedNetMarginPercent).filter((value) => typeof value === "number" && Number.isFinite(value));
    const gateProfitCents = gateProfits.length ? Math.round(Math.min(...gateProfits) * 100) : null;
    const gateMarginPct = gateMargins.length ? Math.min(...gateMargins) : null;
    const gateReview = baseEvidenceOk && gateInputsValid && gate?.eligibleForRanking === true && gate?.decision === "REVIEW_FOR_LISTING";
    add("economics.supplier_gate_review", gateReview, gateReview ? "existing supplier gate returned REVIEW_FOR_LISTING" : `existing supplier gate returned ${gate?.decision || "no decision"}`);
    const gateValuesMatch = gateReview && gateProfitCents !== null && gateMarginPct !== null && gateProfitCents === profitCents && gateMarginPct === marginPct;
    add("economics.supplier_gate_values_match", gateValuesMatch, gateValuesMatch ? "existing supplier gate profit and margin match live recomputation" : `existing gate ${gateProfitCents}/${gateMarginPct} vs live ${profitCents}/${marginPct}`);
    const economics = proposal.economics || {};
    const verifiedSummary = proposal.verifiedEconomics || {};
    const profitFieldsMatch = profitCents !== null &&
      economics.verifiedContributionProfitCents === profitCents &&
      verifiedSummary.contributionProfitCents === profitCents;
    const profitOk = baseEvidenceOk && supplierOk && reliabilityMatches && stockMatches && liveVariantBindingOk && profitFieldsMatch;
    add("economics.verified_contribution_matches", profitOk, profitOk ? `recomputed worst-case contribution ${profitCents} cents from live prices` : `recomputed ${profitCents} vs proposed ${economics.verifiedContributionProfitCents}/${verifiedSummary.contributionProfitCents}`);
    const profitFloorOk = baseEvidenceOk && profitCents !== null && profitCents >= Math.round(MIN_NET_PROFIT_PER_ORDER * 100);
    add("economics.profit_floor_met", profitFloorOk, profitFloorOk ? `contribution ${profitCents} cents meets minimum ${Math.round(MIN_NET_PROFIT_PER_ORDER * 100)} cents` : `contribution ${profitCents} cents is below minimum ${Math.round(MIN_NET_PROFIT_PER_ORDER * 100)} cents`);
    const marginFieldsMatch = marginPct !== null &&
      economics.verifiedContributionMarginPct === marginPct &&
      verifiedSummary.contributionMarginPct === marginPct;
    const marginOk = baseEvidenceOk && liveVariantBindingOk && marginFieldsMatch;
    add("economics.verified_margin_matches", marginOk, marginOk ? `recomputed worst-case margin ${marginPct}% from live prices` : `recomputed ${marginPct} vs proposed ${economics.verifiedContributionMarginPct}/${verifiedSummary.contributionMarginPct}`);
    const marginFloorOk = baseEvidenceOk && marginPct !== null && marginPct >= MIN_NET_MARGIN_PERCENT;
    add("economics.margin_floor_met", marginFloorOk, marginFloorOk ? `margin ${marginPct}% meets minimum ${MIN_NET_MARGIN_PERCENT}%` : `margin ${marginPct}% is below minimum ${MIN_NET_MARGIN_PERCENT}%`);
    const duplicateFieldsMatch = economics.verified === true && verifiedSummary.verified === true &&
      verifiedSummary.minSupplierStockQuantity === minSupplierStock &&
      verifiedSummary.evidenceUrl === record.evidenceUrl &&
      verifiedSummary.evidenceCheckedAt === isoFrom(record.evidenceCheckedAt);
    add("economics.verified_fields_match", duplicateFieldsMatch, duplicateFieldsMatch ? "duplicated verified economics fields agree with fresh enrichment" : "a duplicated verified-economics field does not match fresh enrichment");
  } else {
    add("economics.not_overclaimed", true, "research proposal does not claim verified economics");
  }
  const expectedMissing = [];
  if (!summaryVerified) expectedMissing.push("verified supplier quote", "verified supplier shipping cost", "platform and payment fee evidence");
  if (!summaryVerified || !(Number(proposal.verifiedEconomics?.minSupplierStockQuantity) > 1)) expectedMissing.push("dependable supplier stock (more than one unit)");
  if (!expectedDemand.verified) expectedMissing.push("demand/traffic evidence");
  if (!expectedCheckout.verified) expectedMissing.push("checkout verification");
  if (!(summaryVerified && proposal.evidence?.fulfilment?.verified === true)) expectedMissing.push("fulfilment reliability evidence");
  if (!(Number(proposal.observed?.inventorySnapshot) > 1)) expectedMissing.push("dependable Shopify inventory (more than one unit)");
  const actualMissing = Array.isArray(proposal.verifiedEconomics?.missing) ? proposal.verifiedEconomics.missing : null;
  const missingMatches = actualMissing !== null && actualMissing.length === expectedMissing.length && expectedMissing.every((value, index) => actualMissing[index] === value);
  add("economics.missing_evidence_matches", missingMatches, missingMatches ? "verified-economics missing-evidence list matches derived state" : "verified-economics missing-evidence list does not match derived state");
  const requiredList = Array.isArray(proposal.requiredEvidence) ? proposal.requiredEvidence : [];
  const expectedRequiredStatuses = {
    supplier_quote: readyStatus ? "verified" : "missing",
    supplier_stock: summaryVerified && Number(proposal.verifiedEconomics?.minSupplierStockQuantity) > 1 && Number(proposal.observed?.inventorySnapshot) > 1 ? "verified" : "missing",
    shipping_and_fees: readyStatus ? "verified" : "missing",
    demand_evidence: expectedDemand.verified ? "verified" : "missing",
    fulfilment_reliability: summaryVerified && proposal.evidence?.fulfilment?.verified === true ? "verified" : "missing",
    checkout_verification: expectedCheckout.verified ? "verified" : "missing",
    independent_review: "pending_owner_review"
  };
  const actualRequiredStatuses = new Map(requiredList.map((item) => [item?.id, item?.status]));
  const requiredEvidenceMatches = actualRequiredStatuses.size === Object.keys(expectedRequiredStatuses).length &&
    requiredList.every((item) => item?.required === true) &&
    Object.entries(expectedRequiredStatuses).every(([id, status]) => actualRequiredStatuses.get(id) === status);
  add("evidence.required_statuses_match", requiredEvidenceMatches, requiredEvidenceMatches ? "required-evidence statuses match derived evidence state" : "a required-evidence status does not match the derived evidence state");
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

function sortByKey(list, keyFn) {
  return [...(Array.isArray(list) ? list : [])].sort((left, right) => String(keyFn(left) ?? "").localeCompare(String(keyFn(right) ?? "")));
}

/**
 * Cycle identity covers every evidence input that can change the diagnosis, proposal, tests or
 * verification. A new quote, order, traffic row, cost or health probe must produce a new cycle id
 * so the prior log cannot swallow changed VERIFY/TEST outcomes.
 */
function cycleIdFor({ snapshot, manifest, enrichment, orders, traffic, productPerformance, automationHealth, financeLedger, checkoutEvidence, audit } = {}) {
  const doc = normalizeSnapshot(snapshot);
  const man = normalizeManifest(manifest);
  const material = {
    snapshot: {
      sourceUrl: doc.sourceUrl,
      fetchedAt: doc.fetchedAt,
      storeUrl: doc.storeUrl,
      products: sortByKey(doc.products, (product) => clean(product?.handle, 300)).map((product) => ({
        id: product?.id ?? null,
        handle: product?.handle ?? null,
        status: product?.status ?? null,
        productType: product?.product_type ?? product?.productType ?? null,
        variants: sortByKey(product?.variants, (variant) => variant?.id ?? variant?.shopifyVariantId ?? variant?.title ?? "").map((variant) => ({
          id: variant?.id ?? variant?.shopifyVariantId ?? null,
          title: variant?.title ?? null,
          price: variant?.price ?? null,
          available: variant?.available === true || variant?.availableForSale === true
        }))
      }))
    },
    manifest: {
      generatedAt: man.generatedAt,
      storeUrl: man.storeUrl,
      products: sortByKey(man.products, (product) => clean(product?.handle, 300)).map((product) => ({
        handle: product?.handle ?? null,
        shopifyProductId: product?.shopifyProductId ?? null,
        status: product?.status ?? null,
        shopifyUnitCostMin: product?.shopifyUnitCostMin ?? null,
        shopifyUnitCost: product?.shopifyUnitCost ?? null,
        minVariantPrice: product?.minVariantPrice ?? null,
        totalInventory: product?.totalInventory ?? null,
        variants: sortByKey(product?.variants, (variant) => variant?.shopifyVariantId ?? variant?.id ?? variant?.title ?? "").map((variant) => ({
          shopifyVariantId: variant?.shopifyVariantId ?? variant?.id ?? null,
          price: variant?.price ?? null,
          availableForSale: variant?.availableForSale === true,
          inventoryQuantity: variant?.inventoryQuantity ?? null
        }))
      }))
    },
    enrichment: sortByKey(normalizeEnrichment(enrichment), (record) => clean(record?.shopifyProductId || record?.handle, 300)),
    ordersSupplied: Array.isArray(orders),
    orders: sortByKey(orders, (order) => clean(order?.id, 120)),
    traffic: traffic ?? null,
    productPerformance: sortByKey(productPerformance, (row) => clean(row?.handle, 300)),
    automationHealth: automationHealth ?? null,
    financeLedger: financeLedger ?? null,
    checkoutEvidence: checkoutEvidence ?? null,
    audit: audit
      ? {
          manifestGeneratedAt: audit.sources?.manifestGeneratedAt ?? null,
          manifestFresh: audit.sources?.manifestFresh ?? null,
          enrichmentRecordCount: audit.sources?.enrichmentRecordCount ?? null,
          verifiedEligible: audit.verifiedEconomics?.eligibleCount ?? null
        }
      : null
  };
  return "cyc_" + hash(stableStringify(material), 24);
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
      ordersSupplied: sales.ordersSupplied,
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
  orders = null, traffic = null, productPerformance = [], automationHealth = null,
  financeLedger = null, priorEvents = [], now = Date.now(), actor = "ax:income", selectedHandle = null,
  checkoutEvidence = null
} = {}) {
  const at = new Date(now).toISOString();
  const catalogAudit = auditCatalog({ snapshot, manifest, enrichment, now });
  const catalogDiff = diffCatalog(previousSnapshot, snapshot, { storeUrl: catalogAudit.storeUrl });
  const sales = summarizeSalesLedger({ orders, traffic, now });
  const underperformers = detectUnderperformers(productPerformance);
  const work = diagnoseWorkItems({
    catalogAudit, diff: catalogDiff, sales, underperformers, automationHealth, now
  });
  const verifiedList = catalogAudit.verifiedEconomics.candidates;
  const candidate = selectedHandle
    ? ((verifiedList.find((item) => item.handle === selectedHandle) || catalogAudit.researchCandidates.find((item) => item.handle === selectedHandle)) || null)
    : (catalogAudit.selectedVerifiedCandidate || catalogAudit.selectedResearchCandidate);
  const proposal = buildExecutionProposal({ candidate, catalogAudit, productPerformance, checkoutEvidence, now });
  const tests = testProposal(proposal, { productPerformance, checkoutEvidence });
  const verification = proposal
    ? verifyProposal(proposal, { snapshot, manifest, enrichment, productPerformance, checkoutEvidence, now })
    : { verified: false, scope: "none", economicsVerified: false, checks: [], reason: "no_research_candidate", verifiedAt: at };
  const cycleId = cycleIdFor({
    snapshot, manifest, enrichment, orders, traffic, productPerformance,
    automationHealth, financeLedger, checkoutEvidence, audit: catalogAudit
  });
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
  const economics = proposal.economics || {};
  const verifiedCostInputsComplete = economics.verified === true &&
    Number.isFinite(observed?.sellingPriceCents) &&
    [economics.supplierQuoteCents, economics.shippingQuoteCents, economics.otherPerOrderCostsCents].every(Number.isFinite) &&
    [economics.platformFeeRate, economics.paymentFeeRate].every(Number.isFinite);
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
    // Research candidates only have the public price, so missing supplier/shipping/fee inputs stay
    // missing and computeEconomics returns complete:false. Verified proposals supply the gate inputs.
    economics: verifiedCostInputsComplete
      ? {
          price: observed.sellingPriceCents / 100,
          supplierCost: economics.supplierQuoteCents / 100,
          shipping: (economics.shippingQuoteCents + economics.otherPerOrderCostsCents) / 100,
          fees: round2((observed.sellingPriceCents / 100) * (economics.platformFeeRate + economics.paymentFeeRate)),
          currency: INCOME_CURRENCY
        }
      : { price: observed.sellingPriceCents / 100, currency: INCOME_CURRENCY },
    confidence: verifiedCostInputsComplete ? 70 : 20,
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
