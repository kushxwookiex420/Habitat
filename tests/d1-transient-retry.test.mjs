import test from "node:test";
import assert from "node:assert/strict";
import {
  createRetryingD1Fetch,
  isRetryableD1Status,
  retryAfterMs
} from "../d1-transient-retry.mjs";
import { createD1TaskRepository } from "../d1-task-repository.mjs";

function response(status, headers = {}) {
  return new Response(JSON.stringify({ success: status < 400, result: [] }), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

/** Deterministic fetch fake: repeats the given statuses, then succeeds. */
function scriptedFetch(statuses, { body = { success: true, result: [] } } = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const status = statuses.length ? statuses.shift() : 200;
    if (status === 200) return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    return response(status);
  };
  return { impl, calls };
}

function recorder() {
  const waits = [];
  return {
    waits,
    sleep: async ms => { waits.push(ms); },
    random: () => 0,
    now: () => Date.parse("2026-12-10T06:00:00Z")
  };
}

test("retries a 429 once, then succeeds", async () => {
  const { impl, calls } = scriptedFetch([429, 200]);
  const r = recorder();
  const wrapped = createRetryingD1Fetch({ fetchImpl: impl, sleep: r.sleep, random: r.random, now: r.now });
  const res = await wrapped("https://d1.example/query", { method: "POST", body: "{}" });
  assert.equal(res.status, 200);
  assert.equal(calls.length, 2);
  assert.deepEqual(r.waits, [300]);
});

test("respects Retry-After in seconds and does not use the exponential delay", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) return new Response("{}", { status: 429, headers: { "retry-after": "1" } });
    return new Response("{}", { status: 200 });
  };
  const r = recorder();
  let retryEvent = null;
  const wrapped = createRetryingD1Fetch({
    fetchImpl,
    sleep: r.sleep,
    random: r.random,
    now: r.now,
    onRetry: event => { retryEvent = event; }
  });
  const res = await wrapped("https://d1.example/query");
  assert.equal(res.status, 200);
  assert.deepEqual(r.waits, [1000]);
  assert.equal(retryEvent.requestedDelayMs, 1000);
  assert.equal(calls, 2);
});

test("parses an HTTP-date Retry-After", async () => {
  const headers = new Headers({ "retry-after": "Thu, 10 Dec 2026 06:00:02 GMT" });
  assert.equal(retryAfterMs(headers, Date.parse("2026-12-10T06:00:00Z")), 2000);
  assert.equal(retryAfterMs(new Headers(), Date.now()), null);
});

test("gives up after the configured attempts and returns the 429 for the caller to fail closed", async () => {
  const { impl, calls } = scriptedFetch([429, 429, 429]);
  const r = recorder();
  const wrapped = createRetryingD1Fetch({ fetchImpl: impl, sleep: r.sleep, random: r.random, now: r.now });
  const res = await wrapped("https://d1.example/query");
  assert.equal(res.status, 429);
  assert.equal(calls.length, 3);
  assert.deepEqual(r.waits, [300, 600]);
});

test("does not retry credential or validation failures", async () => {
  for (const status of [400, 401, 403, 404]) {
    const { impl, calls } = scriptedFetch([status, 200]);
    const r = recorder();
    const wrapped = createRetryingD1Fetch({ fetchImpl: impl, sleep: r.sleep, random: r.random, now: r.now });
    const res = await wrapped("https://d1.example/query");
    assert.equal(res.status, status);
    assert.equal(calls.length, 1);
    assert.deepEqual(r.waits, []);
    assert.equal(isRetryableD1Status(status), false);
  }
});

test("a Retry-After above the wait cap stops instead of stalling startup", async () => {
  let calls = 0;
  const r = recorder();
  const wrapped = createRetryingD1Fetch({
    fetchImpl: async () => { calls += 1; return new Response("{}", { status: 429, headers: { "retry-after": "600" } }); },
    sleep: r.sleep,
    random: r.random,
    now: r.now,
    maxTotalWaitMs: 5000
  });
  const res = await wrapped("https://d1.example/query");
  assert.equal(res.status, 429);
  assert.equal(calls, 1);
  assert.deepEqual(r.waits, []);
});

test("concurrent requests keep separate retry budgets and each completes once", async () => {
  let calls = 0;
  const impl = async () => {
    calls += 1;
    // Exactly the first two requests (one per concurrent caller) are 429.
    return calls <= 2 ? response(429) : response(200);
  };
  const r = recorder();
  const wrapped = createRetryingD1Fetch({ fetchImpl: impl, sleep: r.sleep, random: r.random, now: r.now });
  const [a, b] = await Promise.all([wrapped("https://d1/a"), wrapped("https://d1/b")]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(calls, 4);
  assert.equal(r.waits.length, 2);
});

test("retry exhaustion from a repository still throws, never an empty success", async () => {
  let calls = 0;
  const always429 = async () => { calls += 1; return response(429); };
  const repo = createD1TaskRepository({
    accountId: "account",
    databaseId: "database",
    apiToken: "token",
    fetchImpl: createRetryingD1Fetch({ fetchImpl: always429, sleep: async () => {}, random: () => 0 })
  });
  await assert.rejects(() => repo.initialize(), /HTTP 429/);
  assert.equal(calls, 3);
});
