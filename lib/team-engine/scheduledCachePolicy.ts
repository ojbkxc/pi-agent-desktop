import type { SettingsManager } from "@earendil-works/pi-coding-agent";

type WarmingMode = ReturnType<SettingsManager["getCacheWarmingMode"]>;
type CacheReconcileSession = {
  readonly settingsManager: SettingsManager;
  setCacheWarmingMode?(mode: WarmingMode): void;
};

/** Session-local policy; never persists a preference or changes the shared
 * ModelRuntime/SDK stream function. A revoked scheduled SDK start must not arm
 * the cache warmer for a transport that we asked the SDK to abort. */
export interface ScheduledCachePolicy {
  readonly settingsManager: SettingsManager;
  suppress(): () => void;
  reconcileSuppressedMode(session: CacheReconcileSession): boolean;
}

export function createScheduledCachePolicy(base: SettingsManager): ScheduledCachePolicy {
  const owners = new Set<symbol>();
  const bound = new Map<PropertyKey, unknown>();
  const getMode: SettingsManager["getCacheWarmingMode"] = () =>
    owners.size > 0 ? "off" : base.getCacheWarmingMode();
  let reconciling = false;
  let observedSetter = false;
  const setMode: SettingsManager["setCacheWarmingMode"] = (mode) => {
    if (!reconciling) {
      base.setCacheWarmingMode(mode);
      return;
    }
    // The pinned SDK public setter performs exactly one synchronous settings
    // update, then immediately reconciles the session's own warmer. Stop must
    // not persist that temporary mode, including on an unexpected SDK version.
    if (mode !== "off" || observedSetter) throw new Error("Unexpected SDK cache reconciliation");
    observedSetter = true;
  };
  const settingsManager = new Proxy(base, {
    get(target, property) {
      if (property === "getCacheWarmingMode") return getMode;
      if (property === "setCacheWarmingMode") return setMode;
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
    reconcileSuppressedMode(session) {
      if (owners.size === 0 || session.settingsManager !== settingsManager || typeof session.setCacheWarmingMode !== "function" || reconciling) return false;
      reconciling = true;
      observedSetter = false;
      try {
        session.setCacheWarmingMode("off");
        return observedSetter;
      } finally {
        reconciling = false;
        observedSetter = false;
      }
    },
  };
}
