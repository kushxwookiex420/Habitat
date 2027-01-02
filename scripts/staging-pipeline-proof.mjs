#!/usr/bin/env node
/**
 * Live proof against the staging D1 database: real reads and writes, no mocks.
 *
 * It exercises the two durable surfaces that were just built/wired:
 *   - the cockpit: work session, checkpoint, decision and fact, re-read through a NEW repository
 *     instance (the same thing a process restart does);
 *   - the opportunity pipeline: create, deduplicate, read back after rebuild, qualify on verified
 *     evidence, and confirm that an agent actor cannot approve.
 *
 * The opportunity it writes is labelled as a synthetic proof record so it can never be mistaken for a
 * real lead. This script contacts no customer, spends nothing and publishes nothing. It prints JSON
 * with UUIDs shortened and no credential values.
 */
import {
  createD1OpportunityRepository,
  createOpportunityService
} from "../ax-opportunities.mjs";
import { createD1CockpitRepository } from "../ax-cockpit-repository.mjs";
import { createWorkSession } from "../ax-work-session.mjs";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const mask = value => (typeof value === "string" ? value.replace(UUID, id => id.slice(0, 8) + "…") : value);

function credentials() {
  const accountId = String(process.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const databaseId = String(process.env.STAGING_D1_DATABASE_ID || "").trim();
  const apiToken = String(process.env.HABITAT_D1_API_TOKEN || "").trim();
  const productionId = String(process.env.PRODUCTION_D1_DATABASE_ID || "").trim();
  if (!accountId || !databaseId || !apiToken) return { ok: false, code: "missing_configuration" };
  if (!UUID.test(databaseId)) return { ok: false, code: "malformed_database_id" };
  if (productionId && databaseId === productionId) return { ok: false, code: "target_is_production" };
  return { ok: true, accountId, databaseId, apiToken };
}

async function main() {
  const config = credentials();
  if (!config.ok) {
    console.log(JSON.stringify({ ok: false, ...config }, null, 2));
    process.exitCode = 1;
    return;
  }
  const stamp = new Date().toISOString();
  const runKey = "proof|" + stamp;
  const checks = [];
  const check = (name, condition, detail = null) => {
    checks.push({ name, ok: Boolean(condition), ...(detail ? { detail } : {}) });
  };

  const cockpit = createD1CockpitRepository(config);
  const sessions = createWorkSession({ repository: cockpit });
  const pipeline = createOpportunityService({ repository: createD1OpportunityRepository(config) });

  // ── Cockpit: write, then read through a fresh repository instance ────────────────────────────
  const created = await sessions.ensure({ actor: "ax", title: "Staging pipeline proof " + stamp, project: "habitat" });
  check("session_created", created.ok === true, created.ok ? null : created);
  const sessionId = created.session?.id;
  if (sessionId) {
    const checkpoint = await sessions.checkpoint({
      sessionId,
      actor: "ax",
      summary: "Live proof checkpoint written against staging D1 at " + stamp,
      priorities: ["verify persistence"],
      verifiedFacts: ["0022 applied on staging"]
    });
    check("checkpoint_written", checkpoint.ok === true, checkpoint.ok ? { sequence: checkpoint.checkpoint.sequence } : checkpoint);
    const decision = await sessions.addDecision({ sessionId, actor: "ax", decision: "Opportunity pipeline is additive and owner-gated." });
    check("decision_written", decision.ok === true);
    const fact = await sessions.addFact({ sessionId, actor: "ax", statement: "Rows survive a rebuilt repository instance.", verified: true, source: "staging-pipeline-proof" });
    check("fact_written", fact.ok === true);
    const unverified = await sessions.addFact({ sessionId, actor: "ax", statement: "unsourced claim", verified: true });
    check("verified_fact_requires_source", unverified.code === "session_fact_source_required");

    // A new instance shares no memory with the writer; this is the restart path.
    const reopened = createWorkSession({ repository: createD1CockpitRepository(config) });
    const latest = await reopened.latest({ sessionId });
    check("session_survives_repository_rebuild", latest.ok === true && latest.context?.summary?.includes("Live proof checkpoint"));
    check("checkpoint_sequence_preserved", latest.ok === true && latest.context?.checkpoints >= 1);
  }

  // ── Opportunity pipeline ─────────────────────────────────────────────────────────────────────
  const evidence = [{ claim: "synthetic proof record; not a real lead", verified: true, source: "staging-pipeline-proof", checkedAt: stamp }];
  const first = await pipeline.create({
    kind: "website_demo",
    title: "[proof] synthetic pipeline record — not a lead",
    source: "staging-pipeline-proof",
    evidence,
    economics: { supplierCost: 0, shipping: 0, fees: 0, price: 100 },
    confidence: 1,
    nextAction: "delete after inspection",
    actor: "ax",
    dedupeKey: runKey
  });
  check("opportunity_created", first.ok === true && first.created === true, first.ok ? { id: mask(first.opportunity.id), margin: first.opportunity.economics.margin } : first);

  const duplicate = await pipeline.create({
    kind: "website_demo",
    title: "[proof] synthetic pipeline record — not a lead",
    source: "staging-pipeline-proof",
    evidence,
    actor: "ax",
    dedupeKey: runKey
  });
  check("duplicate_refused", duplicate.created === false && duplicate.duplicate === true);

  if (first.ok) {
    const id = first.opportunity.id;
    const reopenedPipeline = createOpportunityService({ repository: createD1OpportunityRepository(config) });
    const readBack = await reopenedPipeline.get(id);
    check("opportunity_survives_repository_rebuild", readBack.ok === true && readBack.opportunity.title === first.opportunity.title);
    const qualified = await reopenedPipeline.setStatus(id, "qualified", { actor: "ax", note: "verified evidence present" });
    check("qualified_on_verified_evidence", qualified.ok === true, qualified.ok ? { status: qualified.opportunity.status } : qualified);
    const prepared = await reopenedPipeline.setStatus(id, "prepared", { actor: "nexus:proof" });
    check("prepared_by_agent", prepared.ok === true);
    const awaiting = await reopenedPipeline.setStatus(id, "awaiting_approval", { actor: "ax" });
    check("awaiting_approval", awaiting.ok === true);
    const selfApproval = await reopenedPipeline.setStatus(id, "approved", { actor: "ax" });
    check("agent_cannot_approve", selfApproval.ok === false && selfApproval.code === "opportunity_owner_approval_required");
    const summary = await reopenedPipeline.summary();
    check("summary_counts", summary.ok === true && summary.total >= 1, { awaitingApproval: summary.awaitingApproval });

    // Unverified evidence must block qualification on the live database too.
    const unverifiedRecord = await reopenedPipeline.create({
      kind: "product",
      title: "[proof] unverified record — not a lead",
      source: "staging-pipeline-proof",
      evidence: [{ claim: "no HTTP probe succeeded", verified: false, source: "guess" }],
      actor: "ax",
      dedupeKey: runKey + "|unverified"
    });
    check("unverified_record_created", unverifiedRecord.ok === true);
    if (unverifiedRecord.ok) {
      const refused = await reopenedPipeline.setStatus(unverifiedRecord.opportunity.id, "qualified", { actor: "ax" });
      check("qualification_requires_verified_evidence", refused.ok === false && refused.code === "opportunity_evidence_unverified");
    }
  }

  const failed = checks.filter(item => !item.ok);
  console.log(JSON.stringify({
    ok: failed.length === 0,
    mode: "staging-pipeline-proof",
    databaseId: mask(config.databaseId),
    at: stamp,
    checks,
    failed: failed.map(item => item.name),
    note: "No credential value appears in this report. Records are labelled synthetic proof rows; production was never targeted."
  }, null, 2));
  process.exitCode = failed.length === 0 ? 0 : 1;
}

main().catch(error => {
  console.log(JSON.stringify({ ok: false, code: "proof_failed", error: String(error?.message || error).slice(0, 300) }, null, 2));
  process.exitCode = 1;
});
