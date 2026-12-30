// The Pi compatibility implementation of the app model-preferences port.
// Runtime/auth details never cross this boundary into the HTTP handlers.
import { join } from "node:path";
import { defaultAgentDir } from "./agent-dir";
import { createAgentSessionServices } from "./app-session-factory";
import { createAppModelRuntime } from "./app-model-runtime";
import { projectTrustReloadOptions } from "./project-trust";
import { llamaCppExtension } from "./pi-sdk-internals";
import { providerDisplayNames, rememberProviderModels, withDeferredProviderModels } from "./deferred-provider-models";
import { orderSelectorModels, resolveVisibleModels, selectInitialModelScope } from "./model-scope";
import { withModelRuntimeError, type ModelsData } from "./models-cache";
import { isChatWorkspacePath } from "./chat-workspace";
import { readChatSettings, resolveChatStartDefaults } from "./chat-settings";
import { projectSettingsPath, shadowingProjectKeys, writeDefaultPreferences } from "./default-preferences";
import type { DefaultPreferencesEdit, DefaultPreferencesSaveOutcome, ProjectModelPreferences } from "./project-model-preferences";

const EXTENDED_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function supportedThinkingLevels(model: {
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<string, string | null>>;
}): string[] {
  if (!model.reasoning) return ["off"];
  return EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

async function loadServices(cwd: string) {
  const agentDir = defaultAgentDir();
  // Gate untrusted project extensions: enumerating models still imports and
  // runs a repository's .pi/extensions factories, so honor project trust here
  // too (see lib/project-trust.ts, #236).
  const trustReloadOptions = projectTrustReloadOptions(cwd, agentDir);
  return createAgentSessionServices({
    cwd,
    agentDir,
    // llama.cpp is registered by an inline factory, not a file extension; the
    // picker needs its models like the session and auth routes have them.
    modelRuntime: await createAppModelRuntime({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") }),
    resourceLoaderOptions: { extensionFactories: [llamaCppExtension] },
    ...(trustReloadOptions ? { resourceLoaderReloadOptions: trustReloadOptions } : {}),
  });
}

async function readCatalog(cwd: string, services: Awaited<ReturnType<typeof loadServices>>): Promise<ModelsData> {
  const nameMap = new Map<string, string>();
  let defaultModel: ModelsData["defaultModel"] = null;
  const thinkingLevels: Record<string, string[]> = {};
  const thinkingLevelMaps: Record<string, Record<string, string | null>> = {};

  const modelError = services.modelRuntime.getError();
  const settings = services.settingsManager;
  await rememberProviderModels(services.modelRuntime);
  // `enabledModels` supports globs and fuzzy patterns, so resolve it the same
  // way the CLI does instead of comparing pattern strings literally (#307).
  const scope = await resolveVisibleModels(
    withDeferredProviderModels(services.modelRuntime),
    settings.getEnabledModels(),
  );
  const { visible, thinkingLevelPins, warnings } = scope;
  const providerNames = providerDisplayNames(services.modelRuntime);
  const modelList: ModelsData["modelList"] = orderSelectorModels(scope).map((m) => ({
    id: m.id,
    name: m.name,
    provider: m.provider,
    providerName: providerNames.get(m.provider) ?? m.provider,
    input: m.input,
  }));
  for (const m of visible) {
    const key = `${m.provider}:${m.id}`;
    nameMap.set(key, m.name);
    thinkingLevels[key] = supportedThinkingLevels(m);
    if (m.thinkingLevelMap) thinkingLevelMaps[key] = m.thinkingLevelMap;
  }

  const defaultProvider = settings.getDefaultProvider();
  const defaultModelId = settings.getDefaultModel();
  // A new chat starts on the model and reasoning level chosen in Settings › Chats, so the
  // composer must show the same ones the server will start with.
  const chatStart = isChatWorkspacePath(cwd)
    ? resolveChatStartDefaults(readChatSettings(), visible)
    : {};
  const initial = selectInitialModelScope(scope, {
    ...(chatStart.requestedModel ? { requestedModel: chatStart.requestedModel } : {}),
    ...(chatStart.thinkingLevel ? { thinkingLevel: chatStart.thinkingLevel } : {}),
    ...(defaultProvider && defaultModelId
      ? { defaultModel: { provider: defaultProvider, modelId: defaultModelId } }
      : {}),
  });
  if (initial.model) {
    defaultModel = { provider: initial.model.provider, modelId: initial.model.id };
  }
  const defaultThinkingLevel = initial.thinkingLevel
    ?? (initial.model
      ? settings.getModelThinkingLevel(initial.model.provider, initial.model.id)
      : undefined)
    ?? settings.getDefaultThinkingLevel()
    ?? null;

  return withModelRuntimeError(
    {
      models: Object.fromEntries(nameMap),
      modelList,
      defaultModel,
      defaultThinkingLevel,
      savedDefaultThinkingLevel: settings.getDefaultThinkingLevel() ?? null,
      thinkingLevels,
      thinkingLevelMaps,
      thinkingLevelPins,
      ...(warnings.length > 0 ? { modelScopeWarnings: warnings } : {}),
    },
    modelError,
  );
}

async function saveDefault(cwd: string, services: Awaited<ReturnType<typeof loadServices>>, edit: DefaultPreferencesEdit): Promise<DefaultPreferencesSaveOutcome> {
  const { settingsManager } = services;
  const shadowed = shadowingProjectKeys(settingsManager, edit);
  if (shadowed.length > 0) {
    return { kind: "project-scope", settingsPath: projectSettingsPath(cwd), keys: shadowed };
  }
  if (edit.model) {
    // Only a model the selector can offer is a default that actually takes
    // effect: startup falls back to the first scoped model otherwise.
    const scope = await resolveVisibleModels(withDeferredProviderModels(services.modelRuntime), settingsManager.getEnabledModels());
    const { provider, modelId } = edit.model;
    if (!scope.visible.some((model) => model.provider === provider && model.id === modelId)) {
      return { kind: "unavailable", provider, modelId };
    }
  }
  await writeDefaultPreferences(settingsManager, edit);
  return { kind: "saved" };
}

/** The selection and default routes open this same project-trusted scope.
 * No shared cache of writable settings; every invocation loads fresh services.
 */
export async function openProjectModelPreferences(cwd: string): Promise<ProjectModelPreferences> {
  const services = await loadServices(cwd);
  return {
    readCatalog: () => readCatalog(cwd, services),
    saveDefault: (edit) => saveDefault(cwd, services, edit),
  };
}
