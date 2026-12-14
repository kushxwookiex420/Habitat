# Mission 112 — Private Recovery Construction

## Identity

- Source repository: `kushxwookiex420/Habitat`
- Source worktree: `wt-111`
- Source branch: `mission/111-service-bound-owner-authorization`
- Source HEAD: `9d8c2248c43a8d7042deb5e6ec73426ccf61cf3d`
- Source parent: `536dc40bee966380d1954462d8e8317ab88544a8`
- Source tracked diff SHA-256: `d28948ae38b9dc4c099b631c648213c15972bdbed3b427c1ce80ae96df9c1beb`
- Source cumulative fingerprint: `d4143c2815d4ca3259498540d4eace18e54f76911cf904a15368720480e16078`
- Upstream `wt-109` diff: `4a52851ec3e65dc701290334e6653d998ffa3b40b73256e9bc84ebfb32893801`
- Upstream M095–M109 fingerprint: `a68babb7986052f91d60adaec1bc932c766e4de1548100bf35629cc236972177`
- Destination worktree: `wt-112`
- Destination branch: `mission/112-private-recovery-construction`
- Destination HEAD: `9d8c2248c43a8d7042deb5e6ec73426ccf61cf3d` (no commits)
- Final tracked diff SHA-256: `11b46a89c9056681e628c40cc91d5d6e0d94f8a01eca47ed60ccc3876aad0764`
- Final cumulative fingerprint: recorded in `docs/missions/Mission-112.fingerprint.txt`

No earlier worktree was edited. No commit, push, PR, merge, workflow, installation, network call, D1 access, migration, secret read, recovery activation, deployment or archive operation was performed.

## Changed Files

Mission 112 changed:

- `ax-task-recovery.mjs` — one production constructor; no storage, CI verifier, owner verifier or nonce-store injection.
- `ax-gateway.mjs` — the single recovery construction passes only `query`.
- `tests/ax-task-recovery.test.mjs` — imports the test-only adapter.
- `tests/ax-task-recovery-boundary.test.mjs` — imports the test-only adapter.
- `tests/ax-task-recovery-authorization.test.mjs` — production attack and positive-path tests; constructor rejection tests.
- `tests/ax-recovery-construction-boundary.test.mjs` — new export/import/construction guard.
- `tests/support/recovery-service.mjs` — new test-only legacy adapter.
- `docs/missions/Mission-112.md` — this report.

The worktree also carries the inherited Mission 109–111 changes and untracked documents from `wt-111`.

## Production Export Graph

- `ax-task-recovery.mjs` exports `createTaskRecoveryService(options)`.
- The production constructor accepts only `query`, `now` and `approvalTtlMs`.
- It throws if the options object contains `storage`, `ciVerifier`, `ownerVerifier` or `nonceStore`.
- `createD1TaskRecoveryStorage` is private and is not exported.
- The owner verifier is built with `ownerVerifierFromEnv({ now })`.
- The CI verifier is built with `createGithubCiVerifier` from process configuration.
- The nonce store is built inside the constructor from the query function.
- `ax-gateway.mjs` calls the constructor exactly once: `createTaskRecoveryService({ query: repository.query })`.
- No production module imports `tests/`, test support, the deleted `d1-task-recovery-repository.mjs` or the test adapter.

Exported validators such as `approveStatement`, `applyStatement`, `attestationFields` and `verifyRecoveryAttestation` remain for the trusted gateway and tests. They do not construct a service and cannot authorize a recovery by themselves.

## Production Constructor and Caller Graph

```text
server.mjs
  -> registerAxGateway(app, { repository, ... })
     -> createTaskRecoveryService({ query: repository.query })
        -> createD1TaskRecoveryStorage({ query, now })       private
        -> ownerVerifierFromEnv({ now })                     trusted env
        -> createGithubCiVerifier(...)                       trusted env
        -> durable nonce store over query
```

There is no second production constructor. The gateway no longer checks for an injected CI verifier before mounting recovery. A repository is the only dependency.

## Test Adapter Architecture

`tests/support/recovery-service.mjs` is a test-only copy of the legacy service behavior.

- It throws unless a pre-built `storage` is supplied.
- It cannot use `query` to construct the production service.
- It accepts the legacy `keyId`, nonce and CI verifier only for focused storage and contract tests.
- It exposes no production authorization capability.
- Production modules never import it.
- Tests import production validators and constants directly; only `createTaskRecoveryService` comes from the adapter.

The 135 recovery tests keep their existing assertions and execute against the mirrored storage fixture. The 13 service boundary tests do the same. The 14 authorization tests use the real production constructor, owner HMAC, durable nonce insert and internally built CI verifier.

Limitation: the adapter is a copied implementation. Its behavior can drift from the production service even though the storage body is guarded by `tests/ax-recovery-fixture-parity.test.mjs`. Production authorization behavior is tested separately through the real constructor; the adapter cannot replace that test.

## Mission 110 and 111 Attacks

All attacks were run through the production constructor with a real D1-shaped query function.

| Attack | Result |
|---|---|
| `keyId: "attacker"` with no attestation | `owner_attestation_required`; no row |
| Fixed or reused nonce | `owner_attestation_replayed`; no second mutation |
| Caller-supplied fake CI verifier | constructor throws `does not accept a caller-provided CI verifier` |
| Caller-supplied storage object | constructor throws `does not accept caller-provided storage` |
| Caller-supplied owner verifier or nonce store | constructor throws `does not accept caller-provided authorization components` |
| Forged approval id | `owner_attestation_required` before read |
| Missing attestation | `owner_attestation_required` |
| Malformed MAC | `owner_attestation_invalid` |
| Expired attestation | `owner_attestation_expired` |
| Unregistered owner key | `owner_attestation_invalid` |
| Wrong task, mission or commit | `owner_attestation_invalid` |
| Altered CI evidence | `ci_run_not_successful`; task stays blocked |
| CI verifier exception | `ci_verifier_unavailable`; task stays blocked |
| Duplicate approval | `recovery_already_approved`; first row unchanged |
| Duplicate apply | idempotent replay after a fresh attestation |
| Nonce replay after restart | `owner_attestation_replayed` |
| Concurrent same nonce | exactly one approval; one replay refusal |
| Nonce persistence failure | `owner_attestation_replay_unavailable`; no approval row |

After every rejected request checked, the recovery ledger had no row (or remained `approved` for a refused apply), the task remained `blocked` with attempts `1`, and no task update occurred.

## Positive Path

`M111-07` uses the production constructor with:

- the registered test owner key;
- a valid approval attestation;
- a valid apply attestation bound to the approval id;
- the exact task, mission and commit;
- a mocked GitHub response with successful workflow runs;
- a durable nonce insert.

Result: approval succeeds, apply succeeds, the task becomes `completed` once, the ledger is `applied`, the owner key and nonce are bound, and a fresh apply attestation returns `replay: true` without a second task update.

## Nonce and Concurrency Findings

- Durable table: `habitat_ax_gateway_nonces`.
- Primary key: `(client_id, nonce)`.
- Operation: `INSERT`; a uniqueness failure becomes `nonce_replayed`.
- Owner scope: `client_id = "owner:<keyId>"`.
- Expiry is derived from the attestation issue time and the approval TTL.
- A nonce is consumed before approval insertion, pending claim, task compare-and-set, evidence write or finalization.
- A nonce-store exception returns `owner_attestation_replay_unavailable`; it never reports success.
- A restart creates no in-memory allowance: the same attestation is refused by the database row.
- Two concurrent approvals produce one success and one replay refusal in the local SQLite test.

These results are local `node:sqlite` results only. D1 concurrency, multi-instance races and Cloudflare behavior are not proven.

## Test Results

| Command | Tests | Exit |
|---|---:|---:|
| `node --test tests/ax-task-recovery.test.mjs` | 135 pass | 0 |
| `node --test tests/ax-task-recovery-boundary.test.mjs` | 13 pass | 0 |
| `node --test tests/ax-task-recovery-authorization.test.mjs` | 14 pass | 0 |
| `node --test tests/ax-recovery-construction-boundary.test.mjs` | 6 pass | 0 |
| `node --test tests/ax-recovery-fixture-parity.test.mjs` | 3 pass | 0 |
| `node --test tests/ax-task-deliveries.test.mjs` | 24 pass | 0 |
| `node --test tests/ax-gateway-mission-client.test.mjs` | 5 pass | 0 |
| `node --test tests/ax-gateway-openapi.test.mjs` | 4 pass | 0 |
| `node --test tests/migrations.test.mjs` | 1 pass | 0 |
| `node --test tests/migration-rollback.test.mjs` | 2 pass | 0 |
| `node --test tests/task-recovery.test.mjs` | 4 pass | 0 |
| `node --test tests/ax-integrated-recovery.test.mjs` | 1 pass | 0 |
| `node --test tests/ax-recovery-engine.test.mjs` | 27 pass | 0 |
| `node --test tests/ax-gateway-provisioning.test.mjs` | 12 pass | 0 |
| `node scripts/migration-check.mjs` | 101 checks pass | 0 |
| `node scripts/export-openapi.mjs --check` | 74 paths | 0 |

Failures:

- `tests/ax-task-recovery-route.test.mjs` — exit 1, `ERR_MODULE_NOT_FOUND: Cannot find package 'express'`.
- `tests/ax-gateway.test.mjs` — exit 1, `ERR_MODULE_NOT_FOUND: Cannot find package 'express'`.

Express is not installed and was not installed. Static construction checks passed, but route execution remains unverified.

`node --check` passed for `ax-task-recovery.mjs`, `ax-gateway.mjs` and the test adapter.

## Previous Worktrees

`wt-109` remains at diff `4a52851ec3e65dc701290334e6653d998ffa3b40b73256e9bc84ebfb32893801`. `wt-111` remains at diff `d28948ae38b9dc4c099b631c648213c15972bdbed3b427c1ce80ae96df9c1beb`. Earlier worktrees were inspected read-only and were not edited.

## Limitations

- D1 and multi-instance concurrency are not proven; only local SQLite was used.
- Route suites cannot execute because Express is unavailable.
- The test adapter is a copied legacy implementation and can drift from production service logic.
- The CI tests mock `globalThis.fetch`; no live GitHub call was made.

## Verdict

`READY FOR INDEPENDENT AUDIT`

The legacy storage injection path is removed from production. The production constructor rejects storage, verifier and authorization injection. The gateway has one construction path. The adapter is test-only and cannot construct a production service. Mission 110/111 attacks fail before mutation, the valid owner path succeeds locally, and nonce replay protection remains durable. D1, multi-instance and route execution remain explicit limitations for the independent audit.
