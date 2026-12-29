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
  const empty = summarizeSalesLedger({ orders: [], traffic: null, now: NOW });
  assert.equal(empty.verified, false);
  assert.equal(empty.revenueStatus, "no_verified_orders");
  assert.equal(empty.grossSalesCents, 0);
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
  assert.ok(proposal.requiredEvidence.every((item) => item.status === "missing"));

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
  assert.equal(dashboard.actualSales.status, "no_verified_orders");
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
