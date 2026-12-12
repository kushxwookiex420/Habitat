/**
 * OpenCode provider adapter (optional, disabled by default).
 *
 * OpenCode is a coding agent CLI. Habitat treats it as an execution provider only: it never becomes a
 * mission queue, a scheduler or a source of truth. This adapter:
 *   - is usable only when a real CLI binary and an absolute workspace directory are configured;
 *   - runs the CLI with a strict argv allowlist, `shell: false` and `cwd` pinned to the assigned
 *     workspace, so repository access is limited to that workspace;
 *   - builds the child environment from an allowlist and refuses credential-shaped variables, so
 *     production secrets cannot be inherited;
 *   - accepts artifacts only when they resolve inside the workspace;
 *   - never selects a model on its own. `model` is caller-supplied and is passed through only when
 *     given; there is no default vendor and no paid model is chosen implicitly;
 *   - never reports a task as verified. Habitat's verifier decides that.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import path from "node:path";

const ENV_ALLOWLIST = Object.freeze([
  "PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TMPDIR", "USER", "LOGNAME",
  "SHELL", "PWD", "TZ", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"
]);
const SECRET_KEY = /(token|secret|password|api[_-]?key|credential|authorization|private[_-]?key)/i;
const MODEL_PATTERN = /^[A-Za-z0-9._:/@-]{1,120}$/;

function clean(value, max = 200) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

function resolveBinary(bin) {
  const value = clean(bin, 400);
  if (!value) return null;
  if (path.isAbsolute(value)) return existsSync(value) ? value : null;
  const dirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, value);
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch { /* unreadable PATH entry */ }
  }
  return null;
}

/** Build a child environment that cannot carry a credential inherited from the parent. */
export function scrubbedEnvironment(explicit = {}) {
  const env = {};
  for (const key of ENV_ALLOWLIST) {
    if (typeof process.env[key] === "string") env[key] = process.env[key];
  }
  if (explicit && typeof explicit === "object" && !Array.isArray(explicit)) {
    for (const [key, value] of Object.entries(explicit)) {
      if (SECRET_KEY.test(key)) {
        return { ok: false, code: "env_refused", keys: [key] };
      }
      env[key] = String(value);
    }
  }
  return { ok: true, env };
}

function promptFrom(task) {
  const text = clean(task?.prompt ?? task?.objective ?? task?.description, 4000);
  if (!text || text.length < 3) return { ok: false, code: "prompt_required" };
  if (text.includes("\u0000")) return { ok: false, code: "prompt_invalid" };
  return { ok: true, text };
}

function containedArtifact(workspaceRoot, value) {
  const candidate = path.resolve(workspaceRoot, String(value));
  const root = path.resolve(workspaceRoot) + path.sep;
  return candidate.startsWith(root) ? candidate : null;
}

export function createOpenCodeProvider({
  bin = null,
  workspaceRoot = null,
  env = {},
  model = null,
  spawnImpl = nodeSpawn,
  timeoutMs = 10 * 60_000
} = {}) {
  const resolvedBin = resolveBinary(bin);
  const root = clean(workspaceRoot, 400);
  let rootOk = false;
  try {
    rootOk = Boolean(root) && path.isAbsolute(root) && statSync(root).isDirectory();
  } catch {
    rootOk = false;
  }
  const missing = [];
  if (!resolvedBin) missing.push("OpenCode CLI binary (pass bin; not on PATH)");
  if (!rootOk) missing.push("absolute workspaceRoot directory");
  const configured = missing.length === 0;
  const executions = new Map();
  const states = Object.freeze(["queued", "running", "succeeded", "failed", "cancelled"]);

  function notConfigured() {
    return { ok: false, code: "not_configured", provider: "opencode", missing: [...missing] };
  }

  function capabilities() {
    // Conservative: read, branch, edit and test only. Draft PRs and staging validation stay with
    // Habitat, and no consequential capability is ever granted to an external coding agent.
    return configured ? ["research", "branch.create", "workspace.edit", "tests.run"] : ["research"];
  }

  async function submit({ task, executionId } = {}) {
    if (!configured) return notConfigured();
    const prompt = promptFrom(task);
    if (!prompt.ok) return prompt;
    if (model !== null && !MODEL_PATTERN.test(String(model))) return { ok: false, code: "model_invalid" };
    const environment = scrubbedEnvironment(env);
    if (!environment.ok) return environment;

    const argv = ["run", "--json"];
    // Caller-supplied model only: there is no default and no vendor inference.
    if (model) argv.push("--model", String(model));
    // `--` stops option parsing, so a prompt can never add a CLI flag.
    argv.push("--", prompt.text);

    const id = clean(executionId, 160) || "opencode_" + randomUUID();
    const execution = {
      id, state: "queued", child: null, stdout: "", stderr: "", exitCode: null,
      startedAt: new Date().toISOString(), artifacts: null, summary: null, cancelled: false
    };
    executions.set(id, execution);
    try {
      const child = spawnImpl(resolvedBin, argv, {
        cwd: root,
        env: environment.env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: Math.max(1_000, Math.min(60 * 60_000, Number(timeoutMs) || 600_000))
      });
      execution.child = child;
      execution.state = "running";
      child.stdout?.on?.("data", chunk => { execution.stdout += String(chunk).slice(0, 65_536); });
      child.stderr?.on?.("data", chunk => { execution.stderr += String(chunk).slice(0, 16_384); });
      child.on?.("error", () => { execution.state = "failed"; execution.failureCode = "spawn_failed"; });
      child.on?.("close", code => {
        execution.exitCode = Number(code);
        if (execution.cancelled) execution.state = "cancelled";
        else execution.state = Number(code) === 0 ? "succeeded" : "failed";
      });
      return { ok: true, providerExecutionId: id, state: "queued" };
    } catch (error) {
      execution.state = "failed";
      execution.failureCode = "spawn_failed";
      return { ok: false, code: "spawn_failed", error: clean(error?.message, 120) };
    }
  }

  async function status(providerExecutionId) {
    if (!configured) return notConfigured();
    const execution = executions.get(String(providerExecutionId || ""));
    if (!execution) return { ok: false, code: "execution_not_found" };
    return { ok: true, state: execution.state, progress: execution.exitCode === null ? null : { exitCode: execution.exitCode } };
  }

  async function result(providerExecutionId) {
    if (!configured) return notConfigured();
    const execution = executions.get(String(providerExecutionId || ""));
    if (!execution) return { ok: false, code: "execution_not_found" };
    if (execution.state !== "succeeded") return { ok: false, code: "not_finished", state: execution.state };
    if (!execution.artifacts) {
      let parsed = null;
      const lines = execution.stdout.trim().split("\n").filter(Boolean);
      for (let index = lines.length - 1; index >= 0 && !parsed; index -= 1) {
        try { parsed = JSON.parse(lines[index]); } catch { /* not the JSON summary line */ }
      }
      const artifacts = [];
      for (const value of Array.isArray(parsed?.artifacts) ? parsed.artifacts : []) {
        const contained = containedArtifact(root, value);
        if (!contained) return { ok: false, code: "artifact_escape", artifact: clean(value, 160) };
        artifacts.push(contained);
      }
      execution.artifacts = artifacts;
      execution.summary = clean(parsed?.summary, 2000) || clean(execution.stdout, 2000) || "opencode finished";
    }
    return { ok: true, summary: execution.summary, artifacts: [...execution.artifacts] };
  }

  async function cancel(providerExecutionId) {
    if (!configured) return notConfigured();
    const execution = executions.get(String(providerExecutionId || ""));
    if (!execution) return { ok: false, code: "execution_not_found" };
    if (["succeeded", "failed", "cancelled"].includes(execution.state)) {
      return { ok: true, replay: true, state: execution.state };
    }
    execution.cancelled = true;
    try {
      execution.child?.kill?.("SIGTERM");
    } catch { /* the process may have exited between the check and the signal */ }
    execution.state = "cancelled";
    return { ok: true, state: "cancelled" };
  }

  async function health() {
    return { ok: configured, configured, missing: [...missing], bin: resolvedBin, workspaceRoot: rootOk ? root : null };
  }

  return Object.freeze({
    id: "opencode",
    description: "OpenCode coding-agent CLI, sandboxed to one workspace",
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
