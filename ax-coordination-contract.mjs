/**
 * AX ↔ NEXUS coordination contract.
 *
 * One structured envelope for work moving between the AX surface, the durable command engine and the
 * NEXUS worker, plus a report envelope for results coming back. The point is that both directions use
 * the rows that already exist — `habitat_command_tasks` for work and its result, and the delivery
 * ledger for handoffs — instead of inventing a second task store or a second status model.
 *
 * Honesty about directions is part of the contract: a direction that needs external configuration
 * says so, and an unknown direction is `unverified`, never `supported`.
 *
 * This module is pure: it performs no I/O, starts nothing and contacts nothing.
 */

import { createHash } from "node:crypto";
import { taskIdForKey } from "./universal-command-engine.mjs";
import { ROLE_IDS } from "./agent-roles.mjs";
import { READ_ONLY_ADAPTER_NAMES } from "./nexus-adapter-registration.mjs";

export const CONTRACT_VERSION = 1;

/** The engine's default retry ceiling, used only to report whether a failure is retryable. */
export const CONTRACT_MAX_ATTEMPTS = 3;

export const ENVELOPE_KINDS = Object.freeze(["request", "handoff", "result", "failure", "progress"]);

/** The wire vocabulary. Classification itself lives in the execution-control layer. */
export const RISK_CLASSES = Object.freeze([
  "read_only",
  "reversible_internal",
  "consequential_external",
  "destructive_irreversible"
]);

/**
 * What each direction can actually do today.
 *
 * `supported: true` means both ends exist in this repository and are exercised by tests. A
 * `requires_external_configuration` direction has no mounted transport here: it needs credentials,
 * a tunnel and an owner decision, so it must never be reported as working.
 */
export const DIRECTIONS = Object.freeze({
  ax_to_nexus: Object.freeze({
    supported: true,
    status: "implemented",
    transport: "POST /ax/command/tasks (durable command submission) + habitat_ax_task_deliveries handoff, claimed by scripts/nexus-tick.mjs",
    requestKinds: Object.freeze(["request", "handoff"]),
    reportKinds: Object.freeze(["result", "failure", "progress"]),
    evidence: Object.freeze([
      "tests/ax-coordination-contract.test.mjs",
      "tests/nexus-tick.test.mjs",
      "scripts/nexus-tick.mjs"
    ])
  }),
  nexus_to_ax: Object.freeze({
    supported: true,
    status: "implemented",
    transport: "durable task result read (GET /ax/command/tasks/:id) + the durable Ax↔NEXUS message channel (GET /ax/command/messages)",
    requestKinds: Object.freeze(["request", "handoff"]),
    reportKinds: Object.freeze(["result", "failure", "progress"]),
    evidence: Object.freeze([
      "tests/ax-coordination-contract.test.mjs",
      "tests/ax-message-channel.test.mjs",
      "command-routes.mjs"
    ])
  }),
  chatgpt_to_ax: Object.freeze({
    supported: false,
    status: "requires_external_configuration",
    blocker: "No inbound ChatGPT connector is mounted. It needs connector credentials, a public tunnel and an owner-approved scopes decision before any request could reach AX.",
    requestKinds: Object.freeze([]),
    reportKinds: Object.freeze([]),
    evidence: Object.freeze(["tests/ax-coordination-contract.test.mjs"])
  }),
  ax_to_chatgpt: Object.freeze({
    supported: false,
    status: "requires_external_configuration",
    blocker: "No outbound ChatGPT delivery channel is configured. The GitHub/workflow and tunnel path is documented, not mounted.",
    requestKinds: Object.freeze([]),
    reportKinds: Object.freeze([]),
    evidence: Object.freeze(["tests/ax-coordination-contract.test.mjs"])
  })
});

export const ENVELOPE_FIELDS = Object.freeze([
  "version",
  "kind",
  "direction",
  "missionId",
  "taskKey",
  "objective",
  "role",
  "adapter",
  "input",
  "riskClass",
  "idempotencyKey",
  "correlationId",
  "priority",
  "deadline",
  "requestedBy",
  "createdAt"
]);

const OBJECTIVE_MIN = 3;
const OBJECTIVE_MAX = 2000;
const FIELDS_MAX = 24;
const KEY_PATTERN = /^[a-z0-9][a-z0-9._:-]{7,119}$/;
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const INPUT_KEYS = Object.freeze({
  "repo.inspect": Object.freeze(["path", "dir"]),
  "task.inspect": Object.freeze(["taskId"]),
  "runtime.health": Object.freeze([])
});

function clean(value, max = 200) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function problem(code, field, detail) {
  return { code, field, detail };
}

function has(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/** Deterministic handoff key: the same mission task can never produce two ids. */
export function handoffIdempotencyKey({ missionId = "", taskKey = "" } = {}) {
  const mission = clean(missionId, 64).toLowerCase().replace(/[^a-z0-9._:-]+/g, "-");
  const task = clean(taskKey, 64).toLowerCase().replace(/[^a-z0-9._:-]+/g, "-");
  if (!mission || !task) return null;
  return ("mission:" + mission + ":" + task).slice(0, 120);
}

export function correlationIdFor(idempotencyKey = "") {
  return "cor_" + createHash("sha256").update(String(idempotencyKey), "utf8").digest("hex").slice(0, 24);
}

/** Report what a direction actually supports, including that an unknown name is unverified. */
export function directionStatus(name) {
  const key = clean(name, 64);
  if (!key) return { ok: false, code: "direction_required", name: null, supported: false, status: "unverified" };
  const record = DIRECTIONS[key];
  if (!record) {
    return { ok: false, code: "direction_unverified", name: key, supported: false, status: "unverified" };
  }
  return {
    ok: true,
    name: key,
    supported: record.supported === true,
    status: record.status,
    blocker: record.blocker ?? null,
    transport: record.transport ?? null
  };
}

function validateInput(adapter, input, problems) {
  if (input === undefined || input === null) return null;
  if (!adapter) {
    problems.push(problem("input_not_allowed", "input", "Input requires an explicit adapter."));
    return null;
  }
  if (typeof input !== "object" || Array.isArray(input)) {
    problems.push(problem("input_not_allowed", "input", "Input must be a plain object."));
    return null;
  }
  const keys = Object.keys(input);
  if (keys.length > FIELDS_MAX) {
    problems.push(problem("input_not_allowed", "input", "Too many input fields."));
    return null;
  }
  const allowed = INPUT_KEYS[adapter] || [];
  for (const key of keys) {
    if (!allowed.includes(key)) {
      problems.push(problem("input_field_not_allowed", "input." + key, "Field is not allowed for " + adapter + "."));
      return null;
    }
    const value = input[key];
    if (typeof value !== "string" || value.trim().length === 0 || value.length > 500) {
      problems.push(problem("input_field_invalid", "input." + key, "Value must be a non-empty string of at most 500 characters."));
      return null;
    }
  }
  if (adapter === "repo.inspect" && Boolean(input.path) === Boolean(input.dir)) {
    problems.push(problem("input_field_invalid", "input", "repo.inspect needs exactly one of path or dir."));
    return null;
  }
  return Object.fromEntries(keys.map(key => [key, input[key].trim()]));
}

/**
 * Build a request envelope and validate it in one step. `now` is injected so the caller owns time.
 */
export function createRequest(input = {}, { now = () => new Date().toISOString() } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "invalid_envelope", problems: [problem("invalid_envelope", null, "A request must be an object.")], envelope: null };
  }
  // A builder that quietly drops an unknown field is the same authorization mistake as a validator
  // that ignores one, so the input object is checked against the contract before anything is derived.
  const unknown = Object.keys(input).filter(key => !ENVELOPE_FIELDS.includes(key));
  if (unknown.length) {
    return {
      ok: false,
      code: "unknown_field",
      problems: unknown.map(key => problem("unknown_field", key, "Field is not part of the contract.")),
      envelope: null
    };
  }
  const missionId = clean(input.missionId, 64) || null;
  const taskKey = clean(input.taskKey, 64) || null;
  const derived = missionId && taskKey ? handoffIdempotencyKey({ missionId, taskKey }) : null;
  const envelope = {
    version: input.version === undefined || input.version === null ? CONTRACT_VERSION : input.version,
    kind: clean(input.kind, 16) || "request",
    direction: clean(input.direction, 32) || "ax_to_nexus",
    missionId,
    taskKey,
    objective: clean(input.objective, OBJECTIVE_MAX),
    role: clean(input.role, 32) || "ax",
    adapter: input.adapter === undefined || input.adapter === null ? null : clean(input.adapter, 64),
    input: input.input === undefined ? null : input.input,
    riskClass: clean(input.riskClass, 32) || (input.adapter ? "read_only" : "reversible_internal"),
    idempotencyKey: clean(input.idempotencyKey, 120) || derived,
    correlationId: clean(input.correlationId, 120) || null,
    priority: input.priority === undefined ? null : input.priority,
    deadline: input.deadline === undefined || input.deadline === null ? null : clean(input.deadline, 40),
    requestedBy: clean(input.requestedBy, 64) || "ax",
    createdAt: clean(input.createdAt, 40) || now()
  };
  if (!envelope.correlationId && envelope.idempotencyKey) {
    envelope.correlationId = correlationIdFor(envelope.idempotencyKey);
  }
  const checked = validateRequest(envelope, { now });
  return { ...checked, envelope: checked.ok ? envelope : null };
}

/**
 * Strict validation. Unknown fields are refused rather than ignored, because an ignored field is a
 * silent authorization mistake.
 */
export function validateRequest(envelope, { now = () => new Date().toISOString() } = {}) {
  const problems = [];
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    return { ok: false, code: "invalid_envelope", problems: [problem("invalid_envelope", null, "An envelope must be an object.")] };
  }
  for (const key of Object.keys(envelope)) {
    if (!ENVELOPE_FIELDS.includes(key)) {
      problems.push(problem("unknown_field", key, "Field is not part of the contract."));
    }
  }
  if (Number(envelope.version) !== CONTRACT_VERSION) {
    problems.push(problem("version_unsupported", "version", "Only contract version " + CONTRACT_VERSION + " is accepted."));
  }
  const kind = clean(envelope.kind, 16);
  if (!ENVELOPE_KINDS.includes(kind)) {
    problems.push(problem("invalid_kind", "kind", "Kind must be one of " + ENVELOPE_KINDS.join(", ") + "."));
  }
  if (kind === "handoff" || kind === "request") {
    if (kind === "handoff" && clean(envelope.direction, 32) !== "ax_to_nexus") {
      problems.push(problem("direction_unsupported", "direction", "A handoff can only travel ax_to_nexus."));
    }
  }
  const direction = directionStatus(envelope.direction);
  if (!direction.ok) {
    problems.push(problem(direction.code, "direction", "Direction " + clean(envelope.direction, 32) + " is not a known, mounted direction."));
  } else if (!direction.supported) {
    problems.push(problem("direction_unsupported", "direction", direction.blocker || "Direction is not implemented."));
  }

  const objective = clean(envelope.objective, OBJECTIVE_MAX);
  if (objective.length < OBJECTIVE_MIN) {
    problems.push(problem("objective_required", "objective", "An objective of at least " + OBJECTIVE_MIN + " characters is required."));
  }
  if (String(envelope.objective ?? "").length > OBJECTIVE_MAX) {
    problems.push(problem("objective_too_long", "objective", "An objective must be at most " + OBJECTIVE_MAX + " characters."));
  }
  if (!ROLE_IDS.includes(clean(envelope.role, 32))) {
    problems.push(problem("role_unknown", "role", "Role must be one of " + ROLE_IDS.join(", ") + "."));
  }
  const riskClass = clean(envelope.riskClass, 32);
  if (!RISK_CLASSES.includes(riskClass)) {
    problems.push(problem("risk_class_unknown", "riskClass", "Risk class must be one of " + RISK_CLASSES.join(", ") + "."));
  }
  const adapter = envelope.adapter === null || envelope.adapter === undefined ? null : clean(envelope.adapter, 64);
  if (adapter && !READ_ONLY_ADAPTER_NAMES.includes(adapter)) {
    problems.push(problem("adapter_not_allowed", "adapter", "Adapter must be one of " + READ_ONLY_ADAPTER_NAMES.join(", ") + "."));
  }
  if (riskClass === "read_only" && !adapter) {
    problems.push(problem("adapter_required_for_read_only", "adapter", "A read-only request must name an approved read-only adapter."));
  }
  const input = validateInput(adapter, envelope.input, problems);

  const key = clean(envelope.idempotencyKey, 120);
  if (!key) {
    problems.push(problem("idempotency_key_required", "idempotencyKey", "A durable request needs an idempotency key."));
  } else {
    const missionId = clean(envelope.missionId, 64);
    const taskKey = clean(envelope.taskKey, 64);
    if (missionId && taskKey) {
      const derived = handoffIdempotencyKey({ missionId, taskKey });
      if (key !== derived) {
        problems.push(problem("idempotency_key_not_deterministic", "idempotencyKey", "A mission task key must be the deterministic handoff key for its mission and task."));
      }
    } else if (!KEY_PATTERN.test(key) || UUID_PATTERN.test(key) || ISO_TIMESTAMP.test(key)) {
      problems.push(problem("idempotency_key_not_deterministic", "idempotencyKey", "The key must be a stable, human-derived identifier, not a random value or a timestamp."));
    }
  }

  if (envelope.priority !== null && envelope.priority !== undefined) {
    const priority = Number(envelope.priority);
    if (!Number.isInteger(priority) || priority < 0 || priority > 100) {
      problems.push(problem("priority_invalid", "priority", "Priority must be an integer from 0 to 100."));
    }
  }
  if (envelope.deadline !== null && envelope.deadline !== undefined) {
    const deadline = String(envelope.deadline);
    const parsed = Date.parse(deadline);
    if (!ISO_TIMESTAMP.test(deadline) || !Number.isFinite(parsed)) {
      problems.push(problem("deadline_malformed", "deadline", "A deadline must be an ISO-8601 UTC timestamp."));
    } else if (parsed <= Date.parse(now())) {
      problems.push(problem("deadline_past", "deadline", "A deadline must be in the future."));
    }
  }
  if (!clean(envelope.correlationId, 120)) {
    problems.push(problem("correlation_required", "correlationId", "A request needs a correlation id for durable conversation references."));
  }

  const first = problems[0] || null;
  return { ok: problems.length === 0, code: first ? first.code : null, problems, input };
}

/**
 * The exact body `POST /ax/command/tasks` accepts. No extra field is emitted, so the engine sees only
 * what the contract validated.
 */
export function toTaskSubmission(envelope, options = {}) {
  const checked = validateRequest(envelope, options);
  if (!checked.ok) return { ok: false, code: checked.code, problems: checked.problems, body: null };
  const body = {
    objective: clean(envelope.objective, OBJECTIVE_MAX),
    role: clean(envelope.role, 32),
    idempotencyKey: clean(envelope.idempotencyKey, 120),
    adapter: envelope.adapter ? clean(envelope.adapter, 64) : null,
    input: checked.input
  };
  if (envelope.priority !== null && envelope.priority !== undefined) body.priority = Number(envelope.priority);
  return {
    ok: true,
    code: null,
    problems: [],
    body,
    taskId: taskIdForKey(body.idempotencyKey),
    handoffKey: clean(envelope.missionId, 64) && clean(envelope.taskKey, 64)
      ? handoffIdempotencyKey({ missionId: envelope.missionId, taskKey: envelope.taskKey })
      : null,
    riskClass: clean(envelope.riskClass, 32)
  };
}

/**
 * A durable task row turned into a report. `kind` follows the task's real state, and a failure keeps
 * its error so the caller can decide to retry; it is never dressed up as a result.
 */
export function fromTask(task, { maxAttempts = CONTRACT_MAX_ATTEMPTS } = {}) {
  if (!task || typeof task !== "object" || !clean(task.id, 120)) {
    return { ok: false, code: "task_unreadable", report: null };
  }
  const status = clean(task.status, 32) || "queued";
  const finished = status === "done" || status === "failed" || status === "cancelled";
  const kind = status === "done" ? "result" : status === "failed" ? "failure" : "progress";
  const attempts = Number.isFinite(Number(task.attempts)) ? Number(task.attempts) : 0;
  const result = task.result && typeof task.result === "object" ? task.result : null;
  const evidence = Array.isArray(result?.evidence) ? result.evidence.map(value => clean(value, 300)).filter(Boolean).slice(0, 20) : [];
  return {
    ok: true,
    code: null,
    report: {
      version: CONTRACT_VERSION,
      kind,
      direction: "nexus_to_ax",
      taskId: clean(task.id, 120),
      status,
      finished,
      objective: clean(task.objective, OBJECTIVE_MAX),
      adapter: task.adapter ? clean(task.adapter, 64) : null,
      idempotencyKey: task.idempotencyKey ? clean(task.idempotencyKey, 120) : null,
      correlationId: task.correlationId ? clean(task.correlationId, 120) : null,
      missionId: task.missionId ? clean(task.missionId, 64) : null,
      taskKey: task.taskKey ? clean(task.taskKey, 64) : null,
      summary: result?.summary ? clean(result.summary, 2000) : null,
      evidence,
      verifiedBy: result?.verifiedBy ? clean(result.verifiedBy, 120) : null,
      completedAt: result?.completedAt ? clean(result.completedAt, 40) : null,
      attempts,
      retryable: status === "failed" && attempts < Math.max(1, Number(maxAttempts) || CONTRACT_MAX_ATTEMPTS),
      error: task.error ? clean(task.error, 1000) : null
    }
  };
}

/** Idempotent communication: the same key must describe the same intent, never a different one. */
export function requestsMatch(a, b) {
  if (!a || !b) return false;
  return clean(a.idempotencyKey, 120) === clean(b.idempotencyKey, 120)
    && clean(a.objective, OBJECTIVE_MAX) === clean(b.objective, OBJECTIVE_MAX)
    && clean(a.role, 32) === clean(b.role, 32)
    && (a.adapter ?? null) === (b.adapter ?? null)
    && JSON.stringify(a.input ?? null) === JSON.stringify(b.input ?? null);
}

/** A compact, machine-readable description of the contract for the cockpit and the docs. */
export function describeContract() {
  return {
    version: CONTRACT_VERSION,
    kinds: ENVELOPE_KINDS,
    riskClasses: RISK_CLASSES,
    readOnlyAdapters: READ_ONLY_ADAPTER_NAMES,
    directions: Object.fromEntries(Object.entries(DIRECTIONS).map(([name, record]) => [name, {
      supported: record.supported === true,
      status: record.status,
      blocker: record.blocker ?? null,
      transport: record.transport ?? null
    }]))
  };
}
