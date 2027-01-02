# Mission 066 — Final Predeployment Security Correction

- Mission: `AX-NEXUS-M066-PREDEPLOYMENT-SECURITY-CORRECTION`
- Date: 2027-01-02 UTC
- Branch: `mission/ax-predeployment-security-correction-066`
- Base / records head: `bf4b0b0264ae6949ac19d6285da1ef1086dbe6be`
- Source commit: `cfc73b146bb1bd122f0b560ab5be5b3692d84766`
- Records commit: `9655bf4a7740444a894044359f5668f8bc4c16aa` (canonical records; closure commit follows on the same isolated branch)
- Verdict: **READY_FOR_STAGING_DEPLOYMENT_REVIEW**
- Scope: source-only. No migration applied, no Worker or Render deployment, no merge, no live route/Worker call, no D1 write, no credential rotation.

## 1. Reconciliation

- Starting branch `mission/ax-d1-atomicity-redesign-065` was clean at expected records head `bf4b0b0264ae6949ac19d6285da1ef1086dbe6be`; expected source commit `9e3dcde64e39081a5b62a139bc5f2349715a8011` is an ancestor.
- Verified remote heads before the Mission 066 source push: `mission/ax-d1-atomicity-redesign-065` = `bf4b0b0264ae6949ac19d6285da1ef1086dbe6be`, `staging/integration` = `7be5332d5681221377422029eb9a53efb9032928`, Mission 063 branch = `62bdc78d8228a2d58f378cf885953842bc6f3cfb`, Mission 062 branch = `da2d2b18e1912ccef80e5a074502f82eb80dd1fc`. Prior commits and staging are ancestors; no history was rewritten.
- Read canonical records (`MISSION-035/MASTER-REGISTER.md`, `AX_CONTINUITY.md`, `docs/MISSION_LEDGER.md`), Missions 061–065 records, `docs/D1_STAGING_VERIFICATION.md`, Worker source, Wrangler config, Render client, SQL statements, migration `0040` and the Worker CI workflow.
- Created isolated branch `mission/ax-predeployment-security-correction-066` from the records head. Only this isolated branch was pushed; no merge or outside-branch push occurred.

## 2. Database identity and configuration correction

Established staging D1 identity, from version-controlled evidence (not from the old label):

- Name: `ax-nexus-habitat-nonprod`
- UUID: `0fdf1ac9-65a3-4e83-8042-f3fa52282068`
- Cloudflare account: `e43f2644d05e76ecbcf537d67480d607` (suffix `d607`)
- Production guard UUID: `3a906029-bc64-4e2a-b648-163e34a2d502`

Evidence: `docs/D1_STAGING_VERIFICATION.md` sections 14/15 (owner decision 2026-11-24, staging database `ax-nexus-habitat-nonprod` / UUID `0fdf1ac9-65a3-4e83-8042-f3fa52282068`), `AX_CONTINUITY.md` staging identity section, and `docs/MISSION_072-LIVE-TRIAL.md`. Version-controlled `staging-identity.mjs` now also exports `STAGING_D1_DATABASE_NAME = "ax-nexus-habitat-nonprod"` alongside the already pinned UUIDs and account ID.

Finding: `workers/owner-credential-rotation/wrangler.toml` used `database_name = "habitat-staging"` while binding the staging UUID. Cloudflare D1 `database_name` is the configured database name, not an arbitrary local label; the label therefore disagreed with the established database identity and could mislead or break a future deployment. Mission 066 corrected it to `database_name = "ax-nexus-habitat-nonprod"` and preserved the exact staging UUID. The single `DB` binding remains staging-only; production UUID is never bound, `preview_database_id` and `migrations_dir` remain absent, and no secret is stored in config. `HABITAT_STAGING_D1_DATABASE_ID` and `HABITAT_PRODUCTION_D1_DATABASE_ID` remain exact version-controlled vars.

No live Cloudflare configuration was read or changed, and no UUID was guessed or replaced.

## 3. Worker hardening and transaction semantics

Worker source changes in `workers/owner-credential-rotation/src/index.mjs`:

- Environment configuration now requires the declared staging database ID to be exactly `0fdf1ac9-65a3-4e83-8042-f3fa52282068` and the production guard to be exactly `3a906029-bc64-4e2a-b648-163e34a2d502`; missing, malformed or mismatched values fail closed with `staging_database_mismatch` or `production_guard_mismatch` before D1. Production environment and production database identity remain explicitly rejected. A missing/short Worker token or incomplete `DB` binding still fails closed before any batch call.
- Batch results now require an array of exactly two items, each with `success === true` and an array `results`; each statement may return at most one row; a returned device row must have `device_id` equal to the request device, and a returned nonce row must have `rotation_id` equal to the request rotation. Unexpected shapes, counts or identities return 503 `rotation_transaction_failed` or `rotation_outcome_not_recorded`, never 200.
- The SQL statements are unchanged: the first conditionally replaces `habitat_paired_devices.token_hash` from the old hash to the next hash while a consumed nonce exists for the same device/rotation; the second finalizes the nonce `outcome='consumed'` to `rotated_unaudited` with `rotated_at` only while the device holds the next hash. Both run in one `env.DB.batch([...])` call through the documented Workers D1 binding. No REST batch is used.

Rollback versus application validation:

- Documented Cloudflare `D1Database.batch()` semantics state that statements run in order in one SQLite transaction and commit together; if a statement fails or D1 cannot commit, none of the changes take effect. The same documentation states that an `UPDATE` matching 0 rows succeeds and does not roll back.
- The Worker checks `RETURNING` values after the batch. That check is **application-level response validation**, not a database rollback guarantee. A batch statement/commit failure is rolled back by D1; a zero-row conditional update without SQL failure is not. If a mixed result is observed, the Worker returns 503 and delivers no credential, but this does not make the batch transactional for a 0-row update.
- `tests/mission-066-predeployment-security-correction.test.mjs` explicitly demonstrates the distinction in `M066-I05`: a crafted request (stale `previousTokenHash` plus `nextTokenHash` equal to the device's current hash) yields batch `RETURNING` lengths `[0, 1]`; the second statement commits under documented D1 behavior while the Worker rejects the response with 503 `rotation_outcome_not_recorded`. No credential is delivered, the device hash is unchanged and the nonce was already consumed, so replay cannot authorize another rotation. Under the normal route flow the repository supplies the current database hash as `previousTokenHash` and the route generates a fresh random `nextTokenHash`; equal hashes are rejected by both client and Worker.
- Cloudflare developer-platform issue #121 and related community reports (2026-11-29) question whether `changes()` or an in-batch exactly-one guard is supported; no Cloudflare guarantee was found. Mission 066 therefore does not rely on `changes()` or claim a SQL-level exactly-one rollback guard. The documented binding semantics and fail-closed response validation are the basis of the claim.
- Migration `0040` comments were updated to match this distinction; its schema is unchanged and remains unapplied. The Wrangler config still has no `migrations_dir`.

## 4. Adversarial transaction tests

New `tests/mission-066-predeployment-security-correction.test.mjs` (10 tests; local Node `node:sqlite` shim implementing the D1 binding batch contract, plus Worker/client/repository/route code; no live D1 or Worker call):

| Requirement | Test | Evidence |
| --- | --- | --- |
| Configuration agreement | `M066-CONFIG-01` | Wrangler name/UUID, `staging-identity.mjs`, Worker pins, `D1_STAGING_VERIFICATION.md` and `AX_CONTINUITY.md` agree on `ax-nexus-habitat-nonprod` / `0fdf1ac9-65a3-4e83-8042-f3fa52282068`; obsolete label absent; production never bound; no preview ID, migration dir or secret in config. |
| 1. Valid rotation changes one hash and one nonce | `M066-I01` | Multiple device and nonce rows seeded; `RETURNING` lengths `[1, 1]`; exactly one device hash changes, exactly one nonce becomes `rotated_unaudited` with `rotated_at`; unrelated rows and device metadata unchanged. |
| 2. Stale old-token hash fails safely | `M066-I02` | Stale `previousTokenHash` gives `[0, 0]`, 409 `rotation_conflict`, device hash and consumed nonce snapshot unchanged. |
| 3. Consumed/replayed nonce cannot authorize | `M066-I03` | Nonces in `audited`, `rotated_unaudited` and `audit_failed` all return 409 with `[0, 0]` and no state change; replay after a successful rotation returns 409 and changes neither row. |
| 4. Concurrent attempts at most one winner | `M066-I04` | Three delayed concurrent attempts with distinct nonces/hashes: one 200, two 409; one nonce finalized, two remain `consumed`, only winner hash installed, metadata preserved. |
| 5. Zero-row update cannot be accepted as mixed outcome | `M066-I05` | Crafted mixed `[0, 1]` returns 503 `rotation_outcome_not_recorded`; documents that second statement committed under D1 documented 0-row semantics and rejection is application validation, not rollback; no 200, no credential. |
| 6. Unexpected `RETURNING` results fail closed | `M066-I06` | 13 malformed shapes/counts/success flags/identities/duplicates all return 503 with the expected fail-closed code; none returns 200. |
| 7. Audit failure cannot release credential | `M066-I07` | End-to-end route + Worker + SQLite binding with audit append failure returns 503 `rotation_audit_incomplete`, no token, nonce `audit_failed`, old credential invalid, replay 403, no credential material in logs/responses. |
| 8. Production identity always rejected | `M066-I08` | Production DB active/declared, production environment, production guard pointing at staging, and declared staging pointing at production all return 403 before any D1 batch call; production UUID is never bound. |
| 9. Missing/malformed/mismatched env fails closed | `M066-I09` | Missing/malformed environment, DB ID, declared staging ID, production guard, token or DB binding; plus invalid client URL/token configurations all fail closed with zero batch/fetch calls and no secret leakage. |

Existing focused Mission 061–065 tests remain green; `M065-W01` now expects the corrected Wrangler `database_name`. `tests/staging-identity.test.mjs` asserts the new staging name constant.

## 5. Verification evidence

- Focused Missions 061–066 tests (the six files run by Worker CI): **59 tests, 59 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo**, exit 0. `tests/staging-identity.test.mjs`: **6/6 pass**, exit 0.
- `npm run check`: exit 0.
- Full `npm test`: **3,517 tests, 3,517 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo** (79,244.463072 ms), exit 0.
- `npm run migrations:check`: **118 checks, 118 passed, 0 failed**, exit 0.
- `npm run migrations:rollback`: **100 passed, 0 failed**, exit 0.
- Workflow parity (`node scripts/check-staging-d1-workflow-parity.mjs`): exit 0, 43 discovered staging-D1 workflows, `errors: []`.
- Worker syntax/build check: `node --check` on Worker source, client, repository, bridge and rotation module exit 0; `npm run check` includes Worker and client syntax. No local `wrangler`/Cloudflare deployment credentials; no deploy was attempted.
- `git diff --check`: exit 0.
- Source secret scan: 0 credential-pattern matches; records secret scan: 0 matches after records finalization. Test fixtures only; no real credential used.
- Push-triggered Worker CI run **53246185592** on exact source commit `cfc73b146bb1bd122f0b560ab5be5b3692d84766` completed **success** (job `164892662252`, 2027-01-02T04:08:46Z→04:08:59Z, Node v22.24.0): syntax step success; focused Missions 061–066 **59 tests, 59 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo**; no secrets, deploy, artifact upload or manual dispatch.
- Worker CI workflow updated to include `tests/mission-066-predeployment-security-correction.test.mjs`, `tests/staging-identity.test.mjs` and `staging-identity.mjs` in push/PR path filters and to run the six focused test files. No `migrations/` path was added; Mission 049 workflow-scope guard remains intact.
- Links: [CI run 53246185592](https://github.com/kushxwookiex420/Habitat/actions/runs/53246185592), [source commit cfc73b14](https://github.com/kushxwookiex420/Habitat/commit/cfc73b146bb1bd122f0b560ab5be5b3692d84766), [Cloudflare D1Database.batch() transaction guarantee](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch).

## 6. Documentation correction

- `docs/MISSION_065_D1_ATOMICITY_REDESIGN.md` was corrected to use `ax-nexus-habitat-nonprod` and to distinguish D1 batch rollback from application-level `RETURNING` validation. The historical Mission 065 source and records remain unchanged otherwise.
- Canonical records updated: `MISSION-035/MASTER-REGISTER.md`, `AX_CONTINUITY.md`, `docs/MISSION_LEDGER.md`.

## 7. Remaining limitations, gates and exact next action

- Migration `0040`: **not applied** to staging or production; schema is unchanged; Worker config has no `migrations_dir`.
- No live Cloudflare Worker/D1 verification was performed (prohibited). The transaction evidence uses the documented Workers D1 binding guarantee plus a local SQLite D1-binding shim; live D1 behavior remains to be confirmed in a separately approved staging deployment review.
- Residual semantics limitation: D1 does not fail an `UPDATE` on 0 rows, so a crafted mixed result can commit the second statement while the Worker returns 503 and releases no credential. There is no documented `changes()` in-batch guard; none is relied on. Under normal route generation the random next hash cannot equal the current hash, and equal hashes are rejected; the nonce was already consumed, so this does not grant another rotation.
- Remaining separate owner gates: (1) this deployment-review verdict only authorizes owner review of a staging deployment proposal; (2) approval to apply migration `0040` to staging with backup and pinned identity; (3) approval to deploy the staging Worker with a least-privilege Workers Scripts token and `wrangler secret put HABITAT_ROTATION_WORKER_TOKEN`; (4) staging Render configuration with `HABITAT_ROTATION_WORKER_URL`, `HABITAT_ROTATION_WORKER_TOKEN` and existing pinned staging/owner/attestation variables; (5) any separately approved live staging Worker/D1 verification; (6) Android on-device import verification; (7) separately approved live rotation.
- **Exact next action:** owner reviews source commit `cfc73b146bb1bd122f0b560ab5be5b3692d84766` and the records commit. Until each live gate is separately approved, do not apply migration `0040`, deploy the Worker or Render route, merge, set GitHub variables/secrets, dispatch workflows, call live rotation or verification endpoints, write staging/production D1, reset/reinstall/clear/re-pair the Galaxy, acknowledge/tick/recover the scheduler, activate Nexus/providers, or spend.
- **No live operation occurred:** no credential generated, rotated, revoked, exposed or transmitted; no migration applied; no deploy or merge; no Cloudflare resource change; no GitHub variable/secret change; no workflow dispatch (CI above was push-triggered); no endpoint call; no D1 write; no Galaxy action; no scheduler ack/tick/recovery; no Nexus/provider activation; no paid service or spend.
