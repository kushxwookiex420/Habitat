/**
 * Activation readiness for Habitat staging.
 *
 * This module answers two questions that were previously answered by inference:
 *
 *   1. Is the NEXUS executor actually on, and if not, which exact gate refuses it?
 *   2. Is an AI provider usable — no credential, a rejected credential, or a missing model?
 *
 * Two honesty rules drive the design:
 *
 *   - Presence is not activation. `NEXUS_RUNTIME_ENABLED` is only satisfied by the exact string
 *     "true" (case-insensitive, trimmed). A value of "1", "yes" or "false" leaves the executor off.
 *     We report that mismatch instead of widening the accepted spellings, because loosening a
 *     fail-closed gate to make a status look green is exactly the failure this reports on.
 *   - A gate is not a feature. "unset", "configured" and "enabled" are three different facts, and
 *     `NEXUS_FREE_ONLY` defaults to ON when unset, so a "missing" flag is not always a gap.
 *
 * Nothing here reads a credential value, opens a socket, writes storage or spends model quota. Flag
 * values are reduced to "unset" | "true" | "false" | "other" so that a credential accidentally
 * pasted into a boolean variable is never echoed.
 */

const UNKNOWN_VALUE = "other";

function raw(env, key) {
  return String(env?.[key] ?? "").trim();
}

/** Presence only: a non-empty value exists. Never a claim that the value is meaningful. */
export function isPresent(env, key) {
  return raw(env, key).length > 0;
}

/**
 * Reduce a boolean gate to a reportable fact.
 *
 * `defaultOn` matters: NEXUS_FREE_ONLY is enforced unless it is exactly "false", so an unset
 * variable is the safe state, not a missing prerequisite.
 */
export function describeFlag(env, key, { defaultOn = false } = {}) {
  const value = raw(env, key);
  if (!value) {
    return {
      key,
      configured: false,
      value: "unset",
      enabled: defaultOn,
      state: defaultOn ? "enforced_by_default" : "missing",
      detail: defaultOn
        ? key + " is unset, so its safe default (on) applies."
        : key + ' is unset, so this gate is off. Set it to "true" to enable it.'
    };
  }
  const normalized = value.toLowerCase();
  if (normalized === "true") {
    return { key, configured: true, value: "true", enabled: true, state: "enabled", detail: key + ' is "true".' };
  }
  if (normalized === "false") {
    return { key, configured: true, value: "false", enabled: false, state: "disabled", detail: key + ' is "false", so this gate is off.' };
  }
  return {
    key,
    configured: true,
    // The value is deliberately not echoed: a variable named like a gate is a plausible place for a
    // credential to be pasted by mistake.
    value: UNKNOWN_VALUE,
    enabled: false,
    state: "set_but_not_true",
    detail:
      key + ' is set to a value other than "true", so this gate is still off. Only the exact value "true" enables it.'
  };
}

/**
 * Provider metadata. `keyEnv` is the variable an operator must set; `modelEnv` overrides the model.
 * `requiresFlag` marks a provider that stays refused until an explicit paid-provider acknowledgement
 * exists, so a present credential is not reported as usable.
 */
export const PROVIDER_SPECS = Object.freeze([
  Object.freeze({ name: "openrouter", keyEnv: "OPENROUTER_API_KEY", modelEnv: "AX_OPENROUTER_MODEL", defaultModel: "openrouter/free", free: true, probeable: true }),
  Object.freeze({ name: "groq", keyEnv: "GROQ_API_KEY", modelEnv: "AX_GROQ_MODEL", defaultModel: null, free: true, probeable: false }),
  Object.freeze({ name: "gemini", keyEnv: "GEMINI_API_KEY", modelEnv: "AX_GEMINI_MODEL", defaultModel: "gemini-2.5-flash", free: true, probeable: false }),
  Object.freeze({ name: "cerebras", keyEnv: "CEREBRAS_API_KEY", modelEnv: "AX_CEREBRAS_MODEL", defaultModel: null, free: false, requiresFlag: "HABITAT_ALLOW_PAID_PROVIDERS", probeable: false }),
  Object.freeze({ name: "cloudflare", keyEnv: "CLOUDFLARE_API_TOKEN", companionEnv: "CLOUDFLARE_ACCOUNT_ID", modelEnv: null, defaultModel: null, free: true, probeable: false })
]);

export const PROVIDER_STATES = Object.freeze([
  "missing_credentials",
  "blocked_by_policy",
  "credentials_present_unverified",
  "provider_error",
  "model_unavailable",
  "ready",
  "inactive"
]);

function modelFor(spec, env) {
  if (!spec.modelEnv) return null;
  return raw(env, spec.modelEnv) || spec.defaultModel || null;
}

function describeProvider(spec, env, probe, observed) {
  const configured = isPresent(env, spec.keyEnv) && (!spec.companionEnv || isPresent(env, spec.companionEnv));
  const model = modelFor(spec, env);
  const base = { provider: spec.name, keyEnv: spec.keyEnv, ...(spec.companionEnv ? { companionEnv: spec.companionEnv } : {}), model, modelEnv: spec.modelEnv || null, free: spec.free === true };

  if (!configured) {
    return {
      ...base,
      configured: false,
      state: "missing_credentials",
      detail: "No credential is configured for " + spec.name + ".",
      nextAction: "Set " + spec.keyEnv + (spec.companionEnv ? " and " + spec.companionEnv : "") + " in the deployment environment."
    };
  }

  if (spec.requiresFlag && !describeFlag(env, spec.requiresFlag).enabled) {
    return {
      ...base,
      configured: true,
      state: "blocked_by_policy",
      detail: "A credential is present, but paid providers stay refused until " + spec.requiresFlag + ' is "true".',
      nextAction: "Leave it refused unless paid usage is intended; only then set " + spec.requiresFlag + '="true".'
    };
  }

  // A real inference from this process is proof that a model answered. It is stronger evidence
  // than a catalogue probe, which only proves the credential and the model name.
  const served = observed && observed.provider === spec.name ? observed : null;
  if (served && served.ok === true) {
    return {
      ...base,
      configured: true,
      state: "ready",
      detail: "A real inference succeeded through " + spec.name + (served.model ? " (" + served.model + ")" : "") + " from this process.",
      servedModel: served.model || null,
      providerStatus: served.status ?? null,
      nextAction: "Nothing to configure; this provider answered a real request."
    };
  }

  // A probe result only describes the provider it names.
  const own = probe && probe.provider === spec.name ? probe : null;
  if (own) {
    if (own.ok !== true) {
      return {
        ...base,
        configured: true,
        state: "provider_error",
        detail: "The provider rejected or did not answer the readiness probe" + (own.status ? " (HTTP " + own.status + ")" : "") + ".",
        providerStatus: own.status ?? null,
        nextAction: "The credential is present but unusable; replace " + spec.keyEnv + " with a valid key."
      };
    }
    if (own.modelRequested && own.modelListed === false) {
      return {
        ...base,
        configured: true,
        state: "model_unavailable",
        detail: "The credential authenticates, but the configured model is not in the provider catalogue.",
        providerStatus: own.status ?? null,
        nextAction: "Point " + (spec.modelEnv || "the model variable") + " at a model the provider lists, or remove the override."
      };
    }
    return {
      ...base,
      configured: true,
      state: "ready",
      detail: "The credential authenticates and the configured model is listed by the provider.",
      providerStatus: own.status ?? null
    };
  }

  return {
    ...base,
    configured: true,
    state: "credentials_present_unverified",
    detail: "A credential is present. No probe has confirmed it, so this is not proof of inference.",
    nextAction: "Run a real inference to verify " + spec.name + "."
  };
}

/**
 * Classify every provider and name the single next operator action.
 *
 * The three failure classes the work order asks to separate are distinct states, not one "down":
 * `missing_credentials` (nothing to authenticate with), `provider_error` (a credential the provider
 * refused) and `model_unavailable` (a working credential pointed at a model that does not exist).
 */
export function summarizeProviderReadiness({ env = {}, probe = null, preferred = "openrouter", observedInference = null } = {}) {
  const observed = observedInference && observedInference.ok === true ? observedInference : null;
  const providers = PROVIDER_SPECS.map(spec => describeProvider(spec, env, probe, observed));
  const usable = providers.filter(entry => entry.state === "ready" || entry.state === "credentials_present_unverified");
  // The provider that would actually answer first: an observed success outranks the preference,
  // because the preferred provider may have no credential while another one is serving requests.
  const primary = (observed ? usable.find(entry => entry.provider === observed.provider) : null)
    || usable.find(entry => entry.provider === preferred)
    || usable[0]
    || providers.find(entry => entry.configured)
    || null;
  const errors = providers.filter(entry => entry.state === "provider_error" || entry.state === "model_unavailable");
  const blocked = providers.filter(entry => entry.state === "blocked_by_policy");
  // A rejected credential is not the same fact as no credential: both leave inference impossible,
  // but only one of them is fixed by adding a variable.
  const state = errors.length > 0 ? "degraded" : usable.length > 0 ? "configured" : "unconfigured";
  // An operator action must describe the provider this process would use. Naming a missing fallback
  // while an active provider works sends an operator to change configuration that is not needed.
  const action = (primary && primary.state !== "ready"
      ? providers.find(entry => entry.provider === primary.provider && entry.state !== "ready") || null
      : null)
    || (usable.length === 0 ? errors[0] || null : null)
    || (usable.length === 0
      ? providers.find(entry => entry.state === "missing_credentials" && entry.provider === preferred)
        || providers.find(entry => entry.state === "missing_credentials")
        || null
      : null);
  return {
    state,
    inferenceVerified: Boolean(observed || (probe && probe.ok === true && probe.modelListed !== false)),
    activeProvider: primary?.provider || null,
    model: primary?.model || null,
    // Whether the route this process would actually use is a free one. This used to compare the
    // active model to OpenRouter's free alias, which reported a configured free provider (Gemini,
    // Groq) as a paid route simply because it was not OpenRouter. The provider spec's own `free`
    // declaration is the fact; the alias is only its OpenRouter spelling.
    freeRoute: primary ? (primary.free === true && providers.some(entry => entry.provider === primary.provider && entry.free === true)) : false,
    providers,
    blockedByPolicy: blocked.map(entry => entry.provider),
    // Never a value: the exact variable name an operator must set, and why.
    nextAction: action?.nextAction
      || (observed
        ? "A real inference succeeded through " + (primary?.provider || "a provider") + "; no configuration change is needed."
        : usable.length > 0
          ? "Credentials are present; run a real inference to verify the route."
          : "Set a provider credential in the deployment environment."),
    detail:
      state === "unconfigured"
        ? "No usable provider credential is configured, so no inference can succeed."
        : state === "degraded"
          ? "A provider credential is configured but unusable; inference is not proven."
          : "A provider credential is present; inference is not proven until a real call succeeds.",
    probe: probe ? { at: probe.at || null, provider: probe.provider || null, ok: probe.ok === true, status: probe.status ?? null } : null
  };
}

const DEFAULT_NEXUS_GATES = Object.freeze([
  "executor_flag",
  "command_store",
  "task_storage",
  "free_only"
]);

/**
 * Enumerate the real, code-level preconditions for mounting the NEXUS executor.
 *
 * Every gate below is read by device-command-bridge.mjs before it constructs the runtime, so this
 * list is a description of existing behaviour rather than a new policy.
 */
export function describeNexusActivation({ env = {}, storage = {}, execution = null, observedInference = null } = {}) {
  const flag = describeFlag(env, "NEXUS_RUNTIME_ENABLED");
  const freeOnly = describeFlag(env, "NEXUS_FREE_ONLY", { defaultOn: true });
  const provider = summarizeProviderReadiness({ env, observedInference });
  const d1 = {
    account: isPresent(env, "CLOUDFLARE_ACCOUNT_ID"),
    database: isPresent(env, "HABITAT_D1_DATABASE_ID"),
    token: isPresent(env, "HABITAT_D1_API_TOKEN")
  };
  const commandStore = d1.account && d1.database && d1.token;
  const taskStorage = storage.taskRepositoryReady === true;
  // An approval-required task parks at needs_approval until an allowlisted owner device decides it.
  // With no owner device that decision route refuses every caller, so the executor would mount with
  // no way to finish an approval. This is reported separately from the safety gates: enabling is not
  // unsafe, but every approval would be undecidable, and the two facts must not be merged into one.
  // Distinct ids, not entries: the same device listed under both spellings (or twice in one list) is
  // one owner, and a count of 3 for one phone is exactly the kind of report that hides a real problem.
  const ownerDevices = [...new Set(["HABITAT_OWNER_DEVICE_ID", "HABITAT_OWNER_DEVICE_IDS"]
    .flatMap(key => raw(env, key).split(","))
    .map(value => value.trim())
    .filter(Boolean))];
  const ownerApprovalPath = ownerDevices.length > 0
    ? {
        configured: true,
        count: ownerDevices.length,
        detail: "An allowlisted owner device can decide approval-required tasks.",
        nextAction: null
      }
    : {
        configured: false,
        count: 0,
        detail: "No owner device is allowlisted, so an approval-required task would park at needs_approval and every decision route would refuse the caller.",
        nextAction: "Add HABITAT_OWNER_DEVICE_IDS to the deployment environment with the paired device id (an identifier, never a token)."
      };

  const gates = [
    {
      gate: "executor_flag",
      env: "NEXUS_RUNTIME_ENABLED",
      required: true,
      satisfied: flag.enabled,
      state: flag.state,
      detail: flag.detail
    },
    {
      gate: "command_store",
      env: "CLOUDFLARE_ACCOUNT_ID, HABITAT_D1_DATABASE_ID, HABITAT_D1_API_TOKEN",
      required: true,
      satisfied: commandStore,
      state: commandStore ? "configured" : "missing",
      detail: commandStore
        ? "A D1 command task store can be built from the configured account, database and token."
        : "The command task store cannot be built; the executor refuses to mount."
    },
    {
      gate: "task_storage",
      required: true,
      satisfied: taskStorage,
      state: taskStorage ? "ready" : "not_ready",
      detail: taskStorage
        ? "Durable task storage is initialized for this process."
        : "Durable task storage is not initialized; a worker must not claim work it cannot persist."
    },
    {
      gate: "free_only",
      env: "NEXUS_FREE_ONLY",
      required: true,
      satisfied: freeOnly.enabled,
      state: freeOnly.state,
      detail: freeOnly.state === "enforced_by_default"
        ? "NEXUS_FREE_ONLY is unset, so the free-adapter-only default is already in force."
        : freeOnly.detail
    }
  ];

  const blocking = gates.filter(gate => gate.required && !gate.satisfied);
  const started = execution?.started === true;
  const configured = execution?.configured === true;

  return {
    enabled: flag.enabled,
    mounted: configured,
    started,
    state: flag.enabled ? (started ? "enabled" : "enabled_not_started") : "disabled",
    // What an operator must change, by exact variable name. Never a value.
    blockers: blocking.map(gate => gate.env || gate.gate),
    safeToEnable: blocking.length === 0,
    gates,
    freeOnly: freeOnly.enabled,
    modelProvider: { provider: provider.activeProvider, state: provider.state, inferenceVerified: provider.inferenceVerified },
    ownerApprovalPath,
    nextAction: blocking.length === 0
      ? flag.enabled
        ? "Gates are satisfied; confirm the executor mounted and its heartbeat is fresh."
        : 'All gates except the operator flag are satisfied. Set NEXUS_RUNTIME_ENABLED="true" to mount the executor.'
      : blocking.length === 1 && blocking[0].gate === "executor_flag"
        // The common case: everything is wired, and one flag spelling is the only thing left.
        ? 'Everything else is ready. Set NEXUS_RUNTIME_ENABLED="true" to mount the executor.' +
          (ownerApprovalPath.configured ? "" : " Approval-required tasks stay undecidable until HABITAT_OWNER_DEVICE_IDS is set.")
        : "Resolve " + blocking.map(gate => gate.env || gate.gate).join(", ") + " before enabling the executor.",
    // These are properties of the code, not of configuration: no environment flag removes them.
    safetyInvariants: [
      { invariant: "owner_approval", enforced: true, detail: "A task with a requested approval parks at needs_approval and is not claimable until an owner device decides." },
      { invariant: "side_effecting_adapters", enforced: true, detail: "Side-effecting adapters are refused until idempotency protection exists; only read-only adapters are registered." },
      { invariant: "bypass_flag", enforced: true, detail: "No environment variable grants unrestricted autonomy or skips the approval gate." }
    ],
    defaultGates: [...DEFAULT_NEXUS_GATES]
  };
}
