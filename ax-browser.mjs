import { randomBytes } from "node:crypto";
import { redact } from "./shared-vision.mjs";

/**
 * Ax Browser: an independent, server-side browser session behind the existing Ax gateway.
 *
 * This is a capability module, not a second engine. It owns no authentication, no command parsing and
 * no scheduler; the gateway authenticates and audits, this module enforces policy and records what
 * happened. The Chromium engine is an injected adapter, so the whole policy, approval and storage path
 * is testable without a browser, and production without Playwright returns 503 instead of pretending.
 *
 * Defaults, all enforced here rather than by prompts:
 *  - read-only by default: navigation, scrolling, reading, non-sensitive typing and screenshots;
 *  - per-session domain allowlist, private/loopback/metadata addresses refused (SSRF guard);
 *  - submitting, sending, purchasing, publishing, logging in and payment input are parked until the
 *    owner signs a single-use attestation naming this exact action;
 *  - snapshots are redacted (cookies, auth headers, tokens) before they are stored or returned;
 *  - one session at a time unless an operator raises the cap, and every action is a stored audit row.
 */

export const BROWSER_FLAG = "HABITAT_AX_BROWSER_ENABLED";
export const BROWSER_MAX_SESSIONS_DEFAULT = 1;
export const BROWSER_APPROVAL_TTL_MS = 5 * 60 * 1000;
export const BROWSER_VIEWPORTS = Object.freeze({
  desktop: { width: 1280, height: 900 },
  mobile: { width: 390, height: 844 }
});
export const BROWSER_DEFAULT_ALLOWLIST = Object.freeze(["example.com", "www.example.com", "iana.org", "www.iana.org"]);

/** Actions that never change remote state and need no approval. */
export const READ_ONLY_KINDS = Object.freeze(["navigate", "scroll", "read", "click", "type", "screenshot", "snapshot"]);

/** Actions that change something outside the browser and always need an owner decision. */
export const CONSEQUENTIAL_KINDS = Object.freeze(["submit", "send", "purchase", "publish", "login", "accept", "delete"]);

const SENSITIVE_FIELD = /pass(word)?|card|cvv|cvc|iban|account|routing|security.?code|ssn|tax.?id/i;
const PRIVATE_IPV4 = /^(0|10|127)\.|^169\.254\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const SECRET_HEADERS = Object.freeze(["cookie", "set-cookie", "authorization", "proxy-authorization", "x-api-key", "x-ax-worker-credential", "x-owner-device-token"]);

export function browserEnabled(env = process.env) {
  return String(env?.[BROWSER_FLAG] ?? "").trim().toLowerCase() === "true";
}

/** Hosts are matched exactly or as a subdomain of an allowlisted entry; IP literals are refused. */
export function checkTarget(rawUrl, allowlist) {
  let url;
  try {
    url = new URL(String(rawUrl || "").trim());
  } catch {
    return { ok: false, code: "browser_url_invalid" };
  }
  if (!["http:", "https:"].includes(url.protocol)) return { ok: false, code: "browser_scheme_blocked" };
  if (url.username || url.password) return { ok: false, code: "browser_url_credentials_blocked" };
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return { ok: false, code: "browser_url_invalid" };
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return { ok: false, code: "browser_target_blocked" };
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) return { ok: false, code: "browser_target_blocked" };
  if (PRIVATE_IPV4.test(host)) return { ok: false, code: "browser_target_blocked" };
  const allowed = (allowlist || []).map(item => String(item || "").trim().toLowerCase()).filter(Boolean);
  const matched = allowed.some(entry => host === entry || host.endsWith("." + entry));
  if (!matched) return { ok: false, code: "browser_domain_not_allowed", host };
  return { ok: true, url: url.toString(), host };
}

/** Decide whether an action may run now or must be parked for the owner. */
export function classifyAction(kind, detail = {}) {
  const name = String(kind || "").trim().toLowerCase();
  if (!READ_ONLY_KINDS.includes(name) && !CONSEQUENTIAL_KINDS.includes(name)) {
    return { ok: false, code: "browser_action_unknown" };
  }
  if (CONSEQUENTIAL_KINDS.includes(name)) {
    return { ok: true, readOnly: false, requiresApproval: true, reason: "consequential_kind" };
  }
  const selector = String(detail.selector || "");
  const isSensitiveField = SENSITIVE_FIELD.test(selector);
  if (name === "type" && isSensitiveField) {
    return { ok: true, readOnly: false, requiresApproval: true, reason: "sensitive_field" };
  }
  if (detail.consequential === true) {
    return { ok: true, readOnly: false, requiresApproval: true, reason: "detail_flagged" };
  }
  return { ok: true, readOnly: true, requiresApproval: false, reason: null };
}

/** Strip headers and token-like strings from anything an observation carries. */
export function redactObservation(value) {
  if (Array.isArray(value)) return value.slice(0, 200).map(redactObservation);
  if (value && typeof value === "object") {
    const output = {};
    for (const [key, item] of Object.entries(value).slice(0, 200)) {
      if (SECRET_HEADERS.includes(key.toLowerCase())) continue;
      output[key] = redactObservation(item);
    }
    return output;
  }
  return redact(value);
}

function describeTarget(actionId, kind, target) {
  let host = "-";
  try { host = new URL(target).host; } catch { /* target may be a selector, not a URL */ }
  return `browser.action v1 id=${actionId} kind=${kind} target=${host}`;
}

export function createAxBrowser({
  repository = null,
  adapter = null,
  enabled = browserEnabled(),
  allowlist = BROWSER_DEFAULT_ALLOWLIST,
  maxSessions = BROWSER_MAX_SESSIONS_DEFAULT,
  now = () => new Date().toISOString(),
  log = console
} = {}) {
  const id = prefix => prefix + "_" + randomBytes(9).toString("base64url");

  function readiness() {
    if (!enabled) return { ok: false, status: 503, code: "browser_disabled" };
    if (!repository) return { ok: false, status: 503, code: "browser_storage_unavailable" };
    return { ok: true };
  }

  async function status() {
    if (!enabled) return { enabled: false, engine: adapter ? "attached" : "absent", sessions: [], captures: 0, code: "browser_disabled" };
    if (!repository) return { enabled: true, engine: adapter ? "attached" : "absent", sessions: [], captures: 0, code: "browser_storage_unavailable" };
    const [sessions, captures] = await Promise.all([
      repository.listSessions({ limit: 20 }),
      repository.listCaptures({ limit: 20 })
    ]);
    const open = sessions.filter(item => item.state === "open");
    return {
      enabled: true,
      engine: adapter ? "attached" : "absent",
      readOnlyByDefault: true,
      maxSessions,
      allowlist: [...allowlist],
      sessions: open.map(item => ({ id: item.id, viewport: item.viewport, state: item.state, createdAt: item.createdAt, lastUsedAt: item.lastUsedAt })),
      recentSessions: sessions.length,
      captures: captures.length,
      latestCapture: captures[0] ? { id: captures[0].id, sessionId: captures[0].sessionId, createdAt: captures[0].createdAt, bytes: captures[0].bytes } : null
    };
  }

  async function createSession({ clientId, viewport = "desktop", policy = {} } = {}) {
    const ready = readiness();
    if (!ready.ok) return ready;
    if (!adapter) return { ok: false, status: 503, code: "browser_engine_unavailable" };
    const size = BROWSER_VIEWPORTS[viewport];
    if (!size) return { ok: false, status: 400, code: "browser_viewport_invalid" };
    const open = await repository.listSessions({ state: "open", limit: 100 });
    if (open.length >= maxSessions) return { ok: false, status: 409, code: "browser_session_limit", open: open.length };
    const sessionAllowlist = Array.isArray(policy.allowlist) && policy.allowlist.length ? policy.allowlist : allowlist;
    const session = {
      id: id("brs"),
      clientId,
      viewport,
      state: "open",
      policy: { allowlist: sessionAllowlist.map(item => String(item).trim().toLowerCase()).filter(Boolean), readOnly: policy.readOnly !== false },
      createdAt: now(),
      lastUsedAt: now(),
      closedAt: null
    };
    const opened = await adapter.open({ sessionId: session.id, viewport: size });
    if (!opened?.ok) return { ok: false, status: 503, code: opened?.code || "browser_engine_unavailable" };
    try {
      await repository.createSession(session);
    } catch (error) {
      await adapter.close({ sessionId: session.id }).catch(() => {});
      throw error;
    }
    await repository.recordAction({
      id: id("bra"), sessionId: session.id, clientId, kind: "create", target: null,
      detail: { viewport }, decision: "allowed", createdAt: now()
    });
    return { ok: true, session };
  }

  async function loadSession(sessionId) {
    const session = await repository.getSession(String(sessionId || ""));
    if (!session) return { ok: false, status: 404, code: "browser_session_unknown" };
    if (session.state !== "open") return { ok: false, status: 409, code: "browser_session_closed" };
    return { ok: true, session };
  }

  async function navigate({ sessionId, clientId, url }) {
    const ready = readiness();
    if (!ready.ok) return ready;
    if (!adapter) return { ok: false, status: 503, code: "browser_engine_unavailable" };
    const loaded = await loadSession(sessionId);
    if (!loaded.ok) return loaded;
    const actingClient = clientId || loaded.session.clientId;
    const target = checkTarget(url, loaded.session.policy.allowlist);
    if (!target.ok) {
      await repository.recordAction({
        id: id("bra"), sessionId: loaded.session.id, clientId: actingClient, kind: "navigate", target: String(url || "").slice(0, 300),
        detail: {}, decision: "refused", error: target.code, createdAt: now()
      });
      return { ok: false, status: 403, code: target.code, host: target.host || null };
    }
    const result = await adapter.goto({ sessionId: loaded.session.id, url: target.url });
    await repository.touchSession(loaded.session.id, now());
    const action = await repository.recordAction({
      id: id("bra"), sessionId: loaded.session.id, clientId: actingClient, kind: "navigate", target: target.url,
      detail: { host: target.host }, decision: result?.ok ? "allowed" : "failed", error: result?.ok ? null : result?.code || "browser_navigation_failed", createdAt: now()
    });
    if (!result?.ok) return { ok: false, status: 502, code: result?.code || "browser_navigation_failed" };
    return { ok: true, actionId: action.id, observation: redactObservation(result.observation || {}) };
  }

  async function act({ sessionId, clientId, kind, selector = null, text = null, y = null, consequential = false, by = "ax" }) {
    const ready = readiness();
    if (!ready.ok) return ready;
    if (!adapter) return { ok: false, status: 503, code: "browser_engine_unavailable" };
    const loaded = await loadSession(sessionId);
    if (!loaded.ok) return loaded;
    const detail = { selector, text, y, consequential };
    // A read-only session does not refuse consequential actions outright: it parks them, because the
    // owner may still approve this exact one. Nothing outside the classified list is ever executed.
    const classified = classifyAction(kind, detail);
    if (!classified.ok) return { ok: false, status: 400, code: classified.code };
    const actingClient = clientId || loaded.session.clientId;
    const actionId = id("bra");
    const targetForRecord = selector ? String(selector).slice(0, 300) : null;
    if (classified.requiresApproval) {
      const statement = describeTarget(actionId, kind, loaded.session.policy.allowlist[0] || "");
      await repository.recordAction({
        id: actionId, sessionId: loaded.session.id, clientId: actingClient, kind, target: targetForRecord, detail,
        decision: "pending_approval", approvalStatement: statement, createdAt: now()
      });
      return {
        ok: true,
        parked: true,
        requiresApproval: true,
        approvalId: actionId,
        reason: classified.reason,
        statement,
        by,
        note: "Nothing was sent, submitted or purchased. The owner must approve this exact action with a signed attestation."
      };
    }
    const result = await adapter.act({ sessionId: loaded.session.id, action: { kind, selector, text, y } });
    await repository.touchSession(loaded.session.id, now());
    const action = await repository.recordAction({
      id: actionId, sessionId: loaded.session.id, clientId: actingClient, kind, target: targetForRecord, detail,
      decision: result?.ok ? "allowed" : "failed", error: result?.ok ? null : result?.code || "browser_action_failed", createdAt: now()
    });
    if (!result?.ok) return { ok: false, status: 502, code: result?.code || "browser_action_failed" };
    return { ok: true, actionId: action.id, observation: redactObservation(result.observation || {}) };
  }

  async function approveAction({ approvalId, attestation, by = "owner", verifier = null, sessionId = null }) {
    const ready = readiness();
    if (!ready.ok) return ready;
    if (!adapter) return { ok: false, status: 503, code: "browser_engine_unavailable" };
    if (!verifier) return { ok: false, status: 503, code: "owner_attestation_unavailable" };
    const action = await repository.getAction(String(approvalId || ""));
    if (!action) return { ok: false, status: 404, code: "browser_approval_unknown" };
    if (sessionId && action.sessionId !== sessionId) return { ok: false, status: 404, code: "browser_approval_unknown" };
    if (action.decision !== "pending_approval") return { ok: false, status: 409, code: "browser_approval_not_pending" };
    const verified = verifier.verify(
      {
        operation: "browser.action",
        project: "habitat",
        key: action.id,
        kind: "browser",
        statement: action.approvalStatement,
        tags: [],
        confidence: null
      },
      attestation
    );
    if (!verified.ok) return { ok: false, status: 403, code: verified.code || "owner_attestation_invalid" };
    // A signature is not a lock. Claim the durable pending row before any external browser action so two
    // different valid signatures cannot race through the read/check/act sequence.
    if (typeof repository.claimAction !== "function") {
      return { ok: false, status: 503, code: "browser_approval_claim_unavailable" };
    }
    let claimed;
    try {
      claimed = await repository.claimAction(action.id, { claimedAt: now() });
    } catch {
      return { ok: false, status: 503, code: "browser_approval_claim_unavailable" };
    }
    if (!claimed?.ok) {
      return { ok: false, status: 409, code: claimed?.code || "browser_approval_not_pending" };
    }
    const loaded = await loadSession(action.sessionId);
    if (!loaded.ok) {
      await repository.decideAction(action.id, { decision: "failed", decidedAt: now(), error: loaded.code });
      return loaded;
    }
    const result = await adapter.act({ sessionId: action.sessionId, action: { kind: action.kind, selector: action.detail.selector, text: action.detail.text, y: action.detail.y } });
    let finalized;
    try {
      finalized = await repository.decideAction(action.id, {
        decision: result?.ok ? "approved" : "failed",
        decidedAt: now(),
        error: result?.ok ? null : result?.code || "browser_action_failed"
      });
    } catch {
      return { ok: false, status: 503, code: "browser_action_outcome_unrecorded", outcome: "uncertain", retryable: false };
    }
    if (!finalized?.ok) {
      return { ok: false, status: 503, code: "browser_action_outcome_unrecorded", outcome: "uncertain", retryable: false };
    }
    await repository.touchSession(action.sessionId, now());
    if (!result?.ok) return { ok: false, status: 502, code: result?.code || "browser_action_failed" };
    return { ok: true, approvalId: action.id, by, executed: true, observation: redactObservation(result.observation || {}) };
  }

  async function capture({ sessionId, clientId, kind = "screenshot" }) {
    const ready = readiness();
    if (!ready.ok) return ready;
    if (!adapter) return { ok: false, status: 503, code: "browser_engine_unavailable" };
    const loaded = await loadSession(sessionId);
    if (!loaded.ok) return loaded;
    const captured = kind === "snapshot"
      ? await adapter.snapshot({ sessionId: loaded.session.id })
      : await adapter.screenshot({ sessionId: loaded.session.id });
    if (!captured?.ok) return { ok: false, status: 502, code: captured?.code || "browser_capture_failed" };
    const summary = redactObservation(captured.summary || captured.observation || {});
    const record = {
      id: id("brc"),
      sessionId: loaded.session.id,
      kind,
      mime: captured.mime || (kind === "screenshot" ? "image/png" : null),
      dataBase64: captured.data ? Buffer.from(captured.data).toString("base64") : null,
      summary,
      createdAt: now()
    };
    await repository.saveCapture(record);
    await repository.touchSession(loaded.session.id, now());
    await repository.recordAction({
      id: id("bra"), sessionId: loaded.session.id, clientId: clientId || loaded.session.clientId, kind: kind === "snapshot" ? "snapshot" : "screenshot",
      target: summary.url || null, detail: { captureId: record.id }, decision: "allowed", createdAt: now()
    });
    return {
      ok: true,
      capture: { id: record.id, kind: record.kind, mime: record.mime, bytes: record.dataBase64 ? Buffer.from(record.dataBase64, "base64").length : 0, createdAt: record.createdAt },
      summary
    };
  }

  async function getCapture({ captureId }) {
    const ready = readiness();
    if (!ready.ok) return ready;
    const capture = await repository.getCapture(String(captureId || ""));
    if (!capture) return { ok: false, status: 404, code: "browser_capture_unknown" };
    return { ok: true, capture };
  }

  async function history({ sessionId = null, clientId = null, limit = 50 } = {}) {
    if (!enabled) return { enabled: false, actions: [] };
    if (!repository) return { enabled: true, actions: [], code: "browser_storage_unavailable" };
    const actions = await repository.listActions({ sessionId, clientId, limit });
    return {
      enabled: true,
      actions: actions.map(item => ({
        id: item.id,
        sessionId: item.sessionId,
        kind: item.kind,
        target: item.target,
        decision: item.decision,
        createdAt: item.createdAt,
        decidedAt: item.decidedAt,
        error: item.error
      }))
    };
  }

  async function closeSession({ sessionId, clientId }) {
    const ready = readiness();
    if (!ready.ok) return ready;
    const session = await repository.getSession(String(sessionId || ""));
    if (!session) return { ok: false, status: 404, code: "browser_session_unknown" };
    if (session.state !== "open") return { ok: true, session, alreadyClosed: true };
    if (adapter) await adapter.close({ sessionId: session.id }).catch(error => log.warn?.("AX_BROWSER_CLOSE_FAILED", String(error?.message || error).slice(0, 120)));
    await repository.closeSession(session.id, now());
    await repository.recordAction({
      id: id("bra"), sessionId: session.id, clientId: clientId || session.clientId, kind: "close",
      target: null, detail: {}, decision: "allowed", createdAt: now()
    });
    return { ok: true, session: { ...session, state: "closed" } };
  }

  /** The Shared Vision projection: what a session saw, never how to authenticate as it. */
  async function observations({ sessionId = null, limit = 20 } = {}) {
    if (!enabled || !repository) return { available: false, enabled: Boolean(enabled), sessions: [], captures: [] };
    const sessions = await repository.listSessions({ limit });
    const chosen = sessionId ? sessions.filter(item => item.id === sessionId) : sessions;
    const captures = await repository.listCaptures({ sessionId: sessionId || null, limit });
    const actions = await repository.listActions({ sessionId: sessionId || null, limit });
    return {
      available: true,
      enabled: true,
      engine: adapter ? "playwright" : "absent",
      readOnlyByDefault: true,
      sessions: chosen.map(item => ({
        id: item.id,
        viewport: item.viewport,
        state: item.state,
        createdAt: item.createdAt,
        lastUsedAt: item.lastUsedAt,
        allowlist: item.policy.allowlist
      })),
      captures: captures.map(item => ({ id: item.id, sessionId: item.sessionId, kind: item.kind, bytes: item.bytes, url: item.summary.url || null, createdAt: item.createdAt })),
      history: actions.slice(0, limit).map(item => ({ kind: item.kind, target: item.target, decision: item.decision, createdAt: item.createdAt }))
    };
  }

  return Object.freeze({
    enabled,
    status, createSession, navigate, act, approveAction, capture, getCapture, history, closeSession, observations
  });
}
