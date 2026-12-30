import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  INCOME_STAGES,
  normalizePublicProduct,
  auditCatalog,
  diffCatalog,
  summarizeSalesLedger,
  detectUnderperformers,
  rankResearchCandidates,
  buildExecutionProposal,
  testProposal,
  verifyProposal,
  reconcileIncomeCycle,
  runIncomeWorkflow,
  persistIncomeOpportunity
} from "../ax-income-engine.mjs";
import { parseAgentDirective } from "../ax-agent-task-worker.mjs";
import { createOpportunityService, createOpportunityRepositoryFromQuery } from "../ax-opportunities.mjs";

const STORE = "https://store.example";
const NOW = Date.parse("2026-12-29T16:00:00.000Z");
const at = (offsetMs = 0) => new Date(NOW + offsetMs).toISOString();

function snapshot(products, fetchedAt = at()) {
  return { fetchedAt, sourceUrl: STORE + "/products.json", storeUrl: STORE, products };
}

const V1_PRODUCTS = [
  {
    id: 101, handle: "car-trunk-organizer", title: "Car Multi-Pocket Trunk Organizer",
    product_type: "Car Accessories", published_at: at(-86400000),
    variants: [{ id: 1001, title: "Black", price: "72.37", available: true }]
  },
  {
    id: 102, handle: "sold-out-lamp", title: "Sold Out Ambient Lamp",
    product_type: "Home", published_at: at(-86400000),
    variants: [{ id: 1002, title: "White", price: "39.99", available: false }]
  },
  {
    id: 103, handle: "partial-bag", title: "Travel Shoulder Bag",
    product_type: "Bags", published_at: at(-86400000),
    variants: [
      { id: 1003, title: "Black", price: "29.99", available: true },
      { id: 1004, title: "Tan", price: "34.99", available: false }
    ]
  },
  {
    id: 104, handle: "new-globe", title: "8 inch Globe Magnetic Suspension",
    product_type: "Office Decor", published_at: at(-3600000),
    variants: [{ id: 1005, title: "Blue", price: "122.29", available: true }]
  }
];

function manifest({ generatedAt = "2026-10-21T01:38:55.078Z" } = {}) {
  return {
    generatedAt,
    store: "DropPilot",
    storeUrl: STORE,
    products: [
      {
        handle: "car-trunk-organizer", shopifyProductId: "gid://shopify/Product/101",
        title: "Car Multi-Pocket Trunk Organizer", status: "ACTIVE", minVariantPrice: 72.37,
        shopifyUnitCostMin: 43.42, totalInventory: 10,
        variants: [{ shopifyVariantId: "gid://shopify/ProductVariant/1001", title: "Black", price: 72.37, availableForSale: true, inventoryQuantity: 10, inventoryPolicy: "DENY" }]
      },
      {
        handle: "sold-out-lamp", shopifyProductId: "gid://shopify/Product/102",
        title: "Sold Out Ambient Lamp", status: "ACTIVE", minVariantPrice: 39.99,
        shopifyUnitCostMin: 15, totalInventory: 0,
        variants: [{ shopifyVariantId: "gid://shopify/ProductVariant/1002", title: "White", price: 39.99, availableForSale: false, inventoryQuantity: 0, inventoryPolicy: "DENY" }]
      },
      {
        handle: "partial-bag", shopifyProductId: "gid://shopify/Product/103",
        title: "Travel Shoulder Bag", status: "ACTIVE", minVariantPrice: 29.99,
        shopifyUnitCostMin: 10, totalInventory: 5,
        variants: [{ shopifyVariantId: "gid://shopify/ProductVariant/1003", title: "Black", price: 29.99, availableForSale: true, inventoryQuantity: 5, inventoryPolicy: "DENY" }]
      },
      {
        handle: "delisted-item", shopifyProductId: "gid://shopify/Product/999",
        title: "Delisted Item", status: "ACTIVE", minVariantPrice: 20, shopifyUnitCostMin: 8, totalInventory: 2, variants: []
      }
    ]
  };
}

function verifiedEnrichment(overrides = {}) {
  return {
    products: [{
      shopifyProductId: "gid://shopify/Product/101",
      supplierCost: 20,
      supplierStockQuantity: 50,
      shippingCost: 5,
      otherPerOrderCosts: 0,
      platformFeeRate: 0.08,
      paymentFeeRate: 0.03,
      demandScore: 70,
      demoScore: 80,
      supplierReliabilityScore: 80,
      verified: true,
      evidenceUrl: "https://supplier.example/quote",
      evidenceCheckedAt: at(-3600000),
      variants: [{ shopifyVariantId: "gid://shopify/ProductVariant/1001", supplierCost: 20, supplierStockQuantity: 50 }],
      ...overrides
    }]
  };
}

test("normalizes public Shopify products and keeps availability explicit", () => {
  const product = normalizePublicProduct(V1_PRODUCTS[0], { storeUrl: STORE });
  assert.equal(product.shopifyProductId, "gid://shopify/Product/101");
  assert.equal(product.priceMinCents, 7237);
  assert.equal(product.availability, "all");
  assert.equal(product.productUrl, STORE + "/products/car-trunk-organizer");
  const partial = normalizePublicProduct(V1_PRODUCTS[2], { storeUrl: STORE });
  assert.equal(partial.availability, "partial");
  assert.equal(partial.availableVariantCount, 1);
  assert.equal(partial.variantCount, 2);
});

test("catalog audit separates observed facts, unverified bookkeeping spread and verified economics", () => {
  const audit = auditCatalog({ snapshot: snapshot(V1_PRODUCTS), manifest: manifest(), now: NOW });
  assert.equal(audit.catalog.productCount, 4);
  assert.equal(audit.catalog.variantCount, 5);
  assert.deepEqual(audit.catalog.availability, { all: 2, partial: 1, none: 1 });
  assert.equal(audit.catalog.soldOutCount, 1);
  assert.equal(audit.catalog.partialStockCount, 1);
  assert.equal(audit.manifestComparison.matchedLiveCount, 3);
  assert.equal(audit.manifestComparison.newLiveCount, 1);
  assert.equal(audit.manifestComparison.delistedFromLiveCount, 1);
  assert.equal(audit.manifestComparison.minPriceChangeCount, 0);
  assert.equal(audit.bookkeeping.label, "BOOKKEEPING_SPREAD_UNVERIFIED");
  assert.equal(audit.bookkeeping.verified, false);
  assert.equal(audit.bookkeeping.candidateCount, 3);
  assert.equal(audit.verifiedEconomics.eligibleCount, 0);
  assert.equal(audit.researchCandidates.length, 1, "only the all-variant-available, qualified-spread product is a research candidate");
  const candidate = audit.researchCandidates[0];
  assert.equal(candidate.handle, "car-trunk-organizer");
  assert.equal(candidate.bookkeepingSpreadCents, 2895);
  assert.equal(candidate.bookkeepingSpreadPct, 40);
  assert.equal(candidate.verifiedEconomics, false);
  assert.ok(candidate.riskFlags.includes("no_verified_supplier_quote"));
  assert.ok(candidate.riskFlags.includes("no_demand_evidence"));
  assert.equal(audit.selectedResearchCandidate.handle, "car-trunk-organizer");
  assert.equal(audit.selectedResearchCandidate.productType, "Car Accessories");
  assert.match(audit.selectedResearchCandidate.selectionBasis, /automotive/);
});

test("verified enrichment passes the existing supplier gate and computes real contribution arithmetic", () => {
  const freshManifest = manifest({ generatedAt: at(-3600000) });
  const audit = auditCatalog({
    snapshot: snapshot(V1_PRODUCTS), manifest: freshManifest, enrichment: verifiedEnrichment(), now: NOW
  });
  assert.equal(audit.sources.manifestFresh, true);
  assert.equal(audit.verifiedEconomics.eligibleCount, 1);
  const verified = audit.verifiedEconomics.candidates[0];
  assert.equal(verified.handle, "car-trunk-organizer");
  assert.equal(verified.decision, "REVIEW_FOR_LISTING");
  assert.equal(verified.eligibleForRanking, true);
  // 72.37 - 20 - 5 - 0 - (72.37*0.08) - (72.37*0.03) = 39.41
  assert.equal(verified.estimatedNetProfitPerOrder, 39.41);
  assert.equal(audit.bookkeeping.verified, false, "bookkeeping remains unverified even when enrichment exists");

  const stale = auditCatalog({
    snapshot: snapshot(V1_PRODUCTS), manifest: manifest(), enrichment: verifiedEnrichment(), now: NOW
  });
  assert.equal(stale.verifiedEconomics.eligibleCount, 0, "a stale manifest holds even otherwise-valid enrichment");
});

test("catalog diff detects new, delisted, price and availability changes", () => {
  const v2Products = [
    { ...V1_PRODUCTS[0], variants: [{ id: 1001, title: "Black", price: "69.99", available: true }] },
    { ...V1_PRODUCTS[3], variants: [{ id: 1005, title: "Blue", price: "122.29", available: false }] },
    { id: 105, handle: "brand-new", title: "Brand New Item", product_type: "Home", variants: [{ id: 1006, title: "Default", price: "19.99", available: true }] }
  ];
  const diff = diffCatalog(snapshot(V1_PRODUCTS, at(-3600000)), snapshot(v2Products), { storeUrl: STORE });
  assert.equal(diff.hasPrevious, true);
  assert.deepEqual(diff.newProducts.map((item) => item.handle), ["brand-new"]);
  assert.deepEqual(diff.delistedProducts.map((item) => item.handle).sort(), ["partial-bag", "sold-out-lamp"]);
  assert.equal(diff.priceChanges.length, 1);
  assert.equal(diff.priceChanges[0].handle, "car-trunk-organizer");
  assert.equal(diff.priceChanges[0].deltaCents, -238);
  assert.equal(diff.availabilityChanges.length, 1);
  assert.equal(diff.availabilityChanges[0].handle, "new-globe");
  assert.equal(diff.availabilityChanges[0].to.state, "none");

  const first = diffCatalog(null, snapshot(V1_PRODUCTS), { storeUrl: STORE });
  assert.equal(first.baselineOnly, true);
  assert.equal(first.newProducts.length, 0);
});

test("sales ledger never turns missing costs or absent orders into verified revenue or profit", () => {
  const absent = summarizeSalesLedger({ traffic: null, now: NOW });
  assert.equal(absent.ordersSupplied, false);
  assert.equal(absent.revenueStatus, "orders_not_supplied");
  assert.equal(absent.orderCount, null);
  assert.equal(absent.grossSalesCents, null, "an absent orders dataset is not zero sales");
  assert.equal(absent.netRevenueCents, null);
  assert.equal(absent.contributionProfitCents, null);
  assert.equal(absent.verified, false);

  const empty = summarizeSalesLedger({ orders: [], traffic: null, now: NOW });
  assert.equal(empty.ordersSupplied, true);
  assert.equal(empty.verified, false);
  assert.equal(empty.revenueStatus, "no_verified_orders");
  assert.equal(empty.grossSalesCents, 0, "an explicitly supplied empty export has zero orders");
  assert.equal(empty.contributionProfitCents, null);
  assert.equal(empty.traffic.verified, false);

  const incomplete = summarizeSalesLedger({
    orders: [{ id: "o1", placedAt: at(-1000), currency: "USD", status: "paid", grossCents: 7237, refundCents: 0, productCostCents: 2000, transactionFeeCents: 500, evidence: ["Shopify orders export 2026-12-29"] }],
    now: NOW
  });
  assert.equal(incomplete.orderCount, 1);
  assert.equal(incomplete.completeOrders, 0);
  assert.equal(incomplete.verified, false);
  assert.equal(incomplete.contributionProfitCents, null);
  assert.ok(incomplete.missingCostEvidence.includes("shippingCents"));

  const unverified = summarizeSalesLedger({
    orders: [{ id: "o2", placedAt: at(-1000), currency: "USD", status: "paid", grossCents: 7237, refundCents: 0, productCostCents: 2000, shippingCents: 500, transactionFeeCents: 500, evidence: [] }],
    now: NOW
  });
  assert.equal(unverified.rejectedOrders[0].code, "order_evidence_required");
  assert.equal(unverified.verified, false);

  const valid = summarizeSalesLedger({
    orders: [
      { id: "o3", placedAt: at(-3000), currency: "USD", status: "fulfilled", grossCents: 7237, refundCents: 0, productCostCents: 2000, shippingCents: 500, transactionFeeCents: 500, evidence: ["Shopify orders export 2026-12-29"] },
      { id: "o4", placedAt: at(-2000), currency: "USD", status: "partially_refunded", grossCents: 7237, refundCents: 1000, productCostCents: 2000, shippingCents: 500, transactionFeeCents: 500, evidence: ["Shopify orders export 2026-12-29"] }
    ],
    traffic: { sessions: 200, source: "Shopify analytics export", evidence: ["sessions export 2026-12-29"] },
    now: NOW
  });
  assert.equal(valid.verified, true);
  assert.equal(valid.revenueStatus, "verified_orders");
  assert.equal(valid.orderCount, 2);
  assert.equal(valid.grossSalesCents, 14474);
  assert.equal(valid.refundsCents, 1000);
  assert.equal(valid.netRevenueCents, 13474);
  assert.equal(valid.productCostsCents, 4000);
  assert.equal(valid.shippingCostsCents, 1000);
  assert.equal(valid.transactionFeeCents, 1000);
  assert.equal(valid.contributionProfitCents, 7474);
  assert.equal(valid.contributionMarginPct, 55.47);
  assert.equal(valid.traffic.verified, true);
  assert.equal(valid.traffic.conversionPct, 1);
});

test("underperformer detection requires evidence and applies minimum session and profit floors", () => {
  const result = detectUnderperformers([
    { handle: "no-orders", title: "No Orders", sessions: 150, orders: 0, evidence: ["Shopify analytics 2026-12-29"] },
    {
      handle: "thin-margin", title: "Thin Margin", sessions: 200, orders: 2,
      grossCents: 6000, refundCents: 0, productCostCents: 4500, shippingCents: 1000, transactionFeeCents: 400,
      evidence: ["Shopify orders export 2026-12-29"]
    },
    { handle: "missing-evidence", sessions: 500, orders: 0 },
    { handle: "healthy", title: "Healthy", sessions: 200, orders: 3, grossCents: 9000, refundCents: 0, productCostCents: 3000, shippingCents: 600, transactionFeeCents: 400, evidence: ["Shopify orders export 2026-12-29"] }
  ]);
  assert.equal(result.checked, 3);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].handle, "missing-evidence");
  assert.deepEqual(result.flagged.map((item) => [item.handle, item.issue]).sort(), [
    ["no-orders", "no_orders_after_minimum_sessions"],
    ["thin-margin", "below_profit_floor"]
  ]);
});

test("workflow prepares an honest research proposal, agent workloads, verification and recovery", () => {
  const snap = snapshot(V1_PRODUCTS);
  const report = runIncomeWorkflow({
    snapshot: snap, manifest: manifest(), enrichment: { products: [] }, now: NOW
  });
  assert.equal(report.ok, true);
  assert.equal(report.safety.externalActionsExecuted, 0);
  assert.equal(report.safety.storeEditsExecuted, 0);
  assert.equal(report.safety.publishesExecuted, 0);
  assert.equal(report.safety.spendCents, 0);

  assert.deepEqual(report.cycleEvents.map((event) => event.stage), [...INCOME_STAGES]);
  assert.equal(report.recovery.ok, true);
  assert.deepEqual(report.recovery.missingStages, []);
  assert.equal(reconcileIncomeCycle({ priorEvents: report.events, cycleId: report.cycleId }).ok, true);

  const issueKinds = report.issues.map((issue) => issue.kind);
  for (const expected of [
    "missing_verified_supplier_economics",
    "missing_demand_and_analytics_evidence",
    "catalog_sold_out",
    "catalog_partial_stock",
    "manifest_staleness",
    "new_products_unreviewed"
  ]) assert.ok(issueKinds.includes(expected), expected);
  for (const issue of report.issues) {
    assert.ok(issue.chain.DETECT && issue.chain.DIAGNOSE && issue.chain.ASSIGN && issue.chain.EXECUTE && issue.chain.TEST && issue.chain.VERIFY && issue.chain.RECORD && issue.chain.RECOVER);
    assert.equal(issue.chain.EXECUTE.externalEffect, false);
  }

  const proposal = report.proposal;
  assert.equal(proposal.handle, "car-trunk-organizer");
  assert.equal(proposal.status, "RESEARCH_REQUIRED");
  assert.equal(proposal.observed.bookkeepingSpreadCents, 2895);
  assert.equal(proposal.observed.bookkeepingCostVerified, false);
  assert.equal(proposal.verifiedEconomics.verified, false);
  assert.equal(proposal.economics.verifiedContributionProfitCents, null);
  assert.equal(proposal.ownerApproval.required, true);
  assert.equal(proposal.ownerApproval.status, "pending");
  assert.equal(proposal.listingDraft.status, "draft_only_not_published");
  assert.equal(proposal.campaignDraft.status, "draft_only_not_published");
  assert.ok(proposal.requiredEvidence.every((item) => ["missing", "pending_owner_review"].includes(item.status)));
  assert.equal(proposal.requiredEvidence.find((item) => item.id === "independent_review").status, "pending_owner_review");

  assert.equal(report.tests.readyForOwnerApproval, false);
  assert.equal(report.tests.checks.find((check) => check.name === "arithmetic.bookkeeping_spread").ok, true);
  assert.equal(report.tests.checks.find((check) => check.name === "economics.verified_supplier_evidence").ok, false);

  assert.equal(report.verification.verified, true, JSON.stringify(report.verification));
  assert.equal(report.verification.scope, "catalog_observations_only");
  assert.equal(report.verification.economicsVerified, false);
  assert.match(report.verification.reason, /UNVERIFIED/);

  // A changed price invalidates the independent verification.
  const moved = snapshot([
    { ...V1_PRODUCTS[0], variants: [{ id: 1001, title: "Black", price: "79.99", available: true }] },
    ...V1_PRODUCTS.slice(1)
  ]);
  const recheck = verifyProposal(proposal, { snapshot: moved, manifest: manifest(), now: NOW });
  assert.equal(recheck.verified, false);
  assert.ok(recheck.checks.some((check) => check.name === "snapshot.price_matches" && !check.ok));
  assert.equal(recheck.economicsVerified, false);

  // Workloads use the existing agent.run directive parser, are read-only and are not dispatched.
  assert.ok(report.agentWorkloads.length >= 2);
  for (const workload of report.agentWorkloads) {
    assert.equal(workload.dispatchesExternally, false);
    assert.deepEqual(workload.scope, ["research"]);
    const parsed = parseAgentDirective(workload.directive);
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.deepEqual(parsed.request.scope, ["research"]);
    assert.match(parsed.request.artifactName, /^[A-Za-z0-9._-]{1,64}$/);
    assert.ok(parsed.request.prompt.length <= 4000);
  }

  // Re-running the same snapshot is idempotent: same cycle, event ids and workload keys.
  const second = runIncomeWorkflow({
    snapshot: snap, manifest: manifest(), enrichment: { products: [] }, now: NOW + 1000
  });
  assert.equal(second.cycleId, report.cycleId);
  assert.deepEqual(second.agentWorkloads.map((item) => item.idempotencyKey), report.agentWorkloads.map((item) => item.idempotencyKey));
  assert.deepEqual(second.cycleEvents.map((item) => item.id), report.cycleEvents.map((item) => item.id));
  const recovered = runIncomeWorkflow({
    snapshot: snap, manifest: manifest(), enrichment: { products: [] }, priorEvents: report.events, now: NOW + 2000
  });
  assert.equal(recovered.recovery.ok, true);
  assert.equal(recovered.events.length, report.events.length, "duplicate cycle events are not appended twice");

  // Crash recovery: if only the first three stages were recorded, recovery names the next stage.
  const partial = report.cycleEvents.slice(0, 3);
  const recovery = reconcileIncomeCycle({ priorEvents: partial, cycleId: report.cycleId });
  assert.equal(recovery.ok, false);
  assert.equal(recovery.nextStage, "EXECUTE");
  assert.deepEqual(recovery.missingStages, ["EXECUTE", "TEST", "VERIFY", "RECORD", "RECOVER"]);

  const dashboard = report.dashboard;
  assert.equal(dashboard.actualSales.verified, false);
  assert.equal(dashboard.actualSales.status, "orders_not_supplied");
  assert.equal(dashboard.actualSales.orders, null, "absent order data is not zero orders");
  assert.equal(dashboard.actualSales.grossSalesCents, null, "absent order data is not zero gross sales");
  assert.equal(dashboard.actualSales.contributionProfitCents, null);
  assert.equal(dashboard.estimatedOpportunity.label, "UNVERIFIED_ESTIMATE_NOT_REVENUE");
  assert.equal(dashboard.estimatedOpportunity.verifiedEconomicsEligibleCount, 0);
  assert.equal(dashboard.verifiedCashFinance.status, "not_supplied");
  assert.equal(dashboard.automationHealth.status, "unknown");
  assert.ok(dashboard.pendingOwnerApprovals.length > 0);
  assert.equal(dashboard.proposalSummary.verification.economicsVerified, false);
});

test("workflow reports verified order economics on the owner dashboard without conflating estimates", () => {
  const orders = [
    { id: "o1", placedAt: at(-5000), currency: "USD", status: "fulfilled", grossCents: 7237, refundCents: 0, productCostCents: 2000, shippingCents: 500, transactionFeeCents: 500, evidence: ["Shopify orders export"] }
  ];
  const report = runIncomeWorkflow({
    snapshot: snapshot(V1_PRODUCTS),
    manifest: manifest(),
    enrichment: { products: [] },
    orders,
    traffic: { sessions: 100, source: "Shopify analytics export", evidence: ["sessions export"] },
    now: NOW
  });
  assert.equal(report.sales.verified, true);
  assert.equal(report.dashboard.actualSales.grossSalesCents, 7237);
  assert.equal(report.dashboard.actualSales.contributionProfitCents, 4237);
  assert.equal(report.dashboard.actualSales.conversionPct, 1);
  assert.equal(report.dashboard.estimatedOpportunity.verifiedEconomicsEligibleCount, 0);
});

test("sales ledger deduplicates order ids and rejects non-USD orders instead of mixing currencies", () => {
  const valid = {
    id: "o-dup", placedAt: at(-3000), currency: "USD", status: "paid",
    grossCents: 5000, refundCents: 0, productCostCents: 2000, shippingCents: 500, transactionFeeCents: 250,
    evidence: ["Shopify orders export"]
  };
  const duplicated = summarizeSalesLedger({
    orders: [valid, { ...valid, grossCents: 9999 }], traffic: null, now: NOW
  });
  assert.equal(duplicated.orderCount, 1, "a repeated order id is counted once");
  assert.equal(duplicated.grossSalesCents, 5000);
  assert.equal(duplicated.contributionProfitCents, null, "a rejected duplicate leaves the ledger unverified");
  assert.equal(duplicated.verified, false);
  assert.deepEqual(duplicated.duplicateOrderIds, ["o-dup"]);
  assert.equal(duplicated.rejectedOrders[0].code, "order_id_duplicate");

  const foreign = summarizeSalesLedger({
    orders: [
      valid,
      { ...valid, id: "o-eur", currency: "EUR" }
    ],
    traffic: null,
    now: NOW
  });
  assert.equal(foreign.orderCount, 1);
  assert.equal(foreign.grossSalesCents, 5000);
  assert.equal(foreign.contributionProfitCents, null, "USD totals cannot silently include EUR orders");
  assert.equal(foreign.verified, false);
  assert.equal(foreign.rejectedOrders[0].code, "order_currency_unsupported");
  assert.equal(foreign.rejectedOrders[0].currency, "EUR");
});

test("verified supplier economics reaches the proposal, tests and independent arithmetic check", () => {
  const demandRow = {
    handle: "car-trunk-organizer", title: "Car Multi-Pocket Trunk Organizer",
    sessions: 120, orders: 2, evidence: ["Shopify analytics export 2026-12-29"], checkedAt: at(-1000)
  };
  const checkoutEvidence = {
    handle: "car-trunk-organizer", verified: true, addToCart: true, checkoutReached: true,
    source: "read-only browser check", evidence: ["add-to-cart and checkout page reached; no purchase"], checkedAt: at(-1000)
  };
  const report = runIncomeWorkflow({
    snapshot: snapshot(V1_PRODUCTS),
    manifest: manifest({ generatedAt: at(-3600000) }),
    enrichment: verifiedEnrichment(),
    productPerformance: [demandRow],
    checkoutEvidence,
    now: NOW
  });
  assert.equal(report.catalogAudit.verifiedEconomics.eligibleCount, 1);
  assert.match(report.selectionBasis, /verified contribution profit/);
  const proposal = report.proposal;
  assert.equal(proposal.handle, "car-trunk-organizer");
  assert.equal(proposal.status, "READY_FOR_OWNER_REVIEW");
  assert.equal(proposal.verifiedEconomics.verified, true);
  assert.equal(proposal.economics.supplierQuoteCents, 2000);
  assert.equal(proposal.economics.shippingQuoteCents, 500);
  assert.equal(proposal.economics.platformFeeRate, 0.08);
  assert.equal(proposal.economics.paymentFeeRate, 0.03);
  assert.equal(proposal.economics.verifiedContributionProfitCents, 3941);
  assert.equal(proposal.economics.verifiedContributionMarginPct, 54.46);
  assert.equal(proposal.evidence.demand.verified, true);
  assert.equal(proposal.evidence.checkout.verified, true);
  assert.equal(proposal.evidence.fulfilment.verified, true);
  assert.equal(report.tests.readyForOwnerApproval, true, JSON.stringify(report.tests));
  assert.equal(report.tests.checks.find((check) => check.name === "economics.verified_supplier_evidence").ok, true);
  assert.equal(report.tests.checks.find((check) => check.name === "evidence.demand_present").ok, true);
  assert.equal(report.tests.checks.find((check) => check.name === "evidence.checkout_verified").ok, true);
  assert.equal(report.verification.verified, true, JSON.stringify(report.verification));
  assert.equal(report.verification.scope, "catalog_observations_and_economics");
  assert.equal(report.verification.economicsVerified, true);
  assert.equal(report.verification.checks.find((check) => check.name === "economics.verified_contribution_matches").ok, true);
  assert.equal(report.verification.checks.find((check) => check.name === "economics.live_snapshot_variants_match").ok, true);
  assert.equal(report.verification.checks.find((check) => check.name === "economics.supplier_reliability_matches").ok, true);
  assert.equal(report.verification.checks.find((check) => check.name === "economics.supplier_stock_matches").ok, true);
  assert.equal(report.verification.checks.find((check) => check.name === "economics.verified_margin_matches").ok, true);
  assert.equal(report.verification.checks.find((check) => check.name === "economics.verified_fields_match").ok, true);

  // Without demand and checkout evidence the verified proposal must not be marked ready.
  const missingEvidence = runIncomeWorkflow({
    snapshot: snapshot(V1_PRODUCTS),
    manifest: manifest({ generatedAt: at(-3600000) }),
    enrichment: verifiedEnrichment(),
    now: NOW
  });
  assert.equal(missingEvidence.proposal.verifiedEconomics.verified, true, "supplier economics are still verified");
  assert.equal(missingEvidence.tests.readyForOwnerApproval, false);
  assert.equal(missingEvidence.tests.checks.find((check) => check.name === "evidence.demand_present").ok, false);
  assert.equal(missingEvidence.tests.checks.find((check) => check.name === "evidence.checkout_verified").ok, false);
  assert.equal(missingEvidence.verification.economicsVerified, true, "independent arithmetic check still passes");
  const fabricatedEvidence = {
    ...missingEvidence.proposal,
    evidence: {
      ...missingEvidence.proposal.evidence,
      demand: { verified: true, sessions: 999, orders: 9, source: "product_performance_evidence", evidence: ["invented demand"], checkedAt: at(-1000), note: "invented" },
      checkout: { verified: true, addToCart: true, checkoutReached: true, source: "invented", evidence: ["invented checkout"], checkedAt: at(-1000), note: "invented" }
    }
  };
  assert.equal(testProposal(fabricatedEvidence, { productPerformance: [], checkoutEvidence: null }).readyForOwnerApproval, false, "fabricated demand/checkout cannot pass the test gate without source records");
  const fabricatedVerify = verifyProposal(fabricatedEvidence, {
    snapshot: snapshot(V1_PRODUCTS), manifest: manifest({ generatedAt: at(-3600000) }), enrichment: verifiedEnrichment(), productPerformance: [], checkoutEvidence: null, now: NOW
  });
  assert.equal(fabricatedVerify.verified, false);
  assert.equal(fabricatedVerify.checks.find((check) => check.name === "evidence.demand_matches_source").ok, false);
  assert.equal(fabricatedVerify.checks.find((check) => check.name === "evidence.checkout_matches_source").ok, false);

  // A tampered verified profit is refused by independent verification.
  const tampered = {
    ...proposal,
    economics: { ...proposal.economics, verifiedContributionProfitCents: 9999 }
  };
  const tamperedCheck = verifyProposal(tampered, {
    snapshot: snapshot(V1_PRODUCTS), manifest: manifest({ generatedAt: at(-3600000) }), enrichment: verifiedEnrichment(), productPerformance: [demandRow], checkoutEvidence, now: NOW
  });
  assert.equal(tamperedCheck.verified, false);
  assert.equal(tamperedCheck.economicsVerified, false);
  assert.equal(tamperedCheck.checks.find((check) => check.name === "economics.verified_contribution_matches").ok, false);

  // A single available unit is not treated as a dependable offer.
  const singleUnitManifest = manifest({ generatedAt: at(-3600000) });
  singleUnitManifest.products = [{
    ...singleUnitManifest.products[0],
    totalInventory: 1,
    variants: [{ ...singleUnitManifest.products[0].variants[0], inventoryQuantity: 1 }]
  }];
  const singleUnit = runIncomeWorkflow({
    snapshot: snapshot(V1_PRODUCTS),
    manifest: singleUnitManifest,
    enrichment: verifiedEnrichment({ variants: [{ shopifyVariantId: "gid://shopify/ProductVariant/1001", supplierCost: 20, supplierStockQuantity: 1 }] }),
    productPerformance: [demandRow],
    checkoutEvidence,
    now: NOW
  });
  assert.equal(singleUnit.tests.readyForOwnerApproval, false);
  assert.equal(singleUnit.tests.checks.find((check) => check.name === "stock.dependable_inventory").ok, false);
  assert.equal(singleUnit.tests.checks.find((check) => check.name === "economics.dependable_supplier_stock").ok, false);
});

test("verified economics use live snapshot prices and re-check supplier reliability and stock", () => {
  const liveHigher = snapshot([
    { ...V1_PRODUCTS[0], variants: [{ ...V1_PRODUCTS[0].variants[0], price: "90.00" }] },
    ...V1_PRODUCTS.slice(1)
  ]);
  const demandRow = {
    handle: "car-trunk-organizer", title: "Car Multi-Pocket Trunk Organizer",
    sessions: 120, orders: 2, evidence: ["Shopify analytics export 2026-12-29"], checkedAt: at(-1000)
  };
  const checkoutEvidence = {
    handle: "car-trunk-organizer", verified: true, addToCart: true, checkoutReached: true,
    source: "read-only browser check", evidence: ["add-to-cart and checkout page reached; no purchase"], checkedAt: at(-1000)
  };
  const report = runIncomeWorkflow({
    snapshot: liveHigher,
    manifest: manifest({ generatedAt: at(-3600000) }), // manifest still records 72.37
    enrichment: verifiedEnrichment(),
    productPerformance: [demandRow],
    checkoutEvidence,
    now: NOW
  });
  const proposal = report.proposal;
  assert.equal(proposal.status, "READY_FOR_OWNER_REVIEW");
  assert.equal(proposal.observed.sellingPriceCents, 9000);
  // 90.00 - 20.00 - 5.00 - 0 - 9.90 fees = 55.10, recomputed from the live variant price.
  assert.equal(proposal.economics.verifiedContributionProfitCents, 5510);
  assert.equal(report.verification.verified, true, JSON.stringify(report.verification));
  assert.equal(report.verification.checks.find((check) => check.name === "economics.live_snapshot_variants_match").ok, true);

  const staleProfit = verifyProposal({ ...proposal, economics: { ...proposal.economics, verifiedContributionProfitCents: 3941 } }, {
    snapshot: liveHigher, manifest: manifest({ generatedAt: at(-3600000) }), enrichment: verifiedEnrichment(), productPerformance: [demandRow], checkoutEvidence, now: NOW
  });
  assert.equal(staleProfit.verified, false, "the old manifest-price profit must not pass verification");
  assert.equal(staleProfit.checks.find((check) => check.name === "economics.verified_contribution_matches").ok, false);

  // Every duplicated verified field is checked, not only one copy of profit.
  const tamperedFields = [
    { label: "economics margin", proposal: { ...proposal, economics: { ...proposal.economics, verifiedContributionMarginPct: 99.99 } }, check: "economics.verified_margin_matches" },
    { label: "summary profit", proposal: { ...proposal, verifiedEconomics: { ...proposal.verifiedEconomics, contributionProfitCents: 9999 } }, check: "economics.verified_contribution_matches" },
    { label: "summary margin", proposal: { ...proposal, verifiedEconomics: { ...proposal.verifiedEconomics, contributionMarginPct: 99.99 } }, check: "economics.verified_margin_matches" },
    { label: "verified flag", proposal: { ...proposal, economics: { ...proposal.economics, verified: false } }, check: "economics.verified_fields_match" },
    { label: "summary min stock", proposal: { ...proposal, verifiedEconomics: { ...proposal.verifiedEconomics, minSupplierStockQuantity: 999 } }, check: "economics.verified_fields_match" },
    { label: "inventory snapshot", proposal: { ...proposal, observed: { ...proposal.observed, inventorySnapshot: 11 } }, check: "manifest.inventory_snapshot_matches" },
    { label: "economics selling price", proposal: { ...proposal, economics: { ...proposal.economics, sellingPriceCents: 1 } }, check: "catalog.duplicated_fields_match" },
    { label: "spread percent", proposal: { ...proposal, observed: { ...proposal.observed, bookkeepingSpreadPct: 99.99 } }, check: "catalog.duplicated_fields_match" }
  ];
  for (const tampered of tamperedFields) {
    const result = verifyProposal(tampered.proposal, {
      snapshot: liveHigher, manifest: manifest({ generatedAt: at(-3600000) }), enrichment: verifiedEnrichment(), productPerformance: [demandRow], checkoutEvidence, now: NOW
    });
    assert.equal(result.verified, false, tampered.label + " tamper must fail verification");
    assert.equal(result.economicsVerified, false, tampered.label + " must not report economicsVerified");
    assert.equal(result.checks.find((check) => check.name === tampered.check).ok, false, tampered.label);
  }

  const weakerReliability = verifyProposal(proposal, {
    snapshot: liveHigher,
    manifest: manifest({ generatedAt: at(-3600000) }),
    enrichment: verifiedEnrichment({ supplierReliabilityScore: 10 }),
    productPerformance: [demandRow], checkoutEvidence,
    now: NOW
  });
  assert.equal(weakerReliability.verified, false);
  assert.equal(weakerReliability.checks.find((check) => check.name === "economics.supplier_reliability_matches").ok, false);

  const lowerStock = verifyProposal(proposal, {
    snapshot: liveHigher,
    manifest: manifest({ generatedAt: at(-3600000) }),
    enrichment: verifiedEnrichment({ variants: [{ shopifyVariantId: "gid://shopify/ProductVariant/1001", supplierCost: 20, supplierStockQuantity: 3 }] }),
    productPerformance: [demandRow], checkoutEvidence,
    now: NOW
  });
  assert.equal(lowerStock.verified, false);
  assert.equal(lowerStock.checks.find((check) => check.name === "economics.supplier_stock_matches").ok, false);
});

test("verification enforces manifest freshness, ACTIVE status, profit/margin floors and fee-rate bounds", () => {
  const demandRow = {
    handle: "car-trunk-organizer", title: "Car Multi-Pocket Trunk Organizer",
    sessions: 120, orders: 2, evidence: ["Shopify analytics export 2026-12-29"], checkedAt: at(-1000)
  };
  const checkoutEvidence = {
    handle: "car-trunk-organizer", verified: true, addToCart: true, checkoutReached: true,
    source: "read-only browser check", evidence: ["add-to-cart and checkout page reached; no purchase"], checkedAt: at(-1000)
  };
  const report = runIncomeWorkflow({
    snapshot: snapshot(V1_PRODUCTS),
    manifest: manifest({ generatedAt: at(-3600000) }),
    enrichment: verifiedEnrichment(),
    productPerformance: [demandRow],
    checkoutEvidence,
    now: NOW
  });
  const proposal = report.proposal;
  assert.equal(proposal.status, "READY_FOR_OWNER_REVIEW");
  assert.equal(report.verification.verified, true, JSON.stringify(report.verification));

  // A stale manifest cannot support verified economics.
  const stale = verifyProposal(proposal, {
    snapshot: snapshot(V1_PRODUCTS), manifest: manifest(), enrichment: verifiedEnrichment(), productPerformance: [demandRow], checkoutEvidence, now: NOW
  });
  assert.equal(stale.verified, false);
  assert.equal(stale.checks.find((check) => check.name === "manifest.freshness").ok, false);

  // A non-ACTIVE product cannot support verified economics.
  const draftManifest = manifest({ generatedAt: at(-3600000) });
  draftManifest.products[0].status = "DRAFT";
  const draft = verifyProposal(proposal, {
    snapshot: snapshot(V1_PRODUCTS), manifest: draftManifest, enrichment: verifiedEnrichment(), productPerformance: [demandRow], checkoutEvidence, now: NOW
  });
  assert.equal(draft.verified, false);
  assert.equal(draft.checks.find((check) => check.name === "manifest.product_active").ok, false);

  // A manifest that records only one unit is not dependable, even if testProposal's tampered copy is not used.
  const oneUnitManifest = manifest({ generatedAt: at(-3600000) });
  oneUnitManifest.products[0].totalInventory = 1;
  const oneUnitReport = runIncomeWorkflow({
    snapshot: snapshot(V1_PRODUCTS), manifest: oneUnitManifest, enrichment: verifiedEnrichment(), productPerformance: [demandRow], checkoutEvidence, now: NOW
  });
  assert.equal(oneUnitReport.tests.readyForOwnerApproval, false);
  assert.equal(oneUnitReport.verification.verified, false);
  assert.equal(oneUnitReport.verification.checks.find((check) => check.name === "manifest.dependable_inventory").ok, false);

  // Per-variant-only enrichment and extra unrelated enrichment variants match the existing gate's shape rules.
  const perVariantOnlyEnrichment = verifiedEnrichment();
  delete perVariantOnlyEnrichment.products[0].supplierStockQuantity;
  const perVariantOnlyReport = runIncomeWorkflow({
    snapshot: snapshot(V1_PRODUCTS), manifest: manifest({ generatedAt: at(-3600000) }), enrichment: perVariantOnlyEnrichment, productPerformance: [demandRow], checkoutEvidence, now: NOW
  });
  assert.equal(perVariantOnlyReport.tests.readyForOwnerApproval, true);
  assert.equal(perVariantOnlyReport.verification.verified, true);
  const extraVariantEnrichment = verifiedEnrichment();
  extraVariantEnrichment.products[0].variants.push({ shopifyVariantId: "gid://shopify/ProductVariant/9999", supplierCost: 1, supplierStockQuantity: 2 });
  const extraVariantReport = runIncomeWorkflow({
    snapshot: snapshot(V1_PRODUCTS), manifest: manifest({ generatedAt: at(-3600000) }), enrichment: extraVariantEnrichment, productPerformance: [demandRow], checkoutEvidence, now: NOW
  });
  assert.equal(extraVariantReport.tests.readyForOwnerApproval, true);
  assert.equal(extraVariantReport.verification.verified, true);
  assert.equal(extraVariantReport.proposal.verifiedEconomics.minSupplierStockQuantity, 50);

  // Duplicated safety, provenance and missing-evidence fields are bound by verification.
  const safetyTamperingCases = [
    { label: "listing approval required", proposal: { ...proposal, listingDraft: { ...proposal.listingDraft, approvalRequired: false } }, check: "proposal.safety_fields_match" },
    { label: "campaign approval required", proposal: { ...proposal, campaignDraft: { ...proposal.campaignDraft, approvalRequired: false } }, check: "proposal.safety_fields_match" },
    { label: "campaign disclosure required", proposal: { ...proposal, campaignDraft: { ...proposal.campaignDraft, disclosureRequired: false } }, check: "proposal.safety_fields_match" },
    { label: "required evidence flag", proposal: { ...proposal, requiredEvidence: proposal.requiredEvidence.map((item, index) => index === 0 ? { ...item, required: false } : item) }, check: "evidence.required_statuses_match" },
    { label: "bookkeeping cost verified", proposal: { ...proposal, observed: { ...proposal.observed, bookkeepingCostVerified: true } }, check: "proposal.provenance_matches" },
    { label: "currency", proposal: { ...proposal, observed: { ...proposal.observed, currency: "EUR" } }, check: "proposal.provenance_matches" },
    { label: "verified missing list", proposal: { ...proposal, verifiedEconomics: { ...proposal.verifiedEconomics, missing: ["tampered"] } }, check: "economics.missing_evidence_matches" },
    { label: "product url", proposal: { ...proposal, productUrl: "https://tampered.example/product" }, check: "proposal.provenance_matches" },
    { label: "title", proposal: { ...proposal, title: "Tampered title" }, check: "proposal.provenance_matches" },
    { label: "snapshot url", proposal: { ...proposal, observed: { ...proposal.observed, snapshotUrl: "https://tampered.example/snapshot.json" } }, check: "proposal.provenance_matches" },
    { label: "owner reasons", proposal: { ...proposal, ownerApproval: { ...proposal.ownerApproval, reasons: [] } }, check: "proposal.safety_fields_match" }
  ];
  for (const tamperCase of safetyTamperingCases) {
    const result = verifyProposal(tamperCase.proposal, {
      snapshot: snapshot(V1_PRODUCTS), manifest: manifest({ generatedAt: at(-3600000) }), enrichment: verifiedEnrichment(), productPerformance: [demandRow], checkoutEvidence, now: NOW
    });
    assert.equal(result.verified, false, tamperCase.label);
    assert.equal(result.checks.find((check) => check.name === tamperCase.check).ok, false, tamperCase.label);
  }

  // Verification re-runs the existing supplier gate and rejects missing gate inputs.
  const missingGateEnrichment = verifiedEnrichment();
  delete missingGateEnrichment.products[0].otherPerOrderCosts;
  delete missingGateEnrichment.products[0].demandScore;
  delete missingGateEnrichment.products[0].demoScore;
  const missingGate = verifyProposal(proposal, {
    snapshot: snapshot(V1_PRODUCTS), manifest: manifest({ generatedAt: at(-3600000) }), enrichment: missingGateEnrichment, productPerformance: [demandRow], checkoutEvidence, now: NOW
  });
  assert.equal(missingGate.verified, false);
  assert.equal(missingGate.checks.find((check) => check.name === "economics.gate_inputs_valid").ok, false);
  assert.equal(missingGate.checks.find((check) => check.name === "economics.supplier_gate_review").ok, false);

  // Numeric-string fee rates are rejected even when Number() would compare equal.
  const stringFeeEnrichment = verifiedEnrichment({ platformFeeRate: "0.08" });
  const stringFee = verifyProposal(proposal, {
    snapshot: snapshot(V1_PRODUCTS), manifest: manifest({ generatedAt: at(-3600000) }), enrichment: stringFeeEnrichment, productPerformance: [demandRow], checkoutEvidence, now: NOW
  });
  assert.equal(stringFee.verified, false);
  assert.equal(stringFee.checks.find((check) => check.name === "economics.fee_rates_valid").ok, false);
  assert.equal(stringFee.checks.find((check) => check.name === "economics.gate_inputs_valid").ok, false);

  // Duplicated fulfilment evidence and required-evidence statuses are independently bound.
  const tamperedFulfilment = verifyProposal({
    ...proposal,
    evidence: { ...proposal.evidence, fulfilment: { ...proposal.evidence.fulfilment, evidenceUrl: "https://tampered.example/quote" } }
  }, {
    snapshot: snapshot(V1_PRODUCTS), manifest: manifest({ generatedAt: at(-3600000) }), enrichment: verifiedEnrichment(), productPerformance: [demandRow], checkoutEvidence, now: NOW
  });
  assert.equal(tamperedFulfilment.verified, false);
  assert.equal(tamperedFulfilment.checks.find((check) => check.name === "evidence.fulfilment_reference_matches").ok, false);
  const tamperedRequired = verifyProposal({
    ...proposal,
    requiredEvidence: proposal.requiredEvidence.map((item) => item.id === "supplier_quote" ? { ...item, status: "missing" } : item)
  }, {
    snapshot: snapshot(V1_PRODUCTS), manifest: manifest({ generatedAt: at(-3600000) }), enrichment: verifiedEnrichment(), productPerformance: [demandRow], checkoutEvidence, now: NOW
  });
  assert.equal(tamperedRequired.verified, false);
  assert.equal(tamperedRequired.checks.find((check) => check.name === "evidence.required_statuses_match").ok, false);

  // Consistent but below-floor economics are rejected by both the test gate and verification.
  const lowEnrichment = verifiedEnrichment({
    supplierCost: 60, shippingCost: 5,
    variants: [{ shopifyVariantId: "gid://shopify/ProductVariant/1001", supplierCost: 60, supplierStockQuantity: 50 }]
  });
  const lowProposal = {
    ...proposal,
    economics: { ...proposal.economics, supplierQuoteCents: 6000, shippingQuoteCents: 500, verifiedContributionProfitCents: -59, verifiedContributionMarginPct: -0.82 },
    verifiedEconomics: { ...proposal.verifiedEconomics, contributionProfitCents: -59, contributionMarginPct: -0.82 }
  };
  const lowTest = testProposal(lowProposal, { productPerformance: [demandRow], checkoutEvidence });
  assert.equal(lowTest.readyForOwnerApproval, false);
  assert.equal(lowTest.checks.find((check) => check.name === "economics.profit_floor").ok, false);
  assert.equal(lowTest.checks.find((check) => check.name === "economics.margin_floor").ok, false);
  const lowVerify = verifyProposal(lowProposal, {
    snapshot: snapshot(V1_PRODUCTS), manifest: manifest({ generatedAt: at(-3600000) }), enrichment: lowEnrichment, productPerformance: [demandRow], checkoutEvidence, now: NOW
  });
  assert.equal(lowVerify.verified, false);
  assert.equal(lowVerify.checks.find((check) => check.name === "economics.profit_floor_met").ok, false);
  assert.equal(lowVerify.checks.find((check) => check.name === "economics.margin_floor_met").ok, false);

  // A negative platform fee cannot inflate contribution profit into a passing result.
  const negativeFeeEnrichment = verifiedEnrichment({ platformFeeRate: -0.5 });
  const negativeFeeProposal = {
    ...proposal,
    economics: { ...proposal.economics, platformFeeRate: -0.5, verifiedContributionProfitCents: 8138, verifiedContributionMarginPct: 112.46 },
    verifiedEconomics: { ...proposal.verifiedEconomics, contributionProfitCents: 8138, contributionMarginPct: 112.46 }
  };
  assert.equal(testProposal(negativeFeeProposal, { productPerformance: [demandRow], checkoutEvidence }).checks.find((check) => check.name === "economics.fee_rates_valid").ok, false);
  const negativeFeeVerify = verifyProposal(negativeFeeProposal, {
    snapshot: snapshot(V1_PRODUCTS), manifest: manifest({ generatedAt: at(-3600000) }), enrichment: negativeFeeEnrichment, productPerformance: [demandRow], checkoutEvidence, now: NOW
  });
  assert.equal(negativeFeeVerify.verified, false);
  assert.equal(negativeFeeVerify.checks.find((check) => check.name === "economics.fee_rates_valid").ok, false);

  // economics.verified true alone cannot hide behind research status or a false summary flag.
  const inconsistentFlag = {
    ...proposal,
    status: "RESEARCH_REQUIRED",
    verifiedEconomics: { ...proposal.verifiedEconomics, verified: false },
    economics: { ...proposal.economics, verified: true }
  };
  const inconsistentVerify = verifyProposal(inconsistentFlag, {
    snapshot: snapshot(V1_PRODUCTS), manifest: manifest({ generatedAt: at(-3600000) }), enrichment: verifiedEnrichment(), productPerformance: [demandRow], checkoutEvidence, now: NOW
  });
  assert.equal(inconsistentVerify.verified, false);
  assert.equal(inconsistentVerify.economicsVerified, false);
  assert.equal(inconsistentVerify.checks.find((check) => check.name === "economics.verified_evidence_matches").ok, false);
});

test("cycle identity and event ids change when enrichment, orders, traffic, costs, health or checkout evidence changes", () => {
  const base = {
    snapshot: snapshot(V1_PRODUCTS),
    manifest: manifest({ generatedAt: at(-3600000) }),
    enrichment: { products: [] },
    orders: [],
    traffic: null,
    productPerformance: [],
    automationHealth: null,
    financeLedger: null,
    checkoutEvidence: null,
    now: NOW
  };
  const baseline = runIncomeWorkflow(base);
  const variants = [
    ["enrichment", { enrichment: verifiedEnrichment() }],
    ["orders", { orders: [{ id: "o1", placedAt: at(-1000), currency: "USD", status: "paid", grossCents: 1000, refundCents: 0, productCostCents: 400, shippingCents: 100, transactionFeeCents: 50, evidence: ["export"] }] }],
    ["traffic", { traffic: { sessions: 10, source: "analytics", evidence: ["export"] } }],
    ["performance", { productPerformance: [{ handle: "car-trunk-organizer", sessions: 10, orders: 1, evidence: ["export"] }] }],
    ["automationHealth", { automationHealth: { status: "degraded", note: "scheduler failed" } }],
    ["financeLedger", { financeLedger: { entries: [] } }],
    ["checkoutEvidence", { checkoutEvidence: { handle: "car-trunk-organizer", verified: true, addToCart: true, checkoutReached: true, evidence: ["observed"] } }],
    ["manifestCost", { manifest: { ...manifest({ generatedAt: at(-3600000) }), products: [{ ...manifest().products[0], shopifyUnitCostMin: 44.42 }] } }]
  ];
  for (const [label, override] of variants) {
    const changed = runIncomeWorkflow({ ...base, ...override });
    assert.notEqual(changed.cycleId, baseline.cycleId, label + " must change the cycle id");
    assert.notEqual(changed.cycleEvents[0].id, baseline.cycleEvents[0].id, label + " must change event ids");
  }
  const absentOrders = runIncomeWorkflow({ ...base, orders: null });
  const emptyExport = runIncomeWorkflow({ ...base, orders: [] });
  assert.notEqual(absentOrders.cycleId, emptyExport.cycleId, "absent orders and an empty supplied export are different evidence states");
  assert.notEqual(absentOrders.cycleEvents[0].id, emptyExport.cycleEvents[0].id);
});

test("persisting a proposal into the durable opportunity pipeline stops at awaiting owner approval", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0022_ax_opportunities.sql", import.meta.url), "utf8"));
  const query = async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
  const service = createOpportunityService({
    repository: createOpportunityRepositoryFromQuery({ query }),
    iso: () => at(),
    now: () => NOW
  });
  const report = runIncomeWorkflow({ snapshot: snapshot(V1_PRODUCTS), manifest: manifest(), now: NOW });
  const persisted = await persistIncomeOpportunity({ service, proposal: report.proposal });
  assert.equal(persisted.ok, true, JSON.stringify(persisted));
  assert.equal(persisted.created, true);
  assert.equal(persisted.opportunity.status, "awaiting_approval");
  assert.equal(persisted.opportunity.createdBy, "ax:income");
  assert.equal(persisted.opportunity.economics.complete, false);
  assert.equal(persisted.opportunity.economics.margin, null, "missing supplier costs never become margin");
  assert.equal(persisted.opportunity.approvedBy, null);
  assert.ok(persisted.events.length >= 4);

  const duplicate = await persistIncomeOpportunity({ service, proposal: report.proposal });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.duplicate, true);

  const summary = await service.summary();
  assert.equal(summary.awaitingApproval, 1);
  assert.equal(summary.measuredEconomics, 0);

  // The income agent cannot approve its own opportunity; only an owner actor can.
  const selfApprove = await service.setStatus(persisted.opportunity.id, "approved", { actor: "ax:income" });
  assert.equal(selfApprove.ok, false);
  assert.equal(selfApprove.code, "opportunity_owner_approval_required");
  const ownerApprove = await service.setStatus(persisted.opportunity.id, "approved", { actor: "owner:phone", note: "owner reviewed" });
  assert.equal(ownerApprove.ok, true, JSON.stringify(ownerApprove));
  assert.equal(ownerApprove.opportunity.approvedBy, "owner:phone");
  db.close();
});

test("missing supplier other per-order costs stay unknown, not zero, in evidence and persisted economics", async () => {
  const enrichment = verifiedEnrichment();
  delete enrichment.products[0].otherPerOrderCosts;
  const audit = auditCatalog({
    snapshot: snapshot(V1_PRODUCTS), manifest: manifest({ generatedAt: at(-3600000) }), enrichment, now: NOW
  });
  assert.equal(audit.verifiedEconomics.eligibleCount, 0, "absent cost is unknown, not $0.00");
  assert.equal(audit.verifiedEconomics.evaluatedCount, 1);
  assert.equal(audit.verifiedEconomics.heldCount, 1);
  const proposalMissingCost = buildExecutionProposal({
    candidate: {
      handle: "missing-cost", title: "Missing Cost Product", verifiedEconomics: true, decision: "REVIEW_FOR_LISTING",
      sellingPriceCents: 7237, bookkeepingUnitCostCents: 4342, bookkeepingSpreadCents: 2895, bookkeepingSpreadPct: 40,
      availability: "all", availableVariantCount: 1, variantCount: 1, inventorySnapshot: 10,
      supplierEvidence: {
        supplierCostCents: 2000, shippingCostCents: 500, otherPerOrderCostsCents: null,
        platformFeeRate: 0.08, paymentFeeRate: 0.03, supplierReliabilityScore: 80,
        minSupplierStockQuantity: 50, evidenceUrl: "https://supplier.example/quote", evidenceCheckedAt: at(-3600000)
      }
    },
    catalogAudit: { sources: { snapshotFetchedAt: at() } },
    now: NOW
  });
  assert.equal(proposalMissingCost.economics.otherPerOrderCostsCents, null);

  const created = [];
  const service = {
    async create(input) { created.push(input); return { ok: true, created: true, opportunity: { id: "opp_missing_cost" } }; },
    async setStatus(id) { return { ok: true, opportunity: { id, updatedAt: at() } }; },
    async get(id) { return { ok: true, opportunity: { id }, events: [] }; }
  };
  const proposal = {
    id: "proposal_missing_cost", handle: "missing-cost", title: "Missing Cost Product",
    productUrl: STORE + "/products/missing-cost", nextAction: "verify supplier costs",
    observed: {
      sellingPriceCents: 7237, availableVariantCount: 1, variantCount: 1,
      snapshotUrl: STORE + "/products.json", snapshotFetchedAt: at(), bookkeepingUnitCostCents: 4342
    },
    economics: {
      verified: true, supplierQuoteCents: 2000, shippingQuoteCents: 500,
      otherPerOrderCostsCents: null, platformFeeRate: 0.08, paymentFeeRate: 0.03
    }
  };
  const persisted = await persistIncomeOpportunity({ service, proposal });
  assert.equal(persisted.ok, true, JSON.stringify(persisted));
  assert.equal(created[0].confidence, 20);
  assert.equal(created[0].economics.supplierCost, undefined, "incomplete verified costs must not be zero-filled");
  assert.equal(created[0].economics.shipping, undefined);
});
