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
    if (outcome.ok) await saveAgents();
    await flushAudit();
    return outcome;
  }

  async function replaceAgent(id, patch) {
    await hydrate();
    const outcome = engine.replaceAgent(id, patch);
    if (outcome.ok) await saveAgents();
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

  /**
   * Reconcile one task-owned release against the durable row. The in-memory engine may already
   * have transitioned the assignment when a database write failed, so retries must persist that
   * exact non-active record rather than treating an in-memory "not active" response as proof.
   */
  async function reconcileRelease({ assignmentId, taskId, reason = "mission_reconciliation" } = {}) {
    await hydrate();
    const id = String(assignmentId || "").trim();
    const ownerTaskId = String(taskId || "").trim();
    if (!id || !ownerTaskId) return { ok: false, code: "assignment_reconciliation_input_invalid" };

    let durable = await repository.getAssignment(id);
    let current = engine.assignments().find(item => item.id === id) || null;
    if (!durable) {
      if (current && current.taskId !== ownerTaskId) {
        return { ok: false, code: "assignment_ownership_mismatch", assignmentId: id, ownerTaskId: current.taskId };
      }
      // A missing durable row owns no persisted capacity. Still clear a matching in-memory slot
      // so this process cannot remain artificially at capacity until restart.
      if (current?.state === "active") {
        engine.release({ assignmentId: id, state: "released", reason: String(reason).slice(0, 120) });
        try { await flushAudit(); } catch {}
      }
      return { ok: true, durableVerified: true, assignmentId: id, state: "missing" };
    }
    if (durable.taskId !== ownerTaskId) {
      return { ok: false, code: "assignment_ownership_mismatch", assignmentId: id, ownerTaskId: durable.taskId };
    }
    if (durable.state !== "active") {
      if (!current || current.state !== durable.state) {
        await hydrate({ force: true });
        current = engine.assignments().find(item => item.id === id) || null;
      }
      return { ok: true, durableVerified: true, assignmentId: id, state: durable.state };
    }

    if (!current || current.taskId !== ownerTaskId) {
      return { ok: false, code: current ? "assignment_ownership_mismatch" : "assignment_not_loaded", assignmentId: id };
    }

    if (current.state === "active") {
      const outcome = engine.release({ assignmentId: id, state: "released", reason: String(reason).slice(0, 120) });
      if (!outcome.ok && outcome.code !== "assignment_not_active") {
        return { ok: false, code: outcome.code || "assignment_release_failed", assignmentId: id };
      }
      current = engine.assignments().find(item => item.id === id) || current;
    }
    if (current.state === "active") {
      return { ok: false, code: "assignment_still_active_in_memory", assignmentId: id };
    }

    // Always write the exact record after a durable-active read, even if memory already says
    // released from a previous failed save. This is the essential retry path.
    await repository.saveAssignment(current);
    durable = await repository.getAssignment(id);
    if (durable && durable.taskId !== ownerTaskId) {
      return { ok: false, code: "assignment_ownership_mismatch", assignmentId: id, ownerTaskId: durable.taskId };
    }
    if (durable?.state === "active") {
      return { ok: false, code: "assignment_release_not_durable", assignmentId: id };
    }
    let auditPersisted = true;
    try { await flushAudit(); } catch { auditPersisted = false; }
    return { ok: true, durableVerified: true, auditPersisted, assignmentId: id, state: durable?.state || "missing" };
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
