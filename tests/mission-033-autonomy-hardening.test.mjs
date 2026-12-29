import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { redactSensitiveText } from "../ax-log-redaction.mjs";
import { createAutonomyProofLedgerProvider } from "../ax-autonomy-proof.mjs";
import { validatePublicStoreUrl } from "../scripts/droppilot-income-cycle.mjs";

test("log redaction removes Basic and Digest authorization credentials, not only the scheme", () => {
  const basic = redactSensitiveText("Authorization: Basic dXNlcjpwYXNz");
  assert.equal(basic.includes("dXNlcjpwYXNz"), false, basic);
  assert.match(basic, /Authorization: \[REDACTED\]/);
  const digest = redactSensitiveText("Authorization: Digest username=abc, response=deadbeef");
  assert.equal(digest.includes("deadbeef"), false, digest);
  assert.equal(digest.includes("username=abc"), false, digest);
  const bearer = redactSensitiveText("Authorization: Bearer abcdef123456");
  assert.equal(bearer.includes("abcdef123456"), false, bearer);
  const standalone = redactSensitiveText("proxy said Basic dXNlcjpwYXNz and stopped");
  assert.equal(standalone.includes("dXNlcjpwYXNz"), false, standalone);
});

test("autonomy proof ledger reads the real task-delivery schema through last_error", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  const evidence = { kind: "autonomy.proof", taskId: "tsk_sqlite_ledger", artifact: { durable: true, sha256: "d".repeat(64) } };
  db.prepare(
    "INSERT INTO habitat_ax_task_deliveries " +
    "(delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, mission_id, last_error, created_at, updated_at) " +
    "VALUES (?, 'github', 'delivery-1', '1', 1, 'autonomy.proof', ?, 'completed', 1, 'msn_sqlite_ledger', ?, ?, ?)"
  ).run("tsk_sqlite_ledger", "/habitat-task autonomy.proof " + "e".repeat(40), JSON.stringify(evidence), "2026-12-29T00:00:00.000Z", "2026-12-29T00:01:00.000Z");
  const provider = createAutonomyProofLedgerProvider({
    repositoryProvider: () => ({
      async query(sql, params = []) { return db.prepare(sql).all(...params); }
    })
  });
  const latest = await provider();
  assert.equal(latest.observed, true);
  assert.equal(latest.available, true);
  assert.equal(latest.taskId, "tsk_sqlite_ledger");
  assert.equal(latest.evidence.artifact.sha256, evidence.artifact.sha256);
  db.close();
});

test("public catalog fetch is restricted to the approved Shopify origin", () => {
  assert.equal(validatePublicStoreUrl("https://2tanuk-yx.myshopify.com"), "https://2tanuk-yx.myshopify.com");
  assert.equal(validatePublicStoreUrl("https://2tanuk-yx.myshopify.com/"), "https://2tanuk-yx.myshopify.com");
  assert.throws(() => validatePublicStoreUrl("http://2tanuk-yx.myshopify.com"), /approved https Shopify/);
  assert.throws(() => validatePublicStoreUrl("https://example.com"), /host is not approved/);
  assert.throws(() => validatePublicStoreUrl("https://2tanuk-yx.myshopify.com/products.json"), /bare store origin/);
  assert.throws(() => validatePublicStoreUrl("https://user:pass@2tanuk-yx.myshopify.com"), /approved https Shopify/);
});
