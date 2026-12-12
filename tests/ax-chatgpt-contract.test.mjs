import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  attachMission, chatgptOpenApi, hashPayload, reserveSubmission, validateSubmission, CHATGPT_MIGRATION, CHATGPT_SUBMIT_PATH,
  ACCEPTANCE_CLAIM_MIGRATION, acceptanceClaimKey, claimAcceptance, takeoverAcceptanceClaim
} from "../ax-chatgpt-contract.mjs";

function db() {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("../migrations/" + CHATGPT_MIGRATION + ".sql", import.meta.url), "utf8"));
  database.exec(readFileSync(new URL("../migrations/" + ACCEPTANCE_CLAIM_MIGRATION + ".sql", import.meta.url), "utf8"));
  // The takeover statement is conditional on the old mission not existing.
  database.exec("CREATE TABLE IF NOT EXISTS habitat_ax_missions (id TEXT PRIMARY KEY NOT NULL)");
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

test("one commit claim is atomic across clients and keys", async () => {
  const { query } = db();
  const claimKey = acceptanceClaimKey(BODY.delivery);
  const first = await claimAcceptance({ query, claimKey, missionId: "msn_a", clientId: "gw-a", idempotencyKey: "key_a_000000000001" });
  assert.equal(first.ok, true);
  assert.equal(first.claimed, true);
  assert.equal(first.generation, 1);
  assert.equal(typeof first.token, "string");
  const retry = await claimAcceptance({ query, claimKey, missionId: "msn_a", clientId: "gw-a", idempotencyKey: "key_a_000000000001" });
  assert.equal(retry.retry, true);
  assert.equal(retry.claimed, false);
  assert.equal(retry.token, first.token);
  assert.equal(retry.generation, 1);
  const otherKey = await claimAcceptance({ query, claimKey, missionId: "msn_a2", clientId: "gw-a", idempotencyKey: "key_a_000000000002" });
  assert.equal(otherKey.retry, false);
  assert.equal(otherKey.missionId, "msn_a");
  const otherClient = await claimAcceptance({ query, claimKey, missionId: "msn_b", clientId: "gw-b", idempotencyKey: "key_a_000000000001" });
  assert.equal(otherClient.retry, false);
  assert.equal(otherClient.missionId, "msn_a");
  const rows = await query("SELECT COUNT(*) AS n FROM habitat_ax_acceptance_claims");
  assert.equal(Number(rows[0].n), 1);
});

test("concurrent different clients cannot both claim one commit", async () => {
  const { query } = db();
  const claimKey = acceptanceClaimKey(BODY.delivery);
  const results = await Promise.all(Array.from({ length: 8 }, (_, index) => claimAcceptance({
    query, claimKey, missionId: "msn_" + index, clientId: "gw-" + index, idempotencyKey: "key_" + String(index).padStart(16, "0")
  })));
  assert.equal(results.filter(result => result.ok && result.claimed).length, 1, "exactly one caller owns the commit");
  assert.equal(results.filter(result => result.ok && !result.claimed && !result.retry).length, 7);
});

test("a crashed claim can be taken over once with a fence and generation", async () => {
  const { query } = db();
  const claimKey = acceptanceClaimKey(BODY.delivery);
  const first = await claimAcceptance({ query, claimKey, missionId: "msn_old", clientId: "gw-a", idempotencyKey: "old_key_0000000001", now: () => "2026-12-09T20:00:00.000Z" });
  const wrong = await takeoverAcceptanceClaim({
    query, claimKey, previousMissionId: "msn_other", previousClientId: "gw-a", previousCreatedAt: "2026-12-09T20:00:00.000Z",
    previousToken: first.token, previousGeneration: first.generation,
    missionId: "msn_new", clientId: "gw-b", idempotencyKey: "new_key_0000000001", now: () => "2026-12-09T21:00:00.000Z"
  });
  assert.equal(wrong.ok, false);
  const taken = await takeoverAcceptanceClaim({
    query, claimKey, previousMissionId: "msn_old", previousClientId: "gw-a", previousCreatedAt: "2026-12-09T20:00:00.000Z",
    previousToken: first.token, previousGeneration: first.generation,
    missionId: "msn_new", clientId: "gw-b", idempotencyKey: "new_key_0000000001", now: () => "2026-12-09T21:00:00.000Z"
  });
  assert.equal(taken.ok, true);
  assert.equal(taken.generation, 2);
  assert.notEqual(taken.token, first.token);
  const stale = await takeoverAcceptanceClaim({
    query, claimKey, previousMissionId: "msn_old", previousClientId: "gw-a", previousCreatedAt: "2026-12-09T20:00:00.000Z",
    previousToken: first.token, previousGeneration: first.generation,
    missionId: "msn_stale", clientId: "gw-c", idempotencyKey: "stale_key_00000001", now: () => "2026-12-09T22:00:00.000Z"
  });
  assert.equal(stale.ok, false, "the old fence cannot take the claim again");
  const after = await claimAcceptance({ query, claimKey, missionId: "msn_new2", clientId: "gw-c", idempotencyKey: "new_key_0000000002" });
  assert.equal(after.missionId, "msn_new");
  assert.equal(after.retry, false);
  assert.equal(after.generation, 2);
});

test("takeover refuses when the claimed mission already exists", async () => {
  const { query } = db();
  const claimKey = acceptanceClaimKey(BODY.delivery);
  const first = await claimAcceptance({ query, claimKey, missionId: "msn_exists", clientId: "gw-a", idempotencyKey: "existing_key_000001" });
  await query("INSERT INTO habitat_ax_missions (id) VALUES (?)", ["msn_exists"]);
  const taken = await takeoverAcceptanceClaim({
    query, claimKey, previousMissionId: "msn_exists", previousClientId: "gw-a", previousCreatedAt: first.createdAt,
    previousToken: first.token, previousGeneration: first.generation,
    missionId: "msn_second", clientId: "gw-b", idempotencyKey: "second_key_0000001"
  });
  assert.equal(taken.ok, false, "a mission that exists cannot be taken over");
  const row = (await query("SELECT mission_id, generation FROM habitat_ax_acceptance_claims WHERE claim_key = ?", [claimKey]))[0];
  assert.equal(row.mission_id, "msn_exists");
  assert.equal(Number(row.generation), 1);
});

test("a missing claim table fails closed instead of accepting", async () => {
  const database = new DatabaseSync(":memory:");
  const query = async (sql, params = []) => database.prepare(sql).all(...params);
  const result = await claimAcceptance({ query, claimKey: acceptanceClaimKey(BODY.delivery), missionId: "msn", clientId: "gw", idempotencyKey: "key_0000000000001" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "acceptance_claim_unavailable");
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
  assert.equal(filtered.paths["/ax/v1/missions"].post, undefined, "the general intake is not in the ChatGPT contract");
  assert.ok(filtered.paths["/ax/v1/missions"].get, "mission listing stays available");
  assert.ok(filtered.paths[CHATGPT_SUBMIT_PATH].post, "the fenced submit path is available");
  assert.equal(paths.some(path => path.includes("decision") || path.includes("recover") || path.includes("supervisor")), false);
  assert.ok(filtered.components?.securitySchemes?.bearerAuth, "bearer auth stays the scheme");
});
