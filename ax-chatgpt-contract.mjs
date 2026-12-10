/**
 * The ChatGPT-facing contract.
 *
 * ChatGPT Actions cannot compute a live timestamp or a single-use nonce, so the gateway's POST replay
 * guard is unusable for a connector. This module keeps that guard intact and gives the connector one
 * adapted route whose replay protection is an idempotency key carried in the JSON body, claimed
 * atomically in `habitat_ax_chatgpt_submissions`.
 *
 * Rules:
 *   - the claim is (client_id, idempotency_key); a concurrent duplicate cannot insert twice;
 *   - same key + same payload returns the original mission (replay);
 *   - same key + different payload is a conflict, never a silent dedupe;
 *   - a claim row with no mission id is a crash between claim and creation, so the same client may resume it.
 */

import crypto from "node:crypto";

export const CHATGPT_MIGRATION = "0024_chatgpt_submissions";
export const CHATGPT_SUBMIT_PATH = "/ax/v1/chatgpt/missions";
export const CHATGPT_SPEC_PATH = "/ax/v1/chatgpt/openapi.json";
export const CHATGPT_VISIBLE_PATHS = Object.freeze([
  "/ax/v1/status",
  "/ax/v1/missions",
  "/ax/v1/missions/{id}",
  CHATGPT_SUBMIT_PATH
]);
export const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,128}$/;

export function hashPayload(value) {
  const stable = (input) => {
    if (Array.isArray(input)) return "[" + input.map(stable).join(",") + "]";
    if (input && typeof input === "object") {
      return "{" + Object.keys(input).sort().map(key => JSON.stringify(key) + ":" + stable(input[key])).join(",") + "}";
    }
    return JSON.stringify(input ?? null);
  };
  return crypto.createHash("sha256").update(stable(value)).digest("hex");
}

/** Shape validation before anything is written. Returns a code, never a credential or payload echo. */
export function validateSubmission(body) {
  const value = body && typeof body === "object" ? body : {};
  const key = String(value.idempotencyKey || "").trim();
  if (!IDEMPOTENCY_KEY.test(key)) return { ok: false, code: "idempotency_key_invalid" };
  if (!value.spec || typeof value.spec !== "object" || Array.isArray(value.spec)) {
    return { ok: false, code: "spec_required" };
  }
  const spec = value.spec;
  const objective = String(spec.objective || "").trim();
  if (objective.length < 10) return { ok: false, code: "objective_required" };
  const acceptanceCriteria = spec.acceptanceCriteria;
  if (!Array.isArray(acceptanceCriteria) || acceptanceCriteria.length === 0) {
    return { ok: false, code: "acceptance_criteria_required" };
  }
  // A submission is only accepted when it names work the unattended worker can actually run.
  // `ci.status` is the one deterministic handler; unsupported work is refused before anything is
  // written, so no mission is left without a task it could never execute.
  const delivery = value.delivery;
  if (!delivery || typeof delivery !== "object" || Array.isArray(delivery)) {
    return { ok: false, code: "delivery_required" };
  }
  const kind = String(delivery.kind || "").trim();
  if (kind !== "ci.status") return { ok: false, code: "delivery_kind_unsupported" };
  const commit = String(delivery.commit || "").trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(commit)) return { ok: false, code: "delivery_commit_invalid" };
  const normalizedDelivery = { kind, commit };
  return {
    ok: true,
    idempotencyKey: key,
    payloadHash: hashPayload({ objective, acceptanceCriteria, project: spec.project || null, tasks: spec.tasks || null, constraints: spec.constraints || null, delivery: normalizedDelivery }),
    spec: { objective, acceptanceCriteria, project: spec.project, tasks: spec.tasks, constraints: spec.constraints },
    delivery: normalizedDelivery
  };
}

/**
 * Claim the key, then decide replay vs conflict. The INSERT is the only atomic step that matters: whoever
 * inserts owns the key, and everyone else reads the winner's row.
 */
export async function reserveSubmission({ query, clientId, idempotencyKey, payloadHash, now = () => new Date().toISOString() } = {}) {
  if (!clientId || !idempotencyKey || !payloadHash) return { ok: false, code: "reservation_arguments_required" };
  const at = now();
  // RETURNING is important here: the production D1 row adapter returns rows, not DML metadata.
  // A returned row is an unambiguous indication that this request inserted the claim.
  const inserted = await query(
    "INSERT INTO habitat_ax_chatgpt_submissions (client_id, idempotency_key, payload_hash, mission_id, created_at) " +
    "VALUES (?, ?, ?, NULL, ?) ON CONFLICT (client_id, idempotency_key) DO NOTHING RETURNING client_id",
    [clientId, idempotencyKey, payloadHash, at]
  );
  const claimed = Array.isArray(inserted) && inserted.length === 1;
  const rows = await query(
    "SELECT client_id, idempotency_key, payload_hash, mission_id FROM habitat_ax_chatgpt_submissions WHERE client_id = ? AND idempotency_key = ? LIMIT 1",
    [clientId, idempotencyKey]
  );
  const row = rows?.[0];
  if (!row) return { ok: false, code: "reservation_unavailable" };
  if (row.payload_hash !== payloadHash) return { ok: false, code: "idempotency_conflict" };
  if (row.mission_id) return { ok: true, replay: true, missionId: row.mission_id, claimed };
  return { ok: true, replay: false, missionId: null, claimed, resume: !claimed };
}

export async function attachMission({ query, clientId, idempotencyKey, missionId } = {}) {
  const expectedMissionId = String(missionId || "");
  if (!expectedMissionId || !clientId || !idempotencyKey) {
    return { ok: false, code: "reservation_attachment_arguments_required" };
  }
  const updated = await query(
    "UPDATE habitat_ax_chatgpt_submissions SET mission_id = ? WHERE client_id = ? AND idempotency_key = ? AND mission_id IS NULL RETURNING mission_id",
    [expectedMissionId, clientId, idempotencyKey]
  );
  // D1's row adapter exposes RETURNING rows but intentionally strips DML metadata. Always read
  // the reservation back: zero updated rows is valid only when it already points at this mission.
  const rows = await query(
    "SELECT mission_id FROM habitat_ax_chatgpt_submissions WHERE client_id = ? AND idempotency_key = ? LIMIT 1",
    [clientId, idempotencyKey]
  );
  const row = rows?.[0];
  if (!row) return { ok: false, code: "reservation_not_found" };
  if (row.mission_id !== expectedMissionId) {
    return { ok: false, code: "reservation_mission_mismatch" };
  }
  return { ok: true, attached: Array.isArray(updated) && updated.length === 1 };
}

/** The filtered document: only these four operations are advertised, whatever the gateway can do. */
export function chatgptOpenApi(source) {
  const paths = {};
  for (const path of CHATGPT_VISIBLE_PATHS) {
    if (source?.paths?.[path]) paths[path] = source.paths[path];
  }
  // The adapted submit route has no gateway equivalent (the gateway's POST requires nonce/timestamp
  // headers a ChatGPT Action cannot produce), so its contract is declared here rather than copied.
  paths[CHATGPT_SUBMIT_PATH] = {
    post: {
      tags: ["chatgpt"],
      operationId: "submitChatgptMission",
      summary: "Submit one mission with an idempotency key; a 202 is acceptance, not completion",
      description: "Requires missions:write. Reuse the same idempotencyKey with the same payload to replay the original mission; a different payload with the same key returns 409.",
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["idempotencyKey", "spec", "delivery"],
              properties: {
                idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9_-]{16,128}$" },
                spec: {
                  type: "object",
                  required: ["objective", "acceptanceCriteria"],
                  properties: {
                    objective: { type: "string", minLength: 10 },
                    acceptanceCriteria: { type: "array", items: { type: "string" }, minItems: 1 },
                    project: { type: "string" },
                    tasks: { type: "array", items: { type: "object" } },
                    constraints: { type: "array", items: { type: "string" } }
                  }
                },
                delivery: {
                  type: "object",
                  required: ["kind", "commit"],
                  properties: {
                    kind: { type: "string", enum: ["ci.status"] },
                    commit: { type: "string", pattern: "^[0-9a-fA-F]{7,40}$" }
                  },
                  description: "The durable task the unattended worker must run. Only the deterministic ci.status handler is accepted."
                }
              }
            }
          }
        }
      },
      responses: {
        202: { description: "Accepted or replayed; body carries the mission id, the linked task id and its delivery state" },
        401: { description: "Missing or invalid bearer credential" },
        403: { description: "Bearer credential lacks missions:write" },
        400: { description: "Invalid idempotency key or mission specification" },
        409: { description: "Idempotency key already used with a different payload" },
        429: { description: "Integration client rate limit exceeded" },
        500: { description: "Unexpected gateway handler failure" },
        503: { description: "Mission runtime or reservation storage unavailable" }
      }
    }
  };
  return {
    ...source,
    info: {
      ...(source?.info || {}),
      title: "Habitat — ChatGPT operations",
      description: "Read Habitat status and missions, and submit one mission with an idempotency key. Approval, recovery, deployment and device operations are deliberately absent."
    },
    paths
  };
}
