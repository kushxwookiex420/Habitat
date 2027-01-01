import test from "node:test";
import assert from "node:assert/strict";

import {
  AUTONOMY_LOOP,
  AUTONOMY_STATES,
  AUTONOMY_SUBSYSTEMS,
  REQUIRED_FOR_AUTONOMY,
  artifactObservationsFromProviderStatus,
  autonomyFromSystemStatus,
  cockpitObservationFromProbe,
  evaluateAutonomyStatus,
  evaluateSubsystem,
  observationsFromSystemStatus
} from "../ax-autonomy-status.mjs";

const NOW = "2026-12-07T12:00:00.000Z";
const VERIFICATION = Object.freeze({ verifierId: "verifier.independent", evidenceDigest: "sha256:abc123", verifiedAt: NOW });

function healthy(extra = {}) {
  return { configured: true, mounted: true, running: true, healthy: true, evidence: { observed: true }, ...extra };
}

function verified(extra = {}) {
  return { ...healthy(), verified: true, verification: VERIFICATION, ...extra };
}

function allRequired(factsFor) {
  const observations = {};
  for (const id of REQUIRED_FOR_AUTONOMY) observations[id] = factsFor(id);
  return observations;
}

test("the required lifecycle vocabulary and subsystem inventory are fixed", () => {
  assert.deepEqual([...AUTONOMY_STATES].slice(0, 10), [
    "CONFIGURED", "MOUNTED", "RUNNING", "HEALTHY", "DEGRADED", "BLOCKED", "STALE", "RECOVERING", "FAILED", "VERIFIED"
  ]);
  assert.ok(AUTONOMY_STATES.includes("UNKNOWN"));
  assert.ok(Object.isFrozen(AUTONOMY_STATES));
  assert.ok(Object.isFrozen(AUTONOMY_SUBSYSTEMS));
  assert.deepEqual([...AUTONOMY_SUBSYSTEMS], [
    "api", "database", "artifact_store", "artifact_verifier", "scheduler", "nexus_worker",
    "task_queue", "mission_runtime", "workforce", "provider_gateway", "recovery", "device_bridge", "cockpit"
  ]);
  assert.equal(AUTONOMY_LOOP.length, 13);
});

test("missing observations are UNKNOWN and never operational", () => {
  const result = evaluateAutonomyStatus({ now: NOW });
  assert.equal(result.overall, "UNKNOWN");
  assert.equal(result.operational, false);
  assert.equal(result.verified, false);
  assert.equal(result.subsystems.length, AUTONOMY_SUBSYSTEMS.length);
  for (const subsystem of result.subsystems) {
    assert.equal(subsystem.state, "UNKNOWN", subsystem.id);
    assert.equal(subsystem.operational, false, subsystem.id);
    assert.equal(subsystem.reason, "not_observed", subsystem.id);
  }
  assert.equal(result.loop.operational, false);
  assert.equal(result.loop.completed, 0);
});

test("configured, mounted and running are reported as stages, never as operational", () => {
  const configured = evaluateSubsystem("scheduler", { configured: true });
  assert.equal(configured.state, "CONFIGURED");
  assert.equal(configured.operational, false);

  const mounted = evaluateSubsystem("scheduler", { configured: true, mounted: true });
  assert.equal(mounted.state, "MOUNTED");
  assert.equal(mounted.operational, false);

  const running = evaluateSubsystem("scheduler", { configured: true, mounted: true, running: true, evidence: { pid: 1 } });
  assert.equal(running.state, "RUNNING");
  assert.equal(running.operational, false);

  const result = evaluateAutonomyStatus({ observations: allRequired(() => ({ configured: true })), now: NOW });
  assert.equal(result.overall, "CONFIGURED");
  assert.equal(result.operational, false);
});

test("a healthy claim without observable evidence is blocked", () => {
  const result = evaluateSubsystem("database", { configured: true, mounted: true, healthy: true });
  assert.equal(result.state, "BLOCKED");
  assert.equal(result.reason, "evidence_missing");
  assert.equal(result.operational, false);
});

test("a verified claim needs both an independent verifier and an evidence digest", () => {
  const missingVerification = evaluateSubsystem("artifact_verifier", {
    configured: true, mounted: true, verified: true, evidence: { checks: 3 }
  });
  assert.equal(missingVerification.state, "BLOCKED");
  assert.equal(missingVerification.reason, "verification_evidence_missing");

  const partialVerification = evaluateSubsystem("artifact_verifier", {
    configured: true, mounted: true, verified: true, evidence: { checks: 3 },
    verification: { verifierId: "verifier.independent" }
  });
  assert.equal(partialVerification.state, "BLOCKED");
  assert.equal(partialVerification.reason, "verification_evidence_missing");

  const missingEvidence = evaluateSubsystem("artifact_verifier", {
    configured: true, mounted: true, verified: true, verification: VERIFICATION
  });
  assert.equal(missingEvidence.state, "BLOCKED");
  assert.equal(missingEvidence.reason, "evidence_missing");

  const verified = evaluateSubsystem("artifact_verifier", {
    configured: true, mounted: true, verified: true, evidence: { checks: 3 }, verification: VERIFICATION
  });
  assert.equal(verified.state, "VERIFIED");
  assert.equal(verified.operational, true);
  assert.deepEqual(verified.verification, VERIFICATION);
});

test("only a fully healthy or verified core is operational", () => {
  const healthyCore = evaluateAutonomyStatus({ observations: allRequired(() => healthy()), now: NOW });
  assert.equal(healthyCore.overall, "HEALTHY");
  assert.equal(healthyCore.operational, true);
  assert.equal(healthyCore.verified, false);

  const verifiedCore = evaluateAutonomyStatus({ observations: allRequired(() => verified()), now: NOW });
  assert.equal(verifiedCore.overall, "VERIFIED");
  assert.equal(verifiedCore.operational, true);
  assert.equal(verifiedCore.verified, true);

  const oneUnknown = allRequired(() => verified());
  delete oneUnknown.recovery;
  const partial = evaluateAutonomyStatus({ observations: oneUnknown, now: NOW });
  assert.equal(partial.overall, "UNKNOWN");
  assert.equal(partial.operational, false);
});

test("worst state wins and blocked/failed states stay visible", () => {
  const failed = allRequired(() => healthy());
  failed.database = { configured: true, failed: true, reason: "d1_unreachable", evidence: { status: 503 } };
  failed.recovery = { configured: true, blocked: true, reason: "owner_approval_required", evidence: { approvalId: "ap_1" } };
  const result = evaluateAutonomyStatus({ observations: failed, now: NOW });
  assert.equal(result.overall, "FAILED");
  assert.deepEqual(result.blockers.find(item => item.id === "database"), { id: "database", state: "FAILED", reason: "d1_unreachable" });
  assert.ok(result.blockers.find(item => item.id === "recovery"));
});

test("stale and recovering are distinct from degraded and healthy", () => {
  assert.equal(evaluateSubsystem("scheduler", { configured: true, mounted: true, stale: true, evidence: { ageMs: 900000 } }).state, "STALE");
  assert.equal(evaluateSubsystem("recovery", { configured: true, mounted: true, recovering: true, evidence: { runId: "run_1" } }).state, "RECOVERING");
  assert.equal(evaluateSubsystem("workforce", { configured: true, mounted: true, degraded: true, evidence: { error: "lease" } }).state, "DEGRADED");
});

test("owner action is explicit and never inferred from a failed request alone", () => {
  const result = evaluateAutonomyStatus({
    observations: {
      ...allRequired(() => healthy()),
      device_bridge: { configured: true, blocked: true, requiresOwner: true, reason: "device_pairing_required", evidence: { paired: 0 } }
    },
    now: NOW
  });
  assert.equal(result.ownerActionRequired, true);
  assert.equal(result.subsystems.find(item => item.id === "device_bridge").state, "BLOCKED");
});

test("the loop is operational only when every step has evidence", () => {
  const steps = {};
  for (const id of AUTONOMY_LOOP) steps[id] = verified();
  const result = evaluateAutonomyStatus({ observations: allRequired(() => healthy()), loop: steps, now: NOW });
  assert.equal(result.loop.total, 13);
  assert.equal(result.loop.completed, 13);
  assert.equal(result.loop.operational, true);
  assert.equal(result.loop.verified, true);

  delete steps.notify_owner;
  const missing = evaluateAutonomyStatus({ observations: allRequired(() => healthy()), loop: steps, now: NOW });
  assert.equal(missing.loop.operational, false);
  assert.equal(missing.loop.steps.find(item => item.id === "notify_owner").state, "UNKNOWN");
});

test("system status translation does not promote configuration or mounting", () => {
  const status = {
    ok: true,
    generatedAt: NOW,
    commit: "abc123",
    components: {
      storage: { state: "ready", durable: true, taskRepositoryReady: true, adapter: "cloudflare-d1" },
      scheduler: { state: "disabled", enabled: false, configured: true, runtimeMounted: false, activelyTicking: false, operational: false },
      workers: { execution: { configured: true, started: false, canExecute: false } },
      tasks: { total: 0, queued: 0, claimed: 0, running: 0, completed: 0, failed: 0, blocked: 0 },
      missions: { state: "disabled", enabled: false, configured: false, initialized: false, running: false, counts: { total: 0, byStatus: {} } },
      workforce: { state: "disabled", enabled: false, configured: false, initialized: false, running: false, verified: false },
      recovery: { state: "not_mounted", mountedCount: 0, observedCount: 0 },
      providerGateway: { stage: "disabled", durable: "initialized", executionEnabled: false }
    }
  };
  const observations = observationsFromSystemStatus(status);
  const model = autonomyFromSystemStatus(status, {}, NOW);
  assert.equal(observations.scheduler.running, false);
  assert.notEqual(observations.scheduler.healthy, true);
  assert.equal(observations.nexus_worker.running, false);
  assert.notEqual(observations.nexus_worker.healthy, true);
  assert.equal(observations.provider_gateway.running, false);
  assert.equal(model.operational, false);
  assert.equal(model.subsystems.find(item => item.id === "scheduler").state, "CONFIGURED", "a policy record alone is not a mount");
  assert.equal(model.subsystems.find(item => item.id === "provider_gateway").state, "MOUNTED");
  assert.equal(model.subsystems.find(item => item.id === "artifact_store").state, "UNKNOWN");
});

test("a legacy payload without runtimeMounted is not confirmed as mounted", () => {
  const disabled = observationsFromSystemStatus({
    components: { scheduler: { state: "disabled", enabled: false, configured: true } }
  });
  assert.equal(disabled.scheduler.configured, true);
  assert.equal(disabled.scheduler.mounted, false, "configuration is not mount evidence");
  assert.equal(disabled.scheduler.running, false);
  assert.notEqual(disabled.scheduler.healthy, true);
  assert.equal(disabled.scheduler.operational, false);
  assert.equal(evaluateSubsystem("scheduler", disabled.scheduler).state, "CONFIGURED");

  const legacyHealthy = observationsFromSystemStatus({
    components: {
      scheduler: {
        state: "healthy",
        enabled: true,
        configured: true,
        lastRunAt: "2026-12-07T11:59:00.000Z",
        fresh: true
      }
    }
  });
  assert.equal(legacyHealthy.scheduler.mounted, false);
  assert.equal(legacyHealthy.scheduler.operational, false);
  assert.notEqual(legacyHealthy.scheduler.healthy, true, "health without mount evidence is not claimed");
  assert.equal(evaluateSubsystem("scheduler", legacyHealthy.scheduler).state, "CONFIGURED");
});

test("a stale policy is not mapped as running, healthy or mounted", () => {
  const status = {
    components: {
      scheduler: {
        state: "stale",
        configured: true,
        enabled: true,
        enabledByPolicy: true,
        runtimeMounted: true,
        activelyTicking: false,
        lastTickHealthy: false,
        stale: true,
        failed: false,
        operational: false,
        lastRunAt: "2026-12-10T00:22:52.222Z"
      }
    }
  };
  const observations = observationsFromSystemStatus(status);
  assert.equal(observations.scheduler.mounted, true);
  assert.equal(observations.scheduler.running, false, "an old tick is not actively ticking");
  assert.equal(observations.scheduler.stale, true);
  assert.notEqual(observations.scheduler.healthy, true);
  assert.equal(observations.scheduler.operational, false);
  assert.equal(evaluateSubsystem("scheduler", observations.scheduler).state, "STALE");
  assert.equal(evaluateSubsystem("scheduler", observations.scheduler).operational, false);
});

test("a fully observed system can be operational without claiming verified artifacts", () => {
  const status = {
    ok: true,
    generatedAt: NOW,
    commit: "abc123",
    components: {
      storage: { state: "ready", durable: true, taskRepositoryReady: true, adapter: "cloudflare-d1" },
      scheduler: { state: "healthy", enabled: true, enabledByPolicy: true, configured: true, runtimeMounted: true, activelyTicking: false, lastTickHealthy: true, operational: true, lastRunAt: NOW, missedTicks: 0, fresh: true },
      workers: { execution: { configured: true, started: true, canExecute: true, heartbeat: { verified: true, lastHeartbeatAgeSeconds: 2 } } },
      tasks: { total: 1, queued: 0, completed: 1, failed: 0 },
      missions: { state: "ready", enabled: true, configured: true, initialized: true, running: false, counts: { total: 1, byStatus: { completed: 1 } } },
      workforce: { state: "ready", enabled: true, configured: true, initialized: true, running: true, verified: true },
      recovery: { state: "observed", mountedCount: 2, observedCount: 2, lastSuccessfulRunAt: NOW, lastResult: "ok" },
      providerGateway: { stage: "disabled", durable: "initialized", executionEnabled: false },
      device: { state: "online", paired: 1, lastSeenAt: NOW }
    }
  };
  const model = autonomyFromSystemStatus(status, {
    queue: { ok: true, stale: false, stalled: 0 },
    artifactStore: { configured: true, mounted: true, verified: true, evidence: { rows: 1 }, verification: VERIFICATION },
    artifactVerifier: { configured: true, mounted: true, verified: true, evidence: { checks: 4 }, verification: VERIFICATION },
    cockpit: { configured: true, mounted: true, healthy: true, evidence: { rendered: true } }
  }, NOW);
  assert.equal(model.overall, "HEALTHY");
  assert.equal(model.operational, true);
  assert.equal(model.verified, false);
  assert.equal(model.subsystems.find(item => item.id === "artifact_store").state, "VERIFIED");
  assert.equal(model.subsystems.find(item => item.id === "provider_gateway").state, "MOUNTED");
  assert.equal(model.subsystems.find(item => item.id === "device_bridge").state, "HEALTHY");
  assert.equal(model.ownerActionRequired, false);
});

test("live system status maps the top-level Nexus heartbeat and historical mission failures correctly", () => {
  const status = {
    ok: true,
    generatedAt: NOW,
    commit: "live-staging",
    components: {
      workers: {
        execution: {
          configured: true,
          started: true,
          canExecute: true,
          heartbeatVerified: true,
          liveWorkers: 1
        }
      },
      missions: {
        state: "initialized",
        enabled: true,
        configured: true,
        initialized: true,
        running: false,
        lastError: null,
        counts: {
          total: 9,
          byStatus: { approval_required: 1, blocked: 1, completed: 4, failed: 3 }
        }
      }
    }
  };

  const observations = observationsFromSystemStatus(status);
  const worker = evaluateSubsystem("nexus_worker", observations.nexus_worker);
  const missions = evaluateSubsystem("mission_runtime", observations.mission_runtime);

  assert.equal(worker.state, "HEALTHY");
  assert.equal(worker.operational, true);
  assert.equal(worker.evidence.heartbeatVerified, true);
  assert.equal(missions.state, "HEALTHY");
  assert.equal(missions.operational, true);
  assert.equal(missions.evidence.counts.byStatus.failed, 3);
});

test("an explicitly failed mission runtime remains FAILED despite historical-count handling", () => {
  const status = {
    components: {
      missions: {
        state: "failed",
        enabled: true,
        configured: true,
        initialized: true,
        running: false,
        lastError: "migration_unavailable",
        counts: { total: 2, byStatus: { failed: 2 } }
      }
    }
  };
  const observations = observationsFromSystemStatus(status);
  assert.equal(evaluateSubsystem("mission_runtime", observations.mission_runtime).state, "FAILED");
});

test("artifact observations distinguish a missing schema from a ready store", () => {
  const missing = artifactObservationsFromProviderStatus({
    artifacts: { durable: "unavailable", schema: { verified: false, missing: ["habitat_ax_artifact_objects"] } },
    verifier: { ready: false }
  });
  assert.equal(missing.artifactStore.configured, false);
  assert.equal(missing.artifactStore.reason, "artifact_schema_missing");
  assert.equal(missing.artifactVerifier.configured, false);
  assert.equal(evaluateSubsystem("artifact_store", missing.artifactStore).state, "UNKNOWN");

  const ready = artifactObservationsFromProviderStatus({
    artifacts: { durable: "initialized", schema: { verified: true, migration: "0032_ax_artifacts" }, counts: { objects: 2 } },
    verifier: { ready: true, mode: "durable-artifacts", verifierId: "verifier:durable" }
  });
  assert.equal(evaluateSubsystem("artifact_store", ready.artifactStore).state, "HEALTHY");
  assert.equal(evaluateSubsystem("artifact_verifier", ready.artifactVerifier).state, "HEALTHY");
  assert.equal(JSON.stringify(ready).includes("token"), false);
});

test("cockpit observation distinguishes an observed payload, a failed load and an unmounted route", () => {
  assert.equal(evaluateSubsystem("cockpit", cockpitObservationFromProbe(null)).state, "UNKNOWN");
  assert.equal(evaluateSubsystem("cockpit", cockpitObservationFromProbe({ mounted: false, code: "cockpit_not_mounted" })).state, "UNKNOWN");
  const failed = evaluateSubsystem("cockpit", cockpitObservationFromProbe({ ok: false, observed: false, code: "cockpit_load_failed" }));
  assert.equal(failed.state, "FAILED");
  assert.equal(failed.reason, "cockpit_load_failed");
  const observed = cockpitObservationFromProbe({
    ok: true, observed: true, generatedAt: NOW, version: 1, secret: "must-not-be-copied"
  });
  const healthyCockpit = evaluateSubsystem("cockpit", observed);
  assert.equal(healthyCockpit.state, "HEALTHY");
  assert.equal(healthyCockpit.operational, true);
  assert.deepEqual(observed.evidence, { route: "/ax/command/cockpit", generatedAt: NOW, version: 1 });
  assert.equal(JSON.stringify(observed).includes("must-not-be-copied"), false);
});

test("the public autonomy route passes the observed cockpit state into the model", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const start = source.indexOf('app.get("/system/autonomy"');
  const end = source.indexOf("app.get(", start + 10);
  const route = source.slice(start, end === -1 ? undefined : end);
  assert.ok(start >= 0, "the public autonomy route exists");
  assert.match(route, /deviceCommandBridge\.cockpitObservation/);
  assert.match(route, /cockpit:\s*cockpitObservation/);
});

test("the real public autonomy route reports an unavailable cockpit as UNKNOWN", async (t) => {
  const { spawn } = await import("node:child_process");
  const net = (await import("node:net")).default;
  const path = (await import("node:path")).default;
  const { fileURLToPath } = await import("node:url");
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const value = probe.address().port;
      probe.close(() => resolve(value));
    });
  });
  const bridgeToken = "route-test-bridge-token-not-a-credential";
  const env = {
    PATH: process.env.PATH,
    NODE_ENV: "test",
    PORT: String(port),
    NEXUS_RUNTIME_ENABLED: "false",
    HABITAT_AX_BRIDGE_TOKEN: bridgeToken,
    HABITAT_AX_COMMAND_TOKEN: "route-test-command-token-not-a-credential",
    HABITAT_CONTENT_API_TOKEN: "route-test-content-token-not-a-credential",
    HABITAT_AUTONOMOUS_SCHEDULER_TOKEN: "route-test-scheduler-token-not-a-credential",
    HABITAT_OPERATOR_TOKEN: "route-test-operator-token-not-a-credential",
    HABITAT_OWNER_DEVICE_IDS: "owner-1"
  };
  const child = spawn(process.execPath, ["server.mjs"], { cwd: root, env, stdio: "ignore" });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  const base = "http://127.0.0.1:" + port;
  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const health = await fetch(base + "/health");
      if (health.ok) { ready = true; break; }
    } catch {
      // server is still starting
    }
    if (child.exitCode !== null) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.equal(ready, true, "the real server did not answer /health");
  const response = await fetch(base + "/system/autonomy");
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.equal(text.includes(bridgeToken), false, "the public route never exposes a credential");
  const body = JSON.parse(text);
  const cockpit = body.subsystems.find(item => item.id === "cockpit");
  assert.equal(cockpit.state, "UNKNOWN");
  assert.equal(cockpit.reason, "cockpit_not_mounted");
  assert.equal(cockpit.operational, false);
  assert.equal(body.operational, false);
  child.kill("SIGTERM");
  await new Promise(resolve => {
    child.once("exit", resolve);
    setTimeout(resolve, 3000).unref?.();
  });
});

test("the status payload never copies credentials", () => {
  const status = {
    ok: true,
    generatedAt: NOW,
    components: { storage: { state: "ready", durable: true, taskRepositoryReady: true }, token: "super-secret-token" },
    token: "super-secret-token"
  };
  const model = autonomyFromSystemStatus(status, {}, NOW);
  assert.equal(JSON.stringify(model).includes("super-secret-token"), false);
  assert.equal(JSON.stringify(model).includes("Bearer"), false);
});

test("mission D1 artifact readiness can supply the autonomy artifact subsystems when provider runtime is unavailable", () => {
  const observations = artifactObservationsFromProviderStatus(
    { artifacts: { durable: "unavailable", schema: { verified: false, missing: ["provider_ledger_unavailable"] } }, verifier: { ready: false } },
    { ready: true, durable: true, backend: "cloudflare-d1", migration: "0032_ax_artifacts", schema: { ok: true, missing: [] } }
  );
  assert.equal(evaluateSubsystem("artifact_store", observations.artifactStore).state, "HEALTHY");
  assert.equal(evaluateSubsystem("artifact_verifier", observations.artifactVerifier).state, "HEALTHY");
  assert.equal(observations.artifactStore.evidence.source, "mission-runtime");
  assert.equal(observations.artifactVerifier.evidence.verifierId, "verifier:durable-artifacts");
});
