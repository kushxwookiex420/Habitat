import test from "node:test";
import assert from "node:assert/strict";
import { registerDeviceCommandBridge } from "../device-command-bridge.mjs";

/*
 * Mission 041 regression: the supervisor resolver used to require the optional `query` injection,
 * which only tests and embedders pass. In a real deployment nothing injects it, so the resolver
 * unmounted itself and every supervisor route answered 503 `supervisor_not_configured`. These
 * tests mount the bridge exactly as server.mjs does - D1 credentials in env, no injected query -
 * and prove the routes are actually served.
 */

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const DATABASE = "11111111-2222-4333-8444-555555555555";
const AX_TOKEN = "mission-041-ax-token";

function makeApp() {
  const routes = new Map();
  const app = {
    routes,
    use() { return app; },
    all(path, ...handlers) { routes.set("ALL " + path, handlers); return app; },
    get(path, ...handlers) { routes.set("GET " + path, handlers); return app; },
    post(path, ...handlers) { routes.set("POST " + path, handlers); return app; },
    put(path, ...handlers) { routes.set("PUT " + path, handlers); return app; },
    patch(path, ...handlers) { routes.set("PATCH " + path, handlers); return app; },
    delete(path, ...handlers) { routes.set("DELETE " + path, handlers); return app; }
  };
  return app;
}

async function invoke(app, key, req) {
  const handlers = app.routes.get(key);
  assert.ok(handlers, "route exists: " + key);
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    set() { return this; },
    header() { return this; },
    end() { return this; },
    type() { return this; },
    setHeader() { return this; },
    send(body) { this.body = body; return this; }
  };
  let index = 0;
  while (index < handlers.length) {
    let called = false;
    await handlers[index](req, res, () => { called = true; index += 1; });
    if (!called) break;
  }
  return res;
}

// An empty D1 database: every statement succeeds and reports no rows, which is all a first read of
// the supervisor needs. Batching is answered the same way so additive store initialization is quiet.
function d1Stub() {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), body: String(options.body || "") });
    return {
      ok: true,
      status: 200,
      async json() {
        return { success: true, result: [{ results: [], success: true, meta: { changes: 0 } }] };
      },
      async text() { return ""; }
    };
  };
  return { fetchImpl, calls };
}

function deployedBridge() {
  const env = {
    HABITAT_AX_COMMAND_TOKEN: AX_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    HABITAT_D1_DATABASE_ID: DATABASE,
    HABITAT_D1_API_TOKEN: "d1-api-token"
  };
  const app = makeApp();
  const { fetchImpl, calls } = d1Stub();
  // Deliberately no `query` argument: server.mjs passes only env, the runtime hooks and the owner
  // verifier. Anything that needs D1 must derive it from env itself.
  const bridge = registerDeviceCommandBridge(app, { env, fetchImpl, handleSignals: false });
  return { app, bridge, calls, env };
}

function supervisorRequest(method, token = AX_TOKEN, body = {}) {
  return {
    method,
    path: "/ax/command/supervisor",
    originalUrl: "/ax/command/supervisor",
    headers: token ? { authorization: "Bearer " + token } : {},
    query: {},
    params: {},
    body
  };
}

test("supervisor is mounted from env D1 alone, without an injected query", async () => {
  const { app } = deployedBridge();
  const res = await invoke(app, "GET /ax/command/supervisor", supervisorRequest("GET"));
  assert.notEqual(res.statusCode, 503, "deployed bridge must not answer 503: " + JSON.stringify(res.body));
  assert.notEqual(res.body?.code, "supervisor_not_configured");
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.autonomy.level, 0);
});

test("an unreadable decision ledger is a 503, never an empty success", async () => {
  // Every read succeeds except the durable decisions table. The route must not answer 200 with an
  // empty list: that would read as "nothing needs the owner" while the evidence was unreadable.
  const env = {
    HABITAT_AX_COMMAND_TOKEN: AX_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    HABITAT_D1_DATABASE_ID: DATABASE,
    HABITAT_D1_API_TOKEN: "d1-api-token"
  };
  const fetchImpl = async (_url, options = {}) => {
    const body = String(options.body || "");
    const broken = /habitat_ax_recovery_decisions/.test(body);
    return {
      ok: true,
      status: 200,
      async json() {
        return broken
          ? { success: false, errors: [{ code: 7500, message: "no such table: habitat_ax_recovery_decisions" }], result: [] }
          : { success: true, result: [{ results: [], success: true, meta: { changes: 0 } }] };
      },
      async text() { return ""; }
    };
  };
  const app = makeApp();
  registerDeviceCommandBridge(app, { env, fetchImpl, handleSignals: false });
  const res = await invoke(app, "GET /ax/command/supervisor", supervisorRequest("GET"));
  assert.equal(res.statusCode, 503, JSON.stringify(res.body));
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, "supervisor_history_unavailable");
  assert.deepEqual(res.body.unavailable, ["decisions"]);
  assert.equal(res.body.decisions, null, "unread decisions are null, never an empty list");
  assert.equal(res.body.recoveryRequired, null);
});

test("supervisor routes still require the command credential when mounted", async () => {
  const { app } = deployedBridge();
  const anonymous = await invoke(app, "GET /ax/command/supervisor", supervisorRequest("GET", null));
  assert.equal(anonymous.statusCode, 401);
  const wrong = await invoke(app, "GET /ax/command/supervisor", supervisorRequest("GET", "not-the-token"));
  assert.equal(wrong.statusCode, 401);
  const cycle = await invoke(app, "POST /ax/command/supervisor/cycle", supervisorRequest("POST", null));
  assert.equal(cycle.statusCode, 401);
});

test("a mounted supervisor cycle runs observe-only and applies no recovery", async () => {
  const { app, calls } = deployedBridge();
  const res = await invoke(
    app,
    "POST /ax/command/supervisor/cycle",
    supervisorRequest("POST", AX_TOKEN, { trigger: "wiring-test" })
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.autonomyLevel, 0);
  assert.ok(res.body.cycleId);
  // Recovery is counted, not applied: the cycle ran at level 0 and never reached for control.
  assert.equal(res.body.counters.tasksRecovered, 0);
  assert.equal(res.body.emergencyStop, false);
  // The cycle read and wrote through the deployment's own D1 endpoint, not a private store.
  assert.ok(calls.some(call => call.url.includes(DATABASE)), "cycle used the env D1 database");
  assert.ok(
    calls.some(call => /habitat_ax_supervisor_cycles|habitat_ax_operational_events/.test(call.body)),
    "cycle reached the supervisor tables"
  );
});

test("raising autonomy without the device-capable credential is refused", async () => {
  const { app } = deployedBridge();
  const res = await invoke(
    app,
    "POST /ax/command/supervisor/autonomy",
    supervisorRequest("POST", AX_TOKEN, { level: 1 })
  );
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.ok, false);
});
