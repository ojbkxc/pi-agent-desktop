import { CHAT_THINKING_LEVELS, type ChatThinkingLevel } from "./chat-settings-shared";
import type { ModelsData } from "./models-cache";

/** Existing app wire vocabulary, also used by chat settings. */
export function isThinkingLevel(value: unknown): value is ChatThinkingLevel {
  return (CHAT_THINKING_LEVELS as readonly unknown[]).includes(value);
}

export interface DefaultPreferencesEdit {
  model?: { provider: string; modelId: string };
  thinkingLevel?: ChatThinkingLevel;
}

export type DefaultPreferencesRequestResult =
  | { ok: true; cwd?: string; edit: DefaultPreferencesEdit }
  | { ok: false; error: string };

/** Parse untrusted HTTP input before resolving paths, opening SDK services or
 * touching settings. Unknown auxiliary fields remain ignored as in v1.
 */
export function parseDefaultPreferencesRequest(value: unknown): DefaultPreferencesRequestResult {
  if (typeof value !== "object" || !value || Array.isArray(value)) {
    return { ok: false, error: "Expected a JSON object" };
  }
  const body = value as Record<string, unknown>;
  if (body.cwd !== undefined && typeof body.cwd !== "string") {
    return { ok: false, error: "Invalid cwd" };
  }
  const invalid: DefaultPreferencesRequestResult = { ok: false, error: "Expected provider and modelId, or a valid thinkingLevel" };
  const edit: DefaultPreferencesEdit = {};
  if (body.provider !== undefined || body.modelId !== undefined) {
    if (typeof body.provider !== "string" || !body.provider || typeof body.modelId !== "string" || !body.modelId) return invalid;
    edit.model = { provider: body.provider, modelId: body.modelId };
  }
  if (body.thinkingLevel !== undefined) {
    if (!isThinkingLevel(body.thinkingLevel)) return invalid;
    edit.thinkingLevel = body.thinkingLevel;
  }
  return edit.model || edit.thinkingLevel
    ? { ok: true, ...(typeof body.cwd === "string" ? { cwd: body.cwd } : {}), edit }
    : invalid;
}

export type DefaultPreferencesSaveOutcome =
  | { kind: "saved" }
  | { kind: "project-scope"; settingsPath: string; keys: string[] }
  | { kind: "unavailable"; provider: string; modelId: string };

/** App-owned project-scoped API port. Neither the transport nor its policy
 * needs provider runtime objects, credentials, raw SDK services, or settings.
 * The adapter alone owns real visibility, capability and persistence checks.
 */
export interface ProjectModelPreferences {
  readCatalog(): Promise<ModelsData>;
  saveDefault(edit: DefaultPreferencesEdit): Promise<DefaultPreferencesSaveOutcome>;
}
