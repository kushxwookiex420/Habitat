#!/usr/bin/env node
/**
 * Agent provider acceptance (A-L).
 *
 * The gateway and the permission/verification rules are the real ones. The executor is a deterministic
 * local provider object implementing the same interface as the external adapters, because no external
 * agent is installed and none may be contacted from this environment. The disabled real adapters are
 * asserted separately: they must report their exact missing prerequisite and must never spawn or fetch.
 */
import { createAgentProviderGateway } from "../ax-agent-provider.mjs";
import { createOpenCodeProvider } from "../ax-provider-opencode.mjs";
import { createOpenHandsProvider } from "../ax-provider-openhands.mjs";
import { createGooseProvider } from "../ax-provider-goose.mjs";

const checks = [];
function check(letter, name, ok, detail = null) {
  checks.push({ letter, name, ok: ok === true });
  if (ok !== true) console.log("  detail " + letter + ": " + JSON.stringify(detail).slice(0, 500));
}

function localProvider() {
  const control = { state: "running", failTimes: 0, submissions: 0, cancels: 0 };
  const provider = {
    id: "local",
    description: "deterministic local executor",
    configured: true,
    missing: [],
    states: ["queued", "running", "succeeded", "failed", "cancelled"],
    capabilities() { return ["research", "workspace.edit", "tests.run"]; },
    async submit({ task }) {
      control.submissions += 1;
      if (control.failTimes > 0) {
        control.failTimes -= 1;
        throw new Error("temporary provider outage");
      }
      return { ok: true, providerExecutionId: "local-" + task.id, state: "running" };
    },
    async status() { return { ok: true, state: control.state, progress: { percent: 40 } }; },
    async result() { return { ok: true, summary: "local result", artifacts: ["artifact:local/result.txt"], verified: true }; },
    async cancel() { control.cancels += 1; return { ok: true }; },
    async health() { return { ok: true, configured: true }; }
  };
  return { provider, control };
}

let clock = Date.parse("2026-12-07T00:00:00.000Z");
const verifier = {
  mode: false,
  calls: 0,
  async verify({ task, executionId }) {
    verifier.calls += 1;
    return {
      verified: verifier.mode,
      durable: true,
      taskId: task?.id,
      executionId,
      verifierId: "verifier:independent",
      reason: verifier.mode ? "matches" : "mismatch"
    };
  }
};

const { provider, control } = localProvider();
const gateway = createAgentProviderGateway({
  providers: [provider],
  verifier,
  timeoutMs: 1_000,
  maxConcurrent: 1,
  maxRetries: 1,
  now: () => new Date(clock).toISOString()
});

// A - dispatch and artifact collection.
const submitted = await gateway.submit({ provider: "local", taskId: "accept-a", task: { prompt: "do the work" } });
const resultA = await gateway.result(submitted.executionId);
check("A", "dispatch returns a durable id and results collect artifacts",
  submitted.ok && /^exec_[a-f0-9]{24}$/.test(submitted.executionId) &&
  resultA.ok && resultA.artifacts.length === 1 && resultA.artifacts[0] === "artifact:local/result.txt" &&
  resultA.verified === false,
  { submitted, resultA });

// B - capability matrix and permission denial.
const [row] = gateway.list();
const denied = await gateway.submit({ provider: "local", taskId: "accept-b", scope: ["pr.draft"], task: { prompt: "open PR" } });
check("B", "the capability matrix is honest and an ungranted scope is refused",
  row.configured === true && row.capabilities.includes("research") && !row.capabilities.includes("pr.draft") &&
  denied.code === "scope_not_granted" && denied.missing[0] === "pr.draft",
  { row, denied });

// C - idempotent replay.
const before = control.submissions;
const replay = await gateway.submit({ provider: "local", taskId: "accept-a", task: { prompt: "do the work" } });
check("C", "a repeated dispatch adopts the same execution instead of starting another",
  replay.ok && replay.replay === true && replay.executionId === submitted.executionId && control.submissions === before,
  { replay, submissions: control.submissions });

// D - conflicting intent.
const conflict = await gateway.submit({ provider: "local", taskId: "accept-a", task: { prompt: "a different job" } });
check("D", "the same task id with different intent is a conflict", conflict.code === "idempotency_conflict", conflict);

// E - concurrency ceiling (the first execution is still non-terminal).
const overLimit = await gateway.submit({ provider: "local", taskId: "accept-e", task: { prompt: "second job" } });
check("E", "the concurrency ceiling refuses a second live dispatch", overLimit.code === "concurrency_limit", overLimit);

// F - timeout.
clock += 5_000;
const timedOut = await gateway.status(submitted.executionId);
check("F", "an execution past its timeout is reported as timeout", timedOut.state === "timeout", timedOut);

// G - cancellation and idempotent replay.
control.state = "running";
const fresh = await gateway.submit({ provider: "local", taskId: "accept-g", task: { prompt: "cancel me" } });
const cancelled = await gateway.cancel(fresh.executionId);
const cancelledAgain = await gateway.cancel(fresh.executionId);
check("G", "cancellation is forwarded once and replaying it is idempotent",
  cancelled.state === "cancelled" && cancelledAgain.replay === true && control.cancels === 1,
  { cancelled, cancelledAgain, cancels: control.cancels });

// H - bounded retry on a recoverable failure.
control.failTimes = 1;
const retried = await gateway.submit({ provider: "local", taskId: "accept-h", task: { prompt: "retry me" } });
check("H", "a recoverable provider failure is retried within the bound",
  retried.ok && retried.attempts === 2 && gateway.events().filter(event => event.event === "execution.retry").length === 1,
  { retried, retries: gateway.events().filter(event => event.event === "execution.retry").length });

// I - verification authority. Close the retried execution first so the concurrency ceiling is free.
await gateway.cancel(retried.executionId);
control.state = "succeeded";
const toVerify = await gateway.submit({ provider: "local", taskId: "accept-i", task: { prompt: "verify me" } });
await gateway.result(toVerify.executionId);
const refused = await gateway.verify(toVerify.executionId);
verifier.mode = true;
const accepted = await gateway.verify(toVerify.executionId);
check("I", "Habitat's verifier decides, and a provider's own success claim is not verification",
  refused.ok && refused.verified === false && accepted.verified === true &&
  accepted.verifierId === "verifier:independent" && verifier.calls === 2,
  { refused, accepted, calls: verifier.calls });

// J - kill switch and named reset.
gateway.kill("acceptance kill switch");
const killedSubmit = await gateway.submit({ provider: "local", taskId: "accept-j", task: { prompt: "blocked" } });
const killedVerify = await gateway.verify(toVerify.executionId);
const anonymousReset = gateway.reset({});
const namedReset = gateway.reset({ by: "owner" });
check("J", "the kill switch blocks dispatch and verification until a named reset",
  killedSubmit.code === "killed" && killedVerify.code === "killed" &&
  anonymousReset.code === "actor_required" && namedReset.ok === true,
  { killedSubmit, killedVerify, anonymousReset, namedReset });

// K - disabled real adapters never spawn or fetch.
let spawned = 0;
let fetched = 0;
const disabled = createAgentProviderGateway({
  providers: [
    createOpenCodeProvider({ spawnImpl: () => { spawned += 1; } }),
    createOpenHandsProvider({ fetchImpl: async () => { fetched += 1; } }),
    createGooseProvider({ spawnImpl: () => { spawned += 1; } })
  ],
  verifier
});
const disabledRows = disabled.list();
const disabledSubmits = [];
for (const id of ["opencode", "openhands", "goose"]) {
  disabledSubmits.push(await disabled.submit({ provider: id, taskId: "accept-" + id, task: { prompt: "no-op" } }));
}
check("K", "unconfigured providers are refused with their missing prerequisite and never spawn or fetch",
  disabledRows.every(row => row.configured === false && row.missing.length > 0) &&
  disabledSubmits.every(outcome => outcome.code === "provider_not_configured") &&
  spawned === 0 && fetched === 0,
  { disabledRows, disabledSubmits, spawned, fetched });

// L - audit detail is credential-free.
const auditText = JSON.stringify(gateway.events());
check("L", "the audit trail contains codes and ids but no credential-shaped values",
  /execution\.submitted/.test(auditText) && !/sk-|api_key|secret|password|bearer/i.test(auditText),
  { events: gateway.events().length });

const failed = checks.filter(entry => !entry.ok);
for (const entry of checks) console.log((entry.ok ? "PASS " : "FAIL ") + entry.letter + " " + entry.name);
console.log(checks.length - failed.length + "/" + checks.length + " checks passed");
if (failed.length) process.exitCode = 1;
