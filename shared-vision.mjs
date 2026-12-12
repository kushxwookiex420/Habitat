import { readFile, readdir, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

/**
 * Shared Vision: read-only projections of work an operator (or Ax/ChatGPT) needs to inspect without
 * asking the owner for screenshots.
 *
 * This module only reads files and one public health endpoint. It has no write path, no credentials,
 * no shell, and no way to reach a phone or a mission runtime. Every string it returns is passed through
 * `redact()` first, so a token accidentally pasted into a capture file still cannot leave the box.
 *
 * Sources:
 *   <root>/vision/screenshots/*.png   browser screenshots captured by the collector
 *   <root>/vision/captures/browser.json  console errors, failed requests, DOM summaries
 *   <root>/vision/captures/snapshots.json  page outline snapshots
 *   <dataDir>/leads/revalidation-summary.json  lead registry (private, deliberately outside the repo)
 *   <dataDir>/proposals/*.md  proposals (private, deliberately outside the repo)
 */

const DEMO_ID = /^[a-z0-9][a-z0-9-]{1,40}$/;
const PROPOSAL_SLUG = /^[a-z0-9][a-z0-9-]{1,60}$/;

const REDACTION_RULES = [
  [/axg_[a-z0-9][a-z0-9-]{2,31}_[A-Za-z0-9_-]{16,120}/g, "axg_[redacted]"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{12,}/gi, "Bearer [redacted]"],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, "[redacted-key]"],
  [/\b(?:ghp|gho|ghs)_[A-Za-z0-9]{20,}/g, "[redacted-github-token]"],
  [/\b[A-Fa-f0-9]{40,}\b/g, "[redacted-hex]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[redacted-jwt]"]
];

export function redact(value) {
  if (typeof value === "string") {
    let out = value;
    for (const [pattern, replacement] of REDACTION_RULES) out = out.replace(pattern, replacement);
    return out.length > 4000 ? out.slice(0, 4000) + "…[truncated]" : out;
  }
  if (Array.isArray(value)) return value.slice(0, 200).map(redact);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).slice(0, 120).map(([key, item]) => [key, redact(item)]));
  }
  return value;
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

export function createSharedVision({
  root = process.cwd(),
  dataDir = null,
  stagingUrl = process.env.HABITAT_STAGING_URL || "https://habitat-staging-e3ie.onrender.com",
  fetchImpl = globalThis.fetch,
  now = () => new Date().toISOString(),
  timeoutMs = 8000,
  // Optional Ax Browser projection. Shared Vision stays read-only: it receives observations, never a
  // session handle, cookie jar or credential.
  browser = null
} = {}) {
  const visionDir = resolve(root, "vision");
  const screenshotsDir = join(visionDir, "screenshots");
  const capturesDir = join(visionDir, "captures");

  async function browserCapture() {
    return readJson(join(capturesDir, "browser.json"));
  }

  async function snapshotFile() {
    return readJson(join(capturesDir, "snapshots.json"));
  }

  async function screenshotInfo(id) {
    if (!DEMO_ID.test(String(id || ""))) return null;
    const path = resolve(screenshotsDir, id + ".png");
    if (!path.startsWith(screenshotsDir + sep)) return null;
    try {
      const info = await stat(path);
      return { path, bytes: info.size, modifiedAt: info.mtime.toISOString() };
    } catch {
      return null;
    }
  }

  async function screenshotData(id) {
    const info = await screenshotInfo(id);
    if (!info) return null;
    try {
      return { ...info, data: await readFile(info.path) };
    } catch {
      return null;
    }
  }

  async function demos() {
    const capture = await browserCapture();
    if (!capture || !Array.isArray(capture.results)) {
      return { available: false, reason: "no_capture_yet", demos: [] };
    }
    const snaps = (await snapshotFile())?.snapshots || {};
    const rows = [];
    for (const result of capture.results) {
      const shot = await screenshotInfo(result.id);
      const snapshot = snaps[result.id] || null;
      rows.push({
        id: result.id,
        url: result.route,
        http: { status: result.status },
        console: { errors: result.consoleErrors || [], errorCount: (result.consoleErrors || []).length },
        network: {
          failedRequests: result.failedRequests || [],
          badResponses: result.badResponses || [],
          failureCount: (result.failedRequests || []).length + (result.badResponses || []).length
        },
        page: result.meta
          ? {
              title: result.meta.title,
              h1: result.meta.h1,
              ribbon: result.meta.ribbon,
              sections: result.meta.sections,
              telLinks: result.meta.telLinks,
              textChars: result.meta.textChars,
              externalResources: result.meta.resources
            }
          : null,
        responsive: { desktopOverflow: result.meta?.overflow ?? null, mobileOverflow: result.mobile?.overflow ?? null },
        screenshot: shot ? { available: true, bytes: shot.bytes, path: "/ax/v1/vision/demos/" + result.id + "/screenshot" } : { available: false },
        snapshot: snapshot ? { outline: snapshot.outline, links: snapshot.links?.length ?? null, text: snapshot.bodyText } : null
      });
    }
    return {
      available: true,
      capturedAt: capture.capturedAt,
      engine: capture.engine,
      count: rows.length,
      demos: rows
    };
  }

  async function demo(id) {
    const all = await demos();
    if (!all.available) return { ok: false, status: 503, code: "vision_no_capture" };
    const found = all.demos.find(item => item.id === id);
    if (!found) return { ok: false, status: 404, code: "vision_demo_unknown" };
    return { ok: true, capturedAt: all.capturedAt, engine: all.engine, demo: found };
  }

  function leadsPath() {
    return dataDir ? join(resolve(dataDir), "leads", "revalidation-summary.json") : null;
  }

  async function leads() {
    if (!dataDir) return { configured: false, reason: "HABITAT_VISION_DATA_DIR is not set; the lead registry is private and is not shipped in the repository", leads: [], count: 0 };
    const file = await readJson(leadsPath());
    if (!file) return { configured: true, available: false, reason: "lead file missing", leads: [], count: 0 };
    const confirmed = (file.confirmed || []).map(row => ({
      score: row[0],
      name: row[1],
      kind: row[2],
      url: row[3],
      defect: row[4]
    }));
    const contradicted = (file.contradicted || []).map(name => ({ name }));
    return {
      configured: true,
      available: true,
      count: confirmed.length,
      leads: redact(confirmed),
      withdrawn: contradicted,
      note: "Contact details are withheld from this endpoint on purpose; ask the owner for a specific proposal."
    };
  }

  async function proposals() {
    if (!dataDir) return { configured: false, reason: "HABITAT_VISION_DATA_DIR is not set; proposals are private", proposals: [], count: 0 };
    const dir = join(resolve(dataDir), "proposals");
    let names = [];
    try {
      names = (await readdir(dir)).filter(name => name.endsWith(".md"));
    } catch {
      return { configured: true, available: false, reason: "proposal directory missing", proposals: [], count: 0 };
    }
    const rows = [];
    for (const name of names.sort()) {
      const slug = name.replace(/\.md$/, "");
      if (!PROPOSAL_SLUG.test(slug)) continue;
      const text = await readFile(join(dir, name), "utf8");
      const price = /Price:\*\*\s*\$([0-9,]+)/.exec(text);
      rows.push({
        slug,
        title: (/^#\s+(.+)$/m.exec(text) || [, slug])[1].trim(),
        priceUsd: price ? Number(price[1].replace(/,/g, "")) : null,
        chars: text.length
      });
    }
    return { configured: true, available: true, count: rows.length, proposals: rows };
  }

  async function proposal(slug) {
    if (!dataDir) return { ok: false, status: 503, code: "vision_data_not_configured" };
    if (!PROPOSAL_SLUG.test(String(slug || ""))) return { ok: false, status: 400, code: "vision_proposal_invalid" };
    try {
      const text = await readFile(join(resolve(dataDir), "proposals", slug + ".md"), "utf8");
      return { ok: true, slug, markdown: redact(text.slice(0, 20000)) };
    } catch {
      return { ok: false, status: 404, code: "vision_proposal_unknown" };
    }
  }

  async function health() {
    const started = Date.now();
    const url = String(stagingUrl).replace(/\/+$/, "") + "/health";
    const base = { target: "staging", url, checkedAt: now(), productionTouched: false };
    if (typeof fetchImpl !== "function") return { ...base, reachable: false, reason: "no fetch available" };
    let timer = null;
    try {
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      if (controller) timer = setTimeout(() => controller.abort(), timeoutMs);
      const response = await fetchImpl(url, { headers: { "user-agent": "habitat-shared-vision/1.0" }, signal: controller?.signal });
      const text = await response.text();
      let body = null;
      try { body = JSON.parse(text); } catch { body = null; }
      return {
        ...base,
        reachable: true,
        httpStatus: response.status,
        latencyMs: Date.now() - started,
        commit: body?.commit ?? null,
        startedAt: body?.startedAt ?? null,
        version: body?.version ?? null,
        status: body?.status ?? null
      };
    } catch (error) {
      return { ...base, reachable: false, latencyMs: Date.now() - started, reason: String(error?.name || error?.message || error).slice(0, 120) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function browserView(options = {}) {
    if (typeof browser !== "function") return { available: false, reason: "browser_not_attached" };
    try {
      return await browser(options);
    } catch (error) {
      return { available: false, reason: String(error?.message || error).slice(0, 120) };
    }
  }

  async function summary({ includeHealth = true } = {}) {
    const [demoData, leadData, proposalData, browserData] = await Promise.all([demos(), leads(), proposals(), browserView({ limit: 5 })]);
    const healthData = includeHealth ? await health() : null;
    return {
      generatedAt: now(),
      readOnly: true,
      writes: 0,
      credentialsExposed: false,
      staging: healthData,
      demos: {
        available: demoData.available,
        count: demoData.count || 0,
        capturedAt: demoData.capturedAt || null,
        engine: demoData.engine || null,
        items: (demoData.demos || []).map(item => ({
          id: item.id,
          url: item.url,
          httpStatus: item.http?.status,
          consoleErrors: item.console?.errorCount,
          networkFailures: item.network?.failureCount,
          screenshot: item.screenshot,
          mobileOverflow: item.responsive?.mobileOverflow
        }))
      },
      leads: { configured: leadData.configured, count: leadData.count, withdrawn: leadData.withdrawn?.length ?? 0 },
      proposals: { configured: proposalData.configured, count: proposalData.count },
      browser: browserData.available
        ? {
            available: true,
            enabled: browserData.enabled,
            engine: browserData.engine,
            readOnlyByDefault: browserData.readOnlyByDefault,
            sessions: browserData.sessions?.length ?? 0,
            captures: browserData.captures?.length ?? 0,
            latestCapture: browserData.captures?.[0] || null
          }
        : { available: false },
      policy: {
        production: "untouched",
        outreach: "owner approval required",
        enabledWrites: [],
        runtime: "missions, workforce and autonomous runtime remain disabled"
      }
    };
  }

  return Object.freeze({ demos, demo, screenshotInfo, screenshotData, leads, proposals, proposal, health, summary, browser: browserView });
}
