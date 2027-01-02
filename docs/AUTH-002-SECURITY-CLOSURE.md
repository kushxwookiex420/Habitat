# AUTH-002 — Security closure and live autonomy readiness

**Base:** `staging/integration` at `5ef9dc67` (AUTH-001 PR #256 merged as `e30e77ca`).
**Branch:** `auth/auth-002-closure`.
**Scope:** close the remaining authentication gap found in AUTH-001, prove it, and state exactly what
the first controlled staging autonomy test needs. No deployment, no D1 write, no provider call, no
recurring scheduler, no production access.

## 1. Exact state of the security stack

| PR | State | Head | Base | Meaning now |
|---|---|---|---|---|
| #249 | MERGED | `7256e7f5` | `main` | Made the owner-gated migration 0032 workflow dispatchable. It did **not** run it. |
| #250 | OPEN, draft | `4da47f90` | `staging/integration` | Legacy API and Android pairing work. Its content is in #256. |
| #252 | OPEN, draft | `a739e828` | `ax/secure-legacy-api-boundaries` | Older copy of #254. Superseded. |
| #253 | OPEN | `3ce9dc94` | `staging/integration` | AUTH-001 closure. Its content is in #256. |
| #254 | OPEN, draft | `8e1ee6a2` | `ax/secure-legacy-api-boundaries` | Internal content pipeline auth. Its content is in #256. |
| #255 | MERGED | `fd668ceb` | `staging/integration` | Keeps unexpired owner attestation nonces. |
| #256 | MERGED | `6433ce93` | `staging/integration` | AUTH-001 consolidation (this stack). |
| #257 | MERGED | `1bd9c19c` | `staging/integration` | Durable workforce owner approval nonces. |
| #258 | MERGED | `1fae9142` | `staging/integration` | Atomic claim before browser approval execution. |

Ancestry: #250 `4da47f90`, #253 `3ce9dc94` and #254 `8e1ee6a2` are **not** ancestors of
`staging/integration`; #256 was merged as one squashed commit (`e30e77ca`), so the branch is
`auth/auth-001-consolidated` and the merged content is the commit above. #250, #252, #253 and #254 can be
closed as superseded after this PR merges. Do not rewrite them.

Verified on this branch: `git ls-remote` heads, `git merge-base --is-ancestor`, and PR metadata read from
GitHub. No local branch was trusted as state.

## 2. Defect fixed: revocation had no owner proof at the durable boundary

AUTH-001 checked the owner device in the HTTP route only. The mission engine then accepted a caller
supplied `by` value:

```js
// before, ax-mission-engine.mjs
async function revoke({ missionId, taskId, approvalId, by = "owner", reason })
```

Any other caller of the mission service object could therefore withdraw a grant with no credential,
and the engine recorded whatever actor the caller named. The route was protected; the boundary that
persists the change was not.

**Fix.** The engine now verifies an owner device itself, before it changes any state
(`ax-mission-engine.mjs:2349`, `:2367`):

- no device id or token → `owner_device_required`;
- no configured verifier → `owner_verification_unavailable`;
- no configured owner list → `owner_unconfigured`;
- verification error or `false` → `owner_verification_unavailable` / `owner_invalid`;
- a valid device that is not a configured owner → `not_owner`;
- only then is the approval marked `revoked`, and `revokedBy` comes from the verified device, never
  from the argument or the body.

The HTTP route forwards the same credential it already checked (`command-routes.mjs:598`), so the
route check is the first gate, not the only one. The verifier is the device store the process already
uses: `server.mjs:127` → `deviceCommandBridge.verifyDevice`, forwarded through
`ax-workforce-runtime.mjs:163,307`, `mission-runtime.mjs:58,157` and `ax-mission-runtime.mjs:50,135`.
A process without a device store refuses revocation; it never falls back to trusting a string.

New suite: `tests/durable-revoke-authority.test.mjs` (5 tests). It calls the engine directly, which is
the boundary that writes:

| Test | Proves |
|---|---|
| no proof | refused, approval stays `pending` |
| `by: "owner"` with no device | refused; a claimed actor is not proof |
| wrong token / unknown device | refused, nothing written |
| verified owner device, forged `by` | revoke succeeds, `revokedBy` is `owner:<device>` |
| no verifier / empty owner list | fails closed |
| after revoke | protected task does not execute |

Existing suites that revoke now pass the proof too (`mission-approval-gate`, `mission-http`,
`mission-approval-nonces`, `mission-approval-crypto`), and `mission-authorization-routes` proves the
HTTP path still revokes with a paired owner device. That is also the wiring proof: if the route stopped
forwarding the credential, its revoke cases would fail with `owner_device_required`.

## 3. Adversarial coverage on this branch

| Attack | Where it is exercised | Result |
|---|---|---|
| Anonymous request to each sensitive route | `tests/authz-closure.test.mjs` (real `server.mjs`, inventory sweep) | 401/403; no 2xx |
| Invalid bearer | same, content and mission routes | 401 |
| Replayed or stale signed request | `tests/chat-command-auth-http.test.mjs`, `command-auth.mjs` | `stale_signature`, `replayed_nonce` |
| Owner vs command identity | `tests/ax-adversarial-auth.test.mjs`, `authz-closure` | `command_token_cannot_approve` (403) |
| Paired-device authentication | `tests/private-api-auth.test.mjs`, `android-server-contract` | device token required |
| Scheduler privilege escalation | `tests/content-auth.test.mjs`, `authz-closure` | refused on publish and owner actions |
| Unauthorized mission approval | `tests/mission-authorization-routes.test.mjs`, `mission-http` | 401 / 409, no execution |
| Unauthorized mission revocation | `tests/durable-revoke-authority.test.mjs` | refused at the engine |
| Publish without owner approval | `tests/content-auth.test.mjs`, mounted sweep | 403 / 401 |
| Internal pipeline auth | `tests/content-auth.test.mjs` | service token required, fail closed |
| Restart posture | `authz-closure` restarts the server and re-probes | still 401/403 |
| Multi-instance replay | `mission-approval-nonces` (two runtimes, one nonce) | exactly one decision, `owner_attestation_replayed` |

Route inventory at this SHA: 304 routes, 0 violations, 249 authenticated, 40 public, 5 owner, 10
internal (`AX_ROUTE_POLICY_PROBE=1 node server.mjs`). Startup still refuses an unclassified or
unprotected route.

## 4. Lifecycle audit for the first staging mission

Status words: TESTED (repository suite), SIMULATED (local SQLite/fakes), LIVE (read from staging),
OWNER (needs an owner action), NOT PROVEN (no evidence).

| # | Stage | Implementation | Evidence | Status / blocker |
|---|---|---|---|---|
| 1 | Mission admission | `executionRefusal` at the route, then `pipeline.submit` / `ax-mission-engine.intake` | `tests/mission-authorization-routes.test.mjs` (paused plane refuses), `mission-http` | TESTED. Live staging admission not run. |
| 2 | Owner authorization | Attestation for approve (`ax-mission-engine.approve`), verified device for approve *and* revoke (`ownerRevocationProof`) | `mission-approval-crypto`, `durable-revoke-authority`, `mission-authorization-routes` | TESTED. Needs real D1 device rows to be proven live. |
| 3 | Durable assignment | `ax-durable-workforce` + workforce v1 leases | `mission-064-assignment-recovery` | TESTED (simulated). Migration 0010 must exist in staging. |
| 4 | Execution | Worker adapters, at-most-once ledger, lease rechecks | `mission-070-durable-execution-continuity`, `mission-064` | TESTED with no provider call. Real provider adapters are NOT PROVEN. |
| 5 | Artifact persistence | D1 artifact backend behind migration 0032 | `mission-durable-artifacts`, `artifact-store-acceptance` | SIMULATED. 0032 is **not applied** to staging. BLOCKER. |
| 6 | Independent verification | Separate verifier agent; self-verification refused | `mission-064`, `mission-060` | TESTED in-process. External re-read is NOT PROVEN. |
| 7 | Completion recording | Completion only when every criterion is covered by a verified task | `ax-mission-engine` suites, `mission-http` | TESTED. |
| 8 | Interruption recovery | `reconcile()`, lease expiry, `outcome_uncertain` | `mission-075r-hard-restart`, `mission-070` | TESTED on SQLite with real child processes. Live restart is OWNER. |
| 9 | Safe retry | Bounded attempts + execution ledger | `mission-079-settlement-recovery`, `mission-070` | TESTED. |
| 10 | Exception notification | Durable outbox, dedupe, bounded retry | `tests/ax-notifications.test.mjs` | TESTED. Live webhook delivery is OWNER. |
| 11 | Restart recovery | Recovery on boot; control plane re-read | `mission-075r-hard-restart`, `mission-042` | TESTED locally. Staging window is OWNER. |
| 12 | Duplicate execution prevention | Lease + ledger; concurrent approval nonce | `mission-approval-nonces`, `mission-070` | TESTED. |

## 5. Residual risks (not fixed here)

1. **Gateway read scope is too broad.** `GET /ax/v1/tasks` and `GET /ax/v1/tasks/:id` require
   `tasks:write` (`ax-gateway.mjs:524`, `:578`). Reading should need `tasks:read`. A split needs a new
   scope plus an issue step for existing clients; it is an owner decision, not a silent change.
2. **Signed chat replay cache is process-local** (`command-auth.mjs`, `NONCE_MAX`). Approvals use the
   durable nonce registry (#255, #257); chat signatures do not. A multi-instance deployment can replay
   a captured chat signature on another instance until it expires.
3. **Scheduler scope is wide by design.** The scheduler credential drives every `/content` generation
   stage and job creation, and is refused only on publish-named actions and `publisher/creator-info`
   (`content-auth.mjs:42-45`). It can spend model budget, not publish.
4. **The model budget counts requests, not money** (`ax-model-guard.mjs`). It is a request ceiling.
5. **Owner device list is environment configuration.** Rotating it needs a restart.
6. **No live proof in this session.** D1 writes, a paired phone, provider execution and staging restart
   were prohibited. Every item above is simulated or read-only.

## 6. Staging-only autonomy acceptance mission (bounded, harmless)

Objective: `AUTH-002 staging acceptance: prove the security boundary and the durable approval lifecycle without a side effect.`

Three tasks, one advisory approval gate, no deploy, no publish, no spend:

1. `t1` — read-only: inspect the committed route policy and report counts. Requires `engineering`.
2. `t2` — independent verification of `t1` by the verifier agent (automatic).
3. `t3` — consequential by class, harmless by effect: run one existing read-only test file and write
   only the mission artifact. `approvalRequired: true`, `target: "staging"`, `params: { suite: "tests/authz-closure.test.mjs" }`.

Acceptance steps, in order. Each one is a separate owner decision.

| Step | Action | Expected evidence | Reversible by |
|---|---|---|---|
| A | Merge this PR (owner) | merge SHA | revert |
| B | Dispatch the owner-gated 0032 migration for staging | workflow run, preflight before/after | do not apply; no D1 write yet |
| C | Deploy `staging/integration` to staging | deploy ID, `/health` at the new SHA | redeploy previous |
| D | Set staging flags: missions + workforce on, recurring off, `HABITAT_OWNER_DEVICE_IDS` set | `/system/status` shows the flags | unset the flags |
| E | Pair the owner phone; confirm the device row | pairing receipt, `GET /device/status` | revoke the device |
| F | Read-only boundary probe: anonymous requests to every sensitive route, content probe | all 401/403, 0 violations | none needed |
| G | Submit the acceptance mission (no run) | mission id, `approval_required` | cancel |
| H | Approve `t3` with the paired device and a signed statement | `history[].decidedBy = owner` | revoke before run |
| I | Run the mission | `t1` and `t2` verified, `t3` executed once, mission `completed` | none (read-only) |
| J | Submit a second mission, approve, then revoke the grant | `revoked`, `revokedBy = owner:<device>`, task never executes | none |
| K | Restart staging during no task; read back mission and recovery queue | same records, `outcome_uncertain` absent, no duplicate execution | none |
| L | Turn both flags off | `/system/status` returns to disabled | — |

Owner authorization required: A, B, C, D, E, H, I (submit/run), K, L. Steps F and J are read-only or
refusal-only probes.

### Blockers to step I (real mission)

| Blocker | Why it blocks | What unblocks it |
|---|---|---|
| Migration 0032 not applied to staging | Artifact persistence would be local, not durable; the mission would not prove stage 5 | Step B, owner-approved |
| No real D1 device row / paired phone | Owner authorization is unproven live; engine revocation refuses without a verifier | Steps D and E |
| Mission and workforce flags off | No durable mission or worker exists in staging | Step D |
| Staging deploy of this SHA not done | Every live statement would describe an older build | Step C |
| No provider adapter | `t3` runs an in-process test, which is enough for this acceptance; a provider mission is a separate decision | separate owner approval |

## 7. Merge readiness

- Focused suites: durable revoke 5/5, mission authorization 9/9, approval gate 11/11, HTTP 7/7,
  gateway, and mounted `authz-closure` 4/4.
- Full suite and build/CI results are recorded on the PR.
- The change is additive to the security posture: it refuses more, never less.
- Readiness: **ready for owner review**. Not ready for live autonomy until steps B–E are authorized.
