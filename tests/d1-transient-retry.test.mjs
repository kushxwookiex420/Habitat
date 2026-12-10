import test from "node:test";
import assert from "node:assert/strict";
import {
  createRetryingD1Fetch,
  isRetryableD1Status,
  retryAfterMs
} from "../d1-transient-retry.mjs";
import { createD1TaskRepository } from "../d1-task-repository.mjs";
import { createD1DispatchLeaseRepository } from "../d1-dispatch-lease-repository.mjs";
import { createD1ContentJobRepository } from "../d1-content-job-repository.mjs";
import { createD1SecretVault } from "../d1-secret-vault.mjs";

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

for (const seconds of [3, 4]) {
  test(`Retry-After ${seconds}s is used unchanged, even above the local backoff cap`, async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls === 1) return new Response("{}", { status: 429, headers: { "retry-after": String(seconds) } });
      return new Response("{}", { status: 200 });
    };
    const r = recorder();
    let event = null;
    const wrapped = createRetryingD1Fetch({
      fetchImpl,
      sleep: r.sleep,
      random: r.random,
      now: r.now,
      onRetry: value => { event = value; }
    });
    const res = await wrapped("https://d1.example/query");
    assert.equal(res.status, 200);
    assert.deepEqual(r.waits, [seconds * 1000]);
    assert.equal(event.requestedDelayMs, seconds * 1000);
  });
}

test("an HTTP-date beyond the local backoff cap is used unchanged", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) return new Response("{}", { status: 429, headers: { "retry-after": "Thu, 10 Dec 2026 06:00:03 GMT" } });
    return new Response("{}", { status: 200 });
  };
  const r = recorder();
  const wrapped = createRetryingD1Fetch({ fetchImpl, sleep: r.sleep, random: r.random, now: r.now });
  const res = await wrapped("https://d1.example/query");
  assert.equal(res.status, 200);
  // 3 s: above maxDelayMs (2 s), below maxTotalWaitMs (5 s). It must not be shortened.
  assert.deepEqual(r.waits, [3000]);
});

test("a Retry-After exactly at the total wait cap is honoured", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) return new Response("{}", { status: 429, headers: { "retry-after": "5" } });
    return new Response("{}", { status: 200 });
  };
  const r = recorder();
  const wrapped = createRetryingD1Fetch({ fetchImpl, sleep: r.sleep, random: r.random, now: r.now });
  const res = await wrapped("https://d1.example/query");
  assert.equal(res.status, 200);
  assert.deepEqual(r.waits, [5000]);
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

test("a second Retry-After that would exceed the cumulative cap returns the second 429 immediately", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response("{}", { status: 429, headers: { "retry-after": "3" } });
  };
  const r = recorder();
  const wrapped = createRetryingD1Fetch({ fetchImpl, sleep: r.sleep, random: r.random, now: r.now });
  const res = await wrapped("https://d1.example/query");
  assert.equal(res.status, 429);
  assert.equal(calls, 2);
  assert.deepEqual(r.waits, [3000]);
  assert.equal(r.waits.reduce((sum, ms) => sum + ms, 0) <= 5000, true);
});

test("an invalid Retry-After falls back to bounded local backoff", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) return new Response("{}", { status: 429, headers: { "retry-after": "soon" } });
    return new Response("{}", { status: 200 });
  };
  const r = recorder();
  const wrapped = createRetryingD1Fetch({ fetchImpl, sleep: r.sleep, random: r.random, now: r.now });
  const res = await wrapped("https://d1.example/query");
  assert.equal(res.status, 200);
  assert.deepEqual(r.waits, [300]);
});

test("seal during an in-flight request returns that 429 unchanged, with one request", async () => {
  let calls = 0;
  let resolveFetch;
  const fetchImpl = () => {
    calls += 1;
    return new Promise(resolve => { resolveFetch = resolve; });
  };
  const wrapped = createRetryingD1Fetch({ fetchImpl, sleep: async () => {}, random: () => 0, now: () => 0 });
  const pending = wrapped("https://d1.example/query");
  wrapped.seal();
  resolveFetch(new Response("{}", { status: 429 }));
  const res = await pending;
  assert.equal(res.status, 429);
  assert.equal(calls, 1);
});

test("seal during the retry sleep stops the next attempt", async () => {
  let calls = 0;
  let resolveSleep;
  const fetchImpl = async () => { calls += 1; return new Response("{}", { status: 429 }); };
  const wrapped = createRetryingD1Fetch({
    fetchImpl,
    sleep: () => new Promise(resolve => { resolveSleep = resolve; }),
    random: () => 0,
    now: () => 0
  });
  const pending = wrapped("https://d1.example/query");
  while (!resolveSleep) await new Promise(resolve => setTimeout(resolve, 0));
  wrapped.seal();
  resolveSleep();
  const res = await pending;
  assert.equal(res.status, 429);
  assert.equal(calls, 1);
});

test("sealing stops retries: a 500 after seal makes exactly one request", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return new Response("{}", { status: 500 }); };
  const wrapped = createRetryingD1Fetch({ fetchImpl, sleep: async () => {}, random: () => 0, now: () => 0 });
  wrapped.seal();
  assert.equal(wrapped.isSealed(), true);
  const res = await wrapped("https://d1.example/query");
  assert.equal(res.status, 500);
  assert.equal(calls, 1);
});

test("a sealed startup wrapper retained by a runtime repository never retries a write", async () => {
  let calls = 0;
  let failAfterInit = false;
  const fetchImpl = async () => {
    calls += 1;
    if (failAfterInit) return response(503);
    return new Response(JSON.stringify({ success: true, result: [{ results: [] }] }), { status: 200 });
  };
  const startupFetch = createRetryingD1Fetch({ fetchImpl, sleep: async () => {}, random: () => 0, now: () => 0 });
  const repo = createD1TaskRepository({ accountId: "a", databaseId: "d", apiToken: "t", fetchImpl: startupFetch });
  await repo.initialize();
  const afterInit = calls;
  startupFetch.seal();
  failAfterInit = true;
  await assert.rejects(() => repo.create({ id: "task-1", status: "queued", updatedAt: "2026-12-10T00:00:00Z" }), /HTTP 503/);
  assert.equal(calls, afterInit + 1, "runtime write must make one request, not a retry");
});

test("a Retry-After above the total wait cap stops instead of stalling startup", async () => {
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

test("startup initializers share one retrying fetch: a 429 on the first probe does not abort the chain", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) return response(429);
    return new Response(JSON.stringify({ success: true, result: [{ results: [] }] }), { status: 200 });
  };
  const r = recorder();
  const startupFetch = createRetryingD1Fetch({ fetchImpl, sleep: r.sleep, random: r.random, now: r.now });
  const credentials = { accountId: "account", databaseId: "database", apiToken: "token", fetchImpl: startupFetch };

  const tasks = createD1TaskRepository(credentials);
  const leases = createD1DispatchLeaseRepository(credentials);
  const content = createD1ContentJobRepository(credentials);
  const vault = createD1SecretVault({ ...credentials, encryptionKey: "a".repeat(64) });

  await tasks.initialize();
  await leases.initialize();
  await tasks.list({ limit: 10 });
  await content.initialize();
  await vault.initialize();

  // 8 statements + exactly one retry for the first 429.
  assert.equal(calls, 9);
  assert.deepEqual(r.waits, [300]);
});

test("retry exhaustion from a repository still throws, never an empty success", async () => {
  let calls = 0;
  const always429 = async () => { calls += 1; return response(429); };
  const repo = createD1TaskRepository({
    accountId: "account",
    databaseId: "database",
    apiToken: "token",
    fetchImpl: createRetryingD1Fetch({ fetchImpl: always429, sleep: async () => {}, random: () => 0, now: () => 0 })
  });
  await assert.rejects(() => repo.initialize(), /HTTP 429/);
  assert.equal(calls, 3);
});
