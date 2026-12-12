/**
 * Playwright adapter for the Ax Browser.
 *
 * The only module in this capability that imports Playwright, and it imports lazily: without the
 * package or a Chromium binary the adapter reports `browser_engine_unavailable` instead of crashing
 * the server. One browser process, one isolated context and one page per session, no shared cookies.
 *
 * It records console errors and failed requests for the observation, and it never stores or returns
 * request headers or cookies.
 */
export function createPlaywrightAdapter({ headless = true, log = console, launchOptions = {} } = {}) {
  let engine = null;
  let browser = null;
  const sessions = new Map();

  async function attach() {
    if (browser) return browser;
    if (!engine) engine = await import("playwright");
    browser = await engine.chromium.launch({
      headless,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
      ...launchOptions
    });
    browser.on("disconnected", () => {
      browser = null;
      sessions.clear();
    });
    return browser;
  }

  function state(sessionId) {
    return sessions.get(String(sessionId)) || null;
  }

  async function observation(entry) {
    const page = entry.page;
    const data = await page.evaluate(() => ({
      url: location.href,
      title: document.title,
      h1: document.querySelector("h1")?.textContent?.trim().slice(0, 200) || null,
      outline: [...document.querySelectorAll("h1,h2,h3")].slice(0, 40).map(node => `${node.tagName} ${node.textContent.trim().slice(0, 120)}`),
      text: document.body ? document.body.innerText.replace(/\s+/g, " ").slice(0, 1200) : "",
      passwordFields: document.querySelectorAll("input[type=password]").length
    })).catch(() => ({ url: entry.page.url(), title: null, h1: null, outline: [], text: "", passwordFields: 0 }));
    return {
      ...data,
      httpStatus: entry.lastStatus,
      consoleErrors: entry.consoleErrors.slice(-20),
      failedRequests: entry.failedRequests.slice(-20)
    };
  }

  return Object.freeze({
    name: "playwright-chromium",
    async open({ sessionId, viewport }) {
      try {
        const instance = await attach();
        const context = await instance.newContext({
          viewport: { width: viewport.width, height: viewport.height },
          ignoreHTTPSErrors: false,
          serviceWorkers: "block"
        });
        const page = await context.newPage();
        const entry = { context, page, consoleErrors: [], failedRequests: [], lastStatus: null };
        page.on("console", message => {
          if (message.type() === "error") entry.consoleErrors.push(String(message.text()).slice(0, 300));
        });
        page.on("requestfailed", request => {
          entry.failedRequests.push({ url: String(request.url()).slice(0, 200), reason: String(request.failure()?.errorText || "unknown").slice(0, 120) });
        });
        page.on("response", response => {
          if (response.status() >= 400) entry.failedRequests.push({ url: String(response.url()).slice(0, 200), status: response.status() });
        });
        sessions.set(String(sessionId), entry);
        return { ok: true, engine: "playwright-chromium", viewport };
      } catch (error) {
        log.warn?.("AX_BROWSER_ENGINE_UNAVAILABLE", String(error?.message || error).slice(0, 160));
        return { ok: false, code: "browser_engine_unavailable" };
      }
    },
    async goto({ sessionId, url }) {
      const entry = state(sessionId);
      if (!entry) return { ok: false, code: "browser_session_unknown" };
      try {
        const response = await entry.page.goto(url, { waitUntil: "domcontentloaded", timeout: 25_000 });
        entry.lastStatus = response ? response.status() : null;
        await entry.page.waitForTimeout(150);
        return { ok: true, observation: await observation(entry) };
      } catch (error) {
        return { ok: false, code: "browser_navigation_failed", detail: String(error?.message || error).slice(0, 200) };
      }
    },
    async act({ sessionId, action }) {
      const entry = state(sessionId);
      if (!entry) return { ok: false, code: "browser_session_unknown" };
      const kind = String(action.kind || "").toLowerCase();
      try {
        if (kind === "click") {
          await entry.page.click(String(action.selector), { timeout: 10_000 });
        } else if (kind === "type") {
          await entry.page.fill(String(action.selector), String(action.text ?? ""), { timeout: 10_000 });
        } else if (kind === "scroll") {
          await entry.page.mouse.wheel(0, Number(action.y) || 600);
        } else if (kind === "read" || kind === "snapshot") {
          // no interaction
        } else if (["submit", "send", "purchase", "publish", "login", "accept", "delete"].includes(kind)) {
          if (action.selector) await entry.page.click(String(action.selector), { timeout: 10_000 });
          else await entry.page.keyboard.press("Enter");
        } else {
          return { ok: false, code: "browser_action_unknown" };
        }
        await entry.page.waitForTimeout(200);
        return { ok: true, observation: await observation(entry) };
      } catch (error) {
        return { ok: false, code: "browser_action_failed", detail: String(error?.message || error).slice(0, 200) };
      }
    },
    async snapshot({ sessionId }) {
      const entry = state(sessionId);
      if (!entry) return { ok: false, code: "browser_session_unknown" };
      return { ok: true, summary: await observation(entry) };
    },
    async screenshot({ sessionId }) {
      const entry = state(sessionId);
      if (!entry) return { ok: false, code: "browser_session_unknown" };
      try {
        const data = await entry.page.screenshot({ fullPage: true, type: "png" });
        return { ok: true, mime: "image/png", data, summary: await observation(entry) };
      } catch (error) {
        return { ok: false, code: "browser_capture_failed", detail: String(error?.message || error).slice(0, 160) };
      }
    },
    async close({ sessionId }) {
      const entry = state(sessionId);
      if (!entry) return { ok: true };
      sessions.delete(String(sessionId));
      await entry.context.close().catch(() => {});
      return { ok: true };
    },
    async shutdown() {
      sessions.clear();
      if (browser) await browser.close().catch(() => {});
      browser = null;
    }
  });
}
