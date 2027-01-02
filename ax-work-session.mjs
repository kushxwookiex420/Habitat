/**
 * Durable working sessions for Ax/Nexus/ChatGPT continuity.
 *
 * A session is the shared memory of one piece of work: checkpoints (append-only), decisions
 * (append-only, a correction links to what it supersedes) and facts (verified or explicitly assumed).
 * Nothing is overwritten, so an earlier decision can always be found and attributed.
 *
 * This does NOT inject messages into the owner's native ChatGPT conversation. It gives a returning
 * ChatGPT Action or API assistant one place to read the current state.
 */
import { randomUUID } from "node:crypto";

const ACTOR = /^(owner|ax|nexus|chatgpt|supervisor|system)(:[A-Za-z0-9_.-]{1,40})?$/;
const MAX_TEXT = 4000;

function requireActor(actor) {
  const value = String(actor || "").trim();
  if (!ACTOR.test(value)) return null;
  return value;
}

function text(value, max = MAX_TEXT) {
  if (value === undefined || value === null) return null;
  return String(value).trim().slice(0, max);
}

function list(value, max = 40) {
  if (!Array.isArray(value)) return [];
  return value.map(item => text(item, 500)).filter(Boolean).slice(0, max);
}

export function createWorkSession({ repository, now = () => Date.now(), iso = () => new Date(now()).toISOString() } = {}) {
  function storage() {
    return repository ? null : { ok: false, status: 503, code: "cockpit_storage_unavailable" };
  }

  async function ensure({ sessionId = null, title = null, project = "habitat", actor }) {
    const unavailable = storage();
    if (unavailable) return unavailable;
    const by = requireActor(actor);
    if (!by) return { ok: false, status: 400, code: "session_actor_invalid" };
    if (sessionId) {
      const existing = await repository.getSession(sessionId);
      if (!existing) return { ok: false, status: 404, code: "session_unknown" };
      return { ok: true, session: existing, created: false };
    }
    const at = iso();
    const row = {
      id: "sess_" + randomUUID(),
      title: text(title, 160) || "Working session",
      project: text(project, 80) || "habitat",
      status: "active",
      createdBy: by,
      createdAt: at,
      updatedAt: at
    };
    await repository.saveSession(row);
    return { ok: true, session: row, created: true };
  }

  async function checkpoint({
    sessionId,
    actor,
    kind = "manual",
    status = "active",
    summary,
    project = null,
    priorities = [],
    activeTasks = [],
    blockers = [],
    pendingApprovals = [],
    verifiedFacts = [],
    assumptions = [],
    decisions = [],
    recentCommunications = [],
    lastSyncAt = null
  }) {
    const unavailable = storage();
    if (unavailable) return unavailable;
    const by = requireActor(actor);
    if (!by) return { ok: false, status: 400, code: "session_actor_invalid" };
    if (!["manual", "automatic", "milestone"].includes(kind)) return { ok: false, status: 400, code: "session_checkpoint_kind_invalid" };
    const session = await repository.getSession(sessionId);
    if (!session) return { ok: false, status: 404, code: "session_unknown" };

    const body = {
      summary: text(summary, 2000),
      project: project ? text(project, 80) : session.project,
      priorities: list(priorities),
      activeTasks: list(activeTasks),
      blockers: list(blockers),
      pendingApprovals: list(pendingApprovals),
      verifiedFacts: list(verifiedFacts),
      assumptions: list(assumptions),
      decisions: list(decisions),
      recentCommunications: list(recentCommunications),
      lastSyncAt: lastSyncAt ? String(lastSyncAt) : iso()
    };
    if (!body.summary && !body.activeTasks.length && !body.decisions.length && !body.verifiedFacts.length) {
      return { ok: false, status: 400, code: "session_checkpoint_empty" };
    }

    const at = iso();
    const sequence = await repository.nextCheckpointSequence(sessionId);
    const row = { id: "ckp_" + randomUUID(), sessionId, sequence, kind, actor: by, summary: body, createdAt: at };
    await repository.addCheckpoint(row);
    await repository.touchSession(sessionId, at, status);
    return { ok: true, checkpoint: row };
  }

  /**
   * Milestone checkpoint with a floor between automatic ones, so a chatty loop cannot flood history.
   * A manual checkpoint always goes through.
   */
  async function autoCheckpoint({ sessionId, actor = "system:auto", milestone = null, minIntervalMs = 15 * 60 * 1000, carry = {} }) {
    const unavailable = storage();
    if (unavailable) return unavailable;
    const by = requireActor(actor);
    if (!by) return { ok: false, status: 400, code: "session_actor_invalid" };
    const recent = await repository.listCheckpoints({ sessionId, limit: 1 });
    const latest = recent[0] || null;
    if (latest && latest.kind !== "manual" && now() - Date.parse(latest.createdAt) < minIntervalMs) {
      return { ok: true, skipped: true, reason: "session_checkpoint_recent", latest };
    }
    const base = latest?.summary || {};
    return checkpoint({
      sessionId,
      actor: by,
      kind: "automatic",
      summary: milestone ? String(milestone).slice(0, 2000) : base.summary,
      priorities: carry.priorities || base.priorities || [],
      activeTasks: carry.activeTasks || base.activeTasks || [],
      blockers: carry.blockers || base.blockers || [],
      pendingApprovals: carry.pendingApprovals || base.pendingApprovals || [],
      verifiedFacts: carry.verifiedFacts || base.verifiedFacts || [],
      assumptions: carry.assumptions || base.assumptions || [],
      decisions: carry.decisions || base.decisions || [],
      recentCommunications: carry.recentCommunications || base.recentCommunications || [],
      lastSyncAt: iso()
    });
  }

  async function latest({ sessionId }) {
    const unavailable = storage();
    if (unavailable) return unavailable;
    const session = await repository.getSession(sessionId);
    if (!session) return { ok: false, status: 404, code: "session_unknown" };
    const [checkpoints, decisions, facts] = await Promise.all([
      repository.listCheckpoints({ sessionId, limit: 200 }),
      repository.listDecisions({ sessionId, limit: 200 }),
      repository.listFacts({ sessionId, limit: 200 })
    ]);
    const current = checkpoints[0] || null;
    const summary = current?.summary || {};
    return {
      ok: true,
      session,
      sessionId,
      current: current ? { id: current.id, sequence: current.sequence, kind: current.kind, actor: current.actor, createdAt: current.createdAt } : null,
      context: {
        summary: summary.summary || null,
        project: summary.project || session.project,
        priorities: summary.priorities || [],
        activeTasks: summary.activeTasks || [],
        blockers: summary.blockers || [],
        pendingApprovals: summary.pendingApprovals || [],
        verifiedFacts: facts.filter(item => item.verified).map(item => item.statement).slice(0, 40),
        assumptions: facts.filter(item => !item.verified).map(item => item.statement).slice(0, 40),
        decisions: decisions.map(item => ({ id: item.id, decision: item.decision, rationale: item.rationale, actor: item.actor, supersedes: item.supersedes, createdAt: item.createdAt })).slice(0, 40),
        recentCommunications: summary.recentCommunications || [],
        lastSyncAt: summary.lastSyncAt || session.updatedAt,
        checkpoints: checkpoints.length
      },
      facts: facts.length,
      decisions: decisions.length
    };
  }

  async function history({ sessionId, limit = 100 }) {
    const unavailable = storage();
    if (unavailable) return unavailable;
    const session = await repository.getSession(sessionId);
    if (!session) return { ok: false, status: 404, code: "session_unknown" };
    const [checkpoints, decisions, facts] = await Promise.all([
      repository.listCheckpoints({ sessionId, limit }),
      repository.listDecisions({ sessionId, limit }),
      repository.listFacts({ sessionId, limit })
    ]);
    return {
      ok: true,
      session,
      checkpoints: checkpoints.slice().reverse(),
      decisions,
      facts,
      note: "Append-only: corrections and supersessions are new rows. Nothing here was overwritten."
    };
  }

  async function addDecision({ sessionId, actor, decision, rationale = null, supersedes = null }) {
    const unavailable = storage();
    if (unavailable) return unavailable;
    const by = requireActor(actor);
    if (!by) return { ok: false, status: 400, code: "session_actor_invalid" };
    const statement = text(decision, 1000);
    if (!statement) return { ok: false, status: 400, code: "session_decision_required" };
    const session = await repository.getSession(sessionId);
    if (!session) return { ok: false, status: 404, code: "session_unknown" };
    const row = { id: "dec_" + randomUUID(), sessionId, decision: statement, rationale: text(rationale, 2000), actor: by, supersedes: supersedes ? String(supersedes) : null, createdAt: iso() };
    await repository.addDecision(row);
    await repository.touchSession(sessionId, row.createdAt);
    return { ok: true, decision: row };
  }

  async function addFact({ sessionId, actor, statement, verified = false, source = null }) {
    const unavailable = storage();
    if (unavailable) return unavailable;
    const by = requireActor(actor);
    if (!by) return { ok: false, status: 400, code: "session_actor_invalid" };
    const body = text(statement, 1000);
    if (!body) return { ok: false, status: 400, code: "session_fact_required" };
    if (verified && !text(source, 500)) return { ok: false, status: 400, code: "session_fact_source_required" };
    const session = await repository.getSession(sessionId);
    if (!session) return { ok: false, status: 404, code: "session_unknown" };
    const row = { id: "fact_" + randomUUID(), sessionId, statement: body, verified: Boolean(verified), source: text(source, 500), actor: by, createdAt: iso() };
    await repository.addFact(row);
    await repository.touchSession(sessionId, row.createdAt);
    return { ok: true, fact: row };
  }

  return Object.freeze({ ensure, checkpoint, autoCheckpoint, latest, history, addDecision, addFact });
}
