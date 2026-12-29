import { join, resolve } from "path";
import { displaySettingsPath } from "./settings-path-display";
import { getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  resolveModelScopeWithDiagnostics,
  SettingsManager,
  type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import {
  computeEnabledModelsState,
  modelRefProvider,
  type EnabledModelsInput,
  type EnabledModelsModelView,
  type EnabledModelsProviderView,
  type EnabledModelsView,
  type PatternResolution,
} from "./enabled-models";
import { getProjectTrustStatus } from "./project-trust";
import { getModelRuntimeWithExtensions } from "./model-runtime";
import { withDeferredProviderModels } from "./deferred-provider-models";
import { filterProvidersWithoutStoredCredential } from "./model-scope";
import { invalidateModelsCache } from "./models-cache";
import { serializeByKey } from "./key-serializer";
import { sessionPathKey } from "./session-path";
import { applyEnabledModelsCommand, type EnabledModelsPreferences, type EnabledModelsResolution } from "./enabled-models-commands";

export { displaySettingsPath } from "./settings-path-display";

/**
 * SDK adapter for the pure `enabledModels` editor in `lib/enabled-models.ts`.
 *
 * Pattern matching lives in the SDK resolver, so each configured pattern is
 * resolved on its own here to learn which models it covers and which thinking
 * level it pins. Resolving them one by one — instead of all at once, like
 * `lib/model-scope.ts` does for the selector — is what lets an edit touch only
 * the pattern responsible for a given model.
 */

const modelNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function modelRef(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`;
}

/**
 * Resolve every configured pattern separately, keeping the input order.
 *
 * `resolveModelScopeWithDiagnostics()` wants a `ModelRuntime`; a snapshot shim
 * keeps the matching rules identical without touching the network or the
 * credential store between patterns.
 */
export async function resolvePatternMatches(
  patterns: readonly string[],
  models: readonly Model<Api>[],
): Promise<PatternResolution[]> {
  const snapshotRuntime = { getAvailable: async () => models } as ModelRuntime;
  const resolutions: PatternResolution[] = [];
  for (const pattern of patterns) {
    let scopedModels: { model: Model<Api>; thinkingLevel?: string }[] = [];
    try {
      ({ scopedModels } = await resolveModelScopeWithDiagnostics([pattern], snapshotRuntime));
    } catch {
      // A malformed entry still belongs to the user's config; treat it as
      // matching nothing so it is preserved verbatim. (An ambiguous bare id
      // resolves to every provider offering it, pi 1.3.)
      scopedModels = [];
    }
    const pin = scopedModels.find((scoped) => scoped.thinkingLevel)?.thinkingLevel;
    resolutions.push({
      pattern,
      matched: scopedModels.map((scoped) => modelRef(scoped.model)),
      ...(pin ? { pin } : {}),
    });
  }
  return resolutions;
}

/** Glob shapes tried for a provider, shortest first. */
const PROVIDER_GLOB_CANDIDATES = ["*", "**"];

/**
 * For each provider, the shortest glob that resolves to exactly its models.
 *
 * `provider/*` is not that glob whenever a model id contains a slash: pi matches
 * patterns with minimatch, whose `*` stops at `/`, so `commandcode/*` misses
 * `commandcode/sakana/fugu-ultra` and every other nested id. Writing an assumed
 * glob would silently disable those models, so each candidate is resolved and
 * kept only when its match set is exactly the provider's model set. A provider
 * that no candidate covers is simply absent here and gets explicit entries.
 */
export async function resolveProviderGlobs(
  models: readonly Model<Api>[],
): Promise<Record<string, string>> {
  const refsByProvider = new Map<string, Set<string>>();
  for (const model of models) {
    const refs = refsByProvider.get(model.provider);
    if (refs) refs.add(modelRef(model));
    else refsByProvider.set(model.provider, new Set([modelRef(model)]));
  }

  const globs: Record<string, string> = {};
  for (const [provider, refs] of refsByProvider) {
    const candidates = PROVIDER_GLOB_CANDIDATES.map((suffix) => `${provider}/${suffix}`);
    for (const resolution of await resolvePatternMatches(candidates, models)) {
      if (resolution.matched.length !== refs.size) continue;
      if (!resolution.matched.every((ref) => refs.has(ref))) continue;
      globs[provider] = resolution.pattern;
      break;
    }
  }
  return globs;
}

export async function buildEnabledModelsInput(
  patterns: string[] | undefined,
  models: readonly Model<Api>[],
  options: { withProviderGlobs?: boolean } = {},
): Promise<EnabledModelsInput> {
  return {
    patterns,
    availableRefs: models.map(modelRef),
    resolutions: await resolvePatternMatches(patterns ?? [], models),
    // Only an edit needs them; the read-only view never writes a pattern.
    ...(options.withProviderGlobs ? { providerGlobs: await resolveProviderGlobs(models) } : {}),
  };
}

/**
 * Provider ids whose models pi-web must not offer to edit one by one.
 *
 * A provider is built in when pi ships it or an extension registered it at
 * runtime; everything else is defined by models.json.
 */
export function customProviderIds(modelRuntime: ModelRuntime): Set<string> {
  const known = new Set<string>([...getBuiltinProviders(), ...modelRuntime.getRegisteredProviderIds()]);
  return new Set(
    modelRuntime.getProviders().map((provider) => provider.id).filter((id) => !known.has(id)),
  );
}

export interface EnabledModelDescriptor {
  provider: string;
  id: string;
  name?: string;
  contextWindow?: number;
}

export interface EnabledModelsViewOptions {
  input: EnabledModelsInput;
  models: readonly EnabledModelDescriptor[];
  providerNames: Map<string, string>;
  customProviders: ReadonlySet<string>;
  scope: "global" | "project";
  settingsPath: string;
  modelError?: string;
}

export function buildEnabledModelsView({
  input,
  models,
  providerNames,
  customProviders,
  scope,
  settingsPath,
  modelError,
}: EnabledModelsViewOptions): EnabledModelsView {
  const state = computeEnabledModelsState(input);
  const enabled = new Set(state.enabled);

  const byProvider = new Map<string, EnabledModelsModelView[]>();
  for (const model of models) {
    const ref = modelRef(model);
    const pin = state.pins[ref];
    const entry: EnabledModelsModelView = {
      id: model.id,
      name: model.name || model.id,
      ref,
      enabled: enabled.has(ref),
      ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
      ...(pin ? { thinkingPin: pin } : {}),
    };
    const list = byProvider.get(model.provider);
    if (list) list.push(entry);
    else byProvider.set(model.provider, [entry]);
  }

  const providers: EnabledModelsProviderView[] = [...byProvider.entries()].map(([id, entries]) => {
    entries.sort((a, b) => modelNameCollator.compare(a.name, b.name) || modelNameCollator.compare(a.id, b.id));
    return {
      id,
      name: providerNames.get(id) ?? id,
      kind: customProviders.has(id) ? "custom" : "builtin",
      enabledCount: entries.filter((entry) => entry.enabled).length,
      models: entries,
    };
  });
  providers.sort((a, b) => modelNameCollator.compare(a.name, b.name) || modelNameCollator.compare(a.id, b.id));

  return {
    allEnabled: state.allEnabled,
    patterns: input.patterns ?? null,
    stalePatterns: state.stalePatterns,
    enabledTotal: state.enabled.length,
    availableTotal: input.availableRefs.length,
    providers,
    scope,
    settingsPath,
    editable: scope === "global",
    ...(modelError ? { modelError } : {}),
  };
}

export interface EnabledModelsSettings {
  /** Effective value, i.e. what the model selector actually applies. */
  patterns: string[] | undefined;
  scope: "global" | "project";
  /** The file that value came from, with the home directory shortened to `~`. */
  path: string;
}

/**
 * The settings Settings › Models reads `enabledModels` from. pi creates a
 * `SettingsManager` trusting the project unless told otherwise, so an untrusted
 * folder's `.pi/settings.json` would otherwise shadow the global list here while
 * its sessions ignore it. Trusted only by the folder's decision, as sessions are.
 */
export function createEnabledModelsSettingsManager(cwd: string, agentDir: string): SettingsManager {
  return SettingsManager.create(cwd, agentDir, {
    projectTrusted: getProjectTrustStatus(cwd, agentDir).trusted,
  });
}

/**
 * Read the effective `enabledModels` and say where it comes from.
 *
 * `SettingsManager.setEnabledModels()` only ever writes the global file, and a
 * project array replaces the global one instead of merging, so a project-level
 * value makes every toggle a no-op. The route reports that instead of writing
 * something the user would never see take effect.
 */
export function readEnabledModelsSettings(
  settingsManager: SettingsManager,
  { cwd, agentDir }: { cwd: string; agentDir: string },
): EnabledModelsSettings {
  assertEnabledModelsSettingsReadable(settingsManager);
  const projectPatterns = settingsManager.getProjectSettings().enabledModels;
  const patterns = settingsManager.getEnabledModels();
  if (patterns !== undefined && (!Array.isArray(patterns) || patterns.some((pattern) => typeof pattern !== "string"))) {
    throw new Error("Invalid enabledModels settings");
  }
  const scope = projectPatterns === undefined ? "global" : "project";
  return {
    patterns,
    scope,
    path: displaySettingsPath(scope === "project"
      ? join(cwd, ".pi", "settings.json")
      : join(agentDir, "settings.json")),
  };
}

/**
 * Persist a new global `enabledModels`, merging into whatever is on disk now.
 *
 * `SettingsManager` skips the write when it could not load the settings file,
 * and it collects storage failures instead of throwing, so the queue is drained
 * here: a toggle that did not reach disk must not report success.
 */
export async function writeEnabledModels(
  settingsManager: SettingsManager,
  patterns: string[] | undefined,
): Promise<void> {
  assertEnabledModelsSettingsReadable(settingsManager);
  settingsManager.setEnabledModels(patterns);
  await settingsManager.flush();
  const errors = settingsManager.drainErrors();
  if (errors.length > 0) throw errors[0].error;
}

function assertEnabledModelsSettingsReadable(settingsManager: SettingsManager): void {
  // An unreadable trusted project may override global settings. Refuse even
  // an unchanged toggle or read rather than claiming the scope is global.
  const errors = settingsManager.drainErrors();
  if (errors.length > 0) throw errors[0].error;
}

interface RequestContext {
  modelRuntime: ModelRuntime;
  models: readonly Model<Api>[];
  settingsManager: SettingsManager;
  paths: { cwd: string; agentDir: string };
}

async function loadContext(cwd: string, agentDir: string): Promise<RequestContext> {
  const modelRuntime = withDeferredProviderModels(await getModelRuntimeWithExtensions());
  return {
    modelRuntime,
    // This is the global model editor, not a project-local provider catalog.
    // Apply the same stored-credential listing cut as the session selector.
    models: await filterProvidersWithoutStoredCredential(await modelRuntime.getAvailable(), modelRuntime),
    settingsManager: createEnabledModelsSettingsManager(cwd, agentDir),
    paths: { cwd, agentDir },
  };
}

async function buildView(context: RequestContext): Promise<EnabledModelsView> {
  const { patterns, scope, path } = readEnabledModelsSettings(context.settingsManager, context.paths);
  const input = await buildEnabledModelsInput(patterns, context.models);
  const providerNames = new Map(context.modelRuntime.getProviders().map((provider) => [provider.id, provider.name]));
  const modelError = context.modelRuntime.getError();
  return buildEnabledModelsView({
    input, models: context.models, providerNames,
    customProviders: customProviderIds(context.modelRuntime),
    scope, settingsPath: path,
    ...(modelError ? { modelError } : {}),
  });
}

const SCOPE_WRITE_QUEUE_KEY = Symbol.for("pi-web:enabled-models-scope-write");
export const enabledModelsPreferences: EnabledModelsPreferences = {
  async read(cwd) {
    return buildView(await loadContext(cwd, getAgentDir()));
  },
  async mutate(cwd, command) {
    const agentDir = getAgentDir();
    // The target is the global settings file, regardless of the supplied cwd.
    // Do not prepare two edits concurrently from the same pre-write scope.
    // Cross-process writes still use the SDK's existing storage contract.
    return serializeByKey(SCOPE_WRITE_QUEUE_KEY, sessionPathKey(resolve(agentDir, "settings.json")), async () => {
      const context = await loadContext(cwd, agentDir);
      const { patterns, scope } = readEnabledModelsSettings(context.settingsManager, context.paths);
      if (scope === "project") return { ok: false, reason: "project-scope" };
      const resolution: EnabledModelsResolution = {
        resolve: (next) => buildEnabledModelsInput(next, context.models, { withProviderGlobs: true }),
        refsForProvider: (id) => context.models.filter((model) => model.provider === id).map(modelRef),
      };
      const edit = await applyEnabledModelsCommand(command, await resolution.resolve(patterns), resolution);
      if (!edit.ok) return edit;
      if (edit.changed) {
        await writeEnabledModels(context.settingsManager, edit.patterns);
        invalidateModelsCache();
      }
      return { ok: true, view: await buildView(context) };
    });
  },
};

export { modelRefProvider };
export type { EnabledModelsModelView, EnabledModelsProviderView, EnabledModelsView };
