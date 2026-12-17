# AX / HABITAT — MISSION 197 CRASH RECOVERY

## Scope

M196-NEW-01: atomic transition, nonce, and ledger recovery across the owner approval transaction.

## Durable protocol

1. Verify the owner attestation and approval expiry before consuming the nonce.
2. Consume the nonce with `consumeNonce(entry, { allowSameOperation: true })`. A duplicate nonce is resumed only when every stored nonce field matches the same mission, approval, task, decision, key, issued-at, and expiry. A resumed nonce is never released on a later failure.
3. Derive an operation-specific transition ID from mission, version, statuses, type, actor, authority, evidence, and event payload. `reason` is not part of operation identity.
4. Insert a pending transition ledger row with `ON CONFLICT(mission_id, expected_version) DO NOTHING RETURNING transition_id`.
5. If a pending row already exists:
   - exact same operation resumes it;
   - a different operation is fenced out while the claim is fresh;
   - after `OWNER_TRANSITION_CLAIM_STALE_MS` (30,000 ms), a different operation may replace the stale claim only by exact transition ID.
6. Update the mission with a conditional statement requiring the exact pending claim (`consumed_at IS NULL`), expected version, and expected status.
7. The database trigger writes the required event atomically with the mission update and marks the ledger consumed.
8. Read back durable mission, ledger, event, and nonce evidence. Only matching durable evidence returns success.

## Failure boundaries verified

`tests/mission-197-approval-recovery.test.mjs` injects deterministic failures at:

- before nonce consumption;
- after nonce reservation (repository resumes exact same operation from durable nonce);
- before ledger insertion (uncertain; nonce stays spent; same operation resumes);
- after ledger insertion (pending claim remains; same operation resumes);
- before mission update (proven rollback cleans exact claim and releases nonce; fresh signature retries);
- after mission update / during commit / after commit before response (durable readback returns recovered success);
- during readback after commit (returns `approval_outcome_uncertain`; `reconcileApproval` proves committed state);
- before event insertion (trigger aborts mission update; rollback is clean; retry emits once);
- hard crash where cleanup also fails (pending claim and consumed nonce remain; competing operation fenced; same operation resumes);
- stale claim replacement after TTL (old nonce stays spent; new operation commits once).

## Invariants

- No success is reported until mission, ledger, event, and nonce evidence agree.
- A consumed nonce is not released merely because the caller cannot determine the commit outcome.
- Different operations cannot reuse a consumed authorization or a fresh pending claim.
- Recovery is idempotent and fenced against stale callers.
- Expected-version and authorization checks are preserved.
- No recovery route permits an unauthorized transition.

## Test evidence

`node --test tests/mission-197-approval-recovery.test.mjs` — exit 0, 10/10 pass.  
Focused regression batch including M193/M195/nonce/migration/route tests — exit 0, 107/107 pass.
