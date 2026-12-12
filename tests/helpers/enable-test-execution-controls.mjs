import { createExecutionControls } from "../../ax-execution-controls.mjs";
import { createQueryControlRepository } from "../../ax-control-repository.mjs";

/**
 * Explicitly owner-enable a test database when a test scenario expects execution.
 * This is deliberately not used by refusal tests: an empty, paused, stopped, malformed,
 * or unreadable control plane must remain blocked.
 */
export async function enableTestExecutionControls({ query } = {}) {
  const controls = createExecutionControls({ repository: createQueryControlRepository({ query }) });
  const initialized = await controls.initialize();
  if (initialized?.ok !== true) throw new Error("test_control_schema_initialization_failed");
  const current = await controls.snapshot();
  if (current?.ok === true && current.state === "running") return controls;
  if (current?.ok === true && current.state !== "paused") {
    throw new Error("test_control_state_not_resumable:" + String(current.state));
  }
  const resumed = await controls.resume({ by: "test-owner" });
  if (resumed?.ok !== true || resumed.state !== "running") {
    throw new Error("test_owner_resume_failed:" + String(resumed?.code || "unknown"));
  }
  return controls;
}
