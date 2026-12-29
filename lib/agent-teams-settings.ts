/**
 * 团队计划审批模式设置（pi-web/settings.json 的 `teamSettings` 段）。
 *
 * - `review`（默认）：`team_create` 强制 `spawn=false`，先提交计划卡由用户确认后再 approve + launch。
 * - `auto`：允许 lead 在 `team_create` 时直接 `spawn=true` 派发（或自主 approve + launch）。
 *
 * 优先级：环境变量 `PI_TEAM_PLAN_APPROVAL` > `pi-web/settings.json` 的 `teamSettings.planApprovalMode` > `"review"`。
 */
import { getPiWebSettingsPath, readStored, updatePiWebSettings } from "./artifact-settings";

export type TeamPlanApprovalMode = "review" | "auto";

export const TEAM_SETTINGS_KEY = "teamSettings";
export const TEAM_PLAN_APPROVAL_ENV = "PI_TEAM_PLAN_APPROVAL";
export const DEFAULT_PLAN_APPROVAL_MODE: TeamPlanApprovalMode = "review";

export interface TeamSettingsResolution {
  planApprovalMode: TeamPlanApprovalMode;
  source: "env" | "settings" | "default";
  envOverride: TeamPlanApprovalMode | null;
}

export function isPlanApprovalMode(value: unknown): value is TeamPlanApprovalMode {
  return value === "review" || value === "auto";
}

function readEnvPlanApprovalMode(): TeamPlanApprovalMode | null {
  const raw = process.env[TEAM_PLAN_APPROVAL_ENV]?.trim().toLowerCase();
  if (raw === "review" || raw === "auto") return raw;
  return null;
}

export function readStoredPlanApprovalMode(settingsPath = getPiWebSettingsPath()): TeamPlanApprovalMode | null {
  try {
    const stored = readStored(settingsPath);
    const block = stored[TEAM_SETTINGS_KEY];
    if (!block || typeof block !== "object" || Array.isArray(block)) return null;
    const mode = (block as Record<string, unknown>).planApprovalMode;
    return isPlanApprovalMode(mode) ? mode : null;
  } catch {
    return null;
  }
}

export function resolveTeamPlanApprovalMode(settingsPath = getPiWebSettingsPath()): TeamSettingsResolution {
  const envOverride = readEnvPlanApprovalMode();
  if (envOverride) {
    return {
      planApprovalMode: envOverride,
      source: "env",
      envOverride,
    };
  }
  const storedMode = readStoredPlanApprovalMode(settingsPath);
  if (storedMode) {
    return {
      planApprovalMode: storedMode,
      source: "settings",
      envOverride: null,
    };
  }
  return {
    planApprovalMode: DEFAULT_PLAN_APPROVAL_MODE,
    source: "default",
    envOverride: null,
  };
}

export function getTeamPlanApprovalMode(settingsPath = getPiWebSettingsPath()): TeamPlanApprovalMode {
  return resolveTeamPlanApprovalMode(settingsPath).planApprovalMode;
}

export function setTeamPlanApprovalMode(
  mode: TeamPlanApprovalMode,
  settingsPath = getPiWebSettingsPath(),
): TeamSettingsResolution {
  if (!isPlanApprovalMode(mode)) {
    throw new RangeError(`planApprovalMode 必须是 "review" 或 "auto"（收到 ${JSON.stringify(mode)}）`);
  }
  let existing: Record<string, unknown> = {};
  try {
    const stored = readStored(settingsPath);
    const block = stored[TEAM_SETTINGS_KEY];
    if (block && typeof block === "object" && !Array.isArray(block)) {
      existing = block as Record<string, unknown>;
    }
  } catch {
    existing = {};
  }
  updatePiWebSettings(
    {
      [TEAM_SETTINGS_KEY]: {
        ...existing,
        planApprovalMode: mode,
      },
    },
    settingsPath,
  );
  return resolveTeamPlanApprovalMode(settingsPath);
}
