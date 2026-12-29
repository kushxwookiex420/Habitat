/**
 * Provider-neutral agent gateway.
 *
 * Habitat coordinates interchangeable external coding/research agents; it does not embed any of them
 * as a control plane. This module is the only seam between a mission task and an external provider:
 *
 *   - permission: a provider declares the capability levels it was granted at construction. Nothing
 *     here can raise them, and a request for a scope the provider does not hold is refused.
 *   - identity: an execution id is derived deterministically from provider, task and idempotency key,
 *     so a repeated dispatch adopts the same execution instead of starting a second one. With an
 *     injection of `executionStore` (see `d1-provider-execution-repository.mjs`), that intent is
 *     written to D1 before the provider is called, so the adoption also survives a process restart.
 *   - authority: a provider's own "done"/"verified" claim means nothing. A result is `unverified`
 *     until Habitat's injected verifier re-derives it, and only `verdict.verified === true` flips it.
 *   - containment: bounded retries, a concurrency ceiling, per-provider resource limits, a timeout on
 *     every non-terminal execution and a kill switch that refuses new dispatch and verification.
 *
 * Deliberately pure: no database, no network, no clock of its own. Providers, the verifier, the clock,
 * the audit sink and (optionally) the durable execution store are injected, so the same gateway runs in
 * tests, in acceptance and in a worker.
 */
import { createHash } from "node:crypto";
import { redactSensitiveText } from "./ax-log-redaction.mjs";

/** The permission ladder. Every provider is granted a subset and can never grant itself more. */
export const CAPABILITY_LEVELS = Object.freeze([
  "research",
  "branch.create",
  "workspace.edit",
  "tests.run",
  "pr.draft",
  "staging.validate",
  "consequential.require_owner"
]);

/** Explicit execution vocabulary. A provider may narrow it, never extend it. */
export const EXECUTION_STATES = Object.freeze(["queued", "running", "succeeded", "failed", "cancelled", "timeout"]);
export const TERMINAL_EXECUTION_STATES = Object.freeze(["succeeded", "failed", "cancelled", "timeout"]);
export const DEFAULT_STATES = Object.freeze(["queued", "running", "succeeded", "failed"]);

const SECRET_LOOKING = /(token|secret|password|api[_-]?key|credential|authorization|bearer|sk-[a-z0-9])/i;
const PROVIDER_METHODS = Object.freeze(["submit", "status", "result", "cancel", "health"]);

function clean(value, max = 200) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

/** Never let a credential-shaped string reach an audit sink. */
function safeDetail(value) {
  if (value === null || value === undefined) return null;
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (SECRET_LOOKING.test(text)) return "[redacted]";
  return text.slice(0, 400);
}

function bytesOf(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
  } catch {
    return 0;
  }
}

/** Canonical intent: the same key must mean the same provider, task, scope and payload. */
function intentDigest({ providerId, taskId, scope, task }) {
  const material = JSON.stringify({
    providerId,
    taskId,
    scope: [...scope].sort(),
    task: task === undefined ? null : task
  });
  return "sha256:" + createHash("sha256").update(material, "utf8").digest("hex");
}

export function executionIdFor({ providerId, taskId, key, attempt = 0 }) {
  const material = [String(providerId), String(taskId), String(key), String(attempt)].join("\u0000");
  return "exec_" + createHash("sha256").update(material, "utf8").digest("hex").slice(0, 24);
}

function refusal(code, detail = {}) {
  return { ok: false, code, ...detail };
}

/**
 * @param {object} options
 * @param {object[]} [options.providers]  providers registered at construction
 * @param {object} options.verifier       Habitat's verifier: { verify({task, adapterName, result}) }
 * @param {Function|object[]} [options.audit] function sink or array
 * @param {Function} [options.now]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxConcurrent]
 * @param {number} [options.maxRetries]
 */
export function createAgentProviderGateway({
  providers = [],
  verifier,
  audit = null,
  // Optional durable execution records. Absent keeps the original in-memory behavior; present makes
  // the dispatch intent durable before the provider is called. The store is never created here: a
  // deployment passes one only after its migration has been applied.
  executionStore = null,
  // Enforced at the gateway boundary, not in a route or a UI. The live runtime sets this from
  // HABITAT_PROVIDER_EXECUTION_ENABLED (default off); library callers that omit it keep the
  // original behavior.
  executionEnabled = true,
  now = () => new Date().toISOString(),
  timeoutMs = 15 * 60_000,
  maxConcurrent = 4,
  maxRetries = 1
} = {}) {
  if (!verifier || typeof verifier.verify !== "function") {
    throw new Error("The agent gateway needs a verifier; a provider cannot verify its own output.");
  }
  const registry = new Map();
  const executions = new Map();
  const idempotency = new Map();
  const events = [];
  const limits = Object.freeze({
    timeoutMs: Math.max(1_000, Math.min(24 * 60 * 60_000, Number(timeoutMs) || 15 * 60_000)),
    maxConcurrent: Math.max(1, Math.min(32, Number(maxConcurrent) || 4)),
    maxRetries: Math.max(0, Math.min(5, Number(maxRetries) || 0))
  });
  let killed = null;
  const counters = { dispatchRefused: 0, providerSubmitCalls: 0 };

  function record(entry) {
    const event = {
      at: now(),
      event: entry.event,
      executionId: entry.executionId || null,
      providerId: entry.providerId || null,
      actor: clean(entry.actor, 80) || "gateway",
      outcome: clean(entry.outcome, 40) || null,
      detail: safeDetail(entry.detail ?? null)
    };
    events.push(event);
    if (typeof audit === "function") {
      try { audit(event); } catch { /* an audit sink must not break execution */ }
    } else if (Array.isArray(audit)) {
      audit.push(event);
    }
    return event;
  }

  /** Persist one transition. A failure is audited and never silently treated as durable. */
  async function persist(operation, execution = null, label = "transition") {
    if (!executionStore) return true;
    try {
      await operation();
      return true;
    } catch (error) {
      record({
        event: "execution.persist_failed",
        executionId: execution?.executionId || null,
        providerId: execution?.providerId || null,
        outcome: "unavailable",
        detail: { operation: label, error: clean(error?.message, 120) }
      });
      return false;
    }
  }

  /** Rebuild an in-memory execution from its durable row, adopting rather than re-dispatching. */
  function adoptRecord(durable, { scope = [], task = null } = {}) {
    const known = executions.get(durable.executionId);
    if (known) return known;
    const dispatching = durable.state === "dispatching";
    const execution = {
      executionId: durable.executionId,
      providerId: durable.providerId,
      providerExecutionId: durable.providerExecutionId || null,
      taskId: durable.taskId,
      idempotencyKey: durable.idempotencyKey,
      scope: [...scope],
      task,
      state: dispatching ? "queued" : durable.state,
      dispatching,
      attempts: Number(durable.attempt || 0) + 1,
      submittedAt: durable.submittedAt || now(),
      lastCheckedAt: null,
      progress: null,
      result: durable.result || null,
      verified: durable.verified === true,
      verifierId: durable.verifierId || null,
      failureCode: durable.failureCode || null,
      durable: true
    };
    executions.set(execution.executionId, execution);
    if (execution.idempotencyKey) {
      idempotency.set(execution.idempotencyKey, { intent: durable.intentDigest, executionId: execution.executionId });
    }
    return execution;
  }

  async function loadExecution(executionId) {
    const id = String(executionId || "");
    const existing = executions.get(id);
    if (existing) return { ok: true, execution: existing };
    if (!executionStore) return refusal("execution_not_found", { executionId: id });
    let durable;
    try {
      durable = await executionStore.get(id);
    } catch (error) {
      return refusal("execution_store_unavailable", { executionId: id, detail: clean(error?.message, 120) });
    }
    if (!durable) return refusal("execution_not_found", { executionId: id });
    return { ok: true, execution: adoptRecord(durable) };
  }

  function replayResponse(execution, { adopted = false } = {}) {
    return {
      ok: true, replay: true, adopted,
      executionId: execution.executionId,
      providerExecutionId: execution.providerExecutionId,
      state: execution.state,
      attempts: execution.attempts,
      ...(execution.dispatching ? { ambiguous: true } : {})
    };
  }

  /**
   * A durable row left in 'dispatching' means a previous process wrote the intent and did not record
   * the provider's answer. Ask the provider about the deterministic execution id that would have been
   * sent. Only a definite state is adopted; anything else is `dispatch_indeterminate`, and the gateway
   * refuses to resend because a second submit could duplicate real external work.
   */
  async function reconcileDispatch(execution) {
    const entry = registry.get(execution.providerId);
    if (!entry) return refusal("provider_unknown", { providerId: execution.providerId });
    const providerExecutionId = execution.providerExecutionId || execution.executionId;
    let reported;
    try {
      reported = await entry.provider.status(providerExecutionId);
    } catch (error) {
      record({
        event: "execution.reconcile_failed", executionId: execution.executionId, providerId: execution.providerId,
        outcome: "indeterminate", detail: { error: clean(error?.message, 120) }
      });
      return refusal("dispatch_indeterminate", { executionId: execution.executionId });
    }
    const next = normalizeState(reported?.state);
    if (reported?.ok === false || !next) {
      record({
        event: "execution.reconcile_failed", executionId: execution.executionId, providerId: execution.providerId,
        outcome: "indeterminate", detail: { code: clean(reported?.code, 60) }
      });
      return refusal("dispatch_indeterminate", { executionId: execution.executionId });
    }
    execution.dispatching = false;
    execution.providerExecutionId = providerExecutionId;
    execution.state = next;
    execution.lastCheckedAt = now();
    record({ event: "execution.reconciled", executionId: execution.executionId, providerId: execution.providerId, outcome: next });
    await persist(
      () => executionStore.bind({ executionId: execution.executionId, providerExecutionId, state: next, at: now() }),
      execution,
      "reconcile"
    );
    return { ok: true };
  }

  function validateProvider(provider) {
    if (!provider || typeof provider !== "object") return refusal("provider_invalid", { detail: "provider must be an object" });
    const id = clean(provider.id, 80);
    if (!id) return refusal("provider_invalid", { detail: "provider needs an id" });
    if (typeof provider.configured !== "boolean") return refusal("provider_invalid", { detail: "provider needs a boolean configured flag" });
    if (typeof provider.capabilities !== "function") return refusal("provider_invalid", { detail: "provider needs capabilities()" });
    for (const method of PROVIDER_METHODS) {
      if (typeof provider[method] !== "function") return refusal("provider_invalid", { detail: "provider needs " + method + "()" });
    }
    const declared = provider.states === undefined ? null : provider.states;
    if (declared !== null) {
      if (!Array.isArray(declared) || declared.length === 0 || declared.some(state => !EXECUTION_STATES.includes(state))) {
        return refusal("state_vocabulary_invalid", { detail: "provider states must be a non-empty subset of " + EXECUTION_STATES.join(", ") });
      }
    }
    let capabilities;
    try {
      capabilities = provider.capabilities();
    } catch (error) {
      return refusal("provider_invalid", { detail: clean(error?.message, 120) });
    }
    if (!Array.isArray(capabilities) || capabilities.some(name => !CAPABILITY_LEVELS.includes(name))) {
      return refusal("capability_unknown", { detail: "capabilities must be drawn from " + CAPABILITY_LEVELS.join(", ") });
    }
    return { ok: true, provider, id, states: declared || DEFAULT_STATES, capabilities: [...new Set(capabilities)] };
  }

  function register(provider) {
    const checked = validateProvider(provider);
    if (!checked.ok) return checked;
    if (registry.has(checked.id)) return refusal("provider_duplicate", { providerId: checked.id });
    registry.set(checked.id, { ...checked, provider });
    record({ event: "provider.registered", providerId: checked.id, outcome: "ok", detail: { configured: checked.provider.configured, capabilities: checked.capabilities } });
    return { ok: true, providerId: checked.id, configured: checked.provider.configured, capabilities: checked.capabilities };
  }

  function list() {
    return [...registry.values()].map(entry => ({
      id: entry.id,
      configured: entry.provider.configured === true,
      capabilities: entry.capabilities,
      states: entry.states,
      missing: Array.isArray(entry.provider.missing) ? [...entry.provider.missing] : [],
      limits: entry.provider.limits && typeof entry.provider.limits === "object" ? { ...entry.provider.limits } : null,
      description: clean(entry.provider.description, 200)
    }));
  }

  function activeCount(providerId = null) {
    let count = 0;
    for (const execution of executions.values()) {
      if (providerId && execution.providerId !== providerId) continue;
      if (!TERMINAL_EXECUTION_STATES.includes(execution.state)) count += 1;
    }
    return count;
  }

  function lookup(executionId) {
    const execution = executions.get(String(executionId || ""));
    return execution ? { ok: true, execution } : refusal("execution_not_found", { executionId: String(executionId || "") });
  }

  function markTimeout(execution) {
    if (TERMINAL_EXECUTION_STATES.includes(execution.state)) return false;
    const started = Date.parse(execution.submittedAt);
    const current = Date.parse(now());
    if (!Number.isFinite(started) || !Number.isFinite(current)) return false;
    if (current - started <= limits.timeoutMs) return false;
    execution.state = "timeout";
    execution.timeoutAt = now();
    record({
      event: "execution.timeout", executionId: execution.executionId, providerId: execution.providerId,
      outcome: "timeout", detail: { elapsedMs: current - started, limitMs: limits.timeoutMs }
    });
    return true;
  }

  function normalizeState(state) {
    return EXECUTION_STATES.includes(String(state)) ? String(state) : null;
  }

  async function submit({ provider, taskId, idempotencyKey = null, scope = [], task = null } = {}) {
    // The execution gate is the first check, before adoption, capacity or any provider lookup. A
    // disabled gateway must not call a provider for a new dispatch, a replay or a retry.
    if (!executionEnabled) {
      counters.dispatchRefused += 1;
      record({
        event: "execution.refused_disabled",
        providerId: clean(typeof provider === "string" ? provider : provider?.id, 80),
        outcome: "provider_execution_disabled",
        detail: { flag: "HABITAT_PROVIDER_EXECUTION_ENABLED" }
      });
      return refusal("provider_execution_disabled", { executionEnabled: false });
    }
    const providerId = clean(typeof provider === "string" ? provider : provider?.id, 80);
    const entry = providerId ? registry.get(providerId) : null;
    if (!entry) return refusal("provider_unknown", { providerId: providerId || null });
    if (killed) return refusal("killed", { reason: killed.reason });
    if (entry.provider.configured !== true) {
      return refusal("provider_not_configured", {
        providerId,
        missing: Array.isArray(entry.provider.missing) ? [...entry.provider.missing] : [],
        ...(entry.provider.refusal ? { refusal: entry.provider.refusal } : {})
      });
    }
    const id = clean(taskId, 200);
    if (!id) return refusal("task_id_required");
    const requested = Array.isArray(scope) ? [...new Set(scope.map(value => clean(value, 60)).filter(Boolean))] : [];
    if (requested.some(name => !CAPABILITY_LEVELS.includes(name))) {
      return refusal("capability_unknown", { detail: "scope must use known capability levels" });
    }
    const granted = new Set(entry.capabilities);
    const missingScopes = requested.filter(name => !granted.has(name));
    if (missingScopes.length) {
      return refusal("scope_not_granted", { providerId, missing: missingScopes, granted: entry.capabilities });
    }

    // Idempotency is decided before capacity: a replay adopts an execution that already exists and a
    // conflict is about intent, so neither may be reported as "at capacity".
    const key = clean(idempotencyKey, 160) || "task:" + id;
    const intent = intentDigest({ providerId, taskId: id, scope: requested, task });
    const previous = idempotency.get(key);
    if (previous) {
      if (previous.intent !== intent) {
        return refusal("idempotency_conflict", { executionId: previous.executionId, providerId });
      }
      const existing = executions.get(previous.executionId);
      if (existing) return replayResponse(existing);
      return {
        ok: true, replay: true, executionId: previous.executionId,
        providerExecutionId: null, state: "queued", attempts: 0
      };
    }

    // A replay must never be refused as "at capacity". The in-memory map is empty in a restarted
    // process, so the durable row for attempt 0 is checked before capacity, exactly where the
    // in-memory idempotency map is checked. A lost race is still caught atomically by claim().
    if (executionStore) {
      const attemptId = executionIdFor({ providerId, taskId: id, key, attempt: 0 });
      let durable;
      try {
        durable = await executionStore.get(attemptId);
      } catch (error) {
        return refusal("execution_store_unavailable", { detail: clean(error?.message, 120) });
      }
      if (durable) {
        if (durable.intentDigest !== intent) {
          return refusal("idempotency_conflict", { executionId: durable.executionId, providerId });
        }
        const execution = adoptRecord(durable, { scope: requested, task });
        record({
          event: "execution.adopted", executionId: durable.executionId, providerId,
          outcome: execution.state, detail: { attempt: 0, source: "durable" }
        });
        return replayResponse(execution, { adopted: true });
      }
    }

    // With a durable store, capacity is counted from every process's rows, not just this process's
    // map. A store that cannot answer is a refusal: capacity is a containment limit, so guessing
    // "probably nothing is running" is not allowed.
    let activeForProvider = activeCount(providerId);
    let activeTotal = activeCount();
    if (executionStore) {
      try {
        activeForProvider = await executionStore.countActive({ providerId });
        activeTotal = await executionStore.countActive({});
      } catch (error) {
        return refusal("execution_store_unavailable", { detail: clean(error?.message, 120) });
      }
    }

    const providerLimits = entry.provider.limits && typeof entry.provider.limits === "object" ? entry.provider.limits : {};
    if (Number.isFinite(Number(providerLimits.maxTasks)) && activeForProvider >= Number(providerLimits.maxTasks)) {
      return refusal("resource_limit", { providerId, limit: "maxTasks", value: Number(providerLimits.maxTasks) });
    }
    const bytes = Number.isFinite(Number(task?.bytes)) ? Number(task.bytes) : bytesOf(task);
    if (Number.isFinite(Number(providerLimits.maxBytes)) && bytes > Number(providerLimits.maxBytes)) {
      return refusal("resource_limit", { providerId, limit: "maxBytes", value: Number(providerLimits.maxBytes), bytes });
    }
    if (activeTotal >= limits.maxConcurrent) {
      return refusal("concurrency_limit", { maxConcurrent: limits.maxConcurrent });
    }

    let attempt = 0;
    let lastFailure = null;
    let lastAttempt = null;
    while (attempt <= limits.maxRetries) {
      const executionId = executionIdFor({ providerId, taskId: id, key, attempt });
      lastAttempt = { executionId, providerId };
      // Claim this attempt before the external call. The row exists before the provider can do any
      // work, so a crash from here on leaves durable evidence that this attempt was dispatched. A
      // lost race adopts the winner's record instead of calling the provider a second time.
      if (executionStore) {
        let claim;
        try {
          claim = await executionStore.claim({
            executionId, providerId, taskId: id, idempotencyKey: key, attempt, intent, at: now()
          });
        } catch (error) {
          return refusal("execution_store_unavailable", { detail: clean(error?.message, 120) });
        }
        if (!claim.created) {
          if (claim.record.intentDigest !== intent) {
            return refusal("idempotency_conflict", { executionId, providerId });
          }
          const execution = adoptRecord(claim.record, { scope: requested, task });
          record({
            event: "execution.adopted", executionId, providerId, outcome: execution.state,
            detail: { attempt, source: "durable" }
          });
          return replayResponse(execution, { adopted: true });
        }
      }
      try {
        counters.providerSubmitCalls += 1;
        const submitted = await entry.provider.submit({
          task: { ...(task || {}), id }, scope: requested, executionId, attempt
        });
        if (submitted?.ok === false) {
          lastFailure = refusal(submitted.code || "provider_refused", { providerId, error: clean(submitted.error, 160) });
          if (submitted.recoverable === true && attempt < limits.maxRetries) {
            record({ event: "execution.retry", executionId, providerId, outcome: "retrying", detail: { attempt: attempt + 1, code: lastFailure.code } });
            attempt += 1;
            continue;
          }
          record({ event: "execution.refused", executionId, providerId, outcome: lastFailure.code, detail: { attempt: attempt + 1 } });
          await persist(
            () => executionStore.markFailed({ executionId, failureCode: lastFailure.code, at: now() }),
            { executionId, providerId },
            "mark_failed"
          );
          return lastFailure;
        }
        const state = normalizeState(submitted?.state) || "queued";
        const execution = {
          executionId,
          providerId,
          providerExecutionId: clean(submitted?.providerExecutionId, 200) || executionId,
          taskId: id,
          idempotencyKey: key,
          scope: requested,
          task,
          state,
          attempts: attempt + 1,
          submittedAt: now(),
          lastCheckedAt: null,
          progress: null,
          result: null,
          verified: false,
          verifierId: null,
          failureCode: null
        };
        executions.set(executionId, execution);
        idempotency.set(key, { intent, executionId });
        // Record what the provider accepted. If this write fails the row stays 'dispatching', which a
        // later process treats as indeterminate rather than as permission to dispatch again. The
        // caller is told the outcome is uncertain, never that the dispatch succeeded.
        const bound = await persist(
          () => executionStore.bind({ executionId, providerExecutionId: execution.providerExecutionId, state, at: now() }),
          execution,
          "bind"
        );
        if (!bound) {
          // The provider accepted the work but the durable row is still 'dispatching'. Mark the
          // in-memory record the same way so a replay reports it as ambiguous and reconciles.
          execution.dispatching = true;
          record({ event: "execution.bind_failed", executionId, providerId, outcome: "indeterminate", detail: { attempt: attempt + 1 } });
          return {
            ok: false,
            code: "dispatch_indeterminate",
            uncertain: true,
            executionId,
            providerExecutionId: execution.providerExecutionId,
            state: "dispatching",
            attempts: attempt + 1
          };
        }
        record({ event: "execution.submitted", executionId, providerId, outcome: "ok", detail: { state, attempt: attempt + 1, scope: requested } });
        return { ok: true, replay: false, executionId, providerExecutionId: execution.providerExecutionId, state, attempts: attempt + 1 };
      } catch (error) {
        lastFailure = refusal("provider_failed", { providerId, error: clean(error?.message, 160) });
        if (attempt < limits.maxRetries) {
          record({ event: "execution.retry", executionId, providerId, outcome: "retrying", detail: { attempt: attempt + 1, code: "provider_failed" } });
          await persist(
            () => executionStore.markFailed({ executionId, failureCode: "provider_failed", at: now() }),
            { executionId, providerId },
            "mark_failed"
          );
          attempt += 1;
          continue;
        }
        // The final attempt failed: leave the loop. Re-entering it would retry forever.
        break;
      }
    }
    if (executionStore && lastAttempt) {
      await persist(
        () => executionStore.markFailed({ executionId: lastAttempt.executionId, failureCode: lastFailure?.code || "provider_failed", at: now() }),
        lastAttempt,
        "mark_failed"
      );
    }
    record({ event: "execution.refused", providerId, outcome: lastFailure?.code || "provider_failed", detail: { taskId: id } });
    return lastFailure || refusal("provider_failed", { providerId });
  }

  async function status(executionId) {
    const found = await loadExecution(executionId);
    if (!found.ok) return found;
    const execution = found.execution;
    if (execution.dispatching) {
      const reconciled = await reconcileDispatch(execution);
      // `dispatch_indeterminate` is deliberately not a status: guessing would hide the fact that the
      // previous process's outcome is unknown, and resending is exactly what must not happen.
      if (!reconciled.ok) return reconciled;
    }
    if (TERMINAL_EXECUTION_STATES.includes(execution.state)) {
      return { ok: true, executionId: execution.executionId, state: execution.state, progress: execution.progress, terminal: true };
    }
    if (markTimeout(execution)) {
      await persist(
        () => executionStore.saveState({ executionId: execution.executionId, state: "timeout", failureCode: "timeout", at: now() }),
        execution,
        "timeout"
      );
      return { ok: true, executionId: execution.executionId, state: "timeout", progress: execution.progress, terminal: true };
    }
    const entry = registry.get(execution.providerId);
    if (!entry) return refusal("provider_unknown", { providerId: execution.providerId });
    let reported;
    try {
      reported = await entry.provider.status(execution.providerExecutionId);
    } catch (error) {
      record({ event: "execution.status_failed", executionId: execution.executionId, providerId: execution.providerId, outcome: "transient", detail: { error: clean(error?.message, 120) } });
      return refusal("provider_status_failed", { executionId: execution.executionId, state: execution.state });
    }
    const next = normalizeState(reported?.state);
    if (!next) {
      execution.state = "failed";
      execution.failureCode = "unknown_state";
      record({ event: "execution.failed", executionId: execution.executionId, providerId: execution.providerId, outcome: "unknown_state" });
      return { ok: true, executionId: execution.executionId, state: "failed", progress: reported?.progress ?? null, terminal: true };
    }
    execution.lastCheckedAt = now();
    execution.progress = reported?.progress ?? null;
    if (next !== execution.state) {
      execution.state = next;
      record({ event: "execution.state", executionId: execution.executionId, providerId: execution.providerId, outcome: next, detail: reported?.progress ?? null });
      await persist(
        () => executionStore.saveState({ executionId: execution.executionId, state: next, failureCode: null, at: now() }),
        execution,
        "state"
      );
    }
    return {
      ok: true, executionId: execution.executionId, state: execution.state,
      progress: execution.progress, terminal: TERMINAL_EXECUTION_STATES.includes(execution.state)
    };
  }

  async function result(executionId) {
    const checked = await status(executionId);
    if (!checked.ok) return checked;
    const execution = executions.get(checked.executionId);
    if (execution.result) {
      return {
        ok: true, executionId: execution.executionId, state: execution.state,
        summary: clean(redactSensitiveText(execution.result.summary, { max: 2000 }), 2000),
        artifacts: (Array.isArray(execution.result.artifacts) ? execution.result.artifacts : [])
          .map(value => clean(redactSensitiveText(value, { max: 400 }), 400)).filter(Boolean),
        verified: execution.verified === true, verifierId: execution.verifierId || null
      };
    }
    const entry = registry.get(execution.providerId);
    if (!entry) return refusal("provider_unknown", { providerId: execution.providerId });
    let reported;
    try {
      reported = await entry.provider.result(execution.providerExecutionId);
    } catch (error) {
      record({ event: "execution.result_failed", executionId, providerId: execution.providerId, outcome: "transient", detail: { error: clean(error?.message, 120) } });
      return refusal("provider_result_failed", { executionId });
    }
    if (reported?.ok === false) {
      return refusal(reported.code || "provider_result_failed", { executionId });
    }
    const artifacts = Array.isArray(reported?.artifacts)
      ? reported.artifacts.map(value => clean(redactSensitiveText(value, { max: 400 }), 400)).filter(Boolean)
      : [];
    if (artifacts.length > 100) return refusal("artifact_limit", { executionId, count: artifacts.length });
    execution.result = {
      summary: clean(redactSensitiveText(reported?.summary, { max: 2000 }), 2000),
      artifacts
    };
    await persist(
      () => executionStore.saveResult({ executionId, summary: execution.result.summary, artifacts, at: now() }),
      execution,
      "result"
    );
    record({
      event: "execution.result", executionId, providerId: execution.providerId, outcome: execution.state,
      detail: { artifacts: artifacts.length }
    });
    return {
      ok: true, executionId, state: execution.state,
      summary: execution.result.summary, artifacts: [...artifacts],
      // A provider's own claim is not verification. Only verify() can change this.
      verified: execution.verified === true, verifierId: execution.verifierId || null
    };
  }

  /**
   * Close the durable execution rows for a task that reached a terminal task state. Idempotent and
   * ownership-checked. Returns `ok:false` when a row is still dispatching or the store cannot write;
   * the caller must not report task success in that case.
   */
  async function reconcileTask({ taskId, outcome = "completed", executionId = null } = {}) {
    const id = clean(taskId, 200);
    if (!id) return refusal("task_id_required");
    if (!executionStore) {
      return { ok: false, durable: false, taskId: id, code: "execution_store_unavailable" };
    }
    const requestedOutcome = outcome === "failed" ? "failed" : "completed";
    const target = clean(executionId, 200);
    let rows;
    try {
      // This function is a read-only proof boundary. It must never turn an unverified or still
      // running provider execution into success merely because a caller hit /complete.
      rows = await executionStore.listForTask({ taskId: id, limit: 500 });
    } catch (error) {
      return refusal("execution_store_unavailable", { taskId: id, detail: clean(error?.message, 120) });
    }
    // listForTask is deliberately bounded. Reaching the cap means the read may be truncated,
    // so the ledger cannot be proven complete and task completion must fail closed.
    if (rows.length >= 500) {
      return { ok: false, durable: true, terminal: false, taskId: id, code: "execution_ledger_overflow" };
    }
    const open = rows.filter(row => !TERMINAL_EXECUTION_STATES.includes(String(row.state)));
    if (open.length) {
      return {
        ok: false, durable: true, terminal: false, taskId: id,
        code: "execution_ledger_not_terminal",
        open: open.slice(0, 10).map(row => row.executionId)
      };
    }
    if (requestedOutcome === "completed") {
      if (!target) return { ok: false, durable: true, terminal: true, taskId: id, code: "execution_id_required" };
      let owned;
      try {
        owned = await executionStore.get(target);
      } catch (error) {
        return refusal("execution_store_unavailable", { taskId: id, detail: clean(error?.message, 120) });
      }
      if (!owned) return { ok: false, durable: true, terminal: true, taskId: id, code: "execution_not_found" };
      if (owned.taskId !== id) {
        return { ok: false, durable: true, terminal: true, taskId: id, code: "execution_task_mismatch", executionId: target };
      }
      if (owned.state !== "succeeded") {
        return { ok: false, durable: true, terminal: true, taskId: id, code: "execution_not_succeeded", executionId: target };
      }
      if (owned.verified !== true || !clean(owned.verifierId, 120)) {
        return { ok: false, durable: true, terminal: true, taskId: id, code: "execution_not_verified", executionId: target };
      }
      if (!owned.result || !Array.isArray(owned.result.artifacts)) {
        return { ok: false, durable: true, terminal: true, taskId: id, code: "execution_result_not_durable", executionId: target };
      }
    } else if (target) {
      let owned;
      try {
        owned = await executionStore.get(target);
      } catch (error) {
        return refusal("execution_store_unavailable", { taskId: id, detail: clean(error?.message, 120) });
      }
      if (!owned) return { ok: false, durable: true, terminal: true, taskId: id, code: "execution_not_found" };
      if (owned.taskId !== id) {
        return { ok: false, durable: true, terminal: true, taskId: id, code: "execution_task_mismatch", executionId: target };
      }
    }
    return {
      ok: true, durable: true, terminal: true, taskId: id,
      rows: rows.length, verifiedExecutionId: requestedOutcome === "completed" ? target : null
    };
  }

  async function cancel(executionId) {
    const found = await loadExecution(executionId);
    if (!found.ok) return found;
    const execution = found.execution;
    if (TERMINAL_EXECUTION_STATES.includes(execution.state)) {
      return { ok: true, replay: true, executionId, state: execution.state };
    }
    const entry = registry.get(execution.providerId);
    if (!entry) return refusal("provider_unknown", { providerId: execution.providerId });
    try {
      // A row adopted while 'dispatching' has no provider id yet; the deterministic execution id is
      // the id the provider was sent, so it is the only safe reconciliation target.
      await entry.provider.cancel(execution.providerExecutionId || execution.executionId);
    } catch (error) {
      record({ event: "execution.cancel_failed", executionId, providerId: execution.providerId, outcome: "transient", detail: { error: clean(error?.message, 120) } });
      return refusal("provider_cancel_failed", { executionId, state: execution.state });
    }
    execution.state = "cancelled";
    await persist(
      () => executionStore.saveState({ executionId: execution.executionId, state: "cancelled", failureCode: null, at: now() }),
      execution,
      "cancel"
    );
    record({ event: "execution.cancelled", executionId, providerId: execution.providerId, outcome: "cancelled" });
    return { ok: true, replay: false, executionId, state: "cancelled" };
  }

  async function verify(executionId, { task: verificationTask = null } = {}) {
    if (killed) return refusal("killed", { reason: killed.reason });
    const found = await loadExecution(executionId);
    if (!found.ok) return found;
    const execution = found.execution;
    if (execution.state !== "succeeded") {
      return refusal("execution_not_succeeded", { executionId, state: execution.state });
    }
    if (!execution.result) return refusal("result_unavailable", { executionId });
    let verdict;
    try {
      const supplied = verificationTask && typeof verificationTask === "object" && !Array.isArray(verificationTask)
        ? verificationTask
        : {};
      verdict = await verifier.verify({
        executionId: execution.executionId,
        // Identity comes from the execution row, never from the caller. A caller may supply the
        // objective (for example after a restart, when the task body is not in the execution row).
        task: { ...(execution.task || {}), ...supplied, id: execution.taskId, providerId: execution.providerId },
        adapterName: execution.providerId,
        result: execution.result
      });
    } catch (error) {
      record({ event: "execution.verification_failed", executionId, providerId: execution.providerId, outcome: "verifier_error", detail: { error: clean(error?.message, 120) } });
      return refusal("verification_unavailable", { executionId });
    }
    execution.verified = verdict?.verified === true &&
      verdict?.durable === true &&
      verdict?.taskId === execution.taskId &&
      verdict?.executionId === execution.executionId &&
      Boolean(clean(verdict?.verifierId, 120));
    execution.verifierId = execution.verified ? clean(verdict?.verifierId, 120) : null;
    await persist(
      () => executionStore.saveVerification({ executionId: execution.executionId, verified: execution.verified, verifierId: execution.verifierId, at: now() }),
      execution,
      "verify"
    );
    record({
      event: execution.verified ? "execution.verified" : "execution.verification_refused",
      executionId, providerId: execution.providerId,
      outcome: execution.verified ? "verified" : "refused",
      detail: {
        verifierId: execution.verifierId,
        verificationScope: clean(verdict?.verificationScope, 80),
        taskCorrectnessVerified: verdict?.taskCorrectnessVerified === true,
        reason: clean(redactSensitiveText(verdict?.reason, { max: 160 }), 160)
      }
    });
    return {
      ok: true, executionId, verified: execution.verified,
      verifierId: execution.verifierId,
      verificationScope: clean(verdict?.verificationScope, 80),
      taskCorrectnessVerified: verdict?.taskCorrectnessVerified === true,
      reason: clean(redactSensitiveText(verdict?.reason, { max: 400 }), 400)
    };
  }

  function kill(reason = "owner kill switch", by = "owner") {
    killed = { reason: clean(reason, 200) || "kill switch", by: clean(by, 80) || "owner", at: now() };
    record({ event: "gateway.killed", providerId: null, actor: killed.by, outcome: "killed", detail: { reason: killed.reason } });
    return { ok: true, killed: true, reason: killed.reason, at: killed.at };
  }

  function reset({ by = null } = {}) {
    const actor = clean(by, 80);
    if (!actor) return refusal("actor_required", { detail: "resetting a kill switch needs a named actor" });
    killed = null;
    record({ event: "gateway.reset", providerId: null, actor, outcome: "reset" });
    return { ok: true, killed: false };
  }

  /** Truthful, non-secret gateway facts for diagnostics. Counters are process-local on purpose. */
  function snapshot() {
    return {
      ok: true,
      executionEnabled,
      killed: killed ? { ...killed } : null,
      limits,
      providers: list(),
      executions: executions.size,
      counters: { ...counters }
    };
  }

  function executionsSnapshot() {
    return [...executions.values()].map(execution => ({
      executionId: execution.executionId,
      providerId: execution.providerId,
      taskId: execution.taskId,
      state: execution.state,
      attempts: execution.attempts,
      verified: execution.verified === true,
      verifierId: execution.verifierId || null,
      durable: execution.durable === true,
      dispatching: execution.dispatching === true
    }));
  }

  for (const provider of providers) register(provider);

  return Object.freeze({
    register,
    list,
    submit,
    status,
    result,
    cancel,
    verify,
    reconcileTask,
    kill,
    reset,
    executions: executionsSnapshot,
    snapshot,
    events: () => events.map(event => ({ ...event })),
    killed: () => (killed ? { ...killed } : null),
    limits,
    capabilities: CAPABILITY_LEVELS,
    states: EXECUTION_STATES
  });
}
