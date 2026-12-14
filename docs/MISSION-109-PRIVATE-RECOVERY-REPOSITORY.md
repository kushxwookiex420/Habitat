# Mission 109 — Private Recovery Repository

Status: local implementation complete. Not committed, not deployed, not validated on D1 or HTTP.

## 1. Source and worktree

- Source: `wt-108`, branch `mission/108-recovery-composition-boundary`, HEAD `9d8c2248c43a8d7042deb5e6ec73426ccf61cf3d`.
- Source diff: `5d15874ab5d5415c32df72c48f7416202f9cea9df4989bc970174eeb0ab9b635`.
- Source combined fingerprint (M095–M108): `606dfc72e1048e8781aeb0661a7f31f2187ca67b2e121cbc1967ae5b90d2b239`.
- New worktree: `wt-109`, branch `mission/109-private-recovery-repository`.
- Initial status: 11 modified, 8 untracked, identical to `wt-108`.

## 2. Mission 108 limitation

Mission 108 made the gateway use `createTaskRecoveryService({ query })` and stopped importing the repository factory. The factory itself was still exported from `d1-task-recovery-repository.mjs` for 13 repository-level fixtures. Any application module could import it and reproduce the Mission 107 canonical direct chain.

Mission 109 removes that export and the module.

## 3. Production change

Before:

```
d1-task-recovery-repository.mjs
  export function createD1TaskRecoveryStorage(...)

ax-task-recovery.mjs
  import { createD1TaskRecoveryStorage } ...

ax-gateway.mjs
  createTaskRecoveryService({ query })
```

After:

```
ax-task-recovery.mjs
  function createD1TaskRecoveryStorage(...)   // module-private, not exported
  export function createTaskRecoveryService({ query, ciVerifier, now })
       -> private storage

ax-gateway.mjs
  createTaskRecoveryService({ query })
  no repository import

d1-task-recovery-repository.mjs
  deleted
```

- The storage constructor is a function declaration in `ax-task-recovery.mjs`. It is not exported.
- The service is the only application-level construction point.
- A service instance is `Object.freeze({ approve, apply })`; it has no storage property.
- The gateway has no repository import path, no `createD1TaskRecoveryStorage` name and no test-fixture import.
- No production module exports a factory, a re-export or an equivalent storage builder. The boundary test scans every root `.mjs` file for both export forms.

## 4. Test-only fixture

`tests/support/recovery-storage.mjs` is a **test-only mirror** of the private storage. It:

- exports `createD1TaskRecoveryStorage` for the existing repository-level tests;
- imports the production validators (`validateApprovalIdentity`, `validateCanonicalApproval`, `validatePersistedRecoveryEvidence`, constants) so the approval, evidence and timestamp rules do not drift;
- is not imported by any production module;
- is the only file in the tree with an exported storage factory.

The fixture preserves direct SQL statement tests, fault-injection wrappers, evidence size tests and expiry tests. It is a copy of the production storage methods, so a future change to production storage must update the fixture too. This is the cost of keeping the production export surface empty without a runtime backdoor.

Most service-level tests now use the production path by default:

- `realService(db)` and `replayService(db)` pass `{ query }` when no storage override is supplied.
- Only tests that need a method-level fault injection pass the test fixture.
- `tests/ax-task-recovery-boundary.test.mjs` uses the production service with `{ query }` for valid recovery, invalid approval, applied consistency and replay.

## 5. Exact export inspection

| Module | Public exports after |
|---|---|
| `ax-task-recovery.mjs` | constants, pure statement/evidence/archive helpers, `validateApprovalIdentity`, `validateCanonicalApproval`, `createTaskRecoveryService`, `verifyRecoveryAttestation` |
| `ax-task-recovery.mjs` | **no** `createD1TaskRecoveryStorage` |
| `d1-task-recovery-repository.mjs` | file deleted |
| `ax-gateway.mjs` | unchanged gateway exports; no recovery storage |
| `tests/support/recovery-storage.mjs` | test-only `createD1TaskRecoveryStorage` |

`createTaskRecoveryService({ query })` returns only `approve` and `apply`.

## 6. Adversarial boundary tests

`tests/ax-task-recovery-boundary.test.mjs` now has 13 tests:

- public module has no storage factory; service exposes only `approve`/`apply`;
- gateway has no repository or fixture import;
- the deleted repository module does not exist;
- no root production module exports the factory or a re-export;
- the test fixture is the only exported factory;
- non-canonical statement, wrong kind/directive/commit/mission/owner/approval ID/expiry are refused;
- missing task/mission and orphan/cross-task rows are refused;
- applied rows with changed statement, invalid evidence, failure code or missing timestamps are refused by both readers;
- valid applied replay is idempotent;
- a canonical direct row with a completed task is refused;
- a canonical chain through the test fixture is still possible **for trusted code**, but the production module graph no longer exposes it.

The direct-chain test through the test fixture is retained to show the trusted-computing-base limit. It cannot be reached through `ax-task-recovery.mjs` or the gateway.

## 7. Regression results

| Command | Exit | Result |
|---|---|---|
| `node --test tests/ax-task-recovery.test.mjs` | 0 | 135 pass, 0 fail |
| `node --test tests/ax-task-recovery-boundary.test.mjs` | 0 | 13 pass, 0 fail |
| `node --test tests/ax-task-deliveries.test.mjs` | 0 | 24 pass, 0 fail |
| `node --test tests/ax-gateway-task-client.test.mjs` | 0 | 4 pass, 0 fail |
| `node --test tests/ax-gateway-openapi.test.mjs` | 0 | 4 pass, 0 fail |
| `node --test tests/migrations-integrity.test.mjs` | 0 | 5 pass, 0 fail |
| `node scripts/migration-check.mjs` | 0 | pass |
| `node scripts/migration-rollback-check.mjs` | 0 | pass |
| `node scripts/export-openapi.mjs --check` | 0 | current |
| `node --test tests/ax-task-recovery-route.test.mjs` | 1 | `ERR_MODULE_NOT_FOUND: express` |
| `node --test tests/ax-gateway.test.mjs` | 1 | `ERR_MODULE_NOT_FOUND: express` |

185 local tests pass. The two route suites fail to load because `express` is declared but not installed. Installing is forbidden.

## 8. Mission 107 counterexamples

| Counterexample | Result |
|---|---|
| Non-canonical approval statement | Refused; no row |
| Wrong task kind, directive, commit or mission | Refused |
| Empty owner or approval ID | Refused |
| Malformed or expired expiry | Refused |
| Missing task or mission, orphan row | Refused |
| Canonical row with completed task | Refused |
| Applied row with changed statement or invalid evidence | Both readers refuse; row unchanged |
| Valid applied replay | Both readers replay; no durable change |
| Canonical direct chain through production exports | Not reachable: no exported factory or storage |
| Canonical direct chain through test fixture | Possible only in test code |

## 9. Remaining limitations

- The test fixture duplicates the private storage implementation. It can drift from production. Production behavior is covered through the service path; direct statement tests use the fixture.
- Any code with unrestricted D1 credentials or direct SQL can still write the tables. No JavaScript module boundary can stop that.
- D1 behavior remains unverified: `RETURNING`, `GLOB`, `strftime`, `julianday`, text equality, conditional updates and unique-error text.
- Express routes, owner attestation and nonce replay remain unverified.
- Multi-instance concurrency, clock skew and read replicas remain unverified.
- Archive recovery remains disabled; its proof is not independently verifiable.

No D1, HTTP route, multi-instance, archive, staging or production operation was performed.

## 10. Trusted computing base

The trusted computing base is now:

- the recovery service module and its private storage;
- the gateway and owner-attestation verifier;
- the D1 database and anyone with its credentials;
- any code that runs with the same process privileges.

The production public module graph does not expose mutation-capable storage. That is a real reduction of accidental exposure, not a protection against privileged code.
