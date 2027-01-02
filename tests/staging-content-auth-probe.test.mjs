import test from "node:test";
import assert from "node:assert/strict";
import { runContentAuthProbe, PROTECTED_ROUTES } from "../scripts/staging-content-auth-probe.mjs";

const TOKEN = "probe-owner-token";

function fakeFetch(statusFor) {
  const calls = [];
  const impl = async (url, options = {}) => {
    calls.push({ url, method: options.method || "GET", headers: options.headers || {} });
    const path = new URL(url).pathname;
    return { status: statusFor(path, options) };
  };
  impl.calls = calls;
  return impl;
}

test("the probe covers all 22 content routes", () => {
  assert.equal(PROTECTED_ROUTES.length, 22);
  const paths = PROTECTED_ROUTES.map(route => route.path);
  for (const required of ["/content/jobs", "/content/workers", "/content/publisher/status", "/content/jobs/probe-missing/artifact", "/content/jobs/probe-missing/render", "/content/jobs/probe-missing/run-next"]) {
    assert.ok(paths.includes(required), `${required} must be probed`);
  }
});

test("a correctly guarded deployment passes every check", async () => {
  const fetchImpl = fakeFetch((path, options) => {
    const header = String(options.headers?.authorization || "");
    if (path === "/auth/tiktok/status") return 200;
    if (path === "/content/autonomous-run") return 401;
    if (header === `Bearer ${TOKEN}`) return 200;
    return 401;
  });
  const result = await runContentAuthProbe({ baseUrl: "https://staging.example.com/", token: TOKEN, fetchImpl });
  assert.equal(result.ok, true, JSON.stringify(result.failed));
  assert.equal(result.routeCount, 22);
  assert.ok(result.checks.length >= 25);
});

test("an unguarded route fails the probe", async () => {
  const fetchImpl = fakeFetch(path => (path === "/content/jobs" ? 200 : 401));
  const result = await runContentAuthProbe({ baseUrl: "https://staging.example.com", token: TOKEN, fetchImpl });
  assert.equal(result.ok, false);
  assert.ok(result.failed.some(name => name.includes("/content/jobs")));
});

test("the probe refuses to run without a target or a token", async () => {
  assert.equal((await runContentAuthProbe({ baseUrl: "", token: TOKEN })).code, "base_url_required");
  assert.equal((await runContentAuthProbe({ baseUrl: "https://staging.example.com", token: "" })).code, "token_required");
});

test("the probe never puts the token in its result", async () => {
  const fetchImpl = fakeFetch((path, options) => (String(options.headers?.authorization || "") === `Bearer ${TOKEN}` ? 200 : 401));
  const result = await runContentAuthProbe({ baseUrl: "https://staging.example.com", token: TOKEN, fetchImpl });
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
});
