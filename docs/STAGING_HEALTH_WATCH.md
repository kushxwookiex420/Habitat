# Staging health watch

Mission 043 adds an owner-dispatched, read-only observation of the staging service.

## Safety boundary

- Workflow runs only when manually dispatched by the repository owner on `staging/integration`.
- The origin is pinned to `https://habitat-staging-e3ie.onrender.com`; there is no URL input that could point the watcher at production or an arbitrary host.
- The only service requests are GETs to `/health` and `/system/status`.
- Response bodies are reduced to a small set of booleans and state words. No response body, token, database ID, or device identifier is published.
- Dry-run is the default. An owner must explicitly set `dry_run=false` to create or update the single deduplicated GitHub issue.
- There is no schedule, deployment, migration, executor activation, provider call, or device action.

## Conditions

The watcher compares each observation with the previous Actions-cache snapshot. The first observation is a silent baseline; unchanged conditions do not create repeated alerts.

It watches app liveness, status availability, D1 storage readiness, paired-device offline state, scheduler failures/degradation/staleness/unavailability, recovery degradation/failure/staleness/unavailability, and unexpected provider/executor enablement.

This is an observation tool, not an autonomous recovery controller. It reports changes; it does not change Habitat state.

## Verification boundary

The workflow is code-reviewed and CI-tested before use. No live health-watch run is implied by merging this file. Its first manual run records a baseline unless a previous cache snapshot exists.
