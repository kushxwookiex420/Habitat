# ChatGPT ↔ AX ↔ Nexus: what is real, what is configured, and the contract to test

Mission 042 Workstream F. This document separates the three claims that are routinely conflated:

| Claim | Meaning here |
|---|---|
| **implemented** | The code path exists in this repository and its unit/integration tests run. |
| **configured** | A deployment has the variables/credentials that make the path operable. |
| **live verified** | A real request traversed the path and its result was observed. |

**No part of the consultation path has been live verified.** The live staging read at Mission 042
(`/health`, `/system/status`) shows the executor gate off and the provider reported active but
`freeRoute: false` (fixed only in the unmerged PR #159). Nothing in this document should be read as an
integration claim.

## 1. Inbound: ChatGPT → Habitat

```text
ChatGPT action ──HTTP──▶ POST /ax/command/* ──▶ command intake ──▶ task row (D1) ──▶ queue
```

Real, implemented paths:

| Step | Where | State |
|---|---|---|
| OpenAPI description for a ChatGPT custom action | `scripts/ax-openapi.mjs`, `GET /ax/command/openapi.json` | implemented, unit tested (`tests/ax-openapi-contract.test.mjs`) |
| Request authorisation | `HABITAT_AX_BRIDGE_TOKEN` bearer, checked in `device-command-bridge.mjs` and the command routes | implemented; on staging the token is configured |
| Rate limiting | `ax-command-rate-limit` test suite | implemented, unit tested |
| Durable acceptance | `ax-command-intake.mjs` → `d1-command-task-repository.mjs` | implemented, unit tested |
| Idempotent admission | `ax-admission.mjs` (`admitOnce`), unique active-admission index | implemented; mounting under repair in PR #159 |
| Execution | `nexus-runtime.mjs` claims queued tasks | **implemented, not enabled** (`NEXUS_RUNTIME_ENABLED` unset on staging) |

So an inbound request today can be authenticated, admitted and persisted, and then **sit queued**.
That is a configuration fact, not a defect, and `/system/status` reports it as
`workers.execution.configured: false` with a detail saying queued objectives will not run.

## 2. Outbound: Habitat → ChatGPT (consultation)

| Step | Where | State |
|---|---|---|
| Provider catalogue and free-route selection | `ax-providers.mjs`, `activation-readiness.mjs` | implemented; `freeRoute` mis-reported in `2a886013`, fixed in PR #159 |
| Orchestrator call with task/thread correlation | `ax-orchestrator.mjs` (`createOpenAiPlanner`, `verifyResult`) | implemented, unit tested with a mock transport |
| Memory context attached to a consultation | `ax-memory-context.mjs` (ranking, provenance, char budget) | implemented, unit tested |
| Durable run record and audit | `d1-ax-run-repository.mjs`, `nexus-runtime` step log | implemented |
| **Live consultation against the OpenAI-compatible endpoint** | requires a funded key | **not attempted in this mission** (spending is out of scope) |

## 3. Identity and authorisation (the part that decides whether the rest matters)

- Inbound: a single bridge bearer token, or a per-device token (`device-command-bridge.mjs`,
  `tests/ax-adversarial-auth.test.mjs`). A request without it is refused before any task is written.
- Outbound: the runtime carries no browser credentials; adapters are registered read-only and
  `assertReadOnlyAdapters` refuses anything that is not.
- Owner-attested writes: mandatory when `ownerPolicy: "required"`; optional today, where an unsigned
  owner claim is now recorded as `provenance.attested: false` (Mission 042 Workstream D) so the
  transition can be evaluated against real traffic.

## 4. Correlation and continuity

| Property | Mechanism | Evidence |
|---|---|---|
| One inbound request = one task | `idempotencyKey` / admission key, unique index | `tests/ax-command-intake.test.mjs` |
| A consultation belongs to a task | `threadId` + `taskId` on the run record | `d1-ax-run-repository` tests |
| Resume without repeating a verified step | checkpoint store keyed by command lane + task/thread | PR #159 (`createQueryCheckpoints`, resume path) |
| Cross-session memory | AX memory entries with provenance, recalled by `ax-memory-context.mjs` | implemented; **a consultation reads memory, it does not write it** without an owner-attested write |
| Replay safety | `admitOnce` returns the original task for a duplicate delivery | `tests/ax-recovery-mounting.test.mjs` |

## 5. Failure handling

| Failure | Expected behaviour | Test |
|---|---|---|
| Missing/duplicate delivery | original task returned, no second task | `ax-command-intake.test.mjs` |
| Provider timeout or non-200 | task fails with the real error; retries capped by `classifyFailure`/`backoffFor` | `ax-mission-policy` tests |
| Process dies mid-task | lease expires; the next tick recovers the handoff, resuming from the last verified checkpoint | PR #159 tests; **not live verified** |
| Missing migration/table | checkpoint mount refuses and reports `unavailable` with a code | PR #159; `/system/status` reports it (Mission 042 Workstream C) |

## 6. The contract to test end to end (mock only, no spend)

A safe, repeatable handshake that requires no external inference and no credentials:

1. Start a local HTTP fixture exposing an OpenAI-compatible `POST /v1/chat/completions` that returns a
   deterministic body and records the request (this is the "ChatGPT" side).
2. Point the provider spec at the fixture; assert `freeRoute: true` now that the spec's `free` flag is
   what decides, not the model alias.
3. `POST /ax/command/tasks` with the bridge token → expect a task id and `admitted`.
4. Tick the worker once with adapters replaced by the fixture → expect the task `done`, one run record,
   one checkpoint, and exactly one provider call.
5. Repeat step 3 with the same idempotency key → expect the *same* task id and **no** second provider
   call.
6. Kill the worker between checkpoint and completion, tick again → expect resume from the checkpoint and
   still one provider call in total.
7. Assert `/system/status` reports `recovery.state: "observed"` and `scheduler`/`executor` separately.

Steps 1–2 and 4–6 are covered piecewise by existing mocked tests (`ax-native-orchestrator`,
`ax-recovery-mounting`, `nexus-runtime`). **Step 3 → 7 as one scripted handshake is not yet written.**
It is the next test to add, and it needs no live service: the only real dependency is the D1 schema,
which the local SQLite harness already models.

## 7. What is missing

1. No single end-to-end script asserts the whole chain with one fixture (above).
2. `/system/status` now reports scheduler and recovery state, but the *web* process still cannot know
   the last tick's result, because the tick is a separate entrypoint. That is reported honestly as
   `not_mounted`; making it durable needs the tick to write its result where the web process reads.
3. Outbound consultation is configured but has never run against a funded endpoint, by design.
4. The Android side remains inactive by policy; nothing here enables it.
