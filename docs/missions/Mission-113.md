# Mission 113 — Trusted Clock Security Closure

## Status

**Security objective met. Full-suite green gate not met. No draft PR opened.**

The Mission 112 attack is closed at the production constructor. A caller cannot pass `now`, `approvalTtlMs`, storage, a verifier or a nonce store. Expired approval and applied attestations are refused on a captured system clock. The original exploit still succeeds on `wt-112` and fails on `wt-113`.

Two limits prevent a "green" delivery claim:

1. The full repository suite has 10 failures, all in `tests/staging-migrate.test.mjs`. The same 10 fail on the untouched `wt-112` baseline. They are caused by migration `0036` not being in the fixed staging migration scope, not by this change. Adding `0036` to that scope is a staging authorization decision and was not made here.
2. The isolated branch was not opened as a draft PR because the full suite is not green. Commit and push are reported in the delivery section.

## Identity

### Audited baseline

- Repository: `kushxwookiex420/Habitat`
- Worktree: `wt-112`
- Branch: `mission/112-private-recovery-construction`
- HEAD: `9d8c2248c43a8d7042deb5e6ec73426ccf61cf3d`
- Parent: `536dc40bee966380d1954462d8e8317ab88544a8`
- Status: dirty, 25 entries, unchanged by this mission.
- Recorded Mission 112 diff: `11b46a89c9056681e628c40cc91d5d6e0d94f8a01eca47ed60ccc3876aad0764`
- Recorded Mission 112 fingerprint: `9bda0d0180f3f738a0a7b458f03e334c5d54d0bfa663c9f12dd247e8c9637990`
- `wt-111` remained at HEAD `9d8c2248c43a8d7042deb5e6ec73426ccf61cf3d`, 24 status entries.

### Corrected tree

- Worktree: `wt-113` (new, isolated)
- Branch: `mission/113-trusted-clock-closure`
- Base: `9d8c2248c43a8d7042deb5e6ec73426ccf61cf3d`
- The uncommitted Mission 095–112 baseline was copied into `wt-113`; no earlier worktree was edited.
- Destination commits and push are listed under Delivery.

File hashes before and after are in `baseline-hashes.txt`. Key fingerprints:

| File | wt-112 SHA-256 | wt-113 SHA-256 |
|---|---|---|
| `ax-task-recovery.mjs` | `c094f1b7861c90a4330756de23d31d79ff07c5e62d93a75bbc7ea3e357ac942d` | `72dc614482fd056f04ca4a44fe8739835e126432cf4ae0a123513afacc96988d` |
| `ax-owner-attestation.mjs` | `b6d93d86cab554d4cfeaa6739f9f1c4a0dfa727ec57ad6047a2f52fe56ca0282` | `9bfa85b59cc00c54fce3b38248acbb4559dbbcf086dac8bc50177e7c538e7a7a` |
| `tests/ax-task-recovery-authorization.test.mjs` | `7ef9b2b134c5e9f0a0b6491383775dd8d5308c6fd8084f84ff97931f316d7593` | `858cae2cbe8efdf5e556d979af26d9d80c18a919c13cdb5e3841d60f59fd88b3` |
| `tests/ax-task-recovery-route.test.mjs` | `704e7d7b7171284242231eea4e8aa16d5ef917017410923fec8ea5ec65a6ab70` | `5c5345a5c7a4ebbecf4a1555f67f05ea389204ee62d55cf319fc5b345375d5d1` |
| `tests/ax-recovery-fixture-parity.test.mjs` | `4c45b97ceefe88034d3739c0ade0e008828b5aaedf9ade4381a54837f2d2e698` | `6ce1970e888b5e68d42097fd27dea1070c2d6377fb1f6fb4b2bb542c57cced86` |
| `tests/ax-trusted-clock.test.mjs` | absent | `c08bde1f38bd747093ce8944688592efcc76a34d4ffe14062a03687e6e35f6f1` |

`ax-gateway.mjs`, `ax-ci-verifier.mjs`, `tests/support/recovery-storage.mjs` and `tests/support/recovery-service.mjs` are byte-identical before and after.

## Changed files and line ranges

Line ranges are from the `wt-112` → `wt-113` unified diff.

- `ax-task-recovery.mjs`
  - `29–37`: capture `Date.now` and `Date.parse` once; one private `trustedNow`.
  - `81`, `97`, `137`, `172`, `231`, `450`: use the captured parser or clock for canonical timestamps, attestation `issuedAt`, CI run times and default `nowMs`.
  - `483–494`: constructor documentation and rejection of `now` / `approvalTtlMs`.
  - `501–515`: `const { query } = options`; private clock alias; private storage; owner verifier receives `trustedNow`.
  - `547`, `641`: attestation TTL and approval expiry use the constant, never a caller value.
  - `907–945`: private storage takes only `query`; `trustedAt` uses `trustedNow`.
  - `1016`, `1104`: canonical approval validation uses `trustedNow`.
- `ax-owner-attestation.mjs`
  - `3–7`: capture `Date.now` and `Date.parse` once.
  - `62`: default verifier clock is the captured clock.
  - `115–126`: parse `issuedAt` with the captured parser; decide freshness with captured time and arithmetic, not a patchable helper.
- `tests/ax-task-recovery-authorization.test.mjs`
  - `9–16`: real-clock fixture.
  - `69–297`: production constructor calls no longer pass `now`.
- `tests/ax-task-recovery-route.test.mjs`
  - `12–31`: real clock, real fetch for the local fixture, owner key from the trusted environment.
  - `44–62`: deterministic GitHub response; production CI verifier is exercised, not injected.
  - `80–113`: gateway registration without an injected recovery CI verifier; local HTTP calls use the real fetch.
  - `261–296`: CI race and empty-snapshot cases use the production verifier; empty snapshot is refused as `ci_run_missing`.
- `tests/ax-recovery-fixture-parity.test.mjs`
  - `23–38`: the only permitted fixture/production difference is the test-only clock source.
  - `48–59`, `71–75`: parity checks apply that one seam and still compare the whole storage body.
- `tests/ax-trusted-clock.test.mjs` (new, 327 lines, 11 tests): constructor injection, expired approval, expired apply, independent verification, positive/replay, original exploit, database failures, adapter isolation, post-import `Date.now`, `Date.parse` and `Math.abs` patches.

## Original exploit reproduction

`closure-probe.mjs` imports the real `wt-112` constructor, seeds the migration-defined SQLite schema, signs a genuine owner attestation ten minutes in the past, and moves the constructor clock back ten minutes.

```text
wt-112 createTaskRecoveryService({ query, now: () => NOW - 10m })
approve(old attestation) -> ok: true, status: approved
apply(old apply attestation) -> ok: true, status: applied
ledger -> applied
task -> completed, attempts 1
```

This is the Mission 112 blocking defect, reproduced unchanged.

## Corrected exploit rejection

The same probe against `wt-113`:

```text
createTaskRecoveryService({ query, now: () => NOW - 10m })
-> throws "task recovery does not accept caller-provided time"
ledger null, task blocked, attempts 1

createTaskRecoveryService({ query })           // trusted captured clock
approve(10-minute-old attestation)
-> ok: false, owner_attestation_expired
ledger null, task blocked, attempts 1, nonces 0
```

A fresh attestation still follows the full path:

```text
approve -> ok: true, status: approved
apply -> ok: true, status: applied
task -> completed, attempts 1
replay -> ok: true, replay: true, task still completed, attempts 1
```

Raw results: `closure-probe.json`.

Additional adversarial results in `tests/ax-trusted-clock.test.mjs`:

| Case | Result |
|---|---|
| own `now`, `now: undefined`, own `approvalTtlMs`, own getter | constructor throws `task recovery does not accept caller-provided time`; getter not invoked |
| inherited `now` | ignored; expired attestation refused |
| caller `storage`, `ciVerifier`, `ownerVerifier`, `nonceStore` | constructor throws; no row written |
| expired approval attestation | `owner_attestation_expired`; no ledger, task blocked |
| expired applied attestation after a valid approval | `owner_attestation_expired`; ledger stays `approved`, task blocked |
| approval attestation reused for apply | `owner_attestation_invalid` |
| post-import `Date.now` replacement | expired attestation still refused |
| post-import `Date.parse` replacement | expired attestation still refused |
| post-import `Math.abs` replacement | expired attestation still refused |
| nonce insert failure | `owner_attestation_replay_unavailable`; no ledger |
| approval insert failure | `recovery_approval_not_recorded`; no ledger |
| task completion write failure | apply rejects; task stays blocked, ledger stays pending |
| test adapter without storage | throws `test recovery adapter requires storage` |
| production export scan | no storage/adapter export; no production module imports `tests/` |

## Test results

Run in `wt-113` with Node `v24.22.1`.

| Check | Outcome | Exit |
|---|---|---:|
| Focused mission suites (recovery, boundary, authorization, construction, parity, integrated, gateway, OpenAPI, route, trusted clock) | 248 pass, 0 fail | 0 |
| Route tests after Express install | 11 pass, 0 fail | 0 |
| `scripts/migration-check.mjs` | 101 checks pass | 0 |
| `scripts/migration-rollback-check.mjs` | 2 pass | 0 |
| Full repository suite `npm test` | 3358 tests, 3348 pass, 10 fail | 1 |

The 10 full-suite failures are all in `tests/staging-migrate.test.mjs` at lines 179, 200, 229, 349, 387, 403, 422, 475, 523 and 532. The untouched `wt-112` baseline gives the same 18 pass / 10 fail. All 10 are `scope_violation`: the fixed staging scope ends at `0035`, but `0036_ax_task_recoveries.sql` (historical name; reworked as `0041_ax_task_recoveries.sql` by Mission 185) is present. This mission did not add `0036` to the staging authorization list; that is an owner decision. The Mission 185 replacement is not authorized for staging execution; it is only included in the fixed workflow scope as code, awaiting Mission 186 owner approval.

Express was resolved only through the repository's existing CI setup: `npm install --ignore-scripts --no-audit --no-fund`. No test was skipped.

## Independent reviewer findings

Three separate `freebuff-auditor` agents reviewed the work. None implemented the fix.

1. First review: the constructor attack was closed. It found that `trustedNow` read the mutable `Date.now` property on every call, so a post-import replacement revived an expired attestation. Fixed by capturing `Date.now` once; regression M113-09 added.
2. Second review: the `Date.now` gap was closed. It found the same gap through mutable `Date.parse` in the owner verifier and recovery verifier. Fixed by capturing `Date.parse` once in both modules; regression M113-10 added.
3. Third review: `Date.now` and `Date.parse` gaps were closed. It found that patching `Math.abs` could still defeat the freshness comparison, and that the evidence files were stale. The comparison now uses arithmetic on captured time, not `Math.abs`; regression M113-11 added. Evidence was regenerated from the final tree.

The third review scored SPEC 6/10 only because the report, evidence, commit and PR were not yet updated at review time; it confirmed no constructor time bypass. It also reproduced that replacing a built-in **before** module import, or replacing `globalThis.fetch` before service construction, remains an in-process trust assumption. That is documented below, not claimed as closed.

## Remaining limitations

1. **D1 is not executed.** Probes use `node:sqlite`; D1 unique constraints, `RETURNING`, transaction semantics, read replicas and multi-instance behavior are not demonstrated.
2. **Multi-instance clocks are not a single authority.** Each process uses its own captured system clock. Clock skew between instances is not bounded or corrected. A shared trusted-time service is out of scope.
3. **Nonce and approval are separate writes.** A nonce insert can succeed and the approval insert can then fail. The result is fail-closed but not atomic. This is unchanged.
4. **Nonce replay is durable, expiry is policy.** Replay protection is the `(client_id, nonce)` primary key. The stored nonce expiry is not a database predicate; attestation freshness is enforced before the insert.
5. **In-process assumptions.** Code that replaces `Date.now` or `Date.parse` **before** import, replaces `globalThis.fetch` before service construction, or writes the database directly is outside the constructor boundary. The mission closes caller-supplied time; it does not sandbox the process.
6. **Test adapter is still a copy.** `tests/support/recovery-service.mjs` is a test-only copy. Production never imports it, and it cannot use `query` to build production composition. The storage body remains guarded by the parity test except for the documented test-only clock seam.
7. **Staging migration 0036 is not authorized.** The 10 staging-migrate failures are the visible sign. A future mission or owner decision must update the fixed scope and its tests, or state that 0036 is intentionally not deployable to staging yet. (Historical note: Mission 185 later renumbered the additive recovery migration to `0041_ax_task_recoveries.sql` and included it in the fixed code-level staging scope, without executing it.)

## Delivery

- Baseline commit in `wt-113`: `5b69dce8 Carry Mission 095-112 recovery work as the audited baseline`.
- Correction commit: branch HEAD `mission/113-trusted-clock-closure` (see `git log`). It changes only the 7 Mission 113 files.
- Push to `origin mission/113-trusted-clock-closure` was attempted with the available token and refused: `remote: Permission to kushxwookiex420/Habitat.git denied` (HTTP 403). The branch exists only in the local worktree.
- No draft PR was opened. The full suite is not green, and the remote branch was not created.
- No merge, deployment, D1 migration, D1 write, database provisioning, credential change, spending or production access was performed.
- No secret was read or printed.

## Artifacts

- `REPORT.md` (this file)
- `baseline-hashes.txt`
- `closure-probe.mjs`, `closure-probe.json`
- `authorization-attacks.md` (Mission 112 audit, baseline)
- `nonce-audit.md`, `ci-evidence-audit.md`, `test-adapter-isolation.md`, `regression-matrix.md`
- Earlier Mission 113 audit artifacts, kept unchanged
- Corrected source and tests in `wt-113`
