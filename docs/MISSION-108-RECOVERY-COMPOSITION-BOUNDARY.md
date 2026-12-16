# Mission 108 — Recovery Composition Boundary Hardening

Status: local implementation complete. Not committed, not deployed, not validated on D1 or HTTP.

## 1. Source and worktree

- Source: `wt-105`, branch `mission/105-recovery-evidence-finalization`, HEAD `9d8c2248c43a8d7042deb5e6ec73426ccf61cf3d`.
- Source diff SHA-256: `93799bafa4bf92fc69196b17cc03b2430603a3997f17f16157ad9f454c436fda`.
- Source combined fingerprint (M095–M105 documents): `0d2bbfaabc3bb6ff87851671708d8313d98d013da531bbf745edc48e4f8fdac8`.
- New worktree: `wt-108`, branch `mission/108-recovery-composition-boundary`.
- Initial worktree status: 11 modified, 6 untracked; identical to `wt-105` before any Mission 108 edit.

## 2. Mission 107 bypass

Mission 107 showed that a caller with the repository factory or the database could insert an approval, claim it, complete the pinned task and finalize `applied` without the HTTP owner attestation. It also showed:

- a non-canonical `approval_statement` could be inserted and finalized;
- the service then refused the applied row;
- `approve()` returned a fabricated applied row as a replay while `apply()` refused it;
- an orphan approval was accepted.

The root cause was composition, not one SQL predicate: the mutation-capable repository was exported and the gateway constructed it directly.

## 3. New composition

`createTaskRecoveryService` now constructs the repository privately from a D1-shaped `query` function:

```js
createTaskRecoveryService({ query, ciVerifier, now })
```

- The gateway passes `repository.query` and no longer imports `d1-task-recovery-repository.mjs` (`ax-gateway.mjs` previously imported the factory at the old line 12).
- The service returns only `Object.freeze({ approve, apply })`. It never returns the storage object.
- `ax-task-recovery.mjs` is the only production module that imports `d1-task-recovery-repository.mjs`.
- The repository factory remains exported for the existing repository-level regression tests. This is a test seam, not a runtime capability boundary. Code that imports the factory, or that has D1 credentials, is inside the trusted computing base and can still mutate rows. See section 8.

## 4. Caller graph after the change

```
HTTP route (ax-gateway.mjs)
  -> createTaskRecoveryService({ query, ciVerifier })
       -> private createD1TaskRecoveryStorage({ query, now })
       -> approve({ keyId, nonce, ... })
       -> apply({ approvalId, keyId, nonce, ... })
```

- Gateway: no repository import; no storage variable; two routes call only `approve` and `apply`.
- Owner CLI `scripts/ax-recovery-sign.mjs`: pure statement/attestation helpers only; no repository.
- Tests: may import the repository factory for persistence regressions; this is test-only code.
- No worker, scheduler, mission or task module imports recovery storage.

## 5. Canonical approval invariant

One validator, `validateApprovalIdentity`, is used by the repository and the applied reader. It requires exact equality for:

- `delivery_id` = pinned recovery task;
- non-empty `approval_id` (bounded length);
- `mission_id` = pinned mission;
- `commit_sha` = pinned commit;
- `task_kind` = `ci.status`;
- `directive` = the pinned CI directive;
- `approval_statement` = `approveStatement(...)`;
- non-empty owner key and nonce (bounded length);
- canonical `approved_at`, `approval_expires_at`, `created_at`, `updated_at`;
- null or string `requested_by_client_id`.

`validateCanonicalApproval` adds:

- expiry is after the storage clock;
- the task exists, is blocked, has attempts 1, no live lease, and the pinned mission/kind/directive;
- the mission exists, is in an allowed state, and has the one external `delivery` task;
- no other active delivery.

`insertApproval` and `replaceStale` call it before any write. A rejected insert leaves no row. `finalize` revalidates the stored row before evidence validation, so a row that was tampered after insertion cannot become applied.

The existing evidence digest, UTF-8 byte count, strict CI snapshot and 256 KiB limit are unchanged.

## 6. Applied-state consistency

`validateAppliedRow` is the single applied reader:

1. canonical approval identity;
2. status exactly `applied`;
3. `failure_code` is null;
4. `applied_at` and `ci_verified_at` are canonical;
5. `validatePersistedRecoveryEvidence` validates the stored proof against the row.

`approve()` uses it before any precondition shortcut. `apply()` uses it through `appliedOutcome()`. A malformed applied row returns `recovery_applied_record_invalid` or the exact evidence code; it is never reported as a successful replay and is never repaired. The row stays `applied` for owner inspection.

The applied reader deliberately does not require the task's current `last_error` to equal the ledger proof. Mission 106 established that the ledger is authoritative after application and later task edits must not change replay. Finalization still requires the exact task proof in SQL.

## 7. Behavior changes

- `approve()` on a valid applied row now returns a replay even when the task is already completed. This is required for approve/apply agreement. The old test `M101-F-05` was updated to the new contract.
- Malformed timestamps still return `recovery_approval_timestamp_invalid`; other malformed approval fields return `recovery_approval_record_invalid`.
- A malformed applied statement returns `recovery_applied_record_invalid` from both readers.
- Gateway wiring changed from storage injection to query injection. Route paths, scopes, attestation, nonce handling, request bodies and response shapes are unchanged.

## 8. Remaining trusted computing base

- **Repository factory export:** the factory is still exported for repository tests. An unrelated production module could import it. This is not a runtime capability boundary. Removing the export requires moving or rewriting the 13 repository-level test fixtures that construct storage directly.
- **Database access:** any code with the D1 credentials or unrestricted SQL can write the tables directly. No application validation can stop this.
- **Canonical direct chain:** trusted code that supplies a complete canonical approval, completes the task and finalizes can still create `applied`. It cannot use a non-canonical statement, kind, directive, owner, expiry, missing task or orphan record.
- **Service injection:** `createTaskRecoveryService` still accepts a `storage` object for focused tests. Production uses `query`. A caller that supplies its own storage controls only its own object, not the database.
- **JavaScript modules:** module privacy prevents importing a non-exported function. It does not prevent copying code or executing with database credentials.

## 9. Tests

| Command | Exit | Result |
|---|---|---|
| `node --test tests/ax-task-recovery.test.mjs` | 0 | 135 pass, 0 fail |
| `node --test tests/ax-task-recovery-boundary.test.mjs` | 0 | 12 pass, 0 fail |
| `node --test tests/ax-task-deliveries.test.mjs` | 0 | 24 pass, 0 fail |
| `node --test tests/ax-gateway-task-client.test.mjs` | 0 | 4 pass, 0 fail |
| `node --test tests/ax-gateway-openapi.test.mjs` | 0 | 4 pass, 0 fail |
| `node --test tests/migrations-integrity.test.mjs` | 0 | 5 pass, 0 fail |
| `node scripts/migration-check.mjs` | 0 | pass |
| `node scripts/migration-rollback-check.mjs` | 0 | pass |
| `node scripts/export-openapi.mjs --check` | 0 | current |
| `node --test tests/ax-task-recovery-route.test.mjs` | 1 | `ERR_MODULE_NOT_FOUND: express` |
| `node --test tests/ax-gateway.test.mjs` | 1 | `ERR_MODULE_NOT_FOUND: express` |

184 local tests pass. The two route suites cannot load because `express` is declared in `package.json` but not installed. Installing is forbidden.

Mission 096–107 harnesses: the Mission 106 harnesses target `wt-105` and were not retargeted or edited. Their evidence remains prior-mission evidence, not Mission 108 evidence. The 135-test recovery suite includes the Mission 096–105 regression names.

## 10. Mission 107 counterexamples

| Counterexample | Result |
|---|---|
| Non-canonical approval statement | Refused at insert; no row |
| Wrong task kind | Refused |
| Wrong directive | Refused |
| Wrong commit or mission | Refused |
| Empty owner or approval ID | Refused |
| Malformed or expired approval expiry | Refused |
| Missing task or mission | Refused |
| Orphan / cross-task / cross-mission row | Refused |
| Canonical row with completed task | Refused (`recovery_task_not_blocked`) |
| Applied row with changed statement | Both readers refuse; row unchanged |
| Applied row with invalid evidence | Both readers refuse with the same code |
| Applied row with failure code or missing timestamps | Refused |
| Valid applied replay | Both readers replay; row and task unchanged |
| Canonical direct chain through the exported factory | **Still possible for trusted code** — reproduced by `M108-LIMIT-01`; see section 8 |

## 11. Explicitly unverified

- Cloudflare D1 execution of `RETURNING`, `GLOB`, `strftime`, `julianday`, conditional updates, text equality and unique-error text.
- Express route execution, auth, attestation replay and status mapping.
- Multi-instance concurrency, clock skew and read-replica consistency.
- Migration `0041_ax_task_recoveries.sql` (historically `0036`) on D1.
- Archive independent proof; archive recovery remains disabled.

No D1, HTTP, multi-instance, archive, staging or production operation was performed.
