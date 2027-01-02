-- 0024: durable reservation for ChatGPT mission submissions.
--
-- The gateway's nonce store proves a key was used; it cannot prove what payload it carried. This table
-- makes (client_id, idempotency_key) the atomic claim, so a concurrent duplicate cannot create a second
-- mission and a reused key with a different payload is detectable instead of silently deduplicated.
--
-- Staging/non-production only for now. Additive: no existing table is touched.
CREATE TABLE IF NOT EXISTS habitat_ax_chatgpt_submissions (
  client_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  mission_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (client_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS habitat_ax_chatgpt_submissions_mission
  ON habitat_ax_chatgpt_submissions (mission_id);
