"use client";

import React, { memo, useRef, useState, useCallback, useEffect, useLayoutEffect, useMemo, useImperativeHandle, forwardRef, KeyboardEvent } from "react";
import type { BuiltinSlashCommandResult, CompactResultInfo, QueuedMessages, SlashCommandInfo } from "@/hooks/useAgentSession";
import type { SkillsResponse } from "@/lib/api-types";
import type { ModelScopeWarning } from "@/lib/model-scope-warnings";
import type { UnavailableWorkspaceNotice } from "@/lib/workspace-availability";
import type { TextContent, UserMessage } from "@/lib/types";
import {
  clearDraft,
  getDraft,
  mergeRestoredSubmissionDraft,
  mergeRestoredSubmissionText,
  rekeyDraft as rekeyStoredDraft,
  setDraft,
  type ChatDraftImage,
} from "@/lib/draft-store";
import {
  MAX_ATTACHED_IMAGE_BYTES,
  MAX_ATTACHED_IMAGES,
  isBase64ImageWithinLimits,
} from "@/lib/image-attachments";
import {
  buildEntriesFromFiles, buildAtInsertText, extractAtQuery, extractHashQuery,
  filterFileEntries,
  type AtQueryMatch, type FileIndexEntry,
} from "@/lib/file-fuzzy";
import { resolveSessionReferences } from "@/lib/session-reference";
import type { RoutedModelInfo } from "@/lib/types";
import type { StreamingStore } from "@/lib/streaming-message";
import { StreamingRateLine } from "./StreamingRateLine";
import { getMarkdownListContinuation } from "@/lib/markdown-list-continuation";
import { quoteSeparator } from "@/lib/quoted-selection";
import { isBareMcpCommand, isBuiltinMcpCommand } from "@/lib/mcp-command";
import { FolderIcon, getFileIcon } from "./FileIcons";
import { ImagePreview } from "./ImagePreview";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useMenuNavigation } from "@/hooks/useMenuNavigation";
import { useEnterSendMode } from "@/hooks/useEnterSendMode";
import { useAgentTeamsEnabled, useAgentTeamsArmed, armAgentTeam, disarmAgentTeam, shouldDisarmAgentTeam } from "@/hooks/useAgentTeamsEnabled";
import { withAgentTeamRequest, stripAgentTeamRequest, hasAgentTeamRequest } from "@/lib/agent-team-request";
import { shouldShowAgentTeamCostNotice } from "@/lib/agent-teams-notice";
import { shouldShowAgentTeamGuide, markAgentTeamGuideSeen, dismissAgentTeamGuide } from "@/lib/agent-teams-guide";
import { AgentTeamToggle, useLeanModeEnabled, type AgentTeamUnavailableReason } from "./AgentTeams/AgentTeamToggle";
import { AgentTeamChip } from "./AgentTeams/AgentTeamChip";
import { AgentTeamCostDialog } from "./AgentTeams/AgentTeamCostDialog";
import { GoalCreateDialog } from "./AgentTeams/GoalCreateDialog";
import { AgentTeamGuide } from "./AgentTeams/AgentTeamGuide";
import { useI18n } from "@/hooks/useI18n";
import type { ReactNode } from "react";
import type { ContextUsage, SessionStatsInfo } from "@/lib/pi-types";
import { ContextUsageRing } from "./ContextUsageRing";
import { ApprovalModeIndicator } from "./ApprovalModeIndicator";
import { useChatAppearance } from "@/hooks/useChatAppearance";
import type { ToolPreset } from "@/lib/tool-presets";
import { SelectorRow } from "./SelectorRow";
import { ModelSelector } from "./ModelSelector";
import {
  composeMessageWithAttachedFiles,
  createPastedTextAttachment,
  extractDocxText,
  formatAttachmentSize,
  LONG_PASTE_MIN_CHARACTERS,
  readChatTextAttachments,
  splitMessageForComposer,
  type ChatAttachmentRejection,
  type ChatTextAttachment,
} from "@/lib/chat-attachments";
import type { ComposerHistoryEntry } from "@/lib/composer-history";
import { SessionMentionMenu } from "./SessionMentionMenu";
import { SessionAutomationMenu } from "./SessionAutomationMenu";
import { ChatAccessRows } from "./ChatAccessRows";
import type { ChatAccessControls } from "@/hooks/useChatAccess";
import { ComposerProjectChip, getProjectLabel } from "./ComposerProjectChip";
import { ComposerOutbox, type ComposerQueueAction } from "./ComposerOutbox";
import { useSessionMentionPalette } from "@/hooks/useSessionMentionPalette";
import { usePromptOptimize } from "@/hooks/usePromptOptimize";
import { PromptOptimizeButton } from "./PromptOptimizeButton";
import { isOptimizablePrompt } from "@/lib/prompt-optimize";
import { isTauriDesktop, readClipboardImageFileNative } from "@/lib/desktop-native";
import { choosePasteRoute } from "@/lib/paste-route";


export interface AttachedImage {
  data: string;   // base64, no prefix
  mimeType: string;
  previewUrl: string; // object URL for display
}

interface Props {
  /** Explicit user draft clearing also leaves history-edit mode; never called on send. */
  onClearDraft?: () => void;
  onSend: (message: string, images?: AttachedImage[]) => void;
  /** Files picked with "+": images and other files. Without it the picker takes images only. */
  onAttachFiles?: (files: File[]) => void;
  onAbort: () => void;
  onSteer?: (message: string, images?: AttachedImage[]) => void;
  /** C1: while a run streams, send the draft to a new side chat instead (no images, as `/side`). */
  onSideChat?: (message: string) => void;
  onFollowUp?: (message: string, images?: AttachedImage[]) => void;
  onPromptWithStreamingBehavior?: (message: string, behavior: "steer" | "followUp", images?: AttachedImage[]) => void;
  isStreaming: boolean;
  /** Text-only composer without the session controls or outer spacing. */
  compact?: boolean;
  model?: { provider: string; modelId: string } | null;
  isAutoModelSelection?: boolean;
  modelNames?: Record<string, string>;
  modelList?: { id: string; name: string; provider: string; providerName?: string; input?: string[] }[];
  modelError?: string | null;
  /** The cwd can no longer host a run (deleted, replaced by a file, unreadable): sending is blocked and the draft stays. */
  workspaceUnavailable?: UnavailableWorkspaceNotice | null;
  /** Probe the cwd again, e.g. after the folder was restored. */
  onRecheckWorkspace?: () => void;
  /** Diagnostics from resolving `enabledModels`, e.g. a pattern that matched nothing. */
  modelScopeWarnings?: ModelScopeWarning[];
  /** Dismiss the current scope warnings for this conversation only. */
  onDismissModelScopeWarnings?: () => void;
  /** Open the provider/auth configuration modal (offered for unauthenticated-provider warnings). */
  onOpenModelsConfig?: () => void;
  onModelChange?: (provider: string, modelId: string) => void;
  modelSwitching?: boolean;
  /** The model new sessions start with, starred in the model selector. */
  defaultModel?: { provider: string; modelId: string } | null;
  /** Saves a model as the default for new sessions and selects it here. */
  onSetDefaultModel?: (provider: string, modelId: string) => void;
  onCompact?: () => void;
  onAbortCompaction?: () => void;
  isCompacting?: boolean;
  /**
   * The streaming store, passed as a **stable reference** so the tok/s readout in this
   * footer can subscribe on its own. A per-render rate value would defeat the memo and
   * re-render the whole composer twice a second while a reply streams.
   */
  streamingStore?: StreamingStore;
  compactError?: string | null;
  /** A compact the SDK declined with nothing to do — informational, not a failure. */
  compactNotice?: string | null;
  compactResult?: CompactResultInfo | null;
  /** Compaction/branch-summary generation is in retry backoff (attempt/max). */
  summarizationRetry?: { attempt: number; maxAttempts: number } | null;
  toolPreset?: ToolPreset;
  onToolPresetChange?: (preset: ToolPreset) => void;
  thinkingLevel?: "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  /** New session has not committed a thinking level; the button still shows the resolved default. */
  isAutoThinkingSelection?: boolean;
  onThinkingLevelChange?: (level: "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max") => void;
  availableThinkingLevels?: string[] | null;
  thinkingLevelMap?: Record<string, string | null> | null;
  /** `defaultThinkingLevel` saved in settings, starred in the reasoning menu. */
  savedDefaultThinkingLevel?: string | null;
  /** Saves a reasoning level as the default for new sessions and selects it here. */
  onSetDefaultThinkingLevel?: (level: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max") => void;
  retryInfo?: { attempt: number; maxAttempts: number; errorMessage?: string } | null;
  /** Cancel the auto-retry backoff (pi ≥ 0.86) shown in the retry banner. */
  onAbortRetry?: () => void;
  /** Under a virtual model, the physical model the latest response was routed to. */
  routedModel?: RoutedModelInfo | null;
  /** A summarized branch switch is generating its summary (blocking; abortable). */
  branchSummaryPending?: boolean;
  onAbortBranchSummary?: () => void;
  automation?: { autoCompactionEnabled: boolean | null; autoRetryEnabled: boolean | null; steeringMode: string | null; followUpMode: string | null };
  onSetAutomation?: (change: {
    autoCompaction?: boolean;
    autoRetry?: boolean;
    steeringMode?: "all" | "one-at-a-time";
    followUpMode?: "all" | "one-at-a-time";
  }) => void;
  queuedMessages?: QueuedMessages | null;
  onQueuedMessageAction?: (id: string, action: ComposerQueueAction) => Promise<void>;
  /** Previous prompts (text only) — the composer restores their images too. */
  inputHistory?: ComposerHistoryEntry[];
  /**
   * Fired when the user submits a prompt (the typed display text, before
   * session-mention resolution) so the caller can persist it to cross-session
   * prompt history (ISSUE-11). Not fired for handled built-in commands.
   */
  onPromptSubmitted?: (text: string) => void;
  onRecallQueue?: () => void;
  slashCommands?: SlashCommandInfo[];
  slashCommandsLoading?: boolean;
  /**
   * An extension's dialog or panel is open over the chat. Its layer sits under the composer's
   * menus, so the history, `/` and `@` menus hide meanwhile and come back once it closes: typing
   * `/` in a fresh composer is what shows a dialog session_start asks (#1678).
   */
  extensionUiOpen?: boolean;
  /**
   * An extension's dialog, panel or claimed web card waits on the person. Esc does not stop the
   * run meanwhile: as in pi's TUI, where the extension's UI holds the keys, Esc is that UI's. A
   * waiting card sits in the transcript, so unlike `extensionUiOpen` it leaves the menus alone.
   */
  extensionUiWaiting?: boolean;
  onLoadSlashCommands?: () => Promise<SlashCommandInfo[]> | SlashCommandInfo[];
  onBuiltinCommand?: (message: string) => Promise<BuiltinSlashCommandResult>;
  onAudioUnlock?: () => void;
  draftKey?: string;
  /**
   * Agent Team armed 的归属键（`hooks/useAgentTeamsEnabled.ts` 的 `agentTeamScopeKey`）：
   * 真实会话 = 会话 id，新建会话 = `new:<cwd>`。省略时退回 `draftKey`。与 `draftKey` 分开
   * 是因为新建会话的草稿键每次点「新建」都换一个 draftId，而团队开关要跨这一步保持。
   */
  agentTeamScope?: string | null;
  /** Session working directory — enables the @ file autocomplete menu */
  cwd?: string | null;
  /** The hidden model-only chat workspace: images only, no file/shell mentions. */
  chatOnly?: boolean;
  /** A subagent/member session: the Agent Team switch and chip are hidden entirely (A7). */
  memberSession?: boolean;
  /** Open Settings (used by the greyed Agent Team switch so it is never a dead button). */
  onOpenSettings?: () => void;
  /** A chat's folder and computer access (null while unknown or for a legacy chat). */
  chatAccess?: ChatAccessControls | null;
  /** The user flipped "let this chat use my computer"; the parent confirms and applies it. */
  onToggleChatUnlocked?: (nextUnlocked: boolean) => void;
  /** Project root shown in the composer so the session context is always visible. */
  projectPath?: string | null;
  /** Open the project chooser and switch the active project. */
  onSelectProject?: () => void;
  /** Active project roots available to a new-session composer. */
  projectOptions?: string[];
  /** Switch the new-session composer to one of the active projects. */
  onProjectChange?: (projectRoot: string) => void;
  /** Focus the textarea on mount / when this becomes true (e.g. New task page). */
  autoFocus?: boolean;
  /** Live context-window usage (numerator) for the usage ring next to the model selector */
  contextUsage?: ContextUsage | null;
  /** Trigger this session's compaction policy resolved; the usage panel quotes it. */
  compactionLimits?: { trigger: number | null; keepRecentTokens: number | null } | null;
  /** Session token summary shown when hovering the usage ring */
  sessionStats?: SessionStatsInfo | null;
  /** Open the top-bar session-stats panel when the usage ring is clicked */
  onSessionStatsPanelOpen?: () => void;
  /** Real session id (null for a new session with no id yet); enables prompt optimization. */
  sessionId?: string | null;
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  /** An extension's `setEditorText()`: the draft becomes `text`, as pi's editor `setText()` does. */
  setText: (text: string) => void;
  /** An extension's `pasteToEditor()`: `text` at the caret as typed, like a paste. */
  pasteText: (text: string) => void;
  /** C3: a quote at the caret, starting a paragraph of its own. */
  insertQuote: (text: string) => void;
  insertIfEmpty: (text: string) => void;
  replaceMessage: (message: UserMessage) => boolean;
  prependText: (text: string) => void;
  addImages: (files: File[]) => void;
  /** ISSUE-17: current number of attached images + text files, for the drop
   * overlay to show how many are already attached. */
  getAttachmentCount: () => number;
  /** Chats only: read text files into chips that travel inside the next message. */
  addTextFiles: (files: File[]) => Promise<ChatAttachmentRejection[]>;
  focus: () => void;
  rekeyDraft: (previousKey: string, nextKey: string) => void;
  restoreSubmission: (text: string, images?: ChatDraftImage[], targetDraftKey?: string) => void;
}

// "configured" sends no override, so the session follows settings.json defaultTools.
const TOOL_PRESETS = ["configured", "chat-only", "read-only", "default", "full"] as const;
type ToolPresetLabel = typeof TOOL_PRESETS[number];
const TOOL_PRESET_MAP: Record<ToolPresetLabel, ToolPreset> = {
  configured: "configured",
  "chat-only": "none",
  "read-only": "read-only",
  default: "default",
  full: "full",
};
const COMPOSITION_END_ENTER_GRACE_MS = 100;
/** d5-19：内置命令 POST 的超时上限——agent-client 裸 fetch 无 signal，挂起会让
 *  fieldset 冻结整个 composer。超时后解冻、输入保留，用户可重试。 */
const BUILTIN_COMMAND_TIMEOUT_MS = 15_000;

/**
 * 内置命令的三态结果：
 * - handled：命令已处理（含 error 结果，由命令层自己展示）；
 * - unhandled：命令层明确不认识 → 调用方可以按普通消息继续；
 * - timeout：15s 内没有答复 → 必须终止本次发送，不能再当普通消息发出去
 *   （原请求可能稍后仍在服务端完成，fall-through 会造成「命令 + 聊天消息」双执行）。
 */
type BuiltinCommandOutcome = "handled" | "unhandled" | "timeout";
const TEXT_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const ANCHORED_MENU_GAP = 8;

export function getUpwardMenuMaxHeight(menuBottom: number, visibleTop: number, gap = ANCHORED_MENU_GAP): number {
  return Math.max(0, Math.floor(menuBottom - visibleTop - gap));
}

export function cycleListIndex(index: number, length: number, delta: number): number {
  if (length <= 0) return 0;
  return ((index + delta) % length + length) % length;
}

export function replaceLinksWithMarkdown(
  text: string,
  links: Iterable<{ label: string; href: string; occurrence: number }>,
): string | null {
  let result = "";
  let searchFrom = 0;
  let replaced = false;

  for (const { label, href, occurrence } of links) {
    if (!label || !href) continue;
    let index = 0;
    for (let match = 0; match <= occurrence; match++) {
      index = text.indexOf(label, match ? index + label.length : 0);
      if (index < 0) break;
    }
    if (index < searchFrom) continue;
    const escapedLabel = label.replace(/([\\[\]])/g, "\\$1");
    const escapedHref = href.replace(/([\\()])/g, "\\$1");
    result += `${text.slice(searchFrom, index)}[${escapedLabel}](${escapedHref})`;
    searchFrom = index + label.length;
    replaced = true;
  }

  return replaced ? result + text.slice(searchFrom) : null;
}

function getVisibleTopBoundary(element: HTMLElement): number {
  let visibleTop = window.visualViewport?.offsetTop ?? 0;

  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const overflowY = window.getComputedStyle(parent).overflowY;
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "hidden" || overflowY === "clip") {
      visibleTop = Math.max(visibleTop, parent.getBoundingClientRect().top + parent.clientTop);
    }
  }

  // The app topbar is not an ancestor of the composer, so the clip walk above
  // cannot see it: on short viewports an upward menu clamped only to the
  // viewport top opens underneath the topbar and its leading items are
  // covered (#63). Treat a horizontally-overlapping topbar as the visible top.
  visibleTop = Math.max(visibleTop, getTopbarBoundary(element));

  return visibleTop;
}

export function getTopbarBoundary(element: HTMLElement): number {
  if (typeof document === "undefined") return 0;
  const rect = element.getBoundingClientRect();
  let boundary = 0;
  for (const topbar of document.querySelectorAll<HTMLElement>(".app-topbar")) {
    const topbarRect = topbar.getBoundingClientRect();
    const overlapsHorizontally = rect.left < topbarRect.right && rect.right > topbarRect.left;
    // Only a topbar drawn above the menu can clip it; one beside (mobile
    // split layouts) or below must not shrink the menu.
    const sitsAbove = topbarRect.bottom <= rect.bottom;
    if (overlapsHorizontally && sitsAbove) {
      boundary = Math.max(boundary, topbarRect.bottom + topbar.clientTop);
    }
  }
  return boundary;
}

type ComposerTier = "normal" | "compact" | "narrow";

interface ModelOption {
  provider: string;
  providerName?: string;
  modelId: string;
  name: string;
}

const MODEL_OPTION_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function compareModelOptions(a: ModelOption, b: ModelOption): number {
  return MODEL_OPTION_COLLATOR.compare(a.name || a.modelId, b.name || b.modelId)
    || MODEL_OPTION_COLLATOR.compare(a.provider, b.provider)
    || MODEL_OPTION_COLLATOR.compare(a.modelId, b.modelId);
}

export function filterModelOptions(options: ModelOption[], query: string): ModelOption[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return options;

  return options.filter((option) => (
    `${option.name} ${option.modelId}`
      .toLocaleLowerCase()
      .includes(normalizedQuery)
  ));
}

function subscribeUpwardMenuMaxHeight(
  menu: HTMLElement,
  onChange: (height: number) => void,
): () => void {
  let frameId: number | null = null;
  const update = () => {
    frameId = null;
    onChange(getUpwardMenuMaxHeight(
      menu.getBoundingClientRect().bottom,
      getVisibleTopBoundary(menu),
    ));
  };
  const scheduleUpdate = () => {
    if (frameId !== null) cancelAnimationFrame(frameId);
    frameId = requestAnimationFrame(update);
  };

  update();
  const parent = menu.parentElement;
  const layoutContainer = parent?.parentElement;
  const anchorObserver = typeof ResizeObserver === "undefined" || !parent
    ? null
    : new ResizeObserver(scheduleUpdate);
  if (parent) anchorObserver?.observe(parent);
  if (layoutContainer) anchorObserver?.observe(layoutContainer);
  const viewport = window.visualViewport;
  viewport?.addEventListener("resize", scheduleUpdate);
  viewport?.addEventListener("scroll", scheduleUpdate);
  window.addEventListener("resize", scheduleUpdate);
  window.addEventListener("scroll", scheduleUpdate, true);

  return () => {
    anchorObserver?.disconnect();
    viewport?.removeEventListener("resize", scheduleUpdate);
    viewport?.removeEventListener("scroll", scheduleUpdate);
    window.removeEventListener("resize", scheduleUpdate);
    window.removeEventListener("scroll", scheduleUpdate, true);
    if (frameId !== null) cancelAnimationFrame(frameId);
  };
}

const THINKING_LEVELS = ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const THINKING_LEVEL_DESC_KEYS: Record<typeof THINKING_LEVELS[number], string> = {
  auto: "chat.thinkingUseDefault", off: "chat.thinkingOff", minimal: "chat.thinkingMinimal", low: "chat.thinkingLow",
  medium: "chat.thinkingMedium", high: "chat.thinkingHigh", xhigh: "chat.thinkingXhigh", max: "chat.thinkingMax",
};

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return tokens.toLocaleString();
}

type BuiltinSlashCommand = {
  name: string;
  description: string;
  source: "builtin";
  availableWhileStreaming?: boolean;
};

type SlashCommandPaletteItem = SlashCommandInfo | BuiltinSlashCommand;

type SlashCommandSource = SlashCommandPaletteItem["source"];

const BUILTIN_SLASH_COMMANDS: BuiltinSlashCommand[] = [
  { name: "compact", description: "chat.commandCompact", source: "builtin" },
  { name: "auto-compact", description: "chat.commandAutoCompact", source: "builtin" },
  { name: "reload", description: "chat.commandReload", source: "builtin" },
  { name: "name", description: "chat.commandName", source: "builtin" },
  { name: "session", description: "chat.commandSession", source: "builtin", availableWhileStreaming: true },
  { name: "copy", description: "chat.commandCopy", source: "builtin", availableWhileStreaming: true },
  { name: "clone", description: "chat.commandClone", source: "builtin" },
  // C1: a side chat forks the session while it runs (ADR 0007): a side question
  // during a long parent run is the main use, so it is offered mid-stream. The
  // fork is file-level and never touches the running agent.
  { name: "side", description: "chat.commandSide", source: "builtin", availableWhileStreaming: true },
];

function getBuiltinSlashCommand(message: string): BuiltinSlashCommand | undefined {
  const match = message.trim().match(/^\/([^\s]+)(?:\s|$)/);
  if (!match) return undefined;
  return BUILTIN_SLASH_COMMANDS.find((command) => command.name === match[1]);
}

export function canRunBuiltinSlashCommandWhileStreaming(message: string): boolean {
  return getBuiltinSlashCommand(message)?.availableWhileStreaming === true;
}

/**
 * Whether a message sent while a run streams goes to the built-in handler
 * first: a built-in that may run then, or a bare `/mcp`, which opens
 * Settings › MCP when pi's built-in MCP extension owns it (useAgentSession)
 * and is otherwise sent as before.
 */
export function offersBuiltinSlashCommandWhileStreaming(message: string): boolean {
  return canRunBuiltinSlashCommandWhileStreaming(message) || isBareMcpCommand(message);
}

export function isExactSlashCommand(message: string, command: SlashCommandPaletteItem): boolean {
  return command.source === "builtin" && message.trim() === `/${command.name}`;
}

/**
 * Whether Enter on the highlighted palette entry submits the message rather
 * than completing it to "/name ": a built-in typed in full (while a run
 * streams, only one that may run then), or a bare `/mcp` on pi's built-in
 * `/mcp`, which opens Settings › MCP at once, as it does before the command
 * list has loaded. Every other extension command still takes a second Enter.
 */
export function submitsSlashCommandOnEnter(message: string, command: SlashCommandPaletteItem, isStreaming: boolean): boolean {
  if (command.source === "builtin") {
    return isExactSlashCommand(message, command) && (!isStreaming || command.availableWhileStreaming === true);
  }
  return isBuiltinMcpCommand(command) && isBareMcpCommand(message);
}

export function canClearBuiltinCommandInput(message: string, imageCount: number, submittedMessage: string): boolean {
  return imageCount === 0 && message.trim() === submittedMessage;
}

const SLASH_SOURCES: SlashCommandSource[] = ["builtin", "extension", "prompt", "skill"];

const SLASH_SOURCE_GROUP_LABEL_KEYS: Record<SlashCommandSource, string> = {
  builtin: "chat.builtIn",
  extension: "chat.extensions",
  prompt: "chat.prompts",
  skill: "chat.skills",
};

const SLASH_SOURCE_ORDER: Record<SlashCommandSource, number> = {
  builtin: 0,
  extension: 1,
  prompt: 2,
  skill: 3,
};

function slashMatchRank(command: SlashCommandPaletteItem, query: string, t: (key: string) => string): number {
  const name = command.name.toLowerCase();
  const description = getSlashDescription(command, t).toLowerCase();
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (description.includes(query)) return 3;
  return 4;
}

function getSlashDescription(command: SlashCommandPaletteItem, t: (key: string) => string): string {
  return command.source === "builtin" ? t(command.description) : command.description ?? "";
}

// Skill slash commands are named "skill:<skillName>"; look the skill up in the
// dormancy map fetched from /api/skills. Unknown skills are treated as active.
function isDormantSkillCommand(command: SlashCommandPaletteItem, dormancy: Record<string, boolean>): boolean {
  if (command.source !== "skill" || !command.name.startsWith("skill:")) return false;
  return dormancy[command.name.slice("skill:".length)] === true;
}

export function buildSlashCommandLayout(
  commands: SlashCommandPaletteItem[],
  dormancy: Record<string, boolean>,
) {
  let index = 0;
  const groups = SLASH_SOURCES
    .map((source) => {
      const sourceCommands = commands.filter((command) => command.source === source);
      const orderedCommands = source === "skill"
        ? [
            ...sourceCommands.filter((command) => !isDormantSkillCommand(command, dormancy)),
            ...sourceCommands.filter((command) => isDormantSkillCommand(command, dormancy)),
          ]
        : sourceCommands;
      return {
        source,
        items: orderedCommands.map((command) => ({ command, index: index++ })),
      };
    })
    .filter((group) => group.items.length > 0);

  return {
    commands: groups.flatMap((group) => group.items.map(({ command }) => command)),
    groups,
  };
}

const CLIENT_IMAGE_COMPRESSION_THRESHOLD_BYTES = 1024 * 1024;
const CLIENT_MAX_IMAGE_SIDE = 1024;
const CLIENT_JPEG_QUALITY = 0.85;

export function shouldCompressImageFile(file: Pick<File, "size" | "type">): boolean {
  return file.size > CLIENT_IMAGE_COMPRESSION_THRESHOLD_BYTES && file.type !== "image/gif";
}

function readImageFile(file: Blob, mimeType: string): Promise<{ data: string; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const data = typeof reader.result === "string" ? reader.result.split(",")[1] : undefined;
      if (!data) {
        reject(new Error("Failed to read image"));
        return;
      }
      resolve({ data, mimeType });
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

export async function compressImageFile(file: File): Promise<{ data: string; mimeType: string }> {
  const original = () => readImageFile(file, file.type);
  if (!shouldCompressImageFile(file) || typeof createImageBitmap !== "function") return original();

  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) return original();

  try {
    const scale = Math.min(1, CLIENT_MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return original();
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL("image/jpeg", CLIENT_JPEG_QUALITY).split(",")[1];
    return data && data.length < Math.ceil(file.size / 3) * 4
      ? { data, mimeType: "image/jpeg" }
      : original();
  } catch {
    return original();
  } finally {
    bitmap.close();
  }
}

/** d5-9：发送 await 窗口内新增键入的恢复后缀。用户按发送后，#提及解析要打两次
 *  fetch；期间继续键入的文字落在 valueRef 里，尾部 clearInput 会把它们清掉。
 *  仅当窗口内用户只在基线尾部追加（前缀匹配）时恢复后缀——中间删改无法安全
 *  归位，保守丢弃（消息本体用的仍是发送快照，不受影响）。 */
export function pendingTypedSuffix(baseline: string, current: string): string {
  return current.length > baseline.length && current.startsWith(baseline)
    ? current.slice(baseline.length)
    : "";
}

function imageToDraftImage(image: AttachedImage): ChatDraftImage {
  return { data: image.data, mimeType: image.mimeType };
}

/** 在途图片的落点决策（d5-11/d5-10）：压缩完成时用户可能已清空、换会话或卸载。
 *  纯函数便于回归；processImageFiles 按结果执行副作用——append 追加进当前
 *  composer；draft 写回来源会话的草稿；discard 只回收 blob URL。
 *  draftKey 为 undefined（新会话暂无草稿键）与 null 同义。 */
export type ImageLanding =
  | { action: "append" }
  | { action: "draft"; draftKey: string }
  | { action: "discard" };

export function resolveImageLanding(options: {
  disposed: boolean;
  cleared: boolean;
  startedIn: string | null;
  currentDraftKey: string | null | undefined;
}): ImageLanding {
  if (options.disposed || options.cleared) return { action: "discard" };
  if (options.startedIn && options.startedIn !== options.currentDraftKey) {
    return { action: "draft", draftKey: options.startedIn };
  }
  return { action: "append" };
}

function draftImageToAttachedImage(image: ChatDraftImage): AttachedImage {
  return {
    ...image,
    previewUrl: `data:${image.mimeType};base64,${image.data}`,
  };
}

function draftImagesToAttachedImages(images: ChatDraftImage[] | undefined): AttachedImage[] {
  return (images ?? [])
    .filter(isBase64ImageWithinLimits)
    .slice(0, MAX_ATTACHED_IMAGES)
    .map(draftImageToAttachedImage);
}

export function canRestoreUserMessage(
  value: string,
  attachedImageCount: number,
  pendingImageCount: number,
): boolean {
  return !value.trim() && attachedImageCount === 0 && pendingImageCount === 0;
}

export function getUserMessageText(message: UserMessage): string {
  const raw = typeof message.content === "string"
    ? message.content
    : message.content
        .filter((block): block is TextContent => block.type === "text")
        .map((block) => block.text)
        .join("\n");
  // 编辑重发时回填的是用户原文：把 Agent Team 的包装块剥掉，否则它会跟着回到输入框、
  // 再发一次就套两层。
  return stripAgentTeamRequest(raw).content;
}

/** 这条历史消息当初是否请求了 Agent Team（编辑重发时用它决定要不要重新 armed，A5）。 */
export function userMessageRequestsAgentTeam(message: UserMessage): boolean {
  const raw = typeof message.content === "string"
    ? message.content
    : message.content
        .filter((block): block is TextContent => block.type === "text")
        .map((block) => block.text)
        .join("\n");
  return hasAgentTeamRequest(raw);
}

export function getUserMessageDraftImages(message: UserMessage): ChatDraftImage[] {
  if (typeof message.content === "string") return [];
  return message.content.flatMap((block) => {
    if (block.type !== "image") return [];

    // Support both the current nested image format and older flat pi-ai entries.
    const flat = block as unknown as { data?: unknown; mimeType?: unknown };
    const data = block.source?.type === "base64" ? block.source.data : flat.data;
    const mimeType = block.source?.type === "base64" ? block.source.media_type : flat.mimeType;
    if (typeof data !== "string" || typeof mimeType !== "string") return [];

    const image = { data, mimeType };
    return isBase64ImageWithinLimits(image) ? [image] : [];
  });
}

function revokeImagePreview(image: AttachedImage): void {
  if (image.previewUrl.startsWith("blob:")) {
    URL.revokeObjectURL(image.previewUrl);
  }
}

function QueuedMessageRow({ kind, label, text }: { kind: "steer" | "follow-up"; label: string; text: string }) {
  return (
    <div
      title={text}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "3px 10px",
        fontSize: "var(--fs-caption)",
        color: "var(--text-muted)",
        minWidth: 0,
      }}
    >
      <span
        style={{
          flexShrink: 0,
          fontSize: "var(--fs-micro)",
          fontFamily: "var(--font-mono)",
          padding: "1px 7px",
          borderRadius: 999,
          border: `1px solid ${kind === "steer" ? "color-mix(in srgb, var(--accent) 45%, transparent)" : "var(--border)"}`,
          color: kind === "steer" ? "var(--accent)" : "var(--text-dim)",
        }}
      >
        {label}
      </span>
      <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{text}</span>
    </div>
  );
}

function ModelNoticeBanner({ tone, title, body, action, onClose, dismissLabel }: { tone: "error" | "warning"; title: string; body: string; action?: ReactNode; onClose?: () => void; dismissLabel?: string }) {
  const color = tone === "error" ? "239,68,68" : "234,179,8";
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 8,
        maxHeight: 120,
        marginBottom: 8,
        padding: "7px 10px",
        overflowY: "auto",
        border: `1px solid rgba(${color},0.3)`,
        borderRadius: "var(--radius-sm)",
        background: `rgba(${color},0.07)`,
        color: `rgb(${color})`,
        fontSize: "var(--fs-micro)",
        lineHeight: 1.45,
      }}
    >
      <svg
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ flexShrink: 0, marginTop: 1 }}
        aria-hidden="true"
      >
        <path d="M10.3 2.9 1.8 17a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 2.9a2 2 0 0 0-3.4 0Z" />
        <line x1="12" y1="9" x2="12" y2="13" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontWeight: "var(--fw-semibold)" }}>{title}</div>
        <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{body}</div>
        {action}
      </div>
      {onClose && (
        <button
          type="button"
          onClick={onClose}
          aria-label={dismissLabel ?? "Dismiss"}
          title={dismissLabel}
          style={{
            flexShrink: 0,
            background: "none",
            border: "none",
            padding: "0 2px",
            cursor: "pointer",
            color: "inherit",
            opacity: 0.7,
            fontSize: "var(--fs-body)",
            lineHeight: 1,
          }}
        >
          ×
        </button>
      )}
    </div>
  );
}

/** Shown instead of the model error that a missing cwd would otherwise cause (#1061). */
export function WorkspaceUnavailableBanner({ workspace, onRecheck }: { workspace?: UnavailableWorkspaceNotice | null; onRecheck?: () => void }) {
  const { t } = useI18n();
  if (!workspace) return null;
  const checking = workspace.recheck === "checking";
  const body = workspace.availability === "missing"
    ? t("chat.workspaceMissing", { cwd: workspace.cwd })
    : workspace.availability === "not-directory"
      ? t("chat.workspaceNotDirectory", { cwd: workspace.cwd })
      : t("chat.workspaceUnreadable", { cwd: workspace.cwd });
  return (
    <div data-workspace-unavailable={workspace.availability}>
      <ModelNoticeBanner
        tone="error"
        title={t("chat.workspaceUnavailable")}
        body={body}
        action={onRecheck ? (
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={onRecheck}
            disabled={checking}
            aria-busy={checking}
            style={{
              flexShrink: 0,
              padding: "2px 8px",
              border: "var(--hairline) solid color-mix(in srgb, var(--danger) 45%, transparent)",
              borderRadius: "var(--radius-sm)",
              background: "transparent",
              color: "inherit",
              cursor: checking ? "default" : "pointer",
              opacity: checking ? 0.6 : 1,
              fontSize: "var(--fs-micro)",
              lineHeight: 1.4,
              whiteSpace: "nowrap",
            }}
          >
            {checking ? t("chat.workspaceRechecking") : t("chat.workspaceRecheck")}
          </button>
          {workspace.recheck === "unchanged" && (
            <span role="status">{t("chat.workspaceRecheckUnchanged")}</span>
          )}
          </div>
        ) : undefined}
      />
    </div>
  );
}

export function ModelErrorBanner({ error }: { error?: string | null }) {
  const { t } = useI18n();
  if (!error) return null;
  return <ModelNoticeBanner tone="error" title={t("chat.modelError")} body={error} />;
}

/** True when the selected model is known to accept image input (#584). Unknown modality info never blocks the user. */
export function modelSupportsImageInput(
  model: { provider: string; modelId: string } | null | undefined,
  modelList: { id: string; name: string; provider: string; providerName?: string; input?: string[] }[] | undefined
): boolean {
  if (!model) return true;
  const entry = modelList?.find((m) => m.provider === model.provider && m.id === model.modelId);
  if (!entry || !entry.input) return true;
  return entry.input.includes("image");
}

/** Surfaces `enabledModels` patterns that matched nothing, so a typo is visible (#307). */
export function ModelScopeWarningBanner({
  warnings,
  onDismiss,
  dismissLabel,
  onOpenModelsConfig,
}: {
  warnings?: ModelScopeWarning[];
  onDismiss?: () => void;
  dismissLabel?: string;
  onOpenModelsConfig?: () => void;
}) {
  const { t } = useI18n();
  if (!warnings || warnings.length === 0) return null;
  const mentionsUnauthenticated = warnings.some(
    (warning) => warning.code === "unauthenticated-provider" && (warning.unauthenticatedProviders?.length ?? 0) > 0,
  );
  const body = warnings.map((warning) => {
    if (warning.code === "unauthenticated-provider" && (warning.unauthenticatedProviders?.length ?? 0) > 0) {
      return t("chat.modelScopeUnauthenticated", {
        pattern: warning.pattern,
        providers: (warning.unauthenticatedProviders ?? []).join(", "),
      });
    }
    return warning.message;
  }).join("\n");
  return (
    <ModelNoticeBanner
      tone="warning"
      title={warnings.length > 1 ? t("chat.modelScopeWarnings") : t("chat.modelScopeWarning")}
      body={body}
      action={mentionsUnauthenticated && onOpenModelsConfig ? (
        <button
          type="button"
          onClick={onOpenModelsConfig}
          style={{
            flexShrink: 0,
            padding: "2px 8px",
            border: `1px solid rgba(234,179,8,0.45)`,
            borderRadius: "var(--radius-sm)",
            background: "transparent",
            color: "inherit",
            cursor: "pointer",
            fontSize: "var(--fs-micro)",
            lineHeight: 1.4,
            whiteSpace: "nowrap",
          }}
        >
          {t("chat.modelScopeConfigure")}
        </button>
      ) : undefined}
      onClose={onDismiss}
      dismissLabel={dismissLabel}
    />
  );
}

// Memoized: its props hold still while a reply streams or a tool runs, and the
// chat around it re-renders through both.
export const ChatInput = memo(forwardRef<ChatInputHandle, Props>(function ChatInput({
  onClearDraft, onSend, onAttachFiles, onAbort, onSteer, onSideChat, onFollowUp, isStreaming, model, isAutoModelSelection, modelNames, modelList, modelError, workspaceUnavailable, onRecheckWorkspace, modelScopeWarnings, onDismissModelScopeWarnings, onOpenModelsConfig, onModelChange, modelSwitching,
  defaultModel, onSetDefaultModel,
  onCompact, onAbortCompaction, isCompacting, compactError, compactNotice, compactResult, summarizationRetry, toolPreset, onToolPresetChange,
  // A stable store reference (never a per-render value): the composer is memoized and
  // its props are meant to hold still while a reply streams. The rate readout
  // subscribes on its own and re-renders only itself.
  streamingStore,
  thinkingLevel, isAutoThinkingSelection = false, onThinkingLevelChange, availableThinkingLevels, thinkingLevelMap,
  savedDefaultThinkingLevel, onSetDefaultThinkingLevel,
  retryInfo, onAbortRetry, routedModel, branchSummaryPending = false, onAbortBranchSummary, automation, onSetAutomation, queuedMessages, onQueuedMessageAction, inputHistory = [], onPromptSubmitted, onRecallQueue,
  slashCommands, slashCommandsLoading, onLoadSlashCommands,
  extensionUiOpen = false, extensionUiWaiting = false,
  onBuiltinCommand,
  onAudioUnlock,
  onPromptWithStreamingBehavior,
  draftKey,
  agentTeamScope,
  cwd,
  chatOnly = false,
  memberSession = false,
  onOpenSettings,
  chatAccess = null,
  onToggleChatUnlocked,
  projectPath,
  onSelectProject,
  projectOptions = [],
  onProjectChange,
  autoFocus = false,
  contextUsage,
  sessionStats,
  onSessionStatsPanelOpen,
  compactionLimits,
  compact = false,
  sessionId = null,
}: Props, ref) {
  const { t } = useI18n();
  const { fontSize } = useChatAppearance();
  const isMobile = useIsMobile();
  const composerRef = useRef<HTMLDivElement | null>(null);
  const [composerTier, setComposerTier] = useState<ComposerTier>(() => (isMobile ? "narrow" : "normal"));

  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;

    const updateTier = (width: number) => {
      let nextTier: ComposerTier = "normal";
      if (isMobile || width < 400) {
        nextTier = "narrow";
      } else if (width < 560) {
        nextTier = "compact";
      }
      setComposerTier((prev) => (prev === nextTier ? prev : nextTier));
    };

    updateTier(el.offsetWidth);

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = entry.contentRect?.width ?? el.offsetWidth;
        updateTier(width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [isMobile]);

  const isNarrow = composerTier === "narrow";
  const isCompact = composerTier === "compact" || isNarrow;

  const enterSendMode = useEnterSendMode();
  // ── Agent Team：A1 把原来的一个布尔拆成「全局可用性」+「单条 armed」两态 ──
  // 全局可用性（默认开、落 localStorage）：决定要不要在 composer 显示团队开关。
  const teamEnabled = useAgentTeamsEnabled();
  // 单条 armed（默认关、不落盘、**按会话分别记忆**）：勾「下一条消息用团队」。
  // 归属键优先用 `agentTeamScope`（新建会话是 `new:<cwd>`，跨「点新建」保持）；没有时退回
  // 草稿键（引用浮层里的紧凑 composer 等）。
  const teamScope = agentTeamScope ?? draftKey;
  const armed = useAgentTeamsArmed(teamScope);
  // 极简档（A7）：开启时隐藏开关并强制复位 armed。
  const leanMode = useLeanModeEnabled();
  // 可用性（A7 + cc-haha 对齐）：成员会话 / 极简档**整行隐藏**（前者不可能再起团队，
  // 后者是刻意收敛能力的档）；chat-only 与「全局关掉」都**显示但置灰**，点击跳设置。
  // 全局关掉时保留这一行是照 cc-haha：capabilityMenuModel 里那行仍渲染、不带开关，
  // 点了去 Settings › General —— 不做成「整行消失」这种能力静默消失的形态。
  const teamUnavailableReason: AgentTeamUnavailableReason | undefined =
    memberSession ? "memberSession"
      : leanMode ? "lean"
        : !teamEnabled ? "disabled"
          : chatOnly ? "chatOnly"
            : undefined;
  const showTeamToggle = !memberSession && !leanMode;
  // /goal 快捷按钮与团队开关同一可见口径：成员会话不立目标、Lean 模式整行收起。
  const goalShortcutVisible = !memberSession && !leanMode;
  // 「新建目标」弹窗（条件 + 按计划重复）。确认后只产出一条 `/goal …` 文本走 composer。
  const [goalDialogOpen, setGoalDialogOpen] = useState(false);
  const teamAvailable = teamUnavailableReason === undefined;
  const showTeamChip = teamEnabled && armed && teamAvailable;
  // 一次性成本确认（A6）：首次勾起时弹一次；「不再提醒」由 lib/agent-teams-notice 记住。
  const [teamCostDialogOpen, setTeamCostDialogOpen] = useState(false);
  // 一次性发现引导（A9）：挂载后才读（shouldShowAgentTeamGuide 在服务端无 window 时返回
  // true，渲染期读会水合不一致）。看过 / 拒绝过后永久不再出现。
  const [showTeamGuide, setShowTeamGuide] = useState(false);
  useEffect(() => {
    setShowTeamGuide(shouldShowAgentTeamGuide());
  }, []);
  const handleTeamToggle = useCallback(() => {
    if (armed) {
      disarmAgentTeam(teamScope);
      return;
    }
    if (shouldShowAgentTeamCostNotice()) {
      setTeamCostDialogOpen(true);
      return;
    }
    armAgentTeam(teamScope);
  }, [armed, teamScope]);
  // 极简档强制复位：进入 lean、或 lean 下残留的 armed，都清掉（A7）。
  useEffect(() => {
    if (leanMode && armed) disarmAgentTeam(teamScope);
  }, [leanMode, armed, teamScope]);
  // 包装条件是「全局可用 ∧ 本条 armed」。变量名沿用 agentTeamsEnabled，是为了不破坏
  // components/ChatInput.test.mjs 对 handleSend 闭包的注入契约（它按这个名字喂值）；
  // 它的值现在已经是「这一条消息是否带团队」，不再是旧的「全局开关」。
  const agentTeamsEnabled = teamEnabled && armed;
  const [value, setValue] = useState(() => (draftKey ? getDraft(draftKey)?.value ?? "" : ""));
  const promptOptimize = usePromptOptimize({
    sessionId,
    disabled: !sessionId || isStreaming || Boolean(workspaceUnavailable),
    getDraft: () => ({ text: value }),
    applyDraft: (text: string) => setValue(text),
  });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [automationDropdownOpen, setAutomationDropdownOpen] = useState(false);
  const [toolDropdownOpen, setToolDropdownOpen] = useState(false);
  const [thinkingDropdownOpen, setThinkingDropdownOpen] = useState(false);
  const [controlsMenuOpen, setControlsMenuOpen] = useState(false);
  const [projectDropdownOpen, setProjectDropdownOpen] = useState(false);
  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>(() => (
    draftKey ? draftImagesToAttachedImages(getDraft(draftKey)?.images) : []
  ));
  const [attachedFiles, setAttachedFiles] = useState<ChatTextAttachment[]>(() => (
    draftKey ? getDraft(draftKey)?.files ?? [] : []
  ));
  const [pasteNotice, setPasteNotice] = useState<{ draftKey: string | undefined; message: string } | null>(null);
  const [imageAttachmentNotice, setImageAttachmentNotice] = useState<{ draftKey: string | undefined; message: string } | null>(null);
  const [previewFileId, setPreviewFileId] = useState<string | null>(null);
  const attachedFilesRef = useRef(attachedFiles);
  attachedFilesRef.current = attachedFiles;
  const projectLabel = getProjectLabel(projectPath, projectOptions);
  const trimmedValue = value.trimStart();
  const bashMode = !chatOnly && attachedImages.length === 0 && attachedFiles.length === 0 && trimmedValue.startsWith("!");
  const bashExcluded = bashMode && trimmedValue.startsWith("!!");
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const [slashMenuMaxHeight, setSlashMenuMaxHeight] = useState<number | null>(null);
  const [atQuery, setAtQuery] = useState<AtQueryMatch | null>(null);
  const [atMenuOpen, setAtMenuOpen] = useState(false);
  const [atMenuMaxHeight, setAtMenuMaxHeight] = useState<number | null>(null);
  const [atActiveIndex, setAtActiveIndex] = useState(0);
  const [imageWarningDismissed, setImageWarningDismissed] = useState(false);
  const [builtinCommandPending, setBuiltinCommandPending] = useState(false);
  const builtinCommandPendingRef = useRef(false);
  // 内置命令 15s 超时：本次发送被终止（输入保留），用一条常驻提示引导重试。
  const [builtinCommandTimeout, setBuiltinCommandTimeout] = useState(false);
  const [fileIndex, setFileIndex] = useState<{ cwd: string; entries: FileIndexEntry[]; truncated: boolean } | null>(null);
  const [fileIndexLoading, setFileIndexLoading] = useState(false);
  const [atServerResult, setAtServerResult] = useState<{ cwd: string; query: string; matches: FileIndexEntry[] } | null>(null);
  const [skillDormancyState, setSkillDormancyState] = useState<{
    cwd: string;
    values: Record<string, boolean>;
  } | null>(null);
  const skillDormancy = cwd && skillDormancyState?.cwd === cwd
    ? skillDormancyState.values
    : {};

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const projectDropdownRef = useRef<HTMLDivElement>(null);
  const toolDropdownRef = useRef<HTMLDivElement>(null);
  const thinkingDropdownRef = useRef<HTMLDivElement>(null);
  const automationDropdownRef = useRef<HTMLDivElement>(null);
  const controlsMenuRef = useRef<HTMLDivElement>(null);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const slashCommandsRequestedRef = useRef(false);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const slashItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const atMenuRef = useRef<HTMLDivElement>(null);
  const atItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const fileIndexMetaRef = useRef<{ cwd: string; fetchedAt: number } | null>(null);
  // ISSUE-5：↑/↓ 历史导航索引。0 = 当前草稿位；N ≥ 1 = 正在浏览 inputHistory[N-1]。
  // 对齐 cc-haha useComposerPromptHistory 的 historyIndexRef 语义。
  const historyIndexRef = useRef(0);
  // 第一次按 ↑ 时快照的原始草稿；↓ 越过最新一条时恢复。清空/会话切换时清空。
  const historyDraftRef = useRef<{ text: string; images: AttachedImage[]; files: ChatTextAttachment[] } | null>(null);
  const fileIndexFetchingRef = useRef<string | null>(null);
  const draftKeyRef = useRef(draftKey);
  const valueRef = useRef(value);
  const attachedImagesRef = useRef(attachedImages);
  const pendingImageCountRef = useRef(0);
  // Explicit clearing invalidates attachment reads already in flight, so a late
  // image conversion/Word import cannot repopulate the cleared draft.
  const attachmentClearVersionRef = useRef(0);
  // d5-11/d5-10：压缩在途时组件可能已卸载（切走后父级卸载、compact 重挂）——
  // 卸载后落地的图片只能回收 blob URL，setState 都是空操作。
  const composerDisposedRef = useRef(false);
  const {
    hashQuery, setHashQuery, hashMenuOpen, setHashMenuOpen, hashActiveIndex, setHashActiveIndex,
    hashMatches, hashItemRefs, sessionIndex, sessionMentionTargetsRef, updateHashQuery, applyHashCompletion,
  } = useSessionMentionPalette({ cwd: chatOnly ? null : cwd, value, setValue, setAtQuery, textareaRef });
  useEffect(() => {
    if (!chatOnly) return;
    setAtQuery(null);
    setAtMenuOpen(false);
    setHashQuery(null);
    setHashMenuOpen(false);
  }, [chatOnly, setHashMenuOpen, setHashQuery]);
  valueRef.current = value;
  attachedImagesRef.current = attachedImages;

  useImperativeHandle(ref, () => ({
    setText(text: string) {
      // An extension's setEditorText(): pi's editor setText() replaces the draft (empty clears it).
      // The DOM moves at once, not at the next render: a paste right after reads it.
      const ta = textareaRef.current;
      valueRef.current = text;
      if (ta) {
        ta.value = text;
        ta.setSelectionRange(text.length, text.length);
      }
      setValue(text);
      setAtQuery(null);
      setHashQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    pasteText(text: string) {
      // An extension's pasteToEditor(): text at the caret, as pi's TUI pastes it. An empty
      // paste inserts nothing; over a selection it would delete it.
      if (!text) return;
      const ta = textareaRef.current;
      if (!ta) {
        setValue((v) => v + text);
        return;
      }
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      const next = ta.value.slice(0, start) + text + ta.value.slice(end);
      const pos = start + text.length;
      // Into the DOM at once: two pastes in a row arrive before React renders the first.
      valueRef.current = next;
      ta.value = next;
      ta.setSelectionRange(pos, pos);
      setValue(next);
      setAtQuery(null);
      setHashQuery(null);
      requestAnimationFrame(() => {
        ta.focus();
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    insertIfEmpty(text: string) {
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      if (current.trim()) return;
      valueRef.current = text;
      setValue(text);
      setAtQuery(null);
      setHashQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    replaceMessage(message: UserMessage) {
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      if (!canRestoreUserMessage(current, attachedImagesRef.current.length + attachedFilesRef.current.length, pendingImageCountRef.current)) return false;

      // The message's attached files come back as attachments, not as markup in the text.
      const split = splitMessageForComposer(getUserMessageText(message));
      const restoredText = split.text;
      const restoredImages = draftImagesToAttachedImages(getUserMessageDraftImages(message));
      // A5：编辑一条当初请求了团队的消息时，自动 arm 这条（重发会重新套团队块）；composer
      // 上的 chip 就是它的可见形态，点 ✕ 撤销（= 这次重发不套团队块）。不弹成本确认——
      // 用户已在编辑团队消息，不需要再被告知一次。
      if (userMessageRequestsAgentTeam(message)) armAgentTeam(draftKeyRef.current);
      valueRef.current = restoredText;
      attachedImagesRef.current = restoredImages;
      attachedFilesRef.current = split.files;
      setAttachedFiles(split.files);
      setValue(restoredText);
      setAtQuery(null);
      setHashQuery(null);
      setAttachedImages((prev) => {
        prev.forEach(revokeImagePreview);
        return restoredImages;
      });
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
      return true;
    },
    prependText(text: string) {
      if (!text.trim()) return;
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      // Mirrors the TUI's queue restore: queued text first, then whatever
      // the user already typed, separated by a blank line.
      const combined = [text, current].filter((t) => t.trim()).join("\n\n");
      valueRef.current = combined;
      setValue(combined);
      setAtQuery(null);
      setHashQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        ta.setSelectionRange(combined.length, combined.length);
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    rekeyDraft(previousKey: string, nextKey: string) {
      if (previousKey === nextKey) return;
      if (draftKeyRef.current !== previousKey) {
        rekeyStoredDraft(previousKey, nextKey);
        return;
      }

      const currentDraft = {
        value: valueRef.current,
        images: attachedImagesRef.current.map(imageToDraftImage),
        files: attachedFilesRef.current,
      };
      const moved = rekeyStoredDraft(previousKey, nextKey, currentDraft) ?? { value: "", images: [] };
      const unchanged = moved.value === currentDraft.value
        && (moved.files?.length ?? 0) === currentDraft.files.length
        && moved.images.length === currentDraft.images.length
        && moved.images.every((image, index) => (
          image.data === currentDraft.images[index]?.data
          && image.mimeType === currentDraft.images[index]?.mimeType
        ));
      draftKeyRef.current = nextKey;
      if (unchanged) return;

      const movedImages = draftImagesToAttachedImages(moved.images);
      valueRef.current = moved.value;
      attachedImagesRef.current = movedImages;
      attachedFilesRef.current = moved.files ?? [];
      setAttachedFiles(attachedFilesRef.current);
      setValue(moved.value);
      setAttachedImages((current) => {
        current.forEach(revokeImagePreview);
        return movedImages;
      });
      setAtQuery(null);
    },
    restoreSubmission(text: string, images?: ChatDraftImage[], targetDraftKey?: string) {
      // A queued or rejected message carries its files as markup; they return as attachments.
      const { text: typedText, files: submittedFiles } = splitMessageForComposer(text);
      if (!typedText.trim() && !images?.length && !submittedFiles.length) return;

      // clearInput is queued before the submission handler runs. Compose with
      // that queued state so a fast rejection cannot observe stale DOM text and
      // then get overwritten by the clear.
      const currentDraftKey = draftKeyRef.current;
      const destinationDraftKey = targetDraftKey ?? currentDraftKey;
      const targetsCurrentComposer = destinationDraftKey === currentDraftKey;
      const storedDraft = !targetsCurrentComposer && destinationDraftKey
        ? getDraft(destinationDraftKey)
        : null;
      const restoredDraft = mergeRestoredSubmissionDraft(
        typedText,
        images,
        targetsCurrentComposer ? valueRef.current : (storedDraft?.value ?? ""),
        targetsCurrentComposer
          ? attachedImagesRef.current.map(imageToDraftImage)
          : (storedDraft?.images ?? []),
        submittedFiles,
        targetsCurrentComposer ? attachedFilesRef.current : storedDraft?.files,
      );
      // The first optimistic message switches ChatWindow out of its empty-state
      // layout and remounts this component. Persist synchronously so recovery is
      // not lost if this instance is the one being unmounted.
      if (destinationDraftKey) setDraft(destinationDraftKey, restoredDraft);
      if (!targetsCurrentComposer) return;
      const restoredImages = images?.length
        ? [
            ...draftImagesToAttachedImages(images).slice(
              0,
              Math.max(0, MAX_ATTACHED_IMAGES - attachedImagesRef.current.length),
            ),
            ...attachedImagesRef.current,
          ].slice(0, MAX_ATTACHED_IMAGES)
        : attachedImagesRef.current;
      // Session promotion can rekey this composer before React flushes the
      // functional updates below, so update the imperative snapshot first.
      valueRef.current = restoredDraft.value;
      attachedImagesRef.current = restoredImages;
      attachedFilesRef.current = restoredDraft.files ?? [];
      setAttachedFiles(attachedFilesRef.current);
      setValue((current) => {
        const restored = mergeRestoredSubmissionText(typedText, current);
        valueRef.current = restored;
        return restored;
      });
      setAtQuery(null);
      if (images?.length) {
        setAttachedImages((current) => {
          const available = Math.max(0, MAX_ATTACHED_IMAGES - current.length);
          const restored = draftImagesToAttachedImages(images)
            .slice(0, available);
          const next = restored.length > 0 ? [...restored, ...current] : current;
          attachedImagesRef.current = next;
          return next;
        });
      }
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (!ta) return;
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    insertQuote(text: string) {
      const ta = textareaRef.current;
      if (!ta) {
        setValue((v) => v + quoteSeparator(v) + text);
        return;
      }
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      const sep = quoteSeparator(ta.value.slice(0, start));
      const after = ta.value.slice(end);
      const newVal = ta.value.slice(0, start) + sep + text + after;
      valueRef.current = newVal;
      setValue(newVal);
      setAtQuery(null);
      setHashQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        const pos = start + sep.length + text.length;
        ta.setSelectionRange(pos, pos);
        ta.focus();
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    insertText(text: string) {
      const ta = textareaRef.current;
      if (!ta) {
        setValue((v) => v + (v ? " " : "") + text);
        return;
      }
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      const before = ta.value.slice(0, start);
      const after = ta.value.slice(end);
      const sep = before.length > 0 && !before.endsWith(" ") ? " " : "";
      const newVal = before + sep + text + after;
      valueRef.current = newVal;
      setValue(newVal);
      setAtQuery(null);
      setHashQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        const pos = start + sep.length + text.length;
        ta.setSelectionRange(pos, pos);
        ta.focus();
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    addImages(files: File[]) {
      processImageFiles(files);
    },
    getAttachmentCount() {
      return attachedImagesRef.current.length + attachedFilesRef.current.length;
    },
    async addTextFiles(files: File[]) {
      // Reading a Word file asks the server, so the user may have moved to another chat by
      // the time it answers: the files belong to the chat they were attached in.
      const startedIn = draftKeyRef.current;
      const clearVersion = attachmentClearVersionRef.current;
      const { accepted, rejected } = await readChatTextAttachments(files, attachedFilesRef.current, extractDocxText);
      if (clearVersion !== attachmentClearVersionRef.current) return rejected;
      if (accepted.length > 0) {
        if (draftKeyRef.current === startedIn) {
          const next = [...attachedFilesRef.current, ...accepted];
          attachedFilesRef.current = next;
          setAttachedFiles(next);
        } else if (startedIn) {
          const stored = getDraft(startedIn) ?? { value: "", images: [] };
          setDraft(startedIn, { ...stored, files: [...(stored.files ?? []), ...accepted] });
        }
      }
      return rejected;
    },
    focus() {
      textareaRef.current?.focus();
    },
  }));

  // Activate the composer so New task / remounted chats are immediately typable
  // without an extra click. Defer past the click that opened the page (⌘N /
  // sidebar button) which would otherwise steal focus back.
  useEffect(() => {
    if (!autoFocus || isMobile) return;
    const id = window.setTimeout(() => {
      textareaRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(id);
  }, [autoFocus, isMobile, draftKey]);

  const appendAttachedImages = useCallback((newImages: AttachedImage[]) => {
    setAttachedImages((prev) => {
      const accepted = newImages.slice(0, Math.max(0, MAX_ATTACHED_IMAGES - prev.length));
      newImages.slice(accepted.length).forEach(revokeImagePreview);
      return [...prev, ...accepted];
    });
  }, []);

  const processImageFiles = useCallback(async (files: File[]) => {
    if (compact) return;
    const remaining = Math.max(
      0,
      MAX_ATTACHED_IMAGES - attachedImagesRef.current.length - pendingImageCountRef.current,
    );
    const eligible = files.filter((f) => f.type.startsWith("image/") && f.size > 0 && f.size <= MAX_ATTACHED_IMAGE_BYTES);
    const imageFiles = eligible.slice(0, remaining);
    const skipped = files.length - imageFiles.length;
    // 与 addTextFiles 同规（d5-11）：图片属于它们被粘贴时的那个会话。
    const startedIn: string | null = draftKeyRef.current ?? null;
    const clearVersion = attachmentClearVersionRef.current;
    const reportSkipped = (count: number) => {
      if (composerDisposedRef.current || clearVersion !== attachmentClearVersionRef.current
        || startedIn !== (draftKeyRef.current ?? null)) return;
      setImageAttachmentNotice(count > 0 ? {
        draftKey: draftKeyRef.current,
        message: t("chat.imageAttachSkipped", {
          count,
          maxImages: MAX_ATTACHED_IMAGES,
          maxSize: formatAttachmentSize(MAX_ATTACHED_IMAGE_BYTES),
        }),
      } : null);
    };
    if (!imageFiles.length) {
      reportSkipped(skipped);
      return;
    }
    pendingImageCountRef.current += imageFiles.length;
    try {
      // Read/compress files independently: one broken image must not lose the
      // others (Promise.all would fail the whole batch and leak the blob
      // preview URLs already created for the files that did read).
      const newImages = (await Promise.all(
        imageFiles.map(async (file) => {
          const previewUrl = URL.createObjectURL(file);
          try {
            return { ...await compressImageFile(file), previewUrl };
          } catch {
            URL.revokeObjectURL(previewUrl);
            return null;
          }
        })
      )).filter((image): image is AttachedImage => image !== null);
      reportSkipped(skipped + imageFiles.length - newImages.length);
      if (!newImages.length) return;
      const landing = resolveImageLanding({
        disposed: composerDisposedRef.current,
        cleared: clearVersion !== attachmentClearVersionRef.current,
        startedIn,
        currentDraftKey: draftKeyRef.current,
      });
      if (landing.action === "append") {
        appendAttachedImages(newImages);
        return;
      }
      // discard（已清空/已卸载）与 draft（跨会话写回）都不把本挂载的 blob URL 留在
      // 界面上：草稿只存 base64，回到该会话时经 draftImagesToAttachedImages 重建。
      newImages.forEach(revokeImagePreview);
      if (landing.action === "draft") {
        const stored = getDraft(landing.draftKey) ?? { value: "", images: [] };
        setDraft(landing.draftKey, {
          ...stored,
          images: [...(stored.images ?? []), ...newImages.map(imageToDraftImage)],
        });
      }
    } finally {
      pendingImageCountRef.current -= imageFiles.length;
    }
  }, [appendAttachedImages, compact, t]);

  const removeImage = useCallback((index: number) => {
    setAttachedImages((prev) => {
      const next = [...prev];
      const [removed] = next.splice(index, 1);
      if (removed) revokeImagePreview(removed);
      attachedImagesRef.current = next;
      return next;
    });
  }, []);

  const clearImages = useCallback(() => {
    attachedImagesRef.current = [];
    setAttachedImages((prev) => {
      prev.forEach(revokeImagePreview);
      return [];
    });
  }, []);

  const clearAttachedFiles = useCallback(() => {
    attachedFilesRef.current = [];
    setAttachedFiles([]);
    setPasteNotice(null);
    setImageAttachmentNotice(null);
    setPreviewFileId(null);
  }, []);

  const removeAttachedFile = useCallback((id: string) => {
    const next = attachedFilesRef.current.filter((file) => file.id !== id);
    attachedFilesRef.current = next;
    setAttachedFiles(next);
  }, []);

  const clearInput = useCallback(() => {
    // d5-10：发送/清空都视为一次清空——在途压缩完成时不再把图片追加进已清空的
    // composer（并经草稿 effect 复活）。手动清空按钮的 bump 在此之上，幂等。
    attachmentClearVersionRef.current += 1;
    valueRef.current = "";
    setValue("");
    setAtQuery(null);
    setHashQuery(null);
    // ISSUE-5：清空即退出历史导航，丢弃草稿快照（已清空，无需恢复）。
    historyIndexRef.current = 0;
    historyDraftRef.current = null;
    if (draftKey) clearDraft(draftKey);
    if (draftKeyRef.current && draftKeyRef.current !== draftKey) clearDraft(draftKeyRef.current);
    clearImages();
    clearAttachedFiles();
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  }, [clearAttachedFiles, clearImages, draftKey, setHashQuery]);

  useEffect(() => {
    if (!draftKey || draftKeyRef.current !== draftKey) return;
    // ISSUE-5：历史导航中 value 是历史条目而非用户草稿，勿污染草稿存储；
    // 恢复草稿/退出导航后再写。
    if (historyIndexRef.current > 0) return;
    setDraft(draftKey, {
      value,
      images: attachedImages.map(imageToDraftImage),
      files: attachedFiles,
    });
  }, [attachedFiles, attachedImages, draftKey, value]);

  useEffect(() => {
    const previousDraftKey = draftKeyRef.current;
    if (previousDraftKey === draftKey) return;

    if (previousDraftKey) {
      setDraft(previousDraftKey, {
        value: valueRef.current,
        images: attachedImagesRef.current.map(imageToDraftImage),
        files: attachedFilesRef.current,
      });
    }

    const draft = draftKey ? getDraft(draftKey) : null;
    draftKeyRef.current = draftKey;
    const nextValue = draft?.value ?? "";
    const nextImages = draftImagesToAttachedImages(draft?.images);
    const nextFiles = draft?.files ?? [];
    valueRef.current = nextValue;
    attachedImagesRef.current = nextImages;
    attachedFilesRef.current = nextFiles;
    setAttachedFiles(nextFiles);
    setImageAttachmentNotice(null);
    setPreviewFileId(null);
    setValue(nextValue);
    setAtQuery(null);
    setHashQuery(null);
    // ISSUE-5：会话切换即退出历史导航，清空草稿快照与索引。
    historyIndexRef.current = 0;
    historyDraftRef.current = null;
    setAttachedImages((prev) => {
      prev.forEach(revokeImagePreview);
      return nextImages;
    });
  }, [draftKey, setHashQuery]);

  const resizeTextarea = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    if (ta.value) ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
  }, []);

  useLayoutEffect(resizeTextarea, [value, fontSize, resizeTextarea]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    let previousWidth = -1;
    const observer = new ResizeObserver(([entry]) => {
      // Height updates also notify the observer; only remeasure on width changes.
      if (entry.contentRect.width === previousWidth) return;
      previousWidth = entry.contentRect.width;
      resizeTextarea();
    });
    observer.observe(ta);
    return () => observer.disconnect();
  }, [resizeTextarea]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    // Shift+Enter on desktop, Enter on mobile keyboards: every newline the
    // textarea inserts arrives here, while IME confirmations and sends do not.
    const continueList = (event: InputEvent) => {
      if (event.inputType !== "insertLineBreak" || event.isComposing) return;
      const edit = getMarkdownListContinuation(ta.value, ta.selectionStart, ta.selectionEnd);
      if (!edit) return;
      event.preventDefault();
      ta.setSelectionRange(edit.start, edit.end);
      // insertText keeps the edit on the native undo stack and fires the input
      // event that updates the controlled value.
      document.execCommand(edit.text ? "insertText" : "delete", false, edit.text);
    };
    ta.addEventListener("beforeinput", continueList);
    return () => ta.removeEventListener("beforeinput", continueList);
  }, []);

  useEffect(() => {
    composerDisposedRef.current = false;
    return () => {
      composerDisposedRef.current = true;
      attachedImagesRef.current.forEach(revokeImagePreview);
    };
  }, []);

  const runBuiltinCommand = useCallback(async (msg: string): Promise<BuiltinCommandOutcome> => {
    if (attachedImages.length || attachedFilesRef.current.length || !msg.startsWith("/") || !onBuiltinCommand) return "unhandled";
    if (builtinCommandPendingRef.current) return "handled";
    builtinCommandPendingRef.current = true;
    setBuiltinCommandPending(true);
    try {
      // d5-19：onBuiltinCommand 底层是 agent-client 的裸 fetch（无 signal）——挂起时
      // fieldset 全 composer 冻结且 Esc 不可达。15s 上限兜底：超时单列一态（不是
      // 「未处理」），pending 在 finally 复位解冻，输入保留（不 clearInput），用户可重试。
      // 超时若按未处理 fall-through，/命令 会被当普通消息发给模型并清空输入，
      // 而原请求仍可能在服务端完成 → 命令与聊天消息双执行。
      const timedOut = Symbol("builtin-command-timeout");
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        onBuiltinCommand(msg),
        new Promise<typeof timedOut>((resolve) => {
          // 命令先回来就立刻清掉计时器：它本来只会 resolve 一个已 settle 的
          // race，无害但白挂 15 秒事件循环（快命令连发会堆积）。
          timeoutId = setTimeout(() => resolve(timedOut), BUILTIN_COMMAND_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timeoutId);
      if (result === timedOut) return "timeout";
      if (!result || !result.handled) return "unhandled";
      if (!result.error && canClearBuiltinCommandInput(valueRef.current, attachedImagesRef.current.length, msg)) clearInput();
      return "handled";
    } finally {
      builtinCommandPendingRef.current = false;
      setBuiltinCommandPending(false);
    }
  }, [attachedImages.length, clearInput, onBuiltinCommand]);

  // 单飞闸门（上游 c9867eae 移植）：#提及解析/引用展开要 await 网络。同一时刻只允许一次
  // 提交在途，发送/插话/追问共用同一把闸；老请求（代次失效、草稿切走、被清空）完成时
  // 既不能发送，也不能清掉期间产生的新草稿。
  const submissionPendingRef = useRef(false);
  const submissionGenerationRef = useRef(0);
  useEffect(() => () => {
    submissionGenerationRef.current += 1;
    submissionPendingRef.current = false;
  }, [draftKey]);

  // 只做闸门 + 解析 + 陈旧校验，然后把「已解析、已定序的附件快照」交给 submit。
  // 清空与窗口增量恢复按本仓既有语义（d5-9/d5-10）留在调用方的 submit 里完成。
  const submitResolvedMessage = useCallback(async (
    msg: string,
    images: AttachedImage[],
    submit: (resolvedMessage: string, images: AttachedImage[] | undefined) => void,
  ) => {
    if (submissionPendingRef.current || draftKeyRef.current !== draftKey) return;
    submissionPendingRef.current = true;
    const generation = submissionGenerationRef.current;
    const clearVersion = attachmentClearVersionRef.current;
    const files = attachedFilesRef.current;
    const targets = new Map(sessionMentionTargetsRef.current);
    try {
      const resolved = await resolveSessionReferences(msg, targets);
      if (generation !== submissionGenerationRef.current
        || draftKeyRef.current !== draftKey
        || clearVersion !== attachmentClearVersionRef.current) return;
      submit(composeMessageWithAttachedFiles(resolved, files), images.length ? images : undefined);
    } finally {
      if (generation === submissionGenerationRef.current) submissionPendingRef.current = false;
    }
  }, [draftKey, sessionMentionTargetsRef]);

  const handleSend = useCallback(async () => {
    const msg = value.trim();
    // d5-9：发送基线快照——await 窗口（#提及解析）内新增键入靠它找回。
    const sendBaseline = valueRef.current;
    // d5-10：读 ref 而不是渲染闭包——按下发送时以「已落地」的附件为准，
    // 不用在依赖里追 attachedImages（闭包快照会漏掉刚落地的图）。
    if (!msg && !attachedImagesRef.current.length && !attachedFilesRef.current.length) return;
    onAudioUnlock?.();
    // 每次新的发送先收起上一次「命令超时」提示。
    setBuiltinCommandTimeout(false);
    const builtinAllowed = !isStreaming || offersBuiltinSlashCommandWhileStreaming(msg);
    if (builtinAllowed) {
      const builtinOutcome = await runBuiltinCommand(msg);
      if (builtinOutcome === "handled") return;
      // 超时：终止本次发送——不清输入、也不把 /命令 当普通消息发出去（否则会双执行），
      // 只提示用户重试。
      if (builtinOutcome === "timeout") {
        setBuiltinCommandTimeout(true);
        return;
      }
    }
    if (isStreaming) return;
    // A run cannot start in a cwd that is gone; keep the draft until it is back or another project is picked.
    if (workspaceUnavailable) return;
    // 附件按「已落地」的 ref 在提交那一刻定序（d5-10）：resolve 完成前新加的图/文件不算这一次。
    await submitResolvedMessage(msg, attachedImagesRef.current, (resolvedMessage, images) => {
      // Agent Team armed（默认开，一次性）：团队指令只对模型可见，落盘的消息体因此带着包装块，
      // 界面渲染时用 stripAgentTeamRequest 剥掉（见 lib/agent-team-request.ts）。
      const messageForModel = agentTeamsEnabled ? withAgentTeamRequest(resolvedMessage) : resolvedMessage;
      onSend(messageForModel, images);
      // ISSUE-11：提交即记一条跨会话 prompt 历史（用户输入的展示文本，未解析提及）。
      if (msg) onPromptSubmitted?.(msg);
      // 发出去即复位（对齐 cc-haha 发送调用之后的 `disarmAgentTeam()`）：团队只作用于这一条，
      // 后续闲聊不再累积建团指令。命令类消息不被包装，也就不消耗这次勾选。
      if (shouldDisarmAgentTeam(agentTeamsEnabled, messageForModel)) disarmAgentTeam(teamScope);
      // d5-9：clearInput 前捕获 await 窗口内的新增键入——#提及解析期间用户继续
      // 打字的文字不能随发送一起蒸发（仅尾部追加可安全归位，中间删改保守丢弃）。
      const typedDuringSend = pendingTypedSuffix(sendBaseline, valueRef.current);
      clearInput();
      if (typedDuringSend) {
        valueRef.current = typedDuringSend;
        setValue(typedDuringSend);
        const ta = textareaRef.current;
        if (ta) requestAnimationFrame(() => {
          ta.style.height = "auto";
          ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
          ta.setSelectionRange(typedDuringSend.length, typedDuringSend.length);
        });
      }
    });
  }, [value, workspaceUnavailable, isStreaming, runBuiltinCommand, onSend, onPromptSubmitted, clearInput, onAudioUnlock, agentTeamsEnabled, teamScope, submitResolvedMessage]);

  const slashQuery = !compact && value.startsWith("/") && !/\s/.test(value.slice(1))
    ? value.slice(1).toLowerCase()
    : null;

  const filteredSlashCommands = (() => {
    if (slashQuery === null) return [];
    const builtinCommands = isStreaming
      ? BUILTIN_SLASH_COMMANDS.filter((command) => command.availableWhileStreaming)
      : BUILTIN_SLASH_COMMANDS;
    const commands = [...builtinCommands, ...(slashCommands ?? [])];
    return [...commands]
      .filter((command) => {
        const name = command.name.toLowerCase();
        const description = getSlashDescription(command, t).toLowerCase();
        return name.includes(slashQuery) || description.includes(slashQuery);
      })
      .sort((a, b) => {
        const rankDelta = slashMatchRank(a, slashQuery, t) - slashMatchRank(b, slashQuery, t);
        if (rankDelta !== 0) return rankDelta;
        return SLASH_SOURCE_ORDER[a.source] - SLASH_SOURCE_ORDER[b.source]
          || TEXT_COLLATOR.compare(a.name, b.name);
      });
  })();

  const {
    commands: displayedSlashCommands,
    groups: groupedSlashCommands,
  } = buildSlashCommandLayout(filteredSlashCommands, skillDormancy);

  const slashCommandCountLabel = filteredSlashCommands.length === 1
    ? t(slashQuery ? "chat.match" : "chat.command")
    : t(slashQuery ? "chat.matches" : "chat.commands", { count: filteredSlashCommands.length });
  const hasInputText = Boolean(value.trim());
  const canQueueStreamingMessage = hasInputText || attachedImages.length > 0 || attachedFiles.length > 0;
  const canSend = canQueueStreamingMessage && !workspaceUnavailable;
  // 流式期间这个按钮**永远是 Stop**。
  //
  // 旧口径是 `isStreaming && !canQueueStreamingMessage`：只要输入框里有字（或挂了附件），
  // 主按钮就变成「排队发送」，**停止入口直接消失**——用户看到的就是「停止对话失灵」，
  // 尤其是启动团队后成员还在跑、他一边打字一边想停的时候。停止是不可替代的紧急动作，
  // 排队不是：Enter 在流式期间本来就调 `sendQueued`（见下面的 keydown 分支），
  // 排队这条路没断。
  const showStop = isStreaming;
  // Warn when images are attached but the selected model is known not to accept
  // image input (#584), including a resolved default. Unknown models stay silent.
  const showImageUnsupportedWarning = (
    attachedImages.length > 0
    && !modelSupportsImageInput(model, modelList)
    && !imageWarningDismissed
  );
  useEffect(() => {
    if (attachedImages.length === 0) setImageWarningDismissed(false);
  }, [attachedImages.length]);

  // ── @ file autocomplete ──────────────────────────────────────────────────
  // Recomputed from the text before the caret on every change/caret move.
  // Disabled entirely when there is no cwd (new session without a directory).
  const updateAtQuery = useCallback((text: string, cursor: number | null) => {
    if (chatOnly || !cwd) {
      setAtQuery(null);
      return;
    }
    const pos = cursor ?? text.length;
    setAtQuery(extractAtQuery(text.slice(0, pos)));
  }, [chatOnly, cwd]);

  const atQueryText = atQuery?.query ?? null;
  const atLocalFileMatches: FileIndexEntry[] = React.useMemo(() => (
    atQueryText !== null && fileIndex && fileIndex.cwd === cwd
      ? filterFileEntries(fileIndex.entries, atQueryText, 12)
      : []
  ), [atQueryText, fileIndex, cwd]);

  // When the client index is truncated (repo larger than the index cap),
  // local filtering cannot see deep files, so queries are also ranked
  // server-side against the full listing. Local matches render immediately
  // and are replaced when the (debounced) server result for the current
  // query arrives; stale responses are ignored via the query/cwd tag.
  const needsServerSearch = Boolean(atQueryText && fileIndex?.truncated && fileIndex.cwd === cwd);
  useEffect(() => {
    if (!needsServerSearch || !cwd || !atQueryText) return;
    const fetchCwd = cwd;
    const query = atQueryText;
    const timer = setTimeout(() => {
      fetch(`/api/file-index?cwd=${encodeURIComponent(fetchCwd)}&q=${encodeURIComponent(query)}`)
        .then((res) => {
          if (!res.ok) throw new Error(`file search failed: ${res.status}`);
          return res.json() as Promise<{ matches?: FileIndexEntry[] }>;
        })
        .then((data) => setAtServerResult({ cwd: fetchCwd, query, matches: data.matches ?? [] }))
        .catch(() => {
          // Keep showing local matches; the next keystroke retries.
        });
    }, 150);
    return () => clearTimeout(timer);
  }, [needsServerSearch, atQueryText, cwd]);

  const serverResultInUse = needsServerSearch
    && atServerResult !== null
    && atServerResult.cwd === cwd
    && atServerResult.query === atQueryText;
  const atMatches: FileIndexEntry[] = serverResultInUse ? atServerResult.matches : atLocalFileMatches;

  // Open/reset the menu whenever the @token appears or changes (mirrors the
  // slash menu: Escape closes it, the next keystroke re-opens it).
  const atTokenKey = atQuery === null ? null : `${atQuery.start}:${atQuery.quoted ? 1 : 0}:${atQuery.query}`;
  useEffect(() => {
    if (atTokenKey === null) {
      setAtMenuOpen(false);
      setAtActiveIndex(0);
      return;
    }
    setAtMenuOpen(true);
    setAtActiveIndex(0);
  }, [atTokenKey]);

  // Fetch the file index when the menu opens. The server caches per cwd for
  // ~10s, so re-opening refreshes cheaply; while typing nothing refetches.
  const atTokenActive = atQuery !== null;
  useEffect(() => {
    if (!atTokenActive || !cwd) return;
    const meta = fileIndexMetaRef.current;
    if (meta && meta.cwd === cwd && Date.now() - meta.fetchedAt < 10_000) return;
    if (fileIndexFetchingRef.current === cwd) return;
    fileIndexFetchingRef.current = cwd;
    const fetchCwd = cwd;
    // 竞态防御（chat-ui 审计 D6）：两个 cwd 的会话快速切换时，前一发的 finally 会
    // 提前熄掉后一发的 loading、失败还会清掉后一发刚写好的 meta。落地以
    // fileIndexFetchingRef 当前值是否仍是自己为准；清理（effect 重跑/卸载）一律不落地。
    let cancelled = false;
    setFileIndexLoading(true);
    fetch(`/api/file-index?cwd=${encodeURIComponent(fetchCwd)}`)
      .then((res) => {
        if (!res.ok) throw new Error(`file index failed: ${res.status}`);
        return res.json() as Promise<{ files?: string[]; truncated?: boolean }>;
      })
      .then((data) => {
        if (cancelled || fileIndexFetchingRef.current !== fetchCwd) return;
        setFileIndex({ cwd: fetchCwd, entries: buildEntriesFromFiles(data.files ?? []), truncated: !!data.truncated });
        fileIndexMetaRef.current = { cwd: fetchCwd, fetchedAt: Date.now() };
      })
      .catch(() => {
        // Leave any previous index in place; next open retries.
        if (!cancelled && fileIndexFetchingRef.current === fetchCwd) fileIndexMetaRef.current = null;
      })
      .finally(() => {
        if (fileIndexFetchingRef.current === fetchCwd) fileIndexFetchingRef.current = null;
        if (!cancelled) setFileIndexLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [atTokenActive, cwd]);

  const applyAtCompletion = useCallback((entry: FileIndexEntry) => {
    if (!atQuery) return;
    const ta = textareaRef.current;
    const cursor = ta?.selectionStart ?? value.length;
    const before = value.slice(0, atQuery.start);
    let after = value.slice(cursor);
    // Completing inside a quoted token (@"my dir/… with the caret before the
    // closing quote): the replacement carries its own closing quote, so drop
    // the old one right after the caret (mirrors the TUI's applyCompletion).
    if (atQuery.quoted && after.startsWith('"')) {
      after = after.slice(1);
    }
    const insert = buildAtInsertText(entry.path, entry.isDir, atQuery.quoted);
    const newValue = before + insert.text + after;
    const newPos = before.length + insert.cursorOffset;
    setValue(newValue);
    // setValue alone does not fire onChange — re-derive the token here. Files
    // end with a space (token closes, menu hides); directories end with "/"
    // before the caret (token stays open for drill-down into the directory).
    setAtQuery(extractAtQuery(newValue.slice(0, newPos)));
    setHashQuery(extractHashQuery(newValue.slice(0, newPos)));
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(newPos, newPos);
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
    });
  }, [atQuery, value, setHashQuery]);

  useEffect(() => {
    if (atActiveIndex >= atMatches.length) {
      setAtActiveIndex(Math.max(0, atMatches.length - 1));
    }
  }, [atMatches.length, atActiveIndex]);

  useEffect(() => {
    atItemRefs.current.length = atMatches.length;
  }, [atMatches.length]);

  useEffect(() => {
    if (!atMenuOpen) return;
    atItemRefs.current[atActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [atActiveIndex, atMenuOpen]);

  // ISSUE-5：把一条历史条目或草稿快照直接写入 composer 的共用原语。
  // 不再走 canRestoreUserMessage 的空值闸门——↑/↓ 历史导航明确以覆盖当前输入为意图，
  // 原始草稿在第一次 ↑ 时已快照到 historyDraftRef，↓ 越过最新一条时恢复。
  const applyComposerState = useCallback((
    nextText: string,
    nextImages: AttachedImage[],
    nextFiles: ChatTextAttachment[],
    cursor: "start" | "end",
  ) => {
    attachmentClearVersionRef.current += 1;
    valueRef.current = nextText;
    attachedImagesRef.current = nextImages;
    attachedFilesRef.current = nextFiles;
    setAttachedFiles(nextFiles);
    setValue(nextText);
    setAttachedImages((previous) => {
      previous.forEach(revokeImagePreview);
      return nextImages;
    });
    setAtQuery(null);
    setHashQuery(null);
    requestAnimationFrame(() => {
      const area = textareaRef.current;
      if (!area) return;
      area.focus();
      const pos = cursor === "start" ? 0 : nextText.length;
      area.setSelectionRange(pos, pos);
      area.style.height = "auto";
      area.style.height = `${Math.min(area.scrollHeight, 200)}px`;
    });
  }, [setHashQuery, value]);

  const applyHistoryEntry = useCallback((entry: ComposerHistoryEntry, cursor: "start" | "end") => {
    const { text: restoredText, files: restoredFiles } = splitMessageForComposer(entry.text);
    applyComposerState(restoredText, draftImagesToAttachedImages(entry.images), restoredFiles, cursor);
  }, [applyComposerState]);

  // ↑：第一次按先快照当前草稿，再逐条上翻；光标放开头。
  const onHistoryUp = useCallback((): boolean => {
    if (inputHistory.length === 0) return false;
    if (historyIndexRef.current === 0) {
      const ta = textareaRef.current;
      const text = ta ? ta.value : valueRef.current;
      historyDraftRef.current = {
        text,
        images: attachedImagesRef.current.slice(),
        files: attachedFilesRef.current.slice(),
      };
    }
    const targetIndex = historyIndexRef.current;
    if (targetIndex >= inputHistory.length) return true;
    historyIndexRef.current = targetIndex + 1;
    applyHistoryEntry(inputHistory[targetIndex], "start");
    return true;
  }, [applyHistoryEntry, inputHistory]);

  // ↓：逐条下翻；越过最新一条时恢复原始草稿，光标放末尾。
  const onHistoryDown = useCallback((): boolean => {
    const currentIndex = historyIndexRef.current;
    if (currentIndex <= 0) return false;
    const nextIndex = currentIndex - 1;
    if (nextIndex >= 1) {
      historyIndexRef.current = nextIndex;
      applyHistoryEntry(inputHistory[nextIndex - 1], "end");
      return true;
    }
    // 越过最新一条：回到草稿位，恢复快照的原始草稿。
    historyIndexRef.current = 0;
    const draft = historyDraftRef.current;
    historyDraftRef.current = null;
    applyComposerState(draft?.text ?? "", draft?.images ?? [], draft?.files ?? [], "end");
    return true;
  }, [applyComposerState, inputHistory]);

  const applySlashCommand = useCallback((command: SlashCommandPaletteItem) => {
    const nextValue = `/${command.name} `;
    setValue(nextValue);
    setSlashMenuOpen(false);
    setSlashActiveIndex(0);
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(nextValue.length, nextValue.length);
      ta.style.height = "auto";
      ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
    });
  }, []);

  const sendToSideChat = useCallback(() => {
    const msg = value.trim();
    if (!msg || attachedImages.length || !onSideChat) return;
    clearInput();
    onSideChat(msg);
  }, [value, attachedImages, onSideChat, clearInput]);

  const sendQueued = useCallback(async (mode: "steer" | "followup") => {
    const msg = value.trim();
    // d5-9：发送基线快照（与 handleSend 同规）。
    const sendBaseline = valueRef.current;
    // d5-10：与 handleSend 同规——按「已落地」的附件为准（ref），不读渲染闭包。
    if (!msg && !attachedImagesRef.current.length && !attachedFilesRef.current.length) return;
    onAudioUnlock?.();
    // 附件在提交那一刻定序（d5-10）：用 ref 快照，不读渲染闭包；/命令 的路由判断也用同一快照。
    const hasFiles = attachedFilesRef.current.length > 0;
    const queue = () => submitResolvedMessage(msg, attachedImagesRef.current, (resolvedMessage, submittedImages) => {
      // d5-9：与 handleSend 同规——clearInput 前捕获窗口内新增键入并恢复。
      const typedDuringSend = pendingTypedSuffix(sendBaseline, valueRef.current);
      const restoreTypedDuringSend = () => {
        if (!typedDuringSend) return;
        valueRef.current = typedDuringSend;
        setValue(typedDuringSend);
        const ta = textareaRef.current;
        if (ta) requestAnimationFrame(() => {
          ta.style.height = "auto";
          ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
          ta.setSelectionRange(typedDuringSend.length, typedDuringSend.length);
        });
      };
      const streamingBehavior = mode === "steer" ? "steer" : "followUp";
      if (mode === "steer" && msg.startsWith("/") && !hasFiles && onPromptWithStreamingBehavior) {
        clearInput();
        restoreTypedDuringSend();
        onPromptWithStreamingBehavior(resolvedMessage, streamingBehavior, submittedImages);
        return;
      }
      clearInput();
      restoreTypedDuringSend();
      // ISSUE-11：队列发送（steer/followup）同样记一条跨会话 prompt 历史。
      if (msg) onPromptSubmitted?.(msg);
      if (mode === "steer" && onSteer) {
        onSteer(resolvedMessage, submittedImages);
      } else if (mode === "followup" && onFollowUp) {
        onFollowUp(resolvedMessage, submittedImages);
      }
    });
    if (!attachedImagesRef.current.length && !attachedFilesRef.current.length && onBuiltinCommand && canRunBuiltinSlashCommandWhileStreaming(msg)) {
      // The builtin layer may not know the command (handled:false); like the
      // bare /mcp branch below, fall through to queueing instead of dropping it.
      void runBuiltinCommand(msg).then((outcome) => {
        // 只有命令层明确「不认识」才退回队列；超时不能把 /命令 当普通消息排队。
        if (outcome === "unhandled") void queue();
        else if (outcome === "timeout") setBuiltinCommandTimeout(true);
      }, () => void queue());
      return;
    }
    if (!attachedImagesRef.current.length && !attachedFilesRef.current.length && onBuiltinCommand && isBareMcpCommand(msg)) {
      // Settings > MCP opens when pi's built-in MCP extension owns /mcp; another
      // extension's /mcp is queued as before. The composer is disabled meanwhile.
      void runBuiltinCommand(msg).then((outcome) => {
        // 只有命令层明确「不认识」才退回队列；超时不能把 /命令 当普通消息排队。
        if (outcome === "unhandled") void queue();
        else if (outcome === "timeout") setBuiltinCommandTimeout(true);
      }, () => void queue());
      return;
    }
    void queue();
  }, [value, onBuiltinCommand, onPromptWithStreamingBehavior, onSteer, onFollowUp, onPromptSubmitted, clearInput, onAudioUnlock, runBuiltinCommand, submitResolvedMessage]);

  const getNextSlashIndex = useCallback((direction: "up" | "down" | "left" | "right") => {
    const lastIndex = displayedSlashCommands.length - 1;
    if (lastIndex < 0) return 0;

    if (direction === "left") return Math.max(0, slashActiveIndex - 1);
    if (direction === "right") return Math.min(lastIndex, slashActiveIndex + 1);

    const currentNode = slashItemRefs.current[slashActiveIndex];
    if (!currentNode) {
      return direction === "down"
        ? Math.min(lastIndex, slashActiveIndex + 1)
        : Math.max(0, slashActiveIndex - 1);
    }

    const currentRect = currentNode.getBoundingClientRect();
    const currentX = currentRect.left + currentRect.width / 2;
    const currentY = currentRect.top + currentRect.height / 2;
    let bestIndex = -1;
    let bestScore = Number.POSITIVE_INFINITY;

    for (let index = 0; index <= lastIndex; index += 1) {
      if (index === slashActiveIndex) continue;
      const node = slashItemRefs.current[index];
      if (!node) continue;
      const rect = node.getBoundingClientRect();
      const candidateY = rect.top + rect.height / 2;
      const verticalDelta = candidateY - currentY;
      if (direction === "down" ? verticalDelta <= 4 : verticalDelta >= -4) continue;

      const candidateX = rect.left + rect.width / 2;
      const score = Math.abs(verticalDelta) * 1000 + Math.abs(candidateX - currentX);
      if (score < bestScore) {
        bestIndex = index;
        bestScore = score;
      }
    }

    if (bestIndex >= 0) return bestIndex;
    return direction === "down"
      ? Math.min(lastIndex, slashActiveIndex + 1)
      : Math.max(0, slashActiveIndex - 1);
  }, [displayedSlashCommands.length, slashActiveIndex]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      const nativeEvent = e.nativeEvent;
      const enterKey = e.key === "Enter" && !e.shiftKey;
      const sendShortcut = isMobile || enterSendMode === "ctrlEnter"
        ? enterKey && (e.ctrlKey || e.metaKey)
        : enterKey;
      // Popup menus and the IME guard take plain Enter in either send mode on a
      // desktop keyboard. Mobile keyboards insert a line break on Enter, so they
      // keep using the send shortcut there.
      const acceptShortcut = isMobile ? sendShortcut : enterKey;
      const recentlyComposed = Date.now() - lastCompositionEndAtRef.current < COMPOSITION_END_ENTER_GRACE_MS;
      const isComposing =
        isComposingRef.current ||
        nativeEvent.isComposing ||
        nativeEvent.keyCode === 229;

      if (acceptShortcut && (isComposing || recentlyComposed)) {
        if (recentlyComposed) e.preventDefault();
        return;
      }

      // ISSUE-5：↑/↓ 历史导航（cc-haha 直填模式）。
      // 正在浏览历史时（historyIndexRef > 0）↑/↓ 优先于斜杠/@/# 补全菜单；
      // 在草稿位时，↑ 仅在无补全菜单打开且光标位于首行时介入，否则 ↑ 原生上移光标
      // （保留多行编辑能力）。
      if (!isComposing && !isStreaming && !extensionUiOpen && inputHistory.length > 0) {
        const navigating = historyIndexRef.current > 0;
        if (e.key === "ArrowUp" && (navigating || (!slashMenuOpen && !atMenuOpen && !hashMenuOpen))) {
          if (!navigating) {
            const ta = textareaRef.current;
            const onFirstLine = !ta || ta.selectionStart === 0 || !ta.value.slice(0, ta.selectionStart).includes("\n");
            if (!onFirstLine) return;
          }
          e.preventDefault();
          setSlashMenuOpen(false);
          setAtMenuOpen(false);
          setHashMenuOpen(false);
          onHistoryUp();
          return;
        }
        if (e.key === "ArrowDown" && navigating) {
          e.preventDefault();
          setSlashMenuOpen(false);
          setAtMenuOpen(false);
          setHashMenuOpen(false);
          onHistoryDown();
          return;
        }
      }

      if (slashMenuOpen && slashQuery !== null && !extensionUiOpen && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("down"));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("up"));
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("right"));
          return;
        }
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("left"));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setSlashMenuOpen(false);
          return;
        }
        const selectedCommand = displayedSlashCommands[slashActiveIndex];
        if (e.key === "Tab" && selectedCommand) {
          e.preventDefault();
          applySlashCommand(selectedCommand);
          return;
        }
        if (acceptShortcut && selectedCommand) {
          e.preventDefault();
          if (sendShortcut && submitsSlashCommandOnEnter(value, selectedCommand, isStreaming)) {
            setSlashMenuOpen(false);
            void handleSend();
          } else {
            applySlashCommand(selectedCommand);
          }
          return;
        }
      }

      // @ file menu — skip while composing so IME candidate navigation
      // (arrows/Enter/Tab) is never intercepted.
      if (hashMenuOpen && hashQuery !== null && !extensionUiOpen && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setHashActiveIndex((i) => Math.min(Math.max(0, hashMatches.length - 1), i + 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setHashActiveIndex((i) => Math.max(0, i - 1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setHashMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && hashMatches[hashActiveIndex]) {
          e.preventDefault();
          applyHashCompletion(hashMatches[hashActiveIndex]);
          return;
        }
      }

      if (atMenuOpen && atQuery !== null && !extensionUiOpen && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setAtActiveIndex((i) => cycleListIndex(i, atMatches.length, 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setAtActiveIndex((i) => cycleListIndex(i, atMatches.length, -1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setAtMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || acceptShortcut) && atMatches[atActiveIndex]) {
          e.preventDefault();
          applyAtCompletion(atMatches[atActiveIndex]);
          return;
        }
      }

      // Esc stops the agent when no slash/@/history menu or IME composition is active and no
      // extension UI waits on the person.
      if (e.key === "Escape" && !isComposing && isStreaming && onAbort && !extensionUiWaiting) {
        e.preventDefault();
        onAbort();
        return;
      }

      if (sendShortcut) {
        e.preventDefault();
        if (isStreaming && (onSteer || onFollowUp)) {
          sendQueued(onFollowUp ? "followup" : "steer");
        } else {
          handleSend();
        }
      }
    },
    [isMobile, enterSendMode, isStreaming, onSteer, onFollowUp, onAbort, extensionUiOpen, extensionUiWaiting, slashMenuOpen, slashQuery, displayedSlashCommands, slashActiveIndex, applySlashCommand, sendQueued, handleSend, getNextSlashIndex, hashMenuOpen, hashQuery, hashMatches, hashActiveIndex, applyHashCompletion, atMenuOpen, atQuery, atMatches, atActiveIndex, applyAtCompletion, inputHistory, onHistoryUp, onHistoryDown, value, setHashActiveIndex, setHashMenuOpen]
  );

  const handleInput = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
  }, []);

  const handlePaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const html = e.clipboardData?.getData("text/html") ?? "";
    const text = e.clipboardData?.getData("text/plain") ?? "";
    const route = choosePasteRoute({
      compact,
      itemTypes: items.map((item) => item.type),
      text,
      html,
      desktop: isTauriDesktop(),
    });
    if (route === "image-items") {
      e.preventDefault();
      const files = items
        .filter((item) => item.type.startsWith("image/"))
        .map((item) => item.getAsFile())
        .filter((f): f is File => f !== null);
      processImageFiles(files);
      return;
    }
    // WebKitGTK (Linux) delivers an empty clipboardData.items list on paste
    // even when the clipboard holds an image (WebKit bug 320303). Fall back to
    // the Tauri clipboard-manager readImage() only in the desktop shell, and
    // only when the browser gave us neither items nor text: WebKitGTK also
    // reports empty items for text another process wrote (#294).
    if (route === "native-image") {
      e.preventDefault();
      void readClipboardImageFileNative()
        .then((file) => {
          if (file) processImageFiles([file]);
        })
        .catch(() => {
          /* nothing to paste */
        });
      return;
    }

    if (!compact && text.length >= LONG_PASTE_MIN_CHARACTERS) {
      e.preventDefault();
      const result = createPastedTextAttachment(text, attachedFilesRef.current, t("chat.pastedTextName"));
      if (result.rejection) {
        const rejection = result.rejection;
        const limit = rejection.reason === "too-many" ? String(rejection.limit)
          : "limit" in rejection ? formatAttachmentSize(rejection.limit) : "";
        setPasteNotice({ draftKey, message: t("chat.attachRejected", {
          detail: `${rejection.name}: ${t(`chat.attachReason.${rejection.reason}`, { limit })}`,
        }) });
      } else {
        const next = [...attachedFilesRef.current, result.file];
        attachedFilesRef.current = next;
        setAttachedFiles(next);
        setPasteNotice({ draftKey, message: t("chat.longPasteAttached") });
        setSlashMenuOpen(false);
        setAtMenuOpen(false);
        setHashMenuOpen(false);
      }
      return;
    }
    if (!html || !text) return;
    const document = new DOMParser().parseFromString(html, "text/html");
    const links = Array.from(document.querySelectorAll("a[href]"), (link) => {
      const label = link.textContent ?? "";
      const range = document.createRange();
      range.setStart(document.body, 0);
      range.setEndBefore(link);
      return {
        label,
        href: link.getAttribute("href")?.trim() ?? "",
        occurrence: label ? range.toString().split(label).length - 1 : 0,
      };
    });
    const markdown = replaceLinksWithMarkdown(text, links);
    if (markdown === null) return;

    const ta = e.currentTarget;
    const start = ta.selectionStart;
    const nextValue = ta.value.slice(0, start) + markdown + ta.value.slice(ta.selectionEnd);
    e.preventDefault();
    valueRef.current = nextValue;
    setValue(nextValue);
    updateAtQuery(nextValue, start + markdown.length);
    requestAnimationFrame(() => {
      ta.focus();
      ta.setSelectionRange(start + markdown.length, start + markdown.length);
    });
  }, [compact, processImageFiles, updateAtQuery, draftKey, t, setHashMenuOpen]);

  const restoreAttachmentAsText = useCallback((file: ChatTextAttachment) => {
    const ta = textareaRef.current;
    if (!ta) return;
    const start = ta.selectionStart;
    const nextValue = ta.value.slice(0, start) + file.text + ta.value.slice(ta.selectionEnd);
    valueRef.current = nextValue;
    setValue(nextValue);
    removeAttachedFile(file.id);
    setPreviewFileId(null);
    setPasteNotice(null);
    updateAtQuery(nextValue, start + file.text.length);
    requestAnimationFrame(() => {
      ta.focus();
      ta.setSelectionRange(start + file.text.length, start + file.text.length);
      handleInput();
    });
  }, [removeAttachedFile, updateAtQuery, handleInput]);

  useEffect(() => {
    if (slashQuery === null) {
      setSlashMenuOpen(false);
      setSlashActiveIndex(0);
      slashCommandsRequestedRef.current = false;
      return;
    }
    setSlashMenuOpen(true);
    setSlashActiveIndex(0);
    if (!slashCommandsRequestedRef.current && onLoadSlashCommands) {
      slashCommandsRequestedRef.current = true;
      Promise.resolve(onLoadSlashCommands()).catch(() => {
        slashCommandsRequestedRef.current = false;
      });
    }
  }, [slashQuery, onLoadSlashCommands]);

  // Lazy-load skill dormancy (disable-model-invocation) each time the slash
  // palette opens, so toggles made in the skills panel are reflected on the
  // next open. Failures degrade silently to the unannotated palette.
  useEffect(() => {
    if (!slashMenuOpen || !cwd) return;
    const requestCwd = cwd;
    let cancelled = false;
    setSkillDormancyState({ cwd: requestCwd, values: {} });
    fetch(`/api/skills?cwd=${encodeURIComponent(requestCwd)}`)
      .then((res) => {
        if (!res.ok) throw new Error(`skills fetch failed: ${res.status}`);
        return res.json() as Promise<Partial<SkillsResponse>>;
      })
      .then((data) => {
        if (cancelled) return;
        const dormancy: Record<string, boolean> = {};
        for (const skill of data.skills ?? []) dormancy[skill.name] = skill.disableModelInvocation;
        setSkillDormancyState({ cwd: requestCwd, values: dormancy });
      })
      .catch(() => {
        if (!cancelled) setSkillDormancyState({ cwd: requestCwd, values: {} });
      });
    return () => {
      cancelled = true;
    };
  }, [slashMenuOpen, cwd]);

  useEffect(() => {
    if (slashActiveIndex >= displayedSlashCommands.length) {
      setSlashActiveIndex(Math.max(0, displayedSlashCommands.length - 1));
    }
  }, [displayedSlashCommands.length, slashActiveIndex]);

  useEffect(() => {
    slashItemRefs.current.length = displayedSlashCommands.length;
  }, [displayedSlashCommands.length]);

  useEffect(() => {
    if (!slashMenuOpen || extensionUiOpen) return;
    slashItemRefs.current[slashActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [slashActiveIndex, slashMenuOpen, extensionUiOpen]);

  // Build model options: prefer modelList (has provider info), fallback to modelNames.
  // Memoized: the composer re-renders on every streaming delta.
  const fallbackProvider = model?.provider;
  const modelOptions: ModelOption[] = useMemo(() => {
    if (modelList && modelList.length > 0) {
      return modelList.map((m) => ({ provider: m.provider, providerName: m.providerName, modelId: m.id, name: m.name })).sort(compareModelOptions);
    }
    return Object.entries(modelNames ?? {}).map(([modelId, name]) => ({
      provider: fallbackProvider ?? "unknown",
      modelId,
      name,
    })).sort(compareModelOptions);
  }, [modelList, modelNames, fallbackProvider]);
  const routedModelName = routedModel
    ? modelOptions.find((option) => option.provider === routedModel.provider && option.modelId === routedModel.id)?.name
      ?? modelNames?.[routedModel.id]
      ?? routedModel.id
    : null;

  // extensionUiOpen too: the menu mounts again once an extension's dialog closes.
  useLayoutEffect(() => {
    if (!slashMenuOpen || slashQuery === null || extensionUiOpen) {
      setSlashMenuMaxHeight(null);
      return;
    }
    const menu = slashMenuRef.current;
    if (!menu) return;
    return subscribeUpwardMenuMaxHeight(menu, (nextHeight) => {
      setSlashMenuMaxHeight((current) => current === nextHeight ? current : nextHeight);
    });
  }, [slashMenuOpen, slashQuery, extensionUiOpen]);

  useLayoutEffect(() => {
    if (!atMenuOpen || atQuery === null || extensionUiOpen) {
      setAtMenuMaxHeight(null);
      return;
    }
    const menu = atMenuRef.current;
    if (!menu) return;
    return subscribeUpwardMenuMaxHeight(menu, (nextHeight) => {
      setAtMenuMaxHeight((current) => current === nextHeight ? current : nextHeight);
    });
  }, [atMenuOpen, atQuery, extensionUiOpen]);


  const compactSavedTokens = compactResult
    ? Math.max(0, compactResult.tokensBefore - compactResult.estimatedTokensAfter)
    : 0;
  const compactResultText = compactResult
    ? `${compactResult.reason && compactResult.reason !== "manual" ? `${compactResult.reason[0].toUpperCase()}${compactResult.reason.slice(1)} ` : t("chat.compacted")} ${formatTokenCount(compactResult.tokensBefore)} -> ${formatTokenCount(compactResult.estimatedTokensAfter)} tokens (${t("chat.tokensSaved", { saved: formatTokenCount(compactSavedTokens) })})${compactResult.compactionModel ? ` · ${t("chat.compactedBy", { model: `${compactResult.compactionModel.provider}/${compactResult.compactionModel.modelId}` })}` : ""}`
    : null;
  const resolvedThinkingLevel = thinkingLevel && thinkingLevel !== "auto" ? thinkingLevel : null;
  const thinkingDisplayLabel = (() => {
    const lvl = resolvedThinkingLevel ?? "auto";
    if (lvl === "auto" || !thinkingLevelMap) return lvl;
    return thinkingLevelMap[lvl] ?? lvl;
  })();
  const rawToolPresetLabel = Object.entries(TOOL_PRESET_MAP).find(([, v]) => v === (toolPreset ?? "configured"))?.[0] ?? "configured";
  // A chat (no folder) and the "Chat only" tool preset of a project are different things.
  const chatUnlocked = chatOnly && Boolean(chatAccess?.state.unlocked);
  const toolPresetLabel = chatOnly
    ? t(chatUnlocked ? "chat.chatUnlocked" : "chat.chatWorkspace")
    : t(`chat.toolPresetName.${rawToolPresetLabel}`);
  // One chip for reasoning + tools: the level always, the preset only when it
  // departs from settings.json ("configured" is the unremarkable default).
  // The session menu (gear) holds the automation switches once a wrapper
  // reports them, and manual compaction whenever it can start.
  const automationKnown = Boolean(onSetAutomation && automation && (automation.autoCompactionEnabled !== null || automation.autoRetryEnabled !== null || automation.steeringMode !== null));
  const canCompactNow = Boolean(onCompact && !isStreaming && !isCompacting);
  const runSettingsLabel = [
    onThinkingLevelChange ? thinkingDisplayLabel : null,
    chatOnly ? t(chatUnlocked ? "chat.chatUnlocked" : "chat.chatWorkspace") : null,
    !onThinkingLevelChange && chatOnly ? toolPresetLabel : null,
  ].filter(Boolean).join(" · ");
  const runSettingsTitle = [
    onThinkingLevelChange
      ? (isStreaming
        ? t("chat.currentReasoning", { level: thinkingDisplayLabel })
        : t("chat.changeReasoning", { level: thinkingDisplayLabel }))
      : null,
    chatOnly
      ? chatUnlocked
        ? `${t("chat.chatUnlocked")}: ${t("chat.chatUnlockedDescription")}`
        : `${t("chat.chatWorkspace")}: ${t(chatAccess && !chatAccess.state.folder ? "chat.chatOnlyDescription" : "chat.chatFolderDescription")}`
      : null,
    onToolPresetChange ? t("chat.changeToolPreset") + `: ${toolPresetLabel}` : null,
  ].filter(Boolean).join(" · ");

  // Close dropdowns on outside click
  useMenuNavigation(toolDropdownOpen, toolDropdownRef, () => setToolDropdownOpen(false));
  useMenuNavigation(thinkingDropdownOpen, thinkingDropdownRef, () => setThinkingDropdownOpen(false));
  useMenuNavigation(projectDropdownOpen, projectDropdownRef, () => setProjectDropdownOpen(false));
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (toolDropdownRef.current && !toolDropdownRef.current.contains(e.target as Node)) setToolDropdownOpen(false);
      if (thinkingDropdownRef.current && !thinkingDropdownRef.current.contains(e.target as Node)) {
        setThinkingDropdownOpen(false);
      }
      if (automationDropdownRef.current && !automationDropdownRef.current.contains(e.target as Node)) {
        setAutomationDropdownOpen(false);
      }
      if (controlsMenuRef.current && !controlsMenuRef.current.contains(e.target as Node)) {
        setControlsMenuOpen(false);
      }
      if (projectDropdownRef.current && !projectDropdownRef.current.contains(e.target as Node)) {
        setProjectDropdownOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  useEffect(() => {
    if (!isMobile) setControlsMenuOpen(false);
  }, [isMobile]);



  return (
    <fieldset
      disabled={builtinCommandPending}
      aria-busy={builtinCommandPending}
      className={compact ? undefined : "chat-input-shell"}
      style={{
        flexShrink: 0,
        minWidth: 0,
        margin: 0,
        border: 0,
        background: "transparent",
        padding: compact ? 0 : "0 16px 8px",
        opacity: builtinCommandPending ? 0.5 : 1,
        transition: "opacity var(--dur-base) var(--ease-native)",
      }}
    >
      {/* Hidden file input */}
      {!compact && <input
        ref={fileInputRef}
        type="file"
        accept={!onAttachFiles ? "image/*" : undefined}
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          if (onAttachFiles) onAttachFiles(files);
          else processImageFiles(files);
          e.target.value = "";
        }}
      />}
      <div style={{ maxWidth: "var(--chat-content-max-width, 820px)", margin: "0 auto" }}>
        {workspaceUnavailable
          ? <WorkspaceUnavailableBanner workspace={workspaceUnavailable} onRecheck={onRecheckWorkspace} />
          : <ModelErrorBanner error={modelError} />}
        <ModelScopeWarningBanner
          warnings={modelScopeWarnings}
          onDismiss={onDismissModelScopeWarnings}
          dismissLabel={t("chat.modelScopeDismiss")}
          onOpenModelsConfig={onOpenModelsConfig}
        />
        {/* 内置命令超时：本次发送已终止、输入保留，仅提示重试。 */}
        {builtinCommandTimeout && (
          <ModelNoticeBanner
            tone="error"
            title={t("chat.builtinCommandTimeout")}
            body=""
            onClose={() => setBuiltinCommandTimeout(false)}
            dismissLabel={t("chat.modelScopeDismiss")}
          />
        )}
        {showImageUnsupportedWarning && (() => {
          const entry = modelList?.find((m) => m.provider === model?.provider && m.id === model?.modelId);
          return (
            <ModelNoticeBanner
              tone="warning"
              title={t("chat.imageNotSupportedTitle")}
              body={t("chat.imageNotSupportedBody", { model: entry?.name || model?.modelId || "" })}
              onClose={() => setImageWarningDismissed(true)}
            />
          );
        })()}
        {/* A9: one-time discovery guide (above the composer, below real error banners).
            Mounted-only read; Enable arms the team, Dismiss is final. Compact is the quote
            popover's text-only composer: it has no team switch, so no guide either.
            **armed 时不再显示**：那行「想让 AI 自动组队处理? / 开启」是在邀请用户打开，
            已经打开了还挂着它就自相矛盾（真机截图里一眼能看出来）。 */}
        {!compact && showTeamGuide && !armed && showTeamToggle && teamAvailable && (
          <div className="agent-team-guide-row" style={{ marginBottom: 8 }}>
            <AgentTeamGuide
              onEnable={() => {
                markAgentTeamGuideSeen();
                setShowTeamGuide(false);
                if (shouldShowAgentTeamCostNotice()) setTeamCostDialogOpen(true);
                else armAgentTeam(teamScope);
              }}
              onDismiss={() => {
                dismissAgentTeamGuide();
                setShowTeamGuide(false);
              }}
            />
          </div>
        )}
        {/* Queued steering / follow-up messages (delivered by pi on upcoming turns) */}
        {((queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0)) > 0 && (
          <div style={{
            marginBottom: 8,
            border: "var(--hairline) solid var(--border)",
            borderRadius: "var(--radius-sm)",
            background: "var(--bg-panel)",
            padding: "5px 0",
          }}>
            <div style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "2px 8px 4px 10px",
            }}>
              <span style={{
                fontSize: "var(--fs-micro)",
                fontFamily: "var(--font-mono)",
                color: "var(--text-dim)",
                textTransform: "uppercase",
                letterSpacing: 0.4,
              }}>
                {t("chat.queued", { count: (queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0) })}
              </span>
              {onRecallQueue && (
                <button
                  onClick={onRecallQueue}
                  className="composer-queue-recall"
                   title={t("chat.recallTitle")}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "4px 12px",
                    fontSize: "var(--fs-caption)",
                    color: "var(--text)",
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="9 14 4 9 9 4" />
                    <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
                  </svg>
                   {t("chat.recall")}
                </button>
              )}
            </div>
            {queuedMessages?.steering.map((text, i) => (
              <QueuedMessageRow key={`steer-${i}`} kind="steer" label={t("chat.steer")} text={text} />
            ))}
            {queuedMessages?.followUp.map((text, i) => (
              <QueuedMessageRow key={`followup-${i}`} kind="follow-up" label={t("chat.followUp")} text={text} />
            ))}
          </div>
        )}
        {/* Retry banner */}
        {retryInfo && (
          <div style={{
            marginBottom: 8, padding: "5px 10px",
            background: "rgba(234,179,8,0.08)", border: "var(--hairline) solid rgba(234,179,8,0.25)",
            borderRadius: "var(--radius-sm)", fontSize: "var(--fs-caption)", color: "rgba(180,130,0,0.9)",
            display: "flex", alignItems: "center", gap: 6,
          }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
            </svg>
             {t("chat.retrying", { attempt: retryInfo.attempt, max: retryInfo.maxAttempts })}{retryInfo.errorMessage && <span style={{ opacity: 0.7, marginLeft: 4 }}>— {retryInfo.errorMessage}</span>}
             {onAbortRetry && (
               <button
                 type="button"
                 onClick={onAbortRetry}
                 style={{ marginLeft: "auto", flexShrink: 0, background: "none", border: "none", color: "inherit", cursor: "pointer", fontSize: "var(--fs-micro)", padding: 0, textDecoration: "underline", textUnderlineOffset: 2 }}
               >
                 {t("chat.cancelRetry")}
               </button>
             )}
          </div>
        )}
        {branchSummaryPending && (
          <div role="status" style={{
            marginBottom: 8, padding: "5px 10px",
            background: "var(--bg-hover)", border: "var(--hairline) solid var(--border)",
            borderRadius: "var(--radius-sm)", fontSize: "var(--fs-caption)", color: "var(--text-muted)",
            display: "flex", alignItems: "center", gap: 6,
          }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <line x1="6" y1="3" x2="6" y2="15" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="6" cy="18" r="3" />
              <path d="M18 9a9 9 0 0 1-9 9" />
            </svg>
            {t("chat.branchSummarizing")}
            {onAbortBranchSummary && (
              <button
                type="button"
                onClick={onAbortBranchSummary}
                style={{ marginLeft: "auto", flexShrink: 0, background: "none", border: "none", color: "inherit", cursor: "pointer", fontSize: "var(--fs-micro)", padding: 0, textDecoration: "underline", textUnderlineOffset: 2 }}
              >
                {t("chat.branchSummaryStop")}
              </button>
            )}
          </div>
        )}
        {compactResultText && (
          <div style={{
            marginBottom: 8, padding: "5px 10px",
            background: "rgba(16,185,129,0.08)", border: "var(--hairline) solid rgba(16,185,129,0.24)",
            borderRadius: "var(--radius-sm)", fontSize: "var(--fs-caption)", color: "rgba(5,150,105,0.95)",
            display: "flex", alignItems: "center", gap: 6,
          }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <polyline points="20 6 9 17 4 12" />
            </svg>
            {compactResultText}
          </div>
        )}
        {compactNotice && (
          <div role="status" style={{
            marginBottom: 8, padding: "5px 10px",
            background: "var(--bg-panel)", border: "var(--hairline) solid var(--border)",
            borderRadius: "var(--radius-sm)", fontSize: "var(--fs-caption)", color: "var(--text-muted)",
            display: "flex", alignItems: "center", gap: 6,
          }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="16" x2="12" y2="12" />
              <line x1="12" y1="8" x2="12.01" y2="8" />
            </svg>
            {compactNotice}
          </div>
        )}
        {compactError && (
          <div
            role="alert"
            style={{
              marginBottom: 8,
              padding: "7px 10px",
              background: "color-mix(in srgb, var(--danger) 7%, transparent)",
              border: "var(--hairline) solid color-mix(in srgb, var(--danger) 30%, transparent)",
              borderRadius: "var(--radius-sm)",
              color: "var(--danger)",
              fontFamily: "var(--font-mono)",
              fontSize: "var(--fs-caption)",
              lineHeight: 1.5,
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
            }}
          >
            {compactError}
          </div>
        )}
        {/* Image previews */}
        {attachedImages.length > 0 && (
          <div className="composer-image-chips">
            {attachedImages.map((img, i) => (
              <div key={i} className="composer-image-chip">
                <ImagePreview key={img.previewUrl} src={img.previewUrl} alt={t("chat.imageAttachmentNumber", { number: i + 1 })}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={img.previewUrl}
                    alt=""
                    style={{ width: 56, height: 56, objectFit: "cover", borderRadius: "var(--radius-sm)", border: "var(--hairline) solid var(--border)", display: "block" }}
                  />
                </ImagePreview>
                <button
                  type="button"
                  className="composer-image-remove"
                  aria-label={t("chat.removeAttachment", { name: t("chat.imageAttachmentNumber", { number: i + 1 }) })}
                  onClick={(event) => {
                    removeImage(i);
                    if (event.detail === 0) textareaRef.current?.focus();
                  }}
                >
                  <svg width="12" height="12" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                    <line x1="1" y1="1" x2="7" y2="7" /><line x1="7" y1="1" x2="1" y2="7" />
                  </svg>
                </button>
              </div>
            ))}
          </div>
        )}

        {attachedFiles.length > 0 && (
          <div className="composer-file-chips" style={{ display: "flex", gap: 6, marginBottom: 6, flexWrap: "wrap" }}>
            {attachedFiles.map((file) => (
              <span key={file.id} className="composer-file-chip" title={`${file.name} · ${formatAttachmentSize(file.size)}`}>
                <button type="button" className="composer-file-chip-name composer-file-action"
                  onClick={() => setPreviewFileId(previewFileId === file.id ? null : file.id)}
                  aria-expanded={previewFileId === file.id}>
                  {file.name}
                </button>
                <span className="composer-file-chip-size">{formatAttachmentSize(file.size)}</span>
                <button type="button" className="composer-file-action" onClick={() => restoreAttachmentAsText(file)}>
                  {t("chat.attachmentAsText")}
                </button>
                <button
                  type="button"
                  className="composer-file-chip-remove"
                  onClick={(event) => {
                    removeAttachedFile(file.id);
                    if (previewFileId === file.id) setPreviewFileId(null);
                    if (event.detail === 0) textareaRef.current?.focus();
                  }}
                  aria-label={t("chat.removeAttachment", { name: file.name })}
                >
                  <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                    <line x1="1" y1="1" x2="7" y2="7" /><line x1="7" y1="1" x2="1" y2="7" />
                  </svg>
                </button>
              </span>
            ))}
          </div>
        )}

        {attachedFiles.filter((file) => file.id === previewFileId).map((file) => (
          <pre key={file.id} className="message-attached-file-body composer-file-preview" aria-label={file.name}>{file.text}</pre>
        ))}
        {imageAttachmentNotice && imageAttachmentNotice.draftKey === draftKey && (
          <div className="composer-paste-notice composer-image-notice" role="status">
            <span>{imageAttachmentNotice.message}</span>
            <button type="button" className="composer-file-action" onClick={() => setImageAttachmentNotice(null)} aria-label={t("i18n.close")}>×</button>
          </div>
        )}
        {pasteNotice?.draftKey === draftKey && pasteNotice && (
          <div className="composer-paste-notice" role="status">
            {pasteNotice.message}
            <button type="button" className="composer-file-action" onClick={() => setPasteNotice(null)} aria-label={t("i18n.close")}>
              ×
            </button>
          </div>
        )}

        {/* A3/A5: Agent Team armed chip — "the next message uses a team". Removable: the
            ✕ just disarms, so the next send goes out as a plain message. Compact (quote
            popover) composers share the global armed state, so they never show it. */}
        {!compact && showTeamChip && (
          <div className="composer-teams-chip-row">
            <AgentTeamChip onRemove={() => disarmAgentTeam(teamScope)} touch={isMobile} />
          </div>
        )}

        {/* Main input */}
        <div style={{ position: "relative", minWidth: 0 }}>
          {slashMenuOpen && slashQuery !== null && !extensionUiOpen && (
            <div
              className="native-popover app-menu app-suggestion-menu"
              ref={slashMenuRef}
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: "calc(100% + 8px)",
                zIndex: "var(--z-dropdown)",
                background: "var(--bg)",
                border: "var(--hairline) solid var(--border)",
                borderRadius: "var(--radius-md)",
                boxShadow: "var(--shadow-popover)",
                overflow: "hidden",
                boxSizing: "border-box",
                display: "flex",
                flexDirection: "column",
                maxHeight: slashMenuMaxHeight === null
                  ? "min(72.8vh, 598px)"
                  : `min(72.8vh, 598px, ${slashMenuMaxHeight}px)`,
              }}
            >
              <div
                style={{
                  padding: "8px 10px",
                  borderBottom: "var(--hairline) solid var(--border)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  fontSize: "var(--fs-micro)",
                  color: "var(--text-dim)",
                  flexShrink: 0,
                }}
              >
                 <span>{slashCommandsLoading ? t("chat.loadingCommands") : t("chat.slashCommands", { label: slashCommandCountLabel })}</span>
                 <span style={{ fontFamily: "var(--font-mono)" }}>{t("chat.tabEnter")}</span>
              </div>
              <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: 10 }}>
                {!slashCommandsLoading && filteredSlashCommands.length === 0 ? (
                  <div style={{ padding: "2px 2px 4px", fontSize: "var(--fs-caption)", color: "var(--text-dim)" }}>
                     {t("chat.noCommands")}
                  </div>
                ) : (
                  groupedSlashCommands.map((group) => (
                    <section key={group.source} style={{ marginBottom: 12 }}>
                      <div
                        style={{
                          position: "sticky",
                          top: -10,
                          zIndex: 1,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "4px 0 6px",
                          background: "var(--bg)",
                          color: "var(--text-dim)",
                          fontSize: "var(--fs-micro)",
                          fontWeight: "var(--fw-semibold)",
                          textTransform: "uppercase",
                        }}
                      >
                           <span>{t(SLASH_SOURCE_GROUP_LABEL_KEYS[group.source])}</span>
                        <span style={{ fontFamily: "var(--font-mono)", fontWeight: "var(--fw-medium)" }}>{group.items.length}</span>
                      </div>
                      <div
                        className="app-menu-items"
                        style={{
                          display: "grid",
                          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                          gap: 8,
                        }}
                      >
                        {group.items.map(({ command, index }) => {
                          const active = index === slashActiveIndex;
                          const dormant = isDormantSkillCommand(command, skillDormancy);
                          return (
                            <button
                              key={`${command.source}:${command.name}`}
                              ref={(node) => {
                                slashItemRefs.current[index] = node;
                              }}
                              type="button"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                applySlashCommand(command);
                              }}
                              onMouseEnter={() => setSlashActiveIndex(index)}
                              style={{
                                width: "100%",
                                minWidth: 0,
                                minHeight: 58,
                                display: "flex",
                                flexDirection: "column",
                                gap: 4,
                                justifyContent: "center",
                                padding: "9px 10px",
                                border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
                                borderRadius: "var(--radius-md)",
                                background: active ? "var(--bg-selected)" : "var(--bg-panel)",
                                color: "var(--text)",
                                cursor: "pointer",
                                textAlign: "left",
                                boxShadow: active ? "0 0 0 1px color-mix(in srgb, var(--accent) 28%, transparent)" : "none",
                              }}
                            >
                              <span style={{
                                fontSize: "var(--fs-body)",
                                fontFamily: "var(--font-mono)",
                                overflowWrap: "anywhere",
                                wordBreak: "break-word",
                                color: dormant ? "var(--text-dim)" : undefined,
                              }}>
                                /{command.name}
                                {dormant && (
                                  <span style={{
                                    marginLeft: 6,
                                    padding: "0 4px",
                                    border: "var(--hairline) solid var(--border)",
                                    borderRadius: "var(--radius-xs)",
                                    fontSize: "var(--fs-micro)",
                                    color: "var(--text-dim)",
                                    whiteSpace: "nowrap",
                                  }}>
                                    {t("chat.dormant")}
                                  </span>
                                )}
                              </span>
                               {command.description && (
                                <span style={{
                                  display: "-webkit-box",
                                  WebkitBoxOrient: "vertical",
                                  WebkitLineClamp: 2,
                                  overflow: "hidden",
                                  fontSize: "var(--fs-micro)",
                                  lineHeight: 1.35,
                                  color: "var(--text-dim)",
                                }}>
                                   {getSlashDescription(command, t)}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </section>
                  ))
                )}
              </div>
            </div>
          )}
          {hashMenuOpen && hashQuery !== null && !extensionUiOpen && (
            <SessionMentionMenu
              loaded={sessionIndex !== null}
              matches={hashMatches}
              activeIndex={hashActiveIndex}
              itemRefs={hashItemRefs}
              onPick={applyHashCompletion}
              onHover={setHashActiveIndex}
            />
          )}
          {atMenuOpen && atQuery !== null && !extensionUiOpen && (() => {
            const indexLoading = fileIndexLoading && (!fileIndex || fileIndex.cwd !== cwd);
             const matchCountLabel = atMatches.length === 1 ? t("chat.match") : t("chat.matches", { count: atMatches.length });
            // With a truncated index, local results are provisional — the
            // debounced server search over the full listing replaces them.
            const truncatedHint = fileIndex?.truncated && !serverResultInUse
               ? (atQuery.query ? t("chat.searchingAll") : t("chat.indexTruncated"))
              : "";
            return (
              <div
                ref={atMenuRef}
                className="native-popover app-menu app-suggestion-menu"
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: "calc(100% + 8px)",
                  zIndex: "var(--z-dropdown)",
                  background: "var(--bg)",
                  border: "var(--hairline) solid var(--border)",
                  borderRadius: "var(--radius-md)",
                  boxShadow: "var(--shadow-popover)",
                  overflow: "hidden",
                  boxSizing: "border-box",
                  display: "flex",
                  flexDirection: "column",
                  maxHeight: atMenuMaxHeight === null
                    ? "min(48vh, 400px)"
                    : `min(48vh, 400px, ${atMenuMaxHeight}px)`,
                }}
              >
                <div
                  style={{
                    padding: "8px 10px",
                    borderBottom: "var(--hairline) solid var(--border)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    fontSize: "var(--fs-micro)",
                    color: "var(--text-dim)",
                    flexShrink: 0,
                  }}
                >
                  <span>
                    {indexLoading ? t("chat.loadingFiles") : t("chat.files", { label: matchCountLabel, hint: truncatedHint })}
                  </span>
                   <span style={{ fontFamily: "var(--font-mono)" }}>{t("chat.tabEnter")}</span>
                </div>
                <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: 4 }}>
                  {!indexLoading && atMatches.length === 0 ? (
                    <div style={{ padding: "6px 8px", fontSize: "var(--fs-caption)", color: "var(--text-dim)" }}>
                       {needsServerSearch && !serverResultInUse ? t("chat.searching") : t("chat.noMatchingFiles")}
                    </div>
                  ) : (
                    atMatches.map((entry, index) => {
                      const active = index === atActiveIndex;
                      const name = entry.path.split("/").pop() ?? entry.path;
                      const dirPrefix = entry.path.slice(0, entry.path.length - name.length);
                      return (
                        <button
                          key={`${entry.isDir ? "d" : "f"}:${entry.path}`}
                          ref={(node) => {
                            atItemRefs.current[index] = node;
                          }}
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            applyAtCompletion(entry);
                          }}
                          onMouseEnter={() => setAtActiveIndex(index)}
                          style={{
                            width: "100%",
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            padding: "6px 8px",
                            border: "none",
                            borderRadius: "var(--radius-sm)",
                            background: active ? "var(--bg-selected)" : "none",
                            color: "var(--text)",
                            cursor: "pointer",
                            textAlign: "left",
                            fontSize: "var(--fs-body)",
                            fontFamily: "var(--font-mono)",
                          }}
                        >
                          <span style={{ flexShrink: 0, display: "flex", alignItems: "center" }}>
                            {entry.isDir ? <FolderIcon size={14} /> : getFileIcon(name, 14)}
                          </span>
                          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {dirPrefix && <span style={{ color: "var(--text-dim)" }}>{dirPrefix}</span>}
                            {name}
                            {entry.isDir && <span style={{ color: "var(--text-dim)" }}>/</span>}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })()}
          <ComposerOutbox items={queuedMessages?.pending ?? []} onAction={onQueuedMessageAction} />
          <div
            ref={composerRef}
            className="chat-composer"
            // Tints the card's hairline (native-theme.css): a shell command, or a
            // run that will take this message as a steer / follow-up.
            data-state={compact ? undefined : bashMode ? "bash" : undefined}
          >
          <div
            className="chat-composer-editor"
            style={{
              minWidth: 0,
              display: "flex",
              flexDirection: compact ? "column" : "row",
              gap: 8,
              alignItems: compact ? "stretch" : "center",
              background: "var(--bg)",
              borderRadius: compact ? 0 : 14,
              padding: compact ? 0 : isMobile ? "6px 6px 6px 12px" : "10px 10px 10px 14px",
              boxShadow: compact ? "none" : "var(--shadow-composer)",
              transition: "border-color var(--dur-base) var(--ease-native), background var(--dur-base) var(--ease-native), box-shadow var(--dur-base) var(--ease-native)",
            } as React.CSSProperties}
          >
          {/* Attaching is a content action, so it lives in the card with the
              text it goes with; the row below holds only session context. */}
          {!compact && (
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              title={t(!onAttachFiles ? "chat.attachImage" : "chat.attachFiles")}
              aria-label={t(!onAttachFiles ? "chat.attachImage" : "chat.attachFiles")}
              className="native-toolbar-button composer-attach-button"
              data-active={attachedImages.length > 0 || attachedFiles.length > 0 || undefined}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <line x1="12" y1="5" x2="12" y2="19" />
                <line x1="5" y1="12" x2="19" y2="12" />
              </svg>
            </button>
          )}
          <textarea
            ref={textareaRef}
            className="chat-input-textarea"
            dir="auto"
            aria-label={compact ? t("chat.askInSideChat") : undefined}
            value={value}
            onChange={(e) => {
              valueRef.current = e.target.value;
              setValue(e.target.value);
              promptOptimize.notifyDraftChanged();
              updateAtQuery(e.target.value, e.target.selectionStart);
              updateHashQuery(e.target.value, e.target.selectionStart);
            }}
            onSelect={(e) => {
              const el = e.currentTarget;
              updateAtQuery(el.value, el.selectionStart);
              updateHashQuery(el.value, el.selectionStart);
            }}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              isComposingRef.current = false;
              lastCompositionEndAtRef.current = Date.now();
              const el = e.currentTarget;
              updateAtQuery(el.value, el.selectionStart);
              updateHashQuery(el.value, el.selectionStart);
            }}
            onInput={handleInput}
            onPaste={handlePaste}
            placeholder={
              isCompacting
                ? t("chat.compactingPlaceholder")
                : isStreaming && (onSteer || onFollowUp)
                ? t("chat.queuePlaceholder")
                : isStreaming ? t("chat.agentPlaceholder")
                : isNarrow
                ? (t("chat.messagePlaceholderShort") || "Message…")
                : t("chat.messagePlaceholder")
            }
            rows={1}
            style={{
              flex: compact ? "none" : 1,
              minWidth: 0,
              width: "100%",
              background: "none",
              border: "none",
              outline: "none",
              resize: "none",
              color: "var(--text)",
              fontSize: "var(--chat-content-font-size, 14px)",
              lineHeight: 1.6,
              fontFamily: "inherit",
              minHeight: compact ? 96 : 24,
              maxHeight: 200,
              overflow: "auto",
            }}
          />

          {/* The / @ # triggers, kept out of the placeholder: shown faintly
              beside Send only while the card is focused and empty. */}
          {!compact && !isNarrow && !isStreaming && value.length === 0 && (
            <span className="composer-trigger-hint" aria-hidden="true">
              {t(chatOnly ? "chat.composerHintChatOnly" : "chat.composerHint")}
            </span>
          )}

          {(value.length > 0 || attachedImages.length > 0 || attachedFiles.length > 0) && (
            <button type="button" className="composer-clear-button"
              title={t("chat.clearDraft")} aria-label={t("chat.clearDraft")}
              onClick={() => {
                attachmentClearVersionRef.current += 1;
                clearInput();
                onClearDraft?.();
                textareaRef.current?.focus();
              }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
                <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7" />
              </svg>
            </button>
          )}
          {!compact && sessionId && (
            <PromptOptimizeButton
              controller={promptOptimize}
              canOptimize={isOptimizablePrompt(value) && !isStreaming}
            />
          )}
          {isStreaming && onSideChat && (
            <button
              type="button"
              className="composer-clear-button composer-side-chat-button"
              onClick={sendToSideChat}
              disabled={!value.trim() || attachedImages.length > 0}
              title={t("chat.sideChatHint")}
              aria-label={t("chat.sideChat")}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 12a8 8 0 0 1-8 8H5.5a2 2 0 0 1-1.4-3.4A8 8 0 1 1 21 12z" /><path d="M13 8.5v7M9.5 12h7" />
              </svg>
            </button>
          )}
          <button
            type="button"
            className={compact ? "native-primary-button" : "native-primary-button composer-send-button"}
            data-action={showStop ? "stop" : isStreaming ? "queue" : "send"}
            onClick={showStop ? onAbort : isStreaming ? () => void sendQueued(onFollowUp ? "followup" : "steer") : handleSend}
            disabled={!showStop && (!canSend || (isStreaming && !onFollowUp && !onSteer))}
            title={t(showStop ? "chat.stopAgent" : isStreaming ? "chat.queueMessage" : "chat.send")}
            aria-label={t(showStop ? "chat.stopAgent" : isStreaming ? "chat.queueMessage" : "chat.send")}
            style={{ flexShrink: 0, alignSelf: "flex-end", ...(compact ? { display: "flex", alignItems: "center", gap: 6 } : null) }}
          >
            {showStop ? (
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5" /></svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <line x1="8" y1="13" x2="8" y2="3.5" /><polyline points="3.5 7.5 8 3 12.5 7.5" />
              </svg>
            )}
            {compact && t(showStop ? "chat.stop" : "chat.send")}
          </button>
          </div>
          {/* Session controls sit below the input card, not inside it. */}
          </div>

        {/* Bash mode status label */}
        {bashMode && (
          <div className="text-xs px-2 py-1" style={{ color: bashExcluded ? "var(--text-muted)" : "var(--success)", marginTop: 4 }}>
             {t("chat.shell")} · {bashExcluded ? t("chat.outputLocal") : t("chat.outputModel")}
          </div>
        )}

        {/* Bottom bar: left | center (context) | right */}
        {!compact && <div className="chat-composer-controls" style={{
          marginTop: 6,
          display: isNarrow ? "grid" : "flex",
          gridTemplateColumns: isNarrow ? "minmax(0, 1fr) auto" : undefined,
          alignItems: "center",
          gap: 6,
        }}>

          {/* LEFT: project context + model selector (idle) or steer/followup toggle (streaming) */}

          <div className="composer-context-controls" style={{ flex: "0 1 auto", minWidth: 0, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 2 }}>
            {projectLabel && (
              <ComposerProjectChip
                menuRef={projectDropdownRef}
                open={projectDropdownOpen}
                onOpenChange={setProjectDropdownOpen}
                // On a phone the owner prefix ate the whole chip ("you…"); the folder name is what identifies it.
                label={isNarrow ? projectLabel.split("/").pop() || projectLabel : projectLabel}
                projectPath={projectPath}
                maxWidth={isNarrow ? 112 : isCompact ? 120 : 170}
                projectOptions={projectOptions}
                onProjectChange={onProjectChange}
                onSelectProject={onSelectProject}
              />
            )}
            {/* /goal 快捷按钮：打开「新建目标」弹窗（条件 + 按计划重复），对齐 Alma 的
                形态。放在团队按钮左边（用户要求的顺序）。确认后弹窗只产出一条
                `/goal …` 文本，仍由 composer 的发送链路交给 goal 扩展处理 ——
                这里不写盘、不调接口。
                只显示靶心图标、不带文字：图标本身已经说明是「目标」，带文字的按钮在窄屏
                会把底部这一行挤到溢出（模型按钮因此被盖住、点不到，e2e 实测）。 */}
            {goalShortcutVisible && (
              <button
                type="button"
                className="composer-goal-button"
                title={t("composer.goalHint")}
                aria-label={t("composer.goalHint")}
                onClick={() => setGoalDialogOpen(true)}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="9" />
                  <circle cx="12" cy="12" r="4" />
                  <circle cx="12" cy="12" r="1" fill="currentColor" />
                </svg>
              </button>
            )}
            {/* A2: Agent Team switch. Hidden only in a subagent/member session or under
                Lean mode (whole row gone); greyed and leading to Settings when the feature
                is off globally or the session is chat-only. */}
            {showTeamToggle && (
              <AgentTeamToggle
                armed={armed}
                available={teamAvailable}
                disabledReason={teamUnavailableReason}
                onToggle={handleTeamToggle}
                onOpenSettings={onOpenSettings ? () => onOpenSettings() : undefined}
              />
            )}
            {/* Model selector — always usable; a switch during a run applies from the run's next request (busy only while a switch is pending) */}
            {(modelOptions.length > 0 || model || modelError) && onModelChange && (
              <ModelSelector
                options={modelOptions}
                value={model}
                onChange={onModelChange}
                busy={modelSwitching}
                isAutoSelection={isAutoModelSelection}
                defaultValue={defaultModel}
                onSetDefault={onSetDefaultModel}
              />
            )}
            {/* 命令审批档位快捷入口：只读写档位，取数与请求都在组件内部。 */}
            <ApprovalModeIndicator />
            {/* A virtual model routes each request; show where the latest response went, like pi's footer. */}
            {routedModel && routedModelName && (
              <span
                className="routed-model-hint"
                title={t("chat.routedModelHint", { model: `${routedModel.provider}/${routedModel.id}${routedModel.thinkingLevel ? ` • ${routedModel.thinkingLevel}` : ""}` })}
              >
                → {routedModelName}{routedModel.thinkingLevel && !isNarrow ? ` • ${routedModel.thinkingLevel}` : ""}
              </span>
            )}
            <ContextUsageRing
              contextUsage={contextUsage}
              sessionStats={sessionStats}
              onOpenStats={onSessionStatsPanelOpen}
              compactionLimits={compactionLimits}
              onCompact={canCompactNow ? onCompact : undefined}
              onAbortCompaction={onAbortCompaction}
              isCompacting={isCompacting}
              // The auto-compaction switch moved here from the session menu: the
              // popover already quotes the threshold it controls.
              autoCompaction={automation && automation.autoCompactionEnabled !== null && onSetAutomation
                ? {
                  enabled: automation.autoCompactionEnabled,
                  onChange: (next: boolean) => onSetAutomation({ autoCompaction: next }),
                }
                : null}
            />
            {/* tok/s 就在上下文用量环（也就是「自动压缩」那一块）旁边：操作者看速度
                时眼睛本来就在这行，不再单独占输入框下面一行。 */}
            {streamingStore && <StreamingRateLine store={streamingStore} variant="inline" />}
          </div>

          {/* spacer */}
          {!isNarrow && <div style={{ flex: 1 }} />}

          {/* RIGHT: thinking + tools preset + compact + sound (idle) | Stop + sound (streaming) */}
          <div ref={controlsMenuRef} style={{
            flex: "0 0 auto",
            display: "flex",
            alignItems: "center",
            justifyContent: "flex-end",
            position: "relative",
            marginLeft: isNarrow ? 0 : "auto",
          }}>
            {isNarrow && (
              <button
                type="button"
                 title={controlsMenuOpen ? undefined : t("chat.moreControls")}
                 aria-label={t("chat.moreControls")}
                aria-expanded={controlsMenuOpen}
                aria-hidden={controlsMenuOpen || undefined}
                tabIndex={controlsMenuOpen ? -1 : undefined}
                className="native-toolbar-button"
                onClick={() => {
                  setControlsMenuOpen(true);
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: "var(--control-h-lg)",
                  height: "var(--control-h-lg)",
                  padding: 0,
                  borderRadius: "var(--radius-md)",
                  cursor: controlsMenuOpen ? "default" : "pointer",
                  visibility: controlsMenuOpen ? "hidden" : "visible",
                  pointerEvents: controlsMenuOpen ? "none" : "auto",
                }}
              >
                {/* An icon like its neighbours; the label stays in title/aria-label. */}
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0" />
                  <circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" />
                </svg>
              </button>
            )}
            <div style={{
              display: isNarrow ? (controlsMenuOpen ? "flex" : "none") : "flex",
              alignItems: "center",
              gap: isNarrow ? 1 : 2,
              ...(isNarrow ? {
                position: "absolute",
                right: 0,
                bottom: 0,
                zIndex: 60,
                padding: 1,
                width: "max-content",
                maxWidth: "calc(100vw - 32px)",
                flexWrap: "nowrap",
                justifyContent: "flex-end",
                border: "var(--hairline) solid color-mix(in srgb, var(--border) 72%, transparent)",
                borderRadius: "var(--radius-lg)",
                background: "color-mix(in srgb, var(--bg-panel) 92%, var(--bg))",
                boxShadow: "var(--shadow-popover)",
                backdropFilter: "blur(10px)",
              } : null),
            }}>
            {/* Keep reasoning and Config as separate, consistent option menus. */}
            {(onThinkingLevelChange || chatOnly) && (
              <div ref={thinkingDropdownRef} style={{ position: "relative" }}>
                <button
                  className="native-toolbar-button"
                  onClick={() => setThinkingDropdownOpen((v) => !v)}
                  title={runSettingsTitle}
                  aria-label={t("chat.changeReasoningLabel")}
                  aria-haspopup="listbox"
                  aria-expanded={thinkingDropdownOpen}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
                    padding: (isCompact && !controlsMenuOpen) ? "0 6px" : "8px 12px",
                    width: (isCompact && !controlsMenuOpen) ? 32 : undefined,
                    height: "var(--control-h-lg)",
                    background: thinkingDropdownOpen ? "var(--bg-hover)" : "none",
                    border: "none",
                    borderRadius: "var(--radius-md)",
                    color: "var(--text-muted)",
                    cursor: "pointer",
                    fontSize: "var(--fs-caption)",
                    transition: "background var(--dur-fast) var(--ease-native), color var(--dur-fast) var(--ease-native)",
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <line x1="4" y1="7" x2="14" y2="7" /><line x1="18" y1="7" x2="20" y2="7" /><circle cx="16" cy="7" r="2" />
                    <line x1="4" y1="17" x2="6" y2="17" /><line x1="10" y1="17" x2="20" y2="17" /><circle cx="8" cy="17" r="2" />
                  </svg>
                  {(!isCompact || controlsMenuOpen) && <span style={{ whiteSpace: "nowrap" }}>{runSettingsLabel}</span>}
                </button>
                {thinkingDropdownOpen && (() => {
                  const vh = typeof window !== "undefined" ? window.visualViewport?.height ?? window.innerHeight : 800;
                  const maxH = Math.max(120, vh * 0.6);
                  return (
                  <div className="native-popover app-menu composer-run-menu" role="listbox" style={{
                    position: "absolute",
                    bottom: "calc(100% + 6px)",
                    ...(isMobile ? { left: 0 } : { right: 0 }),
                    zIndex: "var(--z-dropdown)",
                    overflow: "hidden", minWidth: 240,
                    maxHeight: maxH, display: "flex", flexDirection: "column",
                  }}>
                    <div className="app-menu-list">
                    {onThinkingLevelChange && (
                      <>
                      <div className="composer-menu-heading">{t("chat.reasoningHeading")}</div>
                      {THINKING_LEVELS.filter((lvl) => {
                        if (!availableThinkingLevels) return true;
                        if (lvl === "auto") return true;
                        return availableThinkingLevels.includes(lvl);
                      }).map((lvl) => {
                        const isActive = lvl === "auto"
                          ? isAutoThinkingSelection
                          : !isAutoThinkingSelection && resolvedThinkingLevel === lvl;
                        const desc = t(THINKING_LEVEL_DESC_KEYS[lvl]);
                        const mappedVal = (lvl !== "auto" && thinkingLevelMap) ? thinkingLevelMap[lvl] : undefined;
                        const displayLabel = (mappedVal != null && mappedVal !== lvl) ? mappedVal : lvl;
                        const showOriginal = mappedVal != null && mappedVal !== lvl;
                        return (
                          <SelectorRow
                            key={lvl}
                            active={isActive}
                            onSelect={() => {
                              setThinkingDropdownOpen(false);
                              if (lvl === "auto") {
                                if (!isAutoThinkingSelection) onThinkingLevelChange("auto");
                                return;
                              }
                              if (!isActive || isAutoThinkingSelection) onThinkingLevelChange(lvl);
                            }}
                            gutter={Boolean(onSetDefaultThinkingLevel)}
                            star={onSetDefaultThinkingLevel && lvl !== "auto"
                              ? {
                                  isDefault: savedDefaultThinkingLevel === lvl,
                                  saveLabel: t("chat.saveDefaultThinking"),
                                  defaultLabel: t("chat.defaultThinking"),
                                  onSave: () => {
                                    onSetDefaultThinkingLevel(lvl);
                                  },
                                }
                              : undefined}
                          >
                            <span style={{ flex: 1 }}>
                              {displayLabel}
                              {showOriginal && <span style={{ fontSize: "var(--fs-micro)", color: "var(--text-dim)", fontFamily: "var(--font-mono)", marginLeft: 5 }}>({lvl})</span>}
                            </span>
                            <span style={{ fontSize: "var(--fs-micro)", color: "var(--text-dim)", marginLeft: 8 }}>{desc}</span>
                          </SelectorRow>
                        );
                      })}
                      </>
                    )}

                    {chatOnly && (
                      <>
                        <div className="composer-menu-heading" data-separated={onThinkingLevelChange ? true : undefined}>
                          {t("chat.toolsHeading")}
                        </div>
                        <ChatAccessRows
                          access={chatAccess}
                          onToggleUnlocked={(next) => {
                            setThinkingDropdownOpen(false);
                            onToggleChatUnlocked?.(next);
                          }}
                        />
                      </>
                    )}
                    </div>
                  </div>
                  );
                })()}
              </div>
            )}

            {/* Manual compaction lives in the session menu below; an active one
                (manual or auto, mid-run included) stays in the row so it is
                visible and can be stopped. */}
            {onCompact && isCompacting && (
              <div style={{ position: "relative" }}>
                <button
                  className="native-toolbar-button"
                  onClick={onAbortCompaction}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                    padding: (isCompact && !controlsMenuOpen) ? "0 6px" : "8px 12px",
                    width: (isCompact && !controlsMenuOpen) ? 32 : undefined,
                    height: "var(--control-h-lg)",
                    background: "color-mix(in srgb, var(--danger) 8%, transparent)",
                    border: "none",
                    borderRadius: "var(--radius-md)",
                    color: "var(--danger)",
                    cursor: "pointer",
                    fontSize: "var(--fs-caption)", opacity: 1,
                    transition: "background var(--dur-fast) var(--ease-native), color var(--dur-fast) var(--ease-native)",
                  }}
                   title={t("chat.stopCompaction")}
                   aria-label={t("chat.stopCompaction")}
                >
                  <svg width="12" height="12" viewBox="0 0 10 10" fill="none"><rect x="2" y="2" width="6" height="6" rx="1" fill="currentColor" /></svg>{(!isCompact || controlsMenuOpen) && <span style={{ whiteSpace: "nowrap" }}>{summarizationRetry ? t("chat.compactingRetry", { attempt: summarizationRetry.attempt, max: summarizationRetry.maxAttempts }) : t("chat.compacting")}</span>}
                </button>
              </div>
            )}

            {onToolPresetChange && (
              <div ref={toolDropdownRef} style={{ position: "relative" }}>
                <button
                  className="native-toolbar-button"
                  onClick={() => !isStreaming && setToolDropdownOpen((v) => !v)}
                  disabled={isStreaming}
                  title={t("chat.changeToolPreset") + `: ${toolPresetLabel}`}
                  aria-label={t("chat.changeToolPreset")}
                  aria-haspopup="listbox"
                  aria-expanded={toolDropdownOpen}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                    padding: (isCompact && !controlsMenuOpen) ? "0 6px" : "8px 12px",
                    width: (isCompact && !controlsMenuOpen) ? 32 : undefined,
                    height: "var(--control-h-lg)",
                    background: toolDropdownOpen ? "var(--bg-hover)" : "none",
                    border: "none",
                    borderRadius: "var(--radius-md)",
                    color: "var(--text-muted)",
                    cursor: isStreaming ? "not-allowed" : "pointer",
                    fontSize: "var(--fs-caption)",
                    opacity: isStreaming ? 0.5 : 1,
                    transition: "background var(--dur-fast) var(--ease-native), color var(--dur-fast) var(--ease-native)",
                  }}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
                  </svg>
                  {(!isCompact || controlsMenuOpen) && <span style={{ whiteSpace: "nowrap" }}>{toolPresetLabel}</span>}
                </button>
                {toolDropdownOpen && (() => {
                  const vh = typeof window !== "undefined" ? window.visualViewport?.height ?? window.innerHeight : 800;
                  const maxH = Math.max(120, vh * 0.6);
                  const vw = window.innerWidth;
                  const width = Math.min(304, vw - 32);
                  const anchorRight = toolDropdownRef.current?.getBoundingClientRect().right ?? vw - 16;
                  const left = Math.max(16, Math.min(anchorRight - width, vw - width - 16));
                  return (
                  <div className="native-popover app-menu composer-tool-menu" role="listbox" aria-label={t("chat.changeToolPreset")} style={{
                    position: "absolute", bottom: "calc(100% + 6px)", right: anchorRight - left - width,
                    zIndex: "var(--z-dropdown)", background: "var(--bg)", border: "var(--hairline) solid var(--border)",
                    borderRadius: "var(--radius-md)", boxShadow: "var(--shadow-popover)",
                    overflow: "hidden", minWidth: 120,
                    maxHeight: maxH, display: "flex", flexDirection: "column",
                  }}>
                    <div className="app-menu-list">
                    {TOOL_PRESETS.map((lvl) => {
                      const preset = TOOL_PRESET_MAP[lvl];
                      const isActive = (toolPreset ?? "configured") === preset;
                      let desc: string;
                      if (lvl === "configured") desc = t("chat.configuredTools");
                      else if (lvl === "chat-only") desc = t("chat.chatOnly");
                      else if (lvl === "read-only") desc = t("chat.readOnlyTools", { count: 4 });
                      else if (lvl === "default") desc = t("chat.builtInTools", { count: 4 });
                      else desc = t("chat.allBuiltInTools");
                      return (
                        <SelectorRow
                          key={lvl}
                          active={isActive}
                          onSelect={() => { setToolDropdownOpen(false); if (!isActive) onToolPresetChange(preset); }}
                        >
                          <span className="app-menu-copy">
                            <span>{t(`chat.toolPresetName.${lvl}`)}</span>
                            <small>{desc}</small>
                          </span>
                        </SelectorRow>
                      );
                    })}
                    </div>
                  </div>
                  );
                })()}
              </div>
            )}

            {(automationKnown || canCompactNow) && (
              <SessionAutomationMenu
                menuRef={automationDropdownRef}
                open={automationDropdownOpen}
                onOpenChange={setAutomationDropdownOpen}
                alignLeft={isMobile}
                automation={automationKnown ? automation : undefined}
                onSetAutomation={onSetAutomation}
                onCompact={canCompactNow ? onCompact : undefined}
              />
            )}

            {isNarrow && controlsMenuOpen && (
              <button
                type="button"
                 title={t("chat.collapseControls")}
                 aria-label={t("chat.collapseControls")}
                aria-expanded={true}
                onClick={() => {
                  setThinkingDropdownOpen(false);
                  setControlsMenuOpen(false);
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 36,
                  height: "var(--control-h-lg)",
                  padding: 0,
                  marginLeft: 0,
                  borderRadius: "0 var(--radius-md) var(--radius-md) 0",
                  cursor: "pointer",
                }}
                className="composer-controls-close"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            )}
            </div>
          </div>

        </div>}
        </div>
      </div>
      {/* A6: one-time cost confirmation before the first arm. */}
      <AgentTeamCostDialog
        open={teamCostDialogOpen}
        onConfirm={() => { setTeamCostDialogOpen(false); armAgentTeam(teamScope); }}
        onCancel={() => setTeamCostDialogOpen(false)}
      />
      {/* /goal「新建目标」弹窗：确认后走与手打一致的发送链路（命令类消息不会被团队包装），
          并保留输入框里的草稿 —— 用户是在弹窗里起目标，不是要清掉正在写的东西。 */}
      <GoalCreateDialog
        open={goalDialogOpen}
        onSubmit={(command) => {
          setGoalDialogOpen(false);
          // 正在跑 / 工作区不可用时不发：与 handleSend 同一道闸，避免命令被悄悄丢掉。
          if (isStreaming || workspaceUnavailable) return;
          onAudioUnlock?.();
          onSend(command);
        }}
        onCancel={() => setGoalDialogOpen(false)}
      />
    </fieldset>
  );
}));
