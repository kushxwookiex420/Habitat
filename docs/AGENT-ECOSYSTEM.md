# Agent ecosystem

Habitat coordinates interchangeable external agents behind one permission, artifact and verification
contract. It does not embed another control plane, scheduler or mission database.

## The seam

`ax-agent-provider.mjs` is the only provider-neutral gateway:

- **capability discovery** — `list()` returns each provider's granted capability levels, configured
  flag, missing prerequisites and limits;
- **dispatch** — `submit({provider, taskId, idempotencyKey, scope, task})` returns a durable
  `executionId` derived from provider + task + key + attempt;
- **status and progress** — `status(executionId)`, with a gateway-enforced timeout that marks a
  non-terminal execution `timeout`;
- **results and artifacts** — `result(executionId)`; artifacts are bounded and provider-relative;
- **cancellation** — `cancel(executionId)` forwards once and replays as `cancelled`;
- **verification** — `verify(executionId)` is the *only* path to `verified`, and it calls Habitat's
  injected verifier. A provider reporting success is still `verified:false`;
- **audit** — every transition appends an event; detail is redacted when it looks credential-shaped;
- **limits** — global concurrency ceiling, per-provider `maxTasks`/`maxBytes`, bounded retries, and a
  kill switch (`kill` / `reset({by})`) that refuses dispatch and verification.

Capability ladder: `research`, `branch.create`, `workspace.edit`, `tests.run`, `pr.draft`,
`staging.validate`, `consequential.require_owner`. Providers are granted a subset at construction;
nothing in the gateway can raise it, and requesting an ungranted scope is `scope_not_granted`.

## Capability matrix

Status meanings: **runnable** = can execute here after the stated prerequisite; **scaffold** = code
and contract tests exist, but it refuses to run until configured; **assessed** = no code path added.

| Integration | Implemented | Tested | Runnable now | Configured | Missing prerequisite |
| --- | --- | --- | --- | --- | --- |
| Provider gateway + local fixture | yes | yes — 18 contract tests, 12 acceptance checks | yes (in acceptance only) | n/a | none |
| `agent.provider` command path | yes — `ax-provider-command-adapter.mjs` | yes — 11 adapter tests, 7 cross-process acceptance checks | yes, with the local fixture | fixture only | a configured provider to use a real agent |
| OpenCode | yes — `ax-provider-opencode.mjs` | yes, including env refusal and disabled path | no | `false` | OpenCode CLI binary (`bin`) and an absolute `workspaceRoot` directory |
| OpenHands | yes — `ax-provider-openhands.mjs` | yes, including cloud-host refusal and disabled path | no | `false` | self-hosted OpenHands base URL + API key, on a host that is not the 512 MB Render service |
| Goose | yes — `ax-provider-goose.mjs` | yes, including disabled path | no | `false` | Goose CLI binary + workspace, or an https/loopback HTTP endpoint + API key |
| GitHub Actions | yes — `.github/workflows/ax-pr-checks.yml` extended | workflow syntax only (no PR opened) | on GitHub-hosted runners | n/a | a pull request; no new secrets |
| Cloudflare Workers/D1 | assessed only | n/a | existing deployment unchanged | n/a | none for assessment; any D1 use still needs the migration/staging safeguards |
| Workers AI triage | not implemented | n/a | no | n/a | a genuinely free model; it must stay optional |
| Skills (Superpowers-style, Context7) | manifest + docs | manifest validated by review | no runtime | n/a | client-side skill installation; no Habitat service |

No adapter is reported as operational because a file exists. OpenCode, OpenHands and Goose all return
`provider_not_configured` with their exact `missing` list and never spawn a process or make a request
while unconfigured; the agent acceptance asserts that.

## Driving mission graph tasks

An approved provider executes a graph task through the command engine's fifth adapter,
`agent.provider`. The mission runtime chooses it per task:

```js
createMissionGraphRuntime({
  graph, missions, commands, verifier,
  adapter: "agent.provider",
  adapterFor: ({ graphTask }) => graphTask.taskKey === "research" ? "agent.provider" : "contained.artifact",
  inputFor: ({ graphTask, objective }) => ({
    provider: "opencode",              // must be registered and configured
    prompt: objective + " :: " + graphTask.taskKey,
    scope: ["research", "workspace.edit"]  // must already be granted
  })
});
```

What the provider cannot do: see the command task, claim or fence it, write its state, or declare
its output verified. The worker claims and fences; the adapter writes the provider's summary and
execution ids as a contained artifact; the worker's independent verifier re-hashes it before the
fenced completion; the graph runtime re-hashes and re-verifies before `verified`. A provider that is
not configured, or a scope it was not granted, fails the command closed with the exact refusal code
and never completes. The acceptance proves all of this across processes: dispatch, execution,
verification, restart, denial and tampering (7/7).

## Security model

- Default grant for every provider is `research` (read-only) until an owner configures more.
- No provider may access production credentials: the OpenCode/Goose CLI adapters build the child
  environment from an allowlist and refuse credential-shaped variable names; the OpenHands adapter
  pins a self-hosted base URL and refuses known cloud hosts with `refused_cloud_host`.
- No provider may deploy, migrate, spend, publish, purchase, contact external parties, or change its
  own permission level. Consequential work stays with the mission approval flow
  (`consequential.require_owner` is not granted to any adapter).
- Execution timeouts, concurrency ceilings, per-provider resource limits, an audit trail and a kill
  switch are enforced in the gateway, not in provider code.
- Habitat's verifier remains authoritative. `verify()` requires a `succeeded` execution with a stored
  result; the verdict's `verified` flag and verifier identity are recorded, and nothing else can set
  `verified: true`.

## Setup requirements (exact)

| Service | Host | Account | API key | Paid model |
| --- | --- | --- | --- | --- |
| Provider gateway (local) | none | none | none | none |
| `agent.provider` graph tasks | none | none | none | none; the configured provider's own model applies |
| OpenCode | local binary on the execution host | none | none | caller-supplied `model` only; no default |
| OpenHands | self-hosted host (not the 512 MB Render instance) | self-hosted install | yes, `apiKey` | model is the self-hosted deployment's choice |
| Goose | local binary or compatible HTTP endpoint | none / self-hosted | only for HTTP | caller-supplied |
| GitHub Actions | GitHub-hosted runner | existing repository | existing `GITHUB_TOKEN` | none |
| Cloudflare | existing account | existing | existing | no Workers AI usage |
| Context7 / skills | developer machine / agent client | optional | optional | none |

Secrets are never committed, logged or printed. Configure them through the deployment's secret store,
not through this repository.

## Staging-only unattended test plan

Run from the repository root on a staging checkout. Nothing below deploys, migrates or spends.

```bash
npm run check
npm test
node scripts/mission-graph-acceptance.mjs
node scripts/mission-graph-lifecycle-acceptance.mjs
node scripts/scheduler-mission-acceptance.mjs
node scripts/scheduler-unification-acceptance.mjs
node scripts/task-lifecycle-acceptance.mjs
node scripts/artifact-store-acceptance.mjs
node scripts/agent-provider-acceptance.mjs
node scripts/migration-rollback-check.mjs
```

Expected: every script exits 0 and prints its own `N/N`. The scheduler scripts run D1 SQL against a
local sqlite shim; they never contact Cloudflare. Missions and command tasks live in temporary
directories that are removed on success.

Unattended safety rules:

- keep `HABITAT_MISSIONS_ENABLED` and worker activation flags unchanged (off);
- keep autonomy at Level 0; the scheduler is disabled by default and must not be enabled by CI;
- no credentials are required, and no step may read or print one;
- the agent adapters must remain `configured:false` unless a host and key are approved;
- a failing acceptance is a failure, never a skip.
