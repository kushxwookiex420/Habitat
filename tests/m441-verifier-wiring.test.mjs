import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ROOT } from "./helpers/m441-ack-fixture.mjs";

function source(relativePath) {
  return readFileSync(path.join(ROOT, relativePath), "utf8");
}

function indexOrFail(text, needle, label, fromIndex = 0) {
  const index = text.indexOf(needle, fromIndex);
  assert.notEqual(index, -1, label + " is present: " + needle);
  return index;
}

test("M441-W01 server builds ownerVerifier once and passes it to workforce, mission and bridge", () => {
  const server = source("server.mjs");
  assert.match(server, /import \{ ownerVerifierFromEnv \} from "\.\/ax-owner-attestation\.mjs";/);
  assert.equal((server.match(/ownerVerifierFromEnv\(/g) || []).length, 1, "server builds the verifier exactly once");
  const build = indexOrFail(server, "const ownerVerifier = ownerVerifierFromEnv({ env: process.env });", "verifier build");
  const workforceStart = indexOrFail(server, "const workforceRuntime = createWorkforceRuntime({", "workforce construction");
  assert.ok(build < workforceStart, "verifier is built before workforce runtime");
  const workforceEnd = indexOrFail(server, "});", "workforce end", workforceStart);
  assert.match(server.slice(workforceStart, workforceEnd), /ownerVerifier,/, "workforce options include ownerVerifier");
  const missionLine = server.split("\n").find(line => line.includes("const missionRuntime = createMissionRuntime({"));
  assert.ok(missionLine, "mission runtime construction line exists");
  assert.match(missionLine, /ownerVerifier/, "mission runtime receives ownerVerifier");
  assert.match(missionLine, /verifyOwnerDevice/, "mission runtime keeps device verification");
  const bridgeStart = indexOrFail(server, "const deviceCommandBridge = registerDeviceCommandBridge(app, {", "bridge construction");
  assert.match(server.slice(bridgeStart, bridgeStart + 400), /ownerVerifier,/, "bridge options include ownerVerifier");
});

test("M441-W02 workforce and mission service accept and forward ownerVerifier into the mission engine", () => {
  const workforce = source("ax-workforce-runtime.mjs");
  assert.match(workforce, /export function createWorkforceRuntime\(\{[\s\S]*?ownerVerifier = null,/);
  const workforceCall = indexOrFail(workforce, "createMissionService({", "workforce mission service call");
  const workforceCallEnd = indexOrFail(workforce, "}));", "workforce mission service call end", workforceCall);
  const workforceOptions = workforce.slice(workforceCall, workforceCallEnd);
  assert.match(workforceOptions, /ownerVerifier,/, "workforce forwards ownerVerifier into createMissionService");
  assert.match(workforceOptions, /verifyOwnerDevice,/, "workforce keeps device verification forwarding");
  assert.match(workforceOptions, /controls,/, "workforce forwards the shared control plane");

  const mission = source("mission-runtime.mjs");
  const missionServiceStart = indexOrFail(mission, "export async function createMissionService({", "mission service");
  const missionServiceEnd = indexOrFail(mission, "} = {}) {", "mission service options end", missionServiceStart);
  assert.match(mission.slice(missionServiceStart, missionServiceEnd), /ownerVerifier = null,/, "mission service accepts ownerVerifier");
  const engine = indexOrFail(mission, "const missions = createMissionEngine({", "mission engine call");
  const engineEnd = indexOrFail(mission, "});", "mission engine call end", engine);
  const engineOptions = mission.slice(engine, engineEnd);
  assert.match(engineOptions, /ownerVerifier,/, "mission service forwards ownerVerifier into createMissionEngine");
  assert.match(engineOptions, /verifyOwnerDevice,/, "mission engine keeps device verification");
});

test("M441-W03 bridge shares one strict query, wires acknowledgement dependencies and uses bounded facts", () => {
  const bridge = source("device-command-bridge.mjs");
  assert.match(bridge, /import \{ createSchedulerOverrunAckRepository \} from "\.\/d1-scheduler-overrun-ack-repository\.mjs";/);
  assert.match(bridge, /const strictTickQuery = hasD1 \? createStrictD1RowQuery\(\{/);
  assert.match(bridge, /const tickRunStore = tickRunRepository \|\| \(hasD1 \? createQueryTickRuns\(\{ query: strictTickQuery \}\) : null\);/);
  assert.match(bridge, /const schedulerAckStore = schedulerAckRepository \|\| \(hasD1 \? createSchedulerOverrunAckRepository\(\{ query: strictTickQuery \}\) : null\);/);
  const identity = indexOrFail(bridge, "const identity = createAxIdentity({", "bridge identity");
  const identityEnd = indexOrFail(bridge, "});", "bridge identity end", identity);
  const identityOptions = bridge.slice(identity, identityEnd);
  assert.match(identityOptions, /ownerVerifier,/);
  assert.match(identityOptions, /schedulerAckStore,/);
  assert.match(identityOptions, /schedulerAckFactsProvider: \(\) => \(boundedScheduler \? boundedScheduler\.status\(\) : null\)/);
  const register = indexOrFail(bridge, "commandApi = registerUniversalCommandRoutes(app, {", "bridge register call");
  const registerRegion = bridge.slice(register, register + 5000);
  assert.match(registerRegion, /\n\s+ownerVerifier,/, "register call receives ownerVerifier");
  assert.match(registerRegion, /\n\s+schedulerAckStore,/, "register call receives the acknowledgement store");
  assert.match(registerRegion, /schedulerAckFactsProvider: boundedScheduler \? \(\) => boundedScheduler\.status\(\) : null,/, "register call receives bounded facts");
  assert.equal(bridge.includes("schedulerCompat.status"), false, "ack facts never come from the legacy compat status");
  assert.match(bridge, /ownerVerifier = null,/);
});

test("M441-W04 command route orders owner auth, verifier, facts, signature, controls, nonce, provider and tick", () => {
  const routeSource = source("command-routes.mjs");
  const start = indexOrFail(routeSource, 'route.post("/ax/command/scheduler/tick"', "tick route");
  const end = routeSource.indexOf('route.post("/ax/command/supervisor/cycle"', start);
  assert.ok(end > start);
  const route = routeSource.slice(start, end);
  const order = [
    "authorizeOwnerAction(req, res, \"Scheduler overrun acknowledgement\")",
    "if (!ownerVerifier || typeof ownerVerifier.verify !== \"function\")",
    "validateAttestationShape(attestation)",
    "facts = factsFromStatus(",
    "await schedulerAckFactsProvider()",
    "acknowledgementStatement({",
    "ownerVerifier.verify(",
    "executionRefusal(controls)",
    "schedulerAckStore.consumeAcknowledgement(acknowledgement.record)",
    "resolveService(schedulerProvider)",
    "await scheduler.tick({"
  ];
  let previous = -1;
  for (const token of order) {
    const index = indexOrFail(route, token, "ordered route step");
    assert.ok(index > previous, token + " runs after the previous step");
    previous = index;
  }
  assert.match(route, /facts = factsFromStatus\(/);
  assert.match(route, /consumeReplay: false/);
  assert.match(route, /acknowledgedBy = "owner:" \+ ownerDeviceId/);
  assert.match(route, /overrunAcknowledgement: acknowledgement\.proof/);
  assert.equal(route.includes("req.body?.overrunAcknowledgement"), false, "caller-supplied proof is never forwarded");
  assert.equal(route.includes("req.body?.acknowledgedBy"), false, "caller-supplied actor is never forwarded");
  const failureMap = routeSource.slice(indexOrFail(routeSource, "function overrunAckHttpStatus", "http map"), indexOrFail(routeSource, "function overrunVerifierFailureCode", "verifier map"));
  for (const code of ["overrun_ack_required", "overrun_ack_malformed", "overrun_ack_invalid_nonce", "overrun_ack_expired", "overrun_ack_replayed", "overrun_ack_audit_failed", "overrun_ack_replay_unavailable", "tick_overlap", "overlap"]) {
    assert.ok(failureMap.includes(code), "HTTP status map includes " + code);
  }
});

test("M441-W05 bounded scheduler requires metadata proof and audits without storing the MAC", () => {
  const bounded = source("ax-bounded-scheduler.mjs");
  assert.match(bounded, /import \{ validateAcknowledgementProof \} from "\.\/ax-scheduler-overrun-ack\.mjs";/);
  const tickStart = indexOrFail(bounded, "async function tick({", "bounded tick");
  const tickBlock = bounded.slice(tickStart, indexOrFail(bounded, "const graceMs", "bounded tick ack section", tickStart));
  assert.match(tickBlock, /validateAcknowledgementProof\(overrunAcknowledgement, \{/);
  assert.match(tickBlock, /acknowledgedBy: acknowledgementActor/);
  assert.match(tickBlock, /previousRunId: previous\.runId/);
  assert.match(tickBlock, /previousStartedAt: previous\.startedAt/);
  assert.match(tickBlock, /previousFinishedAt: previous\.finishedAt/);
  assert.match(tickBlock, /maxTickDurationMs: facts\.limits\.maxTickDurationMs/);
  assert.match(tickBlock, /event: "scheduler\.duration_exceeded_acknowledged"/);
  assert.match(tickBlock, /outcome: "allowed"/);
  assert.match(tickBlock, /ackKey=" \+ proof\.ackKey/);
  assert.match(tickBlock, /keyId=" \+ proof\.keyId/);
  assert.match(tickBlock, /ownerDeviceId=" \+ proof\.ownerDeviceId/);
  assert.equal(/\.mac\b/.test(tickBlock), false, "bounded scheduler never reads or audits the attestation MAC");
});

test("M441-W06 scheduler compat forwards the exact acknowledgement fields and never synthesizes them", () => {
  const compat = source("ax-scheduler-compat.mjs");
  const tickStart = indexOrFail(compat, "async function tick({", "compat tick");
  const tickBlock = compat.slice(tickStart, indexOrFail(compat, "async function status", "compat status", tickStart));
  assert.match(tickBlock, /trigger = "manual", acknowledgeOverrun = false, acknowledgedBy = null, overrunAcknowledgement = null/);
  assert.match(tickBlock, /const forwarded = \{ trigger, acknowledgeOverrun, acknowledgedBy, overrunAcknowledgement \};/);
  assert.match(tickBlock, /await drive\(forwarded\)/);
  assert.equal((tickBlock.match(/overrunAcknowledgement/g) || []).length >= 2, true);
  assert.doesNotMatch(tickBlock, /overrunAcknowledgement\s*[:=]\s*\{/, "compat never builds a proof object");
  assert.doesNotMatch(tickBlock, /console\.(?:log|info|warn|error)\([^)]*overrunAcknowledgement/, "compat never logs the proof");
});
