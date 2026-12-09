/**
 * D1 storage for the Ax Browser: sessions, audited actions and bounded captures.
 *
 * Nothing here stores cookies, credentials or raw request headers. Captures are bounded before they
 * reach SQL, exactly like the phone screenshot path, so a runaway page cannot fill the database.
 *
 * The repository is built from a `query` function so tests can drive it with node:sqlite and so the
 * same code runs against Cloudflare D1.
 */
const API = "https://api.cloudflare.com/client/v4";

export const BROWSER_CAPTURE_MAX_BYTES = 1_500_000;
export const BROWSER_CAPTURE_RETENTION_MS = 24 * 60 * 60 * 1000;

const SESSION_COLUMNS = "id, client_id, viewport, state, policy_json, created_at, last_used_at, closed_at";
const ACTION_COLUMNS = "id, session_id, client_id, kind, target, detail_json, decision, approval_statement, created_at, decided_at, error";
const CAPTURE_COLUMNS = "id, session_id, kind, mime, data_b64, summary_json, created_at";

function sessionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    clientId: row.client_id,
    viewport: row.viewport,
    state: row.state,
    policy: JSON.parse(row.policy_json || "{}"),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    closedAt: row.closed_at || null
  };
}

function actionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    sessionId: row.session_id,
    clientId: row.client_id,
    kind: row.kind,
    target: row.target || null,
    detail: JSON.parse(row.detail_json || "{}"),
    decision: row.decision,
    approvalStatement: row.approval_statement || null,
    createdAt: row.created_at,
    decidedAt: row.decided_at || null,
    error: row.error || null
  };
}

function captureMeta(row) {
  if (!row) return null;
  return {
    id: row.id,
    sessionId: row.session_id,
    kind: row.kind,
    mime: row.mime || null,
    bytes: row.data_b64 ? Math.floor((String(row.data_b64).length * 3) / 4) : 0,
    summary: JSON.parse(row.summary_json || "{}"),
    createdAt: row.created_at
  };
}

export function createAxBrowserRepositoryFromQuery({ query }) {
  if (typeof query !== "function") throw new Error("Ax Browser storage requires a query function.");
  return Object.freeze({
    adapter: "d1",
    durable: true,
    async verifySchema() {
      const rows = await query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('habitat_ax_browser_sessions','habitat_ax_browser_actions','habitat_ax_browser_captures')");
      const names = (rows || []).map(row => row.name);
      const required = ["habitat_ax_browser_sessions", "habitat_ax_browser_actions", "habitat_ax_browser_captures"];
      return { ok: required.every(name => names.includes(name)), missing: required.filter(name => !names.includes(name)) };
    },
    async createSession(row) {
      await query(
        "INSERT INTO habitat_ax_browser_sessions (" + SESSION_COLUMNS + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [row.id, row.clientId, row.viewport, row.state, JSON.stringify(row.policy || {}), row.createdAt, row.lastUsedAt, row.closedAt || null]
      );
      return row;
    },
    async getSession(id) {
      const rows = await query("SELECT " + SESSION_COLUMNS + " FROM habitat_ax_browser_sessions WHERE id = ? LIMIT 1", [id]);
      return sessionRow(rows?.[0]);
    },
    async listSessions({ clientId = null, state = null, limit = 20 } = {}) {
      const clauses = [];
      const params = [];
      if (clientId) { clauses.push("client_id = ?"); params.push(clientId); }
      if (state) { clauses.push("state = ?"); params.push(state); }
      const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
      const rows = await query("SELECT " + SESSION_COLUMNS + " FROM habitat_ax_browser_sessions" + where + " ORDER BY created_at DESC LIMIT ?", [...params, Math.min(100, Number(limit) || 20)]);
      return (rows || []).map(sessionRow);
    },
    async touchSession(id, at) {
      await query("UPDATE habitat_ax_browser_sessions SET last_used_at = ? WHERE id = ?", [at, id]);
    },
    async closeSession(id, at) {
      await query("UPDATE habitat_ax_browser_sessions SET state = 'closed', closed_at = ?, last_used_at = ? WHERE id = ?", [at, at, id]);
    },
    async recordAction(row) {
      await query(
        "INSERT INTO habitat_ax_browser_actions (" + ACTION_COLUMNS + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [row.id, row.sessionId, row.clientId, row.kind, row.target || null, JSON.stringify(row.detail || {}), row.decision, row.approvalStatement || null, row.createdAt, row.decidedAt || null, row.error || null]
      );
      return row;
    },
    async getAction(id) {
      const rows = await query("SELECT " + ACTION_COLUMNS + " FROM habitat_ax_browser_actions WHERE id = ? LIMIT 1", [id]);
      return actionRow(rows?.[0]);
    },
    async listActions({ sessionId = null, clientId = null, limit = 50 } = {}) {
      const clauses = [];
      const params = [];
      if (sessionId) { clauses.push("session_id = ?"); params.push(sessionId); }
      if (clientId) { clauses.push("client_id = ?"); params.push(clientId); }
      const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
      const rows = await query("SELECT " + ACTION_COLUMNS + " FROM habitat_ax_browser_actions" + where + " ORDER BY created_at DESC LIMIT ?", [...params, Math.min(200, Number(limit) || 50)]);
      return (rows || []).map(actionRow);
    },
    /**
     * Atomically claim a pending approval before performing its consequential browser action. Only one
     * concurrent caller can move the row from pending_approval to executing.
     */
    async claimAction(id, { claimedAt }) {
      const rows = await query(
        "UPDATE habitat_ax_browser_actions SET decision = 'executing', decided_at = ?, error = NULL WHERE id = ? AND decision = 'pending_approval' RETURNING id",
        [claimedAt, id]
      );
      if (Array.isArray(rows) && rows.some(row => row?.id === id || Number(row?.changes) > 0)) return { ok: true };
      const current = await this.getAction(id);
      return { ok: false, code: current ? "browser_approval_not_pending" : "browser_approval_unknown" };
    },
    async decideAction(id, { decision, decidedAt, error = null }) {
      const rows = await query(
        "UPDATE habitat_ax_browser_actions SET decision = ?, decided_at = ?, error = ? WHERE id = ? AND decision = 'executing' RETURNING id",
        [decision, decidedAt, error, id]
      );
      return { ok: Array.isArray(rows) && rows.some(row => row?.id === id || Number(row?.changes) > 0) };
    },
    async saveCapture(row) {
      if (row.dataBase64 && row.dataBase64.length > BROWSER_CAPTURE_MAX_BYTES * 2) throw new Error("browser_capture_too_large");
      await query(
        "INSERT INTO habitat_ax_browser_captures (" + CAPTURE_COLUMNS + ") VALUES (?, ?, ?, ?, ?, ?, ?)",
        [row.id, row.sessionId, row.kind, row.mime || null, row.dataBase64 || null, JSON.stringify(row.summary || {}), row.createdAt]
      );
      return row;
    },
    async getCapture(id) {
      const rows = await query("SELECT " + CAPTURE_COLUMNS + " FROM habitat_ax_browser_captures WHERE id = ? LIMIT 1", [id]);
      const row = rows?.[0];
      if (!row) return null;
      return { ...captureMeta(row), dataBase64: row.data_b64 || null };
    },
    async listCaptures({ sessionId = null, limit = 20 } = {}) {
      const where = sessionId ? " WHERE session_id = ?" : "";
      const params = sessionId ? [sessionId] : [];
      const rows = await query("SELECT " + CAPTURE_COLUMNS + " FROM habitat_ax_browser_captures" + where + " ORDER BY created_at DESC LIMIT ?", [...params, Math.min(100, Number(limit) || 20)]);
      return (rows || []).map(captureMeta);
    },
    async purgeCaptures({ before }) {
      await query("DELETE FROM habitat_ax_browser_captures WHERE created_at < ?", [before]);
    }
  });
}

export function createD1AxBrowserRepository({ accountId, databaseId, apiToken, fetchImpl = fetch } = {}) {
  if (![accountId, databaseId, apiToken].every(value => String(value || "").trim())) {
    throw new Error("Ax Browser storage requires Cloudflare D1 credentials.");
  }
  const endpoint = `${API}/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;
  const query = async (sql, params = []) => {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sql, params })
    });
    let payload = {};
    try { payload = await response.json(); } catch { /* non-JSON failure is reported below */ }
    if (!response.ok || payload?.success !== true) {
      throw new Error(`D1 browser query failed with HTTP ${response.status}; verify D1 configuration.`);
    }
    const result = payload.result || [];
    return result[0]?.results || [];
  };
  return createAxBrowserRepositoryFromQuery({ query });
}
