import { createWorkforce } from "./ax-workforce.mjs";

/**
 * Durable workforce: the in-memory engine plus a write-through store.
 *
 * The engine stays the single place where the rules live (capacity, conflicts, independence of
 * verification). This wrapper adds persistence around it: every mutation is written after the engine
 * accepts it, and `hydrate()` rebuilds the engine from the store, so a new process continues an
 * in-flight assignment instead of starting over.
 *
 * Adapters are code, not data: the caller supplies them again on startup. What the store keeps is the
 * adapter *record* (id, kind, replaceable), so a removed provider is visible in history even when its
 * code is gone.
 */

function auditPayload(entry) {
  return { at: entry.at, action: entry.action, ...entry };
}

export function createDurableWorkforce({ repository, adapters = [], now = () => new Date().toISOString(), log = console } = {}) {
  if (!repository || typeof repository.initialize !== "function") {
    throw new Error("The durable workforce needs a repository.");
  }
  const engine = createWorkforce({ now, log });
  let hydrated = false;
  let auditCursor = 0;

  async function flushAudit() {
    const history = engine.history();
    const fresh = history.slice(auditCursor);
    auditCursor = history.length;
    if (fresh.length > 0) await repository.appendAudit(fresh.map(auditPayload));
  }

  async function saveAgents() {
    for (const agent of engine.agents()) await repository.saveAgent(agent);
  }

  /**
   * Persist only the agent a mutation changed. Boot registers specialists one at a time; rewriting the
   * whole registry on each call turns N registrations into O(N^2) D1 writes and can exhaust the startup
   * budget before the mission service is mounted.
   */
  async function saveAgent(id) {
    const agent = engine.agents().find(item => item.id === id);
    if (agent) await repository.saveAgent(agent);
  }

  async function saveAssignments() {
    for (const assignment of engine.assignments()) await repository.saveAssignment(assignment);
  }

  async function saveResults() {
    for (const result of engine.results()) {
      await repository.saveResult({
        ...result,
        approvalState: result.approvalState || (result.approved === true ? "approved" : result.approvalRequired === true ? "required" : "not_required")
      });
    }
  }

  async function hydrate({ force = false } = {}) {
    if (hydrated && !force) return { ok: true, cached: true };
    await repository.initialize();
    for (const adapter of adapters) engine.registerAdapter(adapter);
    const storedAgents = await repository.listAgents();
    const storedAssignments = await repository.listAssignments();
    const storedResults = await repository.listResults();
    const storedAudit = await repository.listAudit();
    engine.restore({ agents: storedAgents, assignments: storedAssignments, results: storedResults, audit: storedAudit });
    auditCursor = engine.history().length;
    hydrated = true;
    for (const adapter of engine.adapters()) await repository.saveAdapter(adapter);
    const counts = await repository.counts();
    return { ok: true, hydrated: true, agents: storedAgents.length, assignments: storedAssignments.length, results: storedResults.length, audit: storedAudit.length, counts };
  }

  async function registerAdapter(adapter) {
    await hydrate();
    const outcome = engine.registerAdapter(adapter);
    if (outcome.ok) {
      const record = engine.adapters().find(item => item.id === outcome.adapterId);
      if (record) await repository.saveAdapter(record);
    }
    await flushAudit();
    return outcome;
  }

  async function registerAgent(input) {
    await hydrate();
    const outcome = engine.registerAgent(input);
    if (outcome.ok) await saveAgent(outcome.agentId);
    await flushAudit();
    return outcome;
  }

  async function replaceAgent(id, patch) {
    await hydrate();
    const outcome = engine.replaceAgent(id, patch);
    if (outcome.ok) await saveAgent(id);
    await flushAudit();
    return outcome;
  }

  async function removeAgent(id) {
    await hydrate();
    const outcome = engine.removeAgent(id);
    if (outcome.ok) await repository.deleteAgent(id);
    await flushAudit();
    return outcome;
  }

  async function healthCheck(id) {
    await hydrate();
    const outcome = await engine.healthCheck(id);
    await saveAgents();
    await flushAudit();
    return outcome;
  }

  async function assign(input) {
    await hydrate();
    const outcome = engine.assign(input);
    if (outcome.ok) await saveAssignments();
    await flushAudit();
    return outcome;
  }

  async function release(input) {
    await hydrate();
    const outcome = engine.release(input);
    if (outcome.ok) await saveAssignments();
    await flushAudit();
    return outcome;
  }

  async function retry(input) {
    await hydrate();
    const outcome = engine.retry(input);
    if (outcome.assignment) await saveAssignments();
    await flushAudit();
    return outcome;
  }

  async function handoff(input) {
    await hydrate();
    const outcome = engine.handoff(input);
    if (outcome.ok || outcome.assignment) await saveAssignments();
    await flushAudit();
    return outcome;
  }

  async function finalize(input) {
    await hydrate();
    const outcome = engine.finalize(input);
    if (outcome.result) await saveResults();
    await saveAssignments();
    await flushAudit();
    return outcome;
  }

  /**
   * Reconcile exactly one failed task's assignment against the durable row.
   *
   * The in-memory map is only a cache. A release is successful only when the exact persisted row is
   * missing or no longer active after the write. If persistence or the verification read fails, memory
   * is restored to the last durable active row so capacity cannot appear free in this process.
   */
  async function reconcileRelease({ assignmentId, taskId, reason = null } = {}) {
    await hydrate();
    const id = String(assignmentId || "").trim().slice(0, 80);
    const ownerTaskId = String(taskId || "").trim().slice(0, 300);
    const boundedReason = reason ? String(reason).trim().slice(0, 200) : null;
    if (!id || !ownerTaskId) {
      return { ok: false, durable: false, code: "assignment_release_binding_required", assignmentId: id || null };
    }
    if (typeof repository.getAssignment !== "function") {
      return { ok: false, durable: false, code: "assignment_lookup_unsupported", assignmentId: id };
    }

    let persisted;
    try {
      persisted = await repository.getAssignment(id);
    } catch (error) {
      return { ok: false, durable: false, code: "assignment_read_failed", assignmentId: id, error: String(error?.message || error).slice(0, 120) };
    }
    if (persisted && String(persisted.taskId) !== ownerTaskId) {
      return { ok: false, durable: true, code: "assignment_ownership_mismatch", assignmentId: id };
    }
    if (!persisted) {
      const current = engine.assignments().find(item => item.id === id);
      if (current && current.state === "active") {
        engine.syncAssignment({ ...current, state: "released", releasedAt: now(), reason: boundedReason });
      }
      return { ok: true, durable: true, reconciled: true, missing: true, state: "missing", assignmentId: id };
    }
    if (persisted.state !== "active") {
      engine.syncAssignment(persisted);
      return { ok: true, durable: true, reconciled: true, state: persisted.state, assignmentId: id, assignment: persisted };
    }

    const next = { ...persisted, state: "released", releasedAt: now(), reason: boundedReason };
    // Deliberately mutate the cache first so a persistence failure exercises the same rollback path as
    // a stale in-memory release. The durable re-read below decides success, not this mutation.
    engine.syncAssignment(next);
    let saveError = null;
    try {
      await repository.saveAssignment(next);
    } catch (error) {
      saveError = error;
    }

    let verified;
    try {
      verified = await repository.getAssignment(id);
    } catch (error) {
      // Never leave the cache claiming a slot is free when the durable outcome is unreadable.
      engine.syncAssignment(persisted);
      return { ok: false, durable: false, code: "assignment_verify_failed", assignmentId: id, error: String(error?.message || error).slice(0, 120) };
    }
    if (!verified) {
      return { ok: true, durable: true, reconciled: true, missing: true, state: "missing", assignmentId: id };
    }
    if (verified.state === "active") {
      engine.syncAssignment(verified);
      return {
        ok: false,
        durable: true,
        code: saveError ? "assignment_release_persist_failed" : "assignment_release_not_durable",
        assignmentId: id,
        state: verified.state,
        error: saveError ? String(saveError.message || saveError).slice(0, 120) : null
      };
    }
    engine.syncAssignment(verified);
    return { ok: true, durable: true, reconciled: true, state: verified.state, assignmentId: id, assignment: verified };
  }

  /** Owner approval is a separate act from verification and is stored separately. */
  async function approve({ resultId, state = "approved", by = "owner" } = {}) {
    await hydrate();
    return repository.setApproval({ resultId, state, by });
  }

  return Object.freeze({
    hydrate,
    registerAdapter,
    registerAgent,
    replaceAgent,
    removeAgent,
    healthCheck,
    assign,
    release,
    reconcileRelease,
    retry,
    handoff,
    finalize,
    approve,
    agents: options => engine.agents(options),
    agent: id => engine.agent(id),
    assignments: () => engine.assignments(),
    results: () => engine.results(),
    history: () => engine.history(),
    summarize: () => engine.summarize(),
    recommendConcurrency: options => engine.recommendConcurrency(options),
    repository: () => ({ adapter: repository.adapter, durable: repository.durable === true })
  });
}
