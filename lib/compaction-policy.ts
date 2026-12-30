import { getPiWebSettingsPath, readStored } from "./artifact-settings";
import type { CompactionModeSummary } from "./compaction-settings-port";
export type { CompactionModeSummary } from "./compaction-settings-port";

/**
 * Pi Web's own compaction policy (v0.8.2), stored under `compactionPolicy` in
 * `~/.pi/agent/pi-web/settings.json` so the pi CLI never sees a key it does
 * not understand.
 *
 * The policy decides two things at session level:
 * - the threshold tier that maps a model's real `contextWindow` onto a
 *   compaction trigger (`balanced` 50% / `long` 80% / `native` untouched), and
 * - which model writes the summary (`auto` / `current` / `preferred`; the
 *   selection itself lives in a separate module).
 *
 * The schema constants here are also the API/UI contract's values; the
 * settings route validates its own writes, and this module re-validates on
 * every read so a hand-edited file can never break a session.
 */

export const COMPACTION_MODES = ["balanced", "long", "native"] as const;
export type CompactionMode = (typeof COMPACTION_MODES)[number];

export const COMPACTION_MODEL_CHOICES = ["auto", "current", "preferred"] as const;
export type CompactionModelChoice = (typeof COMPACTION_MODEL_CHOICES)[number];

export const KEEP_RECENT_TOKENS_DEFAULT = 65_536;
export const KEEP_RECENT_TOKENS_MIN = 16_384;
export const KEEP_RECENT_TOKENS_MAX = 262_144;
export const MAX_PREFERRED_MODELS = 8;

export interface CompactionPolicy {
  /** `balanced` = 50% of the real window, `long` = 80%, `native` = SDK settings untouched. */
  mode: CompactionMode;
  /** Verbatim tail kept when compacting; clamped to half of the tier's trigger. */
  keepRecentTokens: number;
  /** Which model summarizes the discarded history. */
  compactionModel: CompactionModelChoice;
  /** Explicit `provider/modelId` entries, in the user's order. */
  preferredModels: string[];
}

/** A fresh object per call so no caller can mutate shared defaults. */
export function defaultCompactionPolicy(): CompactionPolicy {
  return {
    mode: "balanced",
    keepRecentTokens: KEEP_RECENT_TOKENS_DEFAULT,
    compactionModel: "auto",
    preferredModels: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A `provider/modelId` reference. Only the first segment is the provider, so
 * OpenRouter-style ids with slashes inside the model id still parse.
 */
export function isCompactionModelRef(value: string): boolean {
  if (value.length === 0 || value.length > 200) return false;
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return false;
  const slash = value.indexOf("/");
  return slash > 0 && slash < value.length - 1;
}

/**
 * All-or-nothing, matching `lib/compaction-settings-api.ts` (the settings
 * route's contract): one malformed entry makes the whole list read as the
 * default, so the settings UI and a running session never disagree about what
 * the file says.
 */
function normalizePreferredModels(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_PREFERRED_MODELS) return [];
  const models: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return [];
    const ref = item.trim();
    if (!isCompactionModelRef(ref)) return [];
    models.push(ref);
  }
  return models;
}

/** Tolerant read: every malformed or out-of-range field falls back to its default. */
export function normalizeCompactionPolicy(raw: unknown): CompactionPolicy {
  const defaults = defaultCompactionPolicy();
  if (!isRecord(raw)) return defaults;
  const mode = (COMPACTION_MODES as readonly unknown[]).includes(raw.mode)
    ? (raw.mode as CompactionMode)
    : defaults.mode;
  const compactionModel = (COMPACTION_MODEL_CHOICES as readonly unknown[]).includes(raw.compactionModel)
    ? (raw.compactionModel as CompactionModelChoice)
    : defaults.compactionModel;
  const keepRecentTokens =
    typeof raw.keepRecentTokens === "number"
    && Number.isInteger(raw.keepRecentTokens)
    && raw.keepRecentTokens >= KEEP_RECENT_TOKENS_MIN
    && raw.keepRecentTokens <= KEEP_RECENT_TOKENS_MAX
      ? raw.keepRecentTokens
      : defaults.keepRecentTokens;
  return {
    mode,
    keepRecentTokens,
    compactionModel,
    preferredModels: normalizePreferredModels(raw.preferredModels),
  };
}

/**
 * The effective policy. An unreadable or malformed file reads as the defaults.
 *
 * Read-only on purpose: this module applies the policy to a session, it never
 * writes one. The single writer is `writeCompactionPolicy` in
 * `lib/compaction-settings-api.ts` (used by `app/api/compaction/settings`),
 * which preserves unknown keys inside `compactionPolicy` — a second writer
 * here would silently drop them.
 */
export function readCompactionPolicy(settingsPath = getPiWebSettingsPath()): CompactionPolicy {
  try {
    return normalizeCompactionPolicy(readStored(settingsPath).compactionPolicy);
  } catch {
    return defaultCompactionPolicy();
  }
}

// ---------------------------------------------------------------------------
// Threshold math
// ---------------------------------------------------------------------------

/** Share of the real window a tier may fill before compaction; `native` has none. */
export const COMPACTION_MODE_RATIOS: Readonly<Record<Exclude<CompactionMode, "native">, number>> = {
  balanced: 0.5,
  long: 0.8,
};

/** Headroom a compaction must leave between the kept tail and the trigger. */
export const COMPACTION_TRIGGER_FLOOR = 16_384;

/** The SDK's own default reserve, used when a policy cannot apply. */
export const NATIVE_RESERVE_TOKENS = 16_384;

export interface CompactionThresholds {
  /** Tier actually applied; `native` means the SDK settings stay untouched. */
  mode: CompactionMode;
  /** Token count that triggers compaction (`contextTokens > trigger`). */
  trigger: number;
  /** `contextWindow - trigger`, the reserve handed to `getCompactionSettings()`. */
  reserveTokens: number;
  /** Verbatim tail, already clamped against small windows. */
  keepRecentTokens: number;
}

/**
 * Map a real context window onto the policy's thresholds. Pure and total: an
 * unknown, non-positive, or too-small window falls back to `native` rather
 * than inventing capacity, and an explicit `keepRecentTokens` in pi's own
 * settings wins over the policy default.
 *
 * Formulae (plan r3):
 *   trigger        = floor(window × ratio)
 *   keepRecentEff  = min(keepRecentTokens, floor(trigger / 2))
 *   reserve        = window − trigger
 *
 * `trigger` IS the tier's share of the window. The previous r2 formula
 * subtracted the kept tail from it, which made `trigger` collapse onto
 * `keepRecentEff` for every window up to four times the tail (≤ 262,144 with
 * the 64K default): compaction fired at 25% on a 128K/200K model, found
 * nothing outside the kept tail, and the SDK silently skipped it. The
 * post-compaction context was still above the threshold, so every following
 * turn retriggered — a compaction loop that only summarized the strip that
 * had just fallen out of the tail. Keeping the tail at most half of the
 * trigger guarantees at least half a trigger of headroom below it.
 *
 * A tier is only applied when that headroom is representable: the trigger
 * must sit `COMPACTION_TRIGGER_FLOOR` above the kept tail, and `window −
 * trigger` must hold the SDK's own reserve floor (otherwise the clamped
 * reserve would move the real trigger back down). Small windows stay
 * `native` instead of claiming a tier whose numbers cannot be expressed.
 */
export function computeCompactionThresholds(
  policy: Pick<CompactionPolicy, "mode" | "keepRecentTokens">,
  contextWindow: number | undefined,
  explicitKeepRecentTokens?: number,
  nativeReserveTokens: number = NATIVE_RESERVE_TOKENS,
): CompactionThresholds {
  // An explicit `0` is meaningful (keep nothing), so it must not read as "unset".
  const keepRecentSetting = isExplicitTokenCount(explicitKeepRecentTokens)
    ? explicitKeepRecentTokens
    : policy.keepRecentTokens;
  const native: CompactionThresholds = {
    mode: "native",
    trigger: fallbackTrigger(contextWindow, nativeReserveTokens),
    reserveTokens: nativeReserveTokens,
    // Informational in native mode: the SDK keeps its own value; this is what
    // the policy would have used.
    keepRecentTokens: keepRecentSetting,
  };
  if (policy.mode === "native") return native;
  if (!isUsableTokenCount(contextWindow)) return native;

  const window = contextWindow;
  const ratio = COMPACTION_MODE_RATIOS[policy.mode];
  const trigger = Math.floor(window * ratio);
  const keepRecentEff = Math.min(keepRecentSetting, Math.floor(trigger / 2));
  // Three ways a tier cannot be expressed as a reserve:
  // - the kept tail would eat the headroom the next turn needs, which is the
  //   compaction loop r2 shipped (a 32K window under balanced),
  // - a trigger with no room above `window - 1` ("always compact"),
  // - less reserve headroom than the SDK floor, where the clamp would raise
  //   the reserve and the SDK's real trigger would land far below the tier's
  //   intended one (a 20K window would compact at 4K). Native gives that same
  //   real trigger without pretending the tier applied.
  if (trigger - keepRecentEff < COMPACTION_TRIGGER_FLOOR) return native;
  if (trigger >= window || window - trigger < NATIVE_RESERVE_TOKENS) return native;

  const reserve = Math.min(
    Math.max(window - trigger, NATIVE_RESERVE_TOKENS),
    Math.max(NATIVE_RESERVE_TOKENS, window - 1),
  );
  return { mode: policy.mode, trigger, reserveTokens: reserve, keepRecentTokens: keepRecentEff };
}

/**
 * Every tier's effective trigger for one model. The settings UI shows these so
 * the mode labels ("balanced 50%") describe what actually happens, and a window
 * that forced a native fallback says so instead of repeating the label.
 */
export function compactionThresholdsByMode(
  base: CompactionSettingsManager,
  policy: CompactionPolicy,
  model: { provider: string; id: string; contextWindow?: number },
): Record<CompactionMode, CompactionModeSummary> {
  const window = model.contextWindow ?? 0;
  const modes = {} as Record<CompactionMode, CompactionModeSummary>;
  for (const mode of COMPACTION_MODES) {
    const thresholds = compactionThresholdsFor(base, { ...policy, mode }, model);
    modes[mode] = {
      trigger: thresholds.trigger,
      percent: window > 0 ? (thresholds.trigger / window) * 100 : 0,
      applied: mode === "native" || thresholds.mode === mode,
    };
  }
  return modes;
}

function isUsableTokenCount(value: number | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Like `isUsableTokenCount`, but zero counts: an explicit "keep nothing" is valid. */
function isExplicitTokenCount(value: number | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** The trigger the SDK's own settings imply, for a window we cannot tier (or must not). */
function fallbackTrigger(contextWindow: number | undefined, nativeReserveTokens: number): number {
  if (!isUsableTokenCount(contextWindow)) return 0;
  return Math.max(contextWindow - nativeReserveTokens, 0);
}

// ---------------------------------------------------------------------------
// Session-level SettingsManager delegate
// ---------------------------------------------------------------------------

/** The compaction numbers a user set in pi's own settings, if any. */
export interface ExplicitCompactionSettings {
  reserveTokens?: number;
  keepRecentTokens?: number;
}

/**
 * Read the numbers the user wrote into pi's settings (`global` and trusted
 * `project` merged, plus per-model overrides). The SDK resolves every
 * `getCompactionSettings()` field through these before its defaults, so this
 * is the reliable way to tell "explicit" from "default": the accessors return
 * the default (16384 / 20000) indistinguishably.
 */
export function readExplicitCompactionSettings(
  settingsManager: Pick<CompactionSettingsManager, "getSettings">,
  model?: { provider: string; id: string },
): ExplicitCompactionSettings {
  let settings: unknown;
  try {
    settings = settingsManager.getSettings();
  } catch {
    return {};
  }
  if (!isRecord(settings)) return {};
  const compaction = settings.compaction;
  if (!isRecord(compaction)) return {};
  const override = model && isRecord(compaction.modelOverrides)
    ? (compaction.modelOverrides as Record<string, unknown>)[`${model.provider}/${model.id}`]
    : undefined;
  const fromOverride = isRecord(override) ? override : {};
  const reserveTokens = firstTokenCount(fromOverride.reserveTokens, compaction.reserveTokens);
  const keepRecentTokens = firstTokenCount(fromOverride.keepRecentTokens, compaction.keepRecentTokens);
  return {
    ...(reserveTokens !== undefined ? { reserveTokens } : {}),
    ...(keepRecentTokens !== undefined ? { keepRecentTokens } : {}),
  };
}

function firstTokenCount(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
    // A malformed value is left for the SDK's own accessor to reject; treating
    // it as unset here would silently replace what the user wrote.
    if (value !== undefined) return undefined;
  }
  return undefined;
}

/** Structural settings port used by both the Pi compatibility adapter and
 * the application's pure threshold policy. The generic wrapper below retains
 * every other method of the caller's concrete manager, without requiring the
 * policy to import the upstream class.
 */
export interface CompactionSettingsManager {
  getSettings(): unknown;
  getCompactionSettings(model?: { provider: string; id: string }): {
    enabled: boolean;
    reserveTokens: number;
    keepRecentTokens: number;
  };
}

// Real session models additionally carry contextWindow, while the upstream
// accessor is callable with just a model ref. Read that optional capability
// structurally, not through a widened or invented SDK field.
type CompactionSettingsModelArg = Parameters<CompactionSettingsManager["getCompactionSettings"]>[0];

function contextWindowOf(model: CompactionSettingsModelArg): number | undefined {
  const window = (model as { contextWindow?: unknown } | undefined)?.contextWindow;
  return typeof window === "number" ? window : undefined;
}

function modelRefOf(model: CompactionSettingsModelArg): { provider: string; id: string } | undefined {
  return model === undefined ? undefined : { provider: model.provider, id: model.id };
}

/**
 * Wrap a session's `SettingsManager` so `getCompactionSettings(model)` applies
 * the policy's thresholds while every other property and method stays exactly
 * the base manager's. Nothing in node_modules is patched, no SDK setting is
 * written back, and the base object itself is never mutated.
 *
 * The wrapper leaves the base behaviour alone (and returns the base manager
 * unchanged) when:
 * - the policy is `native`, or
 * - an explicit `compaction.reserveTokens` exists for this scope/model: the
 *   user has hand-tuned the threshold, and silently replacing it is exactly
 *   the "overwrite the user's SDK settings" the plan forbids.
 *
 * An explicit `compaction.keepRecentTokens` is respected inside a tiered mode:
 * it replaces the policy default, and the quarter-window clamp still applies
 * because a tail larger than the window cannot be kept.
 */
export function createCompactionSettingsManager<T extends CompactionSettingsManager>(
  base: T,
  policy?: CompactionPolicy,
): T {
  // A caller that pins a policy (tests, explicit call sites) keeps it; one that
  // passes nothing reads the stored policy on every `getCompactionSettings`, so
  // a settings change reaches a running session without a restart. A fixed
  // `native` policy returns the base manager unchanged (identity tests pin).
  if (policy !== undefined && policy.mode === "native") return base;
  const readPolicy: () => CompactionPolicy = policy === undefined ? readCompactionPolicy : () => policy;

  const settingsFor = (model: CompactionSettingsModelArg) => {
    const activePolicy = readPolicy();
    const baseSettings = base.getCompactionSettings(model);
    const explicit = readExplicitCompactionSettings(base, modelRefOf(model));
    if (explicit.reserveTokens !== undefined) return baseSettings;
    const thresholds = computeCompactionThresholds(
      activePolicy,
      contextWindowOf(model),
      explicit.keepRecentTokens,
      baseSettings.reserveTokens,
    );
    if (thresholds.mode === "native") return baseSettings;
    return {
      enabled: baseSettings.enabled,
      reserveTokens: thresholds.reserveTokens,
      // Already the clamped explicit value when one exists; otherwise the
      // policy default clamped to a quarter of the window.
      keepRecentTokens: thresholds.keepRecentTokens,
    };
  };

  const override = ((model: CompactionSettingsModelArg) => settingsFor(model)) as CompactionSettingsManager["getCompactionSettings"];
  // Binding on every read would hand out a fresh function each time and break
  // `wrapper.method === wrapper.method`; cache them so identity is stable.
  const bound = new Map<PropertyKey, unknown>();

  return new Proxy(base, {
    get(target, property) {
      if (property === "getCompactionSettings") return override;
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (!bound.has(property)) bound.set(property, value.bind(target));
      return bound.get(property);
    },
    set(target, property, value) {
      bound.delete(property);
      return Reflect.set(target, property, value, target);
    },
    has: (target, property) => Reflect.has(target, property),
    getPrototypeOf: (target) => Reflect.getPrototypeOf(target),
  });
}

/**
 * The thresholds a wrapper would apply to `model`, without building one.
 * Convenience for diagnostics and tests; the wrapper uses the same maths.
 */
export function compactionThresholdsFor(
  base: CompactionSettingsManager,
  policy: CompactionPolicy,
  model?: { provider: string; id: string; contextWindow?: number },
): CompactionThresholds {
  const baseSettings = base.getCompactionSettings(model);
  const explicit = readExplicitCompactionSettings(base, model);
  if (policy.mode === "native" || explicit.reserveTokens !== undefined) {
    return {
      mode: "native",
      trigger: Math.max((model?.contextWindow ?? 0) - baseSettings.reserveTokens, 0),
      reserveTokens: baseSettings.reserveTokens,
      keepRecentTokens: baseSettings.keepRecentTokens,
    };
  }
  return computeCompactionThresholds(policy, model?.contextWindow, explicit.keepRecentTokens, baseSettings.reserveTokens);
}