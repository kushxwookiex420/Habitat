import { createHash } from "node:crypto";
import { criterionStatements } from "./ax-mission-plan.mjs";
import { validateApprovalIdentifier, validateApprovalIdentitySet } from "./ax-approval-lifecycle.mjs";
import { approvalBinding, approvalSigningFields, classifyAction, executionGate, paramsFingerprint } from "./ax-mission-policy.mjs";
import { executionRefusal } from "./ax-execution-controls.mjs";
import { ACTIVE_MISSION_STATES, MISSION_STATUSES, isActiveMissionStatus, isCanonicalMissionStatus } from "./ax-mission-transition-policy.mjs";
export { MISSION_STATUSES };

/**
 * Mission Execution Engine.
 *
 * A mission is a durable aggregate: objectives, requirements, acceptance criteria, risks, approvals,
 * milestones and dependency-aware tasks. Execution delegates each task to the existing workforce —
 * assignment, capacity, conflict detection, independent verification and approval separation are not
 * reimplemented here. This module contributes the mission lifecycle and nothing else.
 *
 * Three rules are enforced in code:
 *  - a task is `completed` only when the workforce recorded an independent `verified` result;
 *  - a mission with an unresolved approval never reports `completed`, whatever the tasks say;
 *  - a mission's acceptance criteria must all be covered by verified tasks, or the mission is
 *    `verification_failed` with the gaps listed.
 *
 * Nothing here calls a model. Planning is deterministic from the specification, so a plan is
 * reviewable and free; re-planning the same specification yields the same mission id.
 */

export const TASK_STATUSES = Object.freeze(["pending", "running", "completed", "failed", "blocked"]);
// Tracks the last status known to be durable on a loaded mission record without polluting JSON.
const PERSISTED_STATUS = Symbol("missionPersistedStatus");
function trackLoaded(mission) {
  if (mission && typeof mission === "object") {
    Object.defineProperty(mission, PERSISTED_STATUS, { value: mission.status, writable: true, enumerable: false, configurable: true });
  }
  return mission;
}

function approvalOperationRef(missionId, nonce) {
  return "ap_" + createHash("sha256").update([String(missionId || ""), String(nonce || "")].join("|")).digest("hex").slice(0, 32);
}

const APPROVAL_SIGNALS = Object.freeze([
  { re: /\b(deploy|deployment|release|production)\b/i, reason: "Deployment or production change" },
  { re: /\b(publish|post|upload|send|email)\b/i, reason: "Publishing or outbound communication" },
  { re: /\b(purchase|buy|spend|payment|invoice|charge|subscription)\b/i, reason: "Spending money" },
  { re: /\b(delete|drop|truncate|rotate|credential|secret|password)\b/i, reason: "Destructive or credential change" },
  { re: /\b(merge|main branch|main-branch)\b/i, reason: "Merging to the protected branch" }
]);

function clean(value, max = 300) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function stopReason(signal, deadlineMs) {
  if (signal?.aborted) return "advance_aborted";
  if (deadlineMs !== null && deadlineMs !== undefined && deadlineMs !== "") {
    const deadline = Number(deadlineMs);
    if (Number.isFinite(deadline) && Date.now() >= deadline) return "deadline_exceeded";
  }
  return null;
}

export function missionIdFor({ project = "habitat", objective = "", idempotencyKey = null } = {}) {
  const material = idempotencyKey ? String(idempotencyKey) : String(project) + "\u0000" + clean(objective, 2000);
  return "msn_" + createHash("sha256").update(material).digest("hex").slice(0, 24);
}

/** The exact id `intake` will use, so a durable task can name the mission before it exists. */
export function missionIdForSpec(spec = {}, idempotencyKey = null) {
  const project = clean(spec.project, 64).toLowerCase() || "habitat";
  return missionIdFor({ project, objective: clean(spec.objective, 2000), idempotencyKey });
}

// A constraint that forbids an action ("no deploy", "never publish", "without spending") is a boundary,
// not a request. The first staging mission parked at approval_required because its own "no deploy" and
// "no spend" constraints were read as approvals to grant. Ignore an occurrence that directly follows a
// negation in the same clause; one plain occurrence anywhere still raises the gate, so this cannot hide
// a real request for a consequential action.
const NEGATION_BEFORE_SIGNAL = /\b(no|not|never|without|avoid|avoiding|forbid|forbids|forbidden|prohibit|prohibits|prohibited|non)[\s-]*$/i;

function negatedAt(text, index) {
  const window = String(text).slice(Math.max(0, index - 40), index);
  const clause = window.split(/[.;:,()[\]{}]/).pop();
  return NEGATION_BEFORE_SIGNAL.test(clause);
}

export function detectApprovals({ text = "" } = {}) {
  const source = String(text ?? "");
  const found = [];
  for (const signal of APPROVAL_SIGNALS) {
    const flags = signal.re.flags.includes("g") ? signal.re.flags : signal.re.flags + "g";
    const matcher = new RegExp(signal.re.source, flags);
    let raised = false;
    let match;
    while ((match = matcher.exec(source)) !== null) {
      if (!negatedAt(source, match.index)) {
        raised = true;
        break;
      }
      // A zero-length match would not advance lastIndex; keep the loop finite.
      if (matcher.lastIndex <= match.index) matcher.lastIndex = match.index + 1;
    }
    if (raised && !found.some(item => item.reason === signal.reason)) {
      found.push({ reason: signal.reason, status: "pending", decidedAt: null, decidedBy: null });
    }
  }
  return found;
}

function detectCycle(tasks) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const state = new Map();
  const visit = (id, trail) => {
    if (state.get(id) === "done") return null;
    if (state.get(id) === "visiting") return trail.concat(id);
    state.set(id, "visiting");
    for (const dependency of byId.get(id)?.dependsOn || []) {
      const cycle = visit(dependency, trail.concat(id));
      if (cycle) return cycle;
    }
    state.set(id, "done");
    return null;
  };
  for (const task of tasks) {
    const cycle = visit(task.id, []);
    if (cycle) return cycle;
  }
  return null;
}

/**
 * Build and validate a plan. Explicit tasks are respected; otherwise a two-stage plan is derived:
 * assess the requirements, then implement and prove them.
 */
export function buildMissionPlan({ objective, acceptanceCriteria, tasks = null, canExecute = () => false } = {}) {
  const criteria = criterionStatements(acceptanceCriteria);
  if (criteria.length === 0) return { ok: false, code: "acceptance_criteria_required" };
  if (!clean(objective)) return { ok: false, code: "objective_required" };

  const normalized = [];
  // The default plan names only capabilities this engine can actually execute: the agent must exist
  // and its adapter must be mounted. Prefer the read-only engineering worker; a deployment whose only
  // executor is a code worker keeps the original capability, so a default plan never becomes
  // unexecutable just because it was written for one workforce shape.
  const engineering = canExecute("engineering");
  const testing = canExecute("testing");
  const defaultCapability = engineering ? "engineering" : "coding";
  if (Array.isArray(tasks) && tasks.length > 0) {
    for (const [index, raw] of tasks.entries()) {
      if (!raw || typeof raw !== "object") return { ok: false, code: "task_not_object", index };
      const id = clean(raw.id, 60) || "t" + (index + 1);
      if (normalized.some(task => task.id === id)) return { ok: false, code: "duplicate_task_id", id };
      const requires = list(raw.requires).map(item => clean(item, 32)).filter(Boolean);
      normalized.push({
        id,
        title: clean(raw.title, 160) || id,
        requires: requires.length ? requires : [defaultCapability],
        dependsOn: list(raw.dependsOn).map(item => clean(item, 60)).filter(Boolean),
        criteria: list(raw.criteria).map(Number).filter(value => Number.isInteger(value) && value >= 0 && value < criteria.length),
        approvalRequired: raw.approvalRequired === true,
        // An external task is closed only by a verified outcome from another durable lane. The engine
        // never assigns it to an agent, so a scheduler tick cannot execute work that already happened.
        external: raw.external === true,
        // The authorization an owner signs must survive planning: dropping these would silently bind every
        // approval to a null target and a null parameter set.
        action: clean(raw.action, 200) || null,
        target: raw.target === undefined || raw.target === null ? null : clean(raw.target, 300) || null,
        params: raw.params && typeof raw.params === "object" ? raw.params : null
      });
    }
    for (const task of normalized) {
      for (const dependency of task.dependsOn) {
        if (!normalized.some(candidate => candidate.id === dependency)) return { ok: false, code: "unknown_dependency", task: task.id, dependency };
      }
    }
    const cycle = detectCycle(normalized);
    if (cycle) return { ok: false, code: "dependency_cycle", path: cycle };
  } else {
    const tail = criteria.map((_, index) => index).slice(1);
    normalized.push(
      {
        id: "t1",
        title: engineering ? "Analyse the repository tests tree" : "Assess the requirements and collect evidence",
        requires: [defaultCapability],
        dependsOn: [],
        criteria: [0],
        approvalRequired: false
      },
      {
        id: "t2",
        title: engineering && testing ? "Run the allowlisted test file tests/ax-priority-policy.test.mjs" : "Implement and test the deliverable",
        requires: engineering && testing ? ["testing"] : (defaultCapability === "coding" ? ["coding", "tests"] : [defaultCapability]),
        dependsOn: ["t1"],
        criteria: tail,
        approvalRequired: false
      }
    );
  }

  const covered = new Set(normalized.flatMap(task => task.criteria));
  const uncovered = criteria.map((statement, index) => ({ index, statement })).filter(item => !covered.has(item.index));
  if (uncovered.length > 0) return { ok: false, code: "criteria_unassigned", uncovered };

  // Milestones are dependency waves: everything with no unmet dependency is one milestone.
  const waves = [];
  const done = new Set();
  let remaining = normalized.slice();
  while (remaining.length) {
    const ready = remaining.filter(task => task.dependsOn.every(dependency => done.has(dependency)));
    if (ready.length === 0) return { ok: false, code: "dependency_cycle" };
    waves.push(ready.map(task => task.id));
    for (const task of ready) done.add(task.id);
    remaining = remaining.filter(task => !ready.includes(task));
  }

  return {
    ok: true,
    criteria,
    tasks: normalized.map(task => ({
      ...task,
      status: "pending",
      attempts: 0,
      assignmentId: null,
      agentId: null,
      verifierAgentId: null,
      evidence: [],
      verificationEvidence: [],
      tests: { ran: 0, passed: 0, failed: 0 },
      error: null
    })),
    milestones: waves.map((taskIds, index) => ({ id: "m" + (index + 1), title: "Milestone " + (index + 1), tasks: taskIds }))
  };
}

/** Workforce task ids allow letters, digits, dot, underscore and dash — not a colon. */
export function missionTaskKey(missionId, taskId) {
  return String(missionId) + "." + String(taskId);
}

function acceptanceGaps(mission) {
  const gaps = [];
  for (const [index, criterion] of (mission.acceptanceCriteria || []).entries()) {
    const covering = (mission.tasks || []).filter(task => task.criteria?.includes(index) && task.status === "completed");
    if (covering.length === 0) {
      gaps.push({ criterion: index, statement: criterion.statement, code: "not_covered" });
      continue;
    }
    if (!covering.some(task => task.tests.failed === 0 && task.evidence.length > 0)) {
      gaps.push({ criterion: index, statement: criterion.statement, code: "no_passing_evidence" });
    }
  }
  return gaps;
}

/**
 * Choose a verifier that this engine can actually execute.
 *
 * A configured `verifierAgentId` is the deployment's preference, but a preference whose adapter is not
 * in the mission executor map cannot verify anything: looking the executor up by that agent's adapter
 * returned undefined, and every mission with such a preference failed `verification_unavailable` after
 * the work had already been done. A mounted agent with the verification capability is used instead, and
 * when none is mounted the caller gets null (a refusal), never a silent no-op.
 */
export function selectVerifier({ workforce, executors = {}, verifierAgentId = null, exclude = null } = {}) {
  const executable = new Set(Object.keys(executors || {}));
  const mountedVerification = (id) => {
    const agent = workforce?.agent?.(id);
    return agent && executable.has(agent.adapterId) && (agent.capabilities || []).includes("verification") ? agent : null;
  };
  if (verifierAgentId && verifierAgentId !== exclude && mountedVerification(verifierAgentId)) return verifierAgentId;
  const candidates = typeof workforce?.agents === "function" ? workforce.agents({ capability: "verification" }) : [];
  return candidates.filter((agent) => agent.id !== exclude && executable.has(agent.adapterId))[0]?.id || null;
}

export function createMissionEngine({
  store,
  workforce,
  executors = {},
  verifierAgentId = null,
  ownerVerifier = null,
  // Revocation proof. The HTTP route verifies an owner device before it reaches this engine; the engine
  // re-verifies the same proof at the durable boundary, so no other caller of this service object can
  // revoke a grant with a `by` string alone. Missing configuration refuses; it never trusts the caller.
  verifyOwnerDevice = null,
  ownerDeviceIds = [],
  // Optional durable lease layer (workforce v1). When attached, no task executes without an exclusive,\n  // non-expired lease and a fresh entry in the at-most-once execution ledger. When absent the engine
  // behaves exactly as before: an in-memory assignment with no durable ownership claim.
  leases = null,
  // Mission 079: the authoritative execution-control plane, composed once at the server root. It is
  // never defaulted here: a missing plane refuses, exactly like an unreadable one.
  controls = null,
  maxAttempts = 2,
  maxTasksPerRun = 2,
  // Lease continuity. The workforce default is a 60s lease; renewing every 20s leaves two whole
  // renewal windows of slack while staying well inside the TTL. Tests can inject a scheduler and a
  // shorter clock, but production never needs to wait for a full TTL to prove ownership survives.
  leaseTtlMs = 60_000,
  leaseRenewIntervalMs = 20_000,
  leaseScheduler = null,
  now = () => new Date().toISOString(),
  log = console
} = {}) {
  if (!store || typeof store.save !== "function") throw new Error("A mission engine needs a mission store.");
  if (!workforce || typeof workforce.assign !== "function") throw new Error("A mission engine needs the workforce.");

  const events = [];
  const continuityTtlMs = Math.max(5_000, Math.min(30 * 60_000, Number(leaseTtlMs) || 60_000));
  const continuityIntervalMs = Math.max(250, Math.min(continuityTtlMs - 1_000, Number(leaseRenewIntervalMs) || 20_000));
  const timerApi = leaseScheduler || { setInterval, clearInterval };
  const activeLeaseKeepers = new Set();

  /**
   * Mission 079: the engine does not infer permission. Every entry point asks the same plane the server
   * composed; only an affirmative, readable `running` snapshot permits new work.
   */
  async function controlRefusal() {
    const refusal = await executionRefusal(controls);
    return refusal ? { code: String(refusal.code || "control_unavailable"), state: refusal.state ?? null, error: refusal.error || null } : null;
  }

  /** One refusal shape for the rechecks, so a caller can tell a control refusal from a task failure. */
  function refusalResult(refusal, extra = {}) {
    return {
      ok: false,
      refused: true,
      blocked: true,
      code: refusal.code,
      controlState: refusal.state ?? null,
      error: refusal.error ?? null,
      ...extra
    };
  }

  /** A lease lost while work is running is never silently retried. It is recorded for reconciliation. */
  function markLeaseLost(task, loss, phase) {
    task.leaseLost = {
      leaseId: loss.leaseId || task.leaseId || null,
      workerId: loss.workerId || task.workerId || null,
      code: clean(loss.code || "lease_lost", 80),
      phase: clean(phase, 40),
      at: now()
    };
    task.evidence = [...new Set([...(task.evidence || []), "lease-lost:" + task.leaseLost.code + "@" + task.leaseLost.phase])].slice(0, 50);
  }

  /**
   * One keeper per task attempt. It renews with the exact lease id and worker id, never starts a second
   * renewal while one is in flight, is halted synchronously before release, and has no timer once the
   * terminal release begins. A renewal refusal is terminal for this owner: the cooperative signal is
   * aborted, and the engine must not finalize or verify under a lease it can no longer prove.
   */
  function startLeaseKeeper({ lease, workerId, externalSignal = null }) {
    const leaseId = lease.leaseId;
    const controller = new AbortController();
    let halted = false;
    let lost = null;
    let inFlight = null;
    let timer = null;
    let renewals = 0;
    const abortFromExternal = () => {
      if (!controller.signal.aborted) controller.abort(externalSignal?.reason || "mission_aborted");
    };
    if (externalSignal) {
      if (externalSignal.aborted) abortFromExternal();
      else externalSignal.addEventListener("abort", abortFromExternal, { once: true });
    }
    function halt(reason = "lease_renewal_stopped") {
      if (halted) return;
      halted = true;
      if (timer !== null) {
        timerApi.clearInterval(timer);
        timer = null;
      }
      if (!controller.signal.aborted) controller.abort(reason);
    }
    async function tryRenew() {
      if (halted) return lost || { ok: false, code: "lease_renewal_stopped" };
      if (lost) return lost;
      if (inFlight) return inFlight;
      const run = (async () => {
        let result;
        try {
          result = await leases.renew({ leaseId, workerId, ttlMs: continuityTtlMs });
        } catch (error) {
          result = { ok: false, code: "lease_renewal_failed", error: String(error?.message || error).slice(0, 160) };
        }
        if (result?.ok === true) {
          renewals += 1;
          return result;
        }
        lost = {
          ok: false,
          code: clean(result?.code || "lease_renewal_failed", 80),
          leaseId,
          workerId,
          error: result?.error || null
        };
        halt(lost.code);
        return lost;
      })();
      inFlight = run;
      try {
        return await run;
      } finally {
        if (inFlight === run) inFlight = null;
      }
    }
    timer = timerApi.setInterval(() => { void tryRenew(); }, continuityIntervalMs);
    timer?.unref?.();
    const keeper = {
      leaseId,
      workerId,
      signal: controller.signal,
      renewals: () => renewals,
      lost: () => lost,
      halted: () => halted,
      halt: () => halt("engine_shutdown"),
      async ensure() {
        if (inFlight) await inFlight.catch(() => null);
        if (lost) return lost;
        if (halted) return { ok: false, code: "lease_renewal_stopped", leaseId, workerId };
        return tryRenew();
      },
      async release({ state, reason }) {
        halt("lease_terminal");
        if (inFlight) await inFlight.catch(() => null);
        if (lost) return lost;
        try {
          return await leases.release({ leaseId, workerId, state, reason });
        } catch (error) {
          return { ok: false, code: "lease_release_failed", error: String(error?.message || error).slice(0, 160) };
        }
      }
    };
    activeLeaseKeepers.add(keeper);
    return keeper;
  }

  async function emit(missionId, type, payload = {}) {
    const event = { missionId, type, at: now(), ...payload };
    events.push(event);
    if (typeof store.appendEvent !== "function") {
      return { ok: false, durable: false, code: "mission_event_store_unavailable" };
    }
    try {
      const result = await store.appendEvent(missionId, type, payload);
      if (result?.ok === false) {
        return { ok: false, durable: false, code: clean(result.code, 80) || "mission_event_append_failed" };
      }
      return { ok: true, durable: true, code: null };
    } catch (error) {
      log.error?.("MISSION_EVENT_FAILED", String(error?.message || error));
      return { ok: false, durable: false, code: "mission_event_append_failed" };
    }
  }

  /**
   * Mission 191: every engine persistence goes through one helper. A metadata write uses the
   * repository's status-preserving save. Any status change uses the explicit transition operation
   * with the canonical policy and exact compare-and-swap. A transition to completed always carries
   * the required mission.completed event so the database trigger can commit both atomically.
   */
  async function persist(mission, options = {}) {
    const settings = options && typeof options === "object" ? options : {};
    const priorStatus = mission[PERSISTED_STATUS] !== undefined
      ? mission[PERSISTED_STATUS]
      : (settings.priorStatus === undefined ? mission.status : settings.priorStatus);
    const statusChanged = priorStatus !== mission.status;
    let result;
    try {
      if (statusChanged) {
        if (typeof store.transition !== "function") {
          return { ok: false, code: "mission_transition_unavailable" };
        }
        let event = settings.event || null;
        let extraEvent = settings.extraEvent || null;
        if (mission.status === "completed" &&
            (!event || event.type !== "mission.completed") &&
            (!extraEvent || extraEvent.type !== "mission.completed")) {
          event = { type: "mission.completed", payload: { tasks: (mission.tasks || []).length } };
        }
        const evidence = settings.evidence && typeof settings.evidence === "object" && !Array.isArray(settings.evidence)
          ? settings.evidence
          : { tasks: (mission.tasks || []).length, from: priorStatus, to: mission.status };
        result = await store.transition(mission, mission.version, {
          type: settings.type || "execute",
          actor: settings.actor || "mission-engine",
          reason: settings.reason || null,
          authority: settings.authority || {},
          evidence,
          event,
          extraEvent
        });
      } else if (settings.event) {
        // A same-status decision still requires durable evidence. The repository writes the
        // metadata update and its owner-approval event in one database statement; if the event
        // fails, the metadata update rolls back and this returns failure rather than success.
        if (typeof store.saveWithEvent !== "function") {
          return { ok: false, code: "mission_metadata_event_unsupported" };
        }
        result = await store.saveWithEvent(mission, mission.version, {
          type: settings.type || "owner_approval",
          actor: settings.actor || "mission-engine",
          reason: settings.reason || null,
          authority: settings.authority || {},
          evidence: settings.evidence || {},
          event: settings.event
        });
      } else {
        result = await store.save(mission, mission.version);
      }
    } catch (error) {
      return { ok: false, code: "mission_save_failed", error: String(error?.message || error).slice(0, 160) };
    }
    if (!result?.ok) return result || { ok: false, code: "mission_save_failed" };
    Object.assign(mission, result.record);
    mission[PERSISTED_STATUS] = mission.status;
    return result;
  }

  async function intake(spec = {}, { submittedBy = "owner", idempotencyKey = null, claim = null } = {}) {
    // A caller that passes a claim requires a store that can create the mission under that claim in
    // one statement. Falling back to an unguarded create would silently reopen the takeover race.
    if (claim && typeof store.createWithClaim !== "function") {
      return { ok: false, code: "acceptance_claim_unsupported" };
    }
    const project = clean(spec.project, 64).toLowerCase() || "habitat";
    const objective = clean(spec.objective, 2000);
    if (!objective) return { ok: false, code: "objective_required" };
    const criteria = criterionStatements(spec.acceptanceCriteria);
    if (criteria.length === 0) return { ok: false, code: "acceptance_criteria_required" };

    // A capability is only usable when an agent claiming it exists and this engine mounts its adapter.
    // A workforce view that cannot enumerate agents answers false, which keeps the historical
    // `coding` default instead of failing the plan.
    const canExecute = (capability) => typeof workforce.agents === "function" &&
      workforce.agents({ capability }).some((agent) => Object.prototype.hasOwnProperty.call(executors || {}, agent.adapterId));
    const plan = buildMissionPlan({ objective, acceptanceCriteria: criteria, tasks: spec.tasks, canExecute });
    if (!plan.ok) return plan;

    const id = missionIdFor({ project, objective, idempotencyKey });
    const at = now();
    const detected = detectApprovals({ text: [objective, ...criteria, ...list(spec.constraints)].join(" ") });
    // One approval per approval-required task, bound to the exact action it authorises. The fingerprint is
    // stored with the record, so an approval cannot be replayed for another mission, task or parameter set.
    // A signal detected in the objective is a mission-scope approval: it gates the mission and is bound to
    // the mission id, but it never authorises a particular task. Only a task-bound approval passes the gate.
    let missionApprovalSeq = 0;
    const approvals = detected.map((item) => {
      if (item.taskId) return item;
      missionApprovalSeq += 1;
      return {
        ...item,
        // Multiple signals in one objective are distinct mission-scope approvals. Give each a
        // unique id so approval diffs and event references cannot collide.
        id: "apr:" + id + ":mission" + (missionApprovalSeq === 1 ? "" : ":" + missionApprovalSeq),
        missionId: id,
        taskId: null,
        scope: "mission",
        fingerprint: approvalBinding({ missionId: id, taskId: "mission", action: "mission:" + objective, target: null, params: null }),
        status: "pending",
        decision: null,
        requestedAt: at,
        expiresAt: new Date(Date.parse(at) + 30 * 60_000).toISOString()
      };
    });
    for (const task of plan.tasks) {
      if (task.approvalRequired !== true) continue;
      if (approvals.some((item) => item.taskId === task.id)) continue;
      const action = clean(task.title, 200) || "task:" + task.id;
      approvals.push({
        id: "apr:" + id + ":" + task.id,
        missionId: id,
        taskId: task.id,
        action,
        target: task.target === undefined ? null : task.target,
        params: task.params === undefined ? null : task.params,
        fingerprint: approvalBinding({ missionId: id, taskId: task.id, action, target: task.target ?? null, params: task.params ?? null }),
        status: "pending",
        decision: null,
        reason: "consequential_action",
        requestedAt: at,
        expiresAt: new Date(Date.parse(at) + 30 * 60_000).toISOString(),
        decidedAt: null,
        decidedBy: null
      });
    }
    const record = {
      id,
      project,
      objective,
      requirements: list(spec.requirements).map(item => clean(item, 400)).filter(Boolean),
      acceptanceCriteria: criteria.map((statement, index) => ({ id: "c" + (index + 1), statement, required: true })),
      constraints: list(spec.constraints).map(item => clean(item, 300)).filter(Boolean),
      risks: list(spec.risks).map(item => clean(item, 300)).filter(Boolean),
      approvals,
      milestones: plan.milestones,
      tasks: plan.tasks,
      status: "planned",
      version: 1,
      submittedBy: clean(submittedBy, 64) || "owner",
      createdAt: at,
      updatedAt: at
    };

    const plannedPayload = { tasks: record.tasks.length, milestones: record.milestones.length, approvals: approvals.length };
    if (typeof store.createIntake === "function") {
      const created = await store.createIntake(record, {
        event: { type: "mission.planned", payload: plannedPayload },
        ...(claim ? { claim } : {}),
        operationId: idempotencyKey ? `intake:${id}:${idempotencyKey}` : `intake:${id}:mission.planned`
      });
      if (created.claimLost) return { ok: false, code: "acceptance_claim_lost" };
      if (created.created) {
        const durablePayload = created.event?.payload || plannedPayload;
        events.push({ missionId: id, type: "mission.planned", at: now(), ...durablePayload });
        return {
          ok: true,
          replay: false,
          missionId: id,
          mission: created.record || record,
          approvals: created.record?.approvals || approvals,
          ...(created.recovered ? { recovered: true } : {})
        };
      }
      if (created.replay && created.record && !created.code) {
        return { ok: true, replay: true, missionId: created.record.id || id, mission: created.record, approvals: created.record.approvals || [] };
      }
      return {
        ok: false,
        code: created.code || "mission_event_not_durable",
        ...(created.uncertain ? { uncertain: true, pending: true, committed: created.committed ?? null, retryable: true, operationId: created.operationId || null } : {}),
        ...(created.committed === true ? { committed: true } : {})
      };
    }
    const created = claim ? await store.createWithClaim(record, claim) : await store.create(record);
    if (created.claimLost) return { ok: false, code: "acceptance_claim_lost" };
    if (!created.created) {
      return { ok: true, replay: true, missionId: created.record?.id || id, mission: created.record, approvals: created.record?.approvals || [] };
    }
    const emitted = await emit(id, "mission.planned", plannedPayload);
    if (!emitted.ok) {
      return {
        ok: false,
        code: "mission_event_not_durable",
        missionId: id,
        committed: true,
        evidenceDurable: false
      };
    }
    return { ok: true, replay: false, missionId: id, mission: record, approvals };
  }

  function agentFor(requires = []) {
    // Only an agent whose adapter this engine can execute may be chosen. Without this filter a stored
    // agent from another lane (plan-only, external CLI) could win the sort and the task would fail later
    // with executor_unavailable — a confusing error for a decision made here.
    const executable = new Set(Object.keys(executors || {}));
    return workforce
      .agents({ capability: requires[0] })
      .filter(agent => executable.has(agent.adapterId))
      .filter(agent => requires.every(capability => agent.capabilities.includes(capability)))
      .filter(agent => !["unavailable", "degraded"].includes(agent.health?.status))
      .filter(agent => agent.availability?.accepting !== false)
      .sort((left, right) => (left.activeAssignments || 0) - (right.activeAssignments || 0) || left.id.localeCompare(right.id))[0] || null;
  }

  function pickVerifier(exclude) {
    return selectVerifier({ workforce, executors, verifierAgentId, exclude });
  }

  /** Reconcile a task whose assignment completed or vanished while the process was gone. */
  async function reconcile(mission) {
    const assignments = await workforce.assignments();
    const results = workforce.results();
    for (const task of mission.tasks) {
      if (task.status !== "running" || !task.assignmentId) continue;
      const assignment = assignments.find(item => item.id === task.assignmentId);
      const taskKey = missionTaskKey(mission.id, task.id);
      // A durable lease outlives the process that took it. If its owner crashed, the outcome of the work
      // is unknown: the task is never silently re-run, it is failed as uncertain. An expired or abandoned
      // lease is recoverable, because the worker provably stopped owning the work before it produced a
      // result. Either way the record says which worker held it and for how long.
      if (leases && task.leaseId) {
        const lease = await leases.lease(task.leaseId);
        if (lease && ["uncertain", "expired", "abandoned"].includes(lease.state)) {
          // The lease is gone. Whether the task can be re-run depends on the ledger, not on the lease: an
          // attempt that started and never reported is an unknown external outcome, and repeating it is
          // exactly the duplicate a crash must not cause. A lease that expired before any attempt started
          // is genuinely recoverable.
          const executions = typeof leases.executionsFor === "function"
            ? await leases.executionsFor({ missionId: mission.id, taskId: taskKey })
            : [];
          const started = executions.some((item) => item.state === "succeeded");
          const unknown = lease.state === "uncertain" || executions.some((item) => item.state === "uncertain") || started;
          if (unknown) {
            task.status = "failed";
            task.error = "outcome_uncertain";
            task.assignmentId = null;
            await emit(mission.id, "task.outcome_uncertain", {
              taskId: task.id, leaseId: lease.leaseId, workerId: lease.workerId,
              reason: started ? "operation_completed_without_result" : "lease_lost_without_outcome"
            });
            continue;
          }
          task.attempts += 1;
          task.assignmentId = null;
          task.leaseId = null;
          task.status = task.attempts > maxAttempts ? "failed" : "pending";
          task.error = task.status === "failed" ? (lease.state === "expired" ? "lease_expired" : "lease_abandoned") : null;
          await emit(mission.id, task.status === "failed" ? "task.failed" : "task.reassigned", {
            taskId: task.id, code: lease.state === "expired" ? "lease_expired" : "lease_abandoned",
            attempts: task.attempts, previousWorkerId: lease.workerId, leaseId: lease.leaseId
          });
          continue;
        }
      }
      const result = results.find(item => item.taskId === taskKey);
      if (result) {
        task.status = result.status === "verified" ? "completed" : "failed";
        task.verifierAgentId = result.verifierAgentId || null;
        task.evidence = result.evidence || [];
        task.verificationEvidence = result.verificationEvidence || [];
        task.tests = result.tests || task.tests;
        task.error = task.status === "failed" ? result.code || result.status : null;
        continue;
      }
      if (!assignment || assignment.state !== "active") {
        task.attempts += 1;
        task.assignmentId = null;
        task.status = task.attempts > maxAttempts ? "failed" : "pending";
        task.error = task.status === "failed" ? "assignment_lost" : null;
        await emit(mission.id, task.status === "failed" ? "task.failed" : "task.requeued", { taskId: task.id, code: "assignment_lost", attempts: task.attempts });
      }
    }
  }

  /**
   * Release exactly the assignment the failed task owns using durable reconciliation. An in-memory
   * `assignment_not_active`/`unknown_assignment` is never proof: the pending marker clears only after
   * the exact persisted row is observed missing or non-active.
   */
  async function releaseAssignment(mission, task, assignmentId, reason) {
    const id = clean(assignmentId, 80);
    if (!task || !id) return { ok: true, skipped: true, assignmentId: id || null };
    const taskKey = missionTaskKey(mission.id, task.id);

    async function markPending(code, detail = null) {
      const bounded = clean(code || "assignment_release_failed", 80);
      task.assignmentReleasePending = { assignmentId: id, code: bounded, at: now() };
      task.evidence = [...new Set([...(task.evidence || []), "release:pending:" + bounded + "@" + id])].slice(0, 50);
      await emit(mission.id, "task.assignment_release_failed", { taskId: task.id, assignmentId: id, code: bounded });
      log.error?.("MISSION_ASSIGNMENT_RELEASE_FAILED", JSON.stringify({ taskId: task.id, assignmentId: id, code: bounded, detail }));
      return { ok: false, code: bounded, assignmentId: id };
    }

    if (typeof workforce.reconcileRelease === "function") {
      let reconciled = null;
      try {
        reconciled = await workforce.reconcileRelease({ assignmentId: id, taskId: taskKey, reason: clean(reason || "task_failed", 200) });
      } catch (error) {
        reconciled = { ok: false, durable: false, code: "release_exception", error: String(error?.message || error).slice(0, 120) };
      }
      if (reconciled?.ok === true && reconciled.durable === true) {
        delete task.assignmentReleasePending;
        return { ok: true, reconciled: true, assignmentId: id, state: reconciled.state || null };
      }
      return markPending(
        reconciled?.code || "assignment_release_failed",
        reconciled?.durable === false ? "durable reconciliation did not complete" : null
      );
    }

    // A durable workforce that cannot reconcile is not allowed to fall back to the cache.
    const repositoryInfo = typeof workforce.repository === "function" ? workforce.repository() : null;
    if (repositoryInfo?.durable === true) {
      return markPending("durable_reconciliation_unavailable");
    }

    // Legacy in-memory workforce used by isolated engine tests: its map is the only state there is.
    const owned = typeof workforce.assignments === "function"
      ? workforce.assignments().find(item => item.id === id)
      : null;
    if (owned && owned.taskId !== taskKey) {
      // A corrupted task pointer must never release another task's live slot.
      return markPending("assignment_ownership_mismatch", owned.taskId);
    }
    if (typeof workforce.release !== "function") return markPending("release_unsupported");
    let released = null;
    try {
      released = await workforce.release({ assignmentId: id, state: "released", reason: clean(reason || "task_failed", 120) });
    } catch (error) {
      released = { ok: false, code: "release_exception", error: String(error?.message || error).slice(0, 120) };
    }
    if (released?.ok || ["assignment_not_active", "unknown_assignment"].includes(released?.code)) {
      delete task.assignmentReleasePending;
      return { ok: true, code: released?.code || null, assignmentId: id };
    }
    return markPending(released?.code || "assignment_release_failed");
  }

  /**
   * Close a task's exact lease through its keeper. A failed release is never treated as success: the
   * durable row is read back, and only a non-active row or another owner's row can settle the attempt.
   * The pending marker is persisted with the mission, so a storage outage cannot lose the cleanup.
   */
  async function releaseLease(mission, task, keeper, state, reason) {
    if (!keeper) return { ok: true, skipped: true };
    let result;
    try {
      result = await keeper.release({ state, reason: clean(reason, 200) || "task_exit" });
    } catch (error) {
      result = { ok: false, code: "lease_release_failed", error: String(error?.message || error).slice(0, 160) };
    }
    activeLeaseKeepers.delete(keeper);
    if (result?.ok === true) {
      delete task.leaseReleasePending;
      return result;
    }
    let current = null;
    let readFailed = false;
    if (typeof leases.lease !== "function") {
      readFailed = true;
    } else {
      try {
        current = await leases.lease(keeper.leaseId);
      } catch (error) {
        readFailed = true;
        result = { ...result, durableReadError: String(error?.message || error).slice(0, 160) };
      }
    }
    if (readFailed) {
      const code = clean(result?.code || "lease_release_read_failed", 80);
      task.leaseReleasePending = {
        leaseId: keeper.leaseId, workerId: keeper.workerId, state, reason: clean(reason, 200) || "task_exit",
        code, at: now()
      };
      task.evidence = [...new Set([...(task.evidence || []), "release:pending:" + code + "@" + keeper.leaseId])].slice(0, 50);
      await emit(mission.id, "task.lease_release_failed", {
        taskId: task.id, leaseId: keeper.leaseId, workerId: keeper.workerId, code
      });
      return { ok: false, code, leaseId: keeper.leaseId };
    }
    if (!current || current.state !== "active") {
      delete task.leaseReleasePending;
      task.evidence = [...new Set([...(task.evidence || []), "lease-reconciled:" + (current?.state || "missing") + "@" + keeper.leaseId])].slice(0, 50);
      return { ok: true, reconciled: true, observed: current?.state || "missing", code: result?.code || null };
    }
    const code = clean(result?.code || "lease_release_failed", 80);
    if (String(current.workerId) !== String(keeper.workerId)) {
      markLeaseLost(task, { ...result, code: "lease_ownership_changed", leaseId: keeper.leaseId, workerId: keeper.workerId }, "release");
      task.leaseReleasePending = {
        leaseId: keeper.leaseId, workerId: keeper.workerId, state, reason: clean(reason, 200) || "task_exit",
        code: "lease_ownership_changed", at: now()
      };
      await emit(mission.id, "task.lease_release_failed", {
        taskId: task.id, leaseId: keeper.leaseId, workerId: keeper.workerId, code: "lease_ownership_changed"
      });
      return { ok: false, code: "lease_ownership_changed", leaseId: keeper.leaseId };
    }
    task.leaseReleasePending = {
      leaseId: keeper.leaseId, workerId: keeper.workerId, state, reason: clean(reason, 200) || "task_exit",
      code, at: now()
    };
    task.evidence = [...new Set([...(task.evidence || []), "release:pending:" + code + "@" + keeper.leaseId])].slice(0, 50);
    await emit(mission.id, "task.lease_release_failed", {
      taskId: task.id, leaseId: keeper.leaseId, workerId: keeper.workerId, code
    });
    log.error?.("MISSION_LEASE_RELEASE_FAILED", JSON.stringify({ taskId: task.id, leaseId: keeper.leaseId, code }));
    return { ok: false, code, leaseId: keeper.leaseId };
  }

  /** Retry persisted release failures before any new work starts. Bounded to each task's own id. */
  async function retryPendingReleases(mission) {
    let attempted = false;
    for (const task of mission.tasks || []) {
      const pending = task.assignmentReleasePending;
      if (!pending?.assignmentId) continue;
      attempted = true;
      const outcome = await releaseAssignment(mission, task, pending.assignmentId, pending.code || "reconciliation_retry");
      if (outcome.ok) {
        await emit(mission.id, "task.assignment_released", { taskId: task.id, assignmentId: pending.assignmentId, reason: "reconciliation_retry" });
      }
    }
    if (!leases || typeof leases.release !== "function") return attempted;
    for (const task of mission.tasks || []) {
      const pending = task.leaseReleasePending;
      if (!pending?.leaseId || task.status === "running") continue;
      attempted = true;
      let current = null;
      try {
        current = await leases.lease(pending.leaseId);
      } catch (error) {
        pending.code = "lease_release_read_failed";
        pending.at = now();
        continue;
      }
      // Never release a row this attempt no longer owns.
      if (current && current.state === "active" && String(current.workerId) !== String(pending.workerId)) {
        pending.code = "lease_ownership_changed";
        pending.at = now();
        markLeaseLost(task, { code: "lease_ownership_changed", leaseId: pending.leaseId, workerId: pending.workerId }, "reconciliation");
        await emit(mission.id, "task.lease_release_failed", {
          taskId: task.id, leaseId: pending.leaseId, workerId: pending.workerId, code: "lease_ownership_changed"
        });
        continue;
      }
      let released = null;
      if (!current || current.state !== "active") {
        released = { ok: true, observed: current?.state || "missing" };
      } else {
        try {
          released = await leases.release({
            leaseId: pending.leaseId, workerId: pending.workerId,
            state: pending.state || "released", reason: pending.reason || "reconciliation_retry"
          });
        } catch (error) {
          released = { ok: false, code: "lease_release_failed" };
        }
      }
      if (released?.ok === true || ["lease_not_active", "unknown_lease"].includes(released?.code)) {
        delete task.leaseReleasePending;
        await emit(mission.id, "task.lease_released", {
          taskId: task.id, leaseId: pending.leaseId, workerId: pending.workerId, reason: "reconciliation_retry"
        });
      } else {
        pending.code = clean(released?.code || "lease_release_failed", 80);
        pending.at = now();
      }
    }
    return attempted;
  }

  /**
   * Mission 079: settle one admitted attempt in the durable ledger.
   *
   * The ledger supports four states (`inflight`, `succeeded`, `failed`, `uncertain`). An attempt that
   * was admitted and then stopped before its executor ran is known not to have happened, so `failed`
   * is the truthful settlement. It never invents a state, and `executionBegin()` refuses the same key
   * afterwards, so the stopped attempt cannot be replayed under the same key.
   */
  async function settleExecutionDurably(execution, state, result) {
    if (!execution || !leases || typeof leases.executionComplete !== "function") return { ok: true, skipped: true };
    try {
      const completed = await leases.executionComplete({ idempotencyKey: execution.idempotencyKey, state, result });
      if (completed?.ok === false) return { ok: false, code: clean(completed.code || "execution_persist_failed", 80) };
      return { ok: true, completed: completed || null };
    } catch (error) {
      return { ok: false, code: "execution_persist_failed", error: String(error?.message || error).slice(0, 160) };
    }
  }

  /**
   * Mission 079: one durable exit for a pause that lands after a claim was made and before the executor
   * can start.
   *
   * Invariants for this attempt:
   *   - no executor and no verifier run;
   *   - an admitted attempt settles as `failed`, never a false `inflight` that reads as "still running";
   *   - the assignment and the lease are released, or the task keeps a durable cleanup-pending marker
   *     that `retryPendingReleases()` settles later (`deriveStatus()` then reports the mission blocked,
   *     which is truthful, not a false success);
   *   - the events and rows already written stay: the claim is evidence, not something to erase;
   *   - the task becomes `pending` again, because the work never started.
   */
  async function pauseBeforeExecution(mission, task, phase, {
    refusal,
    assignmentId = null,
    leaseKeeper = null,
    lease = null,
    execution = null
  } = {}) {
    let executionSettlement = null;
    if (execution) {
      const settled = await settleExecutionDurably(execution, "failed", {
        reason: "control_paused_before_executor",
        phase,
        controlState: refusal?.state ?? null
      });
      executionSettlement = settled.ok ? "failed" : "pending";
      if (!settled.ok) {
        task.executionSettlementPending = {
          idempotencyKey: execution.idempotencyKey || null,
          state: "failed",
          reason: "control_paused_before_executor",
          phase,
          code: settled.code,
          at: now()
        };
        task.evidence = [...new Set([...(task.evidence || []), "execution-settle-pending:" + settled.code])].slice(0, 50);
      }
    }

    const leaseId = leaseKeeper?.leaseId || lease?.leaseId || null;
    if (leaseKeeper) {
      await releaseLease(mission, task, leaseKeeper, "released", "control_paused");
    } else if (lease && leases && typeof leases.release === "function") {
      try {
        const released = await leases.release({
          leaseId: lease.leaseId, workerId: task.workerId, state: "released", reason: "control_paused"
        });
        if (released?.ok === true) {
          delete task.leaseReleasePending;
        } else {
          task.leaseReleasePending = {
            leaseId: lease.leaseId, workerId: task.workerId, state: "released", reason: "control_paused",
            code: clean(released?.code || "lease_release_failed", 80), at: now()
          };
        }
      } catch (error) {
        task.leaseReleasePending = {
          leaseId: lease.leaseId, workerId: task.workerId, state: "released", reason: "control_paused",
          code: "lease_release_failed", at: now()
        };
      }
    }

    if (assignmentId) await releaseAssignment(mission, task, assignmentId, "control_paused");
    task.assignmentId = null;
    task.status = "pending";
    task.error = null;
    task.evidence = [...new Set([...(task.evidence || []), "paused-before-execution:" + phase])].slice(0, 50);
    // A cleanup that could not be proved leaves a durable pending marker, so the mission reports
    // `blocked` instead of reading as runnable while a slot is still held.
    const priorStatus = mission.status;
    mission.status = deriveStatus(mission);

    const saved = await persist(mission, { priorStatus, type: "execute", actor: "mission-engine", reason: "control_paused" });
    const cleanup = {
      executionState: executionSettlement,
      executionSettlePending: Boolean(task.executionSettlementPending?.idempotencyKey),
      leaseId,
      leaseReleasePending: Boolean(task.leaseReleasePending?.leaseId),
      assignmentReleasePending: Boolean(task.assignmentReleasePending?.assignmentId)
    };
    await emit(mission.id, "task.execution_deferred", {
      taskId: task.id,
      phase,
      code: refusal?.code || "control_unavailable",
      controlState: refusal?.state ?? null,
      assignmentId: assignmentId || null,
      leaseId,
      executionState: executionSettlement,
      leaseReleasePending: cleanup.leaseReleasePending,
      assignmentReleasePending: cleanup.assignmentReleasePending
    });
    return refusalResult(refusal, {
      missionId: mission.id,
      phase,
      statePersisted: saved.ok === true,
      persistenceCode: saved.ok === true ? null : clean(saved.code || "mission_save_failed", 80),
      cleanup
    });
  }

  /**
   * Mission 079: reconcile a pause settlement that could not be proved.
   *
   * A pause before the executor records the exact idempotency key and the intended terminal state on
   * the task. This pass:
   *   - finds that exact durable ledger row (never a replacement attempt);
   *   - never overwrites an already-terminal row;
   *   - writes the intended state only while the row is still `inflight`;
   *   - reads the row back and clears the marker only when the durable row proves the settlement;
   *   - keeps the marker when any read, write or confirmation fails, so the mission stays blocked.
   *
   * Returns true when at least one task carried a settlement intent.
   */
  async function reconcileExecutionSettlements(mission) {
    let attempted = false;
    for (const task of mission.tasks || []) {
      const pending = task.executionSettlementPending;
      if (!pending?.idempotencyKey) continue;
      attempted = true;
      if (!leases || typeof leases.executionsFor !== "function" || typeof leases.executionComplete !== "function") {
        pending.code = "execution_ledger_unavailable";
        pending.at = now();
        continue;
      }
      const intended = ["failed", "uncertain"].includes(pending.state) ? pending.state : "failed";
      const taskKey = missionTaskKey(mission.id, task.id);
      let rows = null;
      try {
        rows = await leases.executionsFor({ missionId: mission.id, taskId: taskKey, limit: 50 });
      } catch (error) {
        pending.code = "execution_ledger_read_failed";
        pending.at = now();
        continue;
      }
      const row = (rows || []).find(item => item.idempotencyKey === pending.idempotencyKey);
      if (!row) {
        pending.code = "execution_settlement_row_missing";
        pending.at = now();
        continue;
      }
      if (row.state !== "inflight" && row.state !== intended) {
        // The ledger already reached a different terminal state. Never rewrite it; admission rules
        // (executionBegin) decide what the task may do next.
        delete task.executionSettlementPending;
        task.evidence = [...new Set([...(task.evidence || []), "execution-settlement-observed:" + row.state])].slice(0, 50);
        continue;
      }
      if (row.state === "inflight") {
        let written = null;
        try {
          written = await leases.executionComplete({
            idempotencyKey: pending.idempotencyKey,
            state: intended,
            result: {
              reason: pending.reason || "control_paused_before_executor",
              phase: pending.phase || null,
              reconciled: true
            }
          });
        } catch (error) {
          written = { ok: false, code: "execution_persist_failed" };
        }
        if (written?.ok === false) {
          pending.code = clean(written.code || "execution_persist_failed", 80);
          pending.at = now();
          continue;
        }
      }
      // A write answer alone is not proof. Confirm the durable row before clearing the marker.
      let confirmed = null;
      try {
        confirmed = await leases.executionsFor({ missionId: mission.id, taskId: taskKey, limit: 50 });
      } catch (error) {
        pending.code = "execution_settlement_verify_failed";
        pending.at = now();
        continue;
      }
      const settled = (confirmed || []).find(item => item.idempotencyKey === pending.idempotencyKey);
      if (!settled || settled.state !== intended) {
        pending.code = "execution_settlement_not_durable";
        pending.at = now();
        continue;
      }
      delete task.executionSettlementPending;
      task.evidence = [...new Set([...(task.evidence || []), "execution-settlement-reconciled:" + intended])].slice(0, 50);
      await emit(mission.id, "task.execution_settled", {
        taskId: task.id,
        idempotencyKey: pending.idempotencyKey,
        state: intended,
        phase: pending.phase || null
      });
    }
    return attempted;
  }

  async function runTask(mission, task) {
    // Mission 079: no mutation, assignment, lease, executor or verifier before the control plane says
    // `running`. A refusal returns without writing a task, an event or a lease.
    const refusal = await controlRefusal();
    if (refusal) return { ok: false, refused: true, code: refusal.code, controlState: refusal.state };
    // Mission 079: an unresolved pause settlement is unreconciled state. No new attempt may start until
    // the exact recorded ledger key is durably settled. This is a second gate behind execute().
    if (task.executionSettlementPending?.idempotencyKey) {
      return {
        ok: false,
        blocked: true,
        code: "execution_settlement_pending",
        idempotencyKey: task.executionSettlementPending.idempotencyKey,
        phase: task.executionSettlementPending.phase || null
      };
    }
    // Mandatory security gate: the persisted task is re-validated immediately before any executor can run.
    // A refusal is durable evidence and an audit event; nothing below this point executes.
    const gate = executionGate({ mission, task, now: now() });
    if (!gate.ok) {
      task.status = "blocked";
      task.error = gate.code;
      task.evidence = [...(task.evidence || []), "approval:" + gate.code + "@" + (gate.fingerprint || "unbound")];
      await emit(mission.id, "task.approval_refused", {
        taskId: task.id,
        code: gate.code,
        action: gate.action,
        target: gate.target,
        fingerprint: gate.fingerprint,
        class: gate.class
      });
      return;
    }
    if (task.approvalRequired === true) {
      // The stored signature is re-verified against the record as it is now, without spending its nonce.
      const approval = (mission.approvals || []).find((item) => item.taskId === task.id && item.status === "approved");
      let signature = { ok: false, code: approval?.signed ? "approval_signature_invalid" : "approval_signature_missing" };
      if (approval?.signed && ownerVerifier && typeof ownerVerifier.verify === "function") {
        const signing = approvalSigningFields({
          mission,
          approval,
          // The stored decision is "approved"/"rejected"; the signed decision is "approve"/"reject".
          decision: approval.decision === "rejected" ? "reject" : "approve",
          owner: approval.decidedBy || "owner"
        });
        signature = ownerVerifier.verify(signing, approval.signed, { consumeReplay: false });
      } else if (approval?.signed) {
        signature = { ok: false, code: "owner_attestation_not_configured" };
      }
      if (!signature.ok) {
        task.status = "blocked";
        task.error = signature.code;
        task.evidence = [...(task.evidence || []), "signature:" + signature.code + "@" + (gate.fingerprint || "unbound")];
        await emit(mission.id, "task.signature_refused", {
          taskId: task.id, code: signature.code, fingerprint: gate.fingerprint, approvalId: approval?.id || null
        });
        return;
      }
      task.approval = { code: gate.code, fingerprint: gate.fingerprint, decidedBy: gate.decidedBy, grantedAt: gate.grantedAt };
      await emit(mission.id, "task.approval_cleared", { taskId: task.id, fingerprint: gate.fingerprint });
    }
    let assignmentId = task.assignmentId;
    let agent = task.agentId ? workforce.agent(task.agentId) : null;
    if (!assignmentId) {
      // Reuse the task's previously selected agent when recovering a partial assignment write.
      // The workforce assignment API will adopt the same active task assignment idempotently.
      agent = agent || agentFor(task.requires);
      if (!agent) {
        task.status = "blocked";
        task.error = "no_eligible_agent";
        return;
      }
      const taskKey = missionTaskKey(mission.id, task.id);
      let assigned;
      try {
        assigned = await workforce.assign({
          taskId: taskKey,
          agentId: agent.id,
          requires: task.requires,
          workspaceKey: "mission/" + mission.id + "/" + task.id
        });
      } catch (error) {
        // The durable assignment may have been written before the call threw. Recover its exact id.
        const recovered = typeof workforce.assignments === "function"
          ? workforce.assignments().find(item => item.taskId === taskKey && item.state === "active")
          : null;
        if (recovered) await releaseAssignment(mission, task, recovered.id, "assignment_write_exception");
        task.status = "blocked";
        task.error = "assignment_write_failed";
        return;
      }
      if (!assigned.ok) {
        task.status = "blocked";
        task.error = assigned.code;
        return;
      }
      if (!assigned.assignmentId) {
        const recovered = typeof workforce.assignments === "function"
          ? workforce.assignments().find(item => item.taskId === taskKey && item.state === "active")
          : null;
        if (recovered) await releaseAssignment(mission, task, recovered.id, "assignment_id_missing");
        task.status = "blocked";
        task.error = "assignment_id_missing";
        return;
      }
      assignmentId = assigned.assignmentId;
      task.assignmentId = assignmentId;
      task.agentId = agent.id;
      task.attempts += 1;
      task.status = "running";
      await emit(mission.id, "task.assigned", { taskId: task.id, agentId: agent.id, assignmentId });
      const assignmentSaved = await persist(mission);
      if (!assignmentSaved.ok) {
        await releaseAssignment(mission, task, assignmentId, "mission_state_persist_failed");
        return {
          ok: false,
          code: "mission_state_persist_failed",
          persistenceCode: clean(assignmentSaved.code || "mission_save_failed", 80),
          statePersisted: false
        };
      }
      // Mission 079: the assignment is durable evidence of a claim, not permission to execute. A pause
      // that landed while the assignment was written releases it here, before any lease is requested.
      const afterAssignmentRefusal = await controlRefusal();
      if (afterAssignmentRefusal) {
        return await pauseBeforeExecution(mission, task, "after_assignment", {
          refusal: afterAssignmentRefusal, assignmentId
        });
      }
    } else {
      agent = agent || workforce.agent(task.agentId);
      if (!agent || ["unavailable", "degraded"].includes(agent.health?.status)) {
        task.status = "blocked";
        task.error = "agent_unavailable";
        await releaseAssignment(mission, task, assignmentId, task.error);
        return;
      }
    }

    const execute = executors[agent.adapterId];
    if (typeof execute !== "function") {
      task.status = "blocked";
      task.error = "executor_unavailable";
      await releaseAssignment(mission, task, assignmentId, task.error);
      return;
    }

    // A process that dies mid-attempt leaves its ledger row `inflight` under a lease whose owner is gone.
    // Refusing a second execution is right; leaving the task blocked forever is not. Before taking a lease,
    // check whether any inflight attempt is backed by a live, unexpired lease. A lease that expired, was
    // released or was abandoned held an attempt whose process is gone, so the attempt is settled as an
    // uncertain outcome: durable evidence that the original action may have happened, and never a reason to
    // run it again. The check runs before acquire() so a renewed lease cannot hide the dead owner.
    if (leases && typeof leases.executionsFor === "function" && typeof leases.executionBegin === "function") {
      const strandedKey = missionTaskKey(mission.id, task.id);
      const rows = await leases.executionsFor({ missionId: mission.id, taskId: strandedKey });
      // Mission 079: the execution-ledger read is done. No recovery or acquisition decision (refuse as
      // in flight, settle a stranded attempt as uncertain, or claim the task) is taken on a plane that
      // stopped while the read was in flight.
      const afterLedgerReadRefusal = await controlRefusal();
      if (afterLedgerReadRefusal) {
        return await pauseBeforeExecution(mission, task, "after_ledger_read", {
          refusal: afterLedgerReadRefusal, assignmentId
        });
      }
      const inflight = rows.filter(row => row.state === "inflight");
      if (inflight.length > 0) {
        let liveOwner = false;
        for (const row of inflight) {
          const held = row.leaseId && typeof leases.lease === "function" ? await leases.lease(row.leaseId) : null;
          const active = Boolean(held) && held.state === "active" && Date.parse(held.expiresAt || "") > Date.parse(now());
          if (active) { liveOwner = true; break; }
        }
        // Mission 079: the lease reads are done as well. Re-prove the plane before the recovery decision.
        const afterLeaseReadRefusal = await controlRefusal();
        if (afterLeaseReadRefusal) {
          return await pauseBeforeExecution(mission, task, "after_lease_read", {
            refusal: afterLeaseReadRefusal, assignmentId
          });
        }
        if (liveOwner) {
          task.status = "blocked";
          task.error = "execution_in_flight";
          await emit(mission.id, "task.execution_refused", { taskId: task.id, code: "execution_in_flight" });
          await releaseAssignment(mission, task, assignmentId, task.error);
          return;
        }
        const stranded = inflight[inflight.length - 1];
        if (typeof leases.executionComplete === "function" && stranded.idempotencyKey) {
          const settled = await leases.executionComplete({
            idempotencyKey: stranded.idempotencyKey,
            state: "uncertain",
            result: { reason: "process_lost_without_result" }
          });
          // A pause that could not settle its own admitted attempt left this exact intent. Now that the
          // stranded row is settled, the stale intent can go.
          if (settled?.ok !== false && task.executionSettlementPending?.idempotencyKey === stranded.idempotencyKey) {
            delete task.executionSettlementPending;
          }
        }
        task.status = "failed";
        task.error = "outcome_uncertain";
        task.assignmentId = null;
        await emit(mission.id, "task.outcome_uncertain", {
          taskId: task.id, leaseId: stranded.leaseId || null, workerId: stranded.workerId || null,
          reason: "process_lost_without_result"
        });
        await releaseAssignment(mission, task, assignmentId, task.error);
        return;
      }
    }

    // Durable lease: the right to execute belongs to exactly one worker, and a worker that cannot prove it
    // is alive is refused. The approval gate above has already run, so a lease is never granted for work the
    // owner has not authorised.
    let lease = null;
    if (leases && typeof leases.acquire === "function") {
      const taskKey = missionTaskKey(mission.id, task.id);
      let claimed;
      try {
        claimed = await leases.acquire({
          taskId: taskKey,
          missionId: mission.id,
          workerId: agent.id,
          requires: task.requires,
          attempt: Math.max(1, task.attempts),
          ttlMs: continuityTtlMs
        });
      } catch (error) {
        claimed = { ok: false, code: "lease_registry_unavailable" };
      }
      if (!claimed.ok) {
        task.status = "blocked";
        task.error = claimed.code;
        task.evidence = [...(task.evidence || []), "lease:" + claimed.code];
        await emit(mission.id, "task.lease_refused", {
          taskId: task.id, code: claimed.code, holder: claimed.holder || null, missing: claimed.missing || null
        });
        await releaseAssignment(mission, task, assignmentId, claimed.code);
        return;
      }
      lease = claimed.lease;
      task.leaseId = claimed.leaseId;
      task.workerId = agent.id;
      await emit(mission.id, "task.lease_acquired", {
        taskId: task.id, leaseId: claimed.leaseId, workerId: agent.id,
        expiresAt: lease.expiresAt, renewed: claimed.renewed === true
      });
    }

    let leaseKeeper = null;
    let leaseIntent = { state: "released", reason: "task_exit" };
    let leaseFinished = false;
    let leaseLostHandled = false;
    let execution = null;

    const completeExecutionDurably = (state, result) => settleExecutionDurably(execution, state, result);

    /**
     * Ownership was lost while the attempt was live. The old owner must not verify or finalize. The
     * execution ledger records whether the outside operation is known to have happened; when it is not
     * known, it is `uncertain`, and no later run may execute it again.
     */
    async function failLeaseLost(phase, { executionState = "uncertain", executionResult = null, executionSettled = false } = {}) {
      if (leaseLostHandled) return { ok: false, code: "lease_lost", phase };
      leaseLostHandled = true;
      leaseFinished = true;
      const loss = leaseKeeper?.lost() || { ok: false, code: "lease_lost", leaseId: lease?.leaseId, workerId: agent.id };
      activeLeaseKeepers.delete(leaseKeeper);
      markLeaseLost(task, loss, phase);
      if (execution && !executionSettled) {
        const settled = await completeExecutionDurably(
          executionState,
          executionResult || { reason: "lease_lost", phase, code: loss.code || "lease_lost" }
        );
        if (!settled.ok) {
          task.evidence = [...new Set([...(task.evidence || []), "execution-persist-failed:" + settled.code])].slice(0, 50);
        }
      }
      task.status = "failed";
      task.error = "lease_lost";
      task.assignmentId = null;
      // A renewal persistence failure leaves the row's current state unknown. Record a durable cleanup
      // intent; a later reconciliation tick may release it, but only if this exact worker still owns it.
      if (["lease_renewal_failed", "lease_renewal_refused", "lease_release_failed"].includes(loss.code)) {
        task.leaseReleasePending = {
          leaseId: lease?.leaseId || null, workerId: agent.id, state: "uncertain",
          reason: "lease_lost", code: loss.code, at: now()
        };
      }
      await emit(mission.id, "task.lease_lost", {
        taskId: task.id, phase, code: loss.code || "lease_lost", leaseId: lease?.leaseId || null, workerId: agent.id
      });
      await releaseAssignment(mission, task, assignmentId, task.error);
      return { ok: false, code: "lease_lost", phase, leaseLost: task.leaseLost };
    }

    if (lease && typeof leases?.renew === "function" && typeof leases?.release === "function") {
      leaseKeeper = startLeaseKeeper({ lease, workerId: agent.id });
    }

    try {
      // Mission 079: a lease is acquired but this attempt is not admitted yet. A pause here releases the
      // exact lease before `executionBegin()` can record an attempt that must not run.
      const afterAcquireRefusal = await controlRefusal();
      if (afterAcquireRefusal) {
        const deferred = await pauseBeforeExecution(mission, task, "after_acquire", {
          refusal: afterAcquireRefusal, assignmentId, leaseKeeper, lease
        });
        leaseFinished = true;
        return deferred;
      }
      // At-most-once: an attempt that already ran, is still running under another owner, or lost its outcome
      // is refused here. This is what stops a retry from repeating a consequential external operation.
      if (leases && typeof leases.executionBegin === "function") {
        let begun;
        try {
          begun = await leases.executionBegin({
            missionId: mission.id,
            taskId: missionTaskKey(mission.id, task.id),
            workerId: agent.id,
            attempt: Math.max(1, task.attempts),
            leaseId: lease?.leaseId || null
          });
        } catch (error) {
          begun = { ok: false, code: "execution_begin_failed" };
        }
        if (!begun.ok) {
          const terminal = ["outcome_uncertain", "execution_already_succeeded"].includes(begun.code);
          task.status = terminal ? "failed" : "blocked";
          task.error = begun.code;
          await emit(mission.id, terminal ? "task.execution_refused_terminal" : "task.execution_refused", {
            taskId: task.id, code: begun.code
          });
          if (lease) {
            const state = begun.code === "outcome_uncertain" ? "uncertain" : "released";
            leaseIntent = { state, reason: begun.code };
            await releaseLease(mission, task, leaseKeeper, state, begun.code);
            leaseFinished = true;
          }
          await releaseAssignment(mission, task, assignmentId, begun.code);
          return;
        }
        execution = begun.execution;
        // Hand the executor the key it must forward to any external provider, so the provider can deduplicate
        // the same way Habitat's ledger does.
        task.executionKey = begun.idempotencyKey;
        // Mission 079: the attempt is admitted in the ledger and the executor has not run. A pause here
        // settles that attempt truthfully instead of leaving it as an ordinary in-flight operation.
        const afterBeginRefusal = await controlRefusal();
        if (afterBeginRefusal) {
          const deferred = await pauseBeforeExecution(mission, task, "after_execution_begin", {
            refusal: afterBeginRefusal, assignmentId, leaseKeeper, lease, execution
          });
          leaseFinished = true;
          return deferred;
        }
        const beforeExecutor = await leaseKeeper?.ensure();
        if (beforeExecutor && !beforeExecutor.ok) {
          return failLeaseLost("before_executor", { executionState: "uncertain" });
        }
        // Mission 079: ownership was just re-proved and the executor has still not run. This is the last
        // boundary before an external side effect, so a pause must not reach the executor.
        const beforeExecuteRefusal = await controlRefusal();
        if (beforeExecuteRefusal) {
          const deferred = await pauseBeforeExecution(mission, task, "before_executor", {
            refusal: beforeExecuteRefusal, assignmentId, leaseKeeper, lease, execution
          });
          leaseFinished = true;
          return deferred;
        }
      }

      let implementation;
      try {
        implementation = await execute({ mission, task, agent, signal: leaseKeeper?.signal || null });
      } catch (error) {
        // An executor that cannot say whether the outside world acted must never be retried automatically.
        const uncertain = error?.uncertain === true || error?.code === "outcome_uncertain";
        if (uncertain && execution && leases && typeof leases.recordOperation === "function") {
          await leases.recordOperation({
            idempotencyKey: execution.idempotencyKey,
            missionId: mission.id,
            taskId: missionTaskKey(mission.id, task.id),
            workerId: agent.id,
            provider: clean(error?.provider, 60) || null,
            providerReference: clean(error?.providerReference || error?.providerRef, 200) || null,
            state: "unknown"
          });
        }
        // If ownership disappeared while the executor was running, its throw cannot establish the external
        // outcome. The ledger is uncertain and the old owner never retries or finalizes.
        if (leaseKeeper?.lost()) {
          return failLeaseLost("executor_throw", { executionState: "uncertain" });
        }
        const settled = await completeExecutionDurably(
          uncertain ? "uncertain" : "failed",
          { code: clean(error?.code, 80) || null, message: clean(error?.message, 200) || null }
        );
        if (!settled.ok) {
          task.status = "failed";
          task.error = "execution_persistence_failed";
          task.assignmentId = null;
          task.evidence = [...new Set([...(task.evidence || []), "execution-persist-failed:" + settled.code])].slice(0, 50);
          await emit(mission.id, "task.failed", { taskId: task.id, code: task.error });
          leaseIntent = { state: "uncertain", reason: task.error };
          await releaseLease(mission, task, leaseKeeper, "uncertain", task.error);
          leaseFinished = true;
          await releaseAssignment(mission, task, assignmentId, task.error);
          return;
        }
        if (uncertain) {
          task.status = "failed";
          task.error = "outcome_uncertain";
          task.assignmentId = null;
          leaseIntent = { state: "uncertain", reason: "outcome_uncertain" };
          await releaseLease(mission, task, leaseKeeper, "uncertain", "outcome_uncertain");
          leaseFinished = true;
          await emit(mission.id, "task.outcome_uncertain", { taskId: task.id, code: "outcome_uncertain" });
          await releaseAssignment(mission, task, assignmentId, "outcome_uncertain");
          return;
        }

        // A failed attempt may be retried, but only after its lease is durably closed. A release failure
        // stops the retry: starting new work while the old worker still owns the task is exactly the
        // capacity leak this mission is meant to remove.
        leaseIntent = { state: "released", reason: "retry" };
        const leaseReleased = await releaseLease(mission, task, leaseKeeper, "released", "retry");
        leaseFinished = true;
        if (!leaseReleased.ok) {
          task.status = "failed";
          task.error = "lease_release_pending";
          task.assignmentId = null;
          await emit(mission.id, "task.failed", { taskId: task.id, code: task.error });
          await releaseAssignment(mission, task, assignmentId, task.error);
          return;
        }
        const retried = await workforce.retry({ assignmentId, maxAttempts, reason: clean(error?.message, 120) || "executor_failed" });
        if (retried.ok) {
          task.attempts += 1;
          task.assignmentId = retried.assignment?.id || assignmentId;
          task.status = "running";
          task.error = "retrying";
          await emit(mission.id, "task.retry", { taskId: task.id, attempts: task.attempts });
          return;
        }
        task.status = "failed";
        task.error = "attempts_exhausted";
        task.assignmentId = null;
        await emit(mission.id, "task.failed", { taskId: task.id, code: task.error });
        await releaseAssignment(mission, task, assignmentId, task.error);
        return;
      }

      // The external operation has completed. Record the outcome before verification, so a verification
      // failure cannot make the engine believe the operation never happened and repeat it.
      const afterExecutor = await leaseKeeper?.ensure();
      if (afterExecutor && !afterExecutor.ok) {
        return failLeaseLost("executor", {
          executionState: "succeeded",
          executionResult: {
            status: implementation?.result?.status || "completed",
            evidence: (implementation?.result?.evidence || implementation?.evidence || []).slice(0, 5)
          }
        });
      }
      if (execution) {
        if (leases && typeof leases.recordOperation === "function") {
          const provider = clean(implementation?.result?.provider || implementation?.provider, 60) || null;
          const providerReference = clean(
            implementation?.result?.providerReference || implementation?.result?.providerRef || implementation?.providerReference,
            200
          ) || null;
          if (provider || providerReference) {
            await leases.recordOperation({
              idempotencyKey: execution.idempotencyKey,
              missionId: mission.id,
              taskId: missionTaskKey(mission.id, task.id),
              workerId: agent.id,
              provider,
              providerReference,
              state: "unknown"
            });
          }
        }
        const settled = await completeExecutionDurably("succeeded", {
          status: implementation?.result?.status || "completed",
          evidence: (implementation?.result?.evidence || implementation?.evidence || []).slice(0, 5)
        });
        if (!settled.ok) {
          // The operation happened but its at-most-once record did not persist. The lease must close as
          // uncertain, never as completed, so recovery treats the attempt as already consequential.
          task.status = "failed";
          task.error = "execution_persistence_failed";
          task.assignmentId = null;
          task.evidence = [...new Set([...(task.evidence || []), "execution-persist-failed:" + settled.code])].slice(0, 50);
          await emit(mission.id, "task.failed", { taskId: task.id, code: task.error });
          leaseIntent = { state: "uncertain", reason: task.error };
          await releaseLease(mission, task, leaseKeeper, "uncertain", task.error);
          leaseFinished = true;
          await releaseAssignment(mission, task, assignmentId, task.error);
          return;
        }
      }

      const beforeVerifier = await leaseKeeper?.ensure();
      if (beforeVerifier && !beforeVerifier.ok) {
        return failLeaseLost("before_verification", { executionSettled: true });
      }
      const verifier = pickVerifier(agent.id);
      if (!verifier) {
        task.status = "failed";
        task.error = "no_independent_verifier";
        leaseIntent = { state: "released", reason: task.error };
        await releaseLease(mission, task, leaseKeeper, "released", task.error);
        leaseFinished = true;
        await emit(mission.id, "task.failed", { taskId: task.id, code: task.error });
        await releaseAssignment(mission, task, assignmentId, task.error);
        return;
      }
      const verify = executors[workforce.agent(verifier)?.adapterId];
      let verification = null;
      if (typeof verify === "function") {
        try {
          verification = await verify({
            mission, task, agent: workforce.agent(verifier), implementation,
            signal: leaseKeeper?.signal || null
          });
        } catch (error) {
          verification = { ok: false, evidence: ["verifier failed: " + clean(error?.message, 120)], tests: { ran: 0, passed: 0, failed: 1 } };
        }
      }
      const afterVerifier = await leaseKeeper?.ensure();
      if (afterVerifier && !afterVerifier.ok) {
        return failLeaseLost("verification", { executionSettled: true });
      }
      if (!verification) {
        task.status = "failed";
        task.error = "verification_unavailable";
        // A task that cannot be verified must say so in the durable event stream too. Failing only in
        // the mission record left the last event at `task.lease_acquired`, which reads like a crash.
        leaseIntent = { state: "released", reason: task.error };
        await releaseLease(mission, task, leaseKeeper, "released", task.error);
        leaseFinished = true;
        await emit(mission.id, "task.failed", { taskId: task.id, code: task.error, verifierAgentId: verifier });
        await releaseAssignment(mission, task, assignmentId, task.error);
        return;
      }

      // Ownership is re-proved immediately before the durable finalization. If another actor took or
      // expired the lease, this owner stops here: it may not record a verified result under a grant it
      // no longer holds.
      const beforeFinalize = await leaseKeeper?.ensure();
      if (beforeFinalize && !beforeFinalize.ok) {
        return failLeaseLost("before_finalize", { executionSettled: true });
      }
      const result = implementation?.result || implementation || {};
      let finalized;
      try {
        finalized = await workforce.finalize({
          assignmentId,
          result: {
            status: result.status || "completed",
            evidence: result.evidence || [],
            changedFiles: result.changedFiles || [],
            tests: result.tests || { ran: 0, passed: 0, failed: 0 },
            costCents: result.costCents === undefined ? null : result.costCents
          },
          verifierAgentId: verifier,
          verification: {
            ok: verification.ok === true,
            evidence: verification.evidence || [],
            tests: verification.tests || { ran: 0, passed: 0, failed: 0 }
          }
        });
      } catch (error) {
        task.status = "failed";
        task.error = "assignment_finalize_failed";
        task.evidence = [...(task.evidence || []), "finalize:exception@" + clean(error?.message, 120)];
        await emit(mission.id, "task.failed", { taskId: task.id, code: task.error });
        leaseIntent = { state: "released", reason: task.error };
        await releaseLease(mission, task, leaseKeeper, "released", task.error);
        leaseFinished = true;
        await releaseAssignment(mission, task, assignmentId, task.error);
        return;
      }

      const record = finalized.result || null;
      task.verifierAgentId = verifier;
      task.evidence = record?.evidence || result.evidence || [];
      task.verificationEvidence = record?.verificationEvidence || verification.evidence || [];
      task.tests = record?.tests || result.tests || task.tests;
      if (finalized.ok && record?.status === "verified") {
        task.status = "completed";
        task.error = null;
        leaseIntent = { state: "completed", reason: "verified" };
        await releaseLease(mission, task, leaseKeeper, "completed", "verified");
        leaseFinished = true;
        await emit(mission.id, "task.verified", { taskId: task.id, agentId: agent.id, assignmentId: task.assignmentId, verifier, tests: task.tests });
      } else {
        task.status = "failed";
        task.error = finalized.code || record?.code || "verification_failed";
        // The operation ran; only its proof was refused. The lease closes, but the execution ledger keeps the
        // success so a repair attempt cannot silently repeat the external call.
        leaseIntent = { state: "released", reason: task.error };
        await releaseLease(mission, task, leaseKeeper, "released", task.error);
        leaseFinished = true;
        await emit(mission.id, "task.failed", { taskId: task.id, code: task.error });
        await releaseAssignment(mission, task, assignmentId, task.error);
      }
    } finally {
      if (leaseKeeper && !leaseFinished && !leaseLostHandled) {
        const state = task.status === "completed" ? "completed" : leaseIntent.state;
        await releaseLease(mission, task, leaseKeeper, state, leaseIntent.reason || "task_exit");
      } else if (leaseKeeper) {
        activeLeaseKeepers.delete(leaseKeeper);
      }
    }
  }

  /**
   * Attach an outcome produced outside this process to a mission task.
   *
   * A verified work order already carries evidence that was checked independently, so this does not re-verify
   * it: it records the result on the existing task and re-derives the mission status from the existing rules.
   * That keeps one mission record, one set of task ids and one acceptance-gap check — no parallel task system.
   * A repeated call for the same outcome is a replay, so a supervisor tick cannot double-apply it.
   */
  async function attachExternalOutcome({
    missionId,
    taskId,
    status = "completed",
    evidence = [],
    verifierEvidence = [],
    verifierAgentId = null,
    tests = null,
    code = null,
    by = "ax"
  } = {}) {
    const loaded = await store.get(missionId);
    if (!loaded) return { ok: false, code: "mission_not_found" };
    const mission = trackLoaded(loaded.record);
    const task = (mission.tasks || []).find(item => item.id === taskId);
    if (!task) return { ok: false, code: "task_not_found" };
    if (!["completed", "failed"].includes(status)) return { ok: false, code: "status_invalid" };
    if (task.status === status) {
      // An idempotent replay acknowledges only a compatible current state. A newer blocked, cancelled,
      // superseded or otherwise inactive mission is not converted into a success response.
      const compatible = isActiveMissionStatus(mission.status) ||
        (mission.status === "completed" && status === "completed") ||
        (mission.status === "failed" && status === "failed");
      if (!compatible) {
        if (["completed", "rejected"].includes(mission.status)) return { ok: false, code: "mission_terminal", status: mission.status, missionId };
        return { ok: false, code: "mission_not_active", status: mission.status, missionId };
      }
      return { ok: true, replay: true, mission, missionStatus: mission.status };
    }
    if (["completed", "rejected"].includes(mission.status)) return { ok: false, code: "mission_terminal", status: mission.status, missionId };
    // A failed external outcome is permanent for its task. A later success claim must not rewrite it,
    // or recovery would turn a durable failure into a completion.
    if (status === "completed" && task.external === true && task.status === "failed") {
      return { ok: false, code: "external_outcome_failed_terminal", missionId, missionStatus: mission.status };
    }
    if (!isActiveMissionStatus(mission.status)) return { ok: false, code: "mission_not_active", status: mission.status, missionId };

    task.status = status;
    task.agentId = task.agentId || "nexus-engineering";
    task.verifierAgentId = verifierAgentId || task.verifierAgentId || "worker-verifier";
    task.evidence = [...(task.evidence || []), ...list(evidence)].slice(0, 50);
    task.verificationEvidence = [...(task.verificationEvidence || []), ...list(verifierEvidence)].slice(0, 50);
    if (tests) task.tests = tests;
    task.error = status === "failed" ? clean(code || "external_failed", 80) : null;

    const priorStatus = mission.status;
    mission.status = deriveStatus(mission);
    const primaryEvent = {
      type: status === "completed" ? "task.external_verified" : "task.external_failed",
      payload: { taskId, by, evidence: task.evidence.length, verifierAgentId: task.verifierAgentId }
    };
    const extraEvent = status === "completed" && mission.status === "completed"
      ? { type: "mission.completed", payload: { tasks: mission.tasks.length, external: true, taskId, by } }
      : null;
    // Mission 191: exact status+version CAS through the transition boundary. When the mission becomes
    // completed, task.external_verified and mission.completed are written by the same database
    // transaction as the status change. An event-insert failure aborts the whole transition.
    const saved = await persist(mission, {
      priorStatus,
      type: "external_outcome",
      actor: clean(by, 120) || "ax",
      reason: "external_" + status,
      evidence: { taskId, status, evidence: task.evidence.length, verifierAgentId: task.verifierAgentId },
      event: primaryEvent,
      extraEvent
    });
    if (!saved.ok) {
      if (saved.code === "mission_not_active") {
        return {
          ok: false,
          code: "mission_not_active",
          persistenceCode: "mission_not_active",
          statePersisted: false,
          missionId,
          missionStatus: saved.currentStatus ?? null,
          status: saved.currentStatus ?? null
        };
      }
      if (saved.code === "mission_missing") {
        return { ok: false, code: "mission_not_found", persistenceCode: "mission_missing", statePersisted: false, missionId };
      }
      if (saved.code === "mission_status_invalid") {
        return { ok: false, code: "mission_status_invalid", persistenceCode: "mission_status_invalid", statePersisted: false, missionId, missionStatus: saved.currentStatus ?? null, status: saved.currentStatus ?? null };
      }
      if (saved.code === "mission_completion_event_not_durable") {
        return {
          ok: false,
          code: "mission_completion_event_not_durable",
          eventCode: saved.error || saved.code,
          statePersisted: false,
          missionId,
          missionStatus: saved.current?.record?.status ?? priorStatus
        };
      }
      return {
        ok: false,
        code: "mission_state_persist_failed",
        persistenceCode: clean(saved.code || "mission_save_failed", 80),
        statePersisted: false,
        missionId,
        missionStatus: saved.current?.record?.status ?? saved.currentStatus ?? null
      };
    }
    // A status-preserving metadata save does not run the transition trigger, so its non-completion
    // task event is appended separately. A status transition wrote the event atomically.
    if (priorStatus === mission.status) {
      await emit(missionId, primaryEvent.type, primaryEvent.payload);
    }
    return {
      ok: true,
      replay: false,
      mission,
      missionStatus: mission.status,
      completionEventDurable: mission.status === "completed" ? true : null
    };
  }

  function deriveStatus(mission) {
    if (mission.tasks.some(task => task.assignmentReleasePending?.assignmentId ||
      task.leaseReleasePending?.leaseId ||
      task.executionSettlementPending?.idempotencyKey)) return "blocked";
    const blocked = mission.tasks.filter(task => task.status === "blocked");
    if (blocked.length) return "blocked";
    const failed = mission.tasks.filter(task => task.status === "failed");
    if (failed.length) {
      return failed.every(task => task.error === "verification_failed") ? "verification_failed" : "failed";
    }
    // A task the plan marked owner-required has not run, and it must not read as "still running" while an
    // approval is pending: the mission is waiting on the owner, not on work.
    const gated = mission.tasks.some(task => task.approvalRequired === true && task.status !== "completed");
    const awaitingOwner = (mission.approvals || []).some(item => item.status === "pending");
    if (gated && awaitingOwner) return "approval_required";
    if (mission.tasks.some(task => task.status !== "completed")) return "running";
    const gaps = acceptanceGaps(mission);
    if (gaps.length) return "verification_failed";
    const pending = (mission.approvals || []).some(item => item.status === "pending");
    return pending ? "approval_required" : "completed";
  }

  async function execute(missionId, { maxTasks = maxTasksPerRun, signal = null, deadlineMs = null, runId = null } = {}) {
    const contextRunId = clean(runId, 80) || null;
    // Mission 079: refuses before the mission read, release reconciliation, persistence or events.
    const entryRefusal = await controlRefusal();
    if (entryRefusal) {
      return { ok: false, refused: true, code: entryRefusal.code, controlState: entryRefusal.state, missionId, runId: contextRunId, processed: 0 };
    }
    const initialStop = stopReason(signal, deadlineMs);
    if (initialStop) return { ok: false, interrupted: true, code: initialStop, missionId, runId: contextRunId, processed: 0 };
    const loaded = await store.get(missionId);
    if (!loaded) return { ok: false, code: "mission_not_found" };
    const afterLoadStop = stopReason(signal, deadlineMs);
    if (afterLoadStop) return { ok: false, interrupted: true, code: afterLoadStop, missionId, runId: contextRunId, processed: 0 };
    // Mission 079: a pause that lands during the read must stop before release reconciliation, the
    // completion-event repair, persistence or any event. The read itself is already done; nothing new
    // starts from here.
    const afterLoadRefusal = await controlRefusal();
    if (afterLoadRefusal) return refusalResult(afterLoadRefusal, { missionId, runId: contextRunId, processed: 0 });
    const mission = trackLoaded(loaded.record);
    // Mission 191: ordinary execution starts only from an explicitly active canonical mission.
    // Completed/rejected and approval_required keep their historical read-only skip shape; blocked,
    // failed, verification_failed, noncanonical/inactive statuses are refused before any write.
    if (!isCanonicalMissionStatus(mission.status)) {
      return { ok: false, blocked: true, code: "mission_not_active", missionId, status: mission.status ?? null, processed: 0 };
    }
    if (["completed", "rejected"].includes(mission.status)) return { ok: true, skipped: true, mission };
    if (mission.status === "approval_required") return { ok: true, skipped: true, code: "approval_pending", mission };
    if (!isActiveMissionStatus(mission.status)) {
      return { ok: false, blocked: true, code: "mission_not_active", statePersisted: false, missionId, runId: contextRunId, status: mission.status, processed: 0 };
    }
    // Mission 079: a pause that could not settle its own admitted attempt leaves a marked intent. It is
    // reconciled before release repair, admission or any new assignment, and never becomes a second
    // attempt for the same ledger key.
    const reconciledSettlements = await reconcileExecutionSettlements(mission);
    if (reconciledSettlements) {
      const priorStatus = mission.status;
      mission.status = deriveStatus(mission);
      const settlementSaved = await persist(mission, { priorStatus, type: "execute", actor: "mission-engine", reason: "settlement_reconciled" });
      if (!settlementSaved.ok) {
        return {
          ok: false,
          blocked: true,
          code: "mission_state_persist_failed",
          persistenceCode: clean(settlementSaved.code || "mission_save_failed", 80),
          statePersisted: false,
          missionId: mission.id,
          runId: contextRunId,
          status: mission.status,
          processed: 0
        };
      }
    }
    const retriedReleases = await retryPendingReleases(mission);
    if (retriedReleases) {
      const priorStatus = mission.status;
      mission.status = deriveStatus(mission);
      const releaseSaved = await persist(mission, { priorStatus, type: "execute", actor: "mission-engine", reason: "release_reconciled" });
      if (!releaseSaved.ok) {
        return {
          ok: false,
          blocked: true,
          code: "mission_state_persist_failed",
          persistenceCode: clean(releaseSaved.code || "mission_save_failed", 80),
          statePersisted: false,
          missionId: mission.id,
          runId: contextRunId,
          status: mission.status,
          processed: 0
        };
      }
    }
    // Mission 079: release repair above may have done asynchronous work. Re-read the durable plane before
    // the completion-event repair, which appends an event and writes the mission row.
    const beforeRepairRefusal = await controlRefusal();
    if (beforeRepairRefusal) return refusalResult(beforeRepairRefusal, { missionId, runId: contextRunId, processed: 0 });
    // A completion-event write can fail after the mission row is already durable. The mission is kept
    // blocked with a persisted marker, so the next sweep retries the event instead of leaving a
    // completed mission whose evidence can never be audited.
    if (mission.completionEventPending) {
      const pending = mission.completionEventPending;
      // A legacy pending marker on an active mission is repaired atomically: the completion
      // transition and event commit together. A marker on a blocked mission is not reactivated.
      const priorStatus = mission.status;
      delete mission.completionEventPending;
      mission.status = "completed";
      const repairedSave = await persist(mission, {
        priorStatus, type: "execute", actor: "mission-engine", reason: "completion_event_repair",
        event: { type: "mission.completed", payload: { tasks: pending.tasks ?? mission.tasks.length, repaired: true } }
      });
      if (!repairedSave.ok) {
        return {
          ok: false,
          blocked: true,
          code: repairedSave.code === "mission_completion_event_not_durable" ? "mission_event_not_durable" : (repairedSave.code === "mission_not_active" ? "mission_not_active" : "mission_state_persist_failed"),
          persistenceCode: clean(repairedSave.code || "mission_save_failed", 80),
          statePersisted: false,
          missionId: mission.id,
          status: repairedSave.currentStatus ?? mission.status,
          processed: 0
        };
      }
    }
    // A release or ledger settlement that still cannot be confirmed durably keeps the mission blocked.
    // Do not start a new task on a capacity or ledger record that has not been reconciled.
    if (mission.tasks.some(task => task.assignmentReleasePending?.assignmentId ||
      task.leaseReleasePending?.leaseId ||
      task.executionSettlementPending?.idempotencyKey)) {
      return {
        ok: true,
        blocked: true,
        code: "release_pending",
        missionId: mission.id,
        status: mission.status,
        processed: 0,
        tasks: mission.tasks.map(task => ({
          id: task.id, status: task.status, error: task.error,
          assignmentReleasePending: task.assignmentReleasePending || null,
          leaseReleasePending: task.leaseReleasePending || null,
          executionSettlementPending: task.executionSettlementPending || null
        }))
      };
    }

    // Mission 079: reconciliation is asynchronous and may have observed a pause. New tasks are admitted
    // only after a fresh affirmative read; the pause itself never rewrites the settled task.
    const beforeReconcileRefusal = await controlRefusal();
    if (beforeReconcileRefusal) return refusalResult(beforeReconcileRefusal, { missionId, runId: contextRunId, processed: 0 });
    await reconcile(mission);
    const afterReconcileStop = stopReason(signal, deadlineMs);
    if (afterReconcileStop) {
      const priorStatus = mission.status;
      mission.status = deriveStatus(mission);
      const saved = await persist(mission, { priorStatus, type: "execute", actor: "mission-engine", reason: "interrupted_after_reconcile" });
      if (!saved.ok) {
        return {
          ok: false,
          blocked: true,
          interrupted: true,
          code: "mission_state_persist_failed",
          interruptionReason: afterReconcileStop,
          persistenceCode: clean(saved.code || "mission_save_failed", 80),
          statePersisted: false,
          interruptionEventDurable: false,
          missionId: mission.id,
          runId: contextRunId,
          status: mission.status,
          processed: 0,
          tasks: mission.tasks.map(task => ({ id: task.id, status: task.status, error: task.error }))
        };
      }
      const interruptionEvent = await emit(mission.id, "mission.interrupted", { code: afterReconcileStop, runId: contextRunId, processed: 0 });
      return {
        ok: false,
        interrupted: true,
        code: afterReconcileStop,
        statePersisted: true,
        interruptionEventDurable: interruptionEvent.durable,
        interruptionEventCode: interruptionEvent.code,
        missionId: mission.id,
        runId: contextRunId,
        status: mission.status,
        processed: 0,
        tasks: mission.tasks.map(task => ({ id: task.id, status: task.status, error: task.error }))
      };
    }
    // Refusals that only mean "not this worker, not this moment" are retryable on the next tick. Refusals
    // that mean "the operation may already have run" (`outcome_uncertain`, `execution_already_succeeded`)
    // are not in this list and never become runnable again without a new attempt by the owner.
    const retryable = [
      "no_eligible_agent", "agent_unavailable", "executor_unavailable",
      "lease_held", "lease_expired", "lease_abandoned", "lease_registry_unavailable",
      "worker_at_capacity", "worker_stalled", "worker_draining", "worker_not_accepting",
      "workforce_storage_unavailable", "execution_in_flight", "workspace_conflict"
    ];
    for (const task of mission.tasks) {
      if (task.status === "blocked" && retryable.includes(task.error)) {
        task.status = "pending";
        task.error = null;
      }
    }
    const initialStatus = mission.status;
    mission.status = deriveStatus(mission);
    const initialSaved = await persist(mission, { priorStatus: initialStatus, type: "execute", actor: "mission-engine", reason: "execution_started" });
    if (!initialSaved.ok) {
      return {
        ok: false,
        blocked: true,
        code: "mission_state_persist_failed",
        persistenceCode: clean(initialSaved.code || "mission_save_failed", 80),
        statePersisted: false,
        missionId: mission.id,
        runId: contextRunId,
        status: mission.status,
        processed: 0,
        tasks: mission.tasks.map(task => ({ id: task.id, status: task.status, error: task.error }))
      };
    }
    await emit(mission.id, "mission.run", { status: mission.status, runId: contextRunId });

    const limits = Math.max(1, Math.min(5, Number(maxTasks) || 1));
    let processed = 0;
    let interrupted = null;
    // A pause that lands while a task runs is observed here, at the next task-admission boundary. The
    // running task keeps its own settlement and uncertain-execution rules; the next one never starts.
    let refused = null;
    while (processed < limits) {
      const admission = await controlRefusal();
      if (admission) { refused = { ...admission, refused: true }; break; }
      interrupted = stopReason(signal, deadlineMs);
      if (interrupted) break;
      const ready = mission.tasks.find(task => ["pending", "running"].includes(task.status) &&
        task.external !== true &&
        task.dependsOn.every(dependency => mission.tasks.find(item => item.id === dependency)?.status === "completed"));
      if (!ready) break;
      // A task the plan itself marks as owner-required must never start. Work that has not begun cannot be
      // mistakenly described as done, and the mission parks at approval_required for a signed decision.
      // Only this task's approval, or a mission-scope signal, parks this task. Another task's pending
      // approval must not block work the owner already authorised.
      const taskPending = (mission.approvals || []).some(item => item.taskId === ready.id && item.status === "pending");
      const missionPending = (mission.approvals || []).some(item => !item.taskId && item.status === "pending");
      if (ready.approvalRequired === true && (taskPending || missionPending)) {
        mission.status = "approval_required";
        await emit(mission.id, "mission.approval_gate", { taskId: ready.id });
        break;
      }
      processed += 1;
      let taskResult;
      try {
        taskResult = await runTask(mission, ready);
      } catch (error) {
        // An event failure after verified finalize must not turn completed work into a failed task.
        if (ready.status === "completed") {
          const priorStatus = mission.status;
          mission.status = deriveStatus(mission);
          await persist(mission, { priorStatus, type: "execute", actor: "mission-engine", reason: "task_post_completion_exception" });
          return {
            ok: false,
            code: "task_post_completion_exception",
            missionId: mission.id,
            status: mission.status,
            processed,
            tasks: mission.tasks.map(task => ({ id: task.id, status: task.status, error: task.error }))
          };
        }
        // Any thrown cleanup, event, lease or finalize call still leaves this task's slot releasable.
        ready.status = "failed";
        ready.error = "task_exception";
        ready.evidence = [...(ready.evidence || []), "exception:" + clean(error?.message || error, 120)].slice(0, 50);
        await releaseAssignment(mission, ready, ready.assignmentId, "task_exception");
        await emit(mission.id, "task.failed", { taskId: ready.id, code: "task_exception" });
        const priorStatus = mission.status;
        mission.status = deriveStatus(mission);
        await persist(mission, { priorStatus, type: "execute", actor: "mission-engine", reason: "task_exception" });
        return {
          ok: false,
          code: "task_exception",
          missionId: mission.id,
          status: mission.status,
          processed,
          tasks: mission.tasks.map(task => ({ id: task.id, status: task.status, error: task.error }))
        };
      }
      if (taskResult?.refused) { refused = taskResult; break; }
      if (taskResult?.statePersisted === false) {
        return {
          ok: false,
          blocked: true,
          code: "mission_state_persist_failed",
          persistenceCode: clean(taskResult.persistenceCode || "mission_save_failed", 80),
          statePersisted: false,
          missionId: mission.id,
          runId: contextRunId,
          status: mission.status,
          processed,
          tasks: mission.tasks.map(task => ({ id: task.id, status: task.status, error: task.error }))
        };
      }
      // A started executor is allowed to finish its result/verification path. Cancellation is observed
      // at this boundary; we never claim to cancel an external side effect that has already started.
      const priorStatus = mission.status;
      mission.status = deriveStatus(mission);
      const taskSaved = await persist(mission, { priorStatus, type: "execute", actor: "mission-engine", reason: "task_completed" });
      if (!taskSaved.ok) {
        const eventFailed = taskSaved.code === "mission_completion_event_not_durable";
        return {
          ok: false,
          blocked: true,
          code: eventFailed ? "mission_event_not_durable" : "mission_state_persist_failed",
          persistenceCode: clean(taskSaved.code || "mission_save_failed", 80),
          statePersisted: false,
          missionId: mission.id,
          runId: contextRunId,
          status: taskSaved.current?.record?.status ?? priorStatus,
          processed,
          tasks: mission.tasks.map(task => ({ id: task.id, status: task.status, error: task.error }))
        };
      }
      if (["blocked", "failed"].includes(mission.status)) break;
      interrupted = stopReason(signal, deadlineMs);
      if (interrupted) break;
    }

    if (refused) {
      // A pre-execution pause writes its own durable cleanup (release or pending marker) before it
      // returns. If that save failed, the caller must not read the run as a clean refusal.
      if (refused.statePersisted === false) {
        return {
          ok: false,
          blocked: true,
          refused: true,
          code: "mission_state_persist_failed",
          persistenceCode: refused.persistenceCode || "mission_save_failed",
          controlCode: refused.code,
          phase: refused.phase || null,
          statePersisted: false,
          missionId: mission.id,
          runId: contextRunId,
          status: mission.status,
          processed,
          tasks: mission.tasks.map(task => ({ id: task.id, status: task.status, error: task.error }))
        };
      }
      // The refusal itself writes nothing more: a finished task already recorded its own settlement, and a
      // pre-execution pause already recorded its durable cleanup, so this returns the observed state
      // without a new mission save or event.
      return {
        ok: false,
        refused: true,
        blocked: true,
        code: refused.code,
        controlState: refused.controlState ?? refused.state ?? null,
        phase: refused.phase || null,
        cleanup: refused.cleanup || null,
        missionId: mission.id,
        runId: contextRunId,
        status: mission.status,
        processed,
        tasks: mission.tasks.map(task => ({ id: task.id, status: task.status, error: task.error }))
      };
    }

    interrupted = interrupted || stopReason(signal, deadlineMs);
    const finalPriorStatus = mission.status;
    mission.status = deriveStatus(mission);
    // A deadline that fires after the last task verified is not an interruption of work: everything this
    // run owed is done. Emitting mission.interrupted after mission.completed would contradict the durable
    // result and let an audit read a completed mission as cut short (staging mission
    // msn_29613eb338cb95f2f7300d34 recorded exactly that).
    if (interrupted && mission.status === "completed") interrupted = null;
    const gaps = mission.status === "verification_failed" ? acceptanceGaps(mission) : [];
    const finalSaved = await persist(mission, { priorStatus: finalPriorStatus, type: "execute", actor: "mission-engine", reason: "execution_finished" });
    if (!finalSaved.ok) {
      return {
        ok: false,
        blocked: true,
        code: finalSaved.code === "mission_completion_event_not_durable" ? "mission_event_not_durable" : "mission_state_persist_failed",
        persistenceCode: clean(finalSaved.code || "mission_save_failed", 80),
        statePersisted: false,
        missionId: mission.id,
        runId: contextRunId,
        status: finalSaved.current?.record?.status ?? finalPriorStatus,
        processed,
        tasks: mission.tasks.map(task => ({ id: task.id, status: task.status, error: task.error })),
        gaps
      };
    }
    if (mission.status === "approval_required") await emit(mission.id, "mission.approval_required", { approvals: mission.approvals.length });
    // mission.completed is committed atomically by the transition trigger; no second event is emitted.
    if (mission.status === "blocked") await emit(mission.id, "mission.blocked", { code: mission.tasks.find(task => task.status === "blocked")?.error || null });
    const interruptionEvent = interrupted
      ? await emit(mission.id, "mission.interrupted", { code: interrupted, runId: contextRunId, processed })
      : null;
    return {
      ok: !interrupted,
      missionId: mission.id,
      status: mission.status,
      processed,
      interrupted: Boolean(interrupted),
      code: interrupted,
      statePersisted: true,
      interruptionEventDurable: interruptionEvent ? interruptionEvent.durable : null,
      interruptionEventCode: interruptionEvent?.code || null,
      runId: contextRunId,
      tasks: mission.tasks.map(task => ({ id: task.id, status: task.status, error: task.error })),
      gaps
    };
  }

  /**
   * Process restart path. Durable leases are swept first: an expired lease frees its task, and an attempt
   * whose owner died without an outcome is marked uncertain instead of being replayed. Then every mission
   * that was mid-flight is resumed through the same gate every other run uses.
   */
  async function advance({ limit = 10, missionId = null, signal = null, deadlineMs = null, runId = null } = {}) {
    const contextRunId = clean(runId, 80) || null;
    // Mission 079: refuses before lease recovery and before any mission read.
    const entryRefusal = await controlRefusal();
    if (entryRefusal) {
      return {
        ok: false,
        refused: true,
        blocked: true,
        code: entryRefusal.code,
        controlState: entryRefusal.state,
        runId: contextRunId,
        recovered: 0,
        leaseRecovery: null,
        results: []
      };
    }
    const initialStop = stopReason(signal, deadlineMs);
    if (initialStop) return { ok: false, code: initialStop, interrupted: true, runId: contextRunId, recovered: 0, leaseRecovery: null, results: [] };
    let leaseRecovery = null;
    if (leases && typeof leases.recover === "function") {
      try {
        leaseRecovery = await leases.recover();
      } catch (error) {
        log.warn?.("MISSION_LEASE_RECOVERY_FAILED", String(error?.message || error).slice(0, 160));
        leaseRecovery = { ok: false, code: "lease_recovery_failed" };
      }
    }
    const afterLeaseStop = stopReason(signal, deadlineMs);
    if (afterLeaseStop) return { ok: false, code: afterLeaseStop, interrupted: true, runId: contextRunId, recovered: 0, leaseRecovery, results: [] };
    // Mission 079: lease recovery is a durable write path. If the owner paused while it ran, no mission
    // list, resume event or mission execution follows; the recovery itself is reported, not undone.
    const afterRecoveryRefusal = await controlRefusal();
    if (afterRecoveryRefusal) {
      return refusalResult(afterRecoveryRefusal, { runId: contextRunId, recovered: 0, leaseRecovery, results: [] });
    }
    const activeStatuses = [...ACTIVE_MISSION_STATES];
    const active = missionId
      ? [await store.get(missionId)].filter(Boolean).map(item => item.record || item).filter(mission => activeStatuses.includes(mission.status))
      : (await Promise.all(activeStatuses.map(status => store.list({ status, limit })))).flat();
    const results = [];
    let interrupted = null;
    let blocked = null;
    let statePersisted = null;
    let interruptionEventDurable = null;
    for (const mission of active.slice(0, limit)) {
      // Re-checked before each mission starts, so a pause stops new missions but never one in flight.
      const admission = await controlRefusal();
      if (admission) { blocked = admission.code; break; }
      interrupted = stopReason(signal, deadlineMs);
      if (interrupted) break;
      await emit(mission.id, "mission.resumed", {
        status: mission.status,
        inFlight: (mission.tasks || []).filter(task => task.status === "running").length,
        leaseRecovery: leaseRecovery ? { expired: leaseRecovery.expired || 0, uncertain: leaseRecovery.uncertain || 0 } : null,
        runId: contextRunId
      });
      const result = await execute(mission.id, { signal, deadlineMs, runId: contextRunId });
      results.push(result);
      if (result?.interrupted) {
        interrupted = result.code || "advance_aborted";
        interruptionEventDurable = result.interruptionEventDurable ?? null;
        statePersisted = result.statePersisted ?? null;
        if (result.blocked === true || result.statePersisted === false) blocked = result.code || "mission_state_persist_failed";
        break;
      }
      if (result?.ok === false && !result.interrupted) {
        blocked = result.code || "mission_execution_failed";
        statePersisted = result.statePersisted ?? null;
        break;
      }
      if (result?.statePersisted === false || result?.blocked === true) {
        blocked = result.code || "mission_state_persist_failed";
        statePersisted = false;
        break;
      }
      if (result?.statePersisted === true) statePersisted = true;
    }
    interrupted = interrupted || stopReason(signal, deadlineMs);
    return {
      ok: !interrupted && !blocked,
      code: interrupted || blocked,
      interrupted: Boolean(interrupted),
      blocked: Boolean(blocked),
      statePersisted,
      runId: contextRunId,
      recovered: results.length,
      leaseRecovery,
      interruptionEventDurable,
      results
    };
  }

  async function approve({ missionId, decision = "approve", by = "owner", attestation = null, reason = null, taskId = null, approvalId = null } = {}) {
    if (!["approve", "reject"].includes(decision)) return { ok: false, code: "decision_invalid" };
    let loaded;
    try {
      loaded = await store.get(missionId);
    } catch {
      const nonce = attestation && typeof attestation.nonce === "string" && attestation.nonce ? attestation.nonce : null;
      return {
        ok: false, code: "approval_outcome_uncertain", uncertain: true, retryable: true,
        pending: true, committed: null,
        operationId: nonce ? approvalOperationRef(missionId, nonce) : null,
        detail: "mission_read_unavailable"
      };
    }
    if (!loaded) return { ok: false, code: "mission_not_found" };
    const mission = trackLoaded(loaded.record);
    const identities = validateApprovalIdentitySet(mission.approvals || []);
    if (!identities.ok) return { ok: false, code: identities.code, approvalId: identities.approvalId || null };
    if (approvalId) {
      const checkedId = validateApprovalIdentifier(approvalId);
      if (!checkedId.ok) return { ok: false, code: checkedId.code };
    }
    const decisionKey = decision === "approve" ? "approve" : "reject";
    const expectedApprovalStatus = decisionKey === "approve" ? "approved" : "rejected";
    // A decision names exactly one authorization. It never sweeps up unrelated task approvals: one signature
    // must not authorise work the owner did not see. A duplicate decision for an already-decided
    // approval is a conflict unless it is the exact same signed operation, which is resolved from
    // durable approval, nonce, event and ledger evidence below.
    const candidates = mission.approvals.filter((item) => {
      if (approvalId) return item.id === approvalId;
      if (taskId) return item.taskId === taskId;
      return !item.taskId;
    });
    if (candidates.length === 0) return { ok: false, code: "approval_not_found" };
    if (attestation && typeof attestation.nonce === "string" && attestation.nonce) {
      const decided = candidates.filter((item) =>
        item.status === expectedApprovalStatus && item.decision === expectedApprovalStatus &&
        String(item.signed?.nonce || "") === String(attestation.nonce));
      if (decided.length > 1) return { ok: false, code: "approval_ambiguous" };
      if (decided.length === 1) {
        const matched = decided[0];
        if (!ownerVerifier || typeof ownerVerifier.verify !== "function") {
          return { ok: false, code: "owner_attestation_not_configured" };
        }
        const signing = approvalSigningFields({
          mission, approval: matched, decision: decisionKey, owner: clean(by, 64) || "owner"
        });
        // A retry reconciles the durable commit; it must not spend the in-process replay cache again.
        const verified = ownerVerifier.verify(signing, attestation, { consumeReplay: false });
        if (!verified.ok) return { ok: false, code: verified.code || "owner_attestation_invalid" };
        const legacyOperationId = approvalOperationRef(mission.id, attestation.nonce);
        if (typeof store.reconcileApproval !== "function") {
          return { ok: false, code: "approval_outcome_uncertain", uncertain: true, pending: true, committed: null, retryable: false, operationId: legacyOperationId };
        }
        let reconciled;
        try {
          reconciled = await store.reconcileApproval({ missionId: mission.id, approvalId: matched.id, nonce: attestation.nonce, decision: decisionKey });
        } catch {
          return { ok: false, code: "approval_outcome_uncertain", uncertain: true, pending: true, committed: null, retryable: true, operationId: legacyOperationId };
        }
        if (!reconciled?.ok) {
          return {
            ok: false,
            code: reconciled?.uncertain ? "approval_outcome_uncertain" : (reconciled?.code || "approval_outcome_uncertain"),
            uncertain: Boolean(reconciled?.uncertain), pending: Boolean(reconciled?.uncertain),
            committed: reconciled?.committed ?? null, retryable: true,
            operationId: reconciled?.operationId || legacyOperationId,
            detail: reconciled?.code || null
          };
        }
        if (reconciled.committed === true && reconciled.resolved === true && reconciled.nonceStatus === "consumed" && reconciled.eventDurable === true) {
          return {
            ok: true, status: mission.status, mission, replay: true, recovered: true, alreadyDecided: true,
            approvalId: matched.id, operationId: reconciled.operationId || legacyOperationId
          };
        }
        if (reconciled.committed === true) {
          if (reconciled.eventDurable === true &&
              (reconciled.nonceBound === false || (reconciled.transitionLedgerPresent === true && reconciled.transitionLedgerCommitted !== true))) {
            return {
              ok: false, code: "approval_outcome_uncertain", uncertain: true,
              pending: true, committed: true, retryable: true,
              approvalId: matched.id, operationId: reconciled.operationId || legacyOperationId,
              detail: "durable_outcome_not_resolved"
            };
          }
          return {
            ok: false, code: "mission_event_not_durable", committed: true, uncertain: false,
            approvalId: matched.id, operationId: reconciled.operationId || legacyOperationId
          };
        }
        // Durable state is not resolved yet. Keep the operation uncertain rather than reporting the
        // superseded "approval_not_required" status error or granting a second side effect.
        return {
          ok: false, code: "approval_outcome_uncertain", uncertain: true,
          pending: reconciled.transitionLedgerPresent === true, committed: false, retryable: true,
          approvalId: matched.id, operationId: reconciled.operationId || legacyOperationId,
          detail: "durable_outcome_not_resolved"
        };
      }
    }
    // Decisions may be taken one at a time: mission-scope first, then each named task. A running mission with
    // pending approvals can still take the next decision, but nothing else can. This gate runs after exact
    // retry reconciliation, so a committed retry returns its durable outcome instead of "approval_not_required".
    const hasPending = (mission.approvals || []).some((item) => item.status === "pending");
    if (mission.status !== "approval_required" && !(mission.status === "running" && hasPending)) {
      return { ok: false, code: "approval_not_required", status: mission.status };
    }
    const pendingCandidates = approvalId
      ? candidates.filter((item) => item.status === "pending").slice(0, 1)
      : (taskId ? candidates : candidates.filter((item) => item.status === "pending"));
    if (pendingCandidates.length === 0) {
      const matched = approvalId ? candidates[0] : (taskId ? candidates[0] : candidates[0]);
      return {
        ok: false,
        code: "approval_not_pending",
        status: mission.status,
        approvalId: matched?.id || null,
        approvalStatus: matched?.status || null
      };
    }
    if (taskId && candidates.some((item) => item.status !== "pending")) {
      const matched = candidates.find((item) => item.status !== "pending");
      return {
        ok: false,
        code: "approval_not_pending",
        status: mission.status,
        approvalId: matched?.id || null,
        approvalStatus: matched?.status || null
      };
    }
    const selected = pendingCandidates;
    if (selected.length > 1) return { ok: false, code: "approval_ambiguous" };
    // A pending decision may be resuming a transition that crashed after the nonce was reserved. Only
    // the exact same durable nonce operation may bypass the local replay cache; every other reuse of
    // that nonce stays a replay refusal, including a competing decision or a different approval.
    let resumingPendingOperation = false;
    if (attestation && typeof attestation.nonce === "string" && attestation.nonce) {
      if (typeof store.nonceRecord === "function") {
        let existingNonce = null;
        try {
          existingNonce = await store.nonceRecord(attestation.nonce);
        } catch {
          return { ok: false, code: "owner_attestation_replay_unavailable" };
        }
        if (existingNonce) {
          const approval = selected[0];
          const sameOperation =
            String(existingNonce.mission_id || "") === String(mission.id) &&
            String(existingNonce.approval_id || "") === String(approval?.id || "") &&
            String(existingNonce.task_id || "") === String(approval?.taskId || "") &&
            String(existingNonce.decision || "") === decisionKey &&
            String(existingNonce.status || "") === "consumed" &&
            String(existingNonce.key_id ?? "") === String(attestation.keyId ?? "") &&
            String(existingNonce.issued_at ?? "") === String(attestation.issuedAt ?? "") &&
            String(existingNonce.expires_at ?? "") === String(approval?.expiresAt ?? "");
          if (!sameOperation) return { ok: false, code: "owner_attestation_replayed" };
          resumingPendingOperation = true;
        }
      }
    }
    let consumedNonce = null;
    let resumedNonce = false;
    let ownerAuthority = null;
    for (const approval of selected) {
      // Bind the decision to the task as persisted right now, so an approval for an old plan cannot authorise
      // the changed one. Missing bindings are recomputed rather than trusted.
      const task = mission.tasks.find((item) => item.id === approval.taskId) || null;
      if (task) {
        const action = clean(task.action || task.title, 200);
        approval.action = action;
        approval.target = task.target === undefined ? null : task.target;
        approval.params = task.params === undefined ? null : task.params;
        approval.fingerprint = approvalBinding({ missionId: mission.id, taskId: task.id, action, target: approval.target, params: approval.params });
      }
      // Cryptographic binding. The signature must cover the persisted authorization exactly: mission,
      // approval, decision, action class, target, canonical parameters, expiry and owner. Missing signer
      // configuration fails closed; there is no unsigned path for a consequential decision.
      if (!ownerVerifier || typeof ownerVerifier.verify !== "function") {
        return { ok: false, code: "owner_attestation_not_configured" };
      }
      const signing = approvalSigningFields({
        mission,
        approval,
        decision: decision === "approve" ? "approve" : "reject",
        owner: clean(by, 64) || "owner"
      });
      // Verify again without spending the in-process replay cache when the durable nonce registry
      // already identifies this exact operation. The registry remains the cross-process replay boundary.
      const verified = resumingPendingOperation
        ? ownerVerifier.verify(signing, attestation, { consumeReplay: false })
        : ownerVerifier.verify(signing, attestation);
      if (!verified.ok) return { ok: false, code: verified.code || "owner_attestation_invalid" };
      ownerAuthority = {
        kind: "owner_attestation",
        verified: true,
        actor: clean(by, 64) || "owner",
        keyId: verified.keyId || attestation?.keyId || null,
        nonce: attestation?.nonce || null,
        approvalId: approval.id || null,
        statement: signing.statement
      };
      if (decision === "approve") {
        const expiresAt = Date.parse(String(approval.expiresAt || ""));
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.parse(now())) {
          return { ok: false, code: "approval_expired" };
        }
      }
      // Consume the nonce only after the signature and expiry are known good, so an invalid attempt cannot
      // burn a valid owner's nonce. The registry's primary key decides races; no application-level check
      // can be interleaved between this INSERT and a second instance's INSERT.
      if (attestation && typeof attestation.nonce === "string" && attestation.nonce) {
        if (typeof store.consumeNonce !== "function") return { ok: false, code: "owner_attestation_replay_unavailable" };
        let consumed = null;
        try {
          consumed = await store.consumeNonce({
            nonce: attestation.nonce,
            keyId: verified.keyId || attestation.keyId || null,
            missionId: mission.id,
            approvalId: approval.id || null,
            taskId: approval.taskId || null,
            decision: decision === "approve" ? "approve" : "reject",
            issuedAt: attestation.issuedAt || null,
            expiresAt: approval.expiresAt || null
          }, { allowSameOperation: true });
        } catch {
          return { ok: false, code: "owner_attestation_replay_unavailable" };
        }
        if (!consumed?.ok) {
          return { ok: false, code: consumed?.code === "owner_attestation_replayed" ? "owner_attestation_replayed" : "owner_attestation_replay_unavailable" };
        }
        consumedNonce = attestation.nonce;
        resumedNonce = consumed.resumed === true;
      }
      approval.signed = {
        v: attestation?.v ?? null,
        keyId: verified.keyId || attestation?.keyId || null,
        issuedAt: attestation?.issuedAt || null,
        nonce: attestation?.nonce || null,
        mac: attestation?.mac || null,
        statement: signing.statement
      };
      approval.status = decision === "approve" ? "approved" : "rejected";
      approval.decision = decision === "approve" ? "approved" : "rejected";
      approval.decidedAt = now();
      approval.decidedBy = clean(by, 64) || "owner";
      if (decision === "approve") {
        // The expiry is the one that was signed. Extending it here would silently invalidate the signature
        // (and silently extend the owner's grant); a stale approval needs a fresh request and signature.
        approval.grantedAt = now();
      }
    }
    // An approved mission becomes runnable; it is never marked completed by a signature alone.
    const priorStatus = mission.status;
    const decisionEvent = {
      type: decision === "approve" ? "mission.approved" : "mission.rejected",
      payload: {
        by: clean(by, 64) || "owner",
        approvalId: selected[0]?.id || null,
        ...(attestation?.nonce ? { nonce: String(attestation.nonce) } : {})
      }
    };
    mission.status = decision === "approve" ? "running" : "rejected";
    const saved = await persist(mission, {
      priorStatus,
      type: "owner_approval",
      actor: clean(by, 64) || "owner",
      reason: reason ? clean(reason, 200) : "owner_" + decision,
      authority: ownerAuthority,
      evidence: { approvalId: selected[0]?.id || null, decision, nonce: attestation?.nonce || null },
      event: decisionEvent
    });
    if (!saved.ok) {
      // Only a proven rollback may release the consumed nonce. If the write may have committed
      // (commit/transport ambiguity or missing durable evidence), keep the nonce spent and return
      // an explicit pending/unknown outcome with the operation identity for read-back reconciliation.
      const provenRollback = saved.provenRollback === true ||
        (saved.provenRollback === undefined && saved.uncertain !== true && saved.committed !== true && saved.code !== "mission_commit_unknown");
      if (provenRollback && consumedNonce && !resumedNonce && typeof store.releaseNonce === "function") {
        try { await store.releaseNonce(consumedNonce); } catch { /* fail closed: the nonce stays spent */ }
      }
      if (saved.uncertain === true || saved.code === "mission_commit_unknown" || saved.code === "approval_outcome_uncertain") {
        return {
          ok: false,
          code: "approval_outcome_uncertain",
          uncertain: true,
          pending: true,
          retryable: true,
          committed: saved.committed ?? null,
          operationId: saved.operationId || (consumedNonce ? approvalOperationRef(mission.id, consumedNonce) : null),
          detail: saved.code
        };
      }
      return {
        ok: false,
        code: saved.code,
        ...(saved.committed === true ? { committed: true, uncertain: false } : {}),
        ...(saved.operationId ? { operationId: saved.operationId } : {})
      };
    }
    // The required event was committed atomically with the decision (transition ledger or metadata
    // trigger). Only mirror it into the in-process audit buffer; do not append a second durable event.
    events.push({ missionId: mission.id, type: decisionEvent.type, at: now(), ...decisionEvent.payload });
    return {
      ok: true, status: mission.status, mission, approvalId: selected[0]?.id || null,
      ...(saved.recovered ? { recovered: true, reconciled: true } : {}),
      ...(saved.operationId ? { operationId: saved.operationId } : {})
    };
  }

  /**
   * Withdraw a grant before it is used. The approval record is kept (the audit trail matters), marked revoked,
   * and the execution gate refuses it with `approval_revoked`.
   */
  const ownerDevices = new Set(String(Array.isArray(ownerDeviceIds) ? ownerDeviceIds.join(",") : ownerDeviceIds || "")
    .split(",")
    .map((value) => clean(value, 120))
    .filter(Boolean));

  /**
   * Verify an owner device at the durable boundary. `verifyOwnerDevice(deviceId, token)` must return
   * strictly `true`; anything else is a refusal that changes no state. The verified id, never the
   * caller's `by` value, becomes the recorded actor.
   */
  async function ownerRevocationProof(ownerDevice) {
    if (!ownerDevice || typeof ownerDevice !== "object") return { ok: false, code: "owner_device_required" };
    const deviceId = clean(ownerDevice.deviceId, 120);
    const token = String(ownerDevice.token || "").trim();
    if (!deviceId || !token) return { ok: false, code: "owner_device_required" };
    if (ownerDevices.size === 0) return { ok: false, code: "owner_unconfigured" };
    if (typeof verifyOwnerDevice !== "function") return { ok: false, code: "owner_verification_unavailable" };
    let valid = false;
    try {
      valid = (await verifyOwnerDevice(deviceId, token)) === true;
    } catch {
      return { ok: false, code: "owner_verification_unavailable" };
    }
    if (!valid) return { ok: false, code: "owner_invalid" };
    if (!ownerDevices.has(deviceId)) return { ok: false, code: "not_owner" };
    return { ok: true, deviceId, actor: "owner:" + deviceId };
  }

  async function verifyRevokedNonces(approvals) {
    const nonces = (approvals || []).map((item) => item?.signed?.nonce).filter((nonce) => typeof nonce === "string" && nonce);
    if (nonces.length === 0 || typeof store.nonceRecord !== "function") return { ok: true };
    try {
      for (const nonce of nonces) {
        const record = await store.nonceRecord(nonce);
        if (!record || record.status !== "revoked") {
          return { ok: false, code: "approval_nonce_revoke_not_durable", committed: true, uncertain: false };
        }
      }
    } catch {
      return { ok: false, code: "approval_outcome_uncertain", committed: true, uncertain: true };
    }
    return { ok: true };
  }

  async function revoke({ missionId, taskId = null, approvalId = null, reason = null, ownerDevice = null } = {}) {
    const loaded = await store.get(missionId);
    if (!loaded) return { ok: false, code: "mission_not_found" };
    const mission = trackLoaded(loaded.record);
    const identities = validateApprovalIdentitySet(mission.approvals || []);
    if (!identities.ok) return { ok: false, code: identities.code, approvalId: identities.approvalId || null };
    const proof = await ownerRevocationProof(ownerDevice);
    if (!proof.ok) return { ok: false, refused: true, code: proof.code };
    if (approvalId) {
      const checkedId = validateApprovalIdentifier(approvalId);
      if (!checkedId.ok) return { ok: false, code: checkedId.code };
    }
    let selected = [];
    if (approvalId) {
      selected = mission.approvals.filter((item) => item.id === approvalId);
    } else if (taskId) {
      selected = mission.approvals.filter((item) => item.taskId === taskId);
    }
    if (selected.length > 1) return { ok: false, code: "approval_ambiguous" };
    if (selected.length === 0) return { ok: false, code: "approval_not_found" };
    const invalid = selected.find((item) => !["pending", "approved", "revoked"].includes(item.status));
    if (invalid) return { ok: false, code: "approval_not_revocable", approvalId: invalid.id || null, approvalStatus: invalid.status || null };
    const mutable = selected.filter((item) => item.status !== "revoked");
    if (mutable.length === 0) {
      // Replayed revocation is an idempotent no-op: it cannot revive or rewrite the approval and
      // does not emit another durable event. Durable nonce state must still agree before success.
      const nonceCheck = await verifyRevokedNonces(selected);
      if (!nonceCheck.ok) return nonceCheck;
      return { ok: true, revoked: [], alreadyRevoked: selected.map((item) => item.id), replay: true, mission };
    }
    if (mutable.length !== 1) return { ok: false, code: "approval_ambiguous" };
    const violatesSingle = mutable.some((item) => mutable.filter((other) => other.id === item.id).length > 1);
    if (violatesSingle) return { ok: false, code: "approval_ambiguous" };
    const revokedAt = now();
    const revokeReason = clean(reason, 200) || null;
    const target = mutable[0];
    target.status = "revoked";
    target.decision = "revoked";
    target.revokedAt = revokedAt;
    // The verified device is the only source of the actor. A body or argument cannot name it.
    target.revokedBy = proof.actor;
    target.revokeReason = revokeReason;
    const revokedIds = [target.id];
    const targetApprovalId = target.id;
    const priorStatus = mission.status;
    const saved = await persist(mission, {
      priorStatus,
      type: "owner_revocation",
      actor: proof.actor,
      reason: revokeReason || "owner_revocation",
      authority: { kind: "owner_device", verified: true, actor: proof.actor, deviceId: proof.deviceId },
      evidence: { approvalId: targetApprovalId, approvalIds: revokedIds, taskId: target.taskId ?? null },
      event: {
        type: "mission.approval_revoked",
        payload: { by: proof.actor, approvalIds: revokedIds, approvalId: targetApprovalId, taskId: target.taskId ?? null, reason: revokeReason }
      }
    });
    if (!saved.ok) {
      if (saved.uncertain === true || saved.code === "mission_commit_unknown" || saved.code === "approval_outcome_uncertain") {
        return {
          ok: false,
          code: "approval_outcome_uncertain",
          uncertain: true,
          pending: true,
          retryable: true,
          committed: saved.committed ?? null,
          operationId: saved.operationId || null,
          detail: saved.code
        };
      }
      return { ok: false, code: saved.code, ...(saved.committed === true ? { committed: true } : {}) };
    }
    // The metadata trigger updates every consumed nonce for the revoked approval in the same SQL
    // statement. Read back that durable effect; never report success when it is missing or unknown.
    const nonceCheck = await verifyRevokedNonces([target]);
    if (!nonceCheck.ok) {
      if (nonceCheck.uncertain) {
        return {
          ok: false, code: "approval_outcome_uncertain", uncertain: true, pending: true, retryable: true,
          committed: saved.committed ?? true, operationId: saved.operationId || null, detail: nonceCheck.code
        };
      }
      return { ...nonceCheck, operationId: saved.operationId || null };
    }
    events.push({
      missionId: mission.id,
      type: "mission.approval_revoked",
      at: revokedAt,
      by: proof.actor,
      approvalIds: revokedIds,
      approvalId: targetApprovalId,
      taskId: target.taskId ?? null,
      reason: revokeReason
    });
    return { ok: true, revoked: revokedIds, approvalId: targetApprovalId, mission, ...(saved.recovered ? { recovered: true } : {}) };
  }

  /**
   * The owner-facing signing view. Returns exactly the statement the engine will verify, plus the context
   * Habitat needs to display a decision: task, action class, target, parameter fingerprint, expiry and status.
   * It never reads or returns key material.
   */
  async function authorizations({ missionId } = {}) {
    const loaded = await store.get(missionId);
    if (!loaded) return { ok: false, code: "mission_not_found" };
    const mission = loaded.record;
    const entries = (mission.approvals || []).map((approval) => {
      const task = approval.taskId ? (mission.tasks || []).find((item) => item.id === approval.taskId) || null : null;
      const decision = approval.decision === "rejected" ? "reject" : "approve";
      const fields = approvalSigningFields({ mission, approval, decision, owner: approval.decidedBy || "owner" });
      const policy = task ? classifyAction(task) : { class: "mission" };
      return {
        missionId: mission.id,
        approvalId: approval.id || null,
        taskId: approval.taskId || null,
        taskTitle: task?.title || null,
        description: task?.title || "Mission-level authorization: " + clean(mission.objective, 200),
        actionClass: policy.class,
        action: task ? clean(task.action || task.title, 200) : clean(approval.action, 200),
        target: task ? (task.target ?? null) : null,
        parameters: task ? paramsFingerprint(task.params ?? null) : null,
        expiresAt: approval.expiresAt || null,
        status: approval.status || "pending",
        decidedBy: approval.decidedBy || null,
        decidedAt: approval.decidedAt || null,
        reason: approval.reason || null,
        signature: approval.signed ? { keyId: approval.signed.keyId, issuedAt: approval.signed.issuedAt, nonce: approval.signed.nonce } : null,
        statement: approval.signed?.statement || fields.statement,
        // The signed statement includes the decision, so the view offers both; nothing else differs.
        rejectStatement: approval.signed?.statement || approvalSigningFields({ mission, approval, decision: "reject", owner: approval.decidedBy || "owner" }).statement
      };
    });
    return {
      ok: true,
      missionId: mission.id,
      missionStatus: mission.status,
      pending: entries.filter((entry) => entry.status === "pending"),
      history: entries,
      generatedAt: now()
    };
  }

  async function summary() {
    const counts = typeof store.counts === "function" ? await store.counts() : { total: 0, byStatus: {} };
    return { ok: true, ...counts };
  }

  /** Halt every live renewal timer without releasing a lease still in use. A process shutdown must not
   * turn an active external operation into a duplicate by freeing its ownership; the lease is left for
   * normal expiry/recovery. */
  function shutdown() {
    for (const keeper of activeLeaseKeepers) {
      keeper.halt();
      activeLeaseKeepers.delete(keeper);
    }
    return { ok: true, halted: true };
  }

  return Object.freeze({
    intake,
    execute,
    shutdown,
    // One authoritative advancement contract. Scheduler ticks and explicit mission runs both enter here;
    // recover remains a compatibility alias, not a second progression implementation.
    advance,
    recover: advance,
    approve,
    revoke,
    reconcileApproval: (input = {}) => (typeof store.reconcileApproval === "function"
      ? store.reconcileApproval(input)
      : Promise.resolve({ ok: false, code: "reconciliation_unavailable" })),
    authorizations,
    list: options => store.list(options),
    get: id => store.get(id),
    status: summary,
    events: missionId => store.events(missionId),
    attachExternalOutcome,
    _events: events
  });
}

export const MISSION_FLAG = "HABITAT_MISSIONS_ENABLED";
export const MISSION_MIGRATION = "0011_ax_missions";
