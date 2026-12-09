import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { registerContentEngine } from "../content-engine.mjs";

const TOKEN = "test-content-token-value";

function makeApp(authorizeRequest = null) {
  const app = express();
  app.use(express.json());
  registerContentEngine(app, {
    nowIso: () => new Date().toISOString(),
    makeTaskId: () => "task-test-" + Math.random().toString(36).slice(2),
    taskStore: new Map(),
    workerRegistry: new Map(),
    brainChat: async () => ({ choices: [{ message: { content: "{}" } }] }),
    contentJobRepository: null,
    secretVault: null,
    authorizeRequest,
    // AUTH-001: publish approval also needs a verified owner device. The server wires this to the
    // device store; here it is the paired-device header so the confirmation logic stays reachable.
    requireOwnerPublish: (req, res, next) => req.headers["x-habitat-device-token"] === "paired-token"
      ? next()
      : res.status(401).json({ ok: false, code: "owner_required" })
  });
  return app;
}

async function withServer(callback, authorizeRequest = null) {
  const server = makeApp(authorizeRequest).listen(0);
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

test("the dedicated content API credential authorizes reads and job creation", async () => {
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
 
test("paired-device authorization can access content routes without a separate content token", async () => {
  await withToken(null, async () => {
    const authorizeRequest = async request => {
      const headers = request.headers || {};
      return headers["x-habitat-device-id"] === "dev_1" && headers["x-habitat-device-token"] === "paired-token"
        ? { ok:true, actor:"device:dev_1", authorization:"device_token" }
        : { ok:false, code:"missing_credential" };
    };
    await withServer(async base => {
      const response = await fetch(base + "/content/jobs", {
        headers: { "x-habitat-device-id":"dev_1", "x-habitat-device-token":"paired-token" }
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).ok, true);
    }, authorizeRequest);
  });
});

test("scheduler credentials can generate content but cannot approve, publish, or mutate publish evidence", async () => {
  await withToken(null, async () => {
    const authorizeRequest = async request => request.headers?.["x-habitat-scheduler-token"] === "scheduler-token" && request.allowScheduler === true
      ? { ok:true, actor:"scheduler", authorization:"scheduler_token" }
      : { ok:false, code:"missing_credential" };
    await withServer(async base => {
      const create = await fetch(base + "/content/jobs", {
        method:"POST", headers:{ "content-type":"application/json", "x-habitat-scheduler-token":"scheduler-token" },
        body:JSON.stringify({ project:"ViceCityFiles", objective:"scheduled content draft", platform:"tiktok", format:"9:16" })
      });
      assert.equal(create.status, 200);
      for (const path of [
        "/content/jobs/job-1/approve-publish",
        "/content/jobs/job-1/publish",
        "/content/jobs/job-1/upload-to-inbox",
        "/content/jobs/job-1/publish-result",
        "/content/jobs/job-1/publish-status",
        "/content/jobs/job-1/analytics",
        "/content/publisher/creator-info"
      ]) {
        const response = await fetch(base + path, {
          method:"POST", headers:{ "content-type":"application/json", "x-habitat-scheduler-token":"scheduler-token" }, body:"{}"
        });
        assert.equal(response.status, 403, path + " must reject scheduler credentials");
      }
    }, authorizeRequest);
  });
});

test("content API token cannot approve or publish", async () => {
  await withToken(TOKEN, async () => {
    await withServer(async base => {
      for (const path of ["/content/jobs/job-1/approve-publish", "/content/jobs/job-1/publish", "/content/jobs/job-1/upload-to-inbox", "/content/publisher/creator-info"]) {
        const response = await fetch(base + path, {
          method:"POST", headers:{ "content-type":"application/json", authorization:"Bearer " + TOKEN }, body:"{}"
        });
        assert.equal(response.status, 403, path + " must require owner or paired-device approval");
      }
    });
  });
});

test("publish endpoints require explicit confirmation even with an owner credential", async () => {
  await withToken(null, async () => {
    const authorizeRequest = async request => request.headers?.["x-habitat-device-token"] === "paired-token"
      ? { ok:true, actor:"device:dev_1", authorization:"device_token" }
      : { ok:false, code:"missing_credential" };
    await withServer(async base => {
      const headers = { "content-type":"application/json", "x-habitat-device-id":"dev_1", "x-habitat-device-token":"paired-token" };
      const approval = await fetch(base + "/content/jobs/job-1/approve-publish", { method:"POST", headers, body:JSON.stringify({ userConsent:true }) });
      assert.equal(approval.status, 403);
      const publish = await fetch(base + "/content/jobs/job-1/publish", { method:"POST", headers, body:JSON.stringify({ userConsent:true }) });
      assert.equal(publish.status, 403);
      const explicit = await fetch(base + "/content/jobs/job-1/publish", { method:"POST", headers, body:JSON.stringify({ userConsent:true, confirmation:"publish" }) });
      assert.equal(explicit.status, 404, "correctly authorized/confirmed request reaches the job lookup");
    }, authorizeRequest);
  });
});


test("lower-privilege command credentials cannot approve or publish content", async () => {
  await withToken(null, async () => {
    const authorizeRequest = async () => ({ ok:true, actor:"ax:command", authorization:"ax_command" });
    await withServer(async base => {
      const create = await fetch(base + "/content/jobs", {
        method:"POST",
        headers:{ "content-type":"application/json", authorization:"Bearer command-token" },
        body:JSON.stringify({ project:"test", objective:"command-scoped content draft" })
      });
      assert.equal(create.status, 200, "command identity may use ordinary private generation routes");
      const response = await fetch(base + "/content/jobs/job-1/approve-publish", {
        method:"POST",
        headers:{ "content-type":"application/json", authorization:"Bearer command-token" },
        body:JSON.stringify({ confirmation:"approve-publish", userConsent:true })
      });
      assert.equal(response.status, 403, "command identity must not cross the owner approval boundary");
    }, authorizeRequest);
  });
});
