/**
 * Preflight for the scheduled Habitat task worker.
 *
 * A scheduled run with missing or wrong configuration must fail loudly. A green skip is
 * indistinguishable from "no work was due", so it hides a broken unattended loop. This check runs
 * before any claim request: no task is touched without a token and the exact staging host.
 *
 * The token is checked for presence only. It is never printed.
 */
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

const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  const result = checkWorkerTarget({
    base: process.env.HABITAT_BASE_URL || process.env.BASE || "",
    token: process.env.HABITAT_STAGING_TASKS_TOKEN || process.env.TOKEN || ""
  });
  if (!result.ok) {
    console.error(`::error::${result.code}: ${result.message}`);
    process.exit(1);
  }
  console.log(`worker preflight ok: ${result.base}`);
}
