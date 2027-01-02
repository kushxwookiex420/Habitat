import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { protectApiRoutes } from "../content-auth.mjs";

async function withServer(app, callback) {
  const server = app.listen(0);
  await once(server, "listening");
  const port = server.address().port;
  try { return await callback("http://127.0.0.1:" + port); }
  finally { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}

function makeAuthorizer(seen = []) {
  return async request => {
    seen.push(request);
    const headers = request.headers || {};
    if (headers["x-habitat-device-id"] === "dev_1" && headers["x-habitat-device-token"] === "paired-token") {
      return { ok:true, actor:"device:dev_1", authorization:"device_token" };
    }
    if (request.allowScheduler === true && headers["x-habitat-scheduler-token"] === "scheduler-token") {
      return { ok:true, actor:"scheduler", authorization:"scheduler_token" };
    }
    return { ok:false, code:"missing_credential" };
  };
}

test("legacy task APIs reject anonymous and scheduler callers but accept paired devices", async () => {
  const app = express();
  app.use(express.json());
  protectApiRoutes(app, "/tasks", { authorize: makeAuthorizer() });
  app.get("/tasks", (req, res) => res.json({ ok:true, actor:req.habitatAuthorization.actor }));
  await withServer(app, async base => {
    const anonymous = await fetch(base + "/tasks");
    assert.equal(anonymous.status, 401);
    const scheduler = await fetch(base + "/tasks", { headers:{ "x-habitat-scheduler-token":"scheduler-token" } });
    assert.equal(scheduler.status, 401);
    const paired = await fetch(base + "/tasks", {
      headers:{ "x-habitat-device-id":"dev_1", "x-habitat-device-token":"paired-token" }
    });
    assert.equal(paired.status, 200);
    assert.equal((await paired.json()).actor, "device:dev_1");
  });
});

test("scheduler credentials are limited to content-generation route families", async () => {
  const app = express();
  app.use(express.json());
  protectApiRoutes(app, "/product-demo", { authorize: makeAuthorizer(), allowScheduler:true });
  app.post("/product-demo/render", (req, res) => res.json({ ok:true, actor:req.habitatAuthorization.actor }));
  await withServer(app, async base => {
    const response = await fetch(base + "/product-demo/render", {
      method:"POST", headers:{ "content-type":"application/json", "x-habitat-scheduler-token":"scheduler-token" }, body:"{}"
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).actor, "scheduler");
  });
});

test("chat authorization receives the actual message and request path", async () => {
  const seen = [];
  const app = express();
  app.use(express.json());
  protectApiRoutes(app, "/chat", {
    authorize: makeAuthorizer(seen),
    messageForRequest: req => String(req.body?.message || "")
  });
  app.post("/chat", (req, res) => res.json({ ok:true, actor:req.habitatAuthorization.actor }));
  await withServer(app, async base => {
    const response = await fetch(base + "/chat", {
      method:"POST",
      headers:{ "content-type":"application/json", "x-habitat-device-id":"dev_1", "x-habitat-device-token":"paired-token" },
      body:JSON.stringify({ message:"Ax, check my mission state." })
    });
    assert.equal(response.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].message, "Ax, check my mission state.");
    assert.equal(seen[0].method, "POST");
    assert.equal(seen[0].path, "/chat");
  });
});

test("OAuth callbacks remain reachable only through their own state and signature checks", async () => {
  const app = express();
  app.use(express.json());
  protectApiRoutes(app, "/auth/shopify", { authorize: makeAuthorizer(), exemptPaths: ["/callback"] });
  app.get("/auth/shopify/status", (_req, res) => res.json({ ok:true }));
  app.get("/auth/shopify/callback", (_req, res) => res.status(400).json({ ok:false, error:"callback signature required" }));
  await withServer(app, async base => {
    const status = await fetch(base + "/auth/shopify/status");
    assert.equal(status.status, 401);
    const callback = await fetch(base + "/auth/shopify/callback");
    assert.equal(callback.status, 400, "OAuth callback must reach its own signature/state validation");
  });
});

test("server mounts authentication before every private route family", () => {
  const server = readFileSync(new URL("../server.mjs", import.meta.url), "utf8");
  for (const prefix of [
    "/chat", "/tasks", "/orchestrate", "/system-check", "/worker", "/workers",
    "/storage/check", "/device/status", "/diagnostics/provider", "/shopify",
    "/auth/tiktok/profile", "/product-demo", "/product-image-video", "/promotion"
  ]) {
    assert.ok(server.includes('protectApiRoutes(app, "' + prefix + '"'), prefix + " must be protected in server startup");
  }
  const contentEngine = readFileSync(new URL("../content-engine.mjs", import.meta.url), "utf8");
  assert.ok(contentEngine.includes("protectContentRoutes(app, { authorize: authorizeRequest })"));
  assert.ok(contentEngine.includes('"x-habitat-scheduler-token":String(process.env.HABITAT_AUTONOMOUS_SCHEDULER_TOKEN || "").trim()'), "internal autonomous stages must carry the scoped scheduler credential");
  assert.ok(server.includes("authorizeRequest: chatCommandAuthorizer.authorize"));
  assert.ok(server.includes("registerTikTokOAuth(app, secretVault)"));
  assert.ok(server.includes("registerShopifyOAuth(app, secretVault)"));
  assert.equal(contentEngine.includes('app.get("/auth/tiktok"'), false, "content engine must not register a duplicate legacy OAuth callback");
});
