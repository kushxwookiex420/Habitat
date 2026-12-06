#!/usr/bin/env node
/**
 * Live Ax Browser check: a real Playwright/Chromium session, a real HTTPS navigation, a real
 * screenshot retrieved back out of storage, and the Shared Vision projection of what happened.
 *
 * It uses the same modules the gateway uses, with node:sqlite standing in for D1, so this proves the
 * Capability end to end without touching staging, D1 or any paid service. It refuses to run unless
 * HABITAT_AX_BROWSER_ENABLED=true, mirroring production behaviour.
 *
 *   HABITAT_AX_BROWSER_ENABLED=true node scripts/browser-live-check.mjs
 */
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";

import { createAxBrowser } from "../ax-browser.mjs";
import { createAxBrowserRepositoryFromQuery } from "../d1-ax-browser-repository.mjs";
import { createPlaywrightAdapter } from "../ax-playwright-adapter.mjs";
import { createSharedVision } from "../shared-vision.mjs";

const quiet = { log() {}, info() {}, warn() {}, error() {} };
const checks = [];
const record = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

if (String(process.env.HABITAT_AX_BROWSER_ENABLED || "").toLowerCase() !== "true") {
  console.error("Refusing to run: set HABITAT_AX_BROWSER_ENABLED=true (the capability is off by default).");
  process.exit(2);
}

const before = process.memoryUsage();
const cpuBefore = process.cpuUsage();
const startedAt = Date.now();

const db = new DatabaseSync(":memory:");
db.exec(await readFile(new URL("../migrations/0020_ax_browser.sql", import.meta.url), "utf8"));
const repository = createAxBrowserRepositoryFromQuery({ query: queryFrom(db) });
const adapter = createPlaywrightAdapter({ log: quiet });
const browser = createAxBrowser({
  repository,
  adapter,
  enabled: true,
  allowlist: ["example.com", "www.example.com", "iana.org", "www.iana.org", "demo.test"],
  maxSessions: 1,
  log: quiet
});

let sessionId = null;
try {
  const status = await browser.status();
  record("capability enabled with an engine attached", status.enabled === true && status.engine === "attached", status);

  const created = await browser.createSession({ clientId: "gw-live", viewport: "desktop" });
  record("a real browser session opens", created.ok === true, created.ok ? { sessionId: created.session.id } : created);
  if (!created.ok) throw new Error("session could not open: " + JSON.stringify(created));
  sessionId = created.session.id;

  const navigateStart = Date.now();
  const navigated = await browser.navigate({ sessionId, clientId: "gw-live", url: "https://example.com/" });
  const navigateMs = Date.now() - navigateStart;
  record(
    "real HTTPS navigation returns a rendered observation",
    navigated.ok === true && Boolean(navigated.observation?.title),
    navigated.ok ? { url: navigated.observation.url, title: navigated.observation.title, h1: navigated.observation.h1, httpStatus: navigated.observation.httpStatus, consoleErrors: navigated.observation.consoleErrors.length, failedRequests: navigated.observation.failedRequests.length, navigateMs } : navigated
  );

  const read = await browser.act({ sessionId, clientId: "gw-live", kind: "read" });
  record("reading the page back needs no approval", read.ok === true, read.ok ? { textChars: (read.observation.text || "").length } : read);

  const blocked = await browser.navigate({ sessionId, clientId: "gw-live", url: "https://intranet.invalid/admin" });
  record("a non-allowlisted host is refused", blocked.ok === false && blocked.code === "browser_domain_not_allowed", blocked.code);
  const ssrf = await browser.navigate({ sessionId, clientId: "gw-live", url: "http://169.254.169.254/latest/meta-data" });
  record("a cloud-metadata address is refused", ssrf.ok === false && ssrf.code === "browser_target_blocked", ssrf.code);

  const parked = await browser.act({ sessionId, clientId: "gw-live", kind: "purchase", selector: "#buy" });
  record("a purchase is parked, not executed", parked.parked === true && parked.requiresApproval === true, { approvalId: parked.approvalId, statement: parked.statement });

  const captureStart = Date.now();
  const captured = await browser.capture({ sessionId, clientId: "gw-live", kind: "screenshot" });
  const captureMs = Date.now() - captureStart;
  const stored = captured.ok ? await browser.getCapture({ captureId: captured.capture.id }) : { ok: false };
  const png = stored.ok ? Buffer.from(stored.capture.dataBase64, "base64") : Buffer.alloc(0);
  const isPng = png.length > 8 && png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47;
  record("a full-page screenshot is captured and retrievable", captured.ok === true && stored.ok === true && isPng, { captureId: captured.capture?.id, mime: captured.capture?.mime, bytes: png.length, captureMs, screenshotUrl: captured.summary?.url });

  const vision = createSharedVision({ root: process.cwd(), dataDir: null, fetchImpl: null, browser: options => browser.observations(options) });
  const projection = await vision.browser({ limit: 5 });
  record(
    "Shared Vision shows the session and the capture",
    projection.available === true && projection.sessions.length === 1 && projection.captures.length === 1,
    { sessions: projection.sessions.length, captures: projection.captures.length, engine: projection.engine }
  );
  const summary = await vision.summary({ includeHealth: false });
  record("Shared Vision summary reports the browser as read-only", summary.browser?.available === true && summary.readOnly === true, summary.browser);
  record("no credential or cookie appears in the projection", !/cookie|authorization|axg_[a-z0-9-]+_[A-Za-z0-9_-]{16,}/i.test(JSON.stringify(projection)), "scanned projection");

  const history = await browser.history({ sessionId });
  record("every step is audited", history.actions.length >= 5 && history.actions.some(item => item.decision === "pending_approval"), history.actions.map(item => item.kind + ":" + item.decision));

  const closed = await browser.closeSession({ sessionId, clientId: "gw-live" });
  record("the session closes and releases Chromium", closed.ok === true && closed.session.state === "closed", closed.session?.state);
  sessionId = null;
} catch (error) {
  record("live check completed without an unexpected error", false, String(error?.stack || error).slice(0, 400));
} finally {
  if (sessionId) await browser.closeSession({ sessionId, clientId: "gw-live" }).catch(() => {});
  await adapter.shutdown().catch(() => {});
  db.close();
}

const after = process.memoryUsage();
const cpu = process.cpuUsage(cpuBefore);
const result = {
  ranAt: new Date().toISOString(),
  engine: "playwright 1.65.2 · chromium headless shell",
  target: "https://example.com/ (real network)",
  deployTarget: "local process, D1 replaced by node:sqlite",
  wallMs: Date.now() - startedAt,
  cpu: { userMs: Math.round(cpu.user / 1000), systemMs: Math.round(cpu.system / 1000) },
  memory: {
    rssBeforeMb: Math.round(before.rss / 1048576),
    rssAfterMb: Math.round(after.rss / 1048576),
    peakRssMb: Math.round(Math.max(before.rss, after.rss) / 1048576),
    heapUsedMb: Math.round(after.heapUsed / 1048576)
  },
  checks,
  passed: checks.filter(item => item.ok).length,
  failed: checks.filter(item => !item.ok).length
};
for (const item of checks) console.log((item.ok ? "PASS " : "FAIL ") + item.name);
console.log("\n" + result.passed + "/" + checks.length + " checks passed · wall " + result.wallMs + "ms · RSS " + result.memory.rssAfterMb + "MB · CPU " + result.cpu.userMs + "ms user / " + result.cpu.systemMs + "ms sys");
console.log(JSON.stringify(result, null, 1));
if (result.failed) process.exitCode = 1;
