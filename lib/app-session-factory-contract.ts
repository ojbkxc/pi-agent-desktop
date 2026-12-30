import type { createAgentSessionServices as createServices, createAgentSessionFromServices as createSession } from "@earendil-works/pi-coding-agent";

export interface AppSessionProvider {
  createAgentSessionServices: typeof createServices;
  createAgentSessionFromServices: typeof createSession;
}

// Instance-local explicit provider; not a process-global switch. No fallback.
export function bindAppSessionFactory(provider: AppSessionProvider): AppSessionProvider {
  const services = new WeakSet<object>();
  return Object.freeze({
    async createAgentSessionServices(options: Parameters<typeof createServices>[0]) {
      const result = await provider.createAgentSessionServices(options);
      services.add(result);
      return result;
    },
    async createAgentSessionFromServices(options: Parameters<typeof createSession>[0]) {
      if (!services.has(options.services)) throw new Error("session services do not belong to this factory");
      return provider.createAgentSessionFromServices(options);
    },
  });
}
