import { join } from "node:path";
import type { ChatThinkingLevel } from "./chat-settings-shared";
import { displaySettingsPath } from "./settings-path-display";
import type { DefaultPreferencesEdit } from "./project-model-preferences";

export { isThinkingLevel, type DefaultPreferencesEdit } from "./project-model-preferences";

/** Only these operations are needed to persist defaults; the SDK implements
 * this structurally at the compatibility boundary. The application policy
 * needs no SettingsManager internals, credentials, or other settings values.
 */
export interface DefaultPreferencesStorage {
  getProjectSettings(): { defaultProvider?: unknown; defaultModel?: unknown; defaultThinkingLevel?: unknown };
  drainErrors(): readonly { scope: "global" | "project"; error: Error }[];
  setDefaultModelAndProvider(provider: string, modelId: string): void;
  setDefaultThinkingLevel(level: ChatThinkingLevel): void;
  flush(): Promise<void>;
}

/**
 * Project settings keys that would hide this edit.
 *
 * `SettingsManager` only ever writes the global file, and a project
 * `.pi/settings.json` value wins over it, so writing a default the project
 * overrides would report success while new chats kept starting with the
 * project's choice. The route refuses instead and names the file.
 */
export function shadowingProjectKeys(
  settingsManager: DefaultPreferencesStorage,
  edit: DefaultPreferencesEdit,
): string[] {
  const project = settingsManager.getProjectSettings();
  const keys: string[] = [];
  if (edit.model) {
    if (project.defaultProvider !== undefined) keys.push("defaultProvider");
    if (project.defaultModel !== undefined) keys.push("defaultModel");
  }
  if (edit.thinkingLevel && project.defaultThinkingLevel !== undefined) keys.push("defaultThinkingLevel");
  return keys;
}

export function projectSettingsPath(cwd: string): string {
  return displaySettingsPath(join(cwd, ".pi", "settings.json"));
}

/**
 * Persist the global defaults new sessions start with, like the TUI's Ctrl+S
 * in `/model` and `/thinking`.
 *
 * `SettingsManager` skips the write when it could not load the settings file
 * and collects storage failures instead of throwing, so the queue is drained
 * here: a default that did not reach disk must not report success.
 */
export async function writeDefaultPreferences(
  settingsManager: DefaultPreferencesStorage,
  edit: DefaultPreferencesEdit,
): Promise<void> {
  const loadErrors = settingsManager.drainErrors();
  // Both files must be readable: an unreadable trusted project file might
  // contain a default that would shadow a newly written global preference.
  // Never report a save whose effective scope we could not verify.
  if (loadErrors.length > 0) throw loadErrors[0].error;
  if (edit.model) settingsManager.setDefaultModelAndProvider(edit.model.provider, edit.model.modelId);
  if (edit.thinkingLevel) settingsManager.setDefaultThinkingLevel(edit.thinkingLevel);
  await settingsManager.flush();
  const errors = settingsManager.drainErrors();
  if (errors.length > 0) throw errors[0].error;
}
