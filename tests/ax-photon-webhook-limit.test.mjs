import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFile } from "node:fs/promises";
import express from "express";
import { PHOTON_WEBHOOK_BODY_LIMIT, photonWebhookMiddleware } from "../ax-photon-communications.mjs";

/**
 * Mission 081-S3 — the inbound bound is proven through the real Express middleware stack, not a
 * mocked request object.
 *
 * The sequence below is the sequence `server.mjs` registers: the route-scoped raw parser, its guard,
 * then the global `express.json({ limit: "1mb" })`. A second route proves the global parser still
 * accepts the bodies it accepted before.
 */

function buildApp() {
  const app = express();
  const body = photonWebhookMiddleware(express);
  app.use("/ax/photon/webhook", body.raw);
  app.use(body.guard);
  app.use(express.json({ limit: "1mb" }));
  const seen = { webhook: 0, other: 0, wasBuffer: null, rawLength: null };
  app.post("/ax/photon/webhook", (req, res) => {
    seen.webhook += 1;
    seen.wasBuffer = Buffer.isBuffer(req.body);
    seen.rawLength = Buffer.isBuffer(req.body) ? req.body.length : null;
    res.json({ ok: true });
  });
  app.post("/other", (req, res) => {
    seen.other += 1;
    res.json({ ok: true, size: JSON.stringify(req.body).length });
  });
  return { app, seen };
}

async function start(app) {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, origin: "http://127.0.0.1:" + port };
}

test("an oversized webhook body is refused by the parser before the route runs", async () => {
  const { app, seen } = buildApp();
  const { server, origin } = await start(app);
  try {
    const oversized = await fetch(origin + "/ax/photon/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ update_id: 1, filler: "x".repeat(80 * 1024) })
    });
    assert.equal(oversized.status, 413);
    assert.equal((await oversized.json()).code, "payload_too_large");
    assert.equal(seen.webhook, 0, "the route never saw the oversized body");

    const declared = await fetch(origin + "/ax/photon/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(PHOTON_WEBHOOK_BODY_LIMIT + 1)
    });
    assert.equal(declared.status, 413);
    assert.equal(seen.webhook, 0, "one byte over the cap is refused, not read");
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("a body exactly at the cap reaches the route as a bounded Buffer", async () => {
  const { app, seen } = buildApp();
  const { server, origin } = await start(app);
  try {
    const atLimit = await fetch(origin + "/ax/photon/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(PHOTON_WEBHOOK_BODY_LIMIT)
    });
    assert.equal(atLimit.status, 200);
    assert.equal(seen.webhook, 1);
    assert.equal(seen.wasBuffer, true, "the route receives raw bytes, not a global-parsed object");
    assert.equal(seen.rawLength, PHOTON_WEBHOOK_BODY_LIMIT);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("the global 1 MiB parser still serves other routes unchanged", async () => {
  const { app, seen } = buildApp();
  const { server, origin } = await start(app);
  try {
    const large = await fetch(origin + "/other", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ payload: "y".repeat(70 * 1024) })
    });
    assert.equal(large.status, 200, "a 70 KiB body is still accepted outside the webhook path");
    assert.equal(seen.other, 1);

    const webhook = await fetch(origin + "/ax/photon/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ update_id: 2 })
    });
    assert.equal(webhook.status, 200);
    assert.equal(seen.webhook, 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("server.mjs registers the webhook bound ahead of the global JSON parser", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const globalParser = "app.use(express.json({\n  limit: \"1mb\"";
  const routeBound = "app.use(\"/ax/photon/webhook\", photonWebhookBody.raw);";
  const routeIndex = source.indexOf(routeBound);
  const parserIndex = source.indexOf(globalParser);
  assert.ok(routeIndex > -1, "the route-scoped raw parser is registered in server.mjs");
  assert.ok(parserIndex > -1, "the global JSON parser is still registered in server.mjs");
  assert.ok(routeIndex < parserIndex, "the webhook bound runs before the global parser");
  assert.ok(
    source.indexOf("if (readPhotonConfig(process.env).enabled) {") > -1 &&
      source.indexOf("if (readPhotonConfig(process.env).enabled) {") < routeIndex,
    "the bound is registered only when the transport is enabled, so a disabled deployment is unchanged"
  );
  assert.ok(
    source.indexOf("app.use(photonWebhookBody.guard);") < parserIndex,
    "the 413 guard is in place before the global parser"
  );
  assert.match(source, /limit: "1mb"/, "the global limit is reported as it is: 1 MiB");
});
