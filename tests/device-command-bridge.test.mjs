import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerDeviceCommandBridge } from "../device-command-bridge.mjs";
import { evaluateSubsystem } from "../ax-autonomy-status.mjs";

function responseRecorder() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}
function makeApp() {
  const routes = new Map();
  return {
    routes,
    post(path, ...handlers) { routes.set("POST " + path, handlers); },
    get(path, ...handlers) { routes.set("GET " + path, handlers); }
  };
}
async function invoke(app, key, req) {
  const handlers = app.routes.get(key);
  assert.ok(handlers, "route exists: " + key);
  const res = responseRecorder();
  let index = 0;
  const next = () => { index += 1; };
  while (index < handlers.length) {
    let called = false;
    await handlers[index](req, res, () => { called = true; next(); });
    if (!called) break;
  }
  return res;
}
function memoryRepository() {
  const commands = new Map();
  const pairings = new Map();
  const devices = new Map();
  return {
    durable: true,
    async initialize() {},
    async createPairing(row) { pairings.set(row.codeHash, { ...row, consumedAt: null }); },
    async seedBootstrapPairing(row) { if (!pairings.has(row.codeHash)) pairings.set(row.codeHash, { ...row, deviceId: "*", consumedAt: null }); },
    async consumePairing({ codeHash, deviceId, consumedAt }) {
      const row = pairings.get(codeHash);
      if (!row || (row.deviceId !== deviceId && row.deviceId !== "*") || row.consumedAt || row.expiresAt <= consumedAt) return false;
      row.deviceId = deviceId;
      row.consumedAt = consumedAt;
      return true;
    },
    async registerDevice({ deviceId, tokenHash, createdAt }) { devices.set(deviceId, { tokenHash, createdAt, lastSeenAt: null, revoked: false }); },
    async verifyDeviceToken(token, deviceId) {
      const row = devices.get(deviceId);
      return Boolean(row && !row.revoked && row.tokenHash === createHash("sha256").update(token).digest("hex"));
    },
    async isDevicePaired(deviceId) { const row=devices.get(deviceId); return Boolean(row && !row.revoked); },
    async touchDevice(deviceId, seenAt) { const row=devices.get(deviceId); if(row && !row.revoked) row.lastSeenAt=seenAt; },
    async updateDeviceInfo(deviceId, seenAt, details) { const row=devices.get(deviceId); if(row && !row.revoked) { row.lastSeenAt=seenAt; row.deviceInfo=details; } },
    async listDevices() { return [...devices.entries()].map(([device_id,row]) => ({device_id,created_at:row.createdAt,last_seen_at:row.lastSeenAt,device_json:row.deviceInfo ? JSON.stringify(row.deviceInfo) : null,revoked_at:row.revoked ? "revoked" : null})); },
    async revokeDevice(deviceId) { const row=devices.get(deviceId); if(row) row.revoked=true; },
    async enqueue(row) { commands.set(row.id, structuredClone(row)); },
    async claimNext(deviceId) {
      const row = [...commands.values()].find(x => x.deviceId === deviceId && x.status === "queued");
      if (!row) return null;
      row.status = "claimed";
      return structuredClone(row);
    },
    async complete({ id, deviceId, result, completedAt }) {
      const row = commands.get(id);
      if (!row || row.deviceId !== deviceId || row.status !== "claimed") return false;
      Object.assign(row, { status: "completed", result, completedAt });
      return true;
    },
    async get(id) { return commands.get(id) || null; }
  };
}


test("command bridge mounts the workforce mission provider on the HTTP mission routes", async () => {
  const app = makeApp();
  const missions = {
    async submit(spec) {
      return { ok: true, missionId: "mission-http-1", replay: false, commandTaskId: null, objective: spec.objective };
    },
    async get(id) {
      return id === "mission-http-1"
        ? { id, objective: "Read-only staging mission", status: "planned", acceptanceCriteria: ["evidence"], approvals: [], milestones: [], tasks: [] }
        : null;
    },
    async run(id, options) {
      return { ok: true, missionId: id, status: "completed", maxRounds: options.maxRounds };
    }
  };
  const bridge = registerDeviceCommandBridge(app, {
    env: { HABITAT_AX_COMMAND_TOKEN: "command-secret" },
    repository: memoryRepository(),
    missions,
    // The mission run route refuses unless the durable control plane is readable and running.
    controls: { snapshot: async () => ({ ok: true, state: "running", limits: {} }), audit: async () => ({ ok: true }) }
  });
  await bridge.initialize();

  const submitted = await invoke(app, "POST /ax/missions", {
    headers: { authorization: "Bearer command-secret" },
    body: { objective: "Read-only staging mission", acceptanceCriteria: ["evidence"] }
  });
  assert.equal(submitted.statusCode, 201);
  assert.equal(submitted.body.mission.missionId, "mission-http-1");

  const run = await invoke(app, "POST /ax/missions/:missionId/run", {
    headers: { authorization: "Bearer command-secret" },
    params: { missionId: "mission-http-1" },
    body: { maxRounds: 2 }
  });
  assert.equal(run.statusCode, 200);
  assert.equal(run.body.run.status, "completed");
});

test("the bridge exposes the real cockpit observation instead of leaving it UNKNOWN", async () => {
  const app = makeApp();
  const bridge = registerDeviceCommandBridge(app, {
    env: { HABITAT_AX_COMMAND_TOKEN: "command-secret" },
    repository: memoryRepository(),
    controls: {
      snapshot: async () => ({ ok: true, state: "running", limits: {} }),
      events: async () => ({ events: [] })
    }
  });
  await bridge.initialize();
  const observed = await bridge.cockpitObservation();
  assert.equal(observed.configured, true);
  assert.equal(observed.mounted, true);
  assert.equal(observed.healthy, true);
  assert.equal(observed.evidence.route, "/ax/command/cockpit");
  assert.equal(typeof observed.evidence.generatedAt, "string");
});

test("the bridge reports a failed cockpit probe when the control snapshot is unavailable", async () => {
  const bridge = registerDeviceCommandBridge(makeApp(), {
    env: { HABITAT_AX_COMMAND_TOKEN: "command-secret" },
    repository: memoryRepository(),
    controls: {
      snapshot: async () => { throw new Error("control store unavailable"); },
      events: async () => ({ events: [] })
    }
  });
  await bridge.initialize();
  const observed = await bridge.cockpitObservation();
  assert.equal(observed.configured, true);
  assert.equal(observed.mounted, true);
  assert.equal(observed.failed, true);
  assert.equal(observed.healthy, undefined);
  assert.equal(observed.reason, "cockpit_controls_unavailable");
  assert.equal(evaluateSubsystem("cockpit", observed).state, "FAILED");
});

test("the bridge reports an unmounted cockpit when controls are absent", async () => {
  const bridge = registerDeviceCommandBridge(makeApp(), {
    env: { HABITAT_AX_COMMAND_TOKEN: "command-secret" },
    repository: memoryRepository()
  });
  await bridge.initialize();
  const observed = await bridge.cockpitObservation();
  assert.equal(observed.configured, false);
  assert.equal(observed.mounted, false);
  assert.equal(observed.reason, "cockpit_not_mounted");
  assert.equal(evaluateSubsystem("cockpit", observed).state, "UNKNOWN");
});

test("the authenticated cockpit autonomy follows the real control snapshot", async () => {
  const cases = [
    {
      label: "valid control state",
      controls: { snapshot: async () => ({ ok: true, state: "running", limits: {} }), events: async () => ({ events: [] }) },
      state: "HEALTHY",
      reason: "healthy"
    },
    {
      label: "unreadable control state",
      controls: { snapshot: async () => { throw new Error("control store unavailable"); }, events: async () => ({ events: [] }) },
      state: "FAILED",
      reason: "cockpit_controls_unavailable"
    },
    {
      label: "invalid control state",
      controls: { snapshot: async () => ({ ok: false, code: "control_uninitialized", state: null }), events: async () => ({ events: [] }) },
      state: "FAILED",
      reason: "cockpit_controls_unavailable"
    }
  ];
  for (const item of cases) {
    const app = makeApp();
    const bridge = registerDeviceCommandBridge(app, {
      env: { HABITAT_AX_COMMAND_TOKEN: "command-secret" },
      repository: memoryRepository(),
      controls: item.controls
    });
    await bridge.initialize();
    const res = await invoke(app, "GET /ax/command/cockpit", {
      headers: { authorization: "Bearer command-secret" }
    });
    assert.equal(res.statusCode, 200, item.label);
    const cockpit = res.body.autonomy.subsystems.find((subsystem) => subsystem.id === "cockpit");
    assert.equal(cockpit.state, item.state, item.label);
    assert.equal(cockpit.reason, item.reason, item.label);
  }
});

test("the cockpit route is not mounted without controls and reports UNKNOWN", async () => {
  const app = makeApp();
  const bridge = registerDeviceCommandBridge(app, {
    env: { HABITAT_AX_COMMAND_TOKEN: "command-secret" },
    repository: memoryRepository()
  });
  await bridge.initialize();
  assert.equal(app.routes.has("GET /ax/command/cockpit"), false);
  const observed = await bridge.cockpitObservation();
  assert.equal(observed.reason, "cockpit_not_mounted");
  assert.equal(evaluateSubsystem("cockpit", observed).state, "UNKNOWN");
});

test("bootstrap pairing is short-lived, single-use, and never exposes an Ax token", async () => {
  const app = makeApp();
  const repository = memoryRepository();
  const code = "habitat-bootstrap-" + "x".repeat(32);
  const codeHash = createHash("sha256").update(code).digest("hex");
  const bridge = registerDeviceCommandBridge(app, {
    env: {
      HABITAT_DEVICE_PAIRING_BOOTSTRAP_CODE_HASH: codeHash,
      HABITAT_DEVICE_PAIRING_BOOTSTRAP_EXPIRES_AT: new Date(Date.now() + 10 * 60 * 1000).toISOString()
    },
    repository
  });
  await bridge.initialize();

  const paired = await invoke(app, "POST /device/pair", {
    headers: {}, body: { deviceId: "s26-ultra", code }
  });
  assert.equal(paired.statusCode, 200);
  assert.equal(paired.body.device.deviceId, "s26-ultra");
  assert.ok(paired.body.device.token);

  const replay = await invoke(app, "POST /device/pair", {
    headers: {}, body: { deviceId: "another-device", code }
  });
  assert.equal(replay.statusCode, 401);
});

test("Bridge APK field aliases receive the same one-time credential response", async () => {
  const app = makeApp();
  const repository = memoryRepository();
  const bridge = registerDeviceCommandBridge(app, { env: { HABITAT_AX_BRIDGE_TOKEN: "ax-secret" }, repository });
  await bridge.initialize();
  const issued = await invoke(app, "POST /ax/device/pairings", {
    headers: { authorization: "Bearer ax-secret" }, body: { deviceId: "android-s26" }
  });
  assert.equal(issued.statusCode, 201);
  const code = issued.body.pairing.code;
  const paired = await invoke(app, "POST /device/pair", {
    headers: { "content-type": "application/json" },
    body: { phoneId: "android-s26", pairingCode: code }
  });
  assert.equal(paired.statusCode, 200);
  assert.equal(paired.body.ok, true);
  assert.equal(paired.body.deviceId, "android-s26");
  assert.equal(paired.body.device.deviceId, "android-s26");
  assert.equal(paired.body.token, paired.body.device.token);
  assert.equal(paired.body.deviceToken, paired.body.device.token);
});

test("pairing codes are one-time and issue individual phone credentials", async () => {
  const app = makeApp();
  const repository = memoryRepository();
  const bridge = registerDeviceCommandBridge(app, {
    env: { HABITAT_AX_BRIDGE_TOKEN: "ax-secret" },
    repository
  });
  await bridge.initialize();

  const unauthorized = await invoke(app, "POST /ax/device/pairings", {
    headers: {}, body: { deviceId: "s26" }
  });
  assert.equal(unauthorized.statusCode, 401);

  const pairing = await invoke(app, "POST /ax/device/pairings", {
    headers: { authorization: "Bearer ax-secret" }, body: { deviceId: "s26" }
  });
  assert.equal(pairing.statusCode, 201);
  assert.equal(pairing.body.pairing.singleUse, true);
  const code = pairing.body.pairing.code;

  const paired = await invoke(app, "POST /device/pair", {
    headers: {}, body: { deviceId: "s26", code }
  });
  assert.equal(paired.statusCode, 200);
  const token = paired.body.device.token;
  assert.ok(token.length >= 40);

  const replay = await invoke(app, "POST /device/pair", {
    headers: {}, body: { deviceId: "s26", code }
  });
  assert.equal(replay.statusCode, 401);

  const noSharedToken = await invoke(app, "GET /device/commands/next", {
    headers: { authorization: "Bearer phone-secret" }, query: { deviceId: "s26" }
  });
  assert.equal(noSharedToken.statusCode, 401);

  const unpairedQueue = await invoke(app, "POST /ax/device/commands", {
    headers: { authorization: "Bearer ax-secret" }, body: { deviceId: "other-phone", type: "device.status" }
  });
  assert.equal(unpairedQueue.statusCode, 404);

  const forbidden = await invoke(app, "POST /ax/device/commands", {
    headers: { authorization: "Bearer ax-secret" }, body: { deviceId: "s26", type: "shell.exec" }
  });
  assert.equal(forbidden.statusCode, 400);

  const queued = await invoke(app, "POST /ax/device/commands", {
    headers: { authorization: "Bearer ax-secret" }, body: { deviceId: "s26", type: "device.status" }
  });
  assert.equal(queued.statusCode, 202);
  const id = queued.body.command.id;

  const claimed = await invoke(app, "GET /device/commands/next", {
    headers: { authorization: "Bearer " + token }, query: { deviceId: "s26" }
  });
  assert.equal(claimed.body.command.id, id);

  const heartbeat = await invoke(app, "POST /device/heartbeat", {
    headers: { authorization: "Bearer " + token },
    body: { deviceId: "s26", details: { manufacturer: "Samsung", model: "Galaxy S26 Ultra", batteryPercent: 83, charging: true, ignoredField: "must-not-be-stored" } }
  });
  assert.equal(heartbeat.body.ok, true);

  const inventory = await invoke(app, "GET /ax/device/devices", {
    headers: { authorization: "Bearer ax-secret" }
  });
  assert.equal(inventory.body.devices[0].deviceId, "s26");
  assert.ok(inventory.body.devices[0].lastSeenAt);
  assert.deepEqual(inventory.body.devices[0].deviceInfo, {
    manufacturer: "Samsung", model: "Galaxy S26 Ultra", batteryPercent: 83, charging: true
  });
  assert.equal(JSON.stringify(inventory.body).includes(token), false);

  const completed = await invoke(app, "POST /device/commands/:id/result", {
    headers: { authorization: "Bearer " + token }, params: { id },
    body: { deviceId: "s26", result: { ok: true, summary: "Device diagnostics collected." } }
  });
  assert.equal(completed.body.status, "completed");

  const readback = await invoke(app, "GET /ax/device/commands/:id", {
    headers: { authorization: "Bearer ax-secret" }, params: { id }
  });
  assert.equal(readback.body.command.status, "completed");
  assert.equal(readback.body.command.result.ok, true);

  const revoked = await invoke(app, "POST /ax/device/:deviceId/revoke", {
    headers: { authorization: "Bearer ax-secret" }, params: { deviceId: "s26" }
  });
  assert.equal(revoked.body.revoked, true);

  const afterRevoke = await invoke(app, "GET /device/commands/next", {
    headers: { authorization: "Bearer " + token }, query: { deviceId: "s26" }
  });
  assert.equal(afterRevoke.statusCode, 401);
});

test("a read-only command stays claimable across the phone's 15-minute fallback poll", async () => {
  const app = makeApp();
  const repository = memoryRepository();
  const bridge = registerDeviceCommandBridge(app, { env: { HABITAT_AX_BRIDGE_TOKEN: "ax-secret" }, repository });
  await bridge.initialize();

  const pairing = await invoke(app, "POST /ax/device/pairings", {
    headers: { authorization: "Bearer ax-secret" }, body: { deviceId: "s26" }
  });
  assert.equal(pairing.statusCode, 201);
  const paired = await invoke(app, "POST /device/pair", {
    headers: {}, body: { deviceId: "s26", code: pairing.body.pairing.code }
  });
  assert.equal(paired.statusCode, 200);
  const token = paired.body.device.token;
  const heartbeat = await invoke(app, "POST /device/heartbeat", {
    headers: { authorization: "Bearer " + token },
    body: { deviceId: "s26", details: { model: "Galaxy S26 Ultra", batteryPercent: 80 } }
  });
  assert.equal(heartbeat.statusCode, 200, JSON.stringify(heartbeat.body));

  const queued = await invoke(app, "POST /ax/device/commands", {
    headers: { authorization: "Bearer ax-secret" }, body: { deviceId: "s26", type: "device.status" }
  });
  assert.equal(queued.statusCode, 202);
  const queuedMs = Date.parse(queued.body.command.expiresAt) - Date.now();
  assert.ok(queuedMs > 15 * 60 * 1000, "read-only command must outlive the fallback poll: " + queuedMs);

  const status = await bridge.requestDeviceStatus();
  assert.equal(status.ok, true, JSON.stringify(status));
  const command = await bridge.getCommand(status.commandId);
  const windowMs = Date.parse(command.expiresAt) - Date.parse(command.createdAt);
  assert.ok(windowMs > 15 * 60 * 1000, "device.status must outlive the fallback poll: " + windowMs);
});
