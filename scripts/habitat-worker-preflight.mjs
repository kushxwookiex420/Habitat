/**
 * Preflight for the scheduled Habitat task worker.
 *
 * A scheduled run with missing or wrong configuration must fail loudly. A green skip is
 * indistinguishable from "no work was due", so it hides a broken unattended loop. This check runs
 * before any claim request: no task is touched without a token and the exact staging host.
 *
 * The token is checked for presence, then proved against a read-only task-list request. The gateway
 * declares `GET /ax/v1/tasks` with the same `tasks:write` scope as a claim (`ax-gateway.mjs:561`),
 * and its authenticate() refuses a client without that exact scope with 403. So a token that cannot
 * write fails here instead of after a partial claim. The request creates, claims and changes
 * nothing, sends no body, and neither the token nor the response is printed.
 */
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

export const STAGING_BASE_URL = "https://habitat-staging-e3ie.onrender.com";

export function checkWorkerTarget({ base = "", token = "" } = {}) {
  const normalized = String(base || "").trim().replace(/\/+$/, "");
  if (!normalized) {
    return { ok: false, code: "worker_base_url_missing", message: "HABITAT_BASE_URL is required" };
  }
  if (!String(token || "").trim()) {
    return { ok: false, code: "worker_token_missing", message: "HABITAT_STAGING_TASKS_TOKEN is required" };
  }
  if (normalized !== STAGING_BASE_URL) {
    return {
      ok: false,
      code: "worker_host_not_staging",
      message: `HABITAT_BASE_URL must be exactly ${STAGING_BASE_URL}; refusing ${normalized}`
    };
  }
  return { ok: true, base: normalized };
}

/**
 * Prove the token can reach a scope-protected task read. This is a non-consuming request: no task is
 * created, claimed, started or completed. Only the status code is used, so no task text and no
 * credential can reach the log. `GET` is exempt from the gateway nonce window, so the nonce headers
 * are harmless but are not what grants access; the bearer scope is.
 */
export async function probeWorkerScope({
  base = "",
  token = "",
  fetchImpl = globalThis.fetch,
  nonce = randomUUID,
  now = () => new Date().toISOString(),
  timeoutMs = 10_000
} = {}) {
  const target = checkWorkerTarget({ base, token });
  if (!target.ok) return target;
  if (typeof fetchImpl !== "function") {
    return { ok: false, code: "worker_fetch_unavailable", message: "A fetch implementation is required" };
  }

  // A cold or half-open staging service must not hold the run until the job timeout. The bound is
  // short because this is one read-only preflight request, and a timeout is a refusal, not a pass.
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), Math.max(100, Number(timeoutMs) || 10_000)) : null;
  let response;
  try {
    response = await fetchImpl(target.base + "/ax/v1/tasks", {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: "Bearer " + String(token).trim(),
        "x-ax-nonce": String(nonce()),
        "x-ax-timestamp": String(now())
      },
      // Do not follow a redirect: the bearer credential must never travel to another host.
      redirect: "error",
      signal: controller?.signal
    });
  } catch {
    if (controller?.signal?.aborted) {
      return { ok: false, code: "worker_scope_probe_timeout", message: "The staging task endpoint did not answer in time" };
    }
    return { ok: false, code: "worker_scope_probe_unreachable", message: "The staging task endpoint could not be reached" };
  } finally {
    if (timer) clearTimeout(timer);
  }

  const status = Number(response?.status) || 0;
  if (status === 200) return { ok: true, base: target.base, status, scope: "tasks:write" };
  if (status === 401) return { ok: false, status, code: "worker_token_unauthorized", message: "The task endpoint rejected the token" };
  if (status === 403) return { ok: false, status, code: "worker_token_scope_missing", message: "The token does not hold the tasks:write scope" };
  return { ok: false, status, code: "worker_scope_probe_failed", message: "Unexpected status " + status + " from the task endpoint" };
}

const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  const result = await probeWorkerScope({
    base: process.env.HABITAT_BASE_URL || process.env.BASE || "",
    token: process.env.HABITAT_STAGING_TASKS_TOKEN || process.env.TOKEN || ""
  });
  if (!result.ok) {
    console.error(`::error::${result.code}: ${result.message}`);
    process.exit(1);
  }
  console.log(`worker preflight ok: ${result.base || STAGING_BASE_URL} (scope ${result.scope} proven)`);
}
