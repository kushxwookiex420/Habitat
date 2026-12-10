import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  attachMission, chatgptOpenApi, hashPayload, reserveSubmission, validateSubmission, CHATGPT_MIGRATION, CHATGPT_SUBMIT_PATH
} from "../ax-chatgpt-contract.mjs";

function db() {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("../migrations/" + CHATGPT_MIGRATION + ".sql", import.meta.url), "utf8"));
  const query = async (sql, params = []) => {
    const statement = database.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
  return { database, query };
}

const BODY = {
  idempotencyKey: "chatgpt-test-0001-abcd",
  spec: { objective: "Summarise the repository layout without changing anything", acceptanceCriteria: ["A read-only summary exists"] },
  delivery: { kind: "ci.status", commit: "a46f6dc27eaf0205e1b36a429613534350ed1432" }
};

test("submission shape is validated before anything is written", () => {
  assert.equal(validateSubmission({ spec: BODY.spec }).code, "idempotency_key_invalid");
  assert.equal(validateSubmission({ idempotencyKey: BODY.idempotencyKey, ...BODY.spec }).code, "spec_required");
  assert.equal(validateSubmission({ idempotencyKey: BODY.idempotencyKey, spec: { objective: "short" } }).code, "objective_required");
  const ok = validateSubmission(BODY);
  assert.equal(ok.ok, true);
  assert.equal(ok.payloadHash.length, 64);
});

test("a submission must name work the worker can run", () => {
  assert.equal(validateSubmission({ idempotencyKey: BODY.idempotencyKey, spec: BODY.spec }).code, "delivery_required");
  assert.equal(validateSubmission({ ...BODY, delivery: { kind: "deploy", commit: "a".repeat(40) } }).code, "delivery_kind_unsupported");
  assert.equal(validateSubmission({ ...BODY, delivery: { kind: "ci.status", commit: "not-a-sha" } }).code, "delivery_commit_invalid");
  assert.equal(validateSubmission({ ...BODY, delivery: { kind: "ci.status", commit: "a".repeat(40) } }).ok, true);
});

test("a changed delivery is a payload change, not a replay", () => {
  const first = validateSubmission(BODY);
  const second = validateSubmission({ ...BODY, delivery: { kind: "ci.status", commit: "b".repeat(40) } });
  assert.notEqual(first.payloadHash, second.payloadHash);
});

test("a first submission claims the key; the same payload replays the same mission", async () => {
  const { query } = db();
  const first = await reserveSubmission({ query, clientId: "chatgpt-staging", ...validateSubmission(BODY), idempotencyKey: BODY.idempotencyKey, payloadHash: validateSubmission(BODY).payloadHash });
  assert.equal(first.ok, true);
  assert.equal(first.replay, false);
  assert.equal(first.missionId, null);
  const attached = await attachMission({ query, clientId: "chatgpt-staging", idempotencyKey: BODY.idempotencyKey, missionId: "msn_1" });
  assert.deepEqual(attached, { ok: true, attached: true });
  const idempotentAttach = await attachMission({ query, clientId: "chatgpt-staging", idempotencyKey: BODY.idempotencyKey, missionId: "msn_1" });
  assert.deepEqual(idempotentAttach, { ok: true, attached: false });

  const again = await reserveSubmission({ query, clientId: "chatgpt-staging", idempotencyKey: BODY.idempotencyKey, payloadHash: validateSubmission(BODY).payloadHash });
  assert.equal(again.replay, true);
  assert.equal(again.missionId, "msn_1");
});

test("attachment refuses to report success when a reservation points at another mission", async () => {
  const { query } = db();
  const payload = validateSubmission(BODY);
  await reserveSubmission({ query, clientId: "chatgpt-staging", idempotencyKey: payload.idempotencyKey, payloadHash: payload.payloadHash });
  assert.equal((await attachMission({ query, clientId: "chatgpt-staging", idempotencyKey: payload.idempotencyKey, missionId: "msn_1" })).ok, true);
  const conflict = await attachMission({ query, clientId: "chatgpt-staging", idempotencyKey: payload.idempotencyKey, missionId: "msn_2" });
  assert.deepEqual(conflict, { ok: false, code: "reservation_mission_mismatch" });
});

test("the same key with a different payload is a conflict, not a dedupe", async () => {
  const { query } = db();
  const original = validateSubmission(BODY);
  await reserveSubmission({ query, clientId: "chatgpt-staging", idempotencyKey: original.idempotencyKey, payloadHash: original.payloadHash });
  const changed = validateSubmission({ ...BODY, spec: { ...BODY.spec, objective: "A completely different objective for the same key" } });
  const result = await reserveSubmission({ query, clientId: "chatgpt-staging", idempotencyKey: changed.idempotencyKey, payloadHash: changed.payloadHash });
  assert.equal(result.ok, false);
  assert.equal(result.code, "idempotency_conflict");
});

test("idempotency is isolated per client", async () => {
  const { query } = db();
  const payload = validateSubmission(BODY);
  const one = await reserveSubmission({ query, clientId: "chatgpt-staging", idempotencyKey: payload.idempotencyKey, payloadHash: payload.payloadHash });
  assert.equal(one.ok, true);
  const other = await reserveSubmission({ query, clientId: "some-other-client", idempotencyKey: payload.idempotencyKey, payloadHash: payload.payloadHash });
  assert.equal(other.ok, true);
  assert.equal(other.claimed, true);
});

test("concurrent identical submissions cannot create a second claim", async () => {
  const { query } = db();
  const payload = validateSubmission(BODY);
  const results = await Promise.all(Array.from({ length: 8 }, () => reserveSubmission({
    query, clientId: "chatgpt-staging", idempotencyKey: payload.idempotencyKey, payloadHash: payload.payloadHash
  })));
  assert.equal(results.every(item => item.ok), true);
  assert.equal(results.filter(item => item.claimed).length, 1, "exactly one caller owns the key");
  const rows = await query("SELECT COUNT(*) AS n FROM habitat_ax_chatgpt_submissions");
  assert.equal(Number(rows[0].n), 1);
});

test("a claim without a mission id is resumable by the same client", async () => {
  const { query } = db();
  const payload = validateSubmission(BODY);
  await reserveSubmission({ query, clientId: "chatgpt-staging", idempotencyKey: payload.idempotencyKey, payloadHash: payload.payloadHash });
  const resumed = await reserveSubmission({ query, clientId: "chatgpt-staging", idempotencyKey: payload.idempotencyKey, payloadHash: payload.payloadHash });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.resume, true);
  assert.equal(resumed.missionId, null);
});

test("payload hashing is order-independent but content-sensitive", () => {
  assert.equal(hashPayload({ a: 1, b: 2 }), hashPayload({ b: 2, a: 1 }));
  assert.notEqual(hashPayload({ a: 1 }), hashPayload({ a: 2 }));
});

test("the ChatGPT document advertises only the four allowed operations", async () => {
  const { OPENAPI } = await import("../ax-gateway.mjs");
  const filtered = chatgptOpenApi(OPENAPI);
  const paths = Object.keys(filtered.paths);
  assert.deepEqual(paths.sort(), ["/ax/v1/missions", "/ax/v1/missions/{id}", "/ax/v1/status", CHATGPT_SUBMIT_PATH].sort());
  assert.equal(paths.some(path => path.includes("decision") || path.includes("recover") || path.includes("supervisor")), false);
  assert.ok(filtered.components?.securitySchemes?.bearerAuth, "bearer auth stays the scheme");
});
