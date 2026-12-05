import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { registerContentEngine } from "../content-engine.mjs";

const TOKEN = "test-content-token-value";

function makeApp() {
  const app = express();
  app.use(express.json());
  registerContentEngine(app, {
    nowIso: () => new Date().toISOString(),
    makeTaskId: () => "task-test-" + Math.random().toString(36).slice(2),
    taskStore: new Map(),
    workerRegistry: new Map(),
    brainChat: async () => ({ choices: [{ message: { content: "{}" } }] }),
    contentJobRepository: null,
    secretVault: null
  });
  return app;
}

async function withServer(callback) {
  const server = makeApp().listen(0);
  await once(server, "listening");
  const { port } = server.address();
  try { return await callback(`http://127.0.0.1:${port}`); }
  finally { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}

async function withToken(value, callback) {
  const previous = process.env.HABITAT_CONTENT_API_TOKEN;
  if (value === null) delete process.env.HABITAT_CONTENT_API_TOKEN;
  else process.env.HABITAT_CONTENT_API_TOKEN = value;
  try { return await callback(); }
  finally {
    if (previous === undefined) delete process.env.HABITAT_CONTENT_API_TOKEN;
    else process.env.HABITAT_CONTENT_API_TOKEN = previous;
  }
}

// Every route the content engine registers under /content, including the TikTok publisher routes.
const PROTECTED = [
  ["GET", "/content/workers"],
  ["GET", "/content/jobs"],
  ["GET", "/content/jobs/job-1"],
  ["GET", "/content/jobs/job-1/artifact"],
  ["POST", "/content/jobs"],
  ["POST", "/content/jobs/job-1/research"],
  ["POST", "/content/jobs/job-1/script"],
  ["POST", "/content/jobs/job-1/render-plan"],
  ["POST", "/content/jobs/job-1/edit"],
  ["POST", "/content/jobs/job-1/render"],
  ["POST", "/content/jobs/job-1/render-loop"],
  ["POST", "/content/jobs/job-1/ax-review"],
  ["POST", "/content/jobs/job-1/quality-gate"],
  ["POST", "/content/jobs/job-1/approve-publish"],
  ["POST", "/content/jobs/job-1/publish"],
  ["POST", "/content/jobs/job-1/upload-to-inbox"],
  ["POST", "/content/jobs/job-1/publish-result"],
  ["POST", "/content/jobs/job-1/analytics"],
  ["POST", "/content/jobs/job-1/run-next"],
  ["GET", "/content/publisher/status"],
  ["POST", "/content/publisher/creator-info"],
  ["POST", "/content/jobs/job-1/publish-status"]
];

test("every /content route rejects an unauthenticated request", async () => {
  await withToken(TOKEN, async () => {
    await withServer(async base => {
      for (const [method, path] of PROTECTED) {
        const response = await fetch(base + path, {
          method,
          headers: { "content-type": "application/json" },
          ...(method === "POST" ? { body: "{}" } : {})
        });
        const body = await response.json();
        assert.equal(response.status, 401, `${method} ${path} must be rejected, got ${response.status}`);
        assert.equal(body.ok, false, `${method} ${path} must not report success`);
      }
    });
  });
});

test("a wrong or empty credential is rejected", async () => {
  await withToken(TOKEN, async () => {
    await withServer(async base => {
      const wrong = await fetch(base + "/content/jobs", { headers: { authorization: "Bearer not-the-token" } });
      assert.equal(wrong.status, 401);
      const empty = await fetch(base + "/content/jobs", { headers: { authorization: "Bearer " } });
      assert.equal(empty.status, 401);
      const noHeader = await fetch(base + "/content/jobs");
      assert.equal(noHeader.status, 401);
    });
  });
});

test("the guard fails closed when no token is configured", async () => {
  await withToken(null, async () => {
    await withServer(async base => {
      const response = await fetch(base + "/content/jobs");
      assert.equal(response.status, 503, "an unconfigured deployment must serve nothing");
      const body = await response.json();
      assert.equal(body.ok, false);
    });
  });
});

test("the owner credential authorizes reads and job creation", async () => {
  await withToken(TOKEN, async () => {
    await withServer(async base => {
      const list = await fetch(base + "/content/jobs", { headers: { authorization: `Bearer ${TOKEN}` } });
      assert.equal(list.status, 200);
      assert.equal((await list.json()).ok, true);

      const created = await fetch(base + "/content/jobs", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ project: "ViceCityFiles", objective: "authorized creation", platform: "tiktok", format: "9:16" })
      });
      assert.equal(created.status, 200);
      const body = await created.json();
      assert.equal(body.ok, true);
      assert.ok(body.job.id);

      const viaHeader = await fetch(base + "/content/jobs", { headers: { "x-habitat-content-token": TOKEN } });
      assert.equal(viaHeader.status, 200, "the secondary header must also be accepted");
    });
  });
});

test("the autonomous scheduler route keeps its own credential and is not opened by the content guard", async () => {
  const previous = process.env.HABITAT_AUTONOMOUS_SCHEDULER_TOKEN;
  process.env.HABITAT_AUTONOMOUS_SCHEDULER_TOKEN = "scheduler-token";
  try {
    await withToken(TOKEN, async () => {
      await withServer(async base => {
        // No scheduler credential: still refused, even with a valid content token.
        const refused = await fetch(base + "/content/autonomous-run", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({ objective: "must not run" })
        });
        assert.equal(refused.status, 401);
      });
    });
  } finally {
    if (previous === undefined) delete process.env.HABITAT_AUTONOMOUS_SCHEDULER_TOKEN;
    else process.env.HABITAT_AUTONOMOUS_SCHEDULER_TOKEN = previous;
  }
});
