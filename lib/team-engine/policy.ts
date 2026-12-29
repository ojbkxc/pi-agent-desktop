/**
 * 公共子集策略：白名单与禁忌名单的唯一事实来源。
 */

export const COMPAT_EVENTS = [
  "session_start",
  "agent_start",
  "agent_end",
  "session_shutdown",
  "tool_call",
  "tool_result",
] as const;

export type CompatEventName = (typeof COMPAT_EVENTS)[number];

export const FORBIDDEN_EVENTS = ["before_agent_start"] as const;

export const FORBIDDEN_TOOL_FIELDS = [
  "promptSnippet",
  "promptGuidelines",
  "exposure",
  "executionMode",
  "defaultActive",
  "constrainedSampling",
  "renderShell",
  "prepareArguments",
  "outputSchema",
  "namespace",
  "reachesTools",
  "annotations",
  "prepareLoadout",
] as const;

export const FORBIDDEN_API = ["getSettings"] as const;

export const FORBIDDEN_IMPORT_PREFIXES = ["@oh-my-pi/"] as const;
export const ALLOWED_HOST_IMPORT = "@earendil-works/pi-coding-agent";
