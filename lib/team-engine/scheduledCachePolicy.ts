import type { SettingsManager } from "@earendil-works/pi-coding-agent";

/** Session-local policy; never persists a preference or changes the shared
 * ModelRuntime/SDK stream function. A revoked scheduled SDK start must not arm
 * the cache warmer for a transport that we asked the SDK to abort. */
export interface ScheduledCachePolicy {
  readonly settingsManager: SettingsManager;
  suppress(): () => void;
}

export function createScheduledCachePolicy(base: SettingsManager): ScheduledCachePolicy {
  const owners = new Set<symbol>();
  const bound = new Map<PropertyKey, unknown>();
  const getMode: SettingsManager["getCacheWarmingMode"] = () =>
    owners.size > 0 ? "off" : base.getCacheWarmingMode();
  const settingsManager = new Proxy(base, {
    get(target, property) {
      if (property === "getCacheWarmingMode") return getMode;
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (!bound.has(property)) bound.set(property, value.bind(target));
      return bound.get(property);
    },
    set(target, property, value) {
      bound.delete(property);
      return Reflect.set(target, property, value, target);
    },
  });
  return {
    settingsManager,
    suppress() {
      const owner = Symbol("revoked-scheduled-start");
      owners.add(owner);
      // Idempotent, exact release: a stale completion cannot release another run.
      return () => { owners.delete(owner); };
    },
  };
}
