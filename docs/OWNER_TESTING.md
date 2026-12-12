# Owner testing from the phone

This is the shortest path to test Habitat yourself. It needs no computer, no terminal and no
credentials typed anywhere except the Ax command token the control center already asks for.

## Before you start

1. Open `/control` on the S26, enter the Ax command token, and stay connected.
2. Open **Home** (the readiness card) and read each line:
   - **Execution control** — `running` is normal; `paused` is usable; `stopped` must be reset.
   - **Nexus worker** — needs a verified heartbeat; "not mounted" means the executor is disabled.
   - **D1 persistence**, **Task store**, **Checkpoints** — these must be `ok`.
   - **Notifications** — `degraded` is allowed; the exception feed still works.
   Any `unknown` line is not a pass: it means that fact was not reported.
3. Open **Control** and switch to **Test** (or the Test card). Every scenario below is there.

## Scenarios and what each one proves

| Scenario | What it does | What a pass proves |
|---|---|---|
| `read_only_task` | Submits `runtime.health` through the real engine with an `acceptance:` key | Admission, idempotency and durable persistence work; exactly one row exists for the key |
| `approval_required` | Creates a sandbox task classified consequential, requests approval, asks the gate | Consequential work is parked at `needs_approval` and the execution gate refuses it |
| `pause_resume` | Pauses, reads state, resumes, reads state | Pause/resume are durable and reported from the control plane, not from the button |
| `inspect_task` | Reads the newest sandbox task and its checkpoint | Task inspection is real; a checkpoint is shown when one exists, and its absence is stated |
| `emergency_stop_reset` | Refuses if real work is running, otherwise stops then resets | The drill cannot endanger live work, and stop/reset are verified from durable state |

Each scenario returns a list of checks with `ok` and a detail. `passed: false` is a real result, not
an error — read which check failed.

## Resetting the sandbox

**Reset sandbox** cancels only tasks this mode created (an `acceptance:` idempotency key or the
`acceptance` requester) that are not terminal and not owned by a worker. It never touches real work,
never deletes the audit log, and reports `{ cancelled, keptWorking, keptTerminal }`. Terminal
sandbox rows are kept as history; they are not work.

## Safety

- No external action, no network call and no publishing happens in any scenario.
- `emergency_stop_reset` refuses with `live_work_present` while a real, non-sandbox task is working.
- A scenario never reports success from the request it sent: every check is a durable read after the
  action.
- The Ax token can read the scenario list; running or resetting requires the paired owner device, as
  every other consequential control does.

## If a scenario fails

1. Read the failing check's `detail`.
2. Check **Home** for `unavailable` checks first — an unreadable control plane or task store makes the
   scenario fail honestly.
3. `inspect_task` with `passed: false` and "run read_only_task first" is expected on a fresh sandbox.
4. Do not reset while a real task is working; the reset refusal is deliberate.
