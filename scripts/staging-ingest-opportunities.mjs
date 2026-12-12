#!/usr/bin/env node
/**
 * Ingest a researched batch into the staging opportunity pipeline.
 *
 * Reads a JSON file that was produced by actual research, refuses anything malformed, and writes each
 * record through the same service the HTTP routes use, so evidence rules, economics arithmetic and
 * deduplication all apply. Re-running the same file is safe: every record carries a dedupe key.
 *
 * Safety: it refuses a database id equal to PRODUCTION_D1_DATABASE_ID, never prints credentials, and
 * only records research. It contacts no customer, spends nothing and publishes nothing.
 */
import { readFile } from "node:fs/promises";
import { createD1OpportunityRepository, createOpportunityService } from "../ax-opportunities.mjs";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const mask = value => (typeof value === "string" ? value.replace(UUID, id => id.slice(0, 8) + "…") : value);

const file = process.argv[2] || "data/staging-research-batch-1.json";
const accountId = String(process.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
const databaseId = String(process.env.STAGING_D1_DATABASE_ID || "").trim();
const apiToken = String(process.env.HABITAT_D1_API_TOKEN || "").trim();
const productionId = String(process.env.PRODUCTION_D1_DATABASE_ID || "").trim();

if (!accountId || !databaseId || !apiToken) {
  console.log(JSON.stringify({ ok: false, code: "missing_configuration" }, null, 2));
  process.exit(1);
}
if (!UUID.test(databaseId)) {
  console.log(JSON.stringify({ ok: false, code: "malformed_database_id" }, null, 2));
  process.exit(1);
}
if (productionId && databaseId === productionId) {
  console.log(JSON.stringify({ ok: false, code: "target_is_production" }, null, 2));
  process.exit(1);
}

let batch;
try {
  batch = JSON.parse(await readFile(file, "utf8"));
} catch (error) {
  console.log(JSON.stringify({ ok: false, code: "batch_unreadable", error: String(error?.message || error).slice(0, 200) }, null, 2));
  process.exit(1);
}
if (!Array.isArray(batch?.opportunities) || batch.opportunities.length === 0) {
  console.log(JSON.stringify({ ok: false, code: "batch_empty" }, null, 2));
  process.exit(1);
}

const service = createOpportunityService({ repository: createD1OpportunityRepository({ accountId, databaseId, apiToken }) });
const results = [];
let failed = 0;

for (const item of batch.opportunities) {
  const outcome = await service.create({
    kind: item.kind,
    title: item.title,
    source: item.source,
    sourceUrl: item.sourceUrl || null,
    evidence: item.evidence || [],
    economics: item.economics || {},
    confidence: item.confidence ?? null,
    nextAction: item.nextAction || null,
    approvalRequired: true,
    dedupeKey: item.dedupeKey || null,
    actor: "nexus:research"
  });
  if (!outcome.ok) {
    failed += 1;
    results.push({ title: item.title, ok: false, code: outcome.code || "create_failed" });
    continue;
  }
  const opportunity = outcome.opportunity;
  results.push({
    title: opportunity.title,
    ok: true,
    created: outcome.created === true,
    duplicate: outcome.duplicate === true,
    status: opportunity.status,
    id: mask(opportunity.id),
    evidenceCount: opportunity.evidence.length,
    verifiedEvidence: opportunity.evidence.filter(entry => entry.verified).length,
    margin: opportunity.economics.margin,
    economicsComplete: opportunity.economics.complete === true
  });
}

const summary = await service.summary();
console.log(JSON.stringify({
  ok: failed === 0,
  mode: "staging-ingest-opportunities",
  file,
  databaseId: mask(databaseId),
  batch: batch.batch || null,
  attempted: batch.opportunities.length,
  failed,
  results,
  pipeline: summary.ok ? { total: summary.total, statuses: summary.statuses, awaitingApproval: summary.awaitingApproval, pipelineMargin: summary.pipelineMargin, measuredEconomics: summary.measuredEconomics } : summary,
  note: "Research records only. No outbound contact, purchase or publication happened. Margin is null where a cost input is unknown."
}, null, 2));
process.exit(failed === 0 ? 0 : 1);
