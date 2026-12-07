/**
 * Goose provider adapter (optional, disabled by default).
 *
 * Goose is another interchangeable executor behind the same Habitat contract. This module holds no
 * durable state: its execution map is process-local and disposable, and it is explicitly NOT a second
 * mission queue, scheduler or memory store. Task identity, idempotency, permissions and verification
 * live in the provider gateway and in Habitat's mission layer.
 *
 * Two variants share the interface:
 *   - "cli":  a local `goose run` process, pinned to one workspace with an allowlisted environment;
 *   - "http": a Goose-compatible HTTP endpoint (self-hosted or a caller-managed deployment).
 *
 * It is configured only when the selected variant has its prerequisites, performs no request or spawn
 * at construction, and never marks its own output verified.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { scrubbedEnvironment } from "./ax-provider-opencode.mjs";

function clean(value, max = 200) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

function resolveBinary(bin) {
  const value = clean(bin, 400);
  if (!value) return null;
  if (path.isAbsolute(value)) return existsSync(value) ? value : null;
  for (const dir of String(process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
    try {
      if (existsSync(path.join(dir, value))) return path.join(dir, value);
    } catch { /* unreadable PATH entry */ }
  }
  return null;
}

function loopback(hostname) {
  return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(String(hostname || "").toLowerCase());
}

function evaluateEndpoint(value) {
  const cleaned = clean(value, 400);
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol === "https:") return parsed.origin + parsed.pathname.replace(/\/$/, "");
    if (parsed.protocol === "http:" && loopback(parsed.hostname)) return parsed.origin + parsed.pathname.replace(/\/$/, "");
  } catch { /* invalid URL */ }
  return null;
}

export function createGooseProvider({
  mode = "cli",
  bin = null,
  baseUrl = null,
  apiKey = null,
  workspaceRoot = null,
  env = {},
  spawnImpl = nodeSpawn,
  fetchImpl = globalThis.fetch,
  timeoutMs = 10 * 60_000
} = {}) {
  const variant = mode === "http" ? "http" : "cli";
  const missing = [];
  let resolvedBin = null;
  let root = null;
  let endpoint = null;

  if (variant === "cli") {
    resolvedBin = resolveBinary(bin);
    root = clean(workspaceRoot, 400);
    let rootOk = false;
    try {
      rootOk = Boolean(root) && path.isAbsolute(root) && statSync(root).isDirectory();
    } catch {
      rootOk = false;
    }
    if (!resolvedBin) missing.push("Goose CLI binary (pass bin; not on PATH)");
    if (!rootOk) missing.push("absolute workspaceRoot directory");
    if (!rootOk) root = null;
  } else {
    endpoint = evaluateEndpoint(baseUrl);
    if (!endpoint) missing.push("https (or loopback http) Goose API base URL");
    if (!clean(apiKey, 400)) missing.push("Goose API key");
  }
  const configured = missing.length === 0;
  const executions = new Map();
  const states = Object.freeze(["queued", "running", "succeeded", "failed", "cancelled"]);

  function notConfigured() {
    return { ok: false, code: "not_configured", provider: "goose", missing: [...missing] };
  }

  function capabilities() {
    return configured ? ["research", "branch.create", "workspace.edit", "tests.run"] : ["research"];
  }

  async function httpRequest(pathname, { method = "GET", body = null } = {}) {
    if (typeof fetchImpl !== "function") return { ok: false, code: "fetch_unavailable" };
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), Math.max(1_000, Number(timeoutMs) || 600_000)) : null;
    try {
      const response = await fetchImpl(endpoint + pathname, {
        method,
        headers: { authorization: "Bearer " + clean(apiKey, 400), "content-type": "application/json" },
        body: body === null ? undefined : JSON.stringify(body),
        signal: controller?.signal
      });
      let payload = null;
      try { payload = await response.json(); } catch { payload = null; }
      if (!response.ok) return { ok: false, code: "provider_http_error", status: response.status };
      return { ok: true, payload };
    } catch (error) {
      return { ok: false, code: "provider_unreachable", error: clean(error?.message, 120) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function submit({ task, scope = [], executionId } = {}) {
    if (!configured) return notConfigured();
    const id = clean(executionId, 160) || "goose_" + randomUUID();
    const prompt = clean(task?.prompt ?? task?.objective ?? task?.description, 4000);
    if (!prompt || prompt.length < 3 || prompt.includes("\u0000")) return { ok: false, code: "prompt_required" };

    if (variant === "http") {
      const sent = await httpRequest("/api/tasks", {
        method: "POST",
        body: { task: { id: clean(task?.id, 200), prompt, scope }, execution_id: id }
      });
      if (!sent.ok) return sent;
      const providerExecutionId = clean(sent.payload?.id || sent.payload?.task_id, 200) || id;
      executions.set(id, { id, providerExecutionId, state: "queued", summary: null, artifacts: [] });
      return { ok: true, providerExecutionId: id, state: "queued" };
    }

    const environment = scrubbedEnvironment(env);
    if (!environment.ok) return environment;
    if (typeof spawnImpl !== "function") return { ok: false, code: "spawn_unavailable" };
    const execution = {
      id, state: "queued", child: null, stdout: "", exitCode: null, summary: null, artifacts: [], cancelled: false
    };
    executions.set(id, execution);
    try {
      const child = spawnImpl(resolvedBin, ["run", "--output-format", "json", "--", prompt], {
        cwd: root,
        env: environment.env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: Math.max(1_000, Math.min(60 * 60_000, Number(timeoutMs) || 600_000))
      });
      execution.child = child;
      execution.state = "running";
      child.stdout?.on?.("data", chunk => { execution.stdout += String(chunk).slice(0, 65_536); });
      child.on?.("error", () => { execution.state = "failed"; });
      child.on?.("close", code => {
        execution.exitCode = Number(code);
        execution.state = execution.cancelled ? "cancelled" : (Number(code) === 0 ? "succeeded" : "failed");
      });
      return { ok: true, providerExecutionId: id, state: "queued" };
    } catch (error) {
      execution.state = "failed";
      return { ok: false, code: "spawn_failed", error: clean(error?.message, 120) };
    }
  }

  async function status(providerExecutionId) {
    if (!configured) return notConfigured();
    const execution = executions.get(String(providerExecutionId || ""));
    if (!execution) return { ok: false, code: "execution_not_found" };
    if (variant === "http" && !["succeeded", "failed", "cancelled"].includes(execution.state)) {
      const polled = await httpRequest("/api/tasks/" + encodeURIComponent(execution.providerExecutionId));
      if (!polled.ok) return polled;
      const raw = String(polled.payload?.status || polled.payload?.state || "").toLowerCase();
      execution.state = raw === "completed" || raw === "done" ? "succeeded"
        : raw === "error" || raw === "failed" ? "failed"
          : raw === "cancelled" ? "cancelled"
            : raw === "running" ? "running" : "queued";
      if (execution.state === "succeeded") {
        execution.summary = clean(polled.payload?.summary, 2000);
        execution.artifacts = Array.isArray(polled.payload?.artifacts)
          ? polled.payload.artifacts.map(value => clean(value, 400)).filter(Boolean).slice(0, 100) : [];
      }
    }
    return { ok: true, state: execution.state, progress: execution.exitCode === null ? null : { exitCode: execution.exitCode } };
  }

  async function result(providerExecutionId) {
    if (!configured) return notConfigured();
    const execution = executions.get(String(providerExecutionId || ""));
    if (!execution) return { ok: false, code: "execution_not_found" };
    if (execution.state !== "succeeded") return { ok: false, code: "not_finished", state: execution.state };
    if (variant === "cli" && !execution.summary) {
      let parsed = null;
      for (const line of execution.stdout.trim().split("\n").filter(Boolean).reverse()) {
        try { parsed = JSON.parse(line); break; } catch { /* keep looking */ }
      }
      execution.summary = clean(parsed?.summary, 2000) || clean(execution.stdout, 2000) || "goose finished";
      execution.artifacts = Array.isArray(parsed?.artifacts)
        ? parsed.artifacts.map(value => clean(value, 400)).filter(Boolean).slice(0, 100) : [];
    }
    return { ok: true, summary: execution.summary, artifacts: [...(execution.artifacts || [])] };
  }

  async function cancel(providerExecutionId) {
    if (!configured) return notConfigured();
    const execution = executions.get(String(providerExecutionId || ""));
    if (!execution) return { ok: false, code: "execution_not_found" };
    if (["succeeded", "failed", "cancelled"].includes(execution.state)) {
      return { ok: true, replay: true, state: execution.state };
    }
    if (variant === "http") {
      const sent = await httpRequest("/api/tasks/" + encodeURIComponent(execution.providerExecutionId) + "/cancel", { method: "POST" });
      if (!sent.ok) return sent;
    } else {
      try { execution.child?.kill?.("SIGTERM"); } catch { /* already gone */ }
    }
    execution.cancelled = true;
    execution.state = "cancelled";
    return { ok: true, state: "cancelled" };
  }

  async function health() {
    return {
      ok: configured, configured, mode: variant, missing: [...missing],
      bin: resolvedBin, workspaceRoot: root, endpoint
    };
  }

  return Object.freeze({
    id: "goose",
    description: "Goose agent (local CLI or compatible HTTP endpoint); no durable state of its own",
    configured,
    missing,
    states,
    capabilities,
    submit,
    status,
    result,
    cancel,
    health
  });
}
