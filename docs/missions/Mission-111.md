# Mission 111 — Service-Bound Owner Authorization and Fixture Parity Guard

## Identity

- Source repository: `kushxwookiex420/Habitat`
- Source worktree: `wt-109`
- Source branch: `mission/109-private-recovery-repository`
- Source HEAD: `9d8c2248c43a8d7042deb5e6ec73426ccf61cf3d`
- Source tracked diff SHA-256: `4a52851ec3e65dc701290334e6653d998ffa3b40b73256e9bc84ebfb32893801`
- Source M095–M109 fingerprint: `a68babb7986052f91d60adaec1bc932c766e4de1548100bf35629cc236972177`
- Destination worktree: `wt-111`
- Destination branch: `mission/111-service-bound-owner-authorization`
- Destination HEAD: `9d8c2248c43a8d7042deb5e6ec73426ccf61cf3d` (no commits were made)
- Final tracked diff SHA-256: `d28948ae38b9dc4c099b631c648213c15972bdbed3b427c1ce80ae96df9c1beb`
- Final fixture storage body SHA-256: `106f0d534be20d23ac896c821e8667d69d08114db8608e90e1b00d6baefd62df`
- Final cumulative fingerprint, using the Mission 109 method plus `docs/missions/Mission-111.md`: recorded in `docs/missions/Mission-111.fingerprint.txt`.

No prior worktree, `main` or `staging/integration` was modified. No commit, push, PR, merge, workflow, installation, network request, D1 call, migration, secret read, recovery activation, deployment or archive operation was performed.

## Changed Files

Mission 111 changed:

- `ax-task-recovery.mjs` — production owner/CI/nonce binding.
- `ax-gateway.mjs` — routes pass the raw attestation; the route no longer verifies separately.
- `tests/ax-task-recovery.test.mjs` — focused storage tests use the mirrored fixture explicitly.
- `tests/ax-task-recovery-boundary.test.mjs` — focused boundary tests use the mirrored fixture.
- `tests/ax-task-recovery-authorization.test.mjs` — new production authorization/attack suite.
- `tests/ax-recovery-fixture-parity.test.mjs` — new parity guard.
- `docs/missions/Mission-111.md` — this report.
- `docs/missions/Mission-111.fingerprint.txt` — final fingerprint.

The worktree also carries the inherited Mission 109 working-tree changes and untracked mission documents/tests; those were copied from `wt-109` without editing `wt-109`.

## Production Export Graph

- `ax-gateway.mjs` still imports `createTaskRecoveryService` from `ax-task-recovery.mjs`.
- The production gateway constructs the service with `query` only. It passes no `keyId`, nonce, owner verifier, approval status or attestation claim.
- The route forwards only `body.attestation` to the service.
- `ax-task-recovery.mjs` constructs the owner verifier with `ownerVerifierFromEnv({ now })` and the CI verifier with `createGithubCiVerifier(...)` from process configuration. It does not call the caller's `ciVerifier` on the production path.
- The D1 storage factory remains private; it is not exported from `ax-task-recovery.mjs`.
- The `storage` option remains as a focused test seam. It is not used by `ax-gateway.mjs` or `server.mjs`. This seam is a documented limitation (see “Limitations”).

## Authorization and Nonce Design

`createTaskRecoveryService({ query })` is the production path.

- `approve` and `apply` require an `attestation` object. A caller-provided `keyId` and `nonce` are ignored on this path.
- The service builds the exact attestation fields from the requested operation, task, mission, commit and (for apply) approval id.
- `verifyRecoveryAttestation` verifies the HMAC against the registered owner keyring from environment configuration. Missing configuration, unknown keys, malformed signatures, bad versions, invalid timestamps, expired signatures and mismatched fields fail closed.
- The service consumes the owner nonce durably in `habitat_ax_gateway_nonces` with the primary key `(client_id, nonce)`. The client id is `owner:<keyId>`. A duplicate insert is `owner_attestation_replayed`.
- The nonce is consumed before any approval, pending row, task compare-and-set, evidence write or finalization.
- The verified `keyId` and nonce are the only identity values passed to the existing approval and apply logic. The approval statement, applied statement, ledger row and task marker all bind the same task, mission, commit and approval id.
- Approval and apply each require a fresh attestation. Reusing the approval attestation for apply fails signature binding; reusing a nonce fails the durable uniqueness check.

The existing `verifyRecoveryAttestation` HMAC scheme was preserved. No weaker identity path was added to the production query path.

## CI Trust Boundary

On the production query path the caller's `ciVerifier` is not used:

- The service constructs `createGithubCiVerifier` from `HABITAT_GITHUB_REPO`, `HABITAT_GITHUB_READ_TOKEN` and `HABITAT_CI_WORKFLOWS`.
- A direct caller can pass a fake verifier, but the service overwrites it before any approval or apply.
- CI failure remains fail-closed: missing, rejected, exception, forged, incomplete, empty, wrong commit/task/mission and changed-evidence replay are refused by the existing service checks.
- The test `M111-06` passes a verifier that always fails and proves that it is never called; the apply succeeds only through the internally constructed verifier and mocked GitHub response.

The storage test seam still accepts an injected verifier for focused tests. This is not the gateway path.

## Mission 110 Attack Reproduction

The exact attack shape was reproduced against the new production query path:

```js
const service = createTaskRecoveryService({ query, ciVerifier: fake });
await service.approve({ keyId: "attacker", nonce: "fixed-nonce" });
await service.apply({ approvalId: "rcv_fabricated", keyId: "attacker", nonce: "fixed-nonce" });
```

Observed result:

- `approve` → `{ ok: false, code: "owner_attestation_required" }`
- `apply` → `{ ok: false, code: "owner_attestation_required" }`
- `habitat_ax_task_recoveries`: no row
- task state: `blocked`; attempts: `1`
- nonce table: no row
- the fake verifier was never called

Negative cases covered by `tests/ax-task-recovery-authorization.test.mjs`:

- missing attestation;
- malformed MAC;
- signature from an unregistered secret/key;
- expired attestation;
- wrong task;
- wrong commit;
- wrong nonce replay;
- replay after constructing a second service (restart model);
- concurrent use of one nonce;
- forged CI evidence under a valid owner attestation;
- missing trusted owner configuration;
- fabricated approval id with fake CI.

Positive case: a valid owner attestation approves, the service constructs the CI verifier, the exact commit's successful workflow runs are verified, the task becomes `completed`, and a fresh attestation replays the applied outcome without a second task update.

## Fixture Parity Guard

`tests/ax-recovery-fixture-parity.test.mjs`:

- Extracts the `createD1TaskRecoveryStorage` body from production and from `tests/support/recovery-storage.mjs`.
- Requires byte-identical bodies (SHA-256 `106f0d53...`).
- Extracts and compares every SQL literal and predicate fragment, including `RETURNING`, the task compare-and-set, pending/expiry predicates, approval replacement, applied reads, finalization, release and fail.
- Requires a stable normalized body hash.

The guard detects SQL, predicate, row-count, `RETURNING`, precondition, insert/replace, finalize/release/fail, applied read, expiry, evidence and error-mapping drift because any change to the mirrored function fails the byte/normalized checks.

What it cannot prove:

- It does not execute the production private factory directly.
- It does not prove D1 behavior, multi-instance behavior or network behavior.
- It does not replace the behavioral 135-test recovery suite, which exercises the mirrored storage.

## Test Results

Commands ran locally from `wt-111` with installed dependencies only.

| Suite | Tests | Result |
|---|---:|---|
| `tests/ax-task-recovery.test.mjs` | 135 | pass, exit 0 |
| `tests/ax-task-recovery-boundary.test.mjs` | 13 | pass, exit 0 |
| `tests/ax-task-recovery-authorization.test.mjs` | 11 | pass, exit 0 |
| `tests/ax-recovery-fixture-parity.test.mjs` | 3 | pass, exit 0 |
| `tests/ax-task-deliveries.test.mjs` | 24 | pass, exit 0 |
| `tests/ax-gateway-mission-client.test.mjs` | 5 | pass, exit 0 |
| `tests/ax-gateway-openapi.test.mjs` | 4 | pass, exit 0 |
| `tests/ax-gateway-provisioning.test.mjs` | 12 | pass, exit 0 |
| `tests/migrations.test.mjs` | 1 | pass, exit 0 |
| `tests/migration-rollback.test.mjs` | 2 | pass, exit 0 |
| `tests/task-recovery.test.mjs` | 4 | pass, exit 0 |
| `tests/ax-integrated-recovery.test.mjs` | 1 | pass, exit 0 |
| `tests/ax-recovery-engine.test.mjs` | 27 | pass, exit 0 |
| `tests/ax-recovery.test.mjs` | 8 | pass, exit 0 |
| `scripts/migration-check.mjs` | 101 checks | pass, exit 0 |
| `scripts/export-openapi.mjs --check` | 74 paths | pass, exit 0 |

Failures:

- `tests/ax-task-recovery-route.test.mjs` — exit 1: `ERR_MODULE_NOT_FOUND: Cannot find package 'express'`.
- `tests/ax-gateway.test.mjs` — exit 1: `ERR_MODULE_NOT_FOUND: Cannot find package 'express'`.

Express is not installed and was not installed. Static route inspection was used only to check the import graph and argument flow; route execution remains unverified.

`node --check` passed for `ax-task-recovery.mjs`, `ax-gateway.mjs`, and both new test files.

## Limitations

1. **Focused storage seam.** The exported service still accepts a pre-built `storage` for tests. On that path the legacy `keyId`/nonce form and an injected CI verifier remain available. The gateway never uses this path. A caller that constructs a complete storage implementation over a real database could still use that seam; this is not an unforgeable capability. Closing it requires replacing the 135 focused fixture tests with production query tests or moving the fixture service out of the production export. This is the main reason the verdict is not unconditional.
2. **Express route execution.** The gateway and route suites cannot run without the missing dependency. The route now passes only `body.attestation`; this was checked statically, not by executing the route.
3. **D1 and multi-instance.** The nonce uniqueness is enforced by the SQL primary key, but it was tested on `node:sqlite` only. D1 and distributed concurrency remain unverified.
4. **Network.** The CI tests mock `globalThis.fetch`; no live GitHub call was made.

## Verdict

`PASS WITH LIMITATIONS — FURTHER LOCAL WORK REQUIRED`

The Mission 110 direct-query attack is rejected before mutation, a direct caller's owner identity and CI verifier are not trusted on the production path, replay is prevented by durable nonce state, valid owner recovery still works locally, and fixture parity is guarded. The test-only storage seam and the missing Express route execution keep this from an unconditional ready verdict.
