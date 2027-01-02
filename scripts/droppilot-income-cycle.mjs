#!/usr/bin/env node
/**
 * DropPilot income operating cycle (read-only business automation).
 *
 * Usage:
 *   node scripts/droppilot-income-cycle.mjs --snapshot <public-products.json> \
 *     --manifest data/droppilot-active-product-video-manifest.json \
 *     --out out/income-cycle.json --dashboard out/owner-dashboard.md
 *   node scripts/droppilot-income-cycle.mjs --fetch-public --out ... --dashboard ...
 *
 * Optional inputs:
 *   --enrichment <verified-enrichment.json>
 *   --previous <older-public-products.json>
 *   --orders <orders-or-ledger.json>        ({ orders, traffic } or an array of orders)
 *   --performance <product-performance.json>
 *   --ledger <finance-ledger.json>          (existing ax-finance ledger shape)
 *   --automation-health <health.json>
 *   --checkout-evidence <checkout.json>     observed add-to-cart/checkout evidence for one handle
 *   --log <income-events.jsonl>             append-only, de-duplicated by event id
 *   --selected-handle <shopify-handle>
 *   --store-url <https://store.example>
 *   --now <ISO timestamp>                   fixed clock for reproducible evidence runs
 *
 * This tool never edits a store, publishes content, spends money, contacts suppliers, or dispatches
 * an agent. `--fetch-public` performs GET requests against the public products.json endpoint only.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runIncomeWorkflow } from "../ax-income-engine.mjs";

const args = process.argv.slice(2);
function arg(name, fallback = null) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}
const hasFlag = (name) => args.includes(name);

async function readJson(file, fallback = null) {
  if (!file) return fallback;
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT" && fallback !== null) return fallback;
    throw error;
  }
}

export const APPROVED_PUBLIC_STORE_HOSTS = Object.freeze(["2tanuk-yx.myshopify.com"]);

export function validatePublicStoreUrl(storeUrl) {
  const raw = String(storeUrl || "https://2tanuk-yx.myshopify.com");
  let url;
  try { url = new URL(raw); } catch { throw new Error("public catalog fetch requires an approved https Shopify store URL"); }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("public catalog fetch requires an approved https Shopify store URL");
  }
  if (!APPROVED_PUBLIC_STORE_HOSTS.includes(url.hostname.toLowerCase())) {
    throw new Error("public catalog fetch host is not approved");
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new Error("public catalog fetch requires the bare store origin");
  }
  return url.origin;
}

async function fetchPublicSnapshot(storeUrl) {
  const base = validatePublicStoreUrl(storeUrl);
  const products = [];
  let sourceUrl = base + "/products.json";
  for (let page = 1; page <= 10; page += 1) {
    const response = await fetch(sourceUrl + "?limit=250&page=" + page, {
      method: "GET",
      headers: { accept: "application/json", "user-agent": "Habitat-DropPilot-ReadOnly/1.0" }
    });
    if (!response.ok) throw new Error("public catalog HTTP " + response.status + " on page " + page);
    const body = await response.json();
    const batch = Array.isArray(body?.products) ? body.products : [];
    products.push(...batch);
    if (batch.length < 250) break;
  }
  return {
    fetchedAt: new Date().toISOString(),
    sourceUrl,
    storeUrl: base,
    productCount: products.length,
    products
  };
}

function money(cents) {
  if (cents === null || cents === undefined) return "not verified";
  const value = Number(cents);
  return (value < 0 ? "-$" : "$") + (Math.abs(value) / 100).toFixed(2);
}

function pct(value) {
  return value === null || value === undefined ? "not verified" : Number(value).toFixed(1) + "%";
}

function renderDashboard(report) {
  const d = report.dashboard;
  const c = report.catalogAudit.catalog;
  const lines = [];
  lines.push("# DropPilot Owner Operating Dashboard");
  lines.push("");
  lines.push("- Generated: " + report.generatedAt);
  lines.push("- Cycle: `" + report.cycleId + "`");
  lines.push("- Store: " + (report.catalogAudit.storeUrl || "unknown"));
  lines.push("- Evidence source: " + (report.catalogAudit.sources.snapshotUrl || "unknown") + " (fetched " + (report.catalogAudit.sources.snapshotFetchedAt || "unknown") + ")");
  lines.push("");
  lines.push("## Actual results (evidence-only)");
  lines.push("");
  const a = d.actualSales;
  const actualMoney = (cents) => cents === null || cents === undefined ? "not supplied" : money(cents);
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push("| Revenue status | `" + a.status + "` |");
  lines.push("| Orders | " + (a.orders === null || a.orders === undefined ? "not supplied" : a.orders) + " |");
  lines.push("| Gross sales | " + actualMoney(a.grossSalesCents) + " |");
  lines.push("| Refunds | " + actualMoney(a.refundsCents) + " |");
  lines.push("| Net revenue | " + actualMoney(a.netRevenueCents) + " |");
  lines.push("| Product costs | " + actualMoney(a.productCostsCents) + " |");
  lines.push("| Shipping costs | " + actualMoney(a.shippingCostsCents) + " |");
  lines.push("| Transaction fees | " + actualMoney(a.transactionFeeCents) + " |");
  lines.push("| Contribution profit | " + (a.contributionProfitCents === null ? "not verified (null)" : money(a.contributionProfitCents)) + " |");
  lines.push("| Contribution margin | " + pct(a.contributionMarginPct) + " |");
  lines.push("| Traffic / sessions | " + (a.trafficVerified ? String(a.trafficSessions) : "not verified") + " |");
  lines.push("| Conversion | " + pct(a.conversionPct) + " |");
  lines.push("");
  lines.push("Cash-basis finance ledger: " + (d.verifiedCashFinance.status === "supplied"
    ? "revenue " + money(d.verifiedCashFinance.revenueCents) + ", expenses paid " + money(d.verifiedCashFinance.expensesPaidCents) + ", profit " + money(d.verifiedCashFinance.profitCents)
    : "not supplied; no revenue inferred"));
  lines.push("");
  lines.push("## Estimated opportunity (NOT revenue and NOT profit)");
  lines.push("");
  lines.push("- Label: `" + d.estimatedOpportunity.label + "`");
  lines.push("- Bookkeeping-spread candidates: " + d.estimatedOpportunity.bookkeepingCandidateCount);
  lines.push("- Verified-economics eligible products: " + d.estimatedOpportunity.verifiedEconomicsEligibleCount);
  const top = d.estimatedOpportunity.topResearchCandidate;
  if (top) {
    lines.push("- Top research candidate: " + top.title + " (`" + top.handle + "`) — price " + money(top.sellingPriceCents) + ", bookkeeping spread " + money(top.bookkeepingSpreadCents) + ", research priority " + top.researchPriorityScore + " (not demand or verified profit)");
  }
  lines.push("");
  lines.push("## Catalog and availability");
  lines.push("");
  lines.push("- Products: " + c.productCount + " | Variants: " + c.variantCount);
  lines.push("- All variants available: " + c.availability.all + " | Partial stock: " + c.availability.partial + " | Sold out: " + c.availability.none);
  lines.push("- Price range: " + money(c.priceCents.min) + " / median " + money(c.priceCents.median) + " / " + money(c.priceCents.max));
  lines.push("- Manifest: " + report.catalogAudit.manifestComparison.matchedLiveCount + " matched, " + report.catalogAudit.manifestComparison.newLiveCount + " new live, " + report.catalogAudit.manifestComparison.delistedFromLiveCount + " delisted, " + report.catalogAudit.manifestComparison.minPriceChangeCount + " price changes");
  lines.push("- Manifest freshness: " + (report.catalogAudit.sources.manifestFresh ? "fresh" : "stale/undated") + " (age " + (report.catalogAudit.sources.manifestAgeHours ?? "unknown") + " h)");
  lines.push("");
  if (report.proposal) {
    const p = report.proposal;
    lines.push("## Selected research proposal");
    lines.push("");
    lines.push("- Product: " + p.title + " (`" + p.handle + "`)");
    lines.push("- URL: " + (p.productUrl || "unknown"));
    lines.push("- Status: `" + p.status + "`");
    lines.push("- Observed price: " + money(p.observed.sellingPriceCents) + " | Availability: " + p.observed.availableVariantCount + "/" + p.observed.variantCount + " (" + p.observed.availability + ")");
    lines.push("- Bookkeeping cost (UNVERIFIED): " + money(p.observed.bookkeepingUnitCostCents) + " | Bookkeeping spread (NOT PROFIT): " + money(p.observed.bookkeepingSpreadCents) + " (" + pct(p.observed.bookkeepingSpreadPct) + ")");
    lines.push("- Verified contribution profit: " + (p.economics.verifiedContributionProfitCents === null ? "not verified (null)" : money(p.economics.verifiedContributionProfitCents)) + " | Supplier quote: " + money(p.economics.supplierQuoteCents) + " | Shipping: " + money(p.economics.shippingQuoteCents) + " (evidence: " + (p.economics.evidenceUrl || "none") + " checked " + (p.economics.evidenceCheckedAt || "unknown") + ")");
    lines.push("- Evidence: demand " + (p.evidence.demand.verified ? "verified" : "missing") + " | fulfilment " + (p.evidence.fulfilment.verified ? "verified" : "missing") + " | checkout " + (p.evidence.checkout.verified ? "verified" : "missing") + " | manifest inventory snapshot (unverified, not supplier stock): " + (p.observed.inventorySnapshot === null ? "unknown" : p.observed.inventorySnapshot + " units"));
    lines.push("- Tests: " + report.tests.passed + " passed, " + report.tests.failed + " failed | Ready for owner approval: " + (report.tests.readyForOwnerApproval ? "yes" : "no"));
    lines.push("- Independent verification: " + (report.verification.verified ? "observations verified" : "failed") + " (`" + report.verification.scope + "`, economics verified: " + report.verification.economicsVerified + ")");
    lines.push("- Selection basis: " + (report.selectionBasis || "none"));
    lines.push("");
    lines.push("### Required evidence still missing");
    const missingEvidence = p.requiredEvidence.filter((item) => item.status !== "verified");
    if (missingEvidence.length === 0) lines.push("- None; all required evidence is verified. Independent review still needs owner sign-off.");
    for (const item of missingEvidence) lines.push("- [ ] " + item.description + " (status: " + item.status + ")");
    lines.push("");
    lines.push("### Campaign draft (not published)");
    lines.push("- Channel: " + p.campaignDraft.channel + " / " + p.campaignDraft.account + " — " + p.campaignDraft.status);
    for (const concept of p.campaignDraft.concepts) lines.push("- " + concept);
    lines.push("");
  }
  lines.push("## Issues and assignments");
  lines.push("");
  lines.push("| Severity | Issue | Diagnosis | Role / suggested worker | Owner approval |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const issue of report.issues) {
    lines.push("| " + issue.severity + " | " + issue.title.replace(/\|/g, "/") + " | " + issue.diagnosis.replace(/\|/g, "/") + " | " + issue.assignedRole + " / " + issue.suggestedWorker + " | " + (issue.ownerApprovalRequired ? "required" : "not required") + " |");
  }
  lines.push("");
  lines.push("## Agent workloads prepared (NOT dispatched)");
  lines.push("");
  if (report.agentWorkloads.length === 0) lines.push("- None");
  for (const workload of report.agentWorkloads) {
    lines.push("- `" + workload.id + "` role " + workload.assignedRole + " (suggested worker " + workload.suggestedWorker + "), scope `" + workload.scope.join(",") + "`, idempotency `" + workload.idempotencyKey + "`, owner approval required: " + workload.ownerApprovalRequired);
  }
  lines.push("");
  lines.push("## Pending owner approvals (" + d.pendingOwnerApprovals.length + ")");
  lines.push("");
  if (d.pendingOwnerApprovals.length === 0) lines.push("- None");
  for (const approval of d.pendingOwnerApprovals) lines.push("- [ ] " + approval.title + " — " + approval.reason);
  lines.push("");
  lines.push("## Automation health");
  lines.push("");
  lines.push("- Status: `" + d.automationHealth.status + "`" + (d.automationHealth.note ? " — " + d.automationHealth.note : ""));
  lines.push("");
  lines.push("## Recovery and safety");
  lines.push("");
  lines.push("- Cycle stages: " + report.recovery.completedStages.join(" -> "));
  lines.push("- Missing stages: " + (report.recovery.missingStages.length ? report.recovery.missingStages.join(", ") : "none"));
  lines.push("- External actions executed: " + report.safety.externalActionsExecuted + " | Store edits: " + report.safety.storeEditsExecuted + " | Publishes: " + report.safety.publishesExecuted + " | Spend: " + money(report.safety.spendCents));
  lines.push("");
  lines.push("## Notes and unknowns");
  for (const note of d.notes) lines.push("- " + note);
  lines.push("- Supplier quotes, shipping, fee evidence, demand/traffic, orders, refunds and checkout completion are unverified unless explicitly supplied above.");
  lines.push("");
  return lines.join("\n");
}

async function appendEvents(logPath, events) {
  if (!logPath) return { appended: 0, skipped: 0 };
  let existingIds = new Set();
  try {
    const text = await fs.readFile(logPath, "utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed?.id) existingIds.add(parsed.id);
      } catch { /* keep the append-only log readable even if an old line is malformed */ }
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const fresh = events.filter((event) => !existingIds.has(event.id));
  if (fresh.length) {
    await fs.mkdir(path.dirname(path.resolve(logPath)), { recursive: true });
    await fs.appendFile(logPath, fresh.map((event) => JSON.stringify(event)).join("\n") + "\n", "utf8");
  }
  return { appended: fresh.length, skipped: events.length - fresh.length };
}

async function main() {
  const snapshotPath = arg("--snapshot");
  const fetchPublic = hasFlag("--fetch-public");
  if (!snapshotPath && !fetchPublic) {
    console.error("usage: node scripts/droppilot-income-cycle.mjs (--snapshot <file> | --fetch-public) [--manifest file] [--enrichment file] [--out file] [--dashboard file]");
    process.exitCode = 2;
    return;
  }
  const storeUrl = arg("--store-url", "https://2tanuk-yx.myshopify.com");
  const snapshot = fetchPublic ? await fetchPublicSnapshot(storeUrl) : await readJson(snapshotPath);
  const manifest = await readJson(arg("--manifest", "data/droppilot-active-product-video-manifest.json"));
  if (!manifest) throw new Error("manifest is required");
  const enrichment = await readJson(arg("--enrichment", "data/droppilot-supplier-enrichment.json"), { products: [] });
  const previousSnapshot = await readJson(arg("--previous"), null);
  const ordersDoc = await readJson(arg("--orders"), null);
  const orders = Array.isArray(ordersDoc)
    ? ordersDoc
    : (Array.isArray(ordersDoc?.orders) ? ordersDoc.orders : null);
  const traffic = !Array.isArray(ordersDoc) && ordersDoc && typeof ordersDoc === "object" ? (ordersDoc.traffic || null) : null;
  const performanceDoc = await readJson(arg("--performance"), null);
  const productPerformance = Array.isArray(performanceDoc) ? performanceDoc : (Array.isArray(performanceDoc?.products) ? performanceDoc.products : []);
  const financeLedger = await readJson(arg("--ledger"), null);
  const automationHealth = await readJson(arg("--automation-health"), null);
  const checkoutEvidence = await readJson(arg("--checkout-evidence"), null);
  const priorLogEvents = [];
  const logPath = arg("--log");
  if (logPath) {
    try {
      const text = await fs.readFile(logPath, "utf8");
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try { priorLogEvents.push(JSON.parse(line)); } catch { /* ignore malformed old line */ }
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  const nowArg = arg("--now");
  const now = nowArg ? Date.parse(nowArg) : Date.now();
  if (!Number.isFinite(now)) throw new Error("--now must be an ISO timestamp");
  const report = runIncomeWorkflow({
    snapshot,
    manifest,
    enrichment,
    previousSnapshot,
    orders,
    traffic,
    productPerformance,
    automationHealth,
    financeLedger,
    checkoutEvidence,
    priorEvents: priorLogEvents,
    selectedHandle: arg("--selected-handle"),
    now
  });
  const outPath = arg("--out");
  if (outPath) {
    await fs.mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
    await fs.writeFile(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  }
  const dashboardPath = arg("--dashboard");
  if (dashboardPath) {
    await fs.mkdir(path.dirname(path.resolve(dashboardPath)), { recursive: true });
    await fs.writeFile(dashboardPath, renderDashboard(report) + "\n", "utf8");
  }
  const appended = await appendEvents(logPath, report.cycleEvents);
  console.log(JSON.stringify({
    ok: true,
    cycleId: report.cycleId,
    generatedAt: report.generatedAt,
    storeUrl: report.catalogAudit.storeUrl,
    products: report.catalogAudit.catalog.productCount,
    availability: report.catalogAudit.catalog.availability,
    verifiedEconomicsEligible: report.catalogAudit.verifiedEconomics.eligibleCount,
    selectionBasis: report.selectionBasis,
    selectedProposal: report.proposal ? { handle: report.proposal.handle, status: report.proposal.status, testsReady: report.tests.readyForOwnerApproval } : null,
    pendingOwnerApprovals: report.dashboard.pendingOwnerApprovals.length,
    workloadsPrepared: report.agentWorkloads.length,
    externalActionsExecuted: report.safety.externalActionsExecuted,
    outPath: outPath || null,
    dashboardPath: dashboardPath || null,
    eventLog: logPath ? { path: logPath, appended: appended.appended, skipped: appended.skipped } : null
  }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error("income cycle failed: " + String(error?.message || error).slice(0, 200));
    process.exitCode = 1;
  });
}
