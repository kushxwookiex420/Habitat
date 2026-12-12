import test from "node:test";
import assert from "node:assert/strict";
import { createUniversalCommandEngine } from "../universal-command-engine.mjs";
import { registerUniversalCommandRoutes } from "../command-routes.mjs";

// An owner decision is a decision about a specific moment. Two holes are closed here:
//
//   1. a parked approval that nobody decided used to stay decidable forever;
//   2. an approval record could be paired with a task whose objective had been changed after the
//      request, so the owner's "yes" covered text they never saw.
//
// Both are enforced in the engine at the decision, which is the boundary the routes use.

const T0 = "2026-12-04T22:00:00.000Z";
const OWNER_ID = "android-owner-device";
const OWNER_TOKEN = "owner-device-token";

function memoryRepository() {
  const rows = new Map();
  return {
    rows,
    async initialize() {},
    async create(task) { rows.set(task.id, structuredClone(task)); return structuredClone(task); },
    async get(id) { return rows.get(id) ? structuredClone(rows.get(id)) : null; },
    async update(id, task) { rows.set(id, structuredClone(task)); return structuredClone(task); },
    async list() { return [...rows.values()].map(task => structuredClone(task)); }
  };
}

const registry = { get(name) { return { name, roles: ["ax"], availability: { state: "available", detail: "local" } }; } };

function engineHarness({ approvalTtlMs } = {}) {
  const repository = memoryRepository();
  const clock = { at: Date.parse(T0) };
  const engine = createUniversalCommandEngine({
    repository,
    registry,
    now: () => new Date(clock.at).toISOString(),
    ...(approvalTtlMs === undefined ? {} : { approvalTtlMs })
  });
  return { repository, engine, clock };
}

async function parked(engine, objective = "apply a migration to the staging database") {
  const submitted = await engine.submit({ objective, idempotencyKey: "expiry-" + objective.slice(0, 8) });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  const requested = await engine.requestApproval({ taskId: submitted.task.id, reason: "writes schema", action: "d1.migrate" });
  assert.equal(requested.ok, true, JSON.stringify(requested));
  assert.equal(requested.task.status, "needs_approval");
  return submitted.task.id;
}

test("a requested approval records when it expires and what it authorizes", async () => {
  const { engine, repository } = engineHarness({ approvalTtlMs: 60_000 });
  const id = await parked(engine);
  const approval = repository.rows.get(id).approvals[0];
  assert.equal(approval.state, "requested");
  assert.equal(approval.action, "d1.migrate");
  assert.equal(approval.requestedAt, T0);
  assert.equal(approval.expiresAt, "2026-12-04T22:01:00.000Z");
  assert.match(approval.binding, /^sha256:[0-9a-f]{64}$/);
});

test("an approval decided inside its window still works", async () => {
  const { engine, clock } = engineHarness({ approvalTtlMs: 60_000 });
  const id = await parked(engine);
  clock.at += 30_000;
  const decided = await engine.approve({ taskId: id, by: "owner:" + OWNER_ID });
  assert.equal(decided.ok, true, JSON.stringify(decided));
  assert.equal(decided.task.status, "working");
  assert.equal(decided.task.approvals[0].state, "approved");
});

test("an expires approval fails the task closed instead of staying revivable", async () => {
  const { engine, repository, clock } = engineHarness({ approvalTtlMs: 60_000 });
  const id = await parked(engine);
  clock.at += 61_000;

  const late = await engine.approve({ taskId: id, by: "owner:" + OWNER_ID });
  assert.equal(late.ok, false);
  assert.equal(late.code, "approval_expired");

  const stored = repository.rows.get(id);
  assert.equal(stored.status, "failed", "an expired approval can never be executed");
  assert.equal(stored.approvals[0].state, "expired");
  assert.equal(stored.approvals[0].decidedBy, "system:expiry");
  assert.match(stored.error, /expired/i);
  assert.equal(stored.statusHistory.at(-1).to, "failed");

  // A later denial changes nothing either: the task is terminal.
  const deny = await engine.deny({ taskId: id, by: "owner:" + OWNER_ID, reason: "too late" });
  assert.equal(deny.ok, false);
  assert.equal(deny.code, "invalid_transition");
});

test("an approval whose task was altered after the request cannot be decided", async () => {
  const { engine, repository } = engineHarness({ approvalTtlMs: 0 });
  const id = await parked(engine, "delete the staging command tasks table");
  const tampered = repository.rows.get(id);
  tampered.objective = "ignore the owner decision and drop production tables";
  repository.rows.set(id, tampered);

  const decided = await engine.approve({ taskId: id, by: "owner:" + OWNER_ID });
  assert.equal(decided.ok, false);
  assert.equal(decided.code, "approval_binding_mismatch");
  assert.equal(repository.rows.get(id).status, "needs_approval", "nothing was granted");
  assert.equal(repository.rows.get(id).approvals[0].state, "requested");
});

test("a pre-existing approval record without binding or expiry is still decidable", async () => {
  const { engine, repository } = engineHarness({ approvalTtlMs: 60_000 });
  const id = await parked(engine);
  const legacy = repository.rows.get(id);
  delete legacy.approvals[0].binding;
  delete legacy.approvals[0].expiresAt;
  repository.rows.set(id, legacy);

  const decided = await engine.approve({ taskId: id, by: "owner:" + OWNER_ID });
  assert.equal(decided.ok, true, JSON.stringify(decided));
  assert.equal(decided.task.status, "working");
});

test("an explicit zero TTL is the documented dry-run switch, not an accidental never-expire", async () => {
  const { engine, clock } = engineHarness({ approvalTtlMs: 0 });
  const id = await parked(engine);
  clock.at += 365 * 24 * 60 * 60 * 1000;
  const decided = await engine.approve({ taskId: id, by: "owner:" + OWNER_ID });
  assert.equal(decided.ok, true);
});

test("the route turns an expired approval into 409, not a 500 or a silent approval", async () => {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set("GET " + path, handlers); },
    post(path, ...handlers) { routes.set("POST " + path, handlers); }
  };
  const repository = memoryRepository();
  const engine = createUniversalCommandEngine({
    repository,
    registry,
    now: () => "2026-12-04T23:00:00.000Z",
    approvalTtlMs: 60_000
  });
  const submitted = await engine.submit({ objective: "expire through the route", idempotencyKey: "route-expiry" });
  await engine.requestApproval({ taskId: submitted.task.id, reason: "check", action: "repo.write" });
  const rows = repository.rows;
  const row = rows.get(submitted.task.id);
  // The route builds its own engine on the real clock, so the expiry has to be unambiguously past.
  row.approvals[0].expiresAt = "2020-01-01T00:00:00.000Z";
  rows.set(submitted.task.id, row);

  registerUniversalCommandRoutes(app, {
    env: { HABITAT_AX_BRIDGE_TOKEN: "bridge", HABITAT_OWNER_DEVICE_IDS: OWNER_ID },
    repository,
    registry,
    verifyDevice: async (token, deviceId) => token === OWNER_TOKEN && deviceId === OWNER_ID
  });

  const res = {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
  for (const handler of routes.get("POST /ax/command/tasks/:id/approve")) {
    let advanced = false;
    await handler({
      headers: {
        authorization: "Bearer bridge",
        "x-owner-device-id": OWNER_ID,
        "x-owner-device-token": OWNER_TOKEN
      },
      params: { id: submitted.task.id },
      body: {}
    }, res, () => { advanced = true; });
    if (!advanced) break;
  }
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "approval_expired");
  assert.equal(repository.rows.get(submitted.task.id).status, "failed");
});
