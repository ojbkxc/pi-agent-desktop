import { CHAT_THINKING_LEVELS, type ChatThinkingLevel } from "./chat-settings-shared";
import { DefaultPackageManager, type LoadExtensionsResult, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { dump as stringifyYaml } from "js-yaml";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { defaultAgentDir } from "./agent-dir";
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { parseFrontmatter } from "./frontmatter";
import { parseNpmSource } from "./npm-source";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { isExistingPathWithinRoots } from "./path-security";
import { getProjectTrustStatus } from "./project-trust";
import { disabledBuiltInSubagents, writeDisabledBuiltInSubagent } from "./subagent-settings";
import { editProfileActivation, ProfileActivationError } from "./subagent-profile-activation";
import { PRESET_READ_ONLY } from "./tool-presets";
import type { SessionEntry, SubagentSessionStatus } from "./types";

export const SUBAGENT_META_TYPE = "pi-web:subagent";
export const SUBAGENT_STATUS_TYPE = "pi-web:subagent-status";
export const SUBAGENT_RESULT_TYPE = "pi-web:subagent-result";
export const SUBAGENT_CONTROL_TOOL_NAMES = ["Agent", "get_subagent_result", "steer_subagent"] as const;

/**
 * Team lifecycle tools that belong to a lead conversation only. A subagent session — a
 * plain delegated worker or a team member — must never manage teams (design doc §8.4
 * "worker 不能再 spawn worker").
 *
 * pi-team refuses them through `requireTeamLead()`, which reads the `PI_AGENT_NAME`
 * identity. That identity is injected only while the member session is being created
 * (the env window in `lib/subagent-runtime.ts`), so a member session reopened later has
 * no identity at all, `requireTeamLead()` degrades open, and `team_delete` (which never
 * touches the host) would delete the team. `withSubagentExtensionTools` therefore drops
 * these names from the session's allow-list, and `readSubagentSessionResources` drops
 * them from a persisted snapshot for sessions created before this rule existed: the
 * boundary becomes structural instead of depending on the injected identity.
 *
 * Members keep the mailbox half (`team_message` / `team_ticket` / …); the set of those
 * is MEMBER_TEAM_TOOL_NAMES in lib/builtin-extensions.ts.
 */
export const TEAM_LIFECYCLE_TOOL_NAMES = ["team_create", "team_plan", "team_stop", "team_delete"] as const;

export type SubagentStatus = SubagentSessionStatus;
export type SubagentCodemode = "inherit" | "on" | "off";
export type SubagentMcp = "on" | "off";
export type SubagentScope = "builtin" | "global" | "workspace" | "project";
export type SubagentWritableScope = Extract<SubagentScope, "global" | "project">;

export interface SubagentProfile {
  name: string;
  displayName: string;
  description: string;
  systemPrompt: string;
  tools: string[];
  extensionTools?: string[];
  /** Raw `ext:` deny selectors, resolved against the loaded extensions at spawn time. */
  disallowedExtensionTools?: string[];
  /** Omitted = SDK on-demand discovery; [] = explicitly no selected skills. */
  skills?: string[];
  /** Omitted = every enabled extension; [] = none. Names only, resolved like `ext:` selectors. */
  extensions?: string[];
  loadSkills: boolean;
  loadExtensions: boolean;
  /** Whether this profile enables Pi Web's codemode tool. Omitted profiles are disabled. */
  codemode?: SubagentCodemode;
  /** Whether its children connect the servers in `mcp.json`. Omitted profiles do not. */
  mcp?: SubagentMcp;
  model?: string;
  thinking?: ChatThinkingLevel;
  maxTurns?: number;
  inheritContext: boolean;
  runInBackground: boolean;
  promptMode: "replace" | "append";
  color?: string;
  isolation?: "worktree" | "off";
  persistSession?: boolean;
  enabled: boolean;
  scope: SubagentScope;
  filePath?: string;
}

export interface SubagentMetadata {
  version: 1;
  parentSessionId: string;
  parentSessionPath: string;
  parentToolCallId: string;
  profile: string;
  description: string;
  task: string;
  runInBackground: boolean;
  createdAt: string;
  resourceSnapshot: SubagentResourceSnapshot;
  worktreePath?: string;
  worktreeBranch?: string;
}

export interface SubagentResourceSnapshot {
  version: 1;
  skills?: string[];
  extensions?: string[];
  appendSystemPrompt: string[];
  tools: string[];
  loadSkills: boolean;
  loadExtensions: boolean;
  codemode?: true;
  mcp?: true;
  /** Extensions load without `ext:` selectors: every tool they register is admitted (#883). */
  allExtensionTools?: true;
  exactSystemPrompt?: string;
  /**
   * 极简档成员（`request.lean`）。快照必须记下来：恢复路径只有工具集，而 lean 的
   * `LEAN_TOOL_NAMES` 与普通 general-purpose 成员的默认工具集完全相同，无法反推。
   * 缺省（早于 v0.8.2 压缩策略的快照）视为非极简 —— 那些会话当初可能不是 lean，
   * 且压缩策略是隐藏扩展、不改变工具面，按非极简恢复与它们原有的能力一致。
   */
  lean?: boolean;
}

export interface SubagentSessionResources {
  skills?: string[];
  extensions?: string[];
  appendSystemPrompt: string[];
  tools: string[];
  loadSkills: boolean;
  loadExtensions: boolean;
  codemode?: true;
  mcp?: true;
  allExtensionTools?: true;
  exactSystemPrompt?: string;
  /** 快照是否来自极简档成员；老快照无此字段时为 false。 */
  lean: boolean;
}

export interface SubagentResultMetadata {
  version: 1;
  status: Exclude<SubagentStatus, "starting" | "running" | "queued" | "interrupted">;
  completedAt: string;
  result?: string;
  error?: string;
  worktreeCleanupError?: string;
  /** Whether an isolated run's worktree path still existed when this entry was written (#1202). */
  worktreeExists?: boolean;
}

export interface SubagentRunInfo {
  sessionId: string;
  sessionPath: string;
  parentSessionId: string;
  parentToolCallId: string;
  profile: string;
  description: string;
  task: string;
  runInBackground: boolean;
  status: SubagentStatus;
  createdAt: string;
  completedAt?: string;
  result?: string;
  error?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeCleanupError?: string;
  /** Set once the run's result is recorded, as `SubagentResultMetadata.worktreeExists`. */
  worktreeExists?: boolean;
  /** Set on a run started by `resume`, which reuses the session ID of an earlier run. Not persisted. */
  resumed?: boolean;
}

const DEFAULT_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const BUILTIN_TOOLS = new Set(DEFAULT_TOOLS);
// `powershell` is platform-added by resolveShellTools and therefore is absent from
// profile parsing's portable allow-list, but valid historical snapshots may contain it.
// The fork writes `memberBuiltins.toolNames` into the snapshot unconditionally (see
// lib/subagent-runtime.ts), so the built-in extension tools are valid snapshot entries
// regardless of `loadExtensions` (which only gates filesystem extensions). `codemode` keeps
// its own switch check below; `mcp__*` is matched by prefix; these mirror
// MEMBER_TEAM_TOOL_NAMES + tool_search/lsp in lib/builtin-extensions.ts. Kept inline rather
// than imported because builtin-extensions → mcp-read-only-policy → subagents would cycle.
const SNAPSHOT_BUILTIN_TOOLS = new Set([
  ...BUILTIN_TOOLS,
  "powershell",
  "tool_search",
  "lsp",
  "team_message",
  "team_status",
  "team_wait",
  "team_result",
  "team_accept",
  "team_cancel",
  "team_list",
  "team_ticket",
  "team_permission_update",
]);
/** MCP tools register as `mcp__<server>__<tool>`; the fork's snapshot may name the bare `mcp__*`. */
function isSnapshotMcpTool(item: string): boolean {
  return item === "mcp__*" || item.startsWith("mcp__");
}
const SUBAGENT_CONTROL_TOOLS = new Set<string>(SUBAGENT_CONTROL_TOOL_NAMES);
const TEAM_LIFECYCLE_TOOLS = new Set<string>(TEAM_LIFECYCLE_TOOL_NAMES);
const THINKING_LEVELS = new Set<ChatThinkingLevel>(CHAT_THINKING_LEVELS);

/**
 * Frontmatter keys the web UI owns. Everything else in a profile file belongs to
 * whichever runtime reads it (pi-subagents and friends), so a save from this app must
 * carry those keys through untouched. Dropping them silently changed behaviour:
 * `allowed_subagents` was lost and an orchestrator could no longer spawn anything,
 * `exclude_extensions` was lost and an opt-out became an opt-in.
 */
const MANAGED_FRONTMATTER_KEYS = new Set([
  "description",
  "display_name",
  "tools",
  "load_skills",
  "load_extensions",
  "codemode",
  "mcp",
  "enabled",
  "inherit_context",
  "run_in_background",
  "model",
  "thinking",
  "max_turns",
  "prompt_mode",
  "color",
  "isolation",
  "persist_session",
]);

const FRONTMATTER_OPEN_RE = /^(?:\uFEFF)?---[ \t]*(?:\r\n|\n|\r)/;

/**
 * The UI exposes two booleans (`load_skills` / `load_extensions`); pi-subagents reads
 * the aliases `skills` / `extensions`, which also accept a whitelist. Aliases are
 * carried through by `unmanagedFrontmatter` and only rewritten once we own them.
 */
const OWNED_ALIAS_VALUES = new Set(["none", "all", "true", "false"]);

function parseCodemode(value: unknown): SubagentCodemode {
  if (value === "on" || value === true) return "on";
  if (value === "inherit") return "inherit";
  return "off";
}

function validateSavedCodemode(value: unknown): SubagentCodemode {
  if (value === undefined || value === "inherit" || value === "on" || value === "off") {
    return value === undefined ? "off" : value;
  }
  throw new Error("codemode must be one of: inherit, on, off");
}

function parseMcp(value: unknown): SubagentMcp {
  return value === "on" || value === true ? "on" : "off";
}

/** Undefined when the request names none (an older client): the save then keeps the file's value. */
function validateSavedMcp(value: unknown): SubagentMcp | undefined {
  if (value === undefined || value === "on" || value === "off") return value;
  throw new Error("mcp must be one of: on, off");
}

const BUILTIN_PROFILES: SubagentProfile[] = [
  {
    name: "general-purpose",
    displayName: "General purpose",
    description: "Handle a focused implementation or investigation task",
    systemPrompt: "Work autonomously on the delegated task. Keep the final answer concise and include important files, decisions, and remaining risks.",
    tools: DEFAULT_TOOLS,
    loadSkills: false,
    loadExtensions: false,
    codemode: "off",
    mcp: "off",
    promptMode: "append",
    inheritContext: false,
    runInBackground: false,
    enabled: true,
    scope: "builtin",
  },
  {
    name: "explore",
    displayName: "Explore",
    description: "Quickly inspect a codebase without modifying it",
    systemPrompt: "Explore the codebase to answer the delegated question. Do not modify files. Report concrete findings with file paths and relevant symbols.",
    tools: [...PRESET_READ_ONLY],
    loadSkills: false,
    loadExtensions: false,
    codemode: "off",
    mcp: "off",
    promptMode: "append",
    inheritContext: false,
    runInBackground: false,
    enabled: true,
    scope: "builtin",
  },
  {
    name: "plan",
    displayName: "Plan",
    description: "Design an implementation plan without modifying files",
    systemPrompt: "Produce an implementation-ready plan for the delegated task. Inspect the repository as needed, do not modify files, and call out dependencies, risks, and verification steps.",
    tools: [...PRESET_READ_ONLY],
    loadSkills: false,
    loadExtensions: false,
    codemode: "off",
    mcp: "off",
    promptMode: "append",
    inheritContext: false,
    runInBackground: false,
    enabled: true,
    scope: "builtin",
  },
];

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function resourceBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  return Array.isArray(value) || typeof value === "string" ? true : fallback;
}

/**
 * Skill or extension names from a list or a comma-separated string, trimmed and
 * deduplicated. Empty and non-string items are dropped, as pi-subagents does: a stray
 * comma must not make the whole profile unreadable.
 */
export function subagentNameList(value: unknown): string[] {
  const items: unknown[] = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return [...new Set(items
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean))];
}

/**
 * The names a profile lists in `skills:` or `extensions:`. `undefined` means no list: the
 * key is absent or empty, or holds a switch spelling (`true`, `all`, `none`, ...) that
 * `load_skills` / `load_extensions` fall back to and a save keeps in step with them.
 */
function profileNameList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return subagentNameList(value);
  if (typeof value !== "string" || OWNED_ALIAS_VALUES.has(value.trim().toLowerCase())) return undefined;
  const names = subagentNameList(value);
  return names.length > 0 ? names : undefined;
}

/** An `extensions:` list; `*` in it loads every extension, as in pi-subagents. */
function profileExtensions(value: unknown): string[] | undefined {
  const names = profileNameList(value);
  return names?.includes("*") ? undefined : names;
}

/** `load_skills` / `load_extensions`, else the alias, where `none` and `false` switch it off. */
function profileResourceSwitch(value: unknown, fallback: boolean): boolean {
  if (typeof value === "string" && ["none", "false"].includes(value.trim().toLowerCase())) return false;
  return resourceBoolean(value, fallback);
}

function stringList(value: unknown): string[] {
  const values = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [];
  return values.map((item) => String(item).trim()).filter(Boolean);
}

function parseTools(value: unknown, fallback: string[]): string[] {
  const tools = stringList(value);
  if (tools.includes("none")) return [];
  if (tools.includes("all") || tools.includes("*")) return [...DEFAULT_TOOLS];
  if (tools.length === 0) return [...fallback];
  return [...new Set(tools.filter((tool) => BUILTIN_TOOLS.has(tool)))];
}

function rawToolValues(value: unknown): string[] {
  return stringList(value);
}

function parseExtensionToolSelectors(value: unknown): string[] {
  return [...new Set(rawToolValues(value).filter((tool) => tool.toLowerCase().startsWith("ext:")))];
}

/** Read existing frontmatter without allowing malformed metadata to be overwritten. */
function readStoredFrontmatter(source: string): Record<string, unknown> {
  const { data } = parseFrontmatter(source);
  if (data) return data;
  if (FRONTMATTER_OPEN_RE.test(source)) {
    throw new Error("Cannot save agent profile: existing frontmatter is invalid");
  }
  return {};
}

/** Keys another runtime owns, in file order, so a save round-trips them. */
function unmanagedFrontmatter(stored: Record<string, unknown>): Record<string, unknown> {
  const preserved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(stored)) {
    if (!MANAGED_FRONTMATTER_KEYS.has(key)) preserved[key] = value;
  }
  return preserved;
}

/**
 * pi-web filters `tools` down to the built-ins it can dispatch, which would drop
 * another runtime's `ext:<name>` selectors on every save — carry them through.
 */
function composeToolsField(tools: string[], storedTools: unknown): string {
  const selectors = stringList(storedTools).filter((tool) => tool.toLowerCase().startsWith("ext:"));
  const combined = [...tools, ...selectors.filter((selector) => !tools.some((tool) => tool.toLowerCase() === selector.toLowerCase()))];
  return combined.length > 0 ? combined.join(", ") : "none";
}

/**
 * Keep the alias in step with the boolean the UI owns. A boolean (or a "none" /
 * "all" spelling) is ours to rewrite; a whitelist such as `extensions:
 * pi-advisor-flow` expresses scoping the UI cannot show, so it stays as authored.
 */
function syncFlagAlias(
  frontmatter: Record<string, unknown>,
  alias: string,
  storedValue: unknown,
  flag: boolean,
): void {
  const owned = storedValue === undefined
    || typeof storedValue === "boolean"
    || (typeof storedValue === "string" && OWNED_ALIAS_VALUES.has(storedValue.trim().toLowerCase()));
  if (owned) frontmatter[alias] = flag;
}
function parseProfileFile(filePath: string, scope: SubagentScope, sourceText?: string): SubagentProfile | null {
  try {
    const source = sourceText ?? readFileSync(filePath, "utf8");
    const { data, rest } = parseFrontmatter(source);
    const name = stringValue(data?.name) ?? basename(filePath, ".md");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return null;
    const thinkingValue = stringValue(data?.thinking) as ChatThinkingLevel | undefined;
    const maxTurnsValue = typeof data?.max_turns === "number" ? Math.floor(data.max_turns) : undefined;
    const tools = parseTools(data?.tools, DEFAULT_TOOLS);
    const codemode = parseCodemode(data?.codemode);
    const skills = profileNameList(data?.skills);
    const extensions = profileExtensions(data?.extensions);
    const disallowedTools = new Set(parseTools(data?.disallowed_tools, []));
    // The deny list is also handed to the runtime, which resolves both sides against the
    // loaded extensions. This parse-time filter is only the cheap literal fast path: it
    // cannot see extension aliases (`ext:codegraph` vs `ext:@scope/pi-codegraph`), so it
    // must never be the only gate.
    const disallowedExtensionTools = parseExtensionToolSelectors(data?.disallowed_tools);
    const deniedKeys = new Set(
      disallowedExtensionTools.map((tool) => normalizeExtensionSelector(tool).toLowerCase()),
    );
    const extensionSelectors = parseExtensionToolSelectors(data?.tools);
    const extensionTools = extensionSelectors
      .filter((tool) => {
        const allowed = normalizeExtensionSelector(tool).toLowerCase();
        return ![...deniedKeys].some((denied) => (
          denied === "*" || allowed === denied || allowed.startsWith(`${denied}/`)
        ));
      });
    return {
      name,
      displayName: stringValue(data?.display_name) ?? name,
      description: stringValue(data?.description) ?? name,
      systemPrompt: rest.trim(),
      tools: tools.filter((tool) => !disallowedTools.has(tool)),
      ...(extensionSelectors.length > 0 ? { extensionTools } : {}),
      ...(disallowedExtensionTools.length > 0 ? { disallowedExtensionTools } : {}),
      ...(skills !== undefined ? { skills } : {}),
      ...(extensions !== undefined ? { extensions } : {}),
      loadSkills: profileResourceSwitch(data?.load_skills ?? data?.skills, false),
      loadExtensions: profileResourceSwitch(data?.load_extensions ?? data?.extensions, extensionSelectors.length > 0),
      codemode,
      mcp: parseMcp(data?.mcp),
      ...(stringValue(data?.model) ? { model: stringValue(data?.model) } : {}),
      ...(thinkingValue && THINKING_LEVELS.has(thinkingValue) ? { thinking: thinkingValue } : {}),
      ...(maxTurnsValue && maxTurnsValue > 0 ? { maxTurns: maxTurnsValue } : {}),
      inheritContext: booleanValue(data?.inherit_context, false),
      runInBackground: booleanValue(data?.run_in_background, false),
      promptMode: data?.prompt_mode === "replace" ? "replace" : "append",
      ...(stringValue(data?.color) ? { color: stringValue(data?.color) } : {}),
      ...(data?.isolation === "worktree" || data?.isolation === "off" ? { isolation: data.isolation } : {}),
      ...(typeof data?.persist_session === "boolean" ? { persistSession: data.persist_session } : {}),
      enabled: booleanValue(data?.enabled, true),
      scope,
      filePath,
    };
  } catch {
    return null;
  }
}

function isProjectProfilePathAllowed(cwd: string, target: string): boolean {
  return isExistingPathWithinRoots(target, new Set([cwd]));
}

function readProfileDirectory(dir: string, scope: SubagentScope, cwd: string): SubagentProfile[] {
  if (!existsSync(dir)) return [];
  if (scope !== "global" && !isProjectProfilePathAllowed(cwd, dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => parseProfileFile(join(dir, entry.name), scope))
    .filter((profile): profile is SubagentProfile => profile !== null);
}

function profileDirectories(cwd: string): Array<[string, Exclude<SubagentScope, "builtin">]> {
  return [
    [join(defaultAgentDir(), "agents"), "global"],
    [join(resolve(cwd), ".agents", "agents"), "workspace"],
    [join(resolve(cwd), ".pi", "agents"), "project"],
  ];
}

/**
 * A built-in has no file, so `enabled: false` cannot be written next to it the way
 * it is for a profile on disk. Its off state is a name in `agents/settings.json`
 * instead of a copied-out override file, which would otherwise freeze the built-in
 * prompt at the version it was copied from.
 */
function builtInProfiles(): SubagentProfile[] {
  const disabled = disabledBuiltInSubagents();
  return BUILTIN_PROFILES.map((profile) => ({
    ...profile,
    tools: [...profile.tools],
    enabled: !disabled.has(profile.name.toLowerCase()),
  }));
}

/** Every configured source, including profiles shadowed by a higher-precedence scope. */
export function listSubagentProfileSources(cwd: string): SubagentProfile[] {
  const profiles = builtInProfiles();
  for (const [dir, scope] of profileDirectories(cwd)) {
    profiles.push(...readProfileDirectory(dir, scope, cwd));
  }
  return profiles.sort((a, b) => a.displayName.localeCompare(b.displayName));
}

export function listSubagentProfiles(cwd: string): SubagentProfile[] {
  // A project or workspace profile is the project's own system prompt and tool
  // grant for a child, so it loads only in a trusted folder, as pi loads
  // `.pi/SYSTEM.md`, skills and prompts.
  const projectTrusted = getProjectTrustStatus(cwd, defaultAgentDir()).trusted;
  // A same-name file replaces the built-in outright, its own `enabled` included.
  const byName = new Map(builtInProfiles().map((profile) => [profile.name.toLowerCase(), profile]));
  for (const [dir, scope] of profileDirectories(cwd)) {
    if (scope !== "global" && !projectTrusted) continue;
    for (const profile of readProfileDirectory(dir, scope, cwd)) byName.set(profile.name.toLowerCase(), profile);
  }
  return [...byName.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
}

export function resolveSubagentProfile(cwd: string, name: string): SubagentProfile | undefined {
  return listSubagentProfiles(cwd).find((profile) => profile.name.toLowerCase() === name.trim().toLowerCase() && profile.enabled);
}

function assertProfileName(name: string): string {
  const normalized = name.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(normalized)) {
    throw new Error("Agent name may contain only letters, numbers, dots, underscores, and hyphens");
  }
  return normalized;
}

function writableProfileDirectory(cwd: string, scope: SubagentWritableScope): string {
  if (scope === "global") return join(defaultAgentDir(), "agents");
  if (scope === "project") return join(resolve(cwd), ".pi", "agents");
  throw new Error("Agent scope must be global or project");
}

function assertWritableProfileDirectory(cwd: string, scope: SubagentWritableScope): string {
  const dir = writableProfileDirectory(cwd, scope);
  if (scope === "global") return dir;

  let existingAncestor = dir;
  while (!existsSync(existingAncestor)) {
    const parent = dirname(existingAncestor);
    if (parent === existingAncestor) throw new Error("Agent profile directory is outside the project root");
    existingAncestor = parent;
  }
  if (!isProjectProfilePathAllowed(cwd, existingAncestor)) {
    throw new Error("Agent profile directory is outside the project root");
  }
  return dir;
}

/** The editor identifies a profile by the same scoped logical name as the
 * catalogue and execution resolver. No caller-supplied path is accepted. */
function scopedProfileSource(cwd: string, scope: SubagentWritableScope, name: string, activationOnly = false) {
  // A toggle first resolves the existing, visible catalogue. An outside
  // project directory remains invisible (404), not a writable destination.
  const dir = activationOnly ? writableProfileDirectory(cwd, scope) : assertWritableProfileDirectory(cwd, scope);
  const matches = readProfileDirectory(dir, scope, cwd)
    .filter((item) => item.name.toLowerCase() === name.toLowerCase());
  if (matches.length > 1) throw new ProfileActivationError("Agent profile name is ambiguous");
  const source = matches[0];
  const filePath = source?.filePath ?? join(dir, `${name}.md`);
  if (dirname(resolve(filePath)) !== resolve(dir)) {
    throw new ProfileActivationError("Agent profile source changed");
  }
  // A nominal filename can already belong to an unrelated logical profile,
  // a broken profile, or a link (which the catalogue does not list). Never
  // create over it or silently unlink it on a stale request.
  if (!source && !activationOnly) assertAbsentProfile(filePath);
  if (source && activationOnly) assertWritableProfileDirectory(cwd, scope);
  return { dir, filePath, source };
}

function assertAbsentProfile(path: string): void {
  try {
    lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new ProfileActivationError("Agent profile filename is already occupied");
}

function openProfileMutation(cwd: string, scope: SubagentWritableScope, dir: string, file: string, source: SubagentProfile) {
  const realDir = realpathSync(dir);
  const target = realpathSync(file);
  const initial = lstatSync(file, { bigint: true });
  if (!initial.isFile() || dirname(target) !== realDir
      || (scope === "project" && !isProjectProfilePathAllowed(cwd, target))) {
    throw new ProfileActivationError("Agent profile source changed");
  }
  if (initial.size > BigInt(1_048_576)) throw new ProfileActivationError("Agent profile is too large", 400);
  const bytes = readFileSync(target);
  if (bytes.length > 1_048_576) throw new ProfileActivationError("Agent profile is too large", 400);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) throw new ProfileActivationError("Agent profile is not valid UTF-8", 400);
  const current = parseProfileFile(file, scope, text);
  if (!current || !isDeepStrictEqual(current, source)) throw new ProfileActivationError("Agent profile source changed");

  const assertCurrent = () => {
    const latest = lstatSync(file, { bigint: true });
    if (!latest.isFile() || realpathSync(dir) !== realDir || realpathSync(file) !== target
        || latest.dev !== initial.dev || latest.ino !== initial.ino || latest.size !== initial.size
        || latest.mtimeNs !== initial.mtimeNs || latest.ctimeNs !== initial.ctimeNs
        || (scope === "project" && !isProjectProfilePathAllowed(cwd, target))) {
      throw new ProfileActivationError("Agent profile source changed");
    }
  };
  return { target, text, assertCurrent };
}

/** Publish a fully staged profile without replacing a concurrently occupied name.
 * A filesystem without same-directory hard links fails closed. */
function publishNewProfile(dir: string, filePath: string, text: string, assertCurrentDir: () => void): void {
  const target = join(dir, basename(filePath));
  const temporaryPath = join(dir, `.profile-${randomUUID()}.tmp`);
  const fd = openSync(temporaryPath, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, text, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    assertCurrentDir();
    assertAbsentProfile(target);
    try {
      linkSync(temporaryPath, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new ProfileActivationError("Agent profile filename is already occupied");
      }
      throw error;
    }
  } finally {
    // The private staging file is never a catalogue .md entry. A publish
    // that succeeded should not be reported as failed because cleanup failed.
    try { unlinkSync(temporaryPath); } catch { /* best effort */ }
  }
}

export function saveSubagentProfile(
  cwd: string,
  scope: SubagentWritableScope,
  profile: Omit<SubagentProfile, "scope" | "filePath">,
): SubagentProfile {
  const name = assertProfileName(profile.name);
  const tools = [...new Set(profile.tools.filter((tool) => BUILTIN_TOOLS.has(tool)))];
  const extensionTools = [...new Set(profile.extensionTools ?? [])];
  if (profile.thinking && !THINKING_LEVELS.has(profile.thinking)) {
    throw new Error(`Invalid thinking level: ${profile.thinking}`);
  }
  if (profile.maxTurns !== undefined && (!Number.isFinite(profile.maxTurns) || profile.maxTurns < 0)) {
    throw new Error("Max turns must be a non-negative number");
  }
  const maxTurns = profile.maxTurns && profile.maxTurns > 0
    ? Math.floor(profile.maxTurns)
    : undefined;
  const displayName = profile.displayName.trim() || name;
  const description = profile.description.trim() || name;
  const systemPrompt = profile.systemPrompt.trim();
  const model = profile.model?.trim() || undefined;
  const loadSkills = profile.loadSkills === true;
  const loadExtensions = profile.loadExtensions === true;
  const codemode = validateSavedCodemode(profile.codemode);
  const requestedMcp = validateSavedMcp(profile.mcp);
  const promptMode = profile.promptMode === "replace" ? "replace" : "append";
  const { dir, filePath, source } = scopedProfileSource(cwd, scope, name);
  mkdirSync(dir, { recursive: true });
  if (scope === "project" && !isProjectProfilePathAllowed(cwd, dir)) {
    throw new Error("Agent profile directory is outside the project root");
  }
  const realDir = realpathSync(dir);
  const existing = source ? openProfileMutation(cwd, scope, dir, filePath, source) : undefined;
  const stored = existing ? readStoredFrontmatter(existing.text) : {};
  const assertCurrentDir = () => {
    if (realpathSync(dir) !== realDir || (scope === "project" && !isProjectProfilePathAllowed(cwd, realDir))) {
      throw new ProfileActivationError("Agent profile source changed");
    }
  };
  const mcp = requestedMcp ?? parseMcp(stored.mcp);
  const managed: Record<string, unknown> = {
    description,
    display_name: displayName,
    tools: composeToolsField([...tools, ...extensionTools], stored.tools),
    load_skills: loadSkills,
    load_extensions: loadExtensions,
    codemode,
    // Written once on, or once the file names it; profiles that never used MCP stay without the key.
    ...(mcp === "on" || stored.mcp !== undefined ? { mcp } : {}),
    enabled: profile.enabled,
    inherit_context: profile.inheritContext,
    run_in_background: profile.runInBackground,
    prompt_mode: promptMode,
  };
  const skills = profile.skills === undefined ? profileNameList(stored.skills) : subagentNameList(profile.skills);
  if (skills !== undefined) {
    const storedSkills = profileNameList(stored.skills);
    managed.skills = storedSkills !== undefined && JSON.stringify(storedSkills) === JSON.stringify(skills)
      ? stored.skills
      : skills;
  } else {
    syncFlagAlias(managed, "skills", stored.skills, loadSkills);
  }
  // The panel has no editor for an `extensions:` list, so the file's own list always stays.
  syncFlagAlias(managed, "extensions", stored.extensions, loadExtensions);
  if (model) managed.model = model;
  if (profile.thinking) managed.thinking = profile.thinking;
  if (maxTurns) managed.max_turns = maxTurns;
  if (profile.color?.trim()) managed.color = profile.color.trim();
  if (profile.isolation) managed.isolation = profile.isolation;
  if (profile.persistSession !== undefined) managed.persist_session = profile.persistSession;
  // Managed keys win; keys this app does not own follow in their original order.
  const frontmatter: Record<string, unknown> = { ...managed };
  for (const [key, value] of Object.entries(unmanagedFrontmatter(stored))) {
    if (!(key in frontmatter)) frontmatter[key] = value;
  }
  const yaml = stringifyYaml(frontmatter, { noRefs: true, lineWidth: 1000 }).trimEnd();
  const next = `---\n${yaml}\n---\n\n${systemPrompt}\n`;
  if (Buffer.byteLength(next, "utf8") > 1_048_576) throw new ProfileActivationError("Agent profile is too large", 400);
  // Return the same interpreted profile the catalogue/run will see. In
  // particular, preserved disallowed_tools must win over requested grants.
  const result = parseProfileFile(filePath, scope, next);
  if (!result || result.name !== (source?.name ?? name) || !parseFrontmatter(next).data) {
    throw new ProfileActivationError("Agent profile save could not be verified");
  }
  if (existing) {
    existing.assertCurrent();
    if (existing.text !== next) writePrivateFileAtomicSync(existing.target, next);
  } else {
    publishNewProfile(realDir, filePath, next, assertCurrentDir);
  }
  return result;
}

/** Resolve the catalogue's actual source, not a filename reconstructed from its logical name.
 * A toggle never saves or rewrites a profile. No caller-supplied path is accepted. */
export function setSubagentProfileEnabled(
  cwd: string,
  scope: SubagentWritableScope | "builtin",
  name: string,
  enabled: boolean,
): SubagentProfile {
  if (scope === "builtin") {
    const source = builtInProfiles().find((item) => item.name.toLowerCase() === name.toLowerCase());
    if (!source) throw new ProfileActivationError("Agent profile not found", 404);
    writeDisabledBuiltInSubagent(source.name, !enabled);
    return { ...source, enabled };
  }
  const { dir, filePath, source } = scopedProfileSource(cwd, scope, assertProfileName(name), true);
  if (!source) throw new ProfileActivationError("Agent profile not found", 404);
  const existing = openProfileMutation(cwd, scope, dir, filePath, source);
  const next = editProfileActivation(existing.text, enabled);
  const updated = parseProfileFile(filePath, scope, next);
  if (!updated || updated.name !== source.name || updated.enabled !== enabled) {
    throw new ProfileActivationError("Agent profile activation could not be verified");
  }
  existing.assertCurrent();
  if (next !== existing.text) writePrivateFileAtomicSync(existing.target, next);
  return updated;
}

export function deleteSubagentProfile(cwd: string, scope: SubagentWritableScope, name: string): void {
  const { dir, filePath, source } = scopedProfileSource(cwd, scope, assertProfileName(name));
  if (!source) return;
  const existing = openProfileMutation(cwd, scope, dir, filePath, source);
  // A malformed profile is not evidence of a confirmed logical identity.
  readStoredFrontmatter(existing.text);
  existing.assertCurrent();
  unlinkSync(existing.target);
}

export function saveProjectSubagentProfile(cwd: string, profile: Omit<SubagentProfile, "scope" | "filePath">): SubagentProfile {
  return saveSubagentProfile(cwd, "project", profile);
}

export function deleteProjectSubagentProfile(cwd: string, name: string): void {
  deleteSubagentProfile(cwd, "project", name);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type ValidSubagentMetadataData = Record<string, unknown> & {
  version: 1;
  parentSessionId: string;
  parentSessionPath: string;
};

function subagentMetadataData(entries: readonly SessionEntry[]): ValidSubagentMetadataData | null {
  const metaEntry = entries.find((entry) => entry.type === "custom" && entry.customType === SUBAGENT_META_TYPE);
  if (!metaEntry || metaEntry.type !== "custom" || !isRecord(metaEntry.data)) return null;
  const data = metaEntry.data;
  if (data.version !== 1 || typeof data.parentSessionId !== "string" || typeof data.parentSessionPath !== "string") return null;
  return data as ValidSubagentMetadataData;
}

/** The session that spawned this child, from its metadata entry. */
export function readSubagentParentSessionId(entries: readonly SessionEntry[]): string | null {
  return subagentMetadataData(entries)?.parentSessionId ?? null;
}

export function hasSubagentResourceSnapshot(entries: readonly SessionEntry[]): boolean {
  return entries.some((entry) =>
    entry.type === "custom"
    && entry.customType === SUBAGENT_META_TYPE
    && isRecord(entry.data)
    && "resourceSnapshot" in entry.data
  );
}

/** Restore the isolated prompt and tool scope used by a persisted subagent session. */
export function readSubagentSessionResources(
  entries: readonly SessionEntry[],
): SubagentSessionResources | null {
  const data = subagentMetadataData(entries);
  if (!data) return null;
  const snapshot = data.resourceSnapshot;
  // A malformed list narrows to what it names, never back to the whole catalog.
  const skills = isRecord(snapshot) && "skills" in snapshot ? subagentNameList(snapshot.skills) : undefined;
  const extensions = isRecord(snapshot) && "extensions" in snapshot ? subagentNameList(snapshot.extensions) : undefined;
  const loadSkills = isRecord(snapshot) && snapshot.loadSkills === true;
  const loadExtensions = isRecord(snapshot) && snapshot.loadExtensions === true;
// A snapshot written before the v0.8.2 compaction policy has no `lean`; read it as
  // not lean, so those sessions keep the capability they had when they were created.
  const lean = isRecord(snapshot) && snapshot.lean === true;
  const codemode = isRecord(snapshot) && snapshot.codemode === true;
  const mcp = isRecord(snapshot) && snapshot.mcp === true;
  if (
    isRecord(snapshot)
    && snapshot.version === 1
    && Array.isArray(snapshot.appendSystemPrompt)
    && snapshot.appendSystemPrompt.every((item) => typeof item === "string")
    && (!("codemode" in snapshot) || typeof snapshot.codemode === "boolean")
    && (!("mcp" in snapshot) || typeof snapshot.mcp === "boolean")
    && Array.isArray(snapshot.tools)
    && snapshot.tools.every((item) =>
      typeof item === "string"
      && item.length > 0
      && !SUBAGENT_CONTROL_TOOLS.has(item)
      && ((item === "codemode" && codemode) || SNAPSHOT_BUILTIN_TOOLS.has(item) || isSnapshotMcpTool(item) || loadExtensions)
    )
  ) {
    return {
      ...(skills !== undefined ? { skills } : {}),
      ...(extensions !== undefined ? { extensions } : {}),
      appendSystemPrompt: [...snapshot.appendSystemPrompt],
      // A snapshot written before the team-lifecycle rule existed can still list
      // `team_create` / `team_plan` / `team_delete`; drop them so a reopened member session
      // cannot manage its team. See TEAM_LIFECYCLE_TOOL_NAMES.
      tools: [...new Set(snapshot.tools)].filter((name) => !TEAM_LIFECYCLE_TOOLS.has(name)),
      loadSkills,
      loadExtensions,
      lean,
      ...(codemode ? { codemode: true as const } : {}),
      ...(mcp ? { mcp: true as const } : {}),
      ...(loadExtensions && snapshot.allExtensionTools === true ? { allExtensionTools: true as const } : {}),
      ...(typeof snapshot.exactSystemPrompt === "string" ? { exactSystemPrompt: snapshot.exactSystemPrompt } : {}),
    };
  }
  return null;
}

export function withSubagentExtensionTools(
  profileTools: readonly string[],
  extensionToolNames: Iterable<string>,
): string[] {
  return [...new Set([
    ...profileTools,
    ...[...extensionToolNames].filter((name) => !SUBAGENT_CONTROL_TOOLS.has(name)),
  ])].filter((name) => !TEAM_LIFECYCLE_TOOLS.has(name));
}

/** Every tool the SDK builds in (its `allToolNames`, which the package does not export). */
export const SDK_BUILTIN_TOOLS: readonly string[] = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];
/** MCP tools by the SDK's `isMcpToolName()`: `mcp__*` and its three resource tools. */
const MCP_TOOL_PATTERNS = ["mcp__*", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

/**
 * The SDK tool options of a child, shared by spawn and reopen. A `tools` allowlist is fixed when
 * the session is created, so it admits only tools registered by then: one an extension registers
 * at `session_start` or later would never be callable (#883). A child that loads extensions
 * without `ext:` selectors therefore gets no allowlist: its built-ins are added to none
 * (`noTools: "builtin"`) and the rest excluded, so no extension can switch them on. `ext:`
 * selectors keep the allowlist, since the SDK admits tools by name, not by source.
 */
export function subagentToolOptions(resources: { tools: readonly string[]; allExtensionTools?: boolean; mcp?: boolean }) {
  const excludeTools: string[] = [...SUBAGENT_CONTROL_TOOL_NAMES];
  if (!resources.allExtensionTools && resources.mcp) {
    // MCP tools register as their servers connect, long after the allowlist is fixed, so it
    // admits them by name; `createSubagentMcpPolicyExtension()` keeps out those of extensions the
    // profile did not select. Without Code mode, `codemode` servers register as `deferred`,
    // which only `tool_search` declares to the model.
    const discovery = resources.tools.includes("codemode") ? [] : ["tool_search"];
    return { tools: [...new Set([...resources.tools, ...discovery, ...MCP_TOOL_PATTERNS])], excludeTools };
  }
  if (!resources.allExtensionTools) {
    // An allowlist that names no MCP tool keeps every MCP tool registered for codemode scripts
    // and tool_search, as pi's `--tools` does, so a script could reach one an extension the
    // profile did not select registers. A child's allowlist is its whole scope: exclude them.
    const namesMcp = resources.tools.some((name) => name.startsWith("mcp__"));
    return {
      tools: [...resources.tools],
      excludeTools: namesMcp
        ? excludeTools
        : [...excludeTools, ...MCP_TOOL_PATTERNS.filter((name) => !resources.tools.includes(name))],
    };
  }
  const builtins = resources.tools.filter((name) => SDK_BUILTIN_TOOLS.includes(name));
  // Code mode registers inactive (`defaultActive: false`), so a child that has it names it too.
  const added = resources.tools.includes("codemode") ? [...builtins, "codemode"] : builtins;
  return {
    noTools: "builtin" as const,
    // Only `+name` entries: they add to the default selection instead of forming an allowlist.
    ...(added.length > 0 ? { tools: added.map((name) => `+${name}`) } : {}),
    excludeTools: [...excludeTools, ...SDK_BUILTIN_TOOLS.filter((name) => !builtins.includes(name))],
  };
}

interface SubagentExtensionLike {
  path: string;
  sourceInfo?: { source?: string; origin?: string };
  tools: Map<string, unknown>;
}

/**
 * Normalize one `ext:` selector to its body: a trailing slash and a trailing star-segment
 * are dropped, so `ext:name`, `ext:name/` and `ext:name/*` are one selector. Shared by the
 * allow list and the deny list so the two cannot disagree on what a selector means.
 */
function normalizeExtensionSelector(selector: string): string {
  const body = selector.slice(4).trim().replace(/\/+$/, "");
  return body.endsWith("/*") ? body.slice(0, -2) : body;
}

function extensionPathParts(extension: SubagentExtensionLike): { parentDir: string; baseName: string } {
  const segments = extension.path.replaceAll("\\", "/").split("/");
  return {
    parentDir: segments.at(-2) ?? extension.path,
    baseName: (segments.at(-1) ?? "").replace(/\.[^.]+$/, ""),
  };
}

/**
 * The source a file belongs to. Only package resources have a real identity in
 * `sourceInfo.source`; top-level ones all carry the shared constant `"local"` (settings
 * entry) or `"auto"` (auto-discovered), so they fall back to their own path — otherwise
 * every unrelated local extension would look like one unit to the name gate below.
 */
function extensionSourceKey(extension: SubagentExtensionLike): string {
  const info = extension.sourceInfo;
  const source = info?.source?.trim();
  return source && info?.origin === "package" ? source : extension.path;
}

/**
 * Every spelling an `ext:<name>` selector could use for one extension: the file's parent
 * directory, its basename, and — for package resources only — the npm source name and that
 * name without its scope (a pinned `npm:@scope/pkg@1.2.3` contributes `@scope/pkg`, not the
 * pin). `"local"` / `"auto"` are deliberately never candidates: they are shared constants,
 * so accepting them would turn `ext:local` into "every local extension".
 */
function extensionCandidateNames(extension: SubagentExtensionLike): string[] {
  const { parentDir, baseName } = extensionPathParts(extension);
  const names = [parentDir, baseName];
  const info = extension.sourceInfo;
  if (info?.origin === "package") {
    const source = (info.source ?? "").trim();
    const packageName = parseNpmSource(source)?.name ?? source;
    names.push(packageName, packageName.replace(/^@[^/]+\//, ""));
  }
  return [...new Set(names.map((name) => name.toLowerCase()).filter(Boolean))];
}

/**
 * Map each candidate name to the set of sources that can offer it. A name claimed by more
 * than one source is not addressable: `index.ts`, a shared `extensions/` directory and two
 * packages collapsing to the same unscoped name (`@a/tool`, `@b/tool`) are all common, and
 * a selector for one of them would otherwise grant tools from unrelated extensions. Several
 * files of the `same` source may share a name — they are one unit, not a collision.
 */
function extensionNameOwners(extensions: readonly SubagentExtensionLike[]): Map<string, Set<string>> {
  const owners = new Map<string, Set<string>>();
  for (const extension of extensions) {
    const owner = extensionSourceKey(extension);
    for (const name of extensionCandidateNames(extension)) {
      const claimed = owners.get(name) ?? new Set<string>();
      claimed.add(owner);
      owners.set(name, claimed);
    }
  }
  return owners;
}

interface ExtensionSelectorMatch {
  name: string;
  toolName?: string;
}

/**
 * Resolve one selector against the addressable names found across `every` loaded extension,
 * keeping the longest match, and return the tool name it asked for (if any). Resolving names
 * per extension instead would let `ext:@scope/pkg` bind to the shorter, unrelated name
 * `@scope` offered by a different extension. Extension names are case-insensitive; tool
 * names are matched exactly as authored.
 */
function resolveExtensionSelector(
  selector: string,
  addressableNames: Iterable<string>,
): ExtensionSelectorMatch | null {
  const lower = selector.toLowerCase();
  let best: string | undefined;
  for (const name of addressableNames) {
    if (lower !== name && !lower.startsWith(`${name}/`)) continue;
    if (best === undefined || name.length > best.length) best = name;
  }
  if (best === undefined) return null;
  const toolName = lower === best ? undefined : selector.slice(best.length + 1) || undefined;
  return { name: best, ...(toolName === undefined ? {} : { toolName }) };
}

export function selectSubagentExtensionTools(
  extensions: Iterable<SubagentExtensionLike>,
  selectors: readonly string[],
  deniedSelectors: readonly string[] = [],
): string[] {
  const normalizeAll = (values: readonly string[]) => values
    .filter((selector) => selector.toLowerCase().startsWith("ext:"))
    .map((selector) => normalizeExtensionSelector(selector))
    .filter(Boolean);
  const wanted = normalizeAll(selectors);
  const denied = normalizeAll(deniedSelectors);
  if (wanted.length === 0) return [];
  const loaded = [...extensions];
  const owners = extensionNameOwners(loaded);
  const addressable = new Set([...owners].filter(([, claimed]) => claimed.size === 1).map(([name]) => name));
  const everyExtension = wanted.includes("*");
  const denyEveryExtension = denied.includes("*");
  // Allow and deny are resolved with the *same* candidate names, so a deny written with one
  // alias (`ext:codegraph`) also covers a grant written with another (`ext:@scope/pkg/tool`).
  const resolveAll = (values: readonly string[]) => values.flatMap((selector) => {
    if (selector === "*") return [];
    const match = resolveExtensionSelector(selector, addressable);
    return match === null ? [] : [match];
  });
  const matches = resolveAll(wanted);
  const denials = resolveAll(denied);

  const selected: string[] = [];
  for (const extension of loaded) {
    const toolNames = [...extension.tools.keys()];
    const owned = new Set(extensionCandidateNames(extension).filter((name) => addressable.has(name)));
    const ownedMatches = matches.filter((match) => owned.has(match.name));
    if (!everyExtension && ownedMatches.length === 0) continue;
    const ownedDenials = denials.filter((match) => owned.has(match.name));
    const covers = (match: ExtensionSelectorMatch, toolName: string) => (
      match.toolName === undefined || match.toolName === toolName
    );
    selected.push(...toolNames.filter((toolName) => {
      const granted = everyExtension || ownedMatches.some((match) => covers(match, toolName));
      if (!granted || denyEveryExtension) return false;
      return !ownedDenials.some((match) => covers(match, toolName));
    }));
  }
  return [...new Set(selected)];
}

/** An installed package's root and the source its settings entry names. */
export interface SubagentPackageRoot {
  source: string;
  root: string;
}

/**
 * The packages the child's settings configure, with their installed roots, read through pi's
 * own package manager (`listConfiguredPackages()`: settings and the filesystem, never an
 * install). Called inside the override, after the SDK has applied project trust, reloaded the
 * settings and installed missing packages for that pass, so it sees what the loader resolved.
 */
export function configuredPackageRoots(cwd: string, agentDir: string, settingsManager: SettingsManager): () => SubagentPackageRoot[] {
  return () => new DefaultPackageManager({ cwd, agentDir, settingsManager }).listConfiguredPackages()
    .flatMap(({ source, installedPath }) => (installedPath ? [{ source, root: resolve(installedPath) }] : []));
}

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * The extension as pi will describe it: pi assigns package `sourceInfo` only after the
 * `extensionsOverride` returns, so a package's files still read as top-level here and
 * `extensions: some-package` matched nothing. A file under a configured package's installed
 * root takes that package's source, as pi's own path metadata gives it (the deepest root wins).
 */
function withPackageSource(extension: SubagentExtensionLike, roots: readonly SubagentPackageRoot[]): SubagentExtensionLike {
  if (extension.sourceInfo?.origin === "package" || !isAbsolute(extension.path)) return extension;
  const path = resolve(extension.path);
  let owner: SubagentPackageRoot | undefined;
  for (const root of roots) {
    if (isWithin(root.root, path) && (!owner || root.root.length > owner.root.length)) owner = root;
  }
  return owner ? { ...extension, sourceInfo: { source: owner.source, origin: "package" } } : extension;
}

/**
 * Keep only the extensions an `extensions:` list names, after the SDK has loaded them, as
 * pi-subagents does. A dropped extension binds no handlers, tools, commands or providers,
 * but its factory has already run once: this scopes the child, it is not a sandbox. Names
 * resolve like `ext:` selectors (directory, file or package name, case-insensitive), so a
 * name two sources claim keeps neither; package names come from `packageRoots`. pi-web's own
 * inline extensions always stay, as do the built-ins a child with `mcp: on` names
 * (`SUBAGENT_MCP_EXTENSION_PATHS`). The SDK calls the override on every reload, so the scope
 * holds without further wiring.
 */
export function scopeSubagentExtensions(names: readonly string[], packageRoots?: () => readonly SubagentPackageRoot[]) {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  return (base: LoadExtensionsResult): LoadExtensionsResult => {
    const roots = packageRoots?.() ?? [];
    const described = base.extensions.map((extension) => withPackageSource(extension, roots));
    const owners = extensionNameOwners(described);
    const extensions = base.extensions.filter((extension, index) => (
      extension.path.startsWith("<inline:")
      || SUBAGENT_MCP_EXTENSION_PATHS.includes(extension.path)
      || extensionCandidateNames(described[index]).some((name) => wanted.has(name) && owners.get(name)?.size === 1)
    ));
    const kept = new Set(extensions.map((extension) => extension.path));
    const { runtime } = base;
    // Registrations queued by a dropped extension's factory would still reach the model runtime.
    runtime.pendingProviderRegistrations = runtime.pendingProviderRegistrations.filter((item) => kept.has(item.extensionPath));
    runtime.pendingNativeProviderRegistrations = runtime.pendingNativeProviderRegistrations.filter((item) => kept.has(item.extensionPath));
    runtime.pendingVirtualModelRegistrations = runtime.pendingVirtualModelRegistrations.filter((item) => kept.has(item.extensionPath));
    return { ...base, extensions };
  };
}

/**
 * The built-ins a child with `mcp: on` loads, by the paths the pi CLI's `-e builtin:<name>`
 * takes: listed there, they load under `noExtensions` too, with the `builtin:mcp` path the MCP
 * host and the read-only policy recognise (`lib/mcp-command.ts`). Their factories come from
 * `createSubagentMcpExtensions()`.
 */
export const SUBAGENT_MCP_EXTENSION_PATHS: readonly string[] = ["builtin:tool-search", "builtin:mcp"];

/** The extension half of a child's resource loader options, shared by spawn and reopen. */
export function subagentExtensionLoaderOptions(
  resources: { loadExtensions: boolean; extensions?: readonly string[]; mcp?: boolean },
  packageRoots?: () => readonly SubagentPackageRoot[],
) {
  return {
    noExtensions: !resources.loadExtensions,
    ...(resources.mcp ? { additionalExtensionPaths: [...SUBAGENT_MCP_EXTENSION_PATHS] } : {}),
    ...(resources.loadExtensions && resources.extensions !== undefined
      ? { extensionsOverride: scopeSubagentExtensions(resources.extensions, packageRoots) }
      : {}),
  };
}

/**
 * A persisted `running` / `queued` status with no live child was left by a process that
 * stopped mid-run. Every listing must settle it, or a restart leaves a spinner forever.
 */
export function settleOrphanedSubagentStatus(status: SubagentStatus): SubagentStatus {
  return status === "running" || status === "queued" ? "interrupted" : status;
}

export function readSubagentRun(entries: readonly SessionEntry[], sessionId: string, sessionPath: string): SubagentRunInfo | null {
  const data = subagentMetadataData(entries);
  if (!data) return null;
  const lifecycleEntry = [...entries].reverse().find((entry) =>
    entry.type === "custom" && (entry.customType === SUBAGENT_RESULT_TYPE || entry.customType === SUBAGENT_STATUS_TYPE)
  );
  const resultEntry = lifecycleEntry?.type === "custom" && lifecycleEntry.customType === SUBAGENT_RESULT_TYPE
    ? lifecycleEntry
    : undefined;
  const result = resultEntry?.type === "custom" && isRecord(resultEntry.data) ? resultEntry.data : undefined;
  const statusEntry = lifecycleEntry?.type === "custom" && lifecycleEntry.customType === SUBAGENT_STATUS_TYPE
    ? lifecycleEntry
    : undefined;
  const statusData = statusEntry?.type === "custom" && isRecord(statusEntry.data) ? statusEntry.data : undefined;
  const persistedStatus = result && (result.status === "completed" || result.status === "failed" || result.status === "aborted")
    ? result.status
    : statusData?.version === 1 && (statusData.status === "queued" || statusData.status === "running")
      ? statusData.status
      : "interrupted";
  return {
    sessionId,
    sessionPath,
    parentSessionId: data.parentSessionId,
    parentToolCallId: typeof data.parentToolCallId === "string" ? data.parentToolCallId : "",
    profile: typeof data.profile === "string" ? data.profile : "general-purpose",
    description: typeof data.description === "string" ? data.description : "Subagent",
    task: typeof data.task === "string" ? data.task : "",
    runInBackground: data.runInBackground === true,
    status: persistedStatus,
    createdAt: typeof data.createdAt === "string" ? data.createdAt : "",
    ...(result && typeof result.completedAt === "string" ? { completedAt: result.completedAt } : {}),
    ...(result && typeof result.result === "string" ? { result: result.result } : {}),
    ...(result && typeof result.error === "string" ? { error: result.error } : {}),
    ...(typeof data.worktreePath === "string" ? { worktreePath: data.worktreePath } : {}),
    ...(typeof data.worktreeBranch === "string" ? { worktreeBranch: data.worktreeBranch } : {}),
    ...(result && typeof result.worktreeCleanupError === "string" ? { worktreeCleanupError: result.worktreeCleanupError } : {}),
    ...(result && typeof result.worktreeExists === "boolean" ? { worktreeExists: result.worktreeExists } : {}),
  };
}
