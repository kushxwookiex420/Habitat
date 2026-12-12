/**
 * OpenHands provider adapter (optional, disabled scaffold).
 *
 * OpenHands is treated as an external execution provider behind a self-hosted API. It is never
 * Habitat's mission database, scheduler or memory. This adapter:
 *   - refuses to start unconfigured: a base URL and API key are required, and there is no default;
 *   - refuses a cloud vendor host, because the deployment this project is allowed to plan for is
 *     self-hosted. Agent Canvas must not be deployed to the 512 MB Render service;
 *   - maps dispatch, status, result and cancellation onto configurable REST paths. The paths are
 *     documented as caller-configurable and are deliberately NOT verified against a live service here;
 *   - performs no request at construction, and every method reports `not_configured` until both
 *     prerequisites exist;
 *   - never marks a result verified; Habitat's verifier does that.
 */
import { randomUUID } from "node:crypto";

const CLOUD_HOSTS = Object.freeze(["openhands.ai", "openhands.dev", "all-hands.dev", "app.all-hands.dev"]);
const DEFAULT_PATHS = Object.freeze({
  health: "/health",
  conversations: "/api/conversations",
  cancelSuffix: "/cancel"
});

function clean(value, max = 200) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

function loopback(hostname) {
  return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(String(hostname || "").toLowerCase());
}

function evaluateBaseUrl(baseUrl) {
  const value = clean(baseUrl, 400);
  if (!value) return { ok: false, missing: "self-hosted OpenHands base URL" };
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, missing: "self-hosted OpenHands base URL (not a valid URL)" };
  }
  const host = String(parsed.hostname || "").toLowerCase();
  if (CLOUD_HOSTS.some(cloud => host === cloud || host.endsWith("." + cloud))) {
    return { ok: false, refused: "refused_cloud_host", missing: "self-hosted OpenHands base URL (cloud vendor host refused)" };
  }
  if (parsed.protocol === "https:") return { ok: true, baseUrl: parsed.origin + parsed.pathname.replace(/\/$/, "") };
  if (parsed.protocol === "http:" && loopback(host)) {
    return { ok: true, baseUrl: parsed.origin + parsed.pathname.replace(/\/$/, "") };
  }
  return { ok: false, missing: "https base URL (or http on loopback)" };
}

export function createOpenHandsProvider({
  baseUrl = null,
  apiKey = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = 30_000,
  paths = {}
} = {}) {
  const evaluated = evaluateBaseUrl(baseUrl);
  const key = clean(apiKey, 400);
  const missing = [];
  if (!evaluated.ok) missing.push(evaluated.missing);
  if (!key) missing.push("OpenHands API key");
  const configured = missing.length === 0;
  const root = evaluated.ok ? evaluated.baseUrl : null;
  const endpoints = { ...DEFAULT_PATHS, ...(paths && typeof paths === "object" ? paths : {}) };
  const executions = new Map();
  const states = Object.freeze(["queued", "running", "succeeded", "failed", "cancelled"]);

  function notConfigured() {
    return {
      ok: false, code: "not_configured", provider: "openhands", missing: [...missing],
      ...(evaluated.refused ? { refusal: evaluated.refused } : {})
    };
  }

  function capabilities() {
    // Minimum permission by default: a self-hosted background agent reads and edits, nothing more.
    return configured ? ["research", "workspace.edit", "tests.run"] : ["research"];
  }

  async function request(pathname, { method = "GET", body = null } = {}) {
    if (typeof fetchImpl !== "function") return { ok: false, code: "fetch_unavailable" };
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), Math.max(1_000, Number(timeoutMs) || 30_000)) : null;
    try {
      const response = await fetchImpl(root + pathname, {
        method,
        headers: { authorization: "Bearer " + key, "content-type": "application/json" },
        body: body === null ? undefined : JSON.stringify(body),
        signal: controller?.signal
      });
      let payload = null;
      try { payload = await response.json(); } catch { payload = null; }
      if (!response.ok) {
        return { ok: false, code: "provider_http_error", status: response.status, error: clean(payload?.detail || payload?.error, 160) };
      }
      return { ok: true, payload };
    } catch (error) {
      return { ok: false, code: "provider_unreachable", error: clean(error?.message, 120) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function health() {
    if (!configured) return notConfigured();
    const probed = await request(endpoints.health);
    return { ok: probed.ok, configured, baseUrl: root, code: probed.ok ? null : probed.code };
  }

  async function submit({ task, scope = [], executionId } = {}) {
    if (!configured) return notConfigured();
    const id = clean(executionId, 160) || "openhands_" + randomUUID();
    const sent = await request(endpoints.conversations, {
      method: "POST",
      body: {
        task: {
          id: clean(task?.id, 200),
          prompt: clean(task?.prompt ?? task?.objective, 4000),
          scope
        },
        execution_id: id
      }
    });
    if (!sent.ok) return sent;
    const providerExecutionId = clean(sent.payload?.id || sent.payload?.conversation_id || sent.payload?.execution_id, 200) || id;
    executions.set(id, { id, providerExecutionId, state: "queued", artifacts: null, summary: null });
    return { ok: true, providerExecutionId: id, state: "queued" };
  }

  async function status(providerExecutionId) {
    if (!configured) return notConfigured();
    const execution = executions.get(String(providerExecutionId || ""));
    if (!execution) return { ok: false, code: "execution_not_found" };
    const polled = await request(endpoints.conversations + "/" + encodeURIComponent(execution.providerExecutionId));
    if (!polled.ok) return polled;
    const raw = String(polled.payload?.status || polled.payload?.state || "").toLowerCase();
    const mapped = raw === "done" || raw === "completed" ? "succeeded"
      : raw === "error" ? "failed"
        : raw === "cancelled" || raw === "canceled" ? "cancelled"
          : raw === "running" || raw === "working" ? "running"
            : "queued";
    execution.state = mapped;
    if (mapped === "succeeded") {
      execution.summary = clean(polled.payload?.summary, 2000);
      execution.artifacts = Array.isArray(polled.payload?.artifacts)
        ? polled.payload.artifacts.map(value => clean(value, 400)).filter(Boolean).slice(0, 100)
        : [];
    }
    return { ok: true, state: mapped, progress: polled.payload?.progress ?? null };
  }

  async function result(providerExecutionId) {
    if (!configured) return notConfigured();
    const execution = executions.get(String(providerExecutionId || ""));
    if (!execution) return { ok: false, code: "execution_not_found" };
    if (execution.state !== "succeeded") return { ok: false, code: "not_finished", state: execution.state };
    return { ok: true, summary: execution.summary, artifacts: [...(execution.artifacts || [])] };
  }

  async function cancel(providerExecutionId) {
    if (!configured) return notConfigured();
    const execution = executions.get(String(providerExecutionId || ""));
    if (!execution) return { ok: false, code: "execution_not_found" };
    if (["succeeded", "failed", "cancelled"].includes(execution.state)) {
      return { ok: true, replay: true, state: execution.state };
    }
    const sent = await request(endpoints.conversations + "/" + encodeURIComponent(execution.providerExecutionId) + endpoints.cancelSuffix, { method: "POST" });
    if (!sent.ok) return sent;
    execution.state = "cancelled";
    return { ok: true, state: "cancelled" };
  }

  return Object.freeze({
    id: "openhands",
    description: "Self-hosted OpenHands API (disabled scaffold; never Agent Canvas on Render)",
    configured,
    missing,
    ...(evaluated.refused ? { refusal: evaluated.refused } : {}),
    states,
    capabilities,
    submit,
    status,
    result,
    cancel,
    health
  });
}
