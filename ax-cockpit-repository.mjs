/**
 * D1 storage for the Ax cockpit.
 *
 * Built from an injectable `query`, so the same code runs against node:sqlite in tests and Cloudflare
 * D1 in staging. Everything here is additive and bounded; no column holds a token, cookie or header.
 */
const API = "https://api.cloudflare.com/client/v4";

const CONSULT_COLUMNS = "id, client_id, kind, origin, depth, provider, model, status, request_json, response_json, error, attempts, created_at, updated_at, completed_at";
const SESSION_COLUMNS = "id, title, project, status, created_by, created_at, updated_at";
const CHECKPOINT_COLUMNS = "id, session_id, sequence, kind, actor, summary_json, created_at";
const DECISION_COLUMNS = "id, session_id, decision, rationale, actor, supersedes, created_at";
const FACT_COLUMNS = "id, session_id, statement, verified, source, actor, created_at";
const INCIDENT_COLUMNS = "id, fingerprint, severity, category, title, detail_json, status, occurrences, first_seen_at, last_seen_at, acknowledged_at, resolved_at";

function parse(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function consultRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    clientId: row.client_id,
    kind: row.kind,
    origin: row.origin,
    depth: Number(row.depth) || 0,
    provider: row.provider || null,
    model: row.model || null,
    status: row.status,
    request: parse(row.request_json, {}),
    response: parse(row.response_json, null),
    error: row.error || null,
    attempts: Number(row.attempts) || 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at || null
  };
}

function checkpointRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    sessionId: row.session_id,
    sequence: Number(row.sequence) || 0,
    kind: row.kind,
    actor: row.actor,
    summary: parse(row.summary_json, {}),
    createdAt: row.created_at
  };
}

function decisionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    sessionId: row.session_id,
    decision: row.decision,
    rationale: row.rationale || null,
    actor: row.actor,
    supersedes: row.supersedes || null,
    createdAt: row.created_at
  };
}

function factRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    sessionId: row.session_id,
    statement: row.statement,
    verified: Boolean(row.verified),
    source: row.source || null,
    actor: row.actor,
    createdAt: row.created_at
  };
}

function incidentRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    fingerprint: row.fingerprint,
    severity: row.severity,
    category: row.category,
    title: row.title,
    detail: parse(row.detail_json, {}),
    status: row.status,
    occurrences: Number(row.occurrences) || 0,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    acknowledgedAt: row.acknowledged_at || null,
    resolvedAt: row.resolved_at || null
  };
}

export function createCockpitRepositoryFromQuery({ query }) {
  if (typeof query !== "function") throw new Error("A cockpit repository needs a query function.");
  const limit = value => Math.min(200, Math.max(1, Number(value) || 50));

  return Object.freeze({
    async saveConsult(row) {
      await query(
        "INSERT INTO habitat_ax_consults (" + CONSULT_COLUMNS + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [row.id, row.clientId, row.kind, row.origin, row.depth, row.provider || null, row.model || null, row.status,
          JSON.stringify(row.request || {}), row.response ? JSON.stringify(row.response) : null, row.error || null,
          row.attempts || 0, row.createdAt, row.updatedAt, row.completedAt || null]
      );
      return consultRow({ id: row.id, client_id: row.clientId, kind: row.kind, origin: row.origin, depth: row.depth,
        provider: row.provider, model: row.model, status: row.status, request_json: JSON.stringify(row.request || {}),
        response_json: row.response ? JSON.stringify(row.response) : null, error: row.error || null,
        attempts: row.attempts || 0, created_at: row.createdAt, updated_at: row.updatedAt, completed_at: row.completedAt || null });
    },
    async updateConsult(id, patch) {
      const clauses = [];
      const params = [];
      const map = { status: "status", response: "response_json", error: "error", attempts: "attempts", updatedAt: "updated_at", completedAt: "completed_at", provider: "provider", model: "model" };
      for (const [key, column] of Object.entries(map)) {
        if (patch[key] === undefined) continue;
        clauses.push(column + " = ?");
        params.push(key === "response" ? (patch.response ? JSON.stringify(patch.response) : null) : patch[key]);
      }
      if (!clauses.length) return;
      await query("UPDATE habitat_ax_consults SET " + clauses.join(", ") + " WHERE id = ?", [...params, id]);
    },
    async getConsult(id) {
      const rows = await query("SELECT " + CONSULT_COLUMNS + " FROM habitat_ax_consults WHERE id = ? LIMIT 1", [id]);
      return consultRow(rows?.[0]);
    },
    async listConsults({ clientId = null, status = null, limit: take = 50 } = {}) {
      const clauses = [];
      const params = [];
      if (clientId) { clauses.push("client_id = ?"); params.push(clientId); }
      if (status) { clauses.push("status = ?"); params.push(status); }
      const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
      const rows = await query("SELECT " + CONSULT_COLUMNS + " FROM habitat_ax_consults" + where + " ORDER BY created_at DESC LIMIT ?", [...params, limit(take)]);
      return (rows || []).map(consultRow);
    },
    async countConsults({ status = null } = {}) {
      const rows = status
        ? await query("SELECT COUNT(*) AS n FROM habitat_ax_consults WHERE status = ?", [status])
        : await query("SELECT COUNT(*) AS n FROM habitat_ax_consults");
      return Number(rows?.[0]?.n) || 0;
    },

    async saveSession(row) {
      await query("INSERT INTO habitat_ax_work_sessions (" + SESSION_COLUMNS + ") VALUES (?, ?, ?, ?, ?, ?, ?)",
        [row.id, row.title, row.project, row.status, row.createdBy, row.createdAt, row.updatedAt]);
      return row;
    },
    async getSession(id) {
      const rows = await query("SELECT " + SESSION_COLUMNS + " FROM habitat_ax_work_sessions WHERE id = ? LIMIT 1", [id]);
      const row = rows?.[0];
      if (!row) return null;
      return { id: row.id, title: row.title, project: row.project, status: row.status, createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at };
    },
    async touchSession(id, at, status = null) {
      if (status) await query("UPDATE habitat_ax_work_sessions SET updated_at = ?, status = ? WHERE id = ?", [at, status, id]);
      else await query("UPDATE habitat_ax_work_sessions SET updated_at = ? WHERE id = ?", [at, id]);
    },
    async listSessions({ limit: take = 20 } = {}) {
      const rows = await query("SELECT " + SESSION_COLUMNS + " FROM habitat_ax_work_sessions ORDER BY updated_at DESC LIMIT ?", [limit(take)]);
      return (rows || []).map(row => ({ id: row.id, title: row.title, project: row.project, status: row.status, createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at }));
    },

    async nextCheckpointSequence(sessionId) {
      const rows = await query("SELECT COALESCE(MAX(sequence), 0) AS n FROM habitat_ax_session_checkpoints WHERE session_id = ?", [sessionId]);
      return (Number(rows?.[0]?.n) || 0) + 1;
    },
    async addCheckpoint(row) {
      await query("INSERT INTO habitat_ax_session_checkpoints (" + CHECKPOINT_COLUMNS + ") VALUES (?, ?, ?, ?, ?, ?, ?)",
        [row.id, row.sessionId, row.sequence, row.kind, row.actor, JSON.stringify(row.summary || {}), row.createdAt]);
      return checkpointRow({ id: row.id, session_id: row.sessionId, sequence: row.sequence, kind: row.kind, actor: row.actor, summary_json: JSON.stringify(row.summary || {}), created_at: row.createdAt });
    },
    async listCheckpoints({ sessionId, limit: take = 50 } = {}) {
      const rows = await query("SELECT " + CHECKPOINT_COLUMNS + " FROM habitat_ax_session_checkpoints WHERE session_id = ? ORDER BY sequence DESC LIMIT ?", [sessionId, limit(take)]);
      return (rows || []).map(checkpointRow);
    },

    async addDecision(row) {
      await query("INSERT INTO habitat_ax_session_decisions (" + DECISION_COLUMNS + ") VALUES (?, ?, ?, ?, ?, ?, ?)",
        [row.id, row.sessionId, row.decision, row.rationale || null, row.actor, row.supersedes || null, row.createdAt]);
      return decisionRow({ id: row.id, session_id: row.sessionId, decision: row.decision, rationale: row.rationale || null, actor: row.actor, supersedes: row.supersedes || null, created_at: row.createdAt });
    },
    async listDecisions({ sessionId, limit: take = 100 } = {}) {
      const rows = await query("SELECT " + DECISION_COLUMNS + " FROM habitat_ax_session_decisions WHERE session_id = ? ORDER BY created_at DESC LIMIT ?", [sessionId, limit(take)]);
      return (rows || []).map(decisionRow);
    },

    async addFact(row) {
      await query("INSERT INTO habitat_ax_session_facts (" + FACT_COLUMNS + ") VALUES (?, ?, ?, ?, ?, ?, ?)",
        [row.id, row.sessionId, row.statement, row.verified ? 1 : 0, row.source || null, row.actor, row.createdAt]);
      return factRow({ id: row.id, session_id: row.sessionId, statement: row.statement, verified: row.verified ? 1 : 0, source: row.source || null, actor: row.actor, created_at: row.createdAt });
    },
    async listFacts({ sessionId, limit: take = 100 } = {}) {
      const rows = await query("SELECT " + FACT_COLUMNS + " FROM habitat_ax_session_facts WHERE session_id = ? ORDER BY created_at DESC LIMIT ?", [sessionId, limit(take)]);
      return (rows || []).map(factRow);
    },

    async upsertIncident(row) {
      // A repeated observation increments one row instead of filing another alert.
      await query(
        "INSERT INTO habitat_ax_supervisor_incidents (" + INCIDENT_COLUMNS + ") VALUES (?, ?, ?, ?, ?, ?, 'open', 1, ?, ?, NULL, NULL) " +
        "ON CONFLICT(fingerprint) DO UPDATE SET severity = excluded.severity, title = excluded.title, detail_json = excluded.detail_json, " +
        "occurrences = habitat_ax_supervisor_incidents.occurrences + 1, last_seen_at = excluded.last_seen_at, status = 'open', resolved_at = NULL",
        [row.id, row.fingerprint, row.severity, row.category, row.title, JSON.stringify(row.detail || {}), row.firstSeenAt, row.lastSeenAt]
      );
      const rows = await query("SELECT " + INCIDENT_COLUMNS + " FROM habitat_ax_supervisor_incidents WHERE fingerprint = ? LIMIT 1", [row.fingerprint]);
      return incidentRow(rows?.[0]);
    },
    async listIncidents({ status = "open", limit: take = 50 } = {}) {
      const rows = status
        ? await query("SELECT " + INCIDENT_COLUMNS + " FROM habitat_ax_supervisor_incidents WHERE status = ? ORDER BY last_seen_at DESC LIMIT ?", [status, limit(take)])
        : await query("SELECT " + INCIDENT_COLUMNS + " FROM habitat_ax_supervisor_incidents ORDER BY last_seen_at DESC LIMIT ?", [limit(take)]);
      return (rows || []).map(incidentRow);
    },
    async resolveIncident(id, at) {
      await query("UPDATE habitat_ax_supervisor_incidents SET status = 'resolved', resolved_at = ? WHERE id = ? AND status = 'open'", [at, id]);
    },

    async getFlag(key) {
      const rows = await query("SELECT value_json, updated_at, updated_by FROM habitat_ax_control_flags WHERE key = ? LIMIT 1", [key]);
      const row = rows?.[0];
      if (!row) return null;
      return { value: parse(row.value_json, null), updatedAt: row.updated_at, updatedBy: row.updated_by };
    },
    async setFlag(key, value, { by, at }) {
      await query(
        "INSERT INTO habitat_ax_control_flags (key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
        [key, JSON.stringify(value ?? null), at, by]
      );
      return { key, value, updatedAt: at, updatedBy: by };
    },

    /** The cockpit routes answer 503 instead of guessing when 0021 has not been applied. */
    async verifySchema() {
      const names = ["habitat_ax_consults", "habitat_ax_work_sessions", "habitat_ax_session_checkpoints",
        "habitat_ax_session_decisions", "habitat_ax_session_facts", "habitat_ax_supervisor_incidents", "habitat_ax_control_flags"];
      const rows = await query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (" + names.map(() => "?").join(", ") + ")", names);
      const found = new Set((rows || []).map(row => row.name));
      const missing = names.filter(name => !found.has(name));
      return { ok: missing.length === 0, missing };
    }
  });
}

export function createD1CockpitRepository({ accountId, databaseId, apiToken, fetchImpl = fetch } = {}) {
  if (![accountId, databaseId, apiToken].every(value => String(value || "").trim())) {
    throw new Error("Ax cockpit storage requires Cloudflare D1 credentials.");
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
      throw new Error(`D1 cockpit query failed with HTTP ${response.status}; verify D1 configuration.`);
    }
    return payload.result?.[0]?.results || [];
  };
  return createCockpitRepositoryFromQuery({ query });
}
