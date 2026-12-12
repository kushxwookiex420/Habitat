# Mission 041 — Autonomy Breakthrough Checkpoint

**Checkpoint:** 2026-12-07

**Branch:** `mission/041-autonomy-breakthrough`

**Starting commit:** `70dd1617c4eb8900df80a7f338a17be71996f61e` (merge of PR #188, `staging/integration`)

**Implementation commit:** `0a21ec705010cd0f8504330cb58d8ef5eba3c24f`

**PR:** [#190 — AX Mission 041: authoritative autonomy status model](https://github.com/kushxwookiex420/Habitat/pull/190)

**Owner gates:** migration 0032 dispatch, live D1 writes, staging/production deploys and provider activation remain unauthorized.

## What was already working

The merged staging baseline already contained the main autonomy components:

- Durable D1 artifact objects, chunks, immutable manifests and verification rows (migration 0032).
- Owner-dispatch-only 0032 workflow with a confirmation/identity gate and rollback checks.
- Universal command engine with durable task identity, leases, fences and completion evidence.
- Mission graph decomposition, dependency ordering, compare-and-set transitions and independent verification.
- Bounded scheduler with tick-run records, overlap protection, control-plane pause/stop and mission advancement.
- Durable workforce, recovery decisions, supervisor cycles and operational event ledger.
- Owner cockpit, execution control routes, readiness report and AX↔NEXUS coordination contract.
- ChatGPT inbound contract (mission submission with idempotency) and an explicit statement that the outbound ChatGPT transport is not mounted.

## What was missing

There was no single authoritative status model expressing the full lifecycle vocabulary from Mission 041. Different surfaces reported “configured”, “mounted”, “running”, “healthy” and “verified” in their own terms, and a cockpit reader could not see one consistent answer. In particular:

- A mounted component could be displayed without its own evidence.
- A verified claim had no common requirement for verifier identity and evidence digest.
- The cockpit had no consolidated “operational core” or blocker list.
- There was no `/system/autonomy` read-only surface.

## Implemented in this checkpoint

### `ax-autonomy-status.mjs`

One pure model over 13 subsystems and the 13-step autonomy loop:

- States: `CONFIGURED`, `MOUNTED`, `RUNNING`, `HEALTHY`, `DEGRADED`, `BLOCKED`, `STALE`, `RECOVERING`, `FAILED`, `VERIFIED`, plus `UNKNOWN` when nothing was observed.
- Only `HEALTHY` and `VERIFIED` are operational.
- `HEALTHY` requires non-empty observed evidence.
- `VERIFIED` requires an independent verifier id, an evidence digest, and observed evidence.
- `overall` is the worst state of the required autonomy core, not of optional surfaces such as an intentionally disabled provider or an unpaired phone.
- `operational` requires all core subsystems to be healthy or verified.
- `verified` requires every core subsystem to be verified.
- `ownerActionRequired` is explicit, never inferred from a generic failure.
- `blockers` names every non-operational subsystem, its state and reason.
- No credentials, identifiers or connection strings are copied.

### Status translation

- `observationsFromSystemStatus()` maps the existing `/system/status` facts without inventing state.
- `artifactObservationsFromProviderStatus()` maps the provider runtime's schema/count/verifier facts:
  - missing schema → not configured;
  - verified schema and readable counts → healthy artifact store;
  - unavailable verifier → not configured.
- `autonomyFromSystemStatus()` is the convenience entry point.

### Surfaces

- `GET /system/autonomy` returns the redacted model. It was smoke-tested against a locally started server and answered HTTP 200 with 13 subsystems, the loop and blockers.
- `GET /ax/command/cockpit` now includes the same model.
- The phone cockpit renders an Autonomy row, Operational core row, Owner action row and an “Autonomy blockers” card.
- The cockpit copies the model; it never re-derives it.

### Tests

- `tests/ax-autonomy-status.test.mjs` covers stage separation, evidence requirements, verification requirements, overall precedence, loop gating, system-status translation, provider artifact translation and credential exclusion.
- `tests/ax-cockpit-payload.test.mjs` verifies the cockpit copies the authoritative model.
- Package syntax checks and AX PR checks include both tests.

## Verification at this checkpoint

| Check | Result |
| --- | --- |
| `npm test` | 2213 / 2213 passed |
| `npm run check` | pass |
| `npm run migrations:check` | 98 / 98 passed |
| `npm run migrations:rollback` | 74 / 74 passed |
| `npm run openapi:check` | pass |
| Targeted autonomy/cockpit/workflow tests | 33 / 33 passed |
| `scripts/mission-graph-lifecycle-acceptance.mjs` | 14 / 14 checks passed |
| `scripts/scheduler-mission-acceptance.mjs` | 12 / 12 checks passed |
| `scripts/supervisor-acceptance.mjs` | 18 / 18 checks passed |
| `scripts/artifact-store-acceptance.mjs` | 11 / 11 checks passed; local backend, `durable=false` |
| Local `/system/autonomy` smoke | HTTP 200; 13 subsystems; honest `FAILED` overall with no D1 configured |
| CI AX PR checks | run `47744784865` — success |
| CI Habitat Build Test | run `47744784876` — success |

The acceptance scripts use real Habitat modules over a local SQLite shim with the D1 HTTP shape. They do not prove Cloudflare D1, Render staging, a paired phone or external ChatGPT transport.

## Remaining infrastructure dependencies

1. Migration 0032 is source-complete and its workflow is manual-only, but it has **not** been applied to staging D1. The live D1 persistence probe has not run.
2. The staging service has not been deployed at this branch head.
3. The server's artifact store becomes healthy only after provider runtime initialization finds the 0032 schema; without it `/system/autonomy` correctly reports the artifact core as unavailable/unknown.
4. The outbound ChatGPT transport needs a mounted connector, credentials, a public tunnel and an owner-approved scope decision. The inbound contract exists; it is not an active external connection.
5. Provider execution is OFF. No provider adapter is registered, no paid inference is authorized, and `HABITAT_PROVIDER_EXECUTION_ENABLED` remains false in the inspected configuration.
6. The Android device bridge remains dependent on a paired phone and its environment credentials; its status is reported as unavailable/unknown, not healthy.

## Owner approvals required

1. Authorize manual dispatch of the 0032 staging migration workflow and its live persistence probe.
2. Authorize a staging deployment at the reviewed commit.
3. Authorize any outbound ChatGPT connector setup.
4. Authorize any provider adapter and spending limit separately.

## Exact next action

Review and merge this branch into `staging/integration`, then have the owner manually dispatch `.github/workflows/staging-d1-0032-artifacts.yml` with `apply-0032-staging` against the non-production staging database. After that succeeds and staging is deployed, read `GET /system/autonomy`: the artifact core should move from unavailable to healthy, while `verified` remains false until a real independently verified artifact is recorded.
