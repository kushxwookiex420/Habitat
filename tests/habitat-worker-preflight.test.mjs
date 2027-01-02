import test from "node:test";
import assert from "node:assert/strict";
import { checkWorkerTarget, probeWorkerScope, STAGING_BASE_URL } from "../scripts/habitat-worker-preflight.mjs";

const TOKEN = "axg_worker_" + "x".repeat(32);
const FIXED_NOW = "2026-12-11T00:00:00.000Z";

function response(status) {
  return { ok: status >= 200 && status < 300, status };
}

test("the target must have a token and the exact staging host", () => {
  assert.equal(checkWorkerTarget({ base: STAGING_BASE_URL, token: TOKEN }).ok, true);
  assert.equal(checkWorkerTarget({ base: "", token: TOKEN }).code, "worker_base_url_missing");
  assert.equal(checkWorkerTarget({ base: STAGING_BASE_URL, token: "" }).code, "worker_token_missing");
  assert.equal(
    checkWorkerTarget({ base: "https://habitat-1-szzd.onrender.com", token: TOKEN }).code,
    "worker_host_not_staging"
  );
});

test("a 200 from the task list proves the write scope without consuming a task", async () => {
  const calls = [];
  const result = await probeWorkerScope({
    base: STAGING_BASE_URL,
    token: TOKEN,
    nonce: () => "nonce-1",
    now: () => FIXED_NOW,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return response(200);
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.scope, "tasks:write");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, STAGING_BASE_URL + "/ax/v1/tasks");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.headers.authorization, "Bearer " + TOKEN);
  assert.equal(calls[0].init.headers["x-ax-nonce"], "nonce-1");
  assert.equal(calls[0].init.headers["x-ax-timestamp"], FIXED_NOW);
  assert.equal(calls[0].init.body, undefined);
  assert.equal(Object.hasOwn(result, "token"), false);
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
});

test("a scope or credential refusal fails closed with a typed code", async () => {
  for (const [status, code] of [
    [401, "worker_token_unauthorized"],
    [403, "worker_token_scope_missing"]
  ]) {
    const result = await probeWorkerScope({
      base: STAGING_BASE_URL,
      token: TOKEN,
      fetchImpl: async () => response(status)
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, status);
    assert.equal(result.code, code);
    assert.equal(JSON.stringify(result).includes(TOKEN), false);
  }
});

test("an unexpected status is refused, never treated as a pass", async () => {
  const result = await probeWorkerScope({
    base: STAGING_BASE_URL,
    token: TOKEN,
    fetchImpl: async () => response(500)
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "worker_scope_probe_failed");
});

test("an unreachable endpoint is refused without leaking the credential", async () => {
  const result = await probeWorkerScope({
    base: STAGING_BASE_URL,
    token: TOKEN,
    fetchImpl: async () => { throw new Error("network down: " + TOKEN); }
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "worker_scope_probe_unreachable");
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
});

test("a stalled endpoint times out and is refused", async () => {
  const result = await probeWorkerScope({
    base: STAGING_BASE_URL,
    token: TOKEN,
    timeoutMs: 5,
    fetchImpl: async (_url, init) => new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    })
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "worker_scope_probe_timeout");
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
});

test("invalid configuration is refused before any network call", async () => {
  let called = false;
  const result = await probeWorkerScope({
    base: "https://habitat-1-szzd.onrender.com",
    token: TOKEN,
    fetchImpl: async () => { called = true; return response(200); }
  });
  assert.equal(result.code, "worker_host_not_staging");
  assert.equal(called, false);
});
