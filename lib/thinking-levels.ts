/**
 * Pure thinking-level support and clamping helpers matching `@earendil-works/pi-ai`
 * (`getSupportedThinkingLevels` / `clampThinkingLevel`), kept SDK-free so
 * server helpers do not need a runtime `@earendil-works/pi-ai` import.
 */

export const EXTENDED_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ExtendedThinkingLevel = (typeof EXTENDED_THINKING_LEVELS)[number];

export interface ThinkingLevelModelLike {
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<string, string | null>>;
}

export function supportedThinkingLevels(model: ThinkingLevelModelLike): ExtendedThinkingLevel[] {
  if (!model.reasoning) return ["off"];
  return EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

export function clampThinkingLevel(
  model: ThinkingLevelModelLike,
  level: ExtendedThinkingLevel,
): ExtendedThinkingLevel {
  const available = supportedThinkingLevels(model);
  if (available.includes(level)) return level;
  const requestedIndex = EXTENDED_THINKING_LEVELS.indexOf(level);
  if (requestedIndex === -1) return available[0] ?? "off";
  for (let i = requestedIndex; i < EXTENDED_THINKING_LEVELS.length; i += 1) {
    const candidate = EXTENDED_THINKING_LEVELS[i];
    if (available.includes(candidate)) return candidate;
  }
  for (let i = requestedIndex - 1; i >= 0; i -= 1) {
    const candidate = EXTENDED_THINKING_LEVELS[i];
    if (available.includes(candidate)) return candidate;
  }
  return available[0] ?? "off";
}
