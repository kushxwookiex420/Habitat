# Mission 046 — durable mission artifacts

## Gap closed

Mission content briefs previously wrote only to a process-local filesystem path and were independently checked by rereading that same path. The D1 artifact backend, content-addressed store, and durable verifier existed elsewhere in Habitat but were not connected to the mission worker path.

## Runtime wiring

- `createMissionService` constructs the existing D1 artifact backend over the same query function used by the mission repository.
- Startup calls only `verifySchema()` for migration `0032_ax_artifacts`; it never applies DDL.
- If the configured D1 database ID matches the known production database ID, the durable artifact backend refuses to initialize.
- When the schema is present, mission content outputs use the existing content-addressed D1 artifact store.
- Artifact manifest identity is a deterministic hash of mission ID plus local task ID, preventing two missions that both use `t1`/`brief_task` from colliding in the globally keyed D1 manifest table.
- The independent verifier reads the manifest and bytes back from D1, recomputes the digest, checks task/objective binding and content type, and persists its verdict.
- A missing schema leaves the mission service available with the prior local filesystem fallback; `artifactStorage` reports that fallback as non-durable and names the missing migration tables.
- The service exposes `artifactStorage()` and includes the same redacted readiness in `status()`; the mission status projection feeds the same authoritative autonomy model when provider-runtime readiness is unavailable.

## Acceptance

`tests/mission-durable-artifacts.test.mjs` proves:
- A content mission writes one D1 object and one immutable task manifest.
- Two separate missions using the same local task ID receive distinct artifact manifests.
- Independent verification is persisted as `verified`.
- A newly constructed mission service and verifier can read and verify the same artifact after a simulated restart.
- Missing migration 0032 does not cause runtime DDL or prevent mission service startup, and the fallback is reported as non-durable.
- A configured production database identity refuses the durable artifact backend.

The test uses SQLite behind the same row-query shape as D1. It is a restart simulation, not live Cloudflare D1 proof.

## Safety and remaining gate

No migration was applied, no deployment was performed, no provider was activated, and production was not touched. Staging migration 0032 and a live staging restart proof remain owner-authorized operations.
