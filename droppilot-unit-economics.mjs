/**
 * DropPilot channel-aware unit economics.
 *
 * All money is integer minor units (for USD, cents). No fee defaults are supplied.
 * A result is VERIFIED only when the platform fee and every cost input are evidenced,
 * and the caller explicitly confirms cost coverage. Otherwise the arithmetic is
 * provisional and the result is labeled unverified.
 */

const COST_CATEGORIES = Object.freeze([
  "supplier_product",
  "supplier_shipping",
  "customer_shipping_label",
  "packaging",
  "fulfillment",
  "affiliate_commission",
  "advertising",
  "returns_reserve",
  "discounts",
  "other"
]);

function isMoney(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function clean(value, max = 240) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function validCurrency(value) {
  return /^[A-Z]{3}$/.test(clean(value, 3).toUpperCase());
}

function validateEvidence(input, label, errors) {
  const source = clean(input?.source);
  const evidence = Array.isArray(input?.evidence)
    ? input.evidence.map((item) => clean(item, 300)).filter(Boolean).slice(0, 10)
    : [];
  if (!source) errors.push({ code: label + "_source_required", field: label, message: "A source is required." });
  if (evidence.length === 0) errors.push({ code: label + "_evidence_required", field: label, message: "At least one evidence reference is required." });
  return { source, evidence };
}

/**
 * @param {object} input
 * @param {string} input.currency ISO 4217 currency code.
 * @param {number} input.itemRevenueCents Product revenue excluding tax.
 * @param {number} [input.customerShippingCollectedCents=0] Shipping collected from buyer.
 * @param {object} input.platformFee { rateBps, feeBaseCents, source, evidence, status }
 * @param {Array<object>} input.costs Cost lines: { category, amountCents, source, evidence, status }.
 * @param {boolean} input.costCoverageConfirmed Explicit owner confirmation all relevant costs are represented.
 * @param {number} [input.taxCollectedCents=0] Informational only; excluded from revenue/profit.
 */
export function calculateUnitEconomics(input = {}) {
  const errors = [];
  const currency = clean(input.currency, 3).toUpperCase();
  if (!validCurrency(currency)) errors.push({ code: "invalid_currency", field: "currency", message: "currency must be a three-letter ISO code." });

  const itemRevenueCents = input.itemRevenueCents;
  const customerShippingCollectedCents = input.customerShippingCollectedCents ?? 0;
  const taxCollectedCents = input.taxCollectedCents ?? 0;
  for (const [field, value] of Object.entries({
    itemRevenueCents,
    customerShippingCollectedCents,
    taxCollectedCents
  })) {
    if (!isMoney(value)) errors.push({ code: "invalid_money", field, message: field + " must be a non-negative safe integer in minor currency units." });
  }

  const fee = input.platformFee ?? {};
  const rateBps = fee.rateBps;
  const feeBaseCents = fee.feeBaseCents;
  if (!Number.isInteger(rateBps) || rateBps < 0 || rateBps > 10000) {
    errors.push({ code: "invalid_platform_fee_rate", field: "platformFee.rateBps", message: "Provide an explicit fee rate from 0 to 10000 basis points; no default is assumed." });
  }
  if (!isMoney(feeBaseCents)) {
    errors.push({ code: "invalid_platform_fee_base", field: "platformFee.feeBaseCents", message: "Provide the actual fee base in minor currency units." });
  }
  const feeEvidence = validateEvidence(fee, "platform_fee", errors);
  const feeStatus = fee.status === "verified" ? "verified" : fee.status === "estimated" ? "estimated" : "unknown";
  if (feeStatus === "unknown") errors.push({ code: "platform_fee_status_required", field: "platformFee.status", message: "Platform fee status must be verified or estimated." });

  const seen = new Set();
  const costs = [];
  const rawCosts = Array.isArray(input.costs) ? input.costs : [];
  if (!Array.isArray(input.costs)) errors.push({ code: "costs_must_be_array", field: "costs", message: "costs must be an array." });

  for (const [index, raw] of rawCosts.entries()) {
    const category = clean(raw?.category, 60).toLowerCase();
    const field = "costs[" + index + "]";
    if (!COST_CATEGORIES.includes(category)) {
      errors.push({ code: "invalid_cost_category", field: field + ".category", message: "Unsupported cost category." });
      continue;
    }
    if (seen.has(category)) {
      errors.push({ code: "duplicate_cost_category", field: field + ".category", message: "Each cost category may appear only once; combine same-category costs before calculation." });
      continue;
    }
    seen.add(category);
    if (!isMoney(raw.amountCents)) {
      errors.push({ code: "invalid_cost_amount", field: field + ".amountCents", message: "Cost amount must be a non-negative safe integer in minor currency units." });
      continue;
    }
    const status = raw.status === "verified" ? "verified" : raw.status === "estimated" ? "estimated" : "unknown";
    const evidence = validateEvidence(raw, "cost_" + category, errors);
    if (status === "unknown") errors.push({ code: "cost_status_required", field: field + ".status", message: "Cost status must be verified or estimated." });
    costs.push({ category, amountCents: raw.amountCents, status, ...evidence });
  }

  if (errors.length) {
    return { ok: false, currency: currency || null, errors, marginStatus: "unverified" };
  }

  const grossRevenueCents = itemRevenueCents + customerShippingCollectedCents;
  if (!Number.isSafeInteger(grossRevenueCents)) {
    return { ok: false, currency, errors: [{ code: "revenue_overflow", field: "revenue", message: "Revenue total exceeds the safe integer range." }], marginStatus: "unverified" };
  }

  // BigInt keeps fee multiplication and cost aggregation exact before safe-number conversion.
  const feeCentsBig = (BigInt(feeBaseCents) * BigInt(rateBps) + 5000n) / 10000n;
  const includedCostBig = costs.reduce((sum, cost) => sum + BigInt(cost.amountCents), 0n);
  const totalCostBig = feeCentsBig + includedCostBig;
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  if (feeCentsBig > maxSafe || includedCostBig > maxSafe || totalCostBig > maxSafe) {
    return { ok: false, currency, errors: [{ code: "cost_total_overflow", field: "costs", message: "Calculated fees or costs exceed the safe integer range." }], marginStatus: "unverified" };
  }
  const platformFeeCents = Number(feeCentsBig);
  const includedCostCents = Number(includedCostBig);
  const totalCostsCents = Number(totalCostBig);
  const estimatedProfitCents = grossRevenueCents - totalCostsCents;
  const marginPct = grossRevenueCents > 0
    ? Math.round((estimatedProfitCents / grossRevenueCents) * 1000) / 10
    : null;

  const allInputsVerified = feeStatus === "verified" && costs.every((cost) => cost.status === "verified");
  const marginVerified = input.costCoverageConfirmed === true && allInputsVerified;
  const missingCoverageConfirmation = input.costCoverageConfirmed !== true;

  return {
    ok: true,
    currency,
    marginStatus: marginVerified ? "verified" : "unverified",
    marginVerified,
    grossRevenueCents,
    itemRevenueCents,
    customerShippingCollectedCents,
    taxCollectedCents,
    taxTreatment: "excluded_from_revenue_and_profit",
    platformFee: {
      rateBps,
      feeBaseCents,
      amountCents: platformFeeCents,
      status: feeStatus,
      source: feeEvidence.source,
      evidence: feeEvidence.evidence
    },
    includedCosts: costs,
    includedCostCents,
    totalCostsCents,
    estimatedProfitCents,
    marginPct,
    costCoverageConfirmed: !missingCoverageConfirmation,
    limitations: [
      ...(missingCoverageConfirmation ? ["Owner has not confirmed that all relevant costs are represented; omitted costs are not assumed to be zero."] : []),
      ...(!allInputsVerified ? ["One or more fee/cost inputs are estimated; the result is provisional."] : []),
      "This is a unit-economics estimate, not a settlement, tax, or accounting statement."
    ],
    supportedCostCategories: [...COST_CATEGORIES]
  };
}

export { COST_CATEGORIES };
