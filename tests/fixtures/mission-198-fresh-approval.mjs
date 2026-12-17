import { DatabaseSync } from "node:sqlite";
import { createMissionRepository } from "../../d1-mission-repository.mjs";
import { createMissionEngine } from "../../ax-mission-engine.mjs";
import { createOwnerAttestation } from "../../ax-owner-attestation.mjs";
import { runningControls } from "../helpers/running-controls.mjs";

// Fresh child process for Mission 198: opens the durable file database and retries one committed
// approval. No in-memory replay cache or engine instance is shared with the parent.
const payload = JSON.parse(process.argv[2]);
const db = new DatabaseSync(payload.dbPath);
const query = async (sql, params = []) => {
  const text = String(sql);
  if (/^\s*select/i.test(text) || /\breturning\b/i.test(text)) return db.prepare(text).all(...params);
  db.prepare(text).run(...params);
  return [];
};
const quiet = { log() {}, warn() {}, error() {} };
try {
  const store = createMissionRepository({ query, now: () => payload.at });
  const ownerVerifier = createOwnerAttestation({ secret: payload.secret, now: () => Date.parse(payload.at) });
  const engine = createMissionEngine({
    controls: runningControls(),
    store,
    workforce: { assign: async () => ({ ok: false }), agents: () => [], agent: () => null },
    ownerVerifier,
    verifyOwnerDevice: async (deviceId, token) => deviceId === payload.deviceId && token === payload.deviceToken,
    ownerDeviceIds: [payload.deviceId],
    now: () => payload.at,
    log: quiet
  });
  const result = await engine.approve({
    missionId: payload.missionId,
    decision: "approve",
    by: "owner",
    approvalId: payload.approvalId,
    attestation: payload.attestation,
    reason: "fresh process committed retry"
  });
  process.stdout.write(JSON.stringify(result));
} finally {
  db.close();
}
