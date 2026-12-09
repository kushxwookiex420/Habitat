import assert from "node:assert/strict";
import test from "node:test";
import { createOpenHandsProvider } from "../ax-provider-openhands.mjs";

function service() {
  const calls = [];
  return {
    calls,
    async fetchImpl(url, init = {}) {
      const parsed = new URL(url);
      calls.push({ path: parsed.pathname, method: init.method || "GET" });
      if (parsed.pathname === "/api/conversations" && init.method === "POST") {
        return response(201, { id: "conversation-remote-123" });
      }
      if (parsed.pathname === "/api/conversations/conversation-remote-123" && (init.method || "GET") === "GET") {
        return response(200, {
          id: "conversation-remote-123",
          status: "completed",
          summary: "The agent produced a verified artifact candidate.",
          artifacts: ["result.md"]
        });
      }
      if (parsed.pathname === "/api/conversations/conversation-remote-123/cancel" && init.method === "POST") {
        return response(200, { ok: true });
      }
      return response(404, { error: "not_found" });
    }
  };
}

function response(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return payload; }
  };
}

test("OpenHands execution status and result survive construction of a fresh provider adapter", async () => {
  const remote = service();
  const config = {
    baseUrl: "https://openhands.internal.example",
    apiKey: "test-key",
    fetchImpl: remote.fetchImpl
  };

  const firstProcess = createOpenHandsProvider(config);
  const submitted = await firstProcess.submit({
    task: { id: "task-1", prompt: "Create a small report." },
    executionId: "exec_deterministic_1"
  });

  assert.equal(submitted.ok, true);
  assert.equal(submitted.providerExecutionId, "conversation-remote-123");

  // Simulate a process restart: the new adapter has no access to the first adapter's Map.
  const restartedProcess = createOpenHandsProvider(config);
  const status = await restartedProcess.status(submitted.providerExecutionId);
  assert.equal(status.ok, true);
  assert.equal(status.state, "succeeded");

  const result = await restartedProcess.result(submitted.providerExecutionId);
  assert.equal(result.ok, true);
  assert.equal(result.summary, "The agent produced a verified artifact candidate.");
  assert.deepEqual(result.artifacts, ["result.md"]);
  assert.deepEqual(remote.calls.map(call => call.path), [
    "/api/conversations",
    "/api/conversations/conversation-remote-123"
  ]);
});

test("OpenHands can cancel a durable remote id after a fresh adapter starts", async () => {
  const remote = service();
  const restartedProcess = createOpenHandsProvider({
    baseUrl: "https://openhands.internal.example",
    apiKey: "test-key",
    fetchImpl: remote.fetchImpl
  });

  const cancelled = await restartedProcess.cancel("conversation-remote-123");
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.state, "cancelled");
  assert.deepEqual(remote.calls, [
    { path: "/api/conversations/conversation-remote-123/cancel", method: "POST" }
  ]);
});
