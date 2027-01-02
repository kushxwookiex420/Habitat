/**
 * Habitat supervision.
 *
 * Habitat does the watching; this module does not claim ChatGPT runs continuously. Every observation
 * is turned into findings with stable fingerprints, so a repeated problem increments one incident
 * instead of sending a notification storm. A finding that disappears is resolved automatically; a
 * new or escalated one is handed to the notification callback.
 *
 * Scans are triggered by an authenticated operator/Ax call (or by an existing scheduler tick). No
 * timer, provider call or paid usage is created here.
 */
const SEVERITY_RANK = { info: 0, warning: 1, critical: 2 };
const SEVERITY_ORDER = ["info", "warning", "critical"];

export const SUPERVISOR_STOP_FLAG = "emergency_stop";

function finding({ fingerprint, severity, category, title, detail = {} }) {
  return { fingerprint, severity, category, title, detail };
}

function minutesSince(iso, now) {
  const at = Date.parse(iso || "");
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.round((now - at) / 60000));
}

/**
 * Pure evaluation: the same signals always yield the same findings, which is what makes dedupe testable.
 */
export function evaluateSignals(signals = {}, { now = Date.now(), stalePhoneMs = 30 * 60 * 1000 } = {}) {
  const out = [];
  const habitat = signals.habitat || {};
  const deploy = signals.deploy || {};
  const nexus = signals.nexus || {};
  const browser = signals.browser || {};
  const phone = signals.phone || {};
  const api = signals.api || {};
  const security = signals.security || {};
  const jobs = signals.jobs || {};
  const pipeline = signals.pipeline || {};
  const approvals = signals.approvals || {};

  if (habitat.checked && habitat.reachable === false) {
    out.push(finding({
      fingerprint: "habitat:offline",
      severity: "critical",
      category: "availability",
      title: "Habitat staging is unreachable",
      detail: { httpStatus: habitat.httpStatus ?? null, error: habitat.error || null, url: habitat.url || null }
    }));
  }
  if (deploy.state === "failed" || deploy.state === "unknown") {
    out.push(finding({
      fingerprint: "deploy:" + deploy.state,
      severity: "critical",
      category: "deployment",
      title: deploy.state === "failed" ? "Deployment failed" : "Deployment state is unknown",
      detail: { commit: deploy.commit || null, startedAt: deploy.startedAt || null }
    }));
  }
  if (habitat.checked && habitat.reachable !== false && habitat.commit && deploy.commit && habitat.commit !== deploy.commit && deploy.commit !== "unknown") {
    out.push(finding({
      fingerprint: "deploy:commit_mismatch",
      severity: "warning",
      category: "deployment",
      title: "Serving commit differs from the expected commit",
      detail: { serving: habitat.commit, expected: deploy.commit }
    }));
  }

  const phoneAge = minutesSince(phone.lastHeartbeatAt, now);
  if (phone.everSeen && phoneAge !== null && phoneAge * 60000 > stalePhoneMs) {
    out.push(finding({
      fingerprint: "phone:stale",
      severity: "warning",
      category: "device",
      title: "Phone bridge heartbeat is stale",
      detail: { lastHeartbeatAt: phone.lastHeartbeatAt, ageMinutes: phoneAge, thresholdMinutes: Math.round(stalePhoneMs / 60000) }
    }));
  }
  if (phone.connected === false && phone.everSeen) {
    out.push(finding({
      fingerprint: "phone:disconnected",
      severity: "warning",
      category: "device",
      title: "Phone bridge is disconnected",
      detail: { lastHeartbeatAt: phone.lastHeartbeatAt || null }
    }));
  }

  if (browser.enabled && browser.lastError) {
    out.push(finding({
      fingerprint: "browser:error",
      severity: "warning",
      category: "browser",
      title: "A browser session reported an error",
      detail: { error: String(browser.lastError).slice(0, 300), sessions: browser.sessions ?? null }
    }));
  }

  if (Number(nexus.failedTasks) > 0) {
    out.push(finding({
      fingerprint: "nexus:failed_tasks",
      severity: "warning",
      category: "jobs",
      title: "Nexus has failed tasks",
      detail: { failedTasks: Number(nexus.failedTasks), stalledMissions: Number(nexus.stalledMissions) || 0 }
    }));
  }
  if (Number(nexus.stalledMissions) > 0) {
    out.push(finding({
      fingerprint: "nexus:stalled_missions",
      severity: "warning",
      category: "jobs",
      title: "Nexus has stalled missions",
      detail: { stalledMissions: Number(nexus.stalledMissions) }
    }));
  }
  if (Number(jobs.failed) > 0) {
    out.push(finding({
      fingerprint: "jobs:failed",
      severity: "warning",
      category: "jobs",
      title: "Failed jobs reported",
      detail: { failed: Number(jobs.failed) }
    }));
  }

  if (Number(api.recentFailures) >= 5) {
    out.push(finding({
      fingerprint: "api:failures",
      severity: "warning",
      category: "api",
      title: "Repeated API failures",
      detail: { recentFailures: Number(api.recentFailures), window: api.window || null }
    }));
  }

  if (Number(security.criticalEvents) > 0) {
    out.push(finding({
      fingerprint: "security:critical_events",
      severity: "critical",
      category: "security",
      title: "Security incidents recorded",
      detail: { criticalEvents: Number(security.criticalEvents), lastEventAt: security.lastEventAt || null }
    }));
  }
  if (Number(security.unauthorizedAttempts) > 0) {
    out.push(finding({
      fingerprint: "security:unauthorized_attempts",
      severity: "critical",
      category: "security",
      title: "Unauthorized access attempts refused",
      detail: { unauthorizedAttempts: Number(security.unauthorizedAttempts) }
    }));
  }

  // One fingerprint for "approvals are waiting" so a suddenly-important approval escalates the existing
  // incident instead of filing a second, unrelated one.
  if (Number(approvals.pendingCritical) > 0 || Number(approvals.pending) > 0) {
    out.push(finding({
      fingerprint: "approvals:pending",
      severity: Number(approvals.pendingCritical) > 0 ? "critical" : "warning",
      category: "approvals",
      title: Number(approvals.pendingCritical) > 0 ? "Important owner approval required" : "Approvals are waiting",
      detail: { pending: Number(approvals.pending || 0), pendingCritical: Number(approvals.pendingCritical || 0) }
    }));
  }

  if (pipeline.status === "stalled" || pipeline.status === "failed") {
    out.push(finding({
      fingerprint: "pipeline:" + pipeline.status,
      severity: pipeline.status === "failed" ? "critical" : "warning",
      category: "business",
      title: pipeline.status === "failed" ? "Business pipeline failed" : "Business pipeline is stalled",
      detail: { stage: pipeline.stage || null }
    }));
  }
  return out;
}

export function createSupervisor({ repository, collectSignals, notify = null, now = () => Date.now(), iso = () => new Date(now()).toISOString(), stalePhoneMs = 30 * 60 * 1000, log = console } = {}) {
  async function stopFlag() {
    if (!repository?.getFlag) return null;
    return repository.getFlag(SUPERVISOR_STOP_FLAG).catch(() => null);
  }

  async function status() {
    if (!repository) return { ok: false, status: 503, code: "cockpit_storage_unavailable" };
    const [flag, incidents, lastScan] = await Promise.all([
      stopFlag(),
      repository.listIncidents({ status: "open", limit: 100 }),
      repository.getFlag("supervisor_last_scan")
    ]);
    const bySeverity = { info: 0, warning: 0, critical: 0 };
    for (const incident of incidents) bySeverity[incident.severity] = (bySeverity[incident.severity] || 0) + 1;
    return {
      ok: true,
      stopped: Boolean(flag?.value?.stopped),
      stop: flag?.value || null,
      open: incidents.length,
      bySeverity,
      incidents: incidents.slice(0, 20),
      lastScanAt: lastScan?.value?.at || null
    };
  }

  async function resume({ by = "owner", reason = null } = {}) {
    if (!repository) return { ok: false, status: 503, code: "cockpit_storage_unavailable" };
    await repository.setFlag(SUPERVISOR_STOP_FLAG, { stopped: false, by, reason, at: iso() }, { by, at: iso() });
    return { ok: true, stopped: false };
  }

  async function stop({ by = "owner", reason = "Owner activated the emergency stop" } = {}) {
    if (!repository) return { ok: false, status: 503, code: "cockpit_storage_unavailable" };
    const value = { stopped: true, by, reason: String(reason).slice(0, 300), at: iso() };
    await repository.setFlag(SUPERVISOR_STOP_FLAG, value, { by, at: value.at });
    return { ok: true, stopped: true, stop: value };
  }

  /**
   * One scan: collect, evaluate, deduplicate, escalate, resolve what recovered. The emergency stop
   * refuses the scan rather than letting an automated loop keep acting.
   */
  async function scan({ actor = "system:supervisor" } = {}) {
    if (!repository) return { ok: false, status: 503, code: "cockpit_storage_unavailable" };
    const flag = await stopFlag();
    if (flag?.value?.stopped) return { ok: true, stopped: true, scanned: false, stop: flag.value };

    let signals;
    try {
      signals = await collectSignals();
    } catch (error) {
      log.warn?.("AX_SUPERVISOR_SIGNALS_FAILED", String(error?.message || error).slice(0, 160));
      return { ok: false, status: 502, code: "supervisor_signals_failed" };
    }

    const at = iso();
    const findings = evaluateSignals(signals, { now: now(), stalePhoneMs });
    const existing = new Map((await repository.listIncidents({ status: "open", limit: 200 })).map(item => [item.fingerprint, item]));
    const seen = new Set();
    const created = [];
    const escalated = [];
    const repeated = [];

    for (const item of findings) {
      seen.add(item.fingerprint);
      const before = existing.get(item.fingerprint);
      const row = await repository.upsertIncident({ id: before?.id || "inc_" + item.fingerprint.replace(/[^a-z0-9]+/gi, "_").slice(0, 40) + "_" + Math.random().toString(36).slice(2, 8), fingerprint: item.fingerprint, severity: item.severity, category: item.category, title: item.title, detail: item.detail, firstSeenAt: before?.firstSeenAt || at, lastSeenAt: at });
      if (!before) created.push(row);
      else if (SEVERITY_RANK[item.severity] > SEVERITY_RANK[before.severity]) escalated.push({ before, after: row });
      else repeated.push(row);
    }

    const resolved = [];
    for (const incident of existing.values()) {
      if (seen.has(incident.fingerprint)) continue;
      await repository.resolveIncident(incident.id, at);
      resolved.push(incident);
    }

    await repository.setFlag("supervisor_last_scan", { at, open: findings.length, created: created.length, resolved: resolved.length }, { by: actor, at });

    const events = [
      ...created.map(incident => ({ type: "incident_opened", incident })),
      ...escalated.map(item => ({ type: "incident_escalated", incident: item.after, previous: item.before })),
      ...resolved.map(incident => ({ type: "incident_resolved", incident }))
    ];
    if (notify) {
      for (const event of events) {
        try { await notify(event); } catch (error) { log.warn?.("AX_SUPERVISOR_NOTIFY_FAILED", String(error?.message || error).slice(0, 160)); }
      }
    }

    return {
      ok: true,
      stopped: false,
      scanned: true,
      scannedAt: at,
      observed: findings.length,
      created: created.length,
      escalated: escalated.length,
      repeated: repeated.length,
      resolved: resolved.length,
      incidents: (await repository.listIncidents({ status: "open", limit: 100 })).slice(0, 20),
      events,
      severity: SEVERITY_ORDER.filter(level => findings.some(item => item.severity === level)).pop() || "info"
    };
  }

  async function incidents(options = {}) {
    if (!repository) return { ok: false, status: 503, code: "cockpit_storage_unavailable" };
    const rows = await repository.listIncidents(options);
    return { ok: true, incidents: rows, count: rows.length };
  }

  return Object.freeze({ status, scan, incidents, stop, resume });
}
