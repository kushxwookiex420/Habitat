/**
 * Safe target selection for the DropPilot product-picture video batch.
 * Never let a batch-render script default to a production service.
 */
export const DEFAULT_STAGING_BASE_URL = "https://habitat-staging-e3ie.onrender.com";

export function resolveDropPilotVideoConfig({
  baseUrl = DEFAULT_STAGING_BASE_URL,
  schedulerToken = ""
} = {}) {
  const token = String(schedulerToken || "").trim();
  if (!token) throw new Error("HABITAT_AUTONOMOUS_SCHEDULER_TOKEN is required.");
  let url;
  try { url = new URL(String(baseUrl || "")); }
  catch { throw new Error("HABITAT_BASE_URL must be a valid staging HTTPS URL."); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("HABITAT_BASE_URL must be a plain HTTPS staging origin.");
  }
  if (url.hostname !== "habitat-staging-e3ie.onrender.com") {
    throw new Error("DropPilot video batches are restricted to the approved Habitat staging service.");
  }
  return Object.freeze({
    baseUrl: url.origin,
    headers: Object.freeze({ "x-habitat-scheduler-token": token })
  });
}
