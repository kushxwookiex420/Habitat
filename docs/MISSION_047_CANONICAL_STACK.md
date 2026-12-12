# Mission 047 — canonical staging stack

This is the single map of what owns what. Where an earlier Mission 045 document describes the
advancement boundary differently, this document is authoritative.

## 1. PR stack and ancestry

The stack is linear. Every branch descends from the branch before it, and no branch contains a
re-implementation of its prerequisite.

```
staging/integration
  └── mission/041-autonomy-breakthrough        (#190)  authoritative autonomy status model
        └── mission/042-execution-loop-closure  (c912c821)  lifecycle durability + durable escalation
              └── mission/044-operations-runtime-integration (#192)  work-order runtime integration
                    └── mission/045-authoritative-advance-loop (#193)  one advancement authority
                          └── mission/046-durable-mission-artifacts (#194)  D1 artifacts + verification
                                └── mission/047-canonical-staging-stack (#199)  integration corrections
```

PR #191 (`mission/042-execution-loop-closure`) was closed by the owner after its commits had been
merged into #192, so Mission 042 has no separate open PR; its commits remain ancestors of the whole
stack and its files appear once in #192's diff. PR #195 (the second Mission 045 implementation) was
closed by the owner after its unique work was transplanted into #193.

Repair performed by this mission:

- Mission 044 was built from Mission 041 and copied Mission 042's lifecycle files instead of
  descending from it. It now merges Mission 042, so `042` is a real ancestor and the duplicated
  content exists once.
- Mission 045 existed twice: `mission/045-authoritative-advance-loop` (engine contract + pipeline
  routing) and `mission/045-unified-execution-loop` (#195, bounded coordinator + escalation +
  acceptance). Neither was complete. The coordinator, its tests and its acceptance suite were
  transplanted into the authoritative branch; #195 is superseded and left open for the owner.
- Mission 046 now descends from the canonical Mission 045 tip.

## 2. One advancement authority

`engine.advance({ limit, missionId })` in `ax-mission-engine.mjs` is the only implementation that
leases, orders dependencies, enforces approval and verification and writes mission state.
`engine.recover` is the **same function reference** (`recover: advance`), not a second path.

`missions.advance({ limit, signal, deadlineMs, runId })` in `ax-mission-runtime.mjs` is the
contract every caller uses. It sequences the authoritative collaborators through
`ax-advance-loop.mjs` and adds the optional work-order and mission-graph lanes.

```
scheduler tick ─┐
/ax/recover ────┤
explicit run ───┼─> missionRuntime.advance ─> ax-advance-loop ─> engine.advance ─> execute()
direct mission ─┘                                  │                  └─ leases, dependencies,
                                                   │                     approvals, verification
                                                   ├─> work-order supervisor (scan / recover / escalate)
                                                   └─> optional mission-graph adapter (bounded)
```

Explicit mission runs (`mission-pipeline.mjs`) enter `engine.advance({ limit: 1, missionId })`, so
they share the implementation and only differ in scope. `recover()` never creates an authority of
its own.

## 3. Lifecycle, replay and recovery

- Mission and work-order transitions are durable rows; every advance is safe to repeat.
- A work order with evidence is escalated, never reassigned: the push or PR may already exist.
- The escalation event is appended to the work-order ledger **before** any notification is
  attempted; a failed notification cannot lose it and a replay cannot duplicate it.
- A fresh process resumes unfinished missions and work orders from those rows. Process-local state
  is never required.
- The execution ledger is at-most-once: in-flight, succeeded and uncertain attempts are refused.

## 4. Approval and emergency-stop boundaries

- Approval-required work stays `needs_approval`; the supervisor classifies it `action: none` and
  never reassigns it. An unsigned release is refused.
- Merge, deploy, spending, publishing and credential operations always carry an approval signal.
- Emergency stop is checked before the advance contract is reached, so a stopped system performs
  no new work while pending durable state is preserved.

## 5. Artifact durability and verification

- Content artifacts use the D1 content-addressed backend when migration `0032_ax_artifacts` is
  present. Keys are mission-scoped, so two missions with the same local task id cannot collide.
- Verification re-reads the persisted rows with a fresh verifier; a claim is never accepted from
  process memory.
- Startup only inspects the schema. It never runs DDL and reports `appliedByRuntime: false`.
- Without migration 0032 the local filesystem fallback is reported as **not durable**.
- The artifact boundary refuses a database whose identity matches the configured production
  database; the production guard stays intact.

## 6. Honest status model

`/system/autonomy` distinguishes CONFIGURED, MOUNTED, RUNNING, HEALTHY, DEGRADED, BLOCKED, STALE,
RECOVERING, FAILED, VERIFIED and UNKNOWN. Only observed evidence establishes HEALTHY; VERIFIED
also requires an independent verifier identity and an evidence digest. A configured lane is not a
running lane, a running scheduler is not proof of a completed mission, and one failed required
subsystem prevents the overall model from reading operational.

## 7. Staging activation checklist (owner only)

Not performed by this mission. Each step requires explicit owner approval:

1. Merge the stack in order: #190 → #191 → #192 → #193 → #194 → #196.
2. Apply migrations to the staging database explicitly; nothing here runs DDL.
3. Set the mission, workforce and scheduler flags for staging only.
4. Confirm `/system/autonomy` reports observed blockers before expecting HEALTHY.
5. Run one bounded tick manually and inspect the durable tick-run ledger.
6. Only then consider a recurring tick; keep the emergency stop reachable.

## 8. Remaining autonomy blockers

- The mission graph runtime is not mounted in production; graph advancement is only an optional,
  bounded adapter.
- No live staging D1 restart, provider activation or live-autonomy run has been observed. The
  acceptance suite is local (SQLite behind the D1 query shape) and records `liveD1: false`.
- Mission completions still depend on the attached workforce and verifier; with them absent the
  runtime reports BLOCKED rather than progressing.
- Recurring execution stays disabled by default.

## 9. Verification

- `scripts/mission-047-canonical-stack-acceptance.mjs` — 26 checks across authority, replay,
  restart, verification, escalation, approval, emergency stop, schema honesty, artifact durability,
  key isolation, production refusal, DDL-free startup and the status model.
- `tests/mission-047-canonical-stack.test.mjs` — runs that suite under `node --test`.
- The full suite and syntax checks run in the repository workflows on the exact head commit.
