/**
 * Free-first execution provider: one bounded OpenRouter chat completion.
 *
 * This is the *execution* half, not the planner. The planner (`ax-providers.mjs`) turns an objective
 * into steps; this adapter performs one bounded piece of work and returns its text. It is deliberately
 * the smallest genuinely usable free provider that fits the existing agent gateway contract:
 *
 *   - zero-cost only: the model must be on `FREE_OPENROUTER_MODELS`; there is no paid mode, no
 *     fallback array and no "allow paid" switch. A paid identifier makes the provider unconfigured,
 *     so a key alone can never spend.
 *   - bounded: one request, a fixed output-token ceiling, a bounded prompt, a wall-clock timeout and
 *     `maxTasks: 1` concurrency. Nothing here retries; a transient failure is reported with a typed
 *     code and the gateway decides (its live default is zero retries).
 *   - no authority: the adapter cannot mark a task verified, cannot write task state and cannot reach
 *     D1. Verification stays with Habitat's injected verifier.
 *   - no credentials in output: the key is closed over, never stored on the object, never put in a
 *     body, an error, a log line or a summary.
 *
 * Honest limitation: a chat completion is not a persistent execution engine. One call either returns
 * or fails. The durable execution identity lives in the gateway's provider-execution store; if the
 * process dies after dispatch, the row stays `dispatching` and the gateway returns
 * `dispatch_indeterminate` instead of resending, so no duplicate external work can happen.
 */
import { FREE_OPENROUTER_MODELS, isApprovedFreeModel } from "./ax-providers.mjs";

export const FREE_MODEL_PROVIDER_ID = "openrouter-free";
export const FREE_MODEL_DEFAULT = "openrouter/free";
export const FREE_MODEL_BASE_URL = "https://openrouter.ai/api/v1";
export const FREE_MODEL_MAX_TOKENS = 512;
export const FREE_MODEL_MAX_PROMPT_CHARS = 4_000;
export const FREE_MODEL_TIMEOUT_MS = 60_000;

const TERMINAL = Object.freeze(["succeeded", "failed", "cancelled"]);
const PROMPT_KEYS = Object.freeze(["prompt", "objective", "description", "instruction"]);

function clean(value, max = 200) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

/** https only: a provider credential must never travel over plain http. */
function endpointOf(value) {
  try {
    const parsed = new URL(String(value || FREE_MODEL_BASE_URL));
    if (parsed.protocol !== "https:") return null;
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function boundedInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(number)));
}

function promptOf(task) {
  const source = task && typeof task === "object" ? task : {};
  for (const key of PROMPT_KEYS) {
    const value = clean(source[key], Number.MAX_SAFE_INTEGER);
    if (value) return value;
  }
  return null;
}

/** Remove the credential from any string that could be echoed back by the provider. */
function redact(value, secret) {
  if (value === null || value === undefined) return null;
  const text = String(value);
  if (!secret) return text;
  return text.split(secret).join("[redacted]");
}

/**
 * @param {object} options
 * @param {string} [options.apiKey]      OpenRouter key; required for `configured`
 * @param {string} [options.model]       must be on the free allowlist
 * @param {string} [options.baseUrl]
 * @param {Function} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxTokens]
 * @param {number} [options.maxPromptChars]
 */
/** The adapter kind the docs and tests use to tell research from mission execution. */
export const ADAPTER_KIND = "research.completion";

export function createFreeModelProvider({
  apiKey = "",
  model = FREE_MODEL_DEFAULT,
  baseUrl = FREE_MODEL_BASE_URL,
  fetchImpl = globalThis.fetch,
  timeoutMs = FREE_MODEL_TIMEOUT_MS,
  maxTokens = FREE_MODEL_MAX_TOKENS,
  maxPromptChars = FREE_MODEL_MAX_PROMPT_CHARS
} = {}) {
  const secret = String(apiKey || "").trim();
  const requestedModel = String(model || "").trim();
  const endpoint = endpointOf(baseUrl);
  const missing = [];
  if (!secret) missing.push("OPENROUTER_API_KEY");
  if (!isApprovedFreeModel(requestedModel)) {
    missing.push("free model identifier (got \"" + (requestedModel || "none") + "\")");
  }
  if (!endpoint) missing.push("https OpenRouter base URL");
  if (typeof fetchImpl !== "function") missing.push("fetch implementation");

  const configured = missing.length === 0;
  const refusal = configured
    ? null
    : "Zero-cost policy: this provider accepts only an explicit free OpenRouter model from " +
      FREE_OPENROUTER_MODELS.length + " approved identifiers, and a credential. No request was sent.";
  const limits = Object.freeze({
    maxTasks: 1,
    maxPromptChars: boundedInt(maxPromptChars, FREE_MODEL_MAX_PROMPT_CHARS, 200, 8_000),
    maxTokens: boundedInt(maxTokens, FREE_MODEL_MAX_TOKENS, 16, 4_096),
    timeoutMs: boundedInt(timeoutMs, FREE_MODEL_TIMEOUT_MS, 1_000, 5 * 60_000)
  });
  const executions = new Map();

  function notConfigured() {
    return { ok: false, code: "not_configured", provider: FREE_MODEL_PROVIDER_ID, missing: [...missing], refusal };
  }

  function failure(code, extra = {}) {
    return { ok: false, code, provider: FREE_MODEL_PROVIDER_ID, model: configured ? requestedModel : null, ...extra };
  }

  /**
   * One request, one answer. The body has no `models` array and no `route`: a fallback list is how a
   * "free" call becomes a paid one.
   */
  function buildRequest(prompt) {
    return {
      model: requestedModel,
      messages: [{ role: "user", content: prompt }],
      max_tokens: limits.maxTokens,
      temperature: 0,
      stream: false
    };
  }

  function classifyHttp(status) {
    if (status === 429) return failure("rate_limited", { status, recoverable: true });
    if (status === 401 || status === 403) return failure("provider_unauthorized", { status });
    if (status >= 500) return failure("provider_http_error", { status, recoverable: true });
    return failure("provider_http_error", { status });
  }

  async function submit({ task, executionId } = {}) {
    if (!configured) return notConfigured();
    const id = clean(executionId, 160);
    if (!id) return failure("execution_id_required");
    const prompt = promptOf(task);
    if (!prompt || prompt.length < 3 || prompt.includes("\u0000")) {
      return failure("prompt_invalid", { detail: "a prompt of 3 to " + limits.maxPromptChars + " characters is required" });
    }
    if (prompt.length > limits.maxPromptChars) {
      return failure("prompt_invalid", { detail: "prompt exceeds " + limits.maxPromptChars + " characters", limit: "maxPromptChars" });
    }

    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let timer = null;
    if (controller) {
      timer = setTimeout(() => controller.abort(), limits.timeoutMs);
    }
    // The execution is visible while it runs, so status() and cancel() mean something during the
    // call instead of only after it. Cancelling aborts the request; a cancelled entry is never
    // overwritten by the late response.
    const running = {
      id, state: "running", summary: null, artifacts: [], model: requestedModel, usage: null,
      controller, cancelled: false
    };
    executions.set(id, running);
    try {
      const response = await fetchImpl(endpoint + "/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer " + secret,
          "content-type": "application/json",
          "HTTP-Referer": "https://github.com/kushxwookiex420/Habitat",
          "X-Title": "Habitat Ax"
        },
        body: JSON.stringify(buildRequest(prompt)),
        signal: controller?.signal
      });
      const status = Number(response?.status) || 0;
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response?.ok) {
        const classified = classifyHttp(status);
        // The provider's own message is bounded and scrubbed; it never becomes an error body verbatim.
        const detail = payload?.error?.message ? redact(clean(payload.error.message, 200), secret) : null;
        return detail ? { ...classified, detail } : classified;
      }
      if (!payload || typeof payload !== "object") {
        return failure("provider_response_invalid", { status, detail: "no JSON body" });
      }
      const content = payload?.choices?.[0]?.message?.content;
      if (typeof content !== "string" || !content.trim()) {
        return failure("provider_response_invalid", { status, detail: "no completion content" });
      }
      const usage = payload?.usage && typeof payload.usage === "object" ? payload.usage : null;
      const totalTokens = Number(usage?.total_tokens);
      if (Number.isFinite(totalTokens) && totalTokens > limits.maxTokens * 2) {
        // A response that ignored the token bound is a policy breach, not a usable answer.
        return failure("provider_response_invalid", { status, detail: "usage exceeded the request bound", limit: "maxTokens" });
      }
      const summary = redact(clean(content, 4_000), secret);
      if (running.cancelled) return failure("cancelled", { detail: "the request was cancelled while in flight" });
      executions.set(id, {
        id,
        state: "succeeded",
        summary,
        artifacts: [],
        model: requestedModel,
        usage: usage
          ? {
              prompt: Number(usage.prompt_tokens) || 0,
              completion: Number(usage.completion_tokens) || 0,
              total: Number(usage.total_tokens) || 0
            }
          : null
      });
      return { ok: true, providerExecutionId: id, state: "succeeded" };
    } catch (error) {
      const aborted = error?.name === "AbortError" || /abort/i.test(String(error?.message || ""));
      if (running.cancelled) {
        return { ok: false, code: "cancelled", provider: FREE_MODEL_PROVIDER_ID, detail: "the request was cancelled" };
      }
      executions.set(id, { id, state: "failed", failureCode: aborted ? "timeout" : "provider_unreachable", summary: null, artifacts: [], model: requestedModel, usage: null });
      return failure("provider_unreachable", {
        recoverable: true,
        detail: aborted ? "request timed out after " + limits.timeoutMs + "ms" : redact(clean(error?.message, 160), secret) || "request failed"
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function status(providerExecutionId) {
    if (!configured) return notConfigured();
    const execution = executions.get(String(providerExecutionId || ""));
    if (!execution) return failure("execution_not_found", { executionId: String(providerExecutionId || "") });
    return { ok: true, state: execution.state, progress: execution.usage ? { ...execution.usage } : null };
  }

  async function result(providerExecutionId) {
    if (!configured) return notConfigured();
    const execution = executions.get(String(providerExecutionId || ""));
    if (!execution) return failure("execution_not_found", { executionId: String(providerExecutionId || "") });
    if (!TERMINAL.includes(execution.state)) return failure("not_finished", { state: execution.state });
    if (execution.state !== "succeeded") return failure("execution_" + execution.state, { state: execution.state });
    return { ok: true, summary: execution.summary, artifacts: [], model: execution.model, usage: execution.usage ? { ...execution.usage } : null };
  }

  async function cancel(providerExecutionId) {
    if (!configured) return notConfigured();
    const execution = executions.get(String(providerExecutionId || ""));
    if (!execution) return failure("execution_not_found", { executionId: String(providerExecutionId || "") });
    if (TERMINAL.includes(execution.state)) return { ok: true, replay: true, state: execution.state };
    // A running request is aborted; its late answer is ignored by the submit path.
    execution.cancelled = true;
    try { execution.controller?.abort(); } catch { /* already aborted */ }
    execution.state = "cancelled";
    return { ok: true, state: "cancelled" };
  }

  function capabilities() {
    // Research only: a single completion cannot edit a workspace, run tests or open a branch, and
    // saying otherwise would grant an external model authority it does not have.
    return ["research"];
  }

  async function health() {
    return {
      ok: configured,
      configured,
      provider: FREE_MODEL_PROVIDER_ID,
      transport: "openrouter-chat-completions",
      model: configured ? requestedModel : null,
      requestedModel,
      modelApproved: isApprovedFreeModel(requestedModel),
      allowedModels: FREE_OPENROUTER_MODELS.length,
      kind: ADAPTER_KIND,
      restartResilient: false,
      missionExecution: false,
      endpoint,
      missing: [...missing],
      refusal,
      limits: { ...limits }
    };
  }

  return Object.freeze({
    id: FREE_MODEL_PROVIDER_ID,
    // This is a research-completion adapter, not a mission execution adapter. It keeps no durable
    // state and cannot resume a request after its process exits; the gateway's ledger can report an
    // interrupted dispatch, but only the gateway can adopt a recorded answer. It cannot edit a
    // workspace, run tests or open a branch.
    kind: ADAPTER_KIND,
    restartResilient: false,
    missionExecution: false,
    description: "OpenRouter free-model completions (one bounded request, research only); no durable state of its own",
    configured,
    missing: Object.freeze([...missing]),
    refusal,
    states: Object.freeze(["queued", "running", "succeeded", "failed", "cancelled"]),
    limits,
    capabilities,
    submit,
    status,
    result,
    cancel,
    health
  });
}
