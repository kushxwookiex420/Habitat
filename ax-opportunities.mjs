/**
 * Ax opportunity pipeline: durable revenue research.
 *
 * Built from an injectable `query`, so the same code runs against node:sqlite in tests and Cloudflare
 * D1 in staging. The rule this module enforces is that nothing becomes "real" without evidence:
 * a prospect cannot reach `qualified` without a verified observation, and economics are recomputed
 * here rather than trusted from the caller, so an estimated margin is arithmetic and not optimism.
 *
 * Nothing in this module contacts anyone, spends money or publishes. Reaching `approved` or
 * `contacted` requires an owner actor.
 */
import { randomUUID } from "node:crypto";

const API = "https://api.cloudflare.com/client/v4";

export const OPPORTUNITY_KINDS = Object.freeze(["website_demo", "product", "service"]);
export const OPPORTUNITY_STATUSES = Object.freeze([
  "research", "qualified", "prepared", "awaiting_approval", "approved", "contacted", "won", "lost", "rejected"
]);
/** Only an owner moves an opportunity across these edges. Everything else is agent work. */
const OWNER_ONLY_STATUSES = Object.freeze(["approved", "contacted", "won", "lost"]);
const TRANSITIONS = Object.freeze({
  research: ["qualified", "rejected"],
  qualified: ["prepared", "awaiting_approval", "rejected"],
  prepared: ["awaiting_approval", "rejected"],
  awaiting_approval: ["approved", "rejected"],
  approved: ["contacted", "lost", "rejected"],
  contacted: ["won", "lost"],
  won: [],
  lost: [],
  rejected: []
});
const ACTOR = /^(owner|ax|nexus|chatgpt|supervisor|system)(:[A-Za-z0-9_.-]{1,40})?$/;
const COLUMNS = "id, kind, title, source, source_url, evidence_json, economics_json, confidence, next_action, status, approval_required, approved_by, approved_at, dedupe_key, created_by, created_at, updated_at";

function parse(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}
function text(value, max = 500) {
  if (value === undefined || value === null) return null;
  return String(value).trim().slice(0, max) || null;
}
function money(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.round(number * 100) / 100 : null;
}

function opportunityRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    source: row.source,
    sourceUrl: row.source_url || null,
    evidence: parse(row.evidence_json, []),
    economics: parse(row.economics_json, {}),
    confidence: Number(row.confidence) || 0,
    nextAction: row.next_action || null,
    status: row.status,
    approvalRequired: Boolean(row.approval_required),
    approvedBy: row.approved_by || null,
    approvedAt: row.approved_at || null,
    dedupeKey: row.dedupe_key,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/**
 * Gross margin from the cost inputs the caller supplied. A missing input makes the margin unknown
 * (null) rather than zero, so an incomplete record cannot look profitable.
 */
export function computeEconomics({ supplierCost, shipping, fees, price, currency = "USD" } = {}) {
  const cost = money(supplierCost);
  const ship = money(shipping);
  const fee = money(fees);
  const salePrice = money(price);
  const complete = [cost, ship, fee, salePrice].every(value => value !== null);
  if (!complete) return { currency, supplierCost: cost, shipping: ship, fees: fee, price: salePrice, totalCost: null, margin: null, marginPct: null, viable: false, complete: false };
  const totalCost = Math.round((cost + ship + fee) * 100) / 100;
  const margin = Math.round((salePrice - totalCost) * 100) / 100;
  return {
    currency,
    supplierCost: cost,
    shipping: ship,
    fees: fee,
    price: salePrice,
    totalCost,
    margin,
    marginPct: salePrice > 0 ? Math.round((margin / salePrice) * 10000) / 100 : null,
    viable: margin > 0,
    complete: true
  };
}

export function createOpportunityRepositoryFromQuery({ query }) {
  if (typeof query !== "function") throw new Error("An opportunity repository needs a query function.");

  return Object.freeze({
    async insert(row, event) {
      await query(
        "INSERT INTO habitat_ax_opportunities (" + COLUMNS + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)",
        [row.id, row.kind, row.title, row.source, row.sourceUrl || null, JSON.stringify(row.evidence || []),
          JSON.stringify(row.economics || {}), row.confidence, row.nextAction || null, row.status,
          row.approvalRequired ? 1 : 0, row.dedupeKey, row.createdBy, row.createdAt, row.updatedAt]
      );
      await this.addEvent(event);
      return this.get(row.id);
    },
    async addEvent(event) {
      await query(
        "INSERT INTO habitat_ax_opportunity_events (id, opportunity_id, status, actor, note, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [event.id, event.opportunityId, event.status, event.actor, event.note || null, JSON.stringify(event.detail || {}), event.createdAt]
      );
      return event;
    },
    async get(id) {
      const rows = await query("SELECT " + COLUMNS + " FROM habitat_ax_opportunities WHERE id = ? LIMIT 1", [id]);
      return opportunityRow(rows?.[0]);
    },
    async getByDedupe(dedupeKey) {
      const rows = await query("SELECT " + COLUMNS + " FROM habitat_ax_opportunities WHERE dedupe_key = ? LIMIT 1", [dedupeKey]);
      return opportunityRow(rows?.[0]);
    },
    async list({ status = null, kind = null, limit = 50 } = {}) {
      const clauses = [];
      const params = [];
      if (status) { clauses.push("status = ?"); params.push(status); }
      if (kind) { clauses.push("kind = ?"); params.push(kind); }
      const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
      const take = Math.min(200, Math.max(1, Number(limit) || 50));
      const rows = await query("SELECT " + COLUMNS + " FROM habitat_ax_opportunities" + where + " ORDER BY updated_at DESC LIMIT ?", [...params, take]);
      return (rows || []).map(opportunityRow);
    },
    async countsByStatus() {
      const rows = await query("SELECT status, COUNT(*) AS n FROM habitat_ax_opportunities GROUP BY status");
      return Object.fromEntries((rows || []).map(row => [row.status, Number(row.n) || 0]));
    },
    async updateStatus({ id, status, actor, at, note = null, detail = {} }) {
      const approved = OWNER_ONLY_STATUSES.includes(status);
      await query(
        "UPDATE habitat_ax_opportunities SET status = ?, updated_at = ?" +
          (approved ? ", approved_by = ?, approved_at = ?" : "") +
          " WHERE id = ?",
        approved ? [status, at, actor, at, id] : [status, at, id]
      );
      await this.addEvent({ id: "oev_" + randomUUID(), opportunityId: id, status, actor, note, detail, createdAt: at });
      return this.get(id);
    },
    async listEvents({ opportunityId, limit = 100 } = {}) {
      const rows = await query(
        "SELECT id, opportunity_id, status, actor, note, detail_json, created_at FROM habitat_ax_opportunity_events WHERE opportunity_id = ? ORDER BY created_at ASC LIMIT ?",
        [opportunityId, Math.min(200, Math.max(1, Number(limit) || 100))]
      );
      return (rows || []).map(row => ({
        id: row.id, opportunityId: row.opportunity_id, status: row.status, actor: row.actor,
        note: row.note || null, detail: parse(row.detail_json, {}), createdAt: row.created_at
      }));
    },
    /** The pipeline routes answer 503 rather than guessing when migration 0022 has not been applied. */
    async verifySchema() {
      const names = ["habitat_ax_opportunities", "habitat_ax_opportunity_events"];
      const rows = await query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (" + names.map(() => "?").join(", ") + ")", names);
      const found = new Set((rows || []).map(row => row.name));
      const missing = names.filter(name => !found.has(name));
      return { ok: missing.length === 0, missing };
    }
  });
}

export function createD1OpportunityRepository({ accountId, databaseId, apiToken, fetchImpl = fetch } = {}) {
  if (![accountId, databaseId, apiToken].every(value => String(value || "").trim())) {
    throw new Error("Ax opportunity storage requires Cloudflare D1 credentials.");
  }
  const endpoint = `${API}/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;
  const query = async (sql, params = []) => {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sql, params })
    });
    let payload = {};
    try { payload = await response.json(); } catch { /* reported below */ }
    if (!response.ok || payload?.success !== true) {
      throw new Error(`D1 opportunity query failed with HTTP ${response.status}; verify D1 configuration.`);
    }
    return payload.result?.[0]?.results || [];
  };
  return createOpportunityRepositoryFromQuery({ query });
}

export function createOpportunityService({ repository, now = () => Date.now(), iso = () => new Date(now()).toISOString() } = {}) {
  const unavailable = { ok: false, status: 503, code: "pipeline_storage_unavailable" };

  function normalizedEvidence(input) {
    if (!Array.isArray(input)) return null;
    return input.map(item => ({
      claim: text(item?.claim ?? item?.observation, 400),
      verified: Boolean(item?.verified),
      source: text(item?.source, 400),
      checkedAt: text(item?.checkedAt, 40)
    })).filter(item => item.claim);
  }

  async function create({
    kind, title, source, sourceUrl = null, evidence = [], economics = {}, confidence = null,
    nextAction = null, actor, approvalRequired = true, dedupeKey = null, status = "research"
  } = {}) {
    if (!repository) return unavailable;
    const by = text(actor, 60);
    if (!by || !ACTOR.test(by)) return { ok: false, status: 400, code: "opportunity_actor_invalid" };
    if (!OPPORTUNITY_KINDS.includes(kind)) return { ok: false, status: 400, code: "opportunity_kind_invalid" };
    if (!OPPORTUNITY_STATUSES.includes(status)) return { ok: false, status: 400, code: "opportunity_status_invalid" };
    const name = text(title, 200);
    if (!name) return { ok: false, status: 400, code: "opportunity_title_required" };
    const from = text(source, 200);
    if (!from) return { ok: false, status: 400, code: "opportunity_source_required" };
    const facts = normalizedEvidence(evidence);
    if (!facts) return { ok: false, status: 400, code: "opportunity_evidence_invalid" };
    const key = text(dedupeKey, 200) || [kind, from.toLowerCase(), name.toLowerCase()].join("|");
    const existing = await repository.getByDedupe(key);
    if (existing) return { ok: true, created: false, duplicate: true, opportunity: existing };

    const score = confidence === null ? 0 : Math.max(0, Math.min(100, Math.round(Number(confidence) || 0)));
    const at = iso();
    const row = {
      id: "opp_" + randomUUID(),
      kind,
      title: name,
      source: from,
      sourceUrl: text(sourceUrl, 600),
      evidence: facts,
      economics: computeEconomics(economics),
      confidence: score,
      nextAction: text(nextAction, 400),
      status,
      approvalRequired: Boolean(approvalRequired),
      dedupeKey: key,
      createdBy: by,
      createdAt: at,
      updatedAt: at
    };
    const saved = await repository.insert(row, {
      id: "oev_" + randomUUID(), opportunityId: row.id, status: row.status, actor: by,
      note: "created", detail: { evidence: facts.length, confidence: score }, createdAt: at
    });
    return { ok: true, created: true, opportunity: saved };
  }

  async function get(id) {
    if (!repository) return unavailable;
    const opportunity = await repository.get(id);
    if (!opportunity) return { ok: false, status: 404, code: "opportunity_unknown" };
    const events = await repository.listEvents({ opportunityId: id });
    return { ok: true, opportunity, events };
  }

  async function list(query = {}) {
    if (!repository) return unavailable;
    const items = await repository.list(query);
    return { ok: true, count: items.length, opportunities: items };
  }

  async function counts() {
    if (!repository) return unavailable;
    return { ok: true, statuses: await repository.countsByStatus() };
  }

  /**
   * Move an opportunity along the pipeline. Two guards make this more than a status write:
   * the transition must be a legal edge, and `qualified` needs at least one verified observation.
   */
  async function setStatus(id, status, { actor, note = null } = {}) {
    if (!repository) return unavailable;
    const by = text(actor, 60);
    if (!by || !ACTOR.test(by)) return { ok: false, status: 400, code: "opportunity_actor_invalid" };
    if (!OPPORTUNITY_STATUSES.includes(status)) return { ok: false, status: 400, code: "opportunity_status_invalid" };
    const current = await repository.get(id);
    if (!current) return { ok: false, status: 404, code: "opportunity_unknown" };
    const allowed = TRANSITIONS[current.status] || [];
    if (!allowed.includes(status)) {
      return { ok: false, status: 409, code: "opportunity_transition_invalid", detail: { from: current.status, to: status, allowed } };
    }
    if (status === "qualified" && !current.evidence.some(item => item.verified)) {
      return { ok: false, status: 409, code: "opportunity_evidence_unverified" };
    }
    if (ownerOnly(status) && !by.startsWith("owner")) {
      return { ok: false, status: 403, code: "opportunity_owner_approval_required", detail: { to: status } };
    }
    const updated = await repository.updateStatus({ id, status, actor: by, at: iso(), note: text(note, 500), detail: { from: current.status } });
    return { ok: true, opportunity: updated };
  }

  async function summary() {
    if (!repository) return unavailable;
    const all = await repository.list({ limit: 200 });
    const statuses = {};
    let pipelineMargin = 0;
    let measured = 0;
    let awaitingApproval = 0;
    for (const item of all) {
      statuses[item.status] = (statuses[item.status] || 0) + 1;
      if (item.status === "awaiting_approval" || (item.approvalRequired && ["prepared", "qualified"].includes(item.status))) awaitingApproval += 1;
      if (item.economics?.complete && typeof item.economics.margin === "number" && ["qualified", "prepared", "awaiting_approval", "approved"].includes(item.status)) {
        pipelineMargin += item.economics.margin;
        measured += 1;
      }
    }
    return {
      ok: true,
      total: all.length,
      statuses,
      awaitingApproval,
      measuredEconomics: measured,
      pipelineMargin: Math.round(pipelineMargin * 100) / 100,
      note: "pipelineMargin sums only records with complete cost inputs; missing inputs are never treated as zero cost."
    };
  }

  return Object.freeze({ create, get, list, counts, setStatus, summary });
}

function ownerOnly(status) {
  return OWNER_ONLY_STATUSES.includes(status);
}
