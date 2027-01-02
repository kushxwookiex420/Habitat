# Mission 045 — authoritative advancement contract

> **Canonical map:** see [`MISSION_047_CANONICAL_STACK.md`](./MISSION_047_CANONICAL_STACK.md).
> `engine.advance()` is the only progression implementation; `ax-advance-loop.mjs` is the bounded
> coordinator the runtime contract uses, and it calls `engine.advance()`. This file describes the
> engine boundary only.

## Decision

The mission engine now exposes `advance({ limit, missionId? })` as the single bounded entry point for progressing durable mission work. The existing `recover()` name remains a compatibility alias to that same implementation; it is not a second advancement path.

## Call graph

- Scheduler tick: `createMissionRuntime.tick()` → shared mission engine `advance({ limit })` → lease recovery → bounded active-mission selection → `execute(missionId)`.
- Explicit mission run: `createMissionPipeline.run(missionId)` → shared mission engine `advance({ limit: 1, missionId })` → the same lease recovery and `execute(missionId)`.
- Work-order reconciliation remains part of the scheduler tick after the mission advancement pass. It scans read-only and attempts only explicit safe `reassign` decisions, bounded by the same tick limit.

## Safety properties

- Mission-specific advancement loads the requested durable record directly, so a low list limit cannot silently skip a requested mission.
- Scheduler advancement remains capped at 1–5 missions per tick.
- Explicit run advances at most one mission per pass; its existing round and repair budgets remain bounded.
- Dependency ordering, approval checks, execution leases, at-most-once execution ledger, independent verification, and ambiguous-outcome refusal remain enforced inside the existing mission engine.
- Durable escalation is appended to the mission event ledger before the notification callback (carried forward from Mission 042).
- No new engine, store, scheduler, migration, provider activation, or DDL was introduced.

## Verification boundary

This PR adds a runtime contract assertion that the scheduler uses `advance` and does not call the legacy `recover` entry point. GitHub Actions is the verification authority for the full test suite. No local test execution, D1 migration, staging deployment, live D1 proof, or production change is claimed by this change.
