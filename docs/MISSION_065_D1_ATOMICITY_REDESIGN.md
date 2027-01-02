# Mission 065 — Guaranteed D1 Atomicity Redesign

- Mission: `AX-NEXUS-M065-D1-ATOMICITY-REDESIGN`
- Date: 2027-01-02 UTC
- Branch: `mission/ax-d1-atomicity-redesign-065`
- Base / records head: `62bdc78d8228a2d58f378cf885953842bc6f3cfb`
- Prior source head: `d3f3318e4baf9e281dc76de6496d7c4b5b629708`
- Source commits: `3705f60c2e56a4bd9c262f45194d5497cd920527` (implementation and tests) and `9e3dcde64e39081a5b62a139bc5f2349715a8011` (Node 22 timeout-test fix)
- Final source head: `9e3dcde64e39081a5b62a139bc5f2349715a8011`
- Verdict: **READY_FOR_FINAL_ATOMICITY_REVIEW**
- Scope: source-only. No migration applied, no Worker deployed, no route called, no D1 write, no live rotation.

## 1. Reconciliation

- Verified starting branch `mission/ax-credential-rotation-hardening-063` matched expected records head `62bdc78d8228a2d58f378cf885953842bc6f3cfb`; prior source commit `d3f3318e4baf9e281dc76de6496d7c4b5b629708` was present in history.
- Verified remote heads during reconciliation: `mission/ax-credential-rotation-hardening-063` = `62bdc78d8228a2d58f378cf885953842bc6f3cfb`, `staging/integration` = `7be5332d5681221377422029eb9a53efb9032928`, `mission/ax-mobile-heartbeat-055` = `da2d2b18e1912ccef80e5a074502f82eb80dd1fc`.
- Read canonical records (`MISSION-035/MASTER-REGISTER.md`, `AX_CONTINUITY.md`, `docs/MISSION_LEDGER.md`) and Missions 061–064. Inspected migration `0040`, rotation route, D1 REST adapter, nonce state machine, audit writer, and existing workflow configuration.
- Created isolated branch `mission/ax-d1-atomicity-redesign-065` from the records head. No history rewritten; staging branch untouched.

## 2. Runtime and architecture options

Render runs Node and uses D1 over the Cloudflare REST API; it has no Cloudflare D1 binding. Cloudflare's official D1 Worker API documents the binding transaction guarantee:

> D1 runs the statements in order in one SQLite transaction and commits them together. If a statement fails or D1 cannot commit the transaction, none of the changes in the batch take effect.

Source: [Cloudflare D1 Worker API — `D1Database.batch()`](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch), page last modified 2026-12-08, verified 2027-01-02. The same page warns that an `UPDATE` matching 0 rows succeeds and does not roll back; the predicate design and result-set checks below account for that.

| Option | Evaluation | Decision |
| --- | --- | --- |
| A. Dedicated staging Cloudflare Worker using `env.DB.batch([...])` | Binding transaction guarantee is explicitly documented for the actual runtime. Keeps Render's existing auth, attestation, nonce, audit and delivery flow; only the coupled token/nonce write moves to the Worker. | **Selected** |
| B. Single SQL statement or trigger | Would require changing the existing `habitat_paired_devices` table or adding an auxiliary hash table/trigger, expanding schema and migration risk beyond the smallest safe change. | Rejected |
| C. Another transaction path in current Render runtime | Render has no D1 binding; the D1 REST batch path remains unproven (Mission 064 blocker). No other supported transaction primitive is available to Render. | Rejected |

## 3. Selected design

### Responsibility split

The Worker owns only the atomic pair in one `env.DB.batch([...])` call:

1. `UPDATE habitat_paired_devices SET token_hash = ? WHERE device_id = ? AND revoked_at IS NULL AND token_hash = ? AND EXISTS (...)` with `RETURNING device_id`.
2. `UPDATE habitat_ax_owner_device_rotation_nonces SET outcome = 'rotated_unaudited', rotated_at = ? WHERE rotation_id = ? AND owner_device_id = ? AND outcome = 'consumed' AND EXISTS (...)` with `RETURNING rotation_id`.

The second predicate requires the device to hold the new hash, and the nonce must still be `consumed` for the same rotation and owner device. The Worker requires an array of two successful results with exactly one expected `RETURNING` row each. If both changed, it returns 200 `{ok:true}`. If neither changed, it returns 409 `rotation_conflict`. Any mixed/ambiguous result or batch failure returns 503 (`rotation_outcome_not_recorded` or `rotation_transaction_failed`) with no credential delivery. Under the route flow the repository reads the current database hash as `previousTokenHash` and the route generates a fresh random `nextTokenHash`; equal hashes are rejected by both client and Worker. D1 rolls back a batch on a statement or commit failure, but a zero-row `UPDATE` succeeds and does not roll back; a mixed result is rejected at the application response layer (503), not by database rollback. Mission 066 clarifies this distinction and adds adversarial result-shape and environment tests.

Render retains all surrounding controls:

- Exact staging target guard, operator/Ax service authentication, owner allowlist, device-bound canonical statement, active-key owner attestation with replay nonce.
- Single guarded `consumeRotationNonce` INSERT before token generation.
- Security-event recording, `markRotationAudited` / `markRotationAuditFailed`, and one-time no-store credential response.
- New precheck: `store.rotationReady === false` returns 503 `owner_rotation_unavailable` before device checks or nonce consumption.
- D1 REST adapter now only reads the current hash and delegates the coupled update to the Worker. The unproven REST `batch` helper and request path are removed.
- Migration `0040` schema is unchanged; comments now describe the Worker binding transaction. It remains unapplied.

### Service-to-Worker authentication and pins

- Worker route: `POST /rotate` only; static JSON responses; no query string; body limit 4096 bytes; exact five string fields; SHA-256 hex validation; rotation ID/device ID/timestamp validation.
- Render client pins `HABITAT_ROTATION_WORKER_URL` to `https://habitat-staging-owner-rotation.<label>.workers.dev` with no path, query, userinfo, or redirects. URL and shared token must both be configured; token min length 32.
- Shared service token sent as `Authorization: Bearer <HABITAT_ROTATION_WORKER_TOKEN>`; Worker compares in constant time.
- Worker refuses before D1 when `HABITAT_ENVIRONMENT` is not `staging`, when the database ID is the production ID `3a906029-bc64-4e2a-b648-163e34a2d502`, when it differs from staging `0fdf1ac9-65a3-4e83-8042-f3fa52282068`, when declared staging ID or production guard mismatches, when the secret is missing/short, or when the `DB` binding is missing.
- `wrangler.toml` binds only the established staging database `ax-nexus-habitat-nonprod` (`0fdf1ac9-65a3-4e83-8042-f3fa52282068`) as `DB`; it omits `preview_database_id`, omits any secret value, and omits `migrations_dir` so a future deploy cannot apply migration `0040`. Mission 066 corrected the binding label from `habitat-staging` to the established database name. The secret is set only by `wrangler secret put` after separate approval.
- Worker has no KV, R2, AI, service bindings, outbound `fetch`, or logging. It receives only two hashes, device ID, rotation ID and timestamp — never a raw credential.
- Client timeout defaults to 10 seconds, bounded to 100–30,000 ms, with `AbortController`; one attempt only, no automatic retry, `redirect: "error"`. Errors are generic and contain no token, hash, URL or credential.
- Existing Cloudflare API token is documented as lacking Workers Scripts permission; this mission does not broaden it. Deployment and a least-privilege deployment token remain separate gates.

### Failure semantics

| Condition | Durable state | Route result |
| --- | --- | --- |
| Normal | Device hash replaced and nonce `rotated_unaudited`/`rotated_at` committed together; security event stored; nonce `audited` | 200 with one new credential; old credential invalid; metadata/device identity preserved |
| Worker batch failure / rollback | Old hash remains; nonce stays `consumed` (no release path) | 503 `owner_rotation_unavailable`, no credential; replay refused; fresh proof required |
| Worker/runtime transport or timeout | Ambiguous; either rollback or committed state above | 503, no credential; no automatic retry; replay refused; fresh proof required |
| Response loss after Worker commit | New hash installed; nonce `rotated_unaudited`; old credential invalid | 503, no credential delivered; replay refused; no second credential for same proof |
| Audit persistence failure | Token changed; nonce `audit_failed` best effort | 503 `rotation_audit_incomplete`, no credential; replay refused |
| Final audit mark failure | Token changed; nonce `rotated_unaudited` | 503 `rotation_audit_incomplete`, no credential |
| Concurrent rotation / conflict | One winner; losing nonce stays `consumed`; losing hash not installed | 409 `rotation_conflict` or 503, no credential |
| Worker unconfigured | Nothing consumed or changed; zero fetches | 503 before device/nonce work |
| Wrong staging DB / production DB | Nothing written; zero D1 batch calls | 403 |
| Audit persistence failure before delivery | No token returned until `audited` | 503 |

No plaintext credential is persisted or logged. Android identity and Keystore code are unchanged in this mission; the paired device ID, pairing timestamps, metadata and existing Keystore handling remain intact.

## 4. Source files

Source commit `3705f60c` (13 files): `.github/staging-d1-workflow-policy.json`, `.github/workflows/owner-rotation-worker-ci.yml`, `ax-rotation-worker-client.mjs`, `d1-device-command-repository.mjs`, `device-command-bridge.mjs`, `migrations/0040_ax_owner_device_rotation.sql`, `package.json`, `tests/mission-062-owner-credential-rotation.test.mjs`, `tests/mission-063-credential-rotation-hardening.test.mjs`, `tests/mission-064-final-security-closeout.test.mjs`, `tests/mission-065-d1-atomicity-redesign.test.mjs`, `workers/owner-credential-rotation/src/index.mjs`, `workers/owner-credential-rotation/wrangler.toml`. Source commit `9e3dcde6` removes `timer.unref()` from the Worker client timeout after the first Node 22 CI run exposed an unresolved-promise test event-loop exit. Documentation and canonical records are in the separate records commit (child of source commits).

## 5. Adversarial test evidence

New `tests/mission-065-d1-atomicity-redesign.test.mjs` (12 tests):

- `M065-W01`: staging/production/declared DB/guard pins, missing binding/secret, constant-time service auth, path/method/query/body/size validation, zero D1 calls on rejection, config has one staging binding and no secret.
- `M065-W02`: one `env.DB.batch` call with two statements commits token hash and nonce `rotated_unaudited`/`rotated_at`; old hash gone; new hash installed; unrelated device and timestamps/metadata unchanged; response contains neither hash.
- `M065-W03`: failure after first statement rolls back first statement; batch/runtime rejection leaves old hash and nonce `consumed` consistent; later success works.
- `M065-W04`: two concurrent rotations produce one 200 and one 409; one nonce `rotated_unaudited`, loser `consumed`; only winner hash installed.
- `M065-W05`: replaying a committed Worker payload returns 409 and does not change state or `rotated_at` twice.
- `M065-C01`: client URL pin accepts only exact Worker origin; rejects HTTP/other host/path/query/userinfo; sends only five fields in Bearer-authenticated POST with `redirect:"error"`; maps conflicts; generic errors leak no token/hash/URL; missing/short config performs no fetch; timeout aborts and never retries.
- `M065-R01`: D1 adapter reports `rotationReady:false` and rejects with zero REST queries when Worker is missing; configured path performs only a `SELECT token_hash` then delegates to Worker, never a REST batch.
- `M065-R02`: end-to-end route + real Worker handler + local SQLite-backed D1 binding: commits once, returns one no-store credential, old invalid/new valid, metadata preserved, nonce `audited`, one security event, replay 403, no credential material in logs/response/event/nonce rows.
- `M065-R03`: audit append failure returns 503 `rotation_audit_incomplete`, no token, nonce `audit_failed`, old invalid, replay refused.
- `M065-R04`: response loss after commit returns 503 without credential, old invalid, nonce `rotated_unaudited`, replay refused, fresh proof required; fresh proof yields one audited rotation.
- `M065-R05`: batch rollback leaves old credential valid and nonce `consumed`; replay same proof refused; fresh proof recovers and rotates once.
- `M065-R06`: missing Worker fails closed before nonce consumption, with no D1 batch, no REST batch, no credential change.

Updated existing tests: `M062-S02` now asserts the Worker D1 batch path and no REST batch; `M063-S03` fakes Worker delegation and conflict mapping; `M064-D01/D02` assert REST batch removal and Worker batch transaction checks, while `M064-D03`–`D06` remain the route-level response-loss, duplicate/concurrent, audit-failure and normal-delivery tests. Fake D1 uses `node:sqlite` with explicit `BEGIN`/`COMMIT`/`ROLLBACK` and injected failures; this proves code behavior against the documented contract but is not a live Cloudflare D1 verification.

## 6. Verification evidence

- Focused Missions 061–065 credential-rotation suite (the five files run in CI): **49/49 pass**, 0 fail, 0 cancelled, 0 skipped, 0 todo, exit 0. Local broader glob including unrelated `tests/mission-061-multitask-ordering.test.mjs`: **76/76 pass**, exit 0.
- `npm run check`: exit 0 (now checks `ax-rotation-worker-client.mjs` and `workers/owner-credential-rotation/src/index.mjs`).
- Full `npm test`: **3,507 tests, 3,507 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo** (81,735.105469 ms), exit 0.
- `npm run migrations:check`: **118 passed, 0 failed**, exit 0.
- `npm run migrations:rollback`: **100 passed, 0 failed**, exit 0.
- Workflow parity (`node scripts/check-staging-d1-workflow-parity.mjs`): exit 0, 43 discovered staging-D1 workflows, `errors: []`.
- `git diff --check`: exit 0.
- Source and records secret scans: 0 credential-pattern matches. Test fixtures only; no real credential used.
- Worker-specific build: no local `wrangler`/Cloudflare deployment credentials; Worker is a plain ES module and is syntax-checked by `node --check` in `npm run check` and CI. No deploy was performed. Deployment configuration and live D1 behavior remain separately gated.
- Worker CI: push-triggered run **53243968654** on final source commit `9e3dcde64e39081a5b62a139bc5f2349715a8011` completed **success** (job `164885495455`, 2027-01-02T03:46:40Z→03:46:55Z, Node **v22.24.0**): syntax step success; focused Missions 061–065 **49 tests, 49 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo**; no secrets, deploy, artifact, or manual dispatch. The first CI run `53243673079` failed on the Node 22 timeout-test event-loop exit and was fixed in `9e3dcde6`.
- Links: [CI run 53243968654](https://github.com/kushxwookiex420/Habitat/actions/runs/53243968654), [source commit 9e3dcde6](https://github.com/kushxwookiex420/Habitat/commit/9e3dcde64e39081a5b62a139bc5f2349715a8011), [Cloudflare D1Database.batch() transaction guarantee](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch).

## 7. Migration status, remaining gates and exact next action

- Migration `0040`: **not applied** to staging or production; schema is unchanged from Mission 063; only comments were updated. The Worker config omits `migrations_dir`.
- Atomicity claim: based on the official Cloudflare `D1Database.batch()` one-SQLite-transaction guarantee and code that uses `env.DB.batch([...])` with two coupled conditional updates. Live Cloudflare Worker/D1 execution was not tested because deployment and D1 writes are prohibited in this mission.
- Remaining separate owner gates: (1) final atomicity review of this source and records; (2) approval to apply migration `0040` to staging with backup/pinned identity; (3) approval to deploy the staging Worker with a least-privilege Workers Scripts token and set `HABITAT_ROTATION_WORKER_TOKEN` via `wrangler secret put`; (4) staging Render configuration with `HABITAT_ROTATION_WORKER_URL`, `HABITAT_ROTATION_WORKER_TOKEN`, and the existing pinned staging/owner/attestation variables; (5) any separately approved live staging Worker/D1 verification and deployment; (6) Android on-device import verification; (7) separately approved live rotation.
- **Exact next action:** owner reviews final source head `9e3dcde64e39081a5b62a139bc5f2349715a8011` and the records commit. Until each live gate is separately approved, do not apply migration `0040`, deploy the Worker or Render route, set GitHub variables/secrets, dispatch workflows, call live rotation/verification endpoints, write staging/production D1, reset/clear/re-pair the Galaxy, acknowledge/tick the scheduler, activate Nexus/providers, or spend.
- **No live rotation occurred:** no credential generated, rotated, revoked or exposed; no real credential used; no migration applied; no deploy or merge; no GitHub variable or secret changed; no workflow dispatched (CI run above was push-triggered by the source commit); no credential endpoint called; no D1 write; no Galaxy reset/reinstall/clear/re-pair; no scheduler ack/tick/recovery; no Nexus/provider activation; no paid service or spend.
