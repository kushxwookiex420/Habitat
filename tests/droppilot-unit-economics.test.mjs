import test from "node:test";
import assert from "node:assert/strict";
import { calculateUnitEconomics, COST_CATEGORIES } from "../droppilot-unit-economics.mjs";

const fee = (overrides = {}) => ({
  rateBps: 600,
  feeBaseCents: 1100,
  status: "verified",
  source: "TikTok Seller Center fee schedule",
  evidence: ["seller-center-fee-screenshot-2026-12-03"],
  ...overrides
});

const cost = (category, amountCents, overrides = {}) => ({
  category,
  amountCents,
  status: "verified",
  source: "supplier invoice / shipping receipt",
  evidence: ["invoice-line-17"],
  ...overrides
});

const base = (overrides = {}) => ({
  currency: "USD",
  itemRevenueCents: 1000,
  customerShippingCollectedCents: 100,
  taxCollectedCents: 90,
  platformFee: fee(),
  costs: [
    cost("supplier_product", 400),
    cost("supplier_shipping", 50),
    cost("customer_shipping_label", 100),
    cost("affiliate_commission", 110)
  ],
  costCoverageConfirmed: true,
  ...overrides
});

test("calculates unit profit in integer cents and excludes tax", () => {
  const result = calculateUnitEconomics(base());
  assert.equal(result.ok, true);
  assert.equal(result.grossRevenueCents, 1100);
  assert.equal(result.taxCollectedCents, 90);
  assert.equal(result.platformFee.amountCents, 66);
  assert.equal(result.includedCostCents, 660);
  assert.equal(result.totalCostsCents, 726);
  assert.equal(result.estimatedProfitCents, 374);
  assert.equal(result.marginPct, 34);
  assert.equal(result.marginStatus, "verified");
  assert.equal(result.marginVerified, true);
});

test("does not verify margin without explicit cost-coverage confirmation", () => {
  const result = calculateUnitEconomics(base({ costCoverageConfirmed: false }));
  assert.equal(result.ok, true);
  assert.equal(result.marginStatus, "unverified");
  assert.equal(result.marginVerified, false);
  assert.match(result.limitations.join(" "), /omitted costs are not assumed to be zero/);
});

test("estimated fee or cost keeps arithmetic provisional", () => {
  const result = calculateUnitEconomics(base({
    platformFee: fee({ status: "estimated" }),
    costs: [cost("supplier_product", 400, { status: "estimated" })]
  }));
  assert.equal(result.ok, true);
  assert.equal(result.marginStatus, "unverified");
  assert.equal(result.marginVerified, false);
});

test("rejects missing or invented fee inputs instead of defaulting", () => {
  const result = calculateUnitEconomics(base({
    platformFee: { source: "guess", evidence: ["guess"], status: "estimated" }
  }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((item) => item.code === "invalid_platform_fee_rate"));
  assert.ok(result.errors.some((item) => item.code === "invalid_platform_fee_base"));
});

test("rejects unsupported currencies and fractional cents", () => {
  const result = calculateUnitEconomics(base({
    currency: "US",
    itemRevenueCents: 1000.5
  }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((item) => item.code === "invalid_currency"));
  assert.ok(result.errors.some((item) => item.code === "invalid_money"));
});

test("requires evidence and a status for every cost and platform fee", () => {
  const result = calculateUnitEconomics(base({
    platformFee: fee({ evidence: [] }),
    costs: [cost("supplier_product", 400, { evidence: [], status: "unknown" })]
  }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((item) => item.code === "platform_fee_evidence_required"));
  assert.ok(result.errors.some((item) => item.code === "cost_supplier_product_evidence_required"));
  assert.ok(result.errors.some((item) => item.code === "cost_status_required"));
});

test("prevents duplicate categories from being double-counted", () => {
  const result = calculateUnitEconomics(base({
    costs: [cost("supplier_product", 400), cost("supplier_product", 400)]
  }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((item) => item.code === "duplicate_cost_category"));
});

test("fee base is explicit and can include customer-paid shipping", () => {
  const result = calculateUnitEconomics(base({
    platformFee: fee({ feeBaseCents: 1100 })
  }));
  assert.equal(result.ok, true);
  assert.equal(result.platformFee.feeBaseCents, 1100);
  assert.equal(result.platformFee.amountCents, 66);
});

test("supports explicit zero costs without inventing a zero fee rate", () => {
  const result = calculateUnitEconomics(base({
    platformFee: fee({ rateBps: 0 }),
    costs: [cost("supplier_product", 0)]
  }));
  assert.equal(result.ok, true);
  assert.equal(result.platformFee.amountCents, 0);
  assert.equal(result.marginVerified, true);
});

test("exposes the supported cost categories for UI/input validation", () => {
  assert.ok(COST_CATEGORIES.includes("returns_reserve"));
  assert.ok(COST_CATEGORIES.includes("advertising"));
  assert.ok(COST_CATEGORIES.includes("fulfillment"));
});

test("rejects unsafe aggregate cost totals instead of losing integer precision", () => {
  const result = calculateUnitEconomics(base({
    platformFee: fee({ rateBps: 0, feeBaseCents: 0 }),
    costs: [
      cost("supplier_product", Number.MAX_SAFE_INTEGER),
      cost("supplier_shipping", 1)
    ]
  }));
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].code, "cost_total_overflow");
});
