import test from "node:test";
import assert from "node:assert/strict";
import { clientSource, CONTROL_CENTER_PATH, registerControlCenter, renderControlCenter } from "../control-center.mjs";

/**
 * The control center is a served page, so these are contract tests on the bytes we actually send:
 * the required sections exist, the browser talks to the real authenticated API, and no credential or
 * placeholder status is baked into the page.
 */

test("the page exposes every required control-center section", () => {
  const html = renderControlCenter({ version: "0.5.0" });
  for (const tab of ["home", "chat", "workers", "tasks", "memory", "approvals", "missions", "agents", "device", "browser", "cockpit", "control", "test", "recovery", "security", "health"]) {
    assert.match(html, new RegExp('data-tab="' + tab + '"'), "tab " + tab);
  }
  assert.equal((html.match(/role="tab"/g) || []).length, 16);
  assert.match(html, /id="brain"/);
  assert.match(html, /id="ax-avatar"/);
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /Version 0\.5\.0/);
});

test("the control tab is wired to the durable control routes and re-reads server state", () => {
  const source = clientSource();
  for (const path of [
    "/ax/command/cockpit",
    "/ax/command/control/pause",
    "/ax/command/control/resume",
    "/ax/command/control/stop",
    "/ax/command/control/reset",
    "/ax/command/control/scheduler",
    "/ax/command/control/cancel/",
    "/ax/command/control/workloads",
    "/ax/command/tasks/",
    "/ax/command/tasks?status=needs_approval",
    "/approve",
    "/deny",
    "/ax/command/network/approvals",
    "/ax/command/recovery",
    "/ax/command/objectives",
    "/ax/command/tools"
  ]) {
    assert.ok(source.includes(path), "wired to " + path);
  }
  // Truthful status: the payload timestamp is shown and unknown stays unknown.
  assert.match(source, /payload\.generatedAt \|\| "unknown"/);
  assert.match(source, /execution readiness unknown/);
  assert.match(source, /nothing here is reported as clear/);
  // Consequential actions use the owner-device path, never the plain command token.
  assert.match(source, /ownerApi\("\/ax\/command\/control\/cancel\//);
  // Stop/reset/scheduler are dispatched with the owner flag, which routes them through ownerApi.
  assert.match(source, /"\/ax\/command\/control\/stop", \{[^}]*\}, true\)/);
  assert.match(source, /"\/ax\/command\/control\/reset", \{[^}]*\}, true\)/);
  // A mutation re-reads the composed payload afterwards; success is reported from the response.
  assert.match(source, /render\(\);\s*\}\s*catch \(error\) \{\s*notify\(label \+ " refused: "/);
});

test("the Home and Test screens are wired to real state and owner authorization", () => {
  const html = renderControlCenter({ version: "0.5.0" });
  assert.match(html, /id="avatar-wrap"/);
  assert.match(html, /id="avatar-caption"/);
  const source = clientSource();
  for (const path of [
    "/ax/command/readiness",
    "/ax/command/control/avatar",
    "/ax/command/acceptance",
    "/ax/command/acceptance/run",
    "/ax/command/acceptance/reset"
  ]) {
    assert.ok(source.includes(path), "wired to " + path);
  }
  // Running or resetting a scenario is an owner action, not a command-token action.
  assert.match(source, /ownerApi\("\/ax\/command\/acceptance\/run/);
  assert.match(source, /ownerApi\("\/ax\/command\/acceptance\/reset/);
  // The avatar is driven by the authenticated report; an absent report is offline, never activity.
  assert.match(source, /__habitatAvatarState/);
  assert.match(source, /AX state unavailable/);
  assert.match(source, /mode: "offline", reason: "no avatar report"/);
  assert.match(source, /awaiting_approval/);
  // No external asset or CDN is fetched by the avatar renderer.
  assert.doesNotMatch(source, /https?:\/\//);
});

test("the brain is a real 3D neural renderer, not a decorative sphere", () => {
  const source = clientSource();
  assert.match(source, /getContext\("webgl"/);
  assert.match(source, /NEURONS/);
  assert.match(source, /Cerebellum/);
  assert.match(source, /Brainstem/);
  assert.match(source, /Synapses/);
  assert.match(source, /gl\.drawArrays\(gl\.POINTS/);
  assert.match(source, /gl\.drawArrays\(gl\.LINES/);
  assert.match(source, /rotationY/);
});

test("every panel reads a real authenticated endpoint", () => {
  const source = clientSource();
  for (const path of [
    "/ax/command/runs",
    "/ax/command/presence",
    "/ax/command/tasks",
    "/ax/command/memory/stats",
    "/ax/command/memory/search",
    "/ax/command/history",
    "/ax/command/notifications",
    "/ax/command/diagnostics",
    "/ax/command/providers",
    "/ax/command/agents",
    "/ax/command/device/state",
    "/ax/command/device/capabilities",
    "/ax/command/recovery/incidents",
    "/ax/command/recovery/scan",
    "/ax/command/memory/insights",
    "/ax/command/scheduler/status",
    "/ax/command/scheduler/tick",
    "/ax/command/security/events",
    "/ax/command/security/integrity",
    "/ax/command/objectives/",
    "/ax/v1/browser",
    "/ax/v1/browser/history",
    "/ax/v1/browser/captures/",
    "/ax/v1/cockpit",
    "/ax/v1/supervisor/incidents",
    "/ax/v1/supervisor/scan",
    "/ax/v1/consults",
    "/ax/v1/session?sessionId="
  ]) {
    assert.ok(source.includes(path), "must call " + path);
  }
  assert.match(source, /authorization: "Bearer " \+ token\(\)/);
});

test("gateway panels use the gateway credential, never the command token", () => {
  const source = clientSource();
  assert.match(source, /const GATEWAY_TOKEN_KEY = "habitat\.ax\.gateway\.token"/);
  assert.match(source, /function gatewayToken\(\)/);
  assert.match(source, /async function gatewayApi\(/);
  // No bare api() call may target the gateway surface: presenting the command token there is exactly
  // what produced gateway_token_invalid against the live staging gateway.
  for (const match of source.matchAll(/(?<![A-Za-z])api\("(\/ax\/v1\/)/g)) {
    assert.fail("command token sent to " + match[1]);
  }
  assert.match(source, /gatewayApi\("\/ax\/v1\/cockpit"\)/);
  assert.match(source, /gatewayApi\("\/ax\/v1\/browser"\)/);
  // The cockpit overview is read from the command surface, whose credential the page already holds.
  assert.match(source, /api\("\/ax\/command\/cockpit"\)/);
  // Without a gateway token the page asks for one instead of firing a request that must 401.
  assert.match(source, /if \(!gatewayToken\(\)\)/);
  assert.match(source, /code = "gateway_credential_missing"/);
  assert.match(source, /id: "gateway-token"/);
  // The two credentials live in separate session slots.
  assert.match(source, /sessionStorage\.setItem\(GATEWAY_TOKEN_KEY, value\)/);
  assert.doesNotMatch(source, /sessionStorage\.setItem\(TOKEN_KEY, gatewayToken/);
});

test("no credential or placeholder status is baked into the page", () => {
  const html = renderControlCenter({ version: "0.5.0" });
  const source = clientSource();
  for (const text of [html, source]) {
    assert.doesNotMatch(text, /sk-[A-Za-z0-9]{16,}/);
    assert.doesNotMatch(text, /ghp_[A-Za-z0-9]{20,}/);
    assert.doesNotMatch(text, /localStorage/);
  }
  // The token is only ever read from sessionStorage, typed by the owner.
  assert.match(source, /sessionStorage\.getItem\(TOKEN_KEY\)/);
  assert.match(source, /sessionStorage\.setItem\(TOKEN_KEY, value\)/);
  // A missing token produces "locked", never a fabricated healthy state.
  assert.match(html, /Not connected/);
  assert.match(source, /it will not invent a status/);
  assert.match(source, /Configured is not tested/);
});

test("work is only shown from backend data, never seeded in the page", () => {
  const html = renderControlCenter({ version: "0.5.0" });
  assert.doesNotMatch(html, /worker-1|task-1|run_demo|example\.com/);
  assert.match(html, /Nothing here is simulated/);
  const source = clientSource();
  assert.match(source, /No runs recorded yet/);
  assert.match(source, /No command tasks exist/);
  assert.match(source, /No notifications recorded/);
});

test("the routes serve the page and its script", () => {
  const routes = new Map();
  const app = { get(path, handler) { routes.set(path, handler); } };
  registerControlCenter(app, { version: "9.9.9" });
  assert.equal(CONTROL_CENTER_PATH, "/control");
  assert.ok(routes.has("/control"));
  assert.ok(routes.has("/control/app.js"));

  const captured = {};
  const res = { type(value) { captured.type = value; return this; }, send(body) { captured.body = body; return this; } };
  routes.get("/control")({}, res);
  assert.equal(captured.type, "html");
  assert.match(captured.body, /Version 9\.9\.9/);

  routes.get("/control/app.js")({}, res);
  assert.equal(captured.type, "application/javascript");
  assert.match(captured.body, /^var startBrain = function startBrain/);
});
