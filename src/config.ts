import { RequestError, type AvailableCommand, type SessionConfigOption, type SessionConfigSelectOption, type SessionMode, type SessionModeState } from "@agentclientprotocol/sdk";
import type { ConfigView, EffortOptions, Model, Session, SkillRow } from "@koma-community/sdk";
import type { ApprovalMode, KomaAcpLogger } from "./types.js";

export const MODE_CONFIG_ID = "mode";
export const MODEL_CONFIG_ID = "model";
export const THOUGHT_LEVEL_CONFIG_ID = "thought_level";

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
}

/**
 * Queries Koma's session configuration and effort options to build ACP
 * `SessionConfigOption[]` (`mode`, `model`, `thought_level`).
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

  // 2. Model config option (from Koma `config.get`)
  let mainModelUuid: string | null = null;
  let currentModelValue: string | null = null;
  const switchableModels = new Map<string, Model>();

  if (session.supports("config.get")) {
    try {
      const view = await session.getConfig({ view: "session" });
      const modelOption = buildModelConfigOption(view, fallbackModelId, switchableModels);
      if (modelOption) {
        mainModelUuid = modelOption.mainModelUuid;
        currentModelValue = modelOption.currentValue;
        options.push(modelOption.option);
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

  return {
    configOptions: options,
    mainModelUuid,
    switchableModels,
    currentModelValue,
  };
}

function buildModelConfigOption(
  view: ConfigView,
  fallbackModelId: string,
  switchableModels: Map<string, Model>,
): { option: SessionConfigOption; mainModelUuid: string | null; currentValue: string } | null {
  const userOwnedProviders = new Set(
    view.providers.filter((p) => !p.managed).map((p) => p.provider_uuid),
  );
  const mainRoute = view.roles.find((r) => r.role === "main") ?? null;
  const mainModelUuid = mainRoute?.model_uuid ?? null;

  const selectOptions: SessionConfigSelectOption[] = [];
  const seenValues = new Set<string>();

  for (const model of view.models) {
    const isSwitchable =
      model.provider_kind === "provider" &&
      userOwnedProviders.has(model.provider_uuid) &&
      typeof model.provider_name === "string" &&
      model.provider_name.length > 0;
    const isCurrent = mainModelUuid !== null && model.model_uuid === mainModelUuid;

    if (!isSwitchable && !isCurrent) continue;
    if (seenValues.has(model.model_uuid)) continue;

    seenValues.add(model.model_uuid);
    if (isSwitchable) {
      switchableModels.set(model.model_uuid, model);
    }

    const descriptionParts: string[] = [];
    if (model.provider_name) descriptionParts.push(model.provider_name);
    if (model.model_id && model.model_id !== model.name) {
      descriptionParts.push(model.model_id);
    }
    if (model.route) descriptionParts.push(`route: ${model.route}`);

    selectOptions.push({
      value: model.model_uuid,
      name: model.name || model.model_id,
      description: descriptionParts.length > 0 ? descriptionParts.join(" · ") : null,
    });
  }

  let currentValue: string | null =
    mainModelUuid && seenValues.has(mainModelUuid) ? mainModelUuid : null;

  if (!currentValue) {
    const effective =
      mainRoute?.effective_model ?? mainRoute?.configured_model ?? fallbackModelId;
    if (effective) {
      const matched = view.models.find(
        (m) => m.model_id === effective && seenValues.has(m.model_uuid),
      );
      if (matched) {
        currentValue = matched.model_uuid;
      } else {
        currentValue = effective;
        selectOptions.unshift({
          value: effective,
          name: effective,
          description: mainRoute?.provider_name ?? "Active Koma model",
        });
      }
    }
  }

  if (!currentValue || selectOptions.length === 0) {
    return null;
  }

  return {
    mainModelUuid,
    currentValue,
    option: {
      id: MODEL_CONFIG_ID,
      name: "Model",
      description: "Main model used by this Koma session.",
      category: "model",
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
 * Applies a `model` config option selection onto a live Koma session via `session.configure`.
 */
export async function applyModelSelection(
  session: Session,
  snapshot: SessionConfigSnapshot,
  targetValue: string,
): Promise<void> {
  if (targetValue === snapshot.currentModelValue) {
    return;
  }

  const target = snapshot.switchableModels.get(targetValue);
  if (!target || !target.provider_name) {
    throw RequestError.invalidParams(
      { configId: MODEL_CONFIG_ID, value: targetValue },
      "Selected model is unknown or belongs to an extension/OAuth provider that cannot be switched via Koma SDK configure.",
    );
  }

  await session.configure({
    models: {
      main: {
        provider: target.provider_name,
        model_id: target.model_id,
        ...(target.route ? { route: target.route } : {}),
      },
    },
  });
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
