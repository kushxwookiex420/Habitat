import test from "node:test";
import assert from "node:assert/strict";
import {
  createFreeModelProvider,
  FREE_MODEL_PROVIDER_ID,
  FREE_MODEL_DEFAULT,
  FREE_MODEL_MAX_TOKENS,
  FREE_MODEL_MAX_PROMPT_CHARS
} from "../ax-provider-free-model.mjs";
import { isApprovedFreeModel, FREE_OPENROUTER_MODELS } from "../ax-providers.mjs";
import { createAgentProviderGateway } from "../ax-agent-provider.mjs";

const API_KEY = "sk-or-v1-test-key-that-must-never-leak";
const SILENT = { warn() {}, error() {}, info() {} };

function completed({ content = "bounded free-model answer", total = 24 } = {}) {
  return {
    ok: true,
    status: 200,
    async json() {
      return {
        choices: [{ message: { role: "assistant", content } }],
        usage: { prompt_tokens: 8, completion_tokens: 16, total_tokens: total }
      };
    }
  };
}

function recordingFetch(handler = () => completed()) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(String(init?.body || "{}")) });
    return handler(url, init, calls.length);
  };
  fn.calls = calls;
  return fn;
}

function provider(options = {}) {
  return createFreeModelProvider({ apiKey: API_KEY, fetchImpl: recordingFetch(), ...options });
}

/**
 * In-memory implementation of the provider-execution contract, mirroring
 * `d1-provider-execution-repository.mjs`. Test-only; the deployment path is D1.
 */
function createMemoryExecutionStore() {
  const rows = new Map();
  const clone = row => (row ? { ...row, result: row.result ? { summary: row.result.summary, artifacts: [...row.result.artifacts] } : null } : null);
  return {
    durable: true,
    adapter: "memory",
    async verifySchema() {
      return { ok: true, missing: [] };
    },
    async counts() {
      return { total: rows.size, verified: [...rows.values()].filter(row => row.verified).length };
    },
    async get(executionId) {
      return clone(rows.get(String(executionId || "")) || null);
    },
    async claim({ executionId, providerId, taskId, idempotencyKey, attempt = 0, intent, at }) {
      if (rows.has(executionId)) return { ok: true, created: false, record: clone(rows.get(executionId)) };
      rows.set(executionId, {
        executionId, providerId, taskId, idempotencyKey, attempt, intentDigest: intent,
        state: "dispatching", providerExecutionId: null, failureCode: null, result: null,
        verified: false, verifierId: null, submittedAt: at, updatedAt: at
      });
      return { ok: true, created: true, record: clone(rows.get(executionId)) };
    },
    async bind({ executionId, providerExecutionId, state, at }) {
      const row = rows.get(executionId);
      if (!row || row.state !== "dispatching") return { ok: false };
      Object.assign(row, { state, providerExecutionId, updatedAt: at });
      return { ok: true };
    },
    async saveState({ executionId, state, failureCode = null, at }) {
      const row = rows.get(executionId);
      if (!row || row.state === "succeeded" || row.state === "failed" || row.state === "cancelled" || row.state === "timeout") return { ok: false };
      Object.assign(row, { state, failureCode, updatedAt: at });
      return { ok: true };
    },
    async markFailed({ executionId, failureCode = "provider_failed", at }) {
      const row = rows.get(executionId);
      if (!row) return { ok: false };
      Object.assign(row, { state: "failed", failureCode, updatedAt: at });
      return { ok: true };
    },
    async saveResult({ executionId, summary = null, artifacts = [], at }) {
      const row = rows.get(executionId);
      if (!row) return { ok: false };
      row.result = { summary, artifacts: Array.isArray(artifacts) ? [...artifacts] : [] };
      row.updatedAt = at;
      return { ok: true };
    },
    async saveVerification({ executionId, verified = false, verifierId = null, at }) {
      const row = rows.get(executionId);
      if (!row) return { ok: false };
      Object.assign(row, { verified: verified === true, verifierId, updatedAt: at });
      return { ok: true };
    },
    async countActive({ providerId = null } = {}) {
      return [...rows.values()].filter(row => !["succeeded", "failed", "cancelled", "timeout"].includes(row.state) && (!providerId || row.providerId === providerId)).length;
    },
    async listForTask({ taskId, limit = 200 } = {}) {
      return [...rows.values()].filter(row => row.taskId === taskId).slice(0, limit).map(clone);
    }
  };
}

function acceptingVerifier() {
  return {
    async verify({ task, executionId }) {
      return {
        verified: true,
        durable: true,
        taskId: task?.id,
        executionId,
        verifierId: "verifier:free-model-independent",
        reason: "re-derived the recorded output"
      };
    }
  };
}

function refusingVerifier(reason = "the provider text was not independently re-derived as a durable artifact") {
  return { async verify({ task, executionId }) { return { verified: false, durable: true, taskId: task?.id, executionId, verifierId: "verifier:free-model-independent", reason }; } };
}

const SUBMIT = {
  provider: FREE_MODEL_PROVIDER_ID,
  taskId: "task_free_1",
  idempotencyKey: "command:task_free_1:attempt:0",
  scope: ["research"],
  task: { prompt: "Summarize the staging status in three lines." }
};

function gatewayFor({ store, adapter, verifier, executionEnabled = true }) {
  return createAgentProviderGateway({
    providers: [adapter],
    verifier,
    executionStore: store,
    executionEnabled,
    maxRetries: 0,
    now: () => new Date().toISOString()
  });
}

// A. configuration and refusal ---------------------------------------------------------------

test("A: a missing credential leaves the provider unconfigured and never calls the network", async () => {
  const fetchImpl = recordingFetch();
  const adapter = createFreeModelProvider({ fetchImpl });
  assert.equal(adapter.configured, false);
  assert.ok(adapter.missing.includes("OPENROUTER_API_KEY"));

  const submitted = await adapter.submit({ task: SUBMIT.task, executionId: "exec_1" });
  assert.equal(submitted.ok, false);
  assert.equal(submitted.code, "not_configured");
  assert.equal(fetchImpl.calls.length, 0);

  const health = await adapter.health();
  assert.equal(health.configured, false);
  assert.equal(health.model, null);
  assert.equal(JSON.stringify(health).includes(API_KEY), false);
});

test("A: a configured free adapter keeps the credential out of health and its own shape", async () => {
  const adapter = provider();
  assert.equal(adapter.configured, true);
  assert.deepEqual(adapter.missing, []);
  const health = await adapter.health();
  assert.equal(health.configured, true);
  assert.equal(health.transport, "openrouter-chat-completions");
  assert.equal(JSON.stringify(health).includes(API_KEY), false);
  assert.equal(JSON.stringify(adapter).includes(API_KEY), false);
  assert.deepEqual(health.limits, { maxTasks: 1, maxPromptChars: FREE_MODEL_MAX_PROMPT_CHARS, maxTokens: FREE_MODEL_MAX_TOKENS, timeoutMs: 60_000 });
});

// B. free-model selection --------------------------------------------------------------------

test("B: the default model is the free router and is on the explicit allowlist", async () => {
  assert.equal(FREE_MODEL_DEFAULT, "openrouter/free");
  assert.equal(isApprovedFreeModel(FREE_MODEL_DEFAULT), true);
  assert.ok(FREE_OPENROUTER_MODELS.includes(FREE_MODEL_DEFAULT));
  const health = await provider().health();
  assert.equal(health.model, "openrouter/free");
  assert.equal(health.modelApproved, true);
});

// C. paid-model refusal ----------------------------------------------------------------------

test("C: a paid or unlisted model is refused before any request is built", async () => {
  for (const model of ["openai/gpt-5", "anthropic/claude-opus-4", "openrouter/auto"]) {
    const fetchImpl = recordingFetch();
    const adapter = createFreeModelProvider({ apiKey: API_KEY, model, fetchImpl });
    assert.equal(adapter.configured, false, model + " must not configure the provider");
    assert.match(adapter.refusal, /No request was sent/);
    const submitted = await adapter.submit({ task: SUBMIT.task, executionId: "exec_paid" });
    assert.equal(submitted.code, "not_configured");
    assert.equal(fetchImpl.calls.length, 0);
  }
});

// D. request construction --------------------------------------------------------------------

test("D: exactly one bounded request is built, with no fallback array and no key in the body", async () => {
  const fetchImpl = recordingFetch();
  const adapter = createFreeModelProvider({ apiKey: API_KEY, fetchImpl });
  const submitted = await adapter.submit({ task: SUBMIT.task, executionId: "exec_req" });
  assert.equal(submitted.ok, true);
  assert.equal(submitted.state, "succeeded");
  assert.equal(fetchImpl.calls.length, 1);

  const [call] = fetchImpl.calls;
  assert.equal(call.url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.headers.authorization, "Bearer " + API_KEY);
  assert.deepEqual(call.body, {
    model: "openrouter/free",
    messages: [{ role: "user", content: SUBMIT.task.prompt }],
    max_tokens: FREE_MODEL_MAX_TOKENS,
    temperature: 0,
    stream: false
  });
  assert.equal("models" in call.body, false, "a fallback array could route to a paid model");
  assert.equal("route" in call.body, false);
  assert.equal(JSON.stringify(call.body).includes(API_KEY), false);
  assert.equal(String(call.init.body).includes(API_KEY), false);
});

test("D: an oversized, empty or NUL prompt is refused without a request", async () => {
  const fetchImpl = recordingFetch();
  const adapter = createFreeModelProvider({ apiKey: API_KEY, fetchImpl, maxPromptChars: 200 });
  for (const task of [{ prompt: "" }, { prompt: "ab" }, { prompt: "ok " + "\u0000" }, { objective: "x".repeat(201) }]) {
    const submitted = await adapter.submit({ task, executionId: "exec_bad" });
    assert.equal(submitted.ok, false);
    assert.equal(submitted.code, "prompt_invalid");
  }
  assert.equal(fetchImpl.calls.length, 0);
});

// E. timeout and typed transient failures ----------------------------------------------------

test("E: a rate limit is typed and recoverable, and the adapter never retries internally", async () => {
  const fetchImpl = recordingFetch(() => ({ ok: false, status: 429, async json() { return { error: { message: "slow down" } }; } }));
  const adapter = createFreeModelProvider({ apiKey: API_KEY, fetchImpl });
  const submitted = await adapter.submit({ task: SUBMIT.task, executionId: "exec_429" });
  assert.equal(submitted.ok, false);
  assert.equal(submitted.code, "rate_limited");
  assert.equal(submitted.recoverable, true);
  assert.equal(fetchImpl.calls.length, 1);
});

test("E: a server error, a bad credential and a malformed body each have their own code", async () => {
  const cases = [
    [{ ok: false, status: 503, async json() { return {}; } }, "provider_http_error", true],
    [{ ok: false, status: 401, async json() { return {}; } }, "provider_unauthorized", undefined],
    [{ ok: true, status: 200, async json() { return { choices: [] }; } }, "provider_response_invalid", undefined],
    [{ ok: true, status: 200, async json() { return { choices: [{ message: { content: "   " } }] }; } }, "provider_response_invalid", undefined],
    [{ ok: true, status: 200, async json() { return { choices: [{ message: { content: "x" } }], usage: { total_tokens: 999_999 } }; } }, "provider_response_invalid", undefined]
  ];
  for (const [response, code, recoverable] of cases) {
    const fetchImpl = recordingFetch(() => response);
    const adapter = createFreeModelProvider({ apiKey: API_KEY, fetchImpl });
    const submitted = await adapter.submit({ task: SUBMIT.task, executionId: "exec_case" });
    assert.equal(submitted.code, code);
    if (recoverable !== undefined) assert.equal(submitted.recoverable, recoverable);
    assert.equal(fetchImpl.calls.length, 1);
  }
});

test("E: a network failure is typed and the key is redacted from the error", async () => {
  const fetchImpl = recordingFetch(() => { throw new Error("connect ECONNREFUSED for " + API_KEY); });
  const adapter = createFreeModelProvider({ apiKey: API_KEY, fetchImpl });
  const submitted = await adapter.submit({ task: SUBMIT.task, executionId: "exec_net" });
  assert.equal(submitted.code, "provider_unreachable");
  assert.equal(JSON.stringify(submitted).includes(API_KEY), false);
  assert.match(JSON.stringify(submitted), /\[redacted\]/);
});

test("E: a request that outlives its bound is aborted once and reported as unreachable", async () => {
  const started = Date.now();
  const fetchImpl = recordingFetch((_url, init) => new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
  }));
  const adapter = createFreeModelProvider({ apiKey: API_KEY, fetchImpl, timeoutMs: 1_000 });
  const submitted = await adapter.submit({ task: SUBMIT.task, executionId: "exec_timeout" });
  assert.equal(submitted.code, "provider_unreachable");
  assert.match(submitted.detail, /timed out/);
  assert.equal(fetchImpl.calls.length, 1);
  assert.ok(Date.now() - started >= 900);
});

// F. provider submission through the real gateway --------------------------------------------

test("F: the gateway records a durable execution and does not verify it", async () => {
  const store = createMemoryExecutionStore();
  const fetchImpl = recordingFetch();
  const adapter = createFreeModelProvider({ apiKey: API_KEY, fetchImpl });
  const gateway = gatewayFor({ store, adapter, verifier: acceptingVerifier() });

  const submitted = await gateway.submit(SUBMIT);
  assert.equal(submitted.ok, true);
  assert.equal(submitted.state, "succeeded");
  assert.equal(fetchImpl.calls.length, 1);

  const durable = await store.get(submitted.executionId);
  assert.equal(durable.state, "succeeded");
  assert.equal(durable.providerId, FREE_MODEL_PROVIDER_ID);
  assert.equal(durable.taskId, SUBMIT.taskId);
  assert.equal(durable.verified, false, "a provider answer is never verification");

  const checked = await gateway.status(submitted.executionId);
  assert.equal(checked.ok, true);
  assert.equal(checked.state, "succeeded");
  assert.equal(checked.terminal, true);

  const collected = await gateway.result(submitted.executionId);
  assert.equal(collected.ok, true);
  assert.equal(collected.summary, "bounded free-model answer");
  assert.deepEqual(collected.artifacts, []);
  assert.equal(collected.verified, false);
  assert.equal(fetchImpl.calls.length, 1, "status/result must not re-run the completion");
});

// G. status and cancellation -----------------------------------------------------------------

test("G: status and cancel are typed for unknown, live and terminal executions", async () => {
  const adapter = provider();
  assert.equal((await adapter.status("exec_missing")).code, "execution_not_found");
  assert.equal((await adapter.cancel("exec_missing")).code, "execution_not_found");
  assert.equal((await adapter.result("exec_missing")).code, "execution_not_found");

  assert.equal((await adapter.submit({ task: SUBMIT.task, executionId: "exec_live" })).ok, true);
  const checked = await adapter.status("exec_live");
  assert.equal(checked.state, "succeeded");
  const cancelled = await adapter.cancel("exec_live");
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.replay, true);
  assert.equal(cancelled.state, "succeeded");
});

// H. restart reconstruction ------------------------------------------------------------------

test("H: a restarted gateway adopts the durable execution without a second provider call", async () => {
  const store = createMemoryExecutionStore();
  const firstFetch = recordingFetch();
  const first = gatewayFor({ store, adapter: createFreeModelProvider({ apiKey: API_KEY, fetchImpl: firstFetch }), verifier: acceptingVerifier() });

  const submitted = await first.submit(SUBMIT);
  assert.equal(submitted.ok, true);
  assert.equal((await first.result(submitted.executionId)).ok, true);
  assert.equal((await first.verify(submitted.executionId)).verified, true);
  assert.equal(firstFetch.calls.length, 1);

  // A replacement process: new gateway, new adapter instance (empty in-memory map), same store.
  const secondFetch = recordingFetch();
  const second = gatewayFor({ store, adapter: createFreeModelProvider({ apiKey: API_KEY, fetchImpl: secondFetch }), verifier: acceptingVerifier() });

  const replay = await second.submit(SUBMIT);
  assert.equal(replay.ok, true);
  assert.equal(replay.replay, true);
  assert.equal(replay.adopted, true);
  assert.equal(replay.executionId, submitted.executionId);
  assert.equal(secondFetch.calls.length, 0, "an adopted execution must not be dispatched again");

  const rebuilt = await second.result(submitted.executionId);
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.summary, "bounded free-model answer");
  assert.equal(rebuilt.verified, true);
  assert.equal(secondFetch.calls.length, 0);
  assert.equal((await store.counts()).total, 1);
});

test("H: an ambiguous dispatch stays ambiguous after restart and is never resent", async () => {
  const store = createMemoryExecutionStore();
  const failingBind = Object.freeze({ ...store, bind: async () => { throw new Error("bind unavailable"); } });
  const fetchImpl = recordingFetch();
  const adapter = createFreeModelProvider({ apiKey: API_KEY, fetchImpl });
  const first = gatewayFor({ store: failingBind, adapter, verifier: acceptingVerifier() });

  const submitted = await first.submit(SUBMIT);
  assert.equal(submitted.ok, false);
  assert.equal(submitted.code, "dispatch_indeterminate");
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal((await store.get(submitted.executionId)).state, "dispatching");

  const secondFetch = recordingFetch();
  const second = gatewayFor({ store, adapter: createFreeModelProvider({ apiKey: API_KEY, fetchImpl: secondFetch }), verifier: acceptingVerifier() });
  const replay = await second.submit(SUBMIT);
  assert.equal(replay.ok, true);
  assert.equal(replay.replay, true);
  assert.equal(replay.ambiguous, true);
  assert.equal(secondFetch.calls.length, 0);
  assert.equal((await store.get(submitted.executionId)).state, "dispatching");
});

// I. provider output never completes a task on its own --------------------------------------

test("I: a refused independent verification blocks task completion", async () => {
  const store = createMemoryExecutionStore();
  const gateway = gatewayFor({ store, adapter: provider(), verifier: refusingVerifier() });
  const submitted = await gateway.submit(SUBMIT);
  assert.equal(submitted.ok, true);
  assert.equal((await gateway.result(submitted.executionId)).ok, true);

  const verdict = await gateway.verify(submitted.executionId);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.verified, false);
  assert.match(verdict.reason, /not independently re-derived/);
  assert.equal((await store.get(submitted.executionId)).verified, false);

  const completion = await gateway.reconcileTask({ taskId: SUBMIT.taskId, outcome: "completed", executionId: submitted.executionId });
  assert.equal(completion.ok, false);
  assert.equal(completion.code, "execution_not_verified");
});

// J. independent verification ---------------------------------------------------------------

test("J: only a durable, matching, independent verdict marks the execution verified", async () => {
  const store = createMemoryExecutionStore();
  const gateway = gatewayFor({ store, adapter: provider(), verifier: acceptingVerifier() });
  const submitted = await gateway.submit(SUBMIT);
  await gateway.result(submitted.executionId);

  const verdict = await gateway.verify(submitted.executionId);
  assert.equal(verdict.verified, true);
  assert.equal(verdict.verifierId, "verifier:free-model-independent");
  assert.equal((await store.get(submitted.executionId)).verified, true);

  const completion = await gateway.reconcileTask({ taskId: SUBMIT.taskId, outcome: "completed", executionId: submitted.executionId });
  assert.equal(completion.ok, true);
  assert.equal(completion.verifiedExecutionId, submitted.executionId);

  // Ownership: a different task may not claim this execution.
  const mismatch = await gateway.reconcileTask({ taskId: "task_other", outcome: "completed", executionId: submitted.executionId });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, "execution_task_mismatch");
});

// K. duplicate submission and idempotency ----------------------------------------------------

test("K: a repeated idempotency key replays, a changed intent conflicts, and neither resends", async () => {
  const store = createMemoryExecutionStore();
  const fetchImpl = recordingFetch();
  const gateway = gatewayFor({ store, adapter: createFreeModelProvider({ apiKey: API_KEY, fetchImpl }), verifier: acceptingVerifier() });

  const first = await gateway.submit(SUBMIT);
  const again = await gateway.submit(SUBMIT);
  assert.equal(again.ok, true);
  assert.equal(again.replay, true);
  assert.equal(again.executionId, first.executionId);
  assert.equal(fetchImpl.calls.length, 1);

  const conflict = await gateway.submit({ ...SUBMIT, task: { prompt: "a different objective" } });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "idempotency_conflict");
  assert.equal(fetchImpl.calls.length, 1);
});

// L. no activation by default ----------------------------------------------------------------

test("L: disabled execution refuses before the adapter and leaves the fetch count at zero", async () => {
  const store = createMemoryExecutionStore();
  const fetchImpl = recordingFetch();
  const gateway = gatewayFor({
    store,
    adapter: createFreeModelProvider({ apiKey: API_KEY, fetchImpl }),
    verifier: acceptingVerifier(),
    executionEnabled: false
  });
  const submitted = await gateway.submit(SUBMIT);
  assert.equal(submitted.ok, false);
  assert.equal(submitted.code, "provider_execution_disabled");
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(gateway.snapshot().counters.providerSubmitCalls, 0);
  assert.equal(gateway.snapshot().counters.dispatchRefused, 1);
});

test("a running execution is visible and can be cancelled before it answers", async () => {
  let seenSignal = null;
  const hanging = async (_url, init) => {
    seenSignal = init.signal;
    return new Promise((resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      }, { once: true });
    });
  };
  const free = createFreeModelProvider({ apiKey: API_KEY, fetchImpl: hanging, timeoutMs: 60_000 });
  const running = free.submit({ task: { id: "t-cancel", prompt: "summarise the queue" }, executionId: "exec-cancel" });

  // The call is in flight: status must say so, and cancel must abort it.
  await new Promise(resolve => setTimeout(resolve, 20));
  const during = await free.status("exec-cancel");
  assert.equal(during.ok, true);
  assert.equal(during.state, "running");
  const cancelled = await free.cancel("exec-cancel");
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.state, "cancelled");

  const outcome = await running;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "cancelled");
  assert.equal(seenSignal?.aborted, true, "the outbound request was aborted");
  const after = await free.status("exec-cancel");
  assert.equal(after.state, "cancelled", "the late answer never overwrites the cancellation");
});

// H. research adapter, not a restart-resilient mission executor -----------------------------

test("H: the adapter declares itself research-only and not restart-resilient", async () => {
  const free = createFreeModelProvider({ apiKey: API_KEY, fetchImpl: recordingFetch() });
  assert.deepEqual(free.capabilities(), ["research"]);
  assert.equal(free.kind, "research.completion");
  assert.equal(free.restartResilient, false);
  assert.equal(free.missionExecution, false);
  const health = await free.health();
  assert.equal(health.kind, "research.completion");
  assert.equal(health.restartResilient, false);
  assert.equal(health.missionExecution, false);
});

test("H: a restart during an in-flight request cannot resume it and never resends", async () => {
  const store = createMemoryExecutionStore();
  let calls = 0;
  let answer = null;
  const hangingFetch = async () => {
    calls += 1;
    return new Promise(resolve => { answer = resolve; });
  };
  const first = gatewayFor({
    store,
    adapter: createFreeModelProvider({ apiKey: API_KEY, fetchImpl: hangingFetch, timeoutMs: 60_000 }),
    verifier: acceptingVerifier()
  });
  const pending = first.submit(SUBMIT);
  await new Promise(resolve => setTimeout(resolve, 30));
  const rows = await store.listForTask({ taskId: SUBMIT.taskId });
  assert.equal(rows.length, 1);
  const executionId = rows[0].executionId;
  assert.ok(["dispatching", "running"].includes(rows[0].state), "the request is genuinely in flight: " + rows[0].state);

  // A replacement process starts while the first process's socket is still open.
  const secondFetch = recordingFetch();
  const second = gatewayFor({
    store,
    adapter: createFreeModelProvider({ apiKey: API_KEY, fetchImpl: secondFetch }),
    verifier: acceptingVerifier()
  });
  const status = await second.status(executionId);
  assert.equal(status.ok, false);
  assert.equal(status.code, "dispatch_indeterminate", "an in-flight request is not a recoverable state");
  assert.equal(status.executionId, executionId);
  const replay = await second.submit(SUBMIT);
  assert.equal(replay.ok, true);
  assert.equal(replay.replay, true);
  assert.equal(replay.adopted, false, "nothing completed, so nothing is adopted");
  assert.equal(replay.ambiguous, true, "the record says the first attempt may still be running");
  assert.equal(secondFetch.calls.length, 0, "the replacement never sends the request again");

  // The recorded answer is what the gateway serves. It does not invent a recovered stream.
  answer({ ok: true, status: 200, async json() { return { choices: [{ message: { content: "late answer" } }] }; } });
  const late = await pending;
  assert.equal(late.ok, true);
  assert.equal(calls, 1, "exactly one upstream request for the whole sequence");
  assert.equal(secondFetch.calls.length, 0);
});

test("H: after completion, a restart serves the durable answer and makes no provider call", async () => {
  const store = createMemoryExecutionStore();
  const firstFetch = recordingFetch();
  const first = gatewayFor({ store, adapter: createFreeModelProvider({ apiKey: API_KEY, fetchImpl: firstFetch }), verifier: acceptingVerifier() });
  const submitted = await first.submit(SUBMIT);
  assert.equal(submitted.ok, true);
  assert.equal((await first.result(submitted.executionId)).ok, true);
  assert.equal(firstFetch.calls.length, 1);

  const secondFetch = recordingFetch();
  const second = gatewayFor({ store, adapter: createFreeModelProvider({ apiKey: API_KEY, fetchImpl: secondFetch }), verifier: acceptingVerifier() });
  const status = await second.status(submitted.executionId);
  assert.equal(status.ok, true);
  assert.equal(status.state, "succeeded");
  const rebuilt = await second.result(submitted.executionId);
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.summary, "bounded free-model answer");
  assert.equal(secondFetch.calls.length, 0, "restart recovery comes from the ledger, not the adapter");
});
