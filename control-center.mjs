/**
 * Habitat control center — the operational surface for Ax and NEXUS.
 *
 * It is served by the same Node process as the API, so it needs no build step, no framework and no
 * CDN. It is mobile-first because the owner uses a phone, and it renders a real 3D neural brain with
 * WebGL (point-cloud hemispheres, connectome edges, travelling pulses) rather than a decorative
 * sphere.
 *
 * The page itself is public and contains no data. Every operational value is fetched from the
 * authenticated API with the Ax command token the owner enters, which is kept in `sessionStorage`
 * only — never in the HTML, a cookie, a URL or localStorage. A missing token, a 401, a 503 and a
 * network failure are all shown as themselves, so an unconfigured deployment can never look healthy.
 */

import { avatarClientSource } from "./ax-avatar.mjs";

export const CONTROL_CENTER_PATH = "/control";

const STYLES = `
:root{color-scheme:dark;--bg:#04070e;--panel:rgba(10,20,32,.82);--panel2:rgba(13,26,41,.92);--line:rgba(67,227,208,.22);--teal:#43e3d0;--teal2:#8ff6ea;--violet:#9d7bff;--text:#e9f7f8;--muted:#9fb6c4;--warn:#ffc861;--bad:#ff7a85;--good:#57e39b}
*{box-sizing:border-box}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
html,body{margin:0;min-height:100%}
body{background:var(--bg);color:var(--text);font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased;padding-bottom:calc(196px + env(safe-area-inset-bottom))}
#brain{position:fixed;inset:0;width:100%;height:100%;z-index:0;opacity:.92;pointer-events:none}
body::before{content:"";position:fixed;inset:0;z-index:0;pointer-events:none;background:radial-gradient(120% 80% at 50% 0%,rgba(24,58,74,.5) 0,transparent 60%),radial-gradient(80% 60% at 100% 100%,rgba(80,50,140,.28) 0,transparent 70%)}
header,main{position:relative;z-index:1}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:calc(14px + env(safe-area-inset-top)) 16px 12px}
.brand{display:flex;align-items:center;gap:10px;font-weight:800;letter-spacing:.14em;font-size:13px}
.mark{width:34px;height:34px;border-radius:12px;display:grid;place-items:center;background:linear-gradient(150deg,var(--teal),#3a6fd0);color:#04121a;font-weight:900;box-shadow:0 0 22px rgba(67,227,208,.45)}
.chip{display:inline-flex;align-items:center;gap:7px;border:1px solid var(--line);background:rgba(6,16,24,.75);border-radius:999px;padding:7px 11px;font-size:12.5px;color:var(--muted);white-space:nowrap}
.dot{width:8px;height:8px;border-radius:50%;background:var(--muted);box-shadow:0 0 10px currentColor}
.dot.ok{background:var(--good)}.dot.warn{background:var(--warn)}.dot.bad{background:var(--bad)}
main{padding:0 16px 24px;max-width:760px;margin:0 auto}
h1{font-size:19px;letter-spacing:.02em;margin:6px 0 2px}
.sub{color:var(--muted);font-size:13.5px;margin:0 0 16px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:18px;padding:16px;margin-bottom:12px;backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);box-shadow:0 18px 50px rgba(0,0,0,.35)}
.card h2{font-size:15px;margin:0 0 10px;letter-spacing:.06em;text-transform:uppercase;color:var(--teal2)}
.row{display:flex;justify-content:space-between;gap:12px;padding:9px 0;border-bottom:1px solid rgba(255,255,255,.06);font-size:14.5px}
.row:last-child{border-bottom:0}
.row .k{color:var(--muted)}
.row .v{text-align:right;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px}
.muted{color:var(--muted)}
.small{font-size:12.5px}
.big{font-size:26px;font-weight:800;letter-spacing:-.02em}
.pill{display:inline-block;border-radius:999px;padding:3px 9px;font-size:11.5px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;border:1px solid var(--line);color:var(--teal2)}
.pill.good{color:var(--good);border-color:rgba(87,227,155,.4)}
.pill.warn{color:var(--warn);border-color:rgba(255,200,97,.4)}
.pill.bad{color:var(--bad);border-color:rgba(255,122,133,.4)}
button{font:inherit}
.btn{appearance:none;border:1px solid var(--line);background:linear-gradient(160deg,rgba(67,227,208,.16),rgba(67,227,208,.05));color:var(--text);border-radius:12px;padding:12px 15px;font-weight:700;min-height:46px;cursor:pointer}
.btn.primary{background:linear-gradient(160deg,var(--teal),#2fb7c9);color:#03141b;border-color:transparent}
.btn.ghost{background:transparent}
.btn.danger{background:rgba(255,122,133,.12);border-color:rgba(255,122,133,.4);color:#ffd9dd}
.btn:disabled{opacity:.5;cursor:not-allowed}
.btn:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:3px solid var(--teal);outline-offset:2px}
label{display:block;font-size:12.5px;color:var(--muted);margin:10px 0 5px;letter-spacing:.04em;text-transform:uppercase}
input,textarea,select{width:100%;background:rgba(4,10,17,.85);border:1px solid var(--line);border-radius:12px;color:var(--text);padding:12px 13px;font-size:16px;min-height:46px}
textarea{min-height:96px;resize:vertical}
.actions{display:flex;gap:9px;flex-wrap:wrap;margin-top:12px}
.list{display:grid;gap:9px}
.item{border:1px solid rgba(255,255,255,.08);background:var(--panel2);border-radius:13px;padding:12px}
.item .top{display:flex;justify-content:space-between;gap:10px;align-items:flex-start}
.item p{margin:6px 0 0;font-size:13.5px;color:var(--muted);overflow-wrap:anywhere}
.item ul{margin:8px 0 0;padding-left:18px;font-size:13px;color:var(--muted)}
.empty{border:1px dashed rgba(255,255,255,.16);border-radius:13px;padding:16px;color:var(--muted);font-size:13.5px;text-align:center}
.error{border:1px solid rgba(255,122,133,.35);background:rgba(255,122,133,.08);border-radius:13px;padding:13px;font-size:13.5px;color:#ffd9dd}
.line{height:1px;background:rgba(255,255,255,.08);margin:12px 0}
details summary{cursor:pointer;color:var(--teal2);font-size:13.5px;padding:6px 0}
nav{position:fixed;left:0;right:0;bottom:0;z-index:5;display:grid;grid-template-columns:repeat(auto-fit,minmax(56px,1fr));grid-auto-rows:auto;gap:2px;background:rgba(5,11,18,.96);border-top:1px solid var(--line);padding:7px 6px calc(7px + env(safe-area-inset-bottom));backdrop-filter:blur(18px)}
nav button{appearance:none;background:transparent;border:0;color:var(--muted);padding:4px 2px;border-radius:11px;font-size:10.5px;font-weight:700;letter-spacing:.02em;min-height:52px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;cursor:pointer}
nav button[aria-selected="true"]{color:var(--teal2);background:rgba(67,227,208,.1)}
nav svg{width:20px;height:20px;stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
#gate{position:fixed;inset:0;z-index:20;display:grid;place-items:center;padding:20px;background:rgba(3,7,12,.88);backdrop-filter:blur(8px)}
#gate .sheet{width:min(420px,100%);background:var(--panel2);border:1px solid var(--line);border-radius:20px;padding:20px;box-shadow:0 30px 80px rgba(0,0,0,.6)}
#gate.hidden{display:none}
#toast{position:fixed;left:16px;right:16px;bottom:calc(158px + env(safe-area-inset-bottom));z-index:30;background:rgba(10,25,36,.96);border:1px solid var(--line);border-radius:13px;padding:12px 14px;font-size:13.5px;color:var(--text);transform:translateY(140%);transition:transform .22s ease}
#toast.show{transform:none}
@media(min-width:720px){nav{grid-template-columns:repeat(auto-fit,minmax(68px,1fr));max-width:1040px;margin:0 auto;border-radius:18px 18px 0 0;border:1px solid var(--line)}body{padding-bottom:96px}}
#avatar-wrap{position:relative;z-index:1;max-width:760px;margin:0 auto;padding:0 16px 8px;text-align:center}
#avatar-wrap[hidden]{display:none}
#avatar-wrap canvas{display:block;width:100%;max-width:420px;height:260px;margin:0 auto}
#avatar-wrap p{margin:2px 0 0;font-size:13px;color:var(--muted);overflow-wrap:anywhere}
@media(prefers-reduced-motion:reduce){#brain{opacity:.35}}
`;

const ICONS = {
  home: '<path d="M4 11l8-7 8 7v9h-6v-6h-4v6H4z"/>',
  chat: '<path d="M4 5h16v11H9l-5 4z"/>',
  workers: '<circle cx="12" cy="8" r="3.2"/><path d="M5 20c0-3.4 3.1-5.4 7-5.4s7 2 7 5.4"/>',
  tasks: '<path d="M4 6h16M4 12h16M4 18h10"/>',
  memory: '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6"/>',
  approvals: '<path d="M5 13l4 4 10-11"/>',
  missions: '<path d="M4 19V5m0 14h16M8 15V9m4 6V7m4 8v-4"/>',
  agents: '<circle cx="7" cy="7" r="2.4"/><circle cx="17" cy="7" r="2.4"/><circle cx="12" cy="17" r="2.4"/><path d="M9 8.4l2 6M15 8.4l-2 6M9.4 7h5.2"/>',
  device: '<rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M10.5 18h3"/>',
  recovery: '<path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 4v5h-5"/>',
  security: '<path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z"/><path d="M9 12l2 2 4-4"/>',
  health: '<path d="M3 12h4l2-5 3 10 2-5h7"/>',
  control: '<path d="M6 5v14M18 5v14"/><rect x="3" y="8" width="6" height="5" rx="1.5"/><rect x="15" y="11" width="6" height="5" rx="1.5"/>',
  test: '<path d="M9 3h6M10 3v5l-5 9a2 2 0 0 0 1.8 3h10.4A2 2 0 0 0 19 17l-5-9V3"/><path d="M7.5 14h9"/>',
  browser: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M7 6.5h.01M10 6.5h.01"/>',
  cockpit: '<circle cx="12" cy="12" r="8"/><path d="M12 12l4-3M12 4v2M20 12h-2M12 20v-2M4 12h2"/>',
  home: '<path d="M4 11l8-7 8 7"/><path d="M6 10v10h12V10"/>',
  test: '<path d="M9 3h6M10 3v5l-5 9a3 3 0 0 0 2.7 4h8.6A3 3 0 0 0 19 17l-5-9V3"/><path d="M7 14h10"/>'
};

function navButton(key, label) {
  return (
    '<button type="button" role="tab" data-tab="' + key + '" aria-selected="false" aria-controls="panel">' +
    '<svg viewBox="0 0 24 24" aria-hidden="true">' + ICONS[key] + "</svg><span>" + label + "</span></button>"
  );
}

export function renderControlCenter({ version = "unknown" } = {}) {
  return (
    "<!doctype html><html lang=\"en\"><head>" +
    '<meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
    '<meta name="theme-color" content="#04070e">' +
    '<meta name="robots" content="noindex,nofollow">' +
    '<meta name="description" content="Habitat Ax control center: live workers, tasks, memory, approvals, mission history and system health.">' +
    "<title>Habitat Ax · Control Center</title>" +
    "<style>" + STYLES + "</style></head><body>" +
    '<canvas id="brain" aria-hidden="true"></canvas>' +
    "<header><div class=\"brand\"><span class=\"mark\">H</span><span>HABITAT · NEXUS</span></div>" +
    '<span class="chip" id="activity" title="Active verified-state work. Idle means no unsettled mission was observed."><span class="dot" id="activity-dot"></span><span id="activity-text">idle</span></span>' +
    '<span class="chip" id="conn"><span class="dot" id="conn-dot"></span><span id="conn-text">Not connected</span></span></header>' +
    '<section id="avatar-wrap" hidden aria-label="AX presence"><canvas id="ax-avatar" aria-hidden="true" aria-describedby="ax-avatar-desc"></canvas><p id="avatar-caption">AX state not loaded</p><p id="ax-avatar-desc" class="sr-only">AX presence graphic. The verified connection state and its reason are written beside it; offline means no verified heartbeat, not an idle animation.</p></section>' +
    '<main><h1>Control center</h1><p class="sub" id="panel-sub">Live operational state. Nothing here is simulated.</p><div id="panel" role="tabpanel"></div></main>' +
    '<nav role="tablist" aria-label="Control center sections">' +
    navButton("home", "Home") + navButton("chat", "Chat") + navButton("workers", "Workers") + navButton("tasks", "Tasks") + navButton("memory", "Memory") +
    navButton("approvals", "Approvals") + navButton("missions", "Missions") + navButton("agents", "Agents") +
    navButton("device", "Device") + navButton("browser", "Browser") + navButton("cockpit", "Cockpit") + navButton("control", "Control") + navButton("test", "Test") + navButton("recovery", "Recovery") + navButton("security", "Security") + navButton("health", "Health") +
    "</nav>" +
    '<div id="gate"><div class="sheet" role="dialog" aria-modal="true" aria-labelledby="gate-title">' +
    '<h2 id="gate-title" style="margin:0 0 6px;font-size:18px">Connect to Ax</h2>' +
    '<p class="small muted" style="margin:0 0 6px">Enter the Ax command token for this service. It is kept in this tab\'s session memory only and is never written into the page.</p>' +
    '<label for="token">Ax command token</label><input id="token" type="password" autocomplete="off" spellcheck="false">' +
    '<p class="small muted" id="gate-error" style="color:#ffd9dd;min-height:18px;margin:8px 0 0"></p>' +
    '<div class="actions"><button class="btn primary" id="gate-connect" type="button">Connect</button>' +
    '<button class="btn ghost" id="gate-demo" type="button">View health without a token</button></div>' +
    '<p class="small muted" style="margin:12px 0 0">Version ' + String(version).replace(/[^0-9A-Za-z._-]/g, "") + "</p>" +
    "</div></div>" +
    '<div id="toast" role="status" aria-live="polite"></div>' +
    '<script src="/control/app.js"></script></body></html>'
  );
}

/**
 * The browser application. Written as a real function so `node --check` validates it, then shipped
 * with `.toString()`. It must not reference anything Node-only.
 */
function clientApp() {
  "use strict";
  const TOKEN_KEY = "habitat.ax.token";
  // The Ax gateway (/ax/v1/*) authenticates axg_ client tokens, never this command token. Keeping
  // the two in separate session slots is what stops one surface's credential being sent to the other.
  const GATEWAY_TOKEN_KEY = "habitat.ax.gateway.token";
  const OWNER_ID_KEY = "habitat.owner.id";
  const OWNER_TOKEN_KEY = "habitat.owner.token";
  const TABS = ["home", "chat", "workers", "tasks", "memory", "approvals", "missions", "agents", "device", "browser", "cockpit", "control", "test", "recovery", "security", "health"];
  const state = { tab: "home", timer: null, busy: false };

  const $ = id => document.getElementById(id);
  const panel = $("panel");
  const toast = $("toast");

  function token() { return sessionStorage.getItem(TOKEN_KEY) || ""; }
  function gatewayToken() { return sessionStorage.getItem(GATEWAY_TOKEN_KEY) || ""; }
  function ownerCreds() {
    return { id: sessionStorage.getItem(OWNER_ID_KEY) || "", token: sessionStorage.getItem(OWNER_TOKEN_KEY) || "" };
  }

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = String(value);
      else if (key === "html") node.innerHTML = value; // only ever used with constants from this file
      else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, String(value));
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.appendChild(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
    }
    return node;
  }

  function notify(message) {
    toast.textContent = message;
    toast.classList.add("show");
    clearTimeout(notify.timer);
    notify.timer = setTimeout(() => toast.classList.remove("show"), 3600);
  }

  async function api(path, options) {
    const opts = options || {};
    if (!token()) {
      const error = new Error("This tab is not connected to Ax.");
      error.code = "locked";
      throw error;
    }
    const response = await fetch(path, {
      method: opts.method || "GET",
      headers: Object.assign({ authorization: "Bearer " + token(), "content-type": "application/json" }, opts.headers || {}),
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      cache: "no-store"
    });
    let data = {};
    try { data = await response.json(); } catch { data = {}; }
    if (!response.ok || data.ok === false) {
      state.readFailure = true;
      const error = new Error(data.error || ("HTTP " + response.status));
      error.code = data.code || ("http_" + response.status);
      error.status = response.status;
      throw error;
    }
    state.readCount += 1;
    return data;
  }

  /**
   * Read the Ax gateway surface with its own credential.
   *
   * The gateway resolves an `axg_<client>_<secret>` client token against durable storage and checks a
   * scope per route. It has never accepted the operator's /ax/command token; sending one there could
   * only ever produce gateway_token_invalid. With no gateway token this refuses locally and makes no
   * request, so a missing credential is reported as a missing credential.
   */
  async function gatewayApi(path, options) {
    const secret = gatewayToken();
    if (!secret) {
      const missing = new Error("A gateway client token with the required scope is needed for this view.");
      missing.code = "gateway_credential_missing";
      throw missing;
    }
    const opts = options || {};
    const response = await fetch(path, {
      method: opts.method || "GET",
      headers: Object.assign({ authorization: "Bearer " + secret, "content-type": "application/json" }, opts.headers || {}),
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      cache: "no-store"
    });
    let data = {};
    try { data = await response.json(); } catch { data = {}; }
    if (!response.ok || data.ok === false) {
      const error = new Error(data.error || ("HTTP " + response.status));
      error.code = data.code || ("http_" + response.status);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  /** An honest ask for the gateway credential, shown instead of a request that is certain to 401. */
  function gatewayCredentialCard(scopes) {
    const card = el("div", { class: "card" }, el("h2", { text: "Gateway credential needed" }),
      el("p", { class: "muted", text: "This view reads the Ax gateway, which authenticates its own client token against durable storage. It needs a token with " + scopes + "; the Ax command token cannot read it." }),
      el("p", { class: "small muted", text: "Nothing was requested, so nothing here is an outage or a timeout. The token is kept in this tab's session memory only." }),
      el("label", { for: "gateway-token", text: "Ax gateway token" }),
      el("input", { id: "gateway-token", type: "password", autocomplete: "off", spellcheck: "false" }));
    const failure = el("p", { class: "small muted", id: "gateway-error", style: "color:#ffd9dd;min-height:18px;margin:8px 0 0" });
    card.appendChild(failure);
    card.appendChild(el("div", { class: "actions" }, el("button", {
      class: "btn primary", type: "button", text: "Use this token",
      onclick: () => {
        const value = ($("gateway-token").value || "").trim();
        if (!value) { failure.textContent = "Enter the gateway client token."; return; }
        sessionStorage.setItem(GATEWAY_TOKEN_KEY, value);
        failure.textContent = "";
        notify("Gateway token set for this tab.");
        render();
      }
    })));
    return card;
  }

  async function ownerApi(path, options) {
    const creds = ownerCreds();
    if (!creds.id || !creds.token) {
      const error = new Error("Owner device id and token are required for this action.");
      error.code = "owner_required";
      throw error;
    }
    return api(path, Object.assign({}, options, {
      headers: Object.assign({ "x-owner-device-id": creds.id, "x-owner-device-token": creds.token }, (options && options.headers) || {})
    }));
  }

  function setConnection(kind, text) {
    $("conn-dot").className = "dot " + kind;
    $("conn-text").textContent = text;
  }

  /**
   * The brain's activity follows observed runs, never a timer. With no unsettled run it says idle;
   * the visual itself keeps a slow idle rotation, which is a visual, not a claim of work.
   */
  function setActivity(activeRuns, detail) {
    const count = Math.max(0, Number(activeRuns) || 0);
    window.__habitatActivity = { level: Math.min(1, count / 3), activeRuns: count, detail: detail || null, at: Date.now() };
    const text = $("activity-text");
    if (text) text.textContent = count ? count + " active" : "idle";
    const dot = $("activity-dot");
    if (dot) dot.className = "dot " + (count ? "ok" : "");
  }

  function statusClass(value) {
    const text = String(value || "").toLowerCase();
    if (["ok", "ready", "reachable", "available", "completed", "verified", "delivered", "true", "running", "healthy", "active", "allowed"].includes(text)) return "good";
    if (["pending", "recorded", "needs_approval", "requires_approval", "warn", "unchecked", "not_checked", "partial", "degraded", "stale", "unknown", "never_run", "awaiting_approval"].includes(text)) return "warn";
    if (["failed", "error", "unreachable", "unavailable", "not_configured", "denied", "expired", "offline"].includes(text)) return "bad";
    return "";
  }

  function errorCard(error) {
    const code = error && error.code ? error.code : "request_failed";
    const message = error && error.message ? error.message : "The request could not be completed.";
    if (code === "locked" || (error && error.status === 401 && code === "invalid_token")) {
      return el("div", { class: "card" },
        el("h2", { text: "Locked" }),
        el("p", { class: "muted", text: "This tab has no Ax command token, or the token was refused. Reconnect to continue." }),
        el("div", { class: "actions" }, el("button", { class: "btn primary", type: "button", text: "Reconnect", onclick: showGate })));
    }
    if (code === "owner_required") {
      return el("div", { class: "error", text: "This action needs the owner device credential. Open Memory → Owner controls and add the paired device id and token." });
    }
    return el("div", { class: "error" },
      el("strong", { text: code }),
      el("div", { text: message }),
      el("p", { class: "small muted", style: "margin:8px 0 0", text: "Nothing is being shown as healthy while this read is failing." }));
  }

  function loading(label) {
    return el("div", { class: "empty", text: label || "Reading live state…" });
  }

  function row(label, value, cls) {
    return el("div", { class: "row" }, el("span", { class: "k", text: label }), el("span", { class: "v " + (cls || ""), text: value }));
  }

  function pill(text) {
    return el("span", { class: "pill " + statusClass(text), text: String(text) });
  }

  async function render() {
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
    panel.replaceChildren(loading());
    const avatarWrap = $("avatar-wrap");
    if (avatarWrap) avatarWrap.hidden = state.tab !== "home";
    state.readCount = 0;
    state.readFailure = false;
    const sub = $("panel-sub");
    const labels = {
      home: "AX presence, readiness and the state that matters right now.",
      test: "Safe, sandbox-tagged acceptance scenarios. Nothing here touches production.",
      chat: "Command Ax, then follow the run it creates.",
      workers: "The NEXUS executor, its heartbeat and its queue.",
      tasks: "Every command task, read from durable storage.",
      memory: "Approved memory with provenance, confidence and history.",
      approvals: "Owner-gated actions waiting for authorization.",
      missions: "Reconstructed from durable run records and notifications.",
      agents: "Capability manifests: implemented and available are different claims.",
      device: "Topology and pairing state of the paired phone, with each state derived separately.",
      cockpit: "Ax, the AI provider, the durable working session and supervision — each state read separately.",
      control: "Execution control: pause, resume, emergency stop, approvals and the exception feed. Every action shows the server's confirmed state.",
      recovery: "Durable incidents, the scheduler lease and the reversible repairs the owner can authorize.",
      security: "Append-only security audit with hash-chain integrity.",
      health: "Probe results, provider configuration and subsystem status."
    };
    sub.textContent = labels[state.tab] || "";
    try {
      await renderers[state.tab]();
      if (!token()) setConnection("warn", "Read-only");
      else if (state.readFailure) setConnection("bad", "Degraded");
      else if (state.readCount > 0) setConnection("ok", "Connected");
      else setConnection("warn", "Unverified");
    } catch (error) {
      panel.replaceChildren(errorCard(error));
      setConnection("bad", error && error.status === 401 ? "Token refused" : "Degraded");
      setActivity(0, "state unavailable");
    }
    const periodic = state.tab !== "chat" && state.tab !== "memory";
    if (periodic && token()) state.timer = setInterval(() => { if (!state.busy) render(); }, 15000);
  }

  async function renderChat() {
    const form = el("form", { class: "card" },
      el("h2", { text: "Command Ax" }),
      el("label", { for: "objective", text: "Objective" }),
      el("textarea", { id: "objective", placeholder: "Describe the outcome. Ax plans it, NEXUS executes it, evidence decides success.", maxlength: "2000", required: "required" }),
      el("div", { class: "actions" },
        el("button", { class: "btn primary", type: "submit", text: "Plan and run" }),
        el("button", { class: "btn ghost", type: "button", text: "Refresh runs", onclick: () => refreshRuns() })));
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const objective = form.querySelector("#objective").value.trim();
      if (!objective) return;
      const button = form.querySelector("button[type=submit]");
      button.disabled = true;
      button.textContent = "Planning…";
      try {
        const data = await api("/ax/command/runs", { method: "POST", body: { objective: objective } });
        notify("Run " + data.run.id + ": " + data.run.status);
        render();
      } catch (error) {
        panel.replaceChildren(form, errorCard(error));
      } finally {
        button.disabled = false;
        button.textContent = "Plan and run";
      }
    });
    panel.replaceChildren(form);
    const runsCard = el("div", { class: "card" }, el("h2", { text: "Recent runs" }), loading());
    panel.appendChild(runsCard);
    await refreshRuns(runsCard);
  }

  async function refreshRuns(card) {
    const target = card || panel.querySelector(".card:last-child");
    if (!target) return;
    try {
              const data = await api("/ax/command/runs?limit=8");
        setActivity((data.runs || []).filter(run => run && !run.settled).length);
      target.replaceChildren(el("h2", { text: "Recent runs" }), missionList(data.runs || [], true));
    } catch (error) {
      target.replaceChildren(el("h2", { text: "Recent runs" }), errorCard(error));
    }
  }

  function missionList(runs, compact) {
    if (!runs.length) return el("div", { class: "empty", text: "No runs recorded yet. A run is created only when you command Ax." });
    const list = el("div", { class: "list" });
    for (const run of runs) {
      const head = el("div", { class: "top" },
        el("strong", { class: "mono", text: run.id }),
        pill(run.status || "unknown"));
      const item = el("div", { class: "item" }, head, el("p", { text: run.objective || "" }));
      const facts = [];
      if (run.verified) facts.push("verified");
      if (run.costUsd !== undefined) facts.push("cost $" + Number(run.costUsd || 0).toFixed(4));
      if (run.model) facts.push(run.model);
      if (run.memory && run.memory.recalled) facts.push(run.memory.recalled + " memories");
      if (run.recoveries) facts.push(run.recoveries + " recoveries");
      if (facts.length) item.appendChild(el("p", { class: "small muted", text: facts.join(" · ") }));
      if (!compact && Array.isArray(run.steps) && run.steps.length) {
        const steps = el("ul");
        for (const step of run.steps) {
          steps.appendChild(el("li", { text: (step.adapter || "step " + step.index) + " — " + step.status + (step.verified ? " ✓ verified" : "") }));
        }
        item.appendChild(steps);
      }
      if (!compact && run.error) item.appendChild(el("p", { class: "small", text: run.error }));
      list.appendChild(item);
    }
    return list;
  }

  async function renderWorkers() {
    const data = await api("/ax/command/presence");
    const presence = data.presence || {};
    panel.replaceChildren(
      el("div", { class: "card" },
        el("h2", { text: "Executor" }),
        row("Reachable", presence.reachable ? "yes" : "no", presence.reachable ? "good" : "bad"),
        row("Configured", presence.executor && presence.executor.configured ? "yes" : "no"),
        row("Started", presence.executor && presence.executor.started ? "yes" : "no"),
        row("State", (presence.executor && presence.executor.state) || "unknown", statusClass(presence.executor && presence.executor.state)),
        row("Why not running", (presence.executor && presence.executor.reason) || "—"),
        row("Can execute", presence.canExecute ? "yes" : "no", presence.canExecute ? "good" : "warn")),
      el("div", { class: "card" },
        el("h2", { text: "Heartbeat" }),
        row("Verified", presence.heartbeat && presence.heartbeat.verified ? "yes" : "no", presence.heartbeat && presence.heartbeat.verified ? "good" : "bad"),
        row("Live workers", String((presence.heartbeat && presence.heartbeat.liveWorkers) || 0)),
        row("Last heartbeat", presence.heartbeat && presence.heartbeat.lastHeartbeatAgeSeconds !== null ? Number(presence.heartbeat.lastHeartbeatAgeSeconds).toFixed(1) + "s ago" : "none"),
        row("Asleep", presence.heartbeat && presence.heartbeat.asleep ? "yes" : "no")),
      el("div", { class: "card" },
        el("h2", { text: "Queue" }),
        presence.queue && presence.queue.ok
          ? el("div", {}, row("Waiting", String(presence.queue.waiting ?? "0")), row("Claimed", String(presence.queue.claimed ?? "0")), row("Stale", String(presence.queue.stale ?? "0")))
          : el("div", { class: "error", text: "Queue unavailable: " + ((presence.queue && presence.queue.error) || "no report") })),
      el("p", { class: "small muted", text: "Observed " + (presence.observedAt || "unknown") + ". A worker is listed only if the backend reported it." }));
  }

  async function renderTasks() {
    const data = await api("/ax/command/tasks?limit=50");
    const tasks = data.tasks || [];
    const groups = new Map();
    for (const task of tasks) {
      const status = task.status || "unknown";
      if (!groups.has(status)) groups.set(status, []);
      groups.get(status).push(task);
    }
    if (!tasks.length) {
      panel.replaceChildren(el("div", { class: "card" }, el("h2", { text: "Tasks" }), el("div", { class: "empty", text: "No command tasks exist. Ax creates one only when it delegates work." })));
      return;
    }
    const cards = [el("div", { class: "card" }, el("h2", { text: "Summary" }), row("Total", String(tasks.length)), row("Count", String(data.count ?? tasks.length)))];
    for (const [status, items] of groups) {
      const card = el("div", { class: "card" }, el("h2", {}, "Tasks · ", pill(status)));
      const list = el("div", { class: "list" });
      for (const task of items) {
        const item = el("div", { class: "item" },
          el("div", { class: "top" }, el("strong", { class: "mono", text: task.id }), pill(task.status)),
          el("p", { text: task.objective || "" }));
        const meta = [];
        if (task.adapter) meta.push("adapter " + task.adapter);
        if (task.attempts) meta.push(task.attempts + " attempts");
        if (task.claimedBy) meta.push(task.claimedBy);
        if (meta.length) item.appendChild(el("p", { class: "small muted", text: meta.join(" · ") }));
        if (task.error) item.appendChild(el("p", { class: "small", text: task.error }));
        list.appendChild(item);
      }
      card.appendChild(list);
      cards.push(card);
    }
    panel.replaceChildren(...cards);
  }

  async function renderApprovals() {
    const tasks = await api("/ax/command/tasks?status=needs_approval&limit=50");
    const runs = await api("/ax/command/runs?limit=20");
    const waiting = (runs.runs || []).filter(run => run.status === "needs_approval");
    const card = el("div", { class: "card" }, el("h2", { text: "Task approvals" }));
    if (!(tasks.tasks || []).length) card.appendChild(el("div", { class: "empty", text: "No task is awaiting approval." }));
    else {
      const list = el("div", { class: "list" });
      for (const task of tasks.tasks) {
        const item = el("div", { class: "item" },
          el("div", { class: "top" }, el("strong", { class: "mono", text: task.id }), pill("needs_approval")),
          el("p", { text: task.objective || "" }));
        const reasons = (task.approvals || []).map(entry => entry.reason).filter(Boolean);
        if (reasons.length) item.appendChild(el("p", { class: "small muted", text: reasons[reasons.length - 1] }));
        const buttons = el("div", { class: "actions" },
          el("button", { class: "btn primary", type: "button", text: "Approve", onclick: () => decide("approve", task.id) }),
          el("button", { class: "btn danger", type: "button", text: "Deny", onclick: () => decide("deny", task.id) }));
        item.appendChild(buttons);
        list.appendChild(item);
      }
      card.appendChild(list);
    }
    const runCard = el("div", { class: "card" }, el("h2", { text: "Run approvals" }));
    runCard.appendChild(waiting.length ? missionList(waiting, false) : el("div", { class: "empty", text: "No run is waiting for approval." }));
    runCard.appendChild(el("p", { class: "small muted", text: "Ax cannot approve its own plan. Approval requires the paired owner device credential, kept in this tab only." }));
    panel.replaceChildren(card, runCard);
  }

  async function decide(kind, taskId) {
    try {
      await ownerApi("/ax/command/tasks/" + encodeURIComponent(taskId) + "/" + kind, { method: "POST", body: kind === "deny" ? { reason: "Denied by owner in control center" } : {} });
      notify("Task " + taskId + " " + (kind === "approve" ? "approved" : "denied"));
      render();
    } catch (error) {
      notify(error.code === "owner_required" ? "Owner credential required: Memory → Owner controls" : (error.code || "failed"));
      panel.replaceChildren(errorCard(error));
    }
  }

  async function renderMemory() {
    const stats = await api("/ax/command/memory/stats");
    const statCard = el("div", { class: "card" }, el("h2", { text: "Memory store" }),
      row("Active entries", String(stats.stats && stats.stats.active || 0)),
      row("Deleted entries", String(stats.stats && stats.stats.deleted || 0)),
      row("Kinds in use", String(Object.keys((stats.stats && stats.stats.byKind) || {}).length)));
    let insightsCard;
    try {
      const insights = await api("/ax/command/memory/insights?q=" + encodeURIComponent("project decisions"));
      const report = insights.insights || {};
      insightsCard = el("div", { class: "card" }, el("h2", { text: "Memory health" }),
        row("Records assessed", String(report.total || 0)),
        row("Stale (review due)", String((report.stale || []).length), (report.stale || []).length ? "warn" : "good"),
        row("Expiring within 7 days", String((report.expiringSoon || []).length)),
        row("Possible conflicts", String((report.conflicts || []).length), (report.conflicts || []).length ? "bad" : "good"));
      for (const conflict of (report.conflicts || []).slice(0, 3)) {
        insightsCard.appendChild(el("p", { class: "small", text: conflict.kind + ": " + conflict.a.key + " vs " + conflict.b.key + " — owner review required" }));
      }
      insightsCard.appendChild(el("p", { class: "small muted", text: "Lexical ranking only. Conflicts are surfaced, never overwritten; an expiry date is a review reminder, not an automatic deletion." }));
    } catch (error) {
      insightsCard = el("div", { class: "card" }, el("h2", { text: "Memory health" }), errorCard(error));
    }
    const search = el("form", { class: "card" },
      el("h2", { text: "Search" }),
      el("label", { for: "mem-q", text: "Statement, key or tag" }),
      el("input", { id: "mem-q", type: "search", placeholder: "e.g. task engine, deployment, preference" }),
      el("div", { class: "actions" }, el("button", { class: "btn primary", type: "submit", text: "Search approved memory" })));
    const results = el("div", { class: "card" }, el("h2", { text: "Results" }), el("div", { class: "empty", text: "Search to read approved entries. Imported claims are labelled as claims, never as facts." }));
    search.addEventListener("submit", async event => {
      event.preventDefault();
      const query = search.querySelector("#mem-q").value.trim();
      results.replaceChildren(el("h2", { text: "Results" }), loading("Searching…"));
      try {
        const data = await api("/ax/command/memory/search?q=" + encodeURIComponent(query) + "&limit=25");
        const entries = data.results || [];
        results.replaceChildren(el("h2", { text: "Results · " + entries.length }), entries.length
          ? el("div", { class: "list" }, ...entries.map(entry => {
              const item = el("div", { class: "item" },
                el("div", { class: "top" }, el("strong", { text: entry.key }), pill(entry.kind)),
                el("p", { text: entry.statement }));
              const prov = entry.provenance || {};
              item.appendChild(el("p", { class: "small muted", text: [prov.source, "confidence " + (entry.confidence === null || entry.confidence === undefined ? "n/a" : entry.confidence), "v" + entry.version].join(" · ") }));
              if (prov.ref) item.appendChild(el("p", { class: "small mono muted", text: prov.ref }));
              return item;
            }))
          : el("div", { class: "empty", text: "No active memory matched that query." }));
      } catch (error) {
        results.replaceChildren(el("h2", { text: "Results" }), errorCard(error));
      }
    });
    const owner = el("details", { class: "card" },
      el("summary", { text: "Owner controls" }),
      el("p", { class: "small muted", text: "Deletion and verified-fact writes require the paired owner device credential. It stays in this tab." }),
      el("label", { for: "owner-id", text: "Owner device id" }),
      el("input", { id: "owner-id", autocomplete: "off", value: ownerCreds().id }),
      el("label", { for: "owner-token", text: "Owner device token" }),
      el("input", { id: "owner-token", type: "password", autocomplete: "off", value: ownerCreds().token }),
      el("div", { class: "actions" }, el("button", { class: "btn", type: "button", text: "Save in this tab", onclick: () => {
        sessionStorage.setItem(OWNER_ID_KEY, $("owner-id").value.trim());
        sessionStorage.setItem(OWNER_TOKEN_KEY, $("owner-token").value.trim());
        notify("Owner credential stored for this tab");
      } })));
    panel.replaceChildren(statCard, insightsCard, search, results, owner);
  }

  async function renderObjectiveDetail(id) {
    const back = el("div", { class: "actions" }, el("button", { class: "btn ghost", type: "button", text: "← Missions", onclick: () => selectTab("missions") }));
    let data;
    try {
      data = await api("/ax/command/objectives/" + encodeURIComponent(id));
    } catch (error) {
      panel.replaceChildren(back, errorCard(error));
      return;
    }
    const objective = data.objective;
    const accounting = data.accounting || {};
    if (!objective) {
      panel.replaceChildren(back, el("div", { class: "card" }, el("div", { class: "empty", text: "No objective with that id." })));
      return;
    }
    const header = el("div", { class: "card" },
      el("div", { class: "top" }, el("h2", { text: "Objective" }), pill(objective.status)),
      el("p", { text: objective.objective }),
      row("Id", objective.id),
      row("Project", objective.project),
      row("Priority", objective.priority),
      row("Created", objective.createdAt),
      row("Updated", objective.updatedAt),
      row("Criteria met", (objective.criteria || []).filter(item => item.met).length + "/" + (objective.criteria || []).filter(item => item.required).length, objective.verification && objective.verification.verified ? "good" : "warn"));
    const budget = el("div", { class: "card" }, el("h2", { text: "Budget and children" }),
      row("Limit", "$" + Number(accounting.limitUsd || 0).toFixed(4)),
      row("Reserved", "$" + Number(accounting.reservedUsd || 0).toFixed(4)),
      row("Spent", "$" + Number(accounting.spentUsd || 0).toFixed(4)),
      row("Remaining", "$" + Number(accounting.remainingUsd || 0).toFixed(4), Number(accounting.remainingUsd || 0) > 0 ? "good" : "bad"),
      el("p", { class: "small muted", text: "Every child execution is reserved before it starts and settled exactly once. A released or settled execution stays in history." }));
    const executions = accounting.executions || [];
    budget.appendChild(executions.length ? el("div", { class: "list" }, ...executions.map(execution => el("div", { class: "item" },
      el("div", { class: "top" }, el("strong", { text: execution.runId || execution.executionId }), pill(execution.status)),
      el("p", { class: "small muted", text: "agent " + (execution.agentId || "unassigned") + " · reserved $" + Number(execution.reservedUsd || 0).toFixed(4) + " · actual $" + Number(execution.actualUsd || 0).toFixed(4) + (execution.settledAt ? " · settled " + execution.settledAt : "") })
    ))) : el("div", { class: "empty", text: "No child execution has been reserved." }));
    const criteria = el("div", { class: "card" }, el("h2", { text: "Acceptance criteria" }));
    for (const criterion of objective.criteria || []) {
      criteria.appendChild(row(criterion.id + (criterion.required ? "" : " (optional)"), (criterion.met ? "met — " : "unmet — ") + criterion.statement, criterion.met ? "good" : "warn"));
    }
    if (objective.verification) criteria.appendChild(el("p", { class: "small muted", text: "Verification: " + (objective.verification.verified ? "passed" : "not passed") + " at " + (objective.verification.checkedAt || "never") + (objective.verification.unmet && objective.verification.unmet.length ? " · unmet " + objective.verification.unmet.join(", ") : "") }));
    const tasks = el("div", { class: "card" }, el("h2", { text: "Linked tasks · " + (objective.execution?.tasks || []).length }));
    if (!(objective.execution?.tasks || []).length) tasks.appendChild(el("div", { class: "empty", text: "No task is attached yet." }));
    for (const task of objective.execution?.tasks || []) tasks.appendChild(row(task.taskId, (task.agent || "unassigned") + " · " + task.status));
    const evidence = el("div", { class: "card" }, el("h2", { text: "Evidence · " + (objective.evidence || []).length }));
    if (!(objective.evidence || []).length) evidence.appendChild(el("div", { class: "empty", text: "No evidence recorded. An objective cannot complete without it." }));
    for (const item of objective.evidence || []) {
      evidence.appendChild(el("div", { class: "item" }, el("div", { class: "top" }, el("strong", { text: item.id }), pill(item.source)), el("p", { text: item.summary }), item.taskId ? el("p", { class: "small mono muted", text: "task " + item.taskId }) : null));
    }
    const approval = el("div", { class: "card" }, el("h2", { text: "Approval" }),
      row("Required", objective.approval?.required ? "yes" : "no", objective.approval?.required ? "warn" : "good"),
      row("Approved", objective.approval?.approvedAt || "no"),
      row("Approved by", objective.approval?.approvedBy || "—"),
      row("Denied", objective.approval?.deniedAt || "no", objective.approval?.deniedAt ? "bad" : "good"));
    const checkpoints = el("div", { class: "card" }, el("h2", { text: "Checkpoints · " + (objective.checkpoints || []).length }));
    for (const checkpoint of (objective.checkpoints || []).slice(-8)) checkpoints.appendChild(el("p", { class: "small muted", text: checkpoint.at + " · " + checkpoint.note + (checkpoint.taskIds?.length ? " · tasks " + checkpoint.taskIds.join(", ") : "") }));
    panel.replaceChildren(back, header, budget, criteria, tasks, evidence, approval, checkpoints);
  }

  async function renderMissions() {
    const data = await api("/ax/command/history?limit=20");
    const missions = data.missions || [];
    const summary = data.summary || {};
    const summaryCard = el("div", { class: "card" }, el("h2", { text: "Mission summary" }),
      row("Missions", String(summary.total || 0)),
      row("Verified", String(summary.verified || 0), summary.verified ? "good" : ""),
      row("Failed", String(summary.failed || 0), summary.failed ? "bad" : ""),
      row("Recovered", String(summary.recovered || 0)),
      row("Total cost", "$" + Number(summary.costUsd || 0).toFixed(4)));
    let objectivesCard;
    try {
      const objectives = await api("/ax/command/objectives?limit=20");
      const items = objectives.objectives || [];
      objectivesCard = el("div", { class: "card" }, el("h2", { text: "Objectives · " + items.length }),
        el("p", { class: "small muted", text: "Durable mission lifecycles. Completion requires verified acceptance criteria; a plan cannot reach completed." }));
      if (!items.length) objectivesCard.appendChild(el("div", { class: "empty", text: "No objectives recorded. Create one through the API; this page does not invent missions." }));
      for (const item of items.slice(0, 8)) {
        const acct = item.accounting || {};
        objectivesCard.appendChild(el("div", { class: "row" },
          el("span", { class: "k" }, el("strong", { text: item.objective.slice(0, 90) }), el("div", { class: "small muted", text: item.id + " · criteria " + item.criteria.met + "/" + item.criteria.required + " · spent $" + Number(acct.spentUsd || 0).toFixed(4) + " of $" + Number(acct.limitUsd || 0).toFixed(4) + " · reserved $" + Number(acct.reservedUsd || 0).toFixed(4) })),
          el("span", { class: "v" }, pill(item.status), el("button", { class: "btn ghost", type: "button", text: "Open", onclick: () => renderObjectiveDetail(item.id) }))));
      }
    } catch (error) {
      objectivesCard = el("div", { class: "card" }, el("h2", { text: "Objectives" }), errorCard(error));
    }
    if (!missions.length) {
      panel.replaceChildren(summaryCard, objectivesCard, el("div", { class: "card" }, el("div", { class: "empty", text: "No mission history is recorded yet." })));
      return;
    }
    const list = el("div", { class: "list" });
    for (const mission of missions) {
      const details = el("details", { class: "item" },
        el("summary", {}, mission.objective + " — " + mission.status),
        el("p", { class: "small mono muted", text: mission.runId }),
        el("p", { class: "small muted", text: "Plan: " + mission.plan.length + " step(s) · steps: " + mission.steps.length + " · evidence: " + mission.evidence.length + " · cost $" + Number(mission.costUsd || 0).toFixed(4) + (mission.memory.used ? " · memory " + mission.memory.recalled : "") + (mission.recoveries ? " · recoveries " + mission.recoveries : "") }));
      if (mission.memory.citations.length) {
        details.appendChild(el("p", { class: "small muted", text: "Memory used: " + mission.memory.citations.map(cite => cite.key + " (v" + cite.version + ", " + cite.source + ")").join(", ") }));
      }
      if (mission.steps.length) {
        const ul = el("ul");
        for (const step of mission.steps) ul.appendChild(el("li", { text: (step.adapter || "step " + step.index) + " — " + step.status + (step.verified ? " ✓" : "") }));
        details.appendChild(ul);
      }
      if (mission.error) details.appendChild(el("p", { class: "small", text: mission.error }));
      if (mission.notifications.length) details.appendChild(el("p", { class: "small muted", text: "Notifications: " + mission.notifications.map(fact => fact.type + "[" + fact.status + "]").join(", ") }));
      list.appendChild(details);
    }
    const notifications = await api("/ax/command/notifications?limit=20");
    const notificationCard = el("div", { class: "card" }, el("h2", { text: "Notifications" }));
    const notes = notifications.notifications || [];
    notificationCard.appendChild(notes.length
      ? el("div", { class: "list" }, ...notes.map(note => el("div", { class: "item" },
          el("div", { class: "top" }, el("strong", { text: note.title }), pill(note.status)),
          el("p", { text: note.body }),
          el("p", { class: "small muted", text: note.channel + " · " + note.type + " · " + note.createdAt + (note.attempts ? " · attempts " + note.attempts : "") }))))
      : el("div", { class: "empty", text: "No notifications recorded. In-app records are the only delivery channel; no push provider is configured." }));
    panel.replaceChildren(summaryCard, objectivesCard, el("div", { class: "card" }, el("h2", { text: "Missions" }), list), notificationCard);
  }

  async function renderAgents() {
    const data = await api("/ax/command/agents");
    const intro = el("div", { class: "card" }, el("h2", { text: "Agent capability matrix" }),
      el("p", { class: "small muted", text: "Implemented means the handler exists in this build. Available means its dependency is mounted right now. Ax reviews every delegated result before using it." }));
    const matrix = el("div", { class: "list" });
    for (const agent of data.agents || []) {
      matrix.appendChild(el("details", { class: "item" },
        el("summary", {}, agent.name + " — " + (agent.available ? "available" : "needs " + (agent.missingCapability || "a dependency"))),
        el("p", { class: "small muted", text: agent.purpose }),
        row("Implemented", agent.implemented ? "yes" : "no", agent.implemented ? "good" : "bad"),
        row("Available", agent.available ? "yes" : "no", agent.available ? "good" : "warn"),
        row("Permissions", agent.permissions.join(", ")),
        row("Forbidden", agent.forbidden.join(", ")),
        el("p", { class: "small muted", text: agent.approvalRequired.length ? "Approval required: " + agent.approvalRequired.join(", ") : "No approval-gated action in this manifest." })));
    }
    panel.replaceChildren(intro, matrix,
      el("p", { class: "small muted", text: "Delegations recorded by this process: " + Number(data.delegations || 0) + " · max depth " + (data.limits ? data.limits.maxDepth : "?") + "." }));
  }

  async function renderDevice() {
    const [snapshot, capabilities] = await Promise.all([
      api("/ax/command/device/state"),
      api("/ax/command/device/capabilities")
    ]);
    const state = snapshot.state || {};
    const states = state.states || {};
    const connection = el("div", { class: "card" }, el("h2", { text: "Phone connection states" }),
      row("Device", state.deviceId || "none paired"),
      row("Last check-in", state.secondsSinceCheckIn === null || state.secondsSinceCheckIn === undefined ? "never" : state.secondsSinceCheckIn + "s ago"),
      row("Credential revoked", state.revoked ? "yes" : "no", state.revoked ? "bad" : "good"),
      el("p", { class: "small muted", text: "Each state is derived separately. Registered is not connected; a completed command is not an independent verification." }));
    for (const [key, value] of Object.entries(states)) {
      const label = key.replace(/([A-Z])/g, " $1");
      connection.appendChild(row(label, value.value + " — " + value.basis, value.value === "yes" ? "good" : value.value === "no" ? "bad" : "warn"));
    }
    const pairing = snapshot.pairing || null;
    const pairingCard = el("div", { class: "card" }, el("h2", { text: "Pairing audit" }),
      row("Stage", pairing ? pairing.stage : "not available", pairing ? statusClass(pairing.stage) : ""),
      row("Code returned", "never"),
      el("p", { class: "small muted", text: (pairing && pairing.ownerAction) || snapshot.guidance || "No pairing row to audit." }));
    const capabilityCard = el("div", { class: "card" }, el("h2", { text: "Phone capabilities" }));
    for (const capability of capabilities.capabilities || []) {
      capabilityCard.appendChild(row(capability.label, capability.implemented ? (capability.available ? "available" : "blocked: " + capability.blockedReason) : "not implemented" + (capability.requiresApproval ? " · approval required" : ""), capability.implemented && capability.available ? "good" : "warn"));
    }
    capabilityCard.appendChild(el("p", { class: "small muted", text: "Unimplemented actions are listed so Ax knows what the phone cannot do. The agent has no shell, file or messaging path." }));
    panel.replaceChildren(connection, pairingCard, capabilityCard);
  }

  async function schedulerCard() {
    const card = el("div", { class: "card" }, el("h2", { text: "Scheduler" }));
    let data;
    try {
      data = await api("/ax/command/scheduler/status");
    } catch (error) {
      card.appendChild(errorCard(error));
      return card;
    }
    const scheduler = data.scheduler || {};
    card.appendChild(row("Status", scheduler.status || "unknown", statusClass(scheduler.status)));
    card.appendChild(row("Last success", scheduler.lastSuccessAt || "never", scheduler.lastSuccessAt ? "" : "warn"));
    card.appendChild(row("Last start", scheduler.lastStartAt || "never"));
    card.appendChild(row("Missed ticks", scheduler.missedTicks === null || scheduler.missedTicks === undefined ? "unknown" : String(scheduler.missedTicks), Number(scheduler.missedTicks) > 1 ? "warn" : ""));
    card.appendChild(row("Lease", scheduler.lease ? (scheduler.leaseActive ? "held until " + scheduler.lease.expiresAt : "expired") : "free", scheduler.lease ? (scheduler.leaseActive ? "good" : "bad") : "good"));
    card.appendChild(row("Interval", Math.round(Number(scheduler.tickIntervalMs || 0) / 1000) + "s"));
    if (scheduler.lastDetail) card.appendChild(el("p", { class: "small muted", text: scheduler.lastDetail }));
    const tick = el("button", { class: "btn", type: "button", text: "Run tick now", onclick: async event => {
      const button = event.currentTarget;
      button.disabled = true;
      button.textContent = "Ticking…";
      try {
        const outcome = await api("/ax/command/scheduler/tick", { method: "POST", body: { trigger: "control-center" } });
        notify(outcome.ok ? "Tick completed: " + outcome.status + " · " + outcome.detail : "Tick refused: " + (outcome.code || "unknown"));
        render();
      } catch (error) {
        notify(error.code || "tick_failed");
        panel.replaceChildren(errorCard(error));
      }
    } });
    card.appendChild(el("div", { class: "actions" }, tick));
    card.appendChild(el("p", { class: "small muted", text: "An external scheduler calls the same endpoint with a scheduler token. A tick holds a durable lease, so two triggers cannot run one tick together." }));
    return card;
  }

  async function renderRecovery() {
    const data = await api("/ax/command/recovery/incidents?status=open");
    const scheduler = await schedulerCard();
    let healing = null;
    try {
      healing = await api("/ax/command/recovery/self-healing");
    } catch (error) {
      healing = { ok: false, code: error.code || "self_healing_unavailable" };
    }
    const scan = el("button", { class: "btn", type: "button", text: "Scan now", onclick: async event => {
      const button = event.currentTarget;
      button.disabled = true;
      button.textContent = "Scanning…";
      try {
        const report = await api("/ax/command/recovery/scan", { method: "POST" });
        const healingNote = report.selfHealing && report.selfHealing.ok
          ? " · self-healing observed " + (report.selfHealing.observations || []).length + " subsystem(s)"
          : "";
        notify("Scan observed " + report.report.findings.length + " finding(s)" + healingNote);
        render();
      } catch (error) {
        panel.replaceChildren(errorCard(error));
      }
    } });
    const intro = el("div", { class: "card" }, el("h2", { text: "Operational incidents" }),
      el("p", { class: "small muted", text: "Findings come from live probes. Repairs are limited to reversible actions; nothing here deploys, migrates, deletes data or changes a permission." }),
      el("div", { class: "actions" }, scan));
    const cards = [intro, scheduler];
    const healingClass = state => state === "HEALTHY" ? "good" : (state === "FAILED" || state === "DEGRADED") ? "bad" : "warn";
    if (healing && healing.ok) {
      const counts = healing.counts || {};
      const observations = el("div", { class: "card" }, el("h2", { text: "Self-healing observations" }),
        el("p", { class: "small muted", text: "Live observations from the existing status collector. UNKNOWN and NOT_CONFIGURED are never shown as healthy." }));
      observations.appendChild(row("Observed", (counts.healthy || 0) + " healthy · " + (counts.degraded || 0) + " degraded · " + (counts.failed || 0) + " failed · " + (counts.unknown || 0) + " unknown · " + (counts.notConfigured || 0) + " not configured", (counts.failed || 0) > 0 ? "bad" : (counts.degraded || 0) > 0 ? "warn" : "good"));
      for (const obs of healing.observations || []) {
        observations.appendChild(row(obs.subsystem, String(obs.state || "UNKNOWN") + " · " + (obs.source || "source unknown") + " · " + (obs.lastObservedAt || "never"), healingClass(obs.state)));
      }
      cards.push(observations);

      const proposalCard = el("div", { class: "card" }, el("h2", { text: "Repair proposals" }),
        el("p", { class: "small muted", text: "Each proposal names the target, evidence, risk, permission, postcondition and containment. Approval-required proposals cannot run from the Ax command token." }));
      const proposals = healing.proposals || [];
      if (!proposals.length) proposalCard.appendChild(el("p", { class: "small muted", text: "No repair proposal is open for an observed incident. Run Scan now to observe the live subsystems." }));
      for (const proposal of proposals) {
        const item = el("div", { class: "item" });
        item.appendChild(el("div", { class: "top" }, el("strong", { text: proposal.intendedAction }), pill(proposal.risk)));
        item.appendChild(el("p", { class: "small", text: "Target: " + proposal.subsystem + " · incident " + proposal.incidentId + " · diagnosis " + ((proposal.diagnosis && proposal.diagnosis.category) || "unknown") + " · " + proposal.status }));
        item.appendChild(el("p", { class: "small muted", text: "Why: " + (proposal.description || "") }));
        item.appendChild(el("p", { class: "small", text: "Success check: " + ((proposal.expectedResult && proposal.expectedResult.postcondition) || proposal.postcondition || "") }));
        item.appendChild(el("p", { class: "small muted", text: "Containment: " + (proposal.containment || "") + " · Timeout " + Math.round(Number(proposal.timeoutMs || 0) / 1000) + "s · Attempts " + proposal.maxAttempts + " · Cost $" + Number(proposal.estimatedCostUsd || 0).toFixed(2) }));
        item.appendChild(el("p", { class: "small", text: "Permission: " + proposal.permission + (proposal.requiresApproval ? " · owner approval required" : " · autonomous low-risk") }));
        if (proposal.execution) {
          item.appendChild(el("p", { class: "small muted", text: "Runtime execution: " + (proposal.execution.result || "recorded") + " · " + (proposal.execution.code || "") }));
        } else if (proposal.autonomous) {
          const run = el("button", { class: "btn", type: "button", text: "Run permitted repair", onclick: async () => {
            try {
              const outcome = await api("/ax/command/recovery/self-healing/proposals/" + encodeURIComponent(proposal.proposalId) + "/execute", { method: "POST" });
              notify(outcome.ok ? "Repair verified: " + outcome.code : "Repair stopped: " + (outcome.code || "failed"));
              render();
            } catch (error) {
              notify(error.code || "repair_failed");
            }
          } });
          item.appendChild(el("div", { class: "actions" }, run));
        } else {
          item.appendChild(el("p", { class: "small muted", text: "Owner approval required through the owner device workflow; this command token cannot approve it." }));
        }
        proposalCard.appendChild(item);
      }
      cards.push(proposalCard);

      const blockers = healing.blockers || [];
      const blockerCard = el("div", { class: "card" }, el("h2", { text: "Outstanding blockers" }));
      if (!blockers.length) blockerCard.appendChild(el("p", { class: "small muted", text: "No approval or retry-budget blocker is open." }));
      for (const blocker of blockers) {
        blockerCard.appendChild(el("p", { class: "small", text: blocker.code + " · " + blocker.action + " · " + blocker.message }));
      }
      cards.push(blockerCard);

      const history = healing.history || [];
      const historyCard = el("div", { class: "card" }, el("h2", { text: "Repair history and verification" }));
      if (!history.length) historyCard.appendChild(el("p", { class: "small muted", text: "No resolved self-healing repair is recorded yet." }));
      for (const entry of history) {
        const attempt = entry.lastRecovery && Array.isArray(entry.lastRecovery.attempts) && entry.lastRecovery.attempts.length
          ? entry.lastRecovery.attempts[entry.lastRecovery.attempts.length - 1]
          : null;
        const verified = Boolean(entry.verification && entry.verification.verified);
        historyCard.appendChild(row(entry.kind + " · " + (entry.subsystem || "unknown"), entry.status + " · verified " + (verified ? "yes" : "no") + (entry.resolvedAt ? " · " + entry.resolvedAt : "") + (attempt ? " · last attempt " + attempt.result + " (" + attempt.code + ")" : "") + " · regressions " + Number(entry.regressionCount || 0), verified ? "good" : "warn"));
      }
      cards.push(historyCard);
    } else {
      cards.push(el("div", { class: "card" }, el("h2", { text: "Self-healing" }), el("p", { class: "small muted", text: "Self-healing runtime is not available on this service (" + (healing && healing.code ? healing.code : "not mounted") + ")." })));
    }

    const incidents = data.incidents || [];
    if (!incidents.length) {
      cards.push(el("div", { class: "card" }, el("div", { class: "empty", text: "No open incidents. That is the result of a scan, not a promise that nothing is wrong." })));
      panel.replaceChildren(...cards);
      return;
    }
    const healingById = new Map(((healing && healing.ok && healing.openIncidents) || []).map(item => [item.id, item]));
    const list = el("div", { class: "list" });
    for (const incident of incidents) {
      const enriched = healingById.get(incident.id) || null;
      const attempts = (enriched && enriched.attempts) || [];
      const lastAttempt = attempts.length ? attempts[attempts.length - 1] : null;
      const recover = el("button", {
        class: "btn danger",
        type: "button",
        text: incident.safeAction ? "Run " + incident.safeAction : "Needs owner decision",
        disabled: !incident.safeAction || undefined,
        onclick: async () => {
          try {
            await ownerApi("/ax/command/recovery/incidents/" + encodeURIComponent(incident.id) + "/recover", {
              method: "POST",
              body: { action: incident.safeAction }
            });
            notify("Recovery verified and recorded");
            render();
          } catch (error) {
            notify(error.code || "recovery_failed");
          }
        }
      });
      const item = el("div", { class: "item" },
        el("div", { class: "top" }, el("strong", { text: incident.title }), pill(incident.severity)),
        el("p", { text: incident.detail || incident.kind }),
        el("p", { class: "small muted", text: incident.kind + " · seen " + Number(incident.occurrences || 1) + "x · first " + (incident.firstObservedAt || "unknown") }),
        enriched && enriched.diagnosis ? el("p", { class: "small", text: "Root cause: " + enriched.diagnosis.category + " · subsystem " + enriched.diagnosis.subsystem + " · " + enriched.diagnosis.reason + (enriched.diagnosis.failedOperation ? " · operation " + enriched.diagnosis.failedOperation : "") }) : null,
        enriched && enriched.diagnosis && enriched.diagnosis.evidence && enriched.diagnosis.evidence.refs && enriched.diagnosis.evidence.refs.length ? el("p", { class: "small muted", text: "Evidence: " + enriched.diagnosis.evidence.refs.slice(0, 3).join(" · ") }) : null,
        incident.recommendation ? el("p", { class: "small", text: incident.recommendation }) : null,
        lastAttempt ? el("p", { class: "small muted", text: "Last repair attempt: " + lastAttempt.result + " · " + lastAttempt.code + (lastAttempt.postcondition ? " · postcondition verified " + (lastAttempt.postcondition.verified ? "yes" : "no") : "") }) : null,
        incident.recovery ? el("p", { class: "small muted", text: "Last repair: " + (incident.recovery.action || (incident.recovery.selfHealing && incident.recovery.selfHealing.lastAttemptId) || "recorded") + " · verified " + (incident.recovery.verification && incident.recovery.verification.verified ? "yes" : "no") }) : null,
        el("div", { class: "actions" }, recover));
      list.appendChild(item);
    }
    cards.push(list);
    panel.replaceChildren(...cards);
  }

  async function renderSecurity() {
    let integrity = null;
    let events = null;
    let failure = null;
    try { integrity = await api("/ax/command/security/integrity"); } catch (error) { failure = failure || error; }
    try { events = await api("/ax/command/security/events?limit=50"); } catch (error) { failure = failure || error; }
    if (!integrity && !events) {
      panel.replaceChildren(errorCard(failure));
      return;
    }
    const chain = el("div", { class: "card" }, el("h2", { text: "Audit chain" }));
    if (integrity) {
      chain.appendChild(row("Integrity", integrity.ok ? "verified" : "broken", integrity.ok ? "good" : "bad"));
      chain.appendChild(row("Events checked", String(integrity.checked || 0)));
      chain.appendChild(row("Sequence", (integrity.firstSeq ?? "—") + " → " + (integrity.lastSeq ?? "—")));
      chain.appendChild(row("Head hash", String(integrity.headHash || "—").slice(0, 24) + "…"));
      chain.appendChild(row("Algorithm", integrity.algorithm || "sha256-chain"));
      if (integrity.ok === false) chain.appendChild(el("p", { class: "error", text: "The chain failed at index " + integrity.index + " (" + integrity.reason + ")" }));
      chain.appendChild(el("p", { class: "small muted", text: integrity.tamperEvidence || "Hash-chained; detects edits relative to an observed head." }));
    } else {
      chain.appendChild(errorCard(failure));
    }
    const list = el("div", { class: "card" }, el("h2", { text: "Recent security events · " + ((events && events.count) || 0) }));
    if (!events) list.appendChild(errorCard(failure));
    else if (!events.events.length) list.appendChild(el("div", { class: "empty", text: "No security events recorded. This is an empty audit log, not a claim that nothing happened." }));
    else {
      const items = el("div", { class: "list" });
      for (const event of events.events) {
        const item = el("div", { class: "item" },
          el("div", { class: "top" }, el("strong", { text: event.category }), pill(event.severity)),
          el("p", { text: event.summary || "(no summary)" }),
          el("p", { class: "small mono muted", text: "seq " + event.seq + " · " + event.createdAt + " · outcome " + event.outcome + " · actor " + (event.actor || "unknown") + (event.deviceId ? " · device " + event.deviceId : "") + (event.objectiveId ? " · objective " + event.objectiveId : "") + (event.runId ? " · run " + event.runId : "") }));
        if (event.evidence) item.appendChild(el("details", {}, el("summary", { text: "Evidence" }), el("p", { class: "small mono muted", text: event.evidence })));
        items.appendChild(item);
      }
      list.appendChild(items);
      list.appendChild(el("p", { class: "small muted", text: "Read-only. No API route can edit or delete an event; retention is bounded by the store policy." }));
    }
    panel.replaceChildren(chain, list);
  }

  async function renderHealth() {
    const [diagnostics, providers] = await Promise.all([
      api("/ax/command/diagnostics"),
      api("/ax/command/providers").catch(error => ({ error: error }))
    ]);
    const d = diagnostics.diagnostics || {};
    const cards = [];
    cards.push(el("div", { class: "card" }, el("h2", { text: "Build" }),
      row("Version", (d.application && d.application.version) || "unknown"),
      row("Commit", (d.application && d.application.commit) || "unknown"),
      row("Read at", d.generatedAt || "unknown")));
    const section = (title, value) => {
      const card = el("div", { class: "card" }, el("h2", { text: title }));
      const status = value && value.status ? value.status : (value && value.enabled !== undefined ? (value.enabled ? "enabled" : "disabled") : "unknown");
      card.appendChild(row("Status", status, statusClass(status)));
      for (const [key, item] of Object.entries(value || {})) {
        if (key === "status" || key === "detail" || item === null || typeof item === "object") continue;
        card.appendChild(row(key, String(item)));
      }
      if (value && value.detail && typeof value.detail === "object") {
        for (const [key, item] of Object.entries(value.detail)) {
          if (item === null || typeof item === "object") continue;
          card.appendChild(row(key, String(item)));
        }
      }
      if (value && value.detail && typeof value.detail === "string") card.appendChild(row("Detail", value.detail));
      if (value && value.health) card.appendChild(row("Health checked", value.health.checked ? "yes" : "no", value.health.checked ? "good" : "warn"));
      if (value && value.health && value.health.note) card.appendChild(el("p", { class: "small muted", text: value.health.note }));
      cards.push(card);
    };
    section("Database", d.database);
    section("Memory repository", d.memory);
    section("Providers", d.providers);
    const providerCard = el("div", { class: "card" }, el("h2", { text: "Provider configuration" }));
    if (providers.error) providerCard.appendChild(errorCard(providers.error));
    else {
      const status = providers.providers || {};
      providerCard.appendChild(row("Enabled", status.enabled ? "yes" : "no", status.enabled ? "good" : "warn"));
      if (status.code) providerCard.appendChild(row("Code", status.code));
      if (status.primary) providerCard.appendChild(row("Primary", status.primary.name + " · " + status.primary.model + (status.primary.configured ? " · configured" : " · no key")));
      for (const fallback of status.fallbacks || []) providerCard.appendChild(row("Fallback", fallback.name + " · " + fallback.model + (fallback.configured ? " · configured" : " · no key")));
      providerCard.appendChild(el("p", { class: "small muted", text: "Configured is not tested. This page makes no paid model call, so it cannot report an account as healthy." }));
    }
    cards.push(providerCard);
    section("Orchestrator", d.orchestrator);
    section("Scheduler", d.scheduler);
    section("Sandbox", d.sandbox);
    section("Notifications", d.notifications);
    section("Device bridge", d.deviceBridge);
    cards.push(el("p", { class: "small muted", text: "Secrets exposed: " + (d.secretsExposed ? "REPORTED" : "no") + ". Diagnostics report probe results, not configuration guesses." }));
    panel.replaceChildren(...cards);
  }

  /**
   * AX Browser: the current session, the last screenshot, navigation history and a single stop button.
   * It never invents a session; with the flag off it says so. Screenshots are fetched with the same
   * token rather than a public URL, and the page never receives a cookie or a credential.
   */
  function axNonce() {
    const body = Math.random().toString(36).slice(2) + Date.now().toString(36);
    return { "x-ax-nonce": ("ui" + body).padEnd(20, "0"), "x-ax-timestamp": String(Date.now()) };
  }

  async function browserImage(captureId) {
    try {
      const response = await fetch("/ax/v1/browser/captures/" + encodeURIComponent(captureId) + "/screenshot", {
        headers: { authorization: "Bearer " + gatewayToken() }, cache: "no-store"
      });
      if (!response.ok) return null;
      return URL.createObjectURL(await response.blob());
    } catch { return null; }
  }

  async function renderBrowser() {
    const cards = [];
    if (!gatewayToken()) {
      // Browser state lives on the gateway surface, which does not accept the command token.
      panel.replaceChildren(gatewayCredentialCard("browser:read (browser:operate to open a session)"));
      return;
    }
    let status = null;
    let history = { actions: [] };
    try {
      status = await gatewayApi("/ax/v1/browser");
      history = await gatewayApi("/ax/v1/browser/history?limit=20");
    } catch (error) {
      cards.push(el("div", { class: "card" }, el("h2", { text: "AX Browser" }),
        el("p", { class: "muted", text: error.code === "gateway_scope_required" ? "This token needs the browser:read scope." : "Browser status unavailable: " + (error.code || error.message) }),
        el("p", { class: "small muted", text: "The browser stays off unless HABITAT_AX_BROWSER_ENABLED=true; a disabled capability reports 503 rather than an empty session." })));
      panel.replaceChildren(...cards);
      return;
    }
    const card = el("div", { class: "card" }, el("h2", { text: "AX Browser" }));
    card.appendChild(row("Enabled", status.enabled ? "yes" : "no", status.enabled ? "good" : "warn"));
    card.appendChild(row("Engine", status.engine || "absent", status.engine === "attached" ? "good" : "warn"));
    card.appendChild(row("Read-only by default", status.readOnlyByDefault ? "yes" : "no", "good"));
    card.appendChild(row("Sessions", (status.sessions || []).length + " open · " + (status.recentSessions || 0) + " recent"));
    card.appendChild(row("Captures", String(status.captures || 0)));
    if ((status.allowlist || []).length) card.appendChild(el("p", { class: "small muted", text: "Allowed hosts: " + status.allowlist.join(", ") }));
    card.appendChild(el("p", { class: "small muted", text: "Consequential actions (submit, send, purchase, publish, login) are parked until an owner attestation approves that exact action." }));
    cards.push(card);

    const sessions = status.sessions || [];
    if (!sessions.length) {
      cards.push(el("div", { class: "card" }, el("h2", { text: "No open session" }),
        el("p", { class: "small muted", text: "Open one from Ax: POST /ax/v1/browser/sessions with {\"viewport\":\"mobile\"} using a browser:operate token." })));
    }
    for (const session of sessions) {
      const detail = await gatewayApi("/ax/v1/browser/sessions/" + encodeURIComponent(session.id)).catch(error => ({ error }));
      const sessionCard = el("div", { class: "card" }, el("h2", { text: "Session " + String(session.id).slice(-8) }));
      if (detail.error) {
        sessionCard.appendChild(errorCard(detail.error));
      } else {
        sessionCard.appendChild(row("Viewport", session.viewport));
        sessionCard.appendChild(row("Last used", session.lastUsedAt));
        const captures = detail.captures || [];
        for (const capture of captures.slice(0, 2)) {
          const image = await browserImage(capture.id);
          if (image) sessionCard.appendChild(el("img", { src: image, alt: "Screenshot of the current browser page", style: "width:100%;border:1px solid rgba(255,255,255,.14);border-radius:8px;margin-top:8px" }));
        }
        if (!captures.length) sessionCard.appendChild(el("p", { class: "small muted", text: "No screenshot yet. Ask Ax to call /ax/v1/browser/sessions/:id/capture." }));
        const actions = el("div", { class: "small muted" });
        for (const item of (detail.history || []).slice(0, 8)) actions.appendChild(el("div", { text: item.createdAt + " · " + item.kind + " · " + item.decision + (item.target ? " · " + item.target : "") }));
        sessionCard.appendChild(actions);
      }
      sessionCard.appendChild(el("div", { class: "actions" }, el("button", {
        class: "btn ghost", type: "button", text: "Stop session",
        onclick: async () => {
          try {
            await gatewayApi("/ax/v1/browser/sessions/" + encodeURIComponent(session.id) + "/close", { method: "POST", headers: axNonce(), body: {} });
            notify("Browser session closed.");
            render();
          } catch (error) { notify("Close refused: " + (error.code || error.message)); }
        }
      })));
      cards.push(sessionCard);
    }

    const historyCard = el("div", { class: "card" }, el("h2", { text: "Navigation history" }));
    if (!history.actions.length) historyCard.appendChild(el("p", { class: "small muted", text: "No browser actions recorded yet." }));
    for (const item of history.actions.slice(0, 12)) {
      historyCard.appendChild(el("div", { class: "small muted", text: item.createdAt + " · " + item.kind + " · " + item.decision + (item.target ? " · " + item.target : "") + (item.error ? " · " + item.error : "") }));
    }
    cards.push(historyCard);
    panel.replaceChildren(...cards);
  }

  /**
   * The cockpit spans two credential systems, and neither substitutes for the other.
   *
   *   /ax/command/cockpit  composes the operating state from the modules that own it — status,
   *                        controls, scheduler, queue, approvals, recovery and workloads — and
   *                        authenticates with the Ax command token this page already holds.
   *   /ax/v1/*             is the Ax gateway: consultations, supervision and durable sessions,
   *                        authenticated by an axg_ client token against gateway storage.
   *
   * Sending the command token to the gateway is what produced gateway_token_invalid, so the gateway
   * cards are read only when a gateway token is present; its absence is stated, never rendered as an
   * outage or an empty healthy state.
   */
  async function renderCockpit() {
    const cards = [];
    let payload = null;
    try {
      payload = await api("/ax/command/cockpit");
    } catch (error) {
      cards.push(el("div", { class: "card" }, el("h2", { text: "Cockpit" }),
        el("p", { class: "muted", text: "Cockpit state unavailable: " + (error.code || error.message) }),
        el("p", { class: "small muted", text: "The cockpit is composed from the modules that own each fact. If this process cannot read them it answers 503 instead of inventing state." })));
      panel.replaceChildren(...cards);
      return;
    }

    const state = payload.cockpit || payload;
    const tasks = state.tasks || {};
    const approvals = state.approvals || {};
    const recovery = state.recovery || {};
    const scheduler = state.scheduler || {};
    const controls = state.controls || {};
    const autonomy = state.autonomy || {};
    const pendingApprovals = Array.isArray(approvals.pending) ? approvals.pending.length : (approvals.count || 0);
    const overview = el("div", { class: "card" }, el("h2", { text: "Cockpit" }));
    overview.appendChild(row("Commit", state.commit ? String(state.commit).slice(0, 12) : "unknown"));
    overview.appendChild(row("Generated", state.generatedAt || "unknown"));
    overview.appendChild(row("Backend", state.core?.backend || "unknown", state.core?.backend === "healthy" ? "good" : "warn"));
    overview.appendChild(row("Execution", controls.state || "unknown", controls.state === "running" ? "good" : "warn"));
    overview.appendChild(row("Scheduler", (scheduler.enabled === true ? "enabled" : scheduler.enabled === false ? "disabled" : "unknown") + (scheduler.state ? " · " + scheduler.state : ""), scheduler.state === "healthy" ? "good" : "warn"));
    overview.appendChild(row("Tasks", String(tasks.running ?? "unknown") + " running · " + String(tasks.completed ?? 0) + " completed · " + String(tasks.failed ?? 0) + " failed · " + String(tasks.total ?? 0) + " total"));
    overview.appendChild(row("Pending approvals", String(pendingApprovals)));
    // "observed" is the healthy answer from the recovery reader; "healthy" is kept for older payloads.
    overview.appendChild(row("Recovery", recovery.state || "unknown", recovery.state === "healthy" || recovery.state === "observed" ? "good" : "warn"));
    overview.appendChild(row("Last successful run", recovery.lastSuccessfulRunAt || "never"));
    overview.appendChild(row("Exceptions", String((state.exceptions || []).length)));
    overview.appendChild(row("Workloads ready", String((state.workloads || []).length)));
    overview.appendChild(row("Autonomy", autonomy.overall || "unknown", autonomy.overall === "HEALTHY" || autonomy.overall === "VERIFIED" ? "good" : "warn"));
    overview.appendChild(row("Operational core", autonomy.operational === true ? "yes" : autonomy.operational === false ? "no" : "unknown", autonomy.operational === true ? "good" : "warn"));
    overview.appendChild(row("Owner action", autonomy.ownerActionRequired === true ? "required" : "none", autonomy.ownerActionRequired === true ? "warn" : "good"));
    overview.appendChild(el("p", { class: "small muted", text: "Read through the Ax command token from the control plane that owns each value. Supervision detail, consultations and durable sessions below need a separate gateway client token." }));
    cards.push(overview);

    const ops = state.operations || {};
    const live = ops.liveStagingHealth || {};
    const localTests = ops.localTestHealth || {};
    const agentHealth = ops.agentExecutionHealth || {};
    const verifierHealth = ops.verifierHealth || {};
    const queueHealth = ops.queueAndSchedulerHealth || {};
    const opsRecovery = ops.recoveryState || {};
    const opsApprovals = ops.pendingOwnerApprovals || {};
    const dropPilot = ops.dropPilot || null;
    const blockedWork = ops.failedOrBlockedWork || {};
    const lastTask = ops.lastSuccessfulAutonomousTask || {};
    const opsCard = el("div", { class: "card" }, el("h2", { text: "Operating status" }));
    opsCard.appendChild(row(
      "Live staging health",
      (live.isStaging === true ? "staging" : "environment " + (live.environment || "unknown"))
        + " · " + (live.state || "unknown")
        + " · backend " + (live.backendState || "unknown")
        + " · scheduler " + (live.schedulerState || "unknown")
        + " · recovery " + (live.recoveryState || "unknown"),
      live.state === "healthy" ? "good" : "warn"
    ));
    opsCard.appendChild(row(
      "Local test health",
      (localTests.status || "unknown")
        + (localTests.passed !== null && localTests.passed !== undefined ? " · " + localTests.passed + " passed / " + (localTests.failed ?? "unknown") + " failed" : "")
        + (localTests.generatedAt ? " · " + localTests.generatedAt : ""),
      localTests.status === "passed" ? "good" : "warn"
    ));
    opsCard.appendChild(row(
      "Agent execution",
      "enabled " + (agentHealth.executionEnabled === true ? "yes" : agentHealth.executionEnabled === false ? "no" : "unknown")
        + " · ready " + (agentHealth.readyForDispatch === true ? "yes" : agentHealth.readyForDispatch === false ? "no" : "unknown")
        + (agentHealth.providersCount !== null && agentHealth.providersCount !== undefined ? " · providers " + agentHealth.providersCount : "")
        + ((agentHealth.reasons || []).length ? " · " + agentHealth.reasons.join(", ") : ""),
      agentHealth.readyForDispatch === true ? "good" : "warn"
    ));
    opsCard.appendChild(row(
      "Verifier",
      (verifierHealth.ready === true ? "ready" : verifierHealth.ready === false ? "not ready" : "unknown")
        + (verifierHealth.mode ? " · " + verifierHealth.mode : "")
        + (verifierHealth.verifierId ? " · " + verifierHealth.verifierId : ""),
      verifierHealth.ready === true ? "good" : "warn"
    ));
    opsCard.appendChild(row(
      "Queue and scheduler",
      "scheduler " + (queueHealth.schedulerState || "unknown")
        + " · enabled " + (queueHealth.schedulerEnabled === true ? "yes" : queueHealth.schedulerEnabled === false ? "no" : "unknown")
        + (queueHealth.queue ? " · queue eligible " + queueHealth.queue.eligible + " / blocked " + queueHealth.queue.blocked : "")
        + (queueHealth.missedTicks !== null && queueHealth.missedTicks !== undefined ? " · missed " + queueHealth.missedTicks : ""),
      queueHealth.schedulerState === "healthy" ? "good" : "warn"
    ));
    opsCard.appendChild(row("Recovery state", (opsRecovery.state || "unknown") + (opsRecovery.lastSuccessfulRunAt ? " · last success " + opsRecovery.lastSuccessfulRunAt : ""), ["observed", "healthy"].includes(opsRecovery.state) ? "good" : "warn"));
    opsCard.appendChild(row("Pending owner approvals", String(opsApprovals.total ?? "unknown") + " total · cockpit " + String(opsApprovals.cockpit ?? "unknown") + " · DropPilot " + String(opsApprovals.droppilot ?? "unknown"), (opsApprovals.total || 0) > 0 ? "warn" : "good"));
    if (dropPilot && dropPilot.available === false) {
      opsCard.appendChild(row("DropPilot orders and profit", dropPilot.note || "report unreadable", "warn"));
    } else if (dropPilot) {
      const sales = dropPilot.actualSales || {};
      opsCard.appendChild(row(
        "DropPilot orders and profit",
        sales.status + " · orders " + (sales.orders ?? "unknown")
          + " · contribution " + (sales.contributionProfitCents === null || sales.contributionProfitCents === undefined ? "not verified" : "$" + (sales.contributionProfitCents / 100).toFixed(2))
          + " · traffic " + (sales.trafficVerified === true ? "verified" : "not verified"),
        sales.verified === true ? "good" : "warn"
      ));
      const topResearch = (dropPilot.researchOpportunities || [])[0];
      opsCard.appendChild(row(
        "DropPilot research opportunities",
        String((dropPilot.researchOpportunities || []).length) + " shown · " + (dropPilot.bookkeepingCandidateCount ?? "unknown") + " bookkeeping candidates · top " + (topResearch ? topResearch.handle + " (spread only, unverified)" : "none")
          + " · verified-economics eligible " + (dropPilot.verifiedEconomicsEligibleCount ?? "unknown"),
        "warn"
      ));
    } else {
      opsCard.appendChild(row("DropPilot orders and profit", "report not supplied; actual sales not verified", "warn"));
    }
    const blockedWorkKnown = typeof blockedWork.count === "number" && Number.isFinite(blockedWork.count);
    opsCard.appendChild(row(
      "Failed or blocked work",
      (blockedWorkKnown ? String(blockedWork.count) : "unknown") + (blockedWork.items?.length ? " · " + blockedWork.items.slice(0, 3).map(item => item.label || item.source).filter(Boolean).join("; ") : ""),
      blockedWorkKnown && blockedWork.count === 0 ? "good" : "warn"
    ));
    opsCard.appendChild(row(
      "Last successful autonomous task",
      lastTask.observed === true
        ? (lastTask.id || "unknown") + " · " + (lastTask.status || "unknown") + " · " + (lastTask.at || "time unknown") + " · verified " + (lastTask.verified === true ? "yes" : lastTask.verified === false ? "no" : "unknown")
        : (lastTask.note || "not observed"),
      lastTask.observed === true ? "good" : "warn"
    ));
    opsCard.appendChild(el("p", { class: "small muted", text: "Local tests, staging health and DropPilot estimates are shown separately. Supplier economics are verified only through the enrichment gate; bookkeeping spread is never profit." }));
    cards.push(opsCard);

    // The autonomy model reports every non-operational capability with its state and reason. This is
    // the owner's shortest path from "not operational" to the actual blocked subsystem.
    const autonomyBlockers = Array.isArray(autonomy.blockers) ? autonomy.blockers.slice(0, 12) : [];
    if (autonomyBlockers.length) {
      const blockerCard = el("div", { class: "card" }, el("h2", { text: "Autonomy blockers" }));
      for (const blocker of autonomyBlockers) {
        blockerCard.appendChild(row(blocker.id || "unknown", (blocker.state || "UNKNOWN") + (blocker.reason ? " · " + blocker.reason : ""), blocker.state === "HEALTHY" || blocker.state === "VERIFIED" ? "good" : "warn"));
      }
      blockerCard.appendChild(el("p", { class: "small muted", text: "Configured and mounted are not operational. A subsystem appears here until it reports observed health or independent verification." }));
      cards.push(blockerCard);
    }

    if (!gatewayToken()) {
      cards.push(gatewayCredentialCard("cockpit:read (cockpit:operate for the scan and stop controls)"));
      panel.replaceChildren(...cards);
      return;
    }

    let cockpit = null;
    let incidents = { incidents: [] };
    let consults = { consults: [] };
    try {
      [cockpit, incidents, consults] = await Promise.all([
        gatewayApi("/ax/v1/cockpit"),
        gatewayApi("/ax/v1/supervisor/incidents?limit=10").catch(() => ({ incidents: [] })),
        gatewayApi("/ax/v1/consults?limit=5").catch(() => ({ consults: [] }))
      ]);
    } catch (error) {
      cards.push(el("div", { class: "card" }, el("h2", { text: "Gateway detail" }),
        el("p", { class: "muted", text: error.code === "gateway_scope_required" ? "This gateway token needs the cockpit:read scope." : "Gateway detail unavailable: " + (error.code || error.message) }),
        el("p", { class: "small muted", text: "The gateway authenticates axg_ client tokens against durable storage, so a command token cannot read this surface. Without migration 0021 the routes answer 503 rather than inventing state." })));
      panel.replaceChildren(...cards);
      return;
    }

    const data = cockpit.cockpit || {};
    const ai = data.ai || {};
    const supervision = data.supervision || {};
    const sessions = data.sessions || [];
    const gatewayCard = el("div", { class: "card" }, el("h2", { text: "Supervision and providers" }));
    gatewayCard.appendChild(row("Missions", data.missions ? "enabled" : "disabled", data.missions ? "good" : "warn"));
    gatewayCard.appendChild(row("Workforce", data.workforce ? "enabled" : "disabled", data.workforce ? "good" : "warn"));
    gatewayCard.appendChild(row("ChatGPT provider", ai.configured ? (ai.provider + " · " + (ai.model || "no model")) : "not configured", ai.configured ? "good" : "warn"));
    gatewayCard.appendChild(row("Browser", data.browser?.enabled ? "enabled" : (data.browser?.attached ? "attached, disabled" : "not attached"), data.browser?.enabled ? "good" : "warn"));
    gatewayCard.appendChild(row("Supervision", supervision.stopped ? "STOPPED" : "running on demand", supervision.stopped ? "bad" : "good"));
    gatewayCard.appendChild(row("Open incidents", String(supervision.open || 0) + " · " + (supervision.bySeverity?.critical || 0) + " critical", (supervision.bySeverity?.critical || 0) > 0 ? "bad" : "good"));
    gatewayCard.appendChild(row("Last scan", supervision.lastScanAt || "never"));
    gatewayCard.appendChild(el("p", { class: "small muted", text: ai.configured ? "Consultations are billed to the configured provider account." : "No AI provider is configured, so consultations are refused with 503 and nothing is charged. Habitat still watches; ChatGPT itself does not run continuously." }));
    cards.push(gatewayCard);

    if (supervision.stopped) {
      const stopCard = el("div", { class: "card" }, el("h2", { text: "Emergency stop active" }),
        el("p", { class: "small muted", text: (supervision.stop?.reason || "Stopped by the owner") + " · " + (supervision.stop?.at || "") + " · by " + (supervision.stop?.by || "unknown") }));
      stopCard.appendChild(el("div", { class: "actions" }, el("button", { class: "btn", type: "button", text: "Resume supervision", onclick: async () => {
        try { await gatewayApi("/ax/v1/supervisor/stop", { method: "POST", headers: axNonce(), body: { stopped: false, reason: "Owner resumed from the control center" } }); notify("Supervision resumed."); render(); }
        catch (error) { notify("Resume refused: " + (error.code || error.message)); }
      } })));
      cards.push(stopCard);
    } else {
      const stopOrScan = el("div", { class: "card" }, el("h2", { text: "Controls" }),
        el("p", { class: "small muted", text: "A scan collects the signals this process can observe once. It does not start a timer or call a paid provider." }));
      stopOrScan.appendChild(el("div", { class: "actions" },
        el("button", { class: "btn", type: "button", text: "Run scan", onclick: async () => {
          try { const result = await gatewayApi("/ax/v1/supervisor/scan", { method: "POST", headers: axNonce(), body: {} }); notify("Scan: " + result.created + " new, " + result.escalated + " escalated, " + result.resolved + " resolved."); render(); }
          catch (error) { notify("Scan refused: " + (error.code || error.message)); }
        } }),
        el("button", { class: "btn ghost", type: "button", text: "Emergency stop", onclick: async () => {
          try { await gatewayApi("/ax/v1/supervisor/stop", { method: "POST", headers: axNonce(), body: { reason: "Owner activated the emergency stop from the control center" } }); notify("Supervision stopped."); render(); }
          catch (error) { notify("Stop refused: " + (error.code || error.message)); }
        } })));
      cards.push(stopOrScan);
    }

    const sessionCard = el("div", { class: "card" }, el("h2", { text: "Persistent session" }));
    if (!sessions.length) {
      sessionCard.appendChild(el("p", { class: "small muted", text: "No durable session yet. Ax creates one at POST /ax/v1/session; checkpoints are append-only." }));
    } else {
      const current = await gatewayApi("/ax/v1/session?sessionId=" + encodeURIComponent(sessions[0].id)).catch(error => ({ error }));
      if (current.error) sessionCard.appendChild(errorCard(current.error));
      else {
        sessionCard.appendChild(row("Session", sessions[0].title));
        sessionCard.appendChild(row("Last sync", current.context.lastSyncAt || sessions[0].updatedAt));
        sessionCard.appendChild(row("Checkpoints", String(current.context.checkpoints || 0)));
        sessionCard.appendChild(row("Decisions", String(current.decisions || 0)));
        sessionCard.appendChild(row("Verified facts", String((current.context.verifiedFacts || []).length) + " · " + (current.context.assumptions || []).length + " assumptions"));
        if (current.context.summary) sessionCard.appendChild(el("p", { class: "small muted", text: current.context.summary }));
        if ((current.context.blockers || []).length) sessionCard.appendChild(el("p", { class: "small", text: "Blocked: " + current.context.blockers.join("; ") }));
      }
    }
    cards.push(sessionCard);

    const consultCard = el("div", { class: "card" }, el("h2", { text: "Recent consultations" }));
    if (!consults.consults.length) consultCard.appendChild(el("p", { class: "small muted", text: "No consultation recorded yet." }));
    for (const consult of consults.consults) {
      consultCard.appendChild(el("div", { class: "small muted", text: consult.createdAt + " · " + consult.kind + " · " + consult.origin + " · " + consult.status + (consult.error ? " · " + consult.error : "") }));
    }
    cards.push(consultCard);

    const incidentCard = el("div", { class: "card" }, el("h2", { text: "Incidents" }));
    if (!incidents.incidents.length) incidentCard.appendChild(el("p", { class: "small muted", text: "No open incident." }));
    for (const incident of incidents.incidents) {
      incidentCard.appendChild(row(incident.severity.toUpperCase() + " · " + incident.title, incident.occurrences + "× · " + incident.lastSeenAt, incident.severity === "critical" ? "bad" : "warn"));
    }
    incidentCard.appendChild(el("p", { class: "small muted", text: "Phone heartbeat, API failures and business-pipeline signals are only reported once this process can actually read them; an unobserved signal is never invented." }));
    cards.push(incidentCard);
    panel.replaceChildren(...cards);
  }

  /**
   * Execution control. One read composes the cockpit payload from the modules that own each fact;
   * every mutation awaits the server and then re-reads, so a claimed success is never optimistic.
   */
  let controlTask = null;

  async function renderControl() {
    const cards = [];
    let payload = null;
    try {
      payload = await api("/ax/command/cockpit");
    } catch (error) {
      cards.push(el("div", { class: "card" }, el("h2", { text: "Execution control" }),
        el("p", { class: "muted", text: "Control state unavailable: " + (error.code || error.message) }),
        el("p", { class: "small muted", text: "The control plane is durable. If it cannot be read, nothing may be claimed or executed, and this page will not pretend otherwise." })));
      panel.replaceChildren(...cards);
      return;
    }

    // Each read is independent: a surface that is not mounted stays "unavailable" and never blocks
    // the rest of the page or turns into an implied healthy value.
    const [workloadsState, approvalTasks, networkApprovals, recoveryState, objectivesState, toolsState] = await Promise.all([
      api("/ax/command/control/workloads").catch(() => null),
      api("/ax/command/tasks?status=needs_approval&limit=20").catch(() => null),
      api("/ax/command/network/approvals?status=pending&limit=20").catch(() => null),
      api("/ax/command/recovery").catch(() => null),
      api("/ax/command/objectives?limit=10").catch(() => null),
      api("/ax/command/tools").catch(() => null)
    ]);
    const controls = payload.controls || {};
    const scheduler = payload.scheduler || {};
    const state = controls.state || "unknown";
    const limits = controls.limits || {};
    const summary = el("div", { class: "card" }, el("h2", { text: "Execution control" }));
    summary.appendChild(row("State", state, state === "running" ? "good" : state === "paused" ? "warn" : "bad"));
    summary.appendChild(row("Paused", controls.pausedAt ? controls.pausedAt + (controls.pauseReason ? " · " + controls.pauseReason : "") : "no"));
    summary.appendChild(row("Stopped", controls.stoppedAt ? controls.stoppedAt + (controls.stopReason ? " · " + controls.stopReason : "") : "no"));
    summary.appendChild(row("Scheduler", scheduler.enabled === true ? "enabled" : scheduler.enabled === false ? "disabled" : "unknown", scheduler.enabled ? "good" : "warn"));
    summary.appendChild(row("Worker", payload.workers?.execution?.state || "unknown", payload.workers?.execution?.canExecute ? "good" : "warn"));
    summary.appendChild(row("Queue", payload.queue ? String(payload.queue.eligible ?? "?") + " eligible · " + String(payload.queue.stale ?? 0) + " stale" : "unknown"));
    summary.appendChild(row("Tasks", payload.tasks ? String(payload.tasks.queued ?? "?") + " queued · " + String(payload.tasks.running ?? 0) + " running · " + String(payload.tasks.failed ?? 0) + " failed · " + String(payload.tasks.blocked ?? 0) + " blocked" : "unknown"));
    const adapterCount = Array.isArray(toolsState?.adapters) ? toolsState.adapters.length : Array.isArray(toolsState?.tools) ? toolsState.tools.length : null;
    summary.appendChild(row("Adapters", adapterCount === null ? "unknown" : adapterCount + " registered"));
    const recovery = recoveryState?.recovery || null;
    summary.appendChild(row("Recovery", recovery ? String((recovery.unsettledRuns || []).length) + " unsettled run(s)" : "unknown"));
    summary.appendChild(row("Next run", scheduler.nextExpectedAt || "unknown"));
    summary.appendChild(row("Generated", payload.generatedAt || "unknown"));
    summary.appendChild(el("p", { class: "small muted", text: "Limits: " + [
      limits.maxConcurrentTasks !== undefined ? limits.maxConcurrentTasks + " concurrent" : null,
      limits.maxTaskDurationMs !== undefined ? Math.round(limits.maxTaskDurationMs / 1000) + "s per attempt" : null,
      limits.maxAttempts !== undefined ? limits.maxAttempts + " attempts" : null,
      limits.maxQueueSize !== undefined ? limits.maxQueueSize + " queue" : null
    ].filter(Boolean).join(" · ") }));
    const avatar = await loadAvatar();
    summary.appendChild(row("AX presence", avatar ? [avatar.label || avatar.mode, avatar.reason].filter(Boolean).join(" · ") : "unavailable", avatar ? (avatar.connected === false ? "warn" : "good") : "warn"));
    const actions = el("div", { class: "actions" });
    const act = async (label, path, body, owner) => {
      try {
        const result = owner
          ? await ownerApi(path, { method: "POST", body: body || {} })
          : await api(path, { method: "POST", body: body || {} });
        const confirmed = result.controls || result.scheduler || result;
        notify(label + " confirmed: " + (confirmed.state || confirmed.status || "recorded"));
        render();
      } catch (error) {
        notify(label + " refused: " + (error.code || error.message));
      }
    };
    actions.appendChild(el("button", { class: "btn", type: "button", text: "Pause", disabled: state !== "running", onclick: () => act("Pause", "/ax/command/control/pause", { reason: "owner paused from the cockpit" }) }));
    actions.appendChild(el("button", { class: "btn primary", type: "button", text: "Resume", disabled: state !== "paused", onclick: () => act("Resume", "/ax/command/control/resume", {}) }));
    actions.appendChild(el("button", { class: "btn danger", type: "button", text: "Emergency stop", onclick: () => act("Emergency stop", "/ax/command/control/stop", { reason: "owner emergency stop from the cockpit" }, true) }));
    actions.appendChild(el("button", { class: "btn ghost", type: "button", text: "Reset to running", disabled: state !== "stopped", onclick: () => act("Reset", "/ax/command/control/reset", { reason: "owner reset from the cockpit" }, true) }));
    actions.appendChild(el("button", { class: "btn ghost", type: "button", text: scheduler.enabled ? "Disable scheduler" : "Enable scheduler", onclick: () => act("Scheduler", "/ax/command/control/scheduler", { enabled: !scheduler.enabled, reason: "owner changed scheduler from the cockpit" }, true) }));
    summary.appendChild(actions);
    summary.appendChild(el("p", { class: "small muted", text: "Pause blocks new claims and leaves running work untouched. Emergency stop freezes claims and recovery; recoverable work stays recoverable after Reset. Scheduler enable/disable never installs a timer." }));
    cards.push(summary);

    // ------------------------------------------------------------------ task inspector
    const inspectorCard = el("div", { class: "card" }, el("h2", { text: "Task inspector" }));
    const inspectInput = el("input", { id: "control-inspect-id", placeholder: "cmd_…", autocomplete: "off", spellcheck: "false" });
    inspectorCard.appendChild(inspectInput);
    inspectorCard.appendChild(el("div", { class: "actions" }, el("button", { class: "btn", type: "button", text: "Load task", onclick: async () => {
      const taskId = (inspectInput.value || "").trim();
      if (!taskId) return notify("Enter a task id.");
      try {
        const detail = await api("/ax/command/tasks/" + encodeURIComponent(taskId));
        controlTask = detail.task || detail;
        notify("Task " + String(controlTask.status || "loaded") + ".");
        render();
      } catch (error) {
        notify("Task read refused: " + (error.code || error.message));
      }
    } })));
    if (!controlTask) {
      inspectorCard.appendChild(el("p", { class: "small muted", text: "No task loaded. The inspector reads the durable row: lease, fence, evidence, blockers and whether cancellation is allowed." }));
    } else {
      const task = controlTask;
      const status = String(task.status || "unknown");
      const terminal = status === "done" || status === "failed" || status === "cancelled";
      inspectorCard.appendChild(row("Id", String(task.id || "unknown")));
      inspectorCard.appendChild(row("Status", status, terminal ? (status === "failed" ? "bad" : "good") : "warn"));
      inspectorCard.appendChild(row("Adapter", String(task.adapter || "none")));
      inspectorCard.appendChild(row("Attempts", String(task.attempts ?? 0) + " · max " + String(limits.maxAttempts ?? "unknown")));
      inspectorCard.appendChild(row("Worker", task.claimedBy ? String(task.claimedBy) : "none"));
      inspectorCard.appendChild(row("Lease", task.leaseUntil ? String(task.leaseUntil) : "none"));
      inspectorCard.appendChild(row("Fenced", task.fence ? "yes · owned by a worker" : "no", task.fence ? "warn" : ""));
      if (task.result && task.result.summary) inspectorCard.appendChild(el("p", { class: "small", text: "Result: " + String(task.result.summary) }));
      const evidence = Array.isArray(task.result?.evidence) ? task.result.evidence : [];
      if (evidence.length) {
        inspectorCard.appendChild(el("p", { class: "small muted", text: "Evidence (" + evidence.length + "):" }));
        const list = el("ul", {});
        for (const line of evidence.slice(0, 10)) list.appendChild(el("li", { text: String(line) }));
        inspectorCard.appendChild(list);
      }
      const blockers = Array.isArray(task.blockers) ? task.blockers : [];
      if (blockers.length) inspectorCard.appendChild(el("p", { class: "small", text: "Blockers: " + blockers.join("; ") }));
      if (task.error) inspectorCard.appendChild(el("p", { class: "small", text: "Error: " + String(task.error) }));
      const cancellable = !terminal && !task.fence;
      inspectorCard.appendChild(el("div", { class: "actions" }, el("button", { class: "btn danger", type: "button", text: cancellable ? "Cancel task" : "Not cancellable", disabled: !cancellable, onclick: async () => {
        try {
          const result = await ownerApi("/ax/command/control/cancel/" + encodeURIComponent(String(task.id)), { method: "POST", body: { reason: "owner cancelled from the task inspector" } });
          notify("Cancel confirmed: " + ((result.task && result.task.status) || result.status || "recorded"));
          controlTask = null;
          render();
        } catch (error) {
          notify("Cancel refused: " + (error.code || error.message));
        }
      } })));
      inspectorCard.appendChild(el("p", { class: "small muted", text: "A fenced task is owned by a live worker; cancellation is refused (409) so completion stays exactly-once." }));
    }
    cards.push(inspectorCard);

    // ------------------------------------------------------------------ approvals
    const approvalCard = el("div", { class: "card" }, el("h2", { text: "Waiting for owner approval" }));
    const reasonInput = el("input", { id: "control-approval-reason", placeholder: "Reason (required to reject)", autocomplete: "off" });
    const taskApprovals = Array.isArray(approvalTasks) ? approvalTasks : Array.isArray(approvalTasks?.tasks) ? approvalTasks.tasks : null;
    const networkList = Array.isArray(networkApprovals) ? networkApprovals : Array.isArray(networkApprovals?.approvals) ? networkApprovals.approvals : null;
    if (!taskApprovals && !networkList) {
      approvalCard.appendChild(el("p", { class: "small muted", text: "Approvals unavailable. The task or network approval store could not be read; nothing here is reported as clear." }));
    } else {
      const items = (taskApprovals || []).slice(0, 10);
      if (!items.length && !(networkList || []).length) approvalCard.appendChild(el("p", { class: "small muted", text: "No approval is waiting." }));
      for (const task of items) {
        const line = el("div", { class: "item" });
        line.appendChild(row(String(task.objective || task.id || "task").slice(0, 90), String(task.status || "unknown"), "warn"));
        const decide = async (path, label, body) => {
          try {
            const result = await ownerApi(path, { method: "POST", body });
            notify(label + " confirmed: " + ((result.task && result.task.status) || result.status || "recorded"));
            render();
          } catch (error) {
            notify(label + " refused: " + (error.code || error.message));
          }
        };
        line.appendChild(el("div", { class: "actions" },
          el("button", { class: "btn primary", type: "button", text: "Approve", onclick: () => decide("/ax/command/tasks/" + encodeURIComponent(String(task.id)) + "/approve", "Approve", {}) }),
          el("button", { class: "btn danger", type: "button", text: "Reject", onclick: () => {
            const reason = (reasonInput.value || "").trim();
            if (!reason) return notify("A rejection needs a reason.");
            decide("/ax/command/tasks/" + encodeURIComponent(String(task.id)) + "/deny", "Reject", { reason });
          } })));
        approvalCard.appendChild(line);
      }
      for (const item of (networkList || []).slice(0, 10)) {
        const line = el("div", { class: "item" });
        line.appendChild(row(String(item.kind || "network approval") + " · " + String(item.id || ""), String(item.status || "pending"), "warn"));
        const decide = async (path, label) => {
          try {
            await ownerApi(path, { method: "POST", body: { reason: (reasonInput.value || "").trim() || null } });
            notify(label + " confirmed.");
            render();
          } catch (error) {
            notify(label + " refused: " + (error.code || error.message));
          }
        };
        line.appendChild(el("div", { class: "actions" },
          el("button", { class: "btn primary", type: "button", text: "Approve", onclick: () => decide("/ax/command/network/approvals/" + encodeURIComponent(String(item.id)) + "/approve", "Approve") }),
          el("button", { class: "btn danger", type: "button", text: "Deny", onclick: () => decide("/ax/command/network/approvals/" + encodeURIComponent(String(item.id)) + "/deny", "Deny") })));
        approvalCard.appendChild(line);
      }
      approvalCard.appendChild(reasonInput);
    }
    cards.push(approvalCard);

    // ------------------------------------------------------------------ missions
    const missionCard = el("div", { class: "card" }, el("h2", { text: "Missions and workstreams" }));
    const objectives = Array.isArray(objectivesState) ? objectivesState : Array.isArray(objectivesState?.objectives) ? objectivesState.objectives : null;
    if (!objectives) {
      missionCard.appendChild(el("p", { class: "small muted", text: "Missions unavailable. The durable objectives store did not answer, so no mission state is shown." }));
    } else if (!objectives.length) {
      missionCard.appendChild(el("p", { class: "small muted", text: "No durable objective." }));
    } else {
      for (const mission of objectives.slice(0, 10)) {
        missionCard.appendChild(row(String(mission.objective || mission.id || "objective").slice(0, 100), String(mission.status || "unknown"), mission.status === "failed" ? "bad" : ""));
      }
    }
    cards.push(missionCard);

    // ------------------------------------------------------------------ workloads
    const workloadCard = el("div", { class: "card" }, el("h2", { text: "Business workloads" }));
    if (!workloadsState || !Array.isArray(workloadsState.workloads)) {
      workloadCard.appendChild(el("p", { class: "small muted", text: "Workload catalogue unavailable; readiness is not assumed." }));
    } else {
      for (const workload of workloadsState.workloads.slice(0, 10)) {
        const readiness = workload.executionReady === true ? "executable" : workload.executionReady === false ? "planning only" : "execution readiness unknown";
        workloadCard.appendChild(row(String(workload.kind), readiness + (workload.requiresApproval ? " · approval required" : ""), workload.executionReady === true ? "good" : "warn"));
      }
      const adapters = [...new Set(workloadsState.workloads.map(item => item.adapter).filter(Boolean))];
      workloadCard.appendChild(el("p", { class: "small muted", text: "Adapters named by the catalogue: " + (adapters.length ? adapters.join(", ") : "none") + ". Economics are estimates, never revenue. External actions stay approval-gated." }));
    }
    cards.push(workloadCard);

    const exceptionCard = el("div", { class: "card" }, el("h2", { text: "Exceptions" }));
    const exceptions = payload.exceptions || [];
    if (!exceptions.length) exceptionCard.appendChild(el("p", { class: "small muted", text: "No exception observed in the reported state. An unobserved signal is not reported as healthy." }));
    for (const item of exceptions.slice(0, 12)) {
      exceptionCard.appendChild(row(item.title || item.kind, item.detail || "", item.severity === "critical" ? "bad" : "warn"));
    }
    cards.push(exceptionCard);

    const eventCard = el("div", { class: "card" }, el("h2", { text: "Owner decisions and execution events" }));
    const events = payload.events || [];
    if (!events.length) eventCard.appendChild(el("p", { class: "small muted", text: "No audited control event yet." }));
    for (const event of events.slice(0, 20)) {
      eventCard.appendChild(row((event.event || "event") + (event.outcome ? " · " + event.outcome : ""), (event.createdAt || event.created_at || "") + " · " + (event.actor || "system")));
    }
    eventCard.appendChild(el("p", { class: "small muted", text: "Append-only and durable. A duplicate decision is recorded once." }));
    cards.push(eventCard);
    panel.replaceChildren(...cards);
  }

  /** Map the server's avatar vocabulary onto the renderer's, without inventing a state. */
  function avatarRenderState(avatar) {
    if (!avatar || typeof avatar !== "object") return { mode: "offline", reason: "no avatar report", amplitude: 0 };
    const mode = String(avatar.mode || "");
    const mapped = mode === "online" ? "idle"
      : mode === "executing" || mode === "recovering" ? "thinking"
      : mode === "awaiting_approval" || mode === "attention" ? "degraded"
      : ["offline", "degraded", "idle", "listening", "thinking", "speaking"].includes(mode) ? mode
      : "offline";
    const reason = [avatar.label, avatar.reason].filter(Boolean).join(" · ").slice(0, 200);
    return { mode: mapped, reason: reason || "state not reported", amplitude: 0 };
  }

  async function loadAvatar() {
    let avatar = null;
    try {
      avatar = (await api("/ax/command/control/avatar")).avatar || null;
    } catch {
      avatar = null;
    }
    window.__habitatAvatarState = avatarRenderState(avatar);
    const caption = $("avatar-caption");
    if (caption) caption.textContent = avatar
      ? [avatar.label || avatar.mode || "unknown", avatar.reason].filter(Boolean).join(" · ")
      : "AX state unavailable";
    return avatar;
  }

  function stateKind(status) {
    return status === "ok" ? "good" : status === "degraded" ? "warn" : status === "unavailable" ? "bad" : "warn";
  }

  async function renderHome() {
    const cards = [];
    cards.push(el("div", { class: "card" }, el("h2", { text: "AX presence" }),
      el("p", { class: "small muted", text: "The face reflects the authenticated state fetched below. It is a projection of real state, not a claim of intelligence." })));

    const [readiness, cockpit, exceptions] = await Promise.all([
      api("/ax/command/readiness").catch(error => ({ error })),
      api("/ax/command/cockpit").catch(error => ({ error })),
      api("/ax/command/control/exceptions").catch(error => ({ error }))
    ]);
    const avatar = await loadAvatar();

    const readyCard = el("div", { class: "card" }, el("h2", { text: "Readiness" }));
    if (readiness.error || !readiness.checks) {
      readyCard.appendChild(el("p", { class: "muted", text: "Readiness unavailable: " + ((readiness.error && (readiness.error.code || readiness.error.message)) || "no report") }));
    } else {
      readyCard.appendChild(row("Overall", readiness.ready === true ? "ready" : readiness.ready === false ? "not ready" : "unknown", readiness.ready === true ? "good" : readiness.ready === false ? "bad" : "warn"));
      for (const check of readiness.checks) {
        readyCard.appendChild(row(check.label || check.id, (check.status || "unknown") + (check.detail ? " · " + check.detail : ""), stateKind(check.status)));
      }
      for (const blocker of readiness.blockers || []) readyCard.appendChild(el("p", { class: "small", text: "Blocker: " + blocker }));
      readyCard.appendChild(el("p", { class: "small muted", text: "Generated at " + (readiness.generatedAt || "unknown") }));
    }
    cards.push(readyCard);

    const execution = el("div", { class: "card" }, el("h2", { text: "Execution" }));
    if (cockpit.error) {
      execution.appendChild(el("p", { class: "muted", text: "Cockpit unavailable: " + (cockpit.error.code || cockpit.error.message) }));
    } else {
      const tasks = cockpit.tasks || {};
      const controls = cockpit.controls || {};
      const state = controls.state || "unknown";
      execution.appendChild(row("Control", state, state === "running" ? "good" : state === "paused" ? "warn" : state === "stopped" ? "bad" : "warn"));
      execution.appendChild(row("Queue", tasks.queued != null ? String(tasks.queued) + " queued · " + String(tasks.running != null ? tasks.running : 0) + " running" : "unknown"));
      execution.appendChild(row("Failed", tasks.failed != null ? String(tasks.failed) : "unknown"));
      execution.appendChild(row("Blocked", tasks.blocked != null ? String(tasks.blocked) : "unknown"));
      execution.appendChild(row("Approvals", cockpit.approvals && cockpit.approvals.count != null ? String(cockpit.approvals.count) : "unknown"));
      execution.appendChild(row("Scheduler", controls.schedulerEnabled === true ? "enabled" : controls.schedulerEnabled === false ? "disabled" : "unknown", controls.schedulerEnabled === true ? "warn" : ""));
      execution.appendChild(row("AX", avatar ? [avatar.label || avatar.mode, avatar.connected === false ? "disconnected" : null].filter(Boolean).join(" · ") : "unavailable", avatar && avatar.connected !== false ? "good" : "warn"));
    }
    cards.push(execution);

    const alertCard = el("div", { class: "card" }, el("h2", { text: "Needs attention" }));
    const items = exceptions.error ? [] : (exceptions.exceptions || []);
    if (!items.length) alertCard.appendChild(el("p", { class: "small muted", text: exceptions.error ? "Exception feed unavailable: " + (exceptions.error.code || exceptions.error.message) : "No exception in the reported state. An unobserved signal is not reported as healthy." }));
    for (const item of items.slice(0, 3)) {
      alertCard.appendChild(row(item.title || item.kind, item.detail || "", item.severity === "critical" ? "bad" : "warn"));
    }
    cards.push(alertCard);
    panel.replaceChildren(...cards);
  }

  async function renderTest() {
    const cards = [];
    cards.push(el("div", { class: "card" }, el("h2", { text: "Acceptance mode" }),
      el("p", { class: "small muted", text: "Scenarios create sandbox-tagged tasks only. Nothing here publishes, contacts anyone, spends money or touches production. Reset cancels only cancellable sandbox work; audit history is never deleted." }),
      el("p", { class: "small muted", text: ownerCreds().id && ownerCreds().token ? "Owner device credentials are loaded for this session." : "Owner device id and token are required to run a scenario. Set them in Control \u2192 Owner device first." })));

    let list = null;
    try {
      list = await api("/ax/command/acceptance");
    } catch (error) {
      cards.push(errorCard(error));
    }

    if (list && Array.isArray(list.scenarios)) {
      const card = el("div", { class: "card" }, el("h2", { text: "Scenarios" }));
      if (!list.scenarios.length) card.appendChild(el("p", { class: "empty", text: "No scenario is mounted on this service." }));
      for (const scenario of list.scenarios) {
        const item = el("div", { class: "item" },
          el("div", { class: "top" }, el("strong", { text: scenario.title || scenario.id }), el("span", { class: "pill warn", text: scenario.risk || "safe" })),
          el("p", { text: scenario.description || "" }));
        item.appendChild(el("div", { class: "actions" }, el("button", { class: "btn", type: "button", text: "Run", onclick: async () => {
          const buttons = item.querySelectorAll("button");
          buttons.forEach(button => { button.disabled = true; });
          try {
            const result = await ownerApi("/ax/command/acceptance/run", { method: "POST", body: { scenario: scenario.id } });
            const checks = el("ul");
            for (const check of result.checks || []) {
              checks.appendChild(el("li", { text: (check.ok ? "pass" : "fail") + " · " + (check.detail || check.id) }));
            }
            item.appendChild(checks);
            item.appendChild(el("p", { class: "small muted", text: "Server state: " + JSON.stringify(result.observed || {}).slice(0, 400) }));
            notify((result.passed ? "Passed: " : "Checked: ") + scenario.id);
            render();
          } catch (error) {
            notify(error.code === "owner_required"
              ? "Run refused: set the owner device id and token in Control first."
              : "Run refused: " + (error.code || error.message));
            buttons.forEach(button => { button.disabled = false; });
          }
        } })));
        card.appendChild(item);
      }
      cards.push(card);
    }

    const resetCard = el("div", { class: "card" }, el("h2", { text: "Reset sandbox" }));
    resetCard.appendChild(el("div", { class: "actions" }, el("button", { class: "btn danger", type: "button", text: "Reset sandbox", onclick: async () => {
      try {
        const result = await ownerApi("/ax/command/acceptance/reset", { method: "POST", body: {} });
        const removed = result.removed || {};
        notify("Reset: " + (removed.cancelled || 0) + " cancelled, " + (removed.keptWorking || 0) + " kept working");
        render();
      } catch (error) {
        notify("Reset refused: " + (error.code || error.message));
      }
    } })));
    resetCard.appendChild(el("p", { class: "small muted", text: "A working task is never cancelled by reset; the server reports what it kept." }));
    cards.push(resetCard);

    if (list && Array.isArray(list.lastRuns) && list.lastRuns.length) {
      const runs = el("div", { class: "card" }, el("h2", { text: "Recent acceptance runs" }));
      for (const run of list.lastRuns.slice(0, 8)) {
        runs.appendChild(row(run.scenario, (run.passed === true ? "passed" : run.passed === false ? "failed" : "unknown") + " · " + (run.at || "") + (run.taskId ? " · " + run.taskId : ""), run.passed === true ? "good" : run.passed === false ? "bad" : "warn"));
      }
      cards.push(runs);
    }
    panel.replaceChildren(...cards);
  }

  const renderers = {
    home: renderHome,
    test: renderTest,
    chat: renderChat,
    browser: renderBrowser,
    cockpit: renderCockpit,
    control: renderControl,
    workers: renderWorkers,
    tasks: renderTasks,
    memory: renderMemory,
    approvals: renderApprovals,
    missions: renderMissions,
    agents: renderAgents,
    device: renderDevice,
    recovery: renderRecovery,
    security: renderSecurity,
    health: renderHealth
  };

  function showGate() {
    $("gate").classList.remove("hidden");
    setTimeout(() => $("token").focus(), 60);
  }

  function hideGate() { $("gate").classList.add("hidden"); }

  function selectTab(tab) {
    if (!TABS.includes(tab)) return;
    state.tab = tab;
    for (const button of document.querySelectorAll("nav button[data-tab]")) {
      button.setAttribute("aria-selected", button.dataset.tab === tab ? "true" : "false");
    }
    render();
  }

  $("gate-connect").addEventListener("click", () => {
    const value = $("token").value.trim();
    if (!value) {
      $("gate-error").textContent = "Enter the Ax command token.";
      return;
    }
    sessionStorage.setItem(TOKEN_KEY, value);
    $("gate-error").textContent = "";
    hideGate();
    render();
  });
  $("gate-demo").addEventListener("click", () => {
    hideGate();
    state.tab = "health";
    for (const button of document.querySelectorAll("nav button[data-tab]")) {
      button.setAttribute("aria-selected", button.dataset.tab === "health" ? "true" : "false");
    }
    panel.replaceChildren(el("div", { class: "card" }, el("h2", { text: "No token" }),
      el("p", { class: "muted", text: "Operational data is authenticated. Without a token this page can only show that it is locked — it will not invent a status." }),
      el("div", { class: "actions" }, el("button", { class: "btn primary", type: "button", text: "Connect", onclick: showGate }))));
    setConnection("warn", "Locked");
  });
  for (const button of document.querySelectorAll("nav button[data-tab]")) {
    button.addEventListener("click", () => selectTab(button.dataset.tab));
  }
  $("conn").addEventListener("click", showGate);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && state.timer) { clearInterval(state.timer); state.timer = null; }
    else if (!document.hidden && token()) render();
  });

  selectTab("home");
  if (!token()) showGate();
  startBrain();
}

/**
 * WebGL neural brain.
 *
 * Two densely sampled hemispheres with a central fissure, a cerebellum and a brainstem, joined by
 * short-range synapses. Points and edges are drawn from buffers generated once; the animation is a
 * single rotation uniform, so a phone GPU can render it continuously at low cost. If WebGL is
 * unavailable the canvas stays transparent and the page simply has no brain — it does not fake one.
 */
function startBrain() {
  "use strict";
  const canvas = document.getElementById("brain");
  if (!canvas) return;
  const gl = canvas.getContext("webgl", { antialias: true, alpha: true, premultipliedAlpha: false });
  if (!gl) return;

  const reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function mat4Identity() { return new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]); }
  function multiply(a, b) {
    const out = new Float32Array(16);
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        let sum = 0;
        for (let k = 0; k < 4; k++) sum += a[k * 4 + j] * b[i * 4 + k];
        out[i * 4 + j] = sum;
      }
    }
    return out;
  }
  function perspective(fov, aspect, near, far) {
    const f = 1 / Math.tan(fov / 2);
    const out = new Float32Array(16);
    out[0] = f / aspect; out[5] = f; out[10] = (far + near) / (near - far); out[11] = -1;
    out[14] = (2 * far * near) / (near - far);
    return out;
  }
  function rotationY(angle) {
    const c = Math.cos(angle), s = Math.sin(angle);
    return new Float32Array([c,0,-s,0, 0,1,0,0, s,0,c,0, 0,0,0,1]);
  }
  function rotationX(angle) {
    const c = Math.cos(angle), s = Math.sin(angle);
    return new Float32Array([1,0,0,0, 0,c,s,0, 0,-s,c,0, 0,0,0,1]);
  }
  function translation(x, y, z) {
    return new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, x,y,z,1]);
  }

  // Deterministic pseudo-random so the brain looks the same on every visit.
  let seed = 20261122;
  function random() {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  function gaussian() {
    const u = Math.max(1e-6, random());
    const v = random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  const positions = [];
  const sizes = [];
  const glows = [];

  function addNeuron(x, y, z, size) {
    positions.push(x, y, z);
    sizes.push(size);
    glows.push(random());
  }

  // Two hemispheres. Points sit on an ellipsoidal shell rather than filling the volume, so the
  // silhouette is a pair of lobes with a sagittal groove instead of a fuzzy sphere.
  const NEURONS = 2400;
  for (let i = 0; i < NEURONS; i++) {
    const side = i % 2 === 0 ? -1 : 1;
    const u = random() * 2 - 1;
    const phi = random() * Math.PI * 2;
    const ring = Math.sqrt(1 - u * u);
    const shell = 0.82 + random() * 0.18;
    const x = side * (0.36 + 0.35 * ring * Math.cos(phi) * shell);
    const y = (0.06 + 0.37 * u * shell) * (1 + 0.02 * Math.sin(x * 9));
    const z = 0.52 * ring * Math.sin(phi) * shell;
    if (Math.abs(x) < 0.055) continue; // the longitudinal fissure
    addNeuron(x, y, z, 2.0 + random() * 2.8);
  }
  // Temporal lobes: a lower-lateral bulge on each side, which is what makes a point cloud read as
  // a brain rather than two eggs.
  for (let i = 0; i < 360; i++) {
    const side = i % 2 === 0 ? -1 : 1;
    const u = random() * 2 - 1;
    const phi = random() * Math.PI * 2;
    const ring = Math.sqrt(1 - u * u);
    const shell = 0.8 + random() * 0.2;
    addNeuron(
      side * (0.44 + 0.13 * ring * Math.cos(phi) * shell),
      -0.13 + 0.12 * u * shell,
      0.08 + 0.27 * ring * Math.sin(phi) * shell,
      1.5 + random() * 1.9
    );
  }
  // Cerebellum: a smaller, denser mass below and behind the occipital lobes.
  for (let i = 0; i < 480; i++) {
    let x, y, z;
    do {
      x = gaussian() * 0.24;
      y = gaussian() * 0.13 - 0.4;
      z = gaussian() * 0.2 - 0.36;
    } while ((x * x) / 0.09 + (y * y) / 0.03 + (z * z) / 0.06 > 1);
    addNeuron(x, y, z, 1.6 + random() * 2.0);
  }
  // Brainstem: a tapering column from the centre down to the spinal cord.
  for (let i = 0; i < 200; i++) {
    const t = random();
    const radius = 0.075 * (1 - t * 0.55);
    const angle = random() * Math.PI * 2;
    addNeuron(Math.cos(angle) * radius, -0.32 - t * 0.42, -0.08 + Math.sin(angle) * radius, 1.5 + random() * 1.8);
  }

  // Synapses: connect each neuron to a nearby one, biased within a hemisphere.
  const edges = [];
  const pointCount = positions.length / 3;
  for (let i = 0; i < pointCount; i++) {
    const xi = positions[i * 3], yi = positions[i * 3 + 1], zi = positions[i * 3 + 2];
    for (let attempt = 0; attempt < 4; attempt++) {
      const j = Math.floor(random() * pointCount);
      if (j === i) continue;
      const dx = positions[j * 3] - xi, dy = positions[j * 3 + 1] - yi, dz = positions[j * 3 + 2] - zi;
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (distance < 0.14) {
        edges.push(xi, yi, zi, positions[j * 3], positions[j * 3 + 1], positions[j * 3 + 2]);
        break;
      }
    }
  }

  const pointProgram = compile(
    "attribute vec3 aPos;attribute float aSize;attribute float aGlow;uniform mat4 uMatrix;uniform float uTime;uniform float uScale;varying float vGlow;" +
    "void main(){vec4 p=uMatrix*vec4(aPos,1.0);gl_Position=p;gl_PointSize=aSize*uScale*(1.0+0.3*sin(uTime*1.7+aGlow*6.283));vGlow=aGlow;}",
    "precision mediump float;varying float vGlow;void main(){vec2 c=gl_PointCoord-0.5;float d=length(c);if(d>0.5)discard;float a=smoothstep(0.5,0.0,d);gl_FragColor=vec4(mix(vec3(0.30,0.94,0.90),vec3(0.63,0.48,1.0),vGlow),a*0.8);}"
  );
  const lineProgram = compile(
    "attribute vec3 aPos;uniform mat4 uMatrix;void main(){gl_Position=uMatrix*vec4(aPos,1.0);}",
    "precision mediump float;void main(){gl_FragColor=vec4(0.42,0.88,1.0,0.55);}"
  );
  if (!pointProgram || !lineProgram) return;

  const pointBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, pointBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(positions), gl.STATIC_DRAW);
  const sizeBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, sizeBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(sizes), gl.STATIC_DRAW);
  const glowBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, glowBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(glows), gl.STATIC_DRAW);
  // A sparse wireframe over the same ellipsoids. Point clouds alone read as a nebula; the latitude
  // and longitude arcs are what make the two lobes, the cerebellum and the midline visible.
  const wire = [];
  function ellipsoidWire(cx, cy, cz, rx, ry, rz, { longitudes = 12, latitudes = 9, steps = 26 } = {}) {
    const point = (theta, phi) => [
      cx + rx * Math.sin(theta) * Math.cos(phi),
      cy + ry * Math.cos(theta),
      cz + rz * Math.sin(theta) * Math.sin(phi)
    ];
    for (let l = 0; l < longitudes; l += 1) {
      const phi = (l / longitudes) * Math.PI * 2;
      let previous = point(0.001, phi);
      for (let s = 1; s <= steps; s += 1) {
        const next = point((s / steps) * Math.PI, phi);
        wire.push(...previous, ...next);
        previous = next;
      }
    }
    for (let b = 1; b < latitudes; b += 1) {
      const theta = (b / latitudes) * Math.PI;
      let previous = point(theta, 0);
      for (let s = 1; s <= steps; s += 1) {
        const next = point(theta, (s / steps) * Math.PI * 2);
        wire.push(...previous, ...next);
        previous = next;
      }
    }
  }
  ellipsoidWire(-0.36, 0.06, 0, 0.35, 0.37, 0.52);
  ellipsoidWire(0.36, 0.06, 0, 0.35, 0.37, 0.52);
  ellipsoidWire(0, -0.4, -0.36, 0.24, 0.13, 0.2, { longitudes: 8, latitudes: 5, steps: 18 });

  const edgeBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, edgeBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(edges), gl.STATIC_DRAW);
  const wireBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, wireBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(wire), gl.STATIC_DRAW);

  function compile(vertexSource, fragmentSource) {
    const vertex = gl.createShader(gl.VERTEX_SHADER);
    gl.shaderSource(vertex, vertexSource);
    gl.compileShader(vertex);
    if (!gl.getShaderParameter(vertex, gl.COMPILE_STATUS)) return null;
    const fragment = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(fragment, fragmentSource);
    gl.compileShader(fragment);
    if (!gl.getShaderParameter(fragment, gl.COMPILE_STATUS)) return null;
    const program = gl.createProgram();
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    return gl.getProgramParameter(program, gl.LINK_STATUS) ? program : null;
  }

  function resize() {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(canvas.clientWidth * ratio);
    canvas.height = Math.floor(canvas.clientHeight * ratio);
    gl.viewport(0, 0, canvas.width, canvas.height);
  }
  resize();
  window.addEventListener("resize", resize);

  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
  gl.clearColor(0, 0, 0, 0);

  const started = performance.now();
  function frame(now) {
    const time = (now - started) / 1000;
    // Activity comes from the last observed run list. It changes speed and pulse, and is never used
    // to imply that work is happening when no unsettled mission was seen.
    const activity = Math.max(0, Math.min(1, Number(window.__habitatActivity && window.__habitatActivity.level) || 0));
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const aspect = canvas.width / Math.max(1, canvas.height);
    const angle = reduce ? 0.5 : time * (0.09 + activity * 0.2);
    const matrix = multiply(
      perspective(0.9, aspect, 0.1, 10),
      multiply(translation(0, 0.02, -2.12), multiply(rotationX(-0.22), rotationY(angle + 0.22)))
    );

    gl.useProgram(lineProgram);
    gl.uniformMatrix4fv(gl.getUniformLocation(lineProgram, "uMatrix"), false, matrix);
    const linePos = gl.getAttribLocation(lineProgram, "aPos");
    gl.bindBuffer(gl.ARRAY_BUFFER, edgeBuffer);
    gl.enableVertexAttribArray(linePos);
    gl.vertexAttribPointer(linePos, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, wireBuffer);
    gl.vertexAttribPointer(linePos, 3, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.LINES, 0, wire.length / 3);
    gl.bindBuffer(gl.ARRAY_BUFFER, edgeBuffer);
    gl.vertexAttribPointer(linePos, 3, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.LINES, 0, edges.length / 3);

    gl.useProgram(pointProgram);
    gl.uniformMatrix4fv(gl.getUniformLocation(pointProgram, "uMatrix"), false, matrix);
    gl.uniform1f(gl.getUniformLocation(pointProgram, "uTime"), time * (0.6 + activity * 1.8));
    // Point size is in device pixels, so scale it by the backing-store ratio to keep the neurons
    // the same apparent size on a high-density phone screen.
    gl.uniform1f(gl.getUniformLocation(pointProgram, "uScale"), Math.min(window.devicePixelRatio || 1, 2));
    const pos = gl.getAttribLocation(pointProgram, "aPos");
    gl.bindBuffer(gl.ARRAY_BUFFER, pointBuffer);
    gl.enableVertexAttribArray(pos);
    gl.vertexAttribPointer(pos, 3, gl.FLOAT, false, 0, 0);
    const size = gl.getAttribLocation(pointProgram, "aSize");
    gl.bindBuffer(gl.ARRAY_BUFFER, sizeBuffer);
    gl.enableVertexAttribArray(size);
    gl.vertexAttribPointer(size, 1, gl.FLOAT, false, 0, 0);
    const glow = gl.getAttribLocation(pointProgram, "aGlow");
    gl.bindBuffer(gl.ARRAY_BUFFER, glowBuffer);
    gl.enableVertexAttribArray(glow);
    gl.vertexAttribPointer(glow, 1, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.POINTS, 0, pointCount);

    if (!reduce) requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

/**
 * Mount the page. `app` only needs Express' `get(path, handler)`.
 */
export function registerControlCenter(app, { version = "unknown" } = {}) {
  app.get(CONTROL_CENTER_PATH, (_req, res) => {
    res.type("html").send(renderControlCenter({ version }));
  });
  app.get(CONTROL_CENTER_PATH + "/app.js", (_req, res) => {
    res.type("application/javascript").send(clientSource());
  });
  return { path: CONTROL_CENTER_PATH };
}

/**
 * The browser script as text. Both functions are self-contained, so shipping their source keeps the
 * page dependency-free and still lets `node --check` validate the real code we serve.
 */
export function clientSource() {
  return "var startBrain = " + startBrain.toString() + ";\n" + avatarClientSource() + "\n(" + clientApp.toString() + ")();";
}
