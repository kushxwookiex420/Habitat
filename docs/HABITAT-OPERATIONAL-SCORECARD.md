# Habitat operational scorecard

Fixed 100-point model from Mission 047. Points are awarded only for evidence at a named commit.
States: NOT STARTED (0%), IMPLEMENTED (≤25%), LOCALLY VERIFIED (≤65%), INTEGRATED AND VERIFIED (≤100%).

**Scored at:** `f287fd04` (branch `mission/046-operational-core`), code inherited unchanged from
`staging/integration` `952be205`. Live staging last confirmed `1ee5aea3`; not re-confirmed at this SHA.

| Capability | Weight | State | Points | Evidence | Limitations |
|---|---:|---|---:|---|---|
| AX objective understanding and admission | 8 | IMPLEMENTED | 2 | `universal-command-engine.submit` admits with idempotency keys and strict adapter input schemas; 2067 tests | No objective→mission decomposition. Admission is task-level only. |
| Persistent mission and task management | 10 | IMPLEMENTED | 2 | `habitat_command_tasks` durable store, status history, checkpoints, fenced transitions | No mission object, no dependencies, no mission-level verified completion. |
| Authoritative bounded scheduler | 15 | LOCALLY VERIFIED | 10 | `scripts/scheduler-unification-acceptance.mjs` 10/10 at `00966adf`: real bounded tick with durable ledger row, disabled refusal, emergency stop, duplicate rejection, stale-run reaping with durable ids, reaping failure -> `reap_failed`, stable public shape, 144-tick clamp with `missedBeyondWindow`, separate-process ledger read. Suite 2070/2070 on the same commit. | Never ticked on live staging; that needs an owner deployment. |
| Nexus execution and independent verification | 15 | LOCALLY VERIFIED | 9 | `scripts/task-lifecycle-acceptance.mjs` 15/15 across two processes; completion records `verifiedBy: verifier:independent`; tamper and objective replay rejected | Not executed live; worker disabled; not yet driven through the scheduler. |
| Durable artifact storage and restart persistence | 10 | LOCALLY VERIFIED | 6 | `ax-artifact-store.mjs` content-addressed store, manifests, integrity on every read; `scripts/artifact-store-acceptance.mjs` 11/11 across a process restart | Local backend only; `durable:false`; no cross-instance durability; no bucket. |
| Supervisor, health and safe recovery decisions | 10 | LOCALLY VERIFIED | 6 | 13 subsystems, five states, live cycles verified on staging in Mission 041; durable ledger survived a real restart | Does not yet observe artifact storage, verification outcomes or scheduler ticks. |
| Owner cockpit and notifications | 10 | IMPLEMENTED | 2 | Control center exists and reads command routes | Reads the cockpit supervisor, not `/ax/command/supervisor`; no five-state vocabulary; no phone layout test. |
| ChatGPT ↔ AX ↔ Nexus communication | 8 | IMPLEMENTED | 2 | Gateway, scoped `axg_` tokens, `/ax/v1/chatgpt/*`, durable `habitat_ax_messages` | No roundtrip, no connector, no AX→ChatGPT push. Owner action required. |
| Android bridge and phone experience | 5 | IMPLEMENTED | 1 | Pairing, heartbeat, presence TTL, command ack, inbox notifications | Device offline; no physical roundtrip; no push transport. |
| Security, failure containment and reliability | 9 | LOCALLY VERIFIED | 5 | Production guards, approval gates, execution controls, 2070/2070 tests, `npm run check` 0 | No integrated failure suite; database-outage and concurrent-tick scenarios untested end to end. |
| **TOTAL** | **100** |  | **45** |  |  |

## What the score does not claim

- No point was awarded for a route, a file or a plan.
- Scheduler readiness, worker execution, recovery execution and autonomy are independent; nothing here
  awards execution that has not happened.
- 90/100 is **not** reached and is not approached by rounding or by excluding blocked components.
  ChatGPT (8) and Android (5) cannot reach full credit without owner action and a physical device.

## Path to 90 (for the next sessions, in dependency order)

1. Scheduler unification + acceptance A–J (+3 of 15 now awarded; up to +12).
2. Connect the scheduler to the verified lifecycle (+up to 6 on Nexus).
3. AX mission objects with verified completion (+up to 8).
4. Supervisor observing artifacts, verification and ticks (+up to 4).
5. Cockpit on authoritative endpoints (+up to 8).
6. Integrated failure suite (+up to 4).
7. ChatGPT roundtrip and Android roundtrip are owner-gated (up to +10, 13 with physical device).

Maximum reachable without owner action: roughly 77/100. Reaching 90 requires the ChatGPT connector
and the physical Android roundtrip, which are explicitly owner-dependent.
