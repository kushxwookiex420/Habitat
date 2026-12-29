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

test("M441-W04 acknowledgement-only and tick routes keep verification, persistence and execution separate", () => {
  const routeSource = source("command-routes.mjs");
  const ackStart = indexOrFail(routeSource, 'route.post("/ax/command/scheduler/overrun/acknowledge"', "ack route");
  const tickStart = indexOrFail(routeSource, 'route.post("/ax/command/scheduler/tick"', "tick route", ackStart);
  const tickEnd = routeSource.indexOf('route.post("/ax/command/supervisor/cycle"', tickStart);
  assert.ok(tickStart > ackStart && tickEnd > tickStart);
  const ackRoute = routeSource.slice(ackStart, tickStart);
  const tickRoute = routeSource.slice(tickStart, tickEnd);
  const order = [
    "authorizeOwnerAction(req, res, \"Scheduler overrun acknowledgement\")",
    "if (!ownerVerifier || typeof ownerVerifier.verify !== \"function\")",
    "validateAttestationShape(attestation)",
    "facts = factsFromStatus(",
    "await schedulerAckFactsProvider()",
    "acknowledgementStatement({",
    "ownerVerifier.verify(",
    "controls.audit({",
    "outcome: \"attempted\"",
    "schedulerAckStore.beginAcknowledgement(record)",
    "event: ACK_CONFIRMATION_AUDIT_EVENT",
    "outcome: ACK_CONFIRMATION_AUDIT_OUTCOME",
    "schedulerAckStore.confirmAcknowledgement({"
  ];
  let previous = -1;
  for (const token of order) {
    const index = indexOrFail(ackRoute, token, "ordered acknowledgement route step");
    assert.ok(index > previous, token + " runs after the previous step");
    previous = index;
  }
  assert.match(ackRoute, /consumeReplay: false/);
  assert.match(ackRoute, /outcome: "attempted"/);
  assert.match(ackRoute, /event: ACK_CONFIRMATION_AUDIT_EVENT/);
  assert.match(ackRoute, /outcome: ACK_CONFIRMATION_AUDIT_OUTCOME/);
  assert.equal(ackRoute.includes("scheduler.duration_exceeded_acknowledged"), false, "the pre-finalization audit never claims a completed acknowledgement");
  assert.equal(ackRoute.includes("consumeAcknowledgement"), false, "the route no longer has a single-phase success-before-persist path");
  assert.equal(ackRoute.includes("resolveService(schedulerProvider)"), false, "acknowledgement route never resolves the scheduler");
  assert.equal(ackRoute.includes("scheduler.tick("), false, "acknowledgement route never runs a tick");
  assert.equal(ackRoute.includes("executionRefusal(controls)"), false, "acknowledgement is independent of execution authorization");
  assert.equal(ackRoute.includes("req.body?.overrunAcknowledgement"), false, "caller-supplied proof is never accepted");
  assert.equal(ackRoute.includes("req.body?.acknowledgedBy"), false, "caller-supplied actor is never accepted");

  const tickOrder = ["overrun_ack_route_required", "schedulerAckStore.claimAcknowledgement({", "resolveService(schedulerProvider)", "await scheduler.tick({", "...(claimedAcknowledgement ? { claimedAcknowledgement } : {})"];
  previous = -1;
  for (const token of tickOrder) {
    const index = indexOrFail(tickRoute, token, "ordered tick route step");
    assert.ok(index > previous, token + " runs after the previous step");
    previous = index;
  }
  assert.equal(tickRoute.includes("consumeAcknowledgement"), false, "tick route never acknowledges");
  assert.equal(tickRoute.includes("beginAcknowledgement"), false, "tick route never begins an acknowledgement");
  assert.equal(tickRoute.includes("confirmAcknowledgement"), false, "tick route never confirms an acknowledgement");
  assert.equal(tickRoute.includes("acknowledgeOverrun === true"), true, "tick route refuses an embedded acknowledgement flag");
  const failureMap = routeSource.slice(indexOrFail(routeSource, "function overrunAckHttpStatus", "http map"), indexOrFail(routeSource, "function overrunVerifierFailureCode", "verifier map"));
  for (const code of ["overrun_ack_required", "overrun_ack_malformed", "overrun_ack_invalid_nonce", "overrun_ack_expired", "overrun_ack_replayed", "overrun_ack_audit_failed", "overrun_ack_replay_unavailable", "overrun_ack_route_required", "overrun_ack_claim_unavailable", "overrun_ack_confirmation_required", "overrun_ack_confirmation_unavailable", "tick_overlap", "overlap"]) {
    assert.ok(failureMap.includes(code), "HTTP status map includes " + code);
  }
});

test("M441-W05 bounded scheduler requires a durable claim and audits without storing the MAC", () => {
  const bounded = source("ax-bounded-scheduler.mjs");
  assert.match(bounded, /import \{ validateClaimedAcknowledgement \} from "\.\/ax-scheduler-overrun-ack\.mjs";/);
  const tickStart = indexOrFail(bounded, "async function tick({", "bounded tick");
  const tickBlock = bounded.slice(tickStart, indexOrFail(bounded, "const graceMs", "bounded tick ack section", tickStart));
  assert.match(tickBlock, /acknowledgeOverrun === true/);
  assert.match(tickBlock, /overrun_ack_route_required/);
  assert.match(tickBlock, /validateClaimedAcknowledgement\(claimedAcknowledgement, \{/);
  assert.match(tickBlock, /previousRunId: previous\.runId/);
  assert.match(tickBlock, /previousStartedAt: previous\.startedAt/);
  assert.match(tickBlock, /previousFinishedAt: previous\.finishedAt/);
  assert.match(tickBlock, /maxTickDurationMs: facts\.limits\.maxTickDurationMs/);
  assert.match(tickBlock, /event: "scheduler\.duration_exceeded_acknowledged"/);
  assert.match(tickBlock, /outcome: "allowed"/);
  assert.match(tickBlock, /ackKey=" \+ proof\.ackKey/);
  assert.match(tickBlock, /keyId=" \+ proof\.keyId/);
  assert.match(tickBlock, /ownerDeviceId=" \+ proof\.ownerDeviceId/);
  assert.match(tickBlock, /claimToken=" \+ proof\.claimToken/);
  assert.equal(/\.mac\b/.test(tickBlock), false, "bounded scheduler never reads or audits the attestation MAC");
});

test("M441-W06 scheduler compat forwards only the durably claimed acknowledgement and never synthesizes it", () => {
  const compat = source("ax-scheduler-compat.mjs");
  const tickStart = indexOrFail(compat, "async function tick({", "compat tick");
  const tickBlock = compat.slice(tickStart, indexOrFail(compat, "async function status", "compat status", tickStart));
  assert.match(tickBlock, /trigger = "manual", runId = null, claimedAcknowledgement = null/);
  assert.match(tickBlock, /const forwarded = \{ trigger, runId, claimedAcknowledgement \};/);
  assert.match(tickBlock, /await drive\(forwarded\)/);
  assert.equal((tickBlock.match(/claimedAcknowledgement/g) || []).length >= 2, true);
  assert.doesNotMatch(tickBlock, /claimedAcknowledgement\s*[:=]\s*\{/, "compat never builds a proof object");
  assert.doesNotMatch(tickBlock, /console\.(?:log|info|warn|error)\([^)]*claimedAcknowledgement/, "compat never logs the proof");
  assert.equal(tickBlock.includes("acknowledgeOverrun"), false, "compat no longer forwards an unclaimed acknowledgement flag");
});
