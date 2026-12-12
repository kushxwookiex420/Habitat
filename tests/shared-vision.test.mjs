import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSharedVision, redact } from "../shared-vision.mjs";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "vision-root-"));
  await mkdir(join(root, "vision", "screenshots"), { recursive: true });
  await mkdir(join(root, "vision", "captures"), { recursive: true });
  await writeFile(join(root, "vision", "screenshots", "north-end-dental.png"), Buffer.alloc(2048, 7));
  await writeFile(
    join(root, "vision", "captures", "browser.json"),
    JSON.stringify({
      capturedAt: "2026-12-04T23:00:00.000Z",
      engine: "chromium",
      results: [
        {
          id: "north-end-dental",
          route: "http://demos.local/leads/north-end-dental/",
          status: 200,
          meta: { title: "North End Dental", h1: "A calm dental practice", sections: ["Hours"], telLinks: 1, textChars: 900, overflow: false, resources: 0 },
          consoleErrors: [{ type: "error", text: "failed to load /app.js" }],
          failedRequests: [{ url: "http://demos.local/app.js", reason: "net::ERR_ABORTED" }],
          badResponses: [],
          mobile: { overflow: false }
        }
      ]
    })
  );
  await writeFile(
    join(root, "vision", "captures", "snapshots.json"),
    JSON.stringify({ capturedAt: "2026-12-04T23:00:00.000Z", snapshots: { "north-end-dental": { title: "North End Dental", outline: ["H1 A calm dental practice"], links: [{ text: "Call", href: "tel:+1555" }], bodyText: "A calm dental practice" } } })
  );
  const dataDir = await mkdtemp(join(tmpdir(), "vision-data-"));
  await mkdir(join(dataDir, "leads"), { recursive: true });
  await mkdir(join(dataDir, "proposals"), { recursive: true });
  await writeFile(
    join(dataDir, "leads", "revalidation-summary.json"),
    JSON.stringify({
      confirmed: [[9, "North End Dental", "dentist", "https://example.test", "no site"], [7, "Txikiteo", "restaurant", "https://txikiteo.test", "expired domain"]],
      contradicted: ["Barbacoa Grill"]
    })
  );
  await writeFile(join(dataDir, "proposals", "north-end-dental.md"), "# A calmer first impression for North End Dental\n\nPrice:** $450\n\nCall the owner.\n");
  return { root, dataDir };
}

test("redact removes credentials and long opaque identifiers", () => {
  const token = "axg_gw-abc123_" + "A".repeat(40);
  const text = `token ${token} header Bearer abcdefghijklmnopqrstuv jwttoken eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signatureabcdefgh hex ${"b".repeat(64)}`;
  const out = redact(text);
  assert.ok(!out.includes("A".repeat(40)));
  assert.ok(out.includes("axg_[redacted]"));
  assert.ok(out.includes("Bearer [redacted]"));
  assert.ok(!out.includes("eyJhbGciOiJIUzI1NiJ9"));
  assert.ok(!out.includes("b".repeat(64)));
  assert.ok(redact({ nested: [token] }).nested[0].includes("[redacted]"));
});

test("demos project the capture and the screenshot without inventing data", async () => {
  const { root } = await fixture();
  const vision = createSharedVision({ root, dataDir: null, fetchImpl: null });
  const all = await vision.demos();
  assert.equal(all.available, true);
  assert.equal(all.count, 1);
  const demo = all.demos[0];
  assert.equal(demo.id, "north-end-dental");
  assert.equal(demo.http.status, 200);
  assert.equal(demo.console.errorCount, 1);
  assert.equal(demo.network.failureCount, 1);
  assert.equal(demo.screenshot.available, true);
  assert.equal(demo.screenshot.bytes, 2048);
  assert.deepEqual(demo.snapshot.outline, ["H1 A calm dental practice"]);

  const one = await vision.demo("north-end-dental");
  assert.equal(one.ok, true);
  assert.equal(one.demo.page.h1, "A calm dental practice");

  const missing = await vision.demo("does-not-exist");
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 404);
});

test("screenshots cannot escape the screenshot directory", async () => {
  const { root } = await fixture();
  const vision = createSharedVision({ root, dataDir: null, fetchImpl: null });
  assert.equal(await vision.screenshotInfo("../../server"), null);
  assert.equal(await vision.screenshotInfo("North"), null);
  const good = await vision.screenshotInfo("north-end-dental");
  assert.equal(good.bytes, 2048);
});

test("leads and proposals fail closed without a private data directory", async () => {
  const { root } = await fixture();
  const vision = createSharedVision({ root, dataDir: null, fetchImpl: null });
  const leads = await vision.leads();
  assert.equal(leads.configured, false);
  assert.equal(leads.count, 0);
  const proposals = await vision.proposals();
  assert.equal(proposals.configured, false);
  const single = await vision.proposal("north-end-dental");
  assert.equal(single.ok, false);
  assert.equal(single.status, 503);
});

test("leads and proposals read the configured private directory", async () => {
  const { root, dataDir } = await fixture();
  const vision = createSharedVision({ root, dataDir, fetchImpl: null });
  const leads = await vision.leads();
  assert.equal(leads.configured, true);
  assert.equal(leads.count, 2);
  assert.equal(leads.leads[0].name, "North End Dental");
  assert.deepEqual(leads.withdrawn, [{ name: "Barbacoa Grill" }]);

  const index = await vision.proposals();
  assert.equal(index.count, 1);
  assert.equal(index.proposals[0].slug, "north-end-dental");
  assert.equal(index.proposals[0].priceUsd, 450);

  const one = await vision.proposal("north-end-dental");
  assert.equal(one.ok, true);
  assert.match(one.markdown, /North End Dental/);

  assert.equal((await vision.proposal("..%2f..%2fetc%2fpasswd")).status, 400);
  assert.equal((await vision.proposal("nope")).status, 404);
});

test("health reports an unreachable staging probe without throwing", async () => {
  const { root } = await fixture();
  const failing = createSharedVision({ root, dataDir: null, fetchImpl: async () => { throw new Error("ECONNREFUSED"); }, now: () => "2026-12-04T23:10:00.000Z" });
  const bad = await failing.health();
  assert.equal(bad.reachable, false);
  assert.equal(bad.productionTouched, false);
  assert.equal(bad.checkedAt, "2026-12-04T23:10:00.000Z");

  const healthy = createSharedVision({
    root,
    dataDir: null,
    now: () => "2026-12-04T23:10:00.000Z",
    fetchImpl: async () => ({ status: 200, text: async () => JSON.stringify({ status: "ok", commit: "c83c59e", startedAt: "2026-12-04T22:15:53Z", version: "1.0.0" }) })
  });
  const good = await healthy.health();
  assert.equal(good.reachable, true);
  assert.equal(good.httpStatus, 200);
  assert.equal(good.commit, "c83c59e");
});

test("summary is explicitly read-only and never claims a write", async () => {
  const { root, dataDir } = await fixture();
  const vision = createSharedVision({ root, dataDir, fetchImpl: null });
  const summary = await vision.summary({ includeHealth: false });
  assert.equal(summary.readOnly, true);
  assert.equal(summary.writes, 0);
  assert.equal(summary.credentialsExposed, false);
  assert.equal(summary.demos.count, 1);
  assert.equal(summary.leads.count, 2);
  assert.equal(summary.proposals.count, 1);
  assert.equal(summary.staging, null);
  assert.equal(summary.policy.production, "untouched");
});
