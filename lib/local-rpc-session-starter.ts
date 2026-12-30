import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, SettingsManager, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { bindAppSessionFactory, type AppSessionProvider } from "./app-session-factory-contract";
import { AgentSessionWrapper } from "./rpc-manager";
import { resolveVisibleModels, selectInitialModelScope } from "./model-scope";
import { CHAT_ONLY_RESOURCE_LOADER_OPTIONS } from "./chat-only";
import type { AgentSessionLike } from "./pi-types";

type StartResult = { session: AgentSessionWrapper; realSessionId: string };
/** Fresh, private, instance-owned development startup. No HTTP route, cold recovery,
 * production registry, persistence, shared composer custody or model execution. */
export async function createLocalRpcSessionStarter(input: { optIn?: string; sessionProvider: AppSessionProvider; modelRuntime: ModelRuntime }) {
  if (process.env.NODE_ENV === "production" || !process.env.NODE_TEST_CONTEXT || input.optIn !== "fixed-synthetic-fixture") throw new Error("Local RPC development opt-in required");
  const provider = input.sessionProvider;
  if (!provider || typeof provider.createAgentSessionServices !== "function" || typeof provider.createAgentSessionFromServices !== "function" || !input.modelRuntime || typeof input.modelRuntime.getModel !== "function") throw new Error("Invalid local RPC session provider");
  const factory = bindAppSessionFactory(provider);
  const modelRuntime=input.modelRuntime;
  const root = await mkdtemp(join(tmpdir(), "pixh-local-rpc-"));
  try {
    const canonicalRoot=await realpath(root);
    const cwd = join(canonicalRoot, "workspace"), agentDir = join(canonicalRoot, "agent");
    await mkdir(cwd, { mode: 0o700 }); await mkdir(agentDir, { mode: 0o700 });
    const registry = new Map<string, AgentSessionWrapper>(), locks = new Map<string, Promise<StartResult>>();
    let closed = false, closePromise: Promise<void> | undefined;
    async function startNew(ref: { provider: string; modelId: string }): Promise<StartResult> {
      if (closed) throw new Error("Local RPC scope closed");
      if (!ref || typeof ref.provider !== "string" || typeof ref.modelId !== "string" || !modelRuntime.getModel(ref.provider, ref.modelId)) throw new Error("Local RPC exact model unavailable");
      const id = randomUUID();
      if (registry.has(id) || locks.has(id) || globalThis.__piSessions?.has(id) || globalThis.__piStartLocks?.has(id)) throw new Error("Local RPC identity collision");
      const requestedModel = { provider: ref.provider, modelId: ref.modelId };
      const operation = (async (): Promise<StartResult> => {
        let inner: AgentSessionLike | undefined, wrapper: AgentSessionWrapper | undefined;
        try {
          const sessionManager = SessionManager.inMemory(cwd, { id });
          const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" }, { projectTrusted: false });
          const services = await factory.createAgentSessionServices({ cwd, agentDir, modelRuntime: modelRuntime, settingsManager, resourceLoaderOptions: { ...CHAT_ONLY_RESOURCE_LOADER_OPTIONS, noContextFiles: true, extensionFactories: [] } });
          if (services.cwd !== cwd || services.agentDir !== agentDir || services.modelRuntime !== modelRuntime || services.settingsManager !== settingsManager || services.resourceLoader.getAgentsFiles().agentsFiles.length !== 0 || services.resourceLoader.getExtensions().extensions.length !== 0) throw new Error("Local RPC service ownership mismatch");
          const scope = await resolveVisibleModels(services.modelRuntime, settingsManager.getEnabledModels());
          const availableModels = await services.modelRuntime.getAvailable();
          const initial = selectInitialModelScope(scope, { requestedModel, availableModels });
          if (!initial.model || initial.model.provider !== requestedModel.provider || initial.model.id !== requestedModel.modelId) throw new Error("Local RPC exact model unavailable");
          const result = await factory.createAgentSessionFromServices({ services, sessionManager, model: initial.model, tools: [], ...(initial.thinkingLevel ? { thinkingLevel: initial.thinkingLevel } : {}), ...(scope.scopedModels.length ? { scopedModels: [...scope.scopedModels] } : {}) });
          inner = result.session;
          if (inner.sessionId !== id || inner.sessionManager !== sessionManager || inner.sessionFile || inner.modelRuntime !== modelRuntime || inner.model?.provider !== requestedModel.provider || inner.model?.id !== requestedModel.modelId || inner.getActiveToolNames().length) throw new Error("Local RPC session ownership mismatch");
          if (closed || registry.has(id)) throw new Error("Local RPC scope closed or duplicate");
          wrapper = new AgentSessionWrapper(inner, { chatOnly: true, localDevelopment: true, suppressCompletionNotifications: true, exactSystemPrompt: () => "" });
          const owned = wrapper;
          wrapper.onDestroy(() => { if (registry.get(id) === owned) registry.delete(id); });
          registry.set(id, wrapper); wrapper.start();
          return { session: wrapper, realSessionId: id };
        } catch (error) {
          try { if (wrapper) { await wrapper.shutdown(); await wrapper.waitUntilDisposed(5000); } else inner?.dispose(); } catch { /* preserve startup error */ }
          throw error;
        }
      })();
      locks.set(id, operation);
      try { return await operation; } finally { if (locks.get(id) === operation) locks.delete(id); }
    }
    return Object.freeze({ startNew, getOwnSession: (id: string) => registry.get(id), close() {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = (async () => {
        await Promise.allSettled([...locks.values()]);
        const wrappers = [...registry.values()]; await Promise.allSettled(wrappers.map(w => w.shutdown()));
        const disposed = await Promise.all(wrappers.map(w => w.waitUntilDisposed(5000)));
        if (disposed.some(v => !v) || registry.size) throw new Error("Local RPC disposal incomplete");
        await rm(root, { recursive: true, force: true });
      })(); return closePromise;
    } });
  } catch (error) { await rm(root, { recursive: true, force: true }); throw error; }
}
