#!/usr/bin/env node
/**
 * Staging acceptance for the /content guard. Read-only: it never creates a job, renders, or publishes.
 *
 * It runs where the owner credential lives (GitHub Actions), so the plaintext token is only ever read
 * from the environment and sent as a request header — never printed, never written to the report.
 *
 * Checks
 *   1. every protected route rejects an anonymous request (401, never 200/5xx)
 *   2. a wrong credential is rejected (401)
 *   3. the owner credential is accepted on a read route (200)
 *   4. the autonomous scheduler route still refuses a content token (401/403, never 200)
 *   5. the TikTok OAuth entry point is not behind the content guard (not 401)
 */

const PROTECTED = [
  ["GET", "/content/workers"],
  ["GET", "/content/jobs"],
  ["GET", "/content/jobs/probe-missing"],
  ["GET", "/content/jobs/probe-missing/artifact"],
  ["POST", "/content/jobs"],
  ["POST", "/content/jobs/probe-missing/research"],
  ["POST", "/content/jobs/probe-missing/script"],
  ["POST", "/content/jobs/probe-missing/render-plan"],
  ["POST", "/content/jobs/probe-missing/edit"],
  ["POST", "/content/jobs/probe-missing/render"],
  ["POST", "/content/jobs/probe-missing/render-loop"],
  ["POST", "/content/jobs/probe-missing/ax-review"],
  ["POST", "/content/jobs/probe-missing/quality-gate"],
  ["POST", "/content/jobs/probe-missing/approve-publish"],
  ["POST", "/content/jobs/probe-missing/publish"],
  ["POST", "/content/jobs/probe-missing/upload-to-inbox"],
  ["POST", "/content/jobs/probe-missing/publish-result"],
  ["POST", "/content/jobs/probe-missing/analytics"],
  ["POST", "/content/jobs/probe-missing/run-next"],
  ["GET", "/content/publisher/status"],
  ["POST", "/content/publisher/creator-info"],
  ["POST", "/content/jobs/probe-missing/publish-status"]
];

export const PROTECTED_ROUTES = Object.freeze(PROTECTED.map(([method, path]) => ({ method, path })));

export async function runContentAuthProbe({ baseUrl, token, fetchImpl = fetch, headers = {} } = {}) {
  const base = String(baseUrl || "").replace(/\/+$/, "");
  if (!base) return { ok: false, code: "base_url_required", checks: [] };
  if (!token) return { ok: false, code: "token_required", checks: [] };

  const checks = [];
  const record = (name, pass, detail) => checks.push({ name, pass, detail });

  for (const route of PROTECTED_ROUTES) {
    const response = await fetchImpl(base + route.path, {
      method: route.method,
      headers: { "content-type": "application/json", ...headers },
      body: route.method === "POST" ? "{}" : undefined
    });
    // A missing job must not turn into a 404 before the guard runs: 401 is the only acceptable answer.
    record(`anonymous ${route.method} ${route.path}`, response.status === 401, `status=${response.status}`);
  }

  const wrong = await fetchImpl(base + "/content/jobs", { headers: { authorization: "Bearer not-the-owner-token" } });
  record("wrong credential rejected", wrong.status === 401, `status=${wrong.status}`);

  const authorized = await fetchImpl(base + "/content/jobs", { headers: { authorization: `Bearer ${token}` } });
  record("owner credential accepted on GET /content/jobs", authorized.status === 200, `status=${authorized.status}`);

  const scheduler = await fetchImpl(base + "/content/autonomous-run", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ objective: "probe only; must be refused" })
  });
  record("a content token cannot run the autonomous scheduler", [401, 403].includes(scheduler.status), `status=${scheduler.status}`);

  const oauth = await fetchImpl(base + "/auth/tiktok/status", { redirect: "manual" });
  record("TikTok OAuth status is not behind the content guard", oauth.status !== 401, `status=${oauth.status}`);

  const failed = checks.filter(check => !check.pass);
  return { ok: failed.length === 0, checks, failed: failed.map(check => check.name), routeCount: PROTECTED_ROUTES.length };
}

if (process.argv[1] && process.argv[1].endsWith("staging-content-auth-probe.mjs")) {
  const baseUrl = process.env.HABITAT_CONTENT_BASE_URL;
  const token = process.env.HABITAT_CONTENT_API_TOKEN;
  const result = await runContentAuthProbe({ baseUrl, token });
  // Shape-only output: no header, no token, no response body.
  console.log(JSON.stringify({ ...result, base: baseUrl ? new URL(baseUrl).origin : null, tokenProvided: Boolean(token) }, null, 2));
  process.exit(result.ok ? 0 : 1);
}
