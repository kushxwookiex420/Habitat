import test from "node:test";
import assert from "node:assert/strict";
import { registerUniversalCommandRoutes } from "../command-routes.mjs";

// Acceptance suite for the owner approval path of a command task:
//
//   Ax submits -> Ax requests approval -> needs_approval -> owner device decides -> working | failed
//
// Every test drives the real route handlers and the real universal command engine over an in-memory
// repository. The phone's actual device credential is never used, printed or needed: the verifier is
// a stand-in with the same contract (token + device id -> boolean), so the code under test is the
// production authorization path, not a copy of it.
//
// Known gaps this suite deliberately does not dress up as passing:
//   - a command-task approval has no expiry: only the network approval gate has a TTL;
//   - a command-task approval is not cryptographically bound to the action payload.

const OWNER_ID = "android-owner-device";
const OTHER_ID = "android-other-device";
const OWNER_TOKEN = "owner-device-token";
const OTHER_TOKEN = "other-device-token";
const BRIDGE = "bridge-token";
const COMMAND = "command-token";

// A device credential is only valid for the device it belongs to. This is what makes "another
// device" a real negative case rather than a shared-secret shortcut.
const verifier = async (token, deviceId) => {
  if (deviceId === OWNER_ID) return token === OWNER_TOKEN;
  if (deviceId === OTHER_ID) return token === OTHER_TOKEN;
  return false;
};

function makeApp() {
  const routes = new Map();
  return {
    routes,
    get(path, ...handlers) { routes.set("GET " + path, handlers); },
    post(path, ...handlers) { routes.set("POST " + path, handlers); }
  };
}

function responseRecorder() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

async function invoke(app, key, req = {}) {
  const handlers = app.routes.get(key);
  assert.ok(handlers, "registered route: " + key);
  const res = responseRecorder();
  for (const handler of handlers) {
    let advanced = false;
    await handler(req, res, () => { advanced = true; });
    if (!advanced) break;
  }
  return res;
}

function memoryRepository() {
  const rows = new Map();
  return {
    rows,
    async initialize() {},
    async create(task) { rows.set(task.id, structuredClone(task)); return structuredClone(task); },
    async get(id) { return rows.get(id) ? structuredClone(rows.get(id)) : null; },
    async update(id, task) { rows.set(id, structuredClone(task)); return structuredClone(task); },
    async list({ status = null, limit = 50 } = {}) {
      return [...rows.values()]
        .filter(task => !status || task.status === status)
        .slice(0, Math.max(1, Math.min(100, Number(limit) || 50)))
        .map(task => structuredClone(task));
    }
  };
}

const registry = {
  get(name) {
    return { name, roles: ["ax"], availability: { state: "available", detail: "local" } };
  },
  approvalRequiredFor() { return { required: true, known: true, reason: "test capability" }; },
  summary() { return { ok: true, count: 1, tools: [{ name: "system.health" }] }; }
};

function harness(extra = {}) {
  const app = makeApp();
  const repository = memoryRepository();
  const audits = [];
  const security = [];
  registerUniversalCommandRoutes(app, {
    env: {
      HABITAT_AX_BRIDGE_TOKEN: BRIDGE,
      HABITAT_AX_COMMAND_TOKEN: COMMAND,
      HABITAT_OWNER_DEVICE_IDS: OWNER_ID
    },
    repository,
    registry,
    verifyDevice: verifier,
    audit: async entry => { audits.push(entry); },
    securityProvider: { record: async entry => { security.push(entry); } },
    ...extra
  });
  return { app, repository, audits, security };
}

const bridgeAuth = { authorization: "Bearer " + BRIDGE };
const commandAuth = { authorization: "Bearer " + COMMAND };
const ownerHeaders = {
  ...bridgeAuth,
  "x-owner-device-id": OWNER_ID,
  "x-owner-device-token": OWNER_TOKEN
};

/** Submit a task as Ax and park it at needs_approval, returning its id. */
async function parkForApproval(app) {
  const submitted = await invoke(app, "POST /ax/command/tasks", {
    headers: bridgeAuth,
    body: { objective: "synthetic approval acceptance task", idempotencyKey: "acceptance-" + Math.random().toString(36).slice(2) }
  });
  assert.equal(submitted.statusCode, 201, JSON.stringify(submitted.body));
  const id = submitted.body.task.id;
  const requested = await invoke(app, "POST /ax/command/tasks/:id/approval", {
    headers: bridgeAuth,
    params: { id },
    body: { reason: "engineering change requires owner sign-off", action: "repo.write" }
  });
  assert.equal(requested.statusCode, 200, JSON.stringify(requested.body));
  assert.equal(requested.body.task.status, "needs_approval");
  return id;
}

test("POSITIVE: the owner device approves a parked task and it becomes executable work", async () => {
  const { app, repository, audits, security } = harness();
  const id = await parkForApproval(app);

  const before = repository.rows.get(id);
  assert.equal(before.status, "needs_approval");
  assert.equal(before.approvals[0].state, "requested");
  assert.equal(before.approvals[0].requestedBy, "ax");

  const approved = await invoke(app, "POST /ax/command/tasks/:id/approve", {
    headers: ownerHeaders, params: { id }, body: {}
  });
  assert.equal(approved.statusCode, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.approved, true);
  assert.equal(approved.body.task.status, "working");

  const stored = repository.rows.get(id);
  assert.equal(stored.approvals[0].state, "approved");
  assert.equal(stored.approvals[0].decidedBy, "owner:" + OWNER_ID, "identity comes from the verified device");
  assert.ok(stored.approvals[0].decidedAt, "the decision is timestamped");
  assert.deepEqual(
    stored.statusHistory.map(entry => entry.to),
    ["queued", "needs_approval", "working"],
    "the transition log records the approval as its own step"
  );

  assert.ok(audits.some(entry => entry.event === "command.approved" && entry.actorDeviceId === OWNER_ID && entry.targetDeviceId === id));
  assert.ok(security.some(entry => entry.category === "owner.authorization" && entry.outcome === "allowed"));
});

test("POSITIVE: an owner denial is terminal and carries the reason", async () => {
  const { app, repository, audits } = harness();
  const id = await parkForApproval(app);

  const denied = await invoke(app, "POST /ax/command/tasks/:id/deny", {
    headers: ownerHeaders, params: { id }, body: { reason: "margin too thin" }
  });
  assert.equal(denied.statusCode, 200, JSON.stringify(denied.body));
  assert.equal(denied.body.approved, false);
  assert.equal(denied.body.task.status, "failed");

  const stored = repository.rows.get(id);
  assert.equal(stored.approvals[0].state, "denied");
  assert.match(stored.error, /Denied by owner:/);
  assert.match(stored.error, /margin too thin/);
  assert.ok(audits.some(entry => entry.event === "command.denied" && entry.actorDeviceId === OWNER_ID));
});

test("NEGATIVE: the Ax command token may request an approval but may never give one", async () => {
  const { app, repository, security } = harness();
  const id = await parkForApproval(app);

  const res = await invoke(app, "POST /ax/command/tasks/:id/approve", {
    headers: { ...commandAuth, "x-owner-device-id": OWNER_ID, "x-owner-device-token": OWNER_TOKEN },
    params: { id },
    body: {}
  });
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, "command_token_cannot_approve");
  assert.equal(repository.rows.get(id).status, "needs_approval", "nothing was modified");
  assert.ok(security.some(entry => entry.category === "owner.rejection" && entry.summary.includes("command token")));
});

test("NEGATIVE: missing, invalid and foreign device credentials are each refused by name", async () => {
  const { app, repository } = harness();
  const id = await parkForApproval(app);

  const missing = await invoke(app, "POST /ax/command/tasks/:id/approve", {
    headers: bridgeAuth, params: { id }, body: {}
  });
  assert.equal(missing.statusCode, 401);
  assert.equal(missing.body.code, "owner_required");

  const invalid = await invoke(app, "POST /ax/command/tasks/:id/approve", {
    headers: { ...bridgeAuth, "x-owner-device-id": OWNER_ID, "x-owner-device-token": "wrong-token" },
    params: { id }, body: {}
  });
  assert.equal(invalid.statusCode, 401);
  assert.equal(invalid.body.code, "owner_invalid");

  // A genuinely valid credential for a different device: authentication passes, authorization fails.
  const foreign = await invoke(app, "POST /ax/command/tasks/:id/approve", {
    headers: { ...bridgeAuth, "x-owner-device-id": OTHER_ID, "x-owner-device-token": OTHER_TOKEN },
    params: { id }, body: {}
  });
  assert.equal(foreign.statusCode, 403);
  assert.equal(foreign.body.code, "not_owner");

  // Impersonating the owner id with another device's token is still invalid, not not_owner.
  const spoof = await invoke(app, "POST /ax/command/tasks/:id/approve", {
    headers: { ...bridgeAuth, "x-owner-device-id": OWNER_ID, "x-owner-device-token": OTHER_TOKEN },
    params: { id }, body: {}
  });
  assert.equal(spoof.statusCode, 401);
  assert.equal(spoof.body.code, "owner_invalid");

  assert.equal(repository.rows.get(id).status, "needs_approval", "no refusal changed the task");
  assert.equal(repository.rows.get(id).approvals[0].state, "requested");
});

test("NEGATIVE: a valid device with no configured owner is a misconfiguration, not a decision", async () => {
  const { app } = harness({ env: { HABITAT_AX_BRIDGE_TOKEN: BRIDGE, HABITAT_AX_COMMAND_TOKEN: COMMAND } });
  const id = await parkForApproval(app);
  const res = await invoke(app, "POST /ax/command/tasks/:id/approve", {
    headers: ownerHeaders, params: { id }, body: {}
  });
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "owner_unconfigured");
  assert.match(res.body.error, /HABITAT_OWNER_DEVICE_IDS/);
});

test("NEGATIVE: a replay cannot decide twice, and does not disturb the first decision", async () => {
  const { app, repository, audits } = harness();
  const id = await parkForApproval(app);

  const first = await invoke(app, "POST /ax/command/tasks/:id/approve", {
    headers: ownerHeaders, params: { id }, body: {}
  });
  assert.equal(first.statusCode, 200);

  const replay = await invoke(app, "POST /ax/command/tasks/:id/approve", {
    headers: ownerHeaders, params: { id }, body: {}
  });
  assert.equal(replay.statusCode, 409);
  assert.equal(replay.body.code, "invalid_transition");

  const flip = await invoke(app, "POST /ax/command/tasks/:id/deny", {
    headers: ownerHeaders, params: { id }, body: { reason: "changed my mind" }
  });
  assert.equal(flip.statusCode, 409);
  assert.equal(flip.body.code, "invalid_transition");

  const stored = repository.rows.get(id);
  assert.equal(stored.approvals.length, 1, "no second approval record was appended");
  assert.equal(stored.approvals[0].state, "approved");
  assert.equal(audits.filter(entry => entry.event === "command.approved").length, 1);
});

test("NEGATIVE: a task that is not waiting for approval cannot be approved", async () => {
  const { app } = harness();
  const submitted = await invoke(app, "POST /ax/command/tasks", {
    headers: bridgeAuth,
    body: { objective: "task that never parked", idempotencyKey: "not-parked-1" }
  });
  assert.equal(submitted.statusCode, 201);
  const id = submitted.body.task.id;

  const res = await invoke(app, "POST /ax/command/tasks/:id/approve", {
    headers: ownerHeaders, params: { id }, body: {}
  });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "invalid_transition");
});

test("NEGATIVE: a task fenced by a live worker cannot be decided around it", async () => {
  const { app, repository } = harness();
  const at = new Date().toISOString();
  const id = "cmd_fenced_acceptance";
  repository.rows.set(id, {
    id,
    objective: "live worker task",
    status: "needs_approval",
    createdAt: at,
    updatedAt: at,
    attempts: 1,
    approvals: [{ state: "requested", reason: "check", requestedAt: at, requestedBy: "ax" }],
    statusHistory: [],
    fence: "fence-abc",
    claimedBy: "worker-1"
  });

  const res = await invoke(app, "POST /ax/command/tasks/:id/approve", {
    headers: ownerHeaders, params: { id }, body: {}
  });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "task_owned_by_worker");
  assert.equal(repository.rows.get(id).approvals[0].state, "requested");
});

test("the audit trail records the actor that was verified, never a caller-supplied identity", async () => {
  const { app, audits, security } = harness();
  const id = await parkForApproval(app);
  await invoke(app, "POST /ax/command/tasks/:id/approve", {
    headers: { ...ownerHeaders, "x-owner-device-id": OWNER_ID, "x-actor": "owner:somebody-else" },
    params: { id },
    body: { by: "owner:somebody-else" }
  });

  const approvalAudit = audits.find(entry => entry.event === "command.approved");
  assert.equal(approvalAudit.actorDeviceId, OWNER_ID);
  const text = JSON.stringify({ audits, security });
  assert.equal(text.includes(OWNER_TOKEN), false, "no device credential reaches the audit trail");
});
