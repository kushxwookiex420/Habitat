# Mission 023 — Provider artifact provenance gate

## Security decision

A provider-reported filename is untrusted metadata, not proof that the provider produced the named bytes for the current Habitat task. The worker must not resolve or read arbitrary paths supplied by a provider and then treat file existence or a locally computed hash as independent verification.

The provider file verifier now fails closed unless a trusted verifier callback is supplied. That callback must re-read a durable artifact registration and return all of:

- `verified: true`
- `durable: true`
- the exact `taskId` supplied to the verifier
- the exact `executionId` supplied to the verifier

The gateway passes the durable provider execution ID into the verifier and treats a verdict as verified only when both `verified` and `durable` are exactly true. Duplicate or excessive artifact claims are refused.

## Runtime impact

The current `scripts/habitat-agent-worker.mjs` does not yet wire a task- and execution-bound durable artifact verifier. It therefore returns `agent_artifact_verifier_unconfigured` before it constructs the task gateway or claims a delivery. This is intentional. It prevents a provider from consuming a task and then having a weak file check mark it complete.

Provider execution must remain disabled until a subsequent change wires the D1 artifact manifest/readback path into the verifier and adds an end-to-end test proving task ownership, execution ownership, digest, byte count, restart readback, and durability.

## Verification boundary

This change does not write to D1, apply a migration, enable a provider, activate a worker, or deploy anything. It adds no schema and does not claim the artifact production pipeline is complete.
