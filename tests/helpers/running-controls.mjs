/**
 * A readable, affirmatively running execution-control plane for tests that exercise a scheduler or a
 * dispatch path and are not themselves about the control boundary.
 *
 * This is a stand-in, not a bypass: it answers `ok: true, state: "running"`, which is exactly what the
 * real plane answers after an explicit owner resume. Tests about refusal pass a paused, stopped,
 * unknown, malformed or missing plane instead, or drive the real repository.
 */
export function runningControls(state = "running") {
  return {
    async snapshot() {
      return { ok: true, state, limits: {} };
    }
  };
}
