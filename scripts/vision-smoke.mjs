#!/usr/bin/env node
/**
 * Shared Vision smoke test: starts the real gateway routes on an ephemeral port against an in-memory
 * gateway repository, issues a vision:read token and walks every endpoint over HTTP.
 *
 * Run from the repository root:
 *   HABITAT_VISION_DATA_DIR=/path/to/private/data node scripts/vision-smoke.mjs
 *
 * It never touches staging or production; the only outbound call is the read-only staging /health probe,
 * which is reported as-is (unreachable is a valid result, not a failure).
 */
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { createGatewayRepository } from "../d1-gateway-repository.mjs";
import { issueClientToken, registerAxGateway } from "../ax-gateway.mjs";
import { createSharedVision } from "../shared-vision.mjs";

const quiet = { log() {}, warn() {}, error() {} };
const now = () => Date.now();

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
}

async function main() {
  const dataDir = String(process.env.HABITAT_VISION_DATA_DIR || "").trim() || null;
  const db = new DatabaseSync(":memory:");
  const repository = createGatewayRepository({ query: queryFrom(db), now });
  await repository.initialize();

  const vision = createSharedVision({
    root: process.cwd(),
    dataDir,
    stagingUrl: process.env.HABITAT_STAGING_URL || "https://habitat-staging-e3ie.onrender.com"
  });

  const app = express();
  app.use(express.json({ limit: "64kb" }));
  registerAxGateway(app, { enabled: true, repository, vision, now, log: quiet });
  const server = await new Promise(resolve => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  const base = "http://127.0.0.1:" + server.address().port;

  const issued = await issueClientToken({ repository, label: "vision-smoke", scopes: ["vision:read"], now });
  const other = await issueClientToken({ repository, label: "no-vision", scopes: ["status:read"], now });
  const auth = { authorization: "Bearer " + issued.token };
  const get = async (path, headers = auth) => {
    const response = await fetch(base + path, { headers });
    return { status: response.status, type: response.headers.get("content-type"), body: response };
  };

  try {
    const anonymous = await get("/ax/v1/vision", {});
    record("unauthenticated request is refused", anonymous.status === 401, anonymous.status);

    const wrongScope = await get("/ax/v1/vision", { authorization: "Bearer " + other.token });
    record("token without vision:read is refused", wrongScope.status === 403, wrongScope.status);

    const summary = await get("/ax/v1/vision");
    const summaryBody = await summary.body.json();
    record(
      "summary reports read-only and all five demos",
      summary.status === 200 && summaryBody.readOnly === true && summaryBody.demos.count === 5,
      { status: summary.status, demos: summaryBody.demos?.count, writes: summaryBody.writes, staging: summaryBody.staging?.reachable }
    );

    const demos = await (await get("/ax/v1/vision/demos")).body.json();
    record(
      "demo evidence includes HTTP status, console and network failures",
      demos.count === 5 && demos.demos.every(demo => typeof demo.http.status === "number" && demo.console && demo.network),
      demos.demos?.map(demo => ({ id: demo.id, http: demo.http?.status, errors: demo.console?.errorCount, failures: demo.network?.failureCount }))
    );

    const ids = demos.demos.map(demo => demo.id);
    const details = [];
    for (const id of ids) {
      const detail = await get("/ax/v1/vision/demos/" + id);
      const body = await detail.body.json();
      const shot = await get("/ax/v1/vision/demos/" + id + "/screenshot");
      const bytes = Buffer.from(await shot.body.arrayBuffer());
      const isPng = bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
      details.push({ id, detailStatus: detail.status, h1: body.demo?.page?.h1 || null, screenshotStatus: shot.status, png: isPng, bytes: bytes.length });
    }
    record(
      "each of the five demos has a page snapshot and a real PNG screenshot",
      details.length === 5 && details.every(item => item.detailStatus === 200 && item.png),
      details
    );

    const unknown = await get("/ax/v1/vision/demos/not-a-demo");
    record("unknown demo is a 404", unknown.status === 404, await unknown.body.json());
    record("unknown screenshot is a 404", (await get("/ax/v1/vision/demos/not-a-demo/screenshot")).status === 404);

    const health = await get("/ax/v1/vision/health");
    const healthBody = await health.body.json();
    record(
      "staging health is probed live and production is untouched",
      health.status === 200 && healthBody.productionTouched === false && typeof healthBody.reachable === "boolean",
      { reachable: healthBody.reachable, httpStatus: healthBody.httpStatus, commit: healthBody.commit, latencyMs: healthBody.latencyMs, target: healthBody.target }
    );

    const leads = await (await get("/ax/v1/vision/leads")).body.json();
    record("lead registry follows the configured private directory", leads.configured === Boolean(dataDir), { configured: leads.configured, count: leads.count, withdrawn: leads.withdrawn?.length });

    const proposals = await (await get("/ax/v1/vision/proposals")).body.json();
    record("proposal index is served when configured", proposals.configured === Boolean(dataDir), { configured: proposals.configured, count: proposals.count });
    if (proposals.count) {
      const first = await get("/ax/v1/vision/proposals/" + proposals.proposals[0].slug);
      const body = await first.body.json();
      record("one proposal is readable as markdown", first.status === 200 && typeof body.markdown === "string" && body.markdown.length > 100, { slug: proposals.proposals[0].slug, chars: body.markdown?.length });
    }

    const traversal = await get("/ax/v1/vision/proposals/..%2f..%2fserver");
    record("path traversal on a proposal slug is refused", [400, 404].includes(traversal.status), traversal.status);

    const leak = await get("/ax/v1/vision");
    const text = await leak.body.text();
    record("no token or credential appears in a response", !/axg_[a-z0-9-]+_[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]{12,}/.test(text), "scanned summary body");
  } finally {
    server.close();
    db.close();
  }

  const failed = results.filter(item => !item.ok);
  for (const item of results) console.log((item.ok ? "PASS " : "FAIL ") + item.name);
  console.log("\n" + (results.length - failed.length) + "/" + results.length + " checks passed");
  console.log(JSON.stringify(results, null, 1));
  if (failed.length) process.exitCode = 1;
}

main().catch(error => {
  console.error("vision smoke crashed:", error);
  process.exitCode = 1;
});
