import {
  RequestError,
  type AvailableCommand,
  type SessionConfigOption,
  type SessionConfigSelectOption,
  type SessionMode,
  type SessionModeState,
} from "@agentclientprotocol/sdk";
import type {
  ConfigView,
  EffortOptions,
  Model,
  ModelAssignment,
  ModelRoleName,
  RoleRoute,
  Session,
  SkillRow,
} from "@koma-community/sdk";
import type {
  ApprovalMode,
  KomaAcpLogger,
  RoleModelOverrides,
  SecondaryModelRoleName,
} from "./types.js";

export const MODE_CONFIG_ID = "mode";
export const MODEL_CONFIG_ID = "model";
export const THOUGHT_LEVEL_CONFIG_ID = "thought_level";
export const PLANNER_MODEL_CONFIG_ID = "planner_model";
export const COMPACTOR_MODEL_CONFIG_ID = "compactor_model";
export const SAFEGUARD_MODEL_CONFIG_ID = "safeguard_model";
export const AWARENESS_MODEL_CONFIG_ID = "awareness_model";

export const INHERIT_MAIN_VALUE = "inherit_main";
export const UNASSIGNED_MODEL_VALUE = "unassigned";

export const ROLE_MODEL_CONFIG_IDS: Readonly<Record<ModelRoleName, string>> = {
  main: MODEL_CONFIG_ID,
  planner: PLANNER_MODEL_CONFIG_ID,
  compactor: COMPACTOR_MODEL_CONFIG_ID,
  safeguard: SAFEGUARD_MODEL_CONFIG_ID,
  awareness: AWARENESS_MODEL_CONFIG_ID,
};

export const SECONDARY_MODEL_ROLES: readonly SecondaryModelRoleName[] = [
  "planner",
  "compactor",
  "safeguard",
  "awareness",
];

const CONFIG_ID_TO_ROLE = new Map<string, ModelRoleName>(
  (Object.entries(ROLE_MODEL_CONFIG_IDS) as [ModelRoleName, string][]).map(([role, id]) => [
    id,
    role,
  ]),
);

export function getModelRoleForConfigId(configId: string): ModelRoleName | null {
  return CONFIG_ID_TO_ROLE.get(configId) ?? null;
}

interface SecondaryRoleMeta {
  id: string;
  name: string;
  description: string;
  inheritsMain: boolean;
}

const SECONDARY_ROLE_META: Readonly<Record<SecondaryModelRoleName, SecondaryRoleMeta>> = {
  planner: {
    id: PLANNER_MODEL_CONFIG_ID,
    name: "Planner Model",
    description: "Model used when Koma drafts plans. Inherits Main when unassigned.",
    inheritsMain: true,
  },
  compactor: {
    id: COMPACTOR_MODEL_CONFIG_ID,
    name: "Compactor Model",
    description:
      "Model used to summarize and compact long conversations. Inherits Main when unassigned.",
    inheritsMain: true,
  },
  safeguard: {
    id: SAFEGUARD_MODEL_CONFIG_ID,
    name: "Safeguard Model",
    description:
      "Guardrails classifier model used to check risky requests and tool calls. Does not inherit Main when unassigned.",
    inheritsMain: false,
  },
  awareness: {
    id: AWARENESS_MODEL_CONFIG_ID,
    name: "Awareness Model",
    description:
      "Model used to read project docs and build project awareness summaries. Inherits Main when unassigned.",
    inheritsMain: true,
  },
};

const ALL_MODES: readonly SessionMode[] = [
  {
    id: "ask",
    name: "Ask",
    description: "Request permission from the ACP client before risky tool calls.",
  },
  {
    id: "auto",
    name: "Auto-approve",
    description: "Automatically approve tool gates in this session.",
  },
  {
    id: "reject",
    name: "Reject gates",
    description: "Automatically deny approval-requiring tool gates.",
  },
];

export function isApprovalMode(value: string): value is ApprovalMode {
  return value === "ask" || value === "auto" || value === "reject";
}

export function buildModeState(
  currentMode: ApprovalMode,
  externalApprovals: boolean,
): SessionModeState {
  const availableModes = externalApprovals
    ? [...ALL_MODES]
    : ALL_MODES.filter((mode) => mode.id === "reject");

  return {
    currentModeId: externalApprovals ? currentMode : "reject",
    availableModes,
  };
}

export interface SessionConfigSnapshot {
  configOptions: SessionConfigOption[];
  mainModelUuid: string | null;
  switchableModels: Map<string, Model>;
  currentModelValue: string | null;
  currentRoleValues: Partial<Record<ModelRoleName, string>>;
}

/**
 * Queries Koma's session configuration and effort options to build ACP
 * `SessionConfigOption[]` (`mode`, `model`, `thought_level`, and per-role
 * model options `planner_model`, `compactor_model`, `safeguard_model`,
 * `awareness_model`).
 */
export async function buildSessionConfigSnapshot(
  session: Session,
  currentMode: ApprovalMode,
  externalApprovals: boolean,
  fallbackModelId: string,
  logger: KomaAcpLogger,
): Promise<SessionConfigSnapshot> {
  const options: SessionConfigOption[] = [];

  // 1. Mode config option (kept in sync with SessionModeState)
  const modeState = buildModeState(currentMode, externalApprovals);
  options.push({
    id: MODE_CONFIG_ID,
    name: "Approval Mode",
    description: "Controls how Koma handles tool approval gates.",
    category: "mode",
    type: "select",
    currentValue: modeState.currentModeId,
    options: modeState.availableModes.map((mode) => ({
      value: mode.id,
      name: mode.name,
      description: mode.description ?? null,
    })),
  });

  // 2. Model config options (from Koma `config.get`)
  let mainModelUuid: string | null = null;
  let currentModelValue: string | null = null;
  let switchableModels = new Map<string, Model>();
  const currentRoleValues: Partial<Record<ModelRoleName, string>> = {};
  const secondaryOptions: SessionConfigOption[] = [];

  if (session.supports("config.get")) {
    try {
      const view = await session.getConfig({ view: "session" });
      switchableModels = collectSwitchableModels(view);
      const canUnassign = session.supports("config.roles.unassign");

      const mainOption = buildMainModelConfigOption(
        view,
        fallbackModelId,
        switchableModels,
      );
      if (mainOption) {
        mainModelUuid = mainOption.mainModelUuid;
        currentModelValue = mainOption.currentValue;
        currentRoleValues.main = mainOption.currentValue;
        options.push(mainOption.option);
      }

      const mainDisplayLabel = mainOption?.displayLabel ?? (fallbackModelId || null);

      for (const role of SECONDARY_MODEL_ROLES) {
        const built = buildSecondaryRoleConfigOption(
          role,
          view,
          switchableModels,
          canUnassign,
          mainDisplayLabel,
        );
        if (built) {
          currentRoleValues[role] = built.currentValue;
          secondaryOptions.push(built.option);
        }
      }
    } catch (err) {
      logger("warn", "Failed to read Koma config for ACP model options", {
        sessionId: session.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 3. Effort / thought_level config option (from Koma `config.effort.get`)
  if (session.supports("config.effort.get") && session.supports("config.effort.set")) {
    try {
      const effort = await session.getEffort({ wait_ms: 1000 });
      if (effort.main_model_uuid) {
        mainModelUuid = effort.main_model_uuid;
      }
      const effortOption = buildEffortConfigOption(effort);
      if (effortOption) {
        options.push(effortOption);
      }
    } catch (err) {
      logger("debug", "Skipping Koma effort config option", {
        sessionId: session.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 4. Secondary per-role models (`planner_model`, `compactor_model`, `safeguard_model`, `awareness_model`)
  options.push(...secondaryOptions);

  return {
    configOptions: options,
    mainModelUuid,
    switchableModels,
    currentModelValue,
    currentRoleValues,
  };
}

/**
 * Collects user-owned provider models that can be assigned safely via Koma SDK `configure`.
 * Excludes models whose provider name collides with an extension-managed provider.
 */
function collectSwitchableModels(view: ConfigView): Map<string, Model> {
  const managedProviderNames = new Set(
    view.providers.filter((p) => p.managed).map((p) => p.name),
  );
  const userOwnedProviders = new Set(
    view.providers
      .filter((p) => !p.managed && !managedProviderNames.has(p.name))
      .map((p) => p.provider_uuid),
  );

  const switchable = new Map<string, Model>();
  for (const model of view.models) {
    if (
      model.provider_kind === "provider" &&
      userOwnedProviders.has(model.provider_uuid) &&
      typeof model.provider_name === "string" &&
      model.provider_name.length > 0 &&
      !managedProviderNames.has(model.provider_name) &&
      !switchable.has(model.model_uuid)
    ) {
      switchable.set(model.model_uuid, model);
    }
  }
  return switchable;
}

/**
 * Matches a Koma `RoleRoute` to its global catalogue `Model`, checking `source_uuid`
 * (for cloned session pins) before `model_uuid`, and falling back to `(provider_uuid, model_id)`.
 */
function resolveRouteCatalogueModel(
  view: ConfigView,
  route: RoleRoute | null,
  fallbackModelId: string | null,
): Model | null {
  if (route?.source_uuid) {
    const bySource = view.models.find((m) => m.model_uuid === route.source_uuid);
    if (bySource) return bySource;
  }
  if (route?.model_uuid) {
    const byUuid = view.models.find((m) => m.model_uuid === route.model_uuid);
    if (byUuid) return byUuid;
  }
  if (!route?.source_uuid && !route?.model_uuid) {
    const targetId = route?.effective_model ?? route?.configured_model ?? fallbackModelId;
    if (targetId) {
      if (route?.provider_uuid) {
        const byProvider = view.models.find(
          (m) => m.provider_uuid === route.provider_uuid && m.model_id === targetId,
        );
        if (byProvider) return byProvider;
      }
      return view.models.find((m) => m.model_id === targetId) ?? null;
    }
  }
  return null;
}

function formatModelSelectOption(
  model: Model,
  extraNotes: readonly string[] = [],
): SessionConfigSelectOption {
  const descriptionParts: string[] = [];
  if (model.provider_name) descriptionParts.push(model.provider_name);
  if (model.model_id && model.model_id !== model.name) {
    descriptionParts.push(model.model_id);
  }
  if (model.route) descriptionParts.push(`route: ${model.route}`);
  for (const note of extraNotes) {
    if (note) descriptionParts.push(note);
  }

  return {
    value: model.model_uuid,
    name: model.name || model.model_id,
    description: descriptionParts.length > 0 ? descriptionParts.join(" · ") : null,
  };
}

function buildSyntheticRouteOption(
  value: string,
  name: string,
  route: RoleRoute | null,
  fallbackDescription: string,
  extraNotes: readonly string[] = [],
): SessionConfigSelectOption {
  const parts: string[] = [];
  if (route?.provider_name) parts.push(route.provider_name);
  if (route?.configured_model && route.configured_model !== name) {
    parts.push(route.configured_model);
  }
  for (const note of extraNotes) {
    if (note) parts.push(note);
  }
  return {
    value,
    name,
    description: parts.length > 0 ? parts.join(" · ") : fallbackDescription,
  };
}

function buildMainModelConfigOption(
  view: ConfigView,
  fallbackModelId: string,
  switchableModels: Map<string, Model>,
): {
  option: SessionConfigOption;
  mainModelUuid: string | null;
  currentValue: string;
  displayLabel: string | null;
} | null {
  const mainRoute = view.roles.find((r) => r.role === "main") ?? null;
  const mainModelUuid = mainRoute?.model_uuid ?? null;

  const selectOptions: SessionConfigSelectOption[] = [];
  const optionIndexByValue = new Map<string, number>();
  const upsertOption = (opt: SessionConfigSelectOption) => {
    const idx = optionIndexByValue.get(opt.value);
    if (idx !== undefined) {
      selectOptions[idx] = opt;
    } else {
      optionIndexByValue.set(opt.value, selectOptions.length);
      selectOptions.push(opt);
    }
  };

  for (const model of switchableModels.values()) {
    upsertOption(formatModelSelectOption(model));
  }

  const extraNotes: string[] = [];
  if (mainRoute?.reason) {
    extraNotes.push(`unavailable: ${mainRoute.reason}`);
  }

  const matched = resolveRouteCatalogueModel(view, mainRoute, fallbackModelId);
  let currentValue: string | null = null;
  let displayLabel: string | null = null;

  if (matched) {
    currentValue = matched.model_uuid;
    displayLabel = matched.name || matched.model_id;
    if (extraNotes.length > 0 || !optionIndexByValue.has(matched.model_uuid)) {
      upsertOption(formatModelSelectOption(matched, extraNotes));
    }
  } else {
    const effective =
      mainRoute?.effective_model ?? mainRoute?.configured_model ?? fallbackModelId;
    if (effective) {
      const syntheticValue = mainRoute?.model_uuid ?? effective;
      currentValue = syntheticValue;
      displayLabel = effective;
      selectOptions.unshift(
        buildSyntheticRouteOption(
          syntheticValue,
          effective,
          mainRoute,
          "Active Koma model",
          extraNotes,
        ),
      );
    }
  }

  if (!currentValue || selectOptions.length === 0) {
    return null;
  }

  return {
    mainModelUuid,
    currentValue,
    displayLabel,
    option: {
      id: MODEL_CONFIG_ID,
      name: "Main Model",
      description: "Main model used for primary responses in this Koma session.",
      category: "model",
      type: "select",
      currentValue,
      options: selectOptions,
    },
  };
}

function buildSecondaryRoleConfigOption(
  role: SecondaryModelRoleName,
  view: ConfigView,
  switchableModels: Map<string, Model>,
  canUnassign: boolean,
  mainDisplayLabel: string | null,
): { option: SessionConfigOption; currentValue: string } | null {
  const meta = SECONDARY_ROLE_META[role];
  const route = view.roles.find((r) => r.role === role) ?? null;

  if (!route && switchableModels.size === 0) {
    return null;
  }

  const selectOptions: SessionConfigSelectOption[] = [];
  const optionIndexByValue = new Map<string, number>();
  const upsertOption = (opt: SessionConfigSelectOption) => {
    const idx = optionIndexByValue.get(opt.value);
    if (idx !== undefined) {
      selectOptions[idx] = opt;
    } else {
      optionIndexByValue.set(opt.value, selectOptions.length);
      selectOptions.push(opt);
    }
  };

  const isExplicit = route !== null && (route.origin === "global" || route.origin === "session");
  let currentValue: string | null = null;

  if (!meta.inheritsMain) {
    if (!isExplicit) {
      currentValue = UNASSIGNED_MODEL_VALUE;
    }
    if (canUnassign || currentValue === UNASSIGNED_MODEL_VALUE) {
      const legacyModel = route?.effective_model || route?.configured_model;
      const isLegacy = route?.origin === "legacy" && Boolean(legacyModel);
      upsertOption({
        value: UNASSIGNED_MODEL_VALUE,
        name: isLegacy ? "Unassigned (Legacy)" : "Unassigned (Fail-closed)",
        description: isLegacy
          ? `No catalogue safeguard model assigned; using legacy classifier (${legacyModel}).`
          : "No safeguard model assigned; never inherits Main and fails closed to approval prompts.",
      });
    }
  } else {
    if (!isExplicit && route?.origin === "legacy") {
      const legacyLabel = route.effective_model || route.configured_model || "Legacy";
      const legacyValue = `legacy:${legacyLabel}`;
      currentValue = legacyValue;
      upsertOption({
        value: legacyValue,
        name: `${legacyLabel} (Legacy)`,
        description: `Legacy ${role} model setting.`,
      });
    } else if (!isExplicit) {
      currentValue = INHERIT_MAIN_VALUE;
    }

    if (canUnassign || currentValue === INHERIT_MAIN_VALUE) {
      upsertOption({
        value: INHERIT_MAIN_VALUE,
        name: "Inherit Main",
        description: mainDisplayLabel
          ? `Follow the active Main model (currently ${mainDisplayLabel}).`
          : "Follow the active Main model.",
      });
    }
  }

  for (const model of switchableModels.values()) {
    upsertOption(formatModelSelectOption(model));
  }

  if (isExplicit && route) {
    const matched = resolveRouteCatalogueModel(view, route, null);
    const extraNotes: string[] = [];
    if (route.origin === "session") extraNotes.push("session override");
    if (route.reason) extraNotes.push(`unavailable: ${route.reason}`);

    if (matched) {
      currentValue = matched.model_uuid;
      if (extraNotes.length > 0 || !optionIndexByValue.has(matched.model_uuid)) {
        upsertOption(formatModelSelectOption(matched, extraNotes));
      }
    } else {
      const syntheticValue =
        route.model_uuid ?? route.effective_model ?? route.configured_model ?? "assigned";
      const syntheticName =
        route.effective_model ?? route.configured_model ?? syntheticValue;
      currentValue = syntheticValue;
      if (!optionIndexByValue.has(syntheticValue)) {
        selectOptions.unshift(
          buildSyntheticRouteOption(
            syntheticValue,
            syntheticName,
            route,
            `Assigned ${role} model`,
            extraNotes,
          ),
        );
      }
    }
  }

  if (!currentValue || selectOptions.length === 0) {
    return null;
  }

  return {
    currentValue,
    option: {
      id: meta.id,
      name: meta.name,
      description: meta.description,
      category: "model_config",
      type: "select",
      currentValue,
      options: selectOptions,
    },
  };
}

function buildEffortConfigOption(effort: EffortOptions): SessionConfigOption | null {
  if (effort.state !== "ready" || effort.options.length === 0) {
    return null;
  }

  const uniqueOptions = new Set(effort.options);
  if (effort.selected) {
    uniqueOptions.add(effort.selected);
  }

  const selectOptions: SessionConfigSelectOption[] = [...uniqueOptions].map((value) => ({
    value,
    name: formatEffortLabel(value),
    description: value === "default" ? "Use the model's default reasoning effort." : null,
  }));

  return {
    id: THOUGHT_LEVEL_CONFIG_ID,
    name: "Reasoning Effort",
    description: effort.note ?? "Reasoning effort level for the active model.",
    category: "thought_level",
    type: "select",
    currentValue: effort.selected || "default",
    options: selectOptions,
  };
}

function formatEffortLabel(value: string): string {
  if (!value) return "Default";
  return value
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * Applies a per-role model selection onto a live Koma session via `session.configure`
 * or `session.unassignRole`. Returns `true` when Koma was mutated.
 */
export async function applyRoleModelSelection(
  session: Session,
  snapshot: SessionConfigSnapshot,
  role: ModelRoleName,
  targetValue: string,
): Promise<boolean> {
  const configId = ROLE_MODEL_CONFIG_IDS[role];
  if (targetValue === (snapshot.currentRoleValues[role] ?? null)) {
    return false;
  }

  if (role !== "main") {
    if (role === "safeguard" && targetValue === INHERIT_MAIN_VALUE) {
      throw RequestError.invalidParams(
        { configId, value: targetValue },
        'Safeguard cannot inherit Main; select a model or "unassigned".',
      );
    }
    if (role !== "safeguard" && targetValue === UNASSIGNED_MODEL_VALUE) {
      throw RequestError.invalidParams(
        { configId, value: targetValue },
        'Use "inherit_main" to unassign this role.',
      );
    }
    if (
      (role === "safeguard" && targetValue === UNASSIGNED_MODEL_VALUE) ||
      (role !== "safeguard" && targetValue === INHERIT_MAIN_VALUE)
    ) {
      if (!session.supports("config.roles.unassign")) {
        throw RequestError.methodNotFound("config.roles.unassign");
      }
      await session.unassignRole({ role, scope: "global" });
      return true;
    }
  }

  const target = snapshot.switchableModels.get(targetValue);
  if (!target || !target.provider_name) {
    throw RequestError.invalidParams(
      { configId, value: targetValue },
      "Selected model is unknown or belongs to an extension/OAuth provider that cannot be switched via Koma SDK configure.",
    );
  }

  await session.configure({
    models: {
      [role]: {
        provider: target.provider_name,
        model_id: target.model_id,
        ...(target.route ? { route: target.route } : {}),
      },
    },
  });
  return true;
}

/**
 * Applies a `model` (Main) config option selection onto a live Koma session via `session.configure`.
 */
export async function applyModelSelection(
  session: Session,
  snapshot: SessionConfigSnapshot,
  targetValue: string,
): Promise<void> {
  await applyRoleModelSelection(session, snapshot, "main", targetValue);
}

function resolveModelOverrideSpec(switchable: readonly Model[], spec: string): Model | null {
  const byUuid = switchable.find((m) => m.model_uuid === spec);
  if (byUuid) return byUuid;

  const byProviderModelRoute = switchable.find(
    (m) => m.provider_name && m.route && `${m.provider_name}:${m.model_id}@${m.route}` === spec,
  );
  if (byProviderModelRoute) return byProviderModelRoute;

  const byProviderModelUnrouted = switchable.find(
    (m) => m.provider_name && !m.route && `${m.provider_name}:${m.model_id}` === spec,
  );
  if (byProviderModelUnrouted) return byProviderModelUnrouted;

  const byProviderModel = switchable.find(
    (m) => m.provider_name && `${m.provider_name}:${m.model_id}` === spec,
  );
  if (byProviderModel) return byProviderModel;

  const byModelId = switchable.find((m) => m.model_id === spec);
  if (byModelId) return byModelId;

  const lower = spec.toLowerCase();
  return switchable.find((m) => m.name.toLowerCase() === lower) ?? null;
}

/**
 * Applies startup secondary-role overrides onto a newly created Koma session.
 * Returns `true` when one or more role changes were sent to Koma.
 */
export async function applyInitialRoleModels(
  session: Session,
  roleModels: RoleModelOverrides,
  logger: KomaAcpLogger,
): Promise<boolean> {
  const requested: Array<[SecondaryModelRoleName, string]> = [];
  for (const role of SECONDARY_MODEL_ROLES) {
    const raw = roleModels[role];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      requested.push([role, trimmed]);
    }
  }

  if (requested.length === 0) {
    return false;
  }

  if (!session.supports("config.get")) {
    throw RequestError.methodNotFound("config.get");
  }

  const view = await session.getConfig({ view: "session" });
  const switchable = [...collectSwitchableModels(view).values()];

  const modelsToConfigure: Partial<Record<SecondaryModelRoleName, ModelAssignment>> = {};
  const rolesToUnassign: SecondaryModelRoleName[] = [];

  for (const [role, spec] of requested) {
    const configId = ROLE_MODEL_CONFIG_IDS[role];
    if (role === "safeguard" && spec === INHERIT_MAIN_VALUE) {
      throw RequestError.invalidParams(
        { configId, value: spec },
        'Safeguard cannot inherit Main; select a model or "unassigned".',
      );
    }
    if (role !== "safeguard" && spec === UNASSIGNED_MODEL_VALUE) {
      throw RequestError.invalidParams(
        { configId, value: spec },
        'Use "inherit_main" to unassign this role.',
      );
    }
    if (
      (role === "safeguard" && spec === UNASSIGNED_MODEL_VALUE) ||
      (role !== "safeguard" && spec === INHERIT_MAIN_VALUE)
    ) {
      if (!session.supports("config.roles.unassign")) {
        throw RequestError.methodNotFound("config.roles.unassign");
      }
      rolesToUnassign.push(role);
      continue;
    }

    const matched = resolveModelOverrideSpec(switchable, spec);
    if (!matched || !matched.provider_name) {
      throw RequestError.invalidParams(
        { configId, value: spec },
        `Configured ${role} model "${spec}" was not found among Koma's switchable user-owned provider models.`,
      );
    }

    modelsToConfigure[role] = {
      provider: matched.provider_name,
      model_id: matched.model_id,
      ...(matched.route ? { route: matched.route } : {}),
    };
  }

  let mutated = false;
  if (Object.keys(modelsToConfigure).length > 0) {
    await session.configure({ models: modelsToConfigure });
    mutated = true;
  }

  for (const role of rolesToUnassign) {
    await session.unassignRole({ role, scope: "global" });
    mutated = true;
  }

  if (mutated) {
    logger("debug", "Applied initial Koma role model overrides", {
      sessionId: session.sessionId,
      configured: Object.keys(modelsToConfigure),
      unassigned: rolesToUnassign,
    });
  }

  return mutated;
}

/**
 * Maps effective Koma skills to ACP `AvailableCommand[]` for `available_commands_update`.
 */
export function buildAvailableCommandsFromSkills(
  skills: readonly SkillRow[],
): AvailableCommand[] {
  const seen = new Set<string>();
  const commands: AvailableCommand[] = [];

  for (const skill of skills) {
    if (!skill.effective) continue;
    if (seen.has(skill.name)) continue;
    seen.add(skill.name);
    commands.push({
      name: skill.name,
      description: skill.description || `Invoke Koma skill "${skill.name}"`,
      input: {
        hint: "Optional instructions or arguments",
      },
    });
  }

  return commands;
}
