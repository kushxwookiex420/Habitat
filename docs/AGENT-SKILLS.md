# Optional agent skills

`skills/agent-skills.json` is a reviewable, versioned manifest. It is not executable code, and
nothing loads it automatically.

Rules:

- A skill is **instructions plus configuration for one task phase**. It is not a background worker,
  queue, scheduler or memory store; Habitat already owns those.
- Every skill is `enabled: false` by default. Enabling one is a per-task decision made by the caller,
  and its scopes must still be granted by the provider gateway (`research` for the planning/verify
  skills; `branch.create`, `workspace.edit`, `tests.run` for implementation).
- Workspace containment, environment scrubbing, timeouts and limits come from the provider adapters.
  Skill text cannot widen them, and a skill can never mark output verified.
- Version is part of the identity: bump `version` when the instruction contract changes, so a result
  can be tied to the skill revision that produced it.
- Context7 retrieval is optional and read-only. It requires no Habitat credential; the client supplies
  retrieval, and the result must cite the documentation it used.

Adding a skill means editing the manifest, keeping the scope list minimal, and stating the exit
evidence the task must produce. Nothing else in the runtime changes.
