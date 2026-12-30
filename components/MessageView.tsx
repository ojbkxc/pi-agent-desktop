"use client";

import { memo, useState, useRef, useEffect, useLayoutEffect, useMemo, useId, type CSSProperties } from "react";
import ReactMarkdown from "react-markdown";
import { MarkdownBody } from "./MarkdownBody";
import { ImagePreview } from "./ImagePreview";
import { ThinkingIcon } from "./ThinkingIcon";
import { ConversationMessageFooter, MessageCopyButton } from "./ConversationMessageFooter";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useDiffViewMode } from "@/hooks/useDiffViewMode";
import { useProcessThinking } from "@/hooks/useProcessThinking";
import { parseCompactionSummary } from "@/lib/compaction-summary";
import { getAssistantErrorMessage, getThinkingPreview, hasAssistantAnswer, isAssistantAborted, isAssistantTruncated, isEmptyThinkingBlock, showsStepThinking } from "@/lib/message-display";
import { isThinkingLevelRefusal, refusalAllowedValues } from "@/lib/thinking-level-error";
import { diffGapLabel, parseUnifiedPatch, type SplitDiffCell, type SplitDiffFile, type SplitDiffGap } from "@/lib/patch";
import type { FileLinkTarget } from "@/lib/file-links";
import { stripAnsi } from "@/lib/ansi";
import { shortenPath } from "@/lib/display-path";
import { applyPatchPreviewToFiles, applyPatchResultHasFailures, extractApplyPatchPaths, getApplyPatchInputText, parseApplyPatchInput } from "@/lib/apply-patch";
import { editPreviewFile } from "@/lib/edit-preview";
import { toolFieldsOfInput, type ToolField } from "@/lib/tool-fields";
import { isApplyPatchToolName, isEditToolName, isWriteToolName } from "@/lib/tool-names";
import { formatToolSummary, summarizeToolCalls, toolCategory, toolGroupCategory, toolVerbKey } from "@/lib/tool-groups";
import { isToolCallExpanded, setToolCallExpanded } from "@/lib/tool-call-expansion";
import { isThinkingExpandedByDefault, THINKING_EXPANDED_EVENT } from "@/lib/thinking-expansion-preference";
import { TurnWrittenFiles } from "./TurnWrittenFiles";
import type { WrittenFile } from "@/lib/turn-written-files";
import { formatTurnDuration } from "@/lib/turn-duration";
import { formatBytes } from "@/lib/format-units";
import { skillExpansionToCommand } from "@/lib/slash-display";
import { splitAttachedFiles } from "@/lib/chat-attachments";
import { userImageDisplayText } from "@/lib/user-image-display";
import { AttachedFileList } from "./AttachedFileList";
import { SavedFileCard, isSavedFileInfo } from "./SavedFileCard";
import type { SubagentToolDetails } from "@/lib/subagent-extension";
import { CODEMODE_TOOL_NAME, codemodeCalls, codemodeScript, codemodeScriptPreview, stripCodemodeHeader } from "@/lib/codemode-view";
import { CodemodeCallList } from "./CodemodeToolView";
import { parseStreamingJson } from "@earendil-works/pi-ai/utils/json-parse";
import { imageSource, resultImageFileName } from "@/lib/result-image";
import { mcpToolLabel, prettyMcpResultText } from "@/lib/mcp-tool-display";
import { stripAgentTeamRequest } from "@/lib/agent-team-request";
import { AgentTeamChip } from "./AgentTeams/AgentTeamChip";
import { AGENT_TEAM_CREATE_TOOL_NAME, AGENT_TEAM_DELETE_TOOL_NAME, AgentTeamDeleteCard, AgentTeamInlineCard } from "./AgentTeams/AgentTeamInlineCard";
import type {
  AgentMessage,
  UserMessage,
  AssistantMessage,
  CustomMessage,
  ToolResultMessage,
  BashExecutionMessage,
  AssistantContentBlock,
  TextContent,
  ImageContent,
  ToolCallContent,
  ThinkingContent,
} from "@/lib/types";

// CJK chars ~1 token each (GLM/DeepSeek/GPT-o200k); other chars ~4 chars/token.
const CJK_PATTERN = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}\uac00-\ud7af]/u;
function estimateTokens(text: string): number {
  let cjk = 0;
  let rest = 0;
  for (const ch of text) {
    if (CJK_PATTERN.test(ch)) cjk++;
    else rest++;
  }
  return cjk + rest / 4;
}



interface TokenEstimateCacheEntry {
  text: string;
  tokens: number;
}

export function getTokenEstimateText(block: AssistantContentBlock): string | null {
  if (block.type === "text") return block.text;
  if (block.type === "thinking") return block.thinking;
  if (block.type === "toolCall") return block.rawInput ?? JSON.stringify(block.input ?? {}) ?? "";
  return null;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function estimateUpdatedTokens(previous: TokenEstimateCacheEntry | undefined, text: string): number {
  if (!previous || !text.startsWith(previous.text)) return estimateTokens(text);

  let baseTokens = previous.tokens;
  let suffixStart = previous.text.length;
  // A streamed delta can complete a surrogate pair that was counted as two
  // non-CJK code points in the previous update.
  if (
    suffixStart > 0
    && suffixStart < text.length
    && isHighSurrogate(previous.text.charCodeAt(suffixStart - 1))
    && isLowSurrogate(text.charCodeAt(suffixStart))
  ) {
    baseTokens -= 1 / 4;
    suffixStart--;
  }
  return baseTokens + estimateTokens(text.slice(suffixStart));
}

const MAX_THINKING_CACHE_ENTRIES = 100;
const thinkingContentCache = new Map<string, Promise<string>>();

// Messages larger than this skip markdown rendering entirely. react-markdown +
// KaTeX + syntax highlighting on multi-hundred-KB payloads (e.g. pasted HAR or
// log dumps) freezes the browser main thread.
const MAX_MARKDOWN_CHARS = 100_000;

/**
 * MarkdownBody with an oversized-content guard: huge messages render as a
 * click-to-reveal plain-text <pre> instead of running the markdown pipeline.
 */
function SafeMarkdownBody({ children, className, ...props }: React.ComponentProps<typeof MarkdownBody>) {
  const { t } = useI18n();
  const [showRaw, setShowRaw] = useState(false);

  if (children.length <= MAX_MARKDOWN_CHARS) {
    return <MarkdownBody className={className} {...props}>{children}</MarkdownBody>;
  }
  if (!showRaw) {
    return (
      <button
        onClick={() => setShowRaw(true)}
        style={{
          display: "block",
          width: "100%",
          margin: "4px 0",
          padding: "7px 10px",
          border: "var(--hairline) solid var(--border)",
          borderRadius: "var(--radius-sm)",
          background: "var(--bg-panel)",
          color: "var(--text-muted)",
          cursor: "pointer",
          fontSize: "var(--fs-caption)",
          textAlign: "left",
        }}
      >
        ⚠ {t("i18n.largeMessageReveal", { size: formatBytes(children.length) })}
      </button>
    );
  }
  return (
    <div className={className} style={{ maxHeight: 420, overflow: "auto", fontSize: "calc(12px + var(--chat-font-size-offset, 0px))", lineHeight: 1.5 }}>
      <pre
        style={{
          margin: 0,
          padding: "8px 10px",
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          fontFamily: "var(--font-mono)",
          color: "var(--text-muted)",
        }}
      >
        {children}
      </pre>
    </div>
  );
}

// Cap the user "sent" bubble's height so an abnormally long message does not
// push the conversation off screen; overflow scrolls inside the bubble.
const USER_BUBBLE_MAX_HEIGHT = 300;

function loadThinkingContent(sessionId: string, entryId: string, blockIndex: number): Promise<string> {
  const key = `${sessionId}:${entryId}:${blockIndex}`;
  const cached = thinkingContentCache.get(key);
  if (cached) {
    thinkingContentCache.delete(key);
    thinkingContentCache.set(key, cached);
    return cached;
  }

  const request = fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}/thinking?blockIndex=${blockIndex}`,
  ).then(async (response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json() as { thinking?: unknown };
    if (typeof data.thinking !== "string") throw new Error("Invalid thinking response");
    return data.thinking;
  }).catch((error) => {
    thinkingContentCache.delete(key);
    throw error;
  });

  thinkingContentCache.set(key, request);
  if (thinkingContentCache.size > MAX_THINKING_CACHE_ENTRIES) {
    const oldestKey = thinkingContentCache.keys().next().value;
    if (oldestKey) thinkingContentCache.delete(oldestKey);
  }
  return request;
}

interface Props {
  message: AgentMessage;
  isStreaming?: boolean;
  /**
   * The run this message belongs to is still going: a tool call without a
   * result yet is waiting or executing (the assistant message ends before its
   * parallel tools finish), not interrupted.
   */
  toolsPending?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  /** All toolCallIds present in committed assistant messages. An orphaned
   * tool_result (no matching toolCall — e.g. a late arrival after abort) has no
   * inline home and renders its own standalone card instead of vanishing. */
  knownToolCallIds?: Set<string>;
  modelNames?: Record<string, string>;
  cwd?: string;
  onOpenFile?: (filePath: string, target?: FileLinkTarget) => void;
  onOpenSession?: (sessionId: string) => void;
  entryId?: string;
  searchBlock?: AssistantContentBlock;
  /** `message` as the composer takes it back: pi's /fork puts the forked message in the editor. */
  onFork?: (entryId: string, message: UserMessage) => void;
  forking?: boolean;
  onEditContent?: (message: UserMessage, entryId: string) => void;
  /** Shared with MessageView so the disabled reason can travel with the button. */
  editDisabled?: boolean;
  onCancelEdit?: () => void;
  isEditing?: boolean;
  showTimestamp?: boolean;
  /**
   * Leave out the model name: the turn's step before this one came from the
   * same model (ChatWindow decides; the final answer always keeps it).
   */
  hideModel?: boolean;
  prevTimestamp?: number;
  sessionId?: string;
  /**
   * Files this turn wrote, derived by the caller from the whole turn's
   * successful write/edit tool calls. ChatWindow computes this because the
   * saved-message path splits tool calls into their own entries, leaving the
   * final answer text-only.
   */
  writtenFiles?: WrittenFile[];
  /** The whole turn's time, for a final answer with no process details to show it. */
  turnDurationMs?: number;
  onCompact?: () => void;
  isCompacting?: boolean;
  compactError?: string | null;
  /** Opens Settings › Models on this provider/model (a refused thinking level's error). */
  onOpenModelSettings?: (provider: string, modelId: string) => void;
}

export function getModelDisplayName(
  provider: string,
  responseModel: string,
  modelNames?: Record<string, string>,
): string {
  const normalizedProvider = provider.toLowerCase();
  const normalizedResponse = responseModel.toLowerCase();
  const configured = Object.entries(modelNames ?? {}).flatMap(([key, name]) => {
    const separator = key.indexOf(":");
    return separator > 0 && key.slice(0, separator).toLowerCase() === normalizedProvider
      ? [{ id: key.slice(separator + 1).toLowerCase(), name }]
      : [];
  });
  return configured.find((model) => model.id === normalizedResponse)?.name
    ?? configured.find((model) => normalizedResponse.endsWith(`/${model.id}`))?.name
    ?? Object.entries(modelNames ?? {}).find(([key]) => key.toLowerCase() === normalizedResponse)?.[1]
    ?? `${provider}/${responseModel}`;
}

// Dates follow the app language, not the OS locale, so an English UI never
// shows "10月31日" (and vice versa).
function formatTime(ts?: number, locale?: string): string | null {
  if (!ts) return null;
  const d = new Date(ts);
  const now = new Date();
  const isToday = d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const time = d.toLocaleTimeString(locale ?? [], { hour: "2-digit", minute: "2-digit" });
  if (isToday) return time;
  const date = d.toLocaleDateString(locale ?? [], { month: "short", day: "numeric", year: d.getFullYear() !== now.getFullYear() ? "numeric" : undefined });
  return `${date} ${time}`;
}

export function replaceUserMessageText(message: UserMessage, text: string): UserMessage {
  if (typeof message.content === "string") return { ...message, content: text };

  const content: Array<TextContent | ImageContent> = [];
  let replaced = false;
  for (const block of message.content) {
    if (block.type !== "text") {
      content.push(block);
      continue;
    }
    if (!replaced) {
      content.push({ ...block, text });
      replaced = true;
    }
  }
  if (!replaced) content.unshift({ type: "text", text });
  return { ...message, content };
}

function haveSameRelevantToolResults(
  message: AgentMessage,
  previous: Map<string, ToolResultMessage> | undefined,
  next: Map<string, ToolResultMessage> | undefined,
): boolean {
  if (previous === next || message.role !== "assistant") return true;
  for (const block of (message as AssistantMessage).content ?? []) {
    if (block.type === "toolCall" && previous?.get(block.toolCallId) !== next?.get(block.toolCallId)) {
      return false;
    }
  }
  return true;
}

export const MessageView = memo(function MessageView({ message, isStreaming, toolsPending, toolResults, knownToolCallIds, modelNames, cwd, onOpenFile, onOpenSession, entryId, searchBlock, onFork, forking, onEditContent, editDisabled, onCancelEdit, isEditing, showTimestamp, hideModel, prevTimestamp, sessionId, writtenFiles, turnDurationMs, onCompact, isCompacting, compactError, onOpenModelSettings }: Props) {
  if (message.role === "user") {
    return <UserMessageView message={message as UserMessage} cwd={cwd} onOpenFile={onOpenFile} entryId={entryId} onFork={onFork} forking={forking} onEditContent={onEditContent} editDisabled={editDisabled} onCancelEdit={onCancelEdit} isEditing={isEditing} />;
  }
  if (message.role === "assistant") {
    return <AssistantMessageView message={message as AssistantMessage} isStreaming={isStreaming} toolsPending={toolsPending} toolResults={toolResults} modelNames={modelNames} cwd={cwd} onOpenFile={onOpenFile} onOpenSession={onOpenSession} showTimestamp={showTimestamp} hideModel={hideModel} prevTimestamp={prevTimestamp} sessionId={sessionId} entryId={entryId} searchBlock={searchBlock} writtenFiles={writtenFiles} turnDurationMs={turnDurationMs} onCompact={onCompact} isCompacting={isCompacting} compactError={compactError} onOpenModelSettings={onOpenModelSettings} />;
  }
  if (message.role === "toolResult") {
    // Paired tool_results render inline under their toolCall — skip standalone
    // rendering. An orphaned result (no assistant toolCall references its
    // toolCallId, e.g. a late arrival after abort) has no inline home, so render
    // a standalone collapsed card instead of vanishing (ISSUE-13).
    const result = message as ToolResultMessage;
    if (knownToolCallIds && result.toolCallId && !knownToolCallIds.has(result.toolCallId)) {
      return <StandaloneToolResultCard message={result} />;
    }
    return null;
  }
  if (message.role === "custom") {
    if ((message as CustomMessage).customType === "compaction") {
      return <CompactionMessageView message={message as CustomMessage} />;
    }
    if ((message as CustomMessage).customType === "branch_summary") {
      return <CompactionMessageView message={message as CustomMessage} kind="branch_summary" />;
    }
    return <CustomMessageView message={message as CustomMessage} cwd={cwd} onOpenFile={onOpenFile} />;
  }
  if (message.role === "bashExecution") {
    return <BashExecutionView message={message as BashExecutionMessage} sessionId={sessionId} />;
  }
  return null;
}, (prev, next) => {
  return prev.message === next.message
    && prev.isStreaming === next.isStreaming
    && prev.toolsPending === next.toolsPending
    && haveSameRelevantToolResults(prev.message, prev.toolResults, next.toolResults)
    && prev.knownToolCallIds === next.knownToolCallIds
    && prev.modelNames === next.modelNames
    && prev.cwd === next.cwd
    && prev.onOpenFile === next.onOpenFile
    && prev.onOpenSession === next.onOpenSession
    && prev.entryId === next.entryId
    && prev.searchBlock === next.searchBlock
    && prev.onFork === next.onFork
    && prev.forking === next.forking
    && prev.onEditContent === next.onEditContent
    && prev.onCancelEdit === next.onCancelEdit
    && prev.isEditing === next.isEditing
    // d5-4：editDisabled（=sessionBusy）在运行开始/结束间翻转，而被比较的其余
    // prop 对历史消息全部稳定——漏掉它会让「从此处编辑」在运行中保持可点样式，
    // 点进去会走被服务端拒绝的 navigate_tree。
    && prev.editDisabled === next.editDisabled
    && prev.showTimestamp === next.showTimestamp
    && prev.hideModel === next.hideModel
    && prev.prevTimestamp === next.prevTimestamp
    && prev.writtenFiles === next.writtenFiles
    && prev.sessionId === next.sessionId
    && prev.onCompact === next.onCompact
    && prev.isCompacting === next.isCompacting
    && prev.compactError === next.compactError
    && prev.onOpenModelSettings === next.onOpenModelSettings;
});

function UserMessageView({ message, cwd, onOpenFile, entryId, onFork, forking, onEditContent, editDisabled, onCancelEdit, isEditing }: {
  message: UserMessage;
  cwd?: string;
  onOpenFile?: (filePath: string, target?: FileLinkTarget) => void;
  entryId?: string;
  /** `message` as the composer takes it back: pi's /fork puts the forked message in the editor. */
  onFork?: (entryId: string, message: UserMessage) => void;
  forking?: boolean;
  onEditContent?: (message: UserMessage, entryId: string) => void;
  editDisabled?: boolean;
  onCancelEdit?: () => void;
  isEditing?: boolean;
}) {
  const { t, locale } = useI18n();
  const { copied, failed, copy } = useCopyFeedback();
  const [expanded, setExpanded] = useState(false);

  // Session files can hold `\r\n` or lone `\r` line endings (#680). Chrome renders
  // a lone `\r` as a space even in the pre-wrap command-args and raw-text views.
  // Copy uses this text too; the session file keeps the original endings.
  const imageBlocks: ImageContent[] =
    typeof message.content === "string"
      ? []
      : message.content.filter((b): b is ImageContent => b.type === "image");

  // SDK image normalization appends coordinate hints to persisted user text.
  // Project those out of display/copy and newly created edit drafts. The source
  // message and existing model context retain the exact original data.
  // The Agent Team switch wraps a message for the model (`lib/agent-team-request.ts`);
  // the bubble shows only what the user typed, so the block is stripped here too.
  // `requested` 记下这条消息当初是否请求了团队，气泡据此显示只读标记（模型可能没建成功，
  // 所以文案是「已请求团队」而不是「使用了团队」）。
  const { content: strippedUserText, requested: agentTeamRequested } = stripAgentTeamRequest((
    typeof message.content === "string"
      ? message.content
      : message.content
          .filter((b): b is TextContent => b.type === "text")
          .map((b) => b.text)
          .join("\n")
  ).replace(/\r\n?/g, "\n"));
  const content = userImageDisplayText(strippedUserText, imageBlocks.length);

  // Files attached in a chat travel inside the text; show them as chips, not a wall of text.
  const { text: bodyText, files: attachedFiles } = splitAttachedFiles(content);

  const commandText = skillExpansionToCommand(content);
  const commandSeparator = commandText?.search(/\s/) ?? -1;
  const commandName = commandText
    ? commandSeparator === -1 ? commandText : commandText.slice(0, commandSeparator)
    : "";
  const commandArgs = commandText && commandSeparator !== -1
    ? commandText.slice(commandSeparator + 1)
    : "";

  const time = formatTime(message.timestamp, locale);
  const canFork = !!entryId && !!onFork;
  const copyTarget = commandText ?? content;
  // Editing is a new user submission, not a replay of SDK transport metadata.
  // Build a copy with cleaned text while preserving every non-text attachment;
  // otherwise each edit/resend can accumulate another generated image hint.
  const editTarget = commandText || imageBlocks.length > 0
    ? replaceUserMessageText(message, commandText ?? content)
    : message;

  const imageBlocksNode = imageBlocks.length > 0 && (
    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: content ? 8 : 0 }}>
      {imageBlocks.map((img, i) => {
        const src = imageSource(img);
        return (
          <ImagePreview key={i} src={src} style={{ minWidth: 0, maxWidth: "100%" }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={src}
              alt=""
              style={{ maxWidth: "min(100%, 240px)", maxHeight: 240, borderRadius: "var(--radius-sm)", objectFit: "contain", display: "block", border: "var(--hairline) solid rgba(59,130,246,0.15)" }}
            />
          </ImagePreview>
        );
      })}
    </div>
  );
  const canEdit = !!entryId && !!onEditContent;
  const canCancelEdit = !!isEditing && !!onCancelEdit;
  const editBlocked = canEdit && editDisabled && !canCancelEdit;
  const editActionRef = useRef<HTMLButtonElement>(null);
  const copyActionsRef = useRef<HTMLDivElement>(null);
  const cancelFocus = useRef(false);
  useLayoutEffect(() => {
    if (canCancelEdit || !cancelFocus.current) return;
    cancelFocus.current = false;
    const action = editActionRef.current;
    // Cancel can finish while the session has become busy. Return to the
    // nearest available read-only control rather than a disabled edit button.
    if (action?.disabled && (document.activeElement === document.body || document.activeElement === action)) {
      copyActionsRef.current?.querySelector("button")?.focus({ preventScroll: true });
    }
  }, [canCancelEdit]);
  const editTitle = editBlocked
    ? t("i18n.editFromHereBusyTitle")
    : t("i18n.editFromHereTitle");
  const copyContent = () => {
    void copy(copyTarget);
  };

  return (
    <div
      className="message-user"
      style={{ marginBottom: 16, display: "flex", flexDirection: "column", alignItems: "flex-end" }}
    >
      <div className="conversation-user-bubble-frame">
        <div
          className={`message-user-bubble${isEditing ? " is-editing" : ""}`}
          style={{
            flex: 1,
            minWidth: 0,
            maxHeight: USER_BUBBLE_MAX_HEIGHT,
            overflowY: "auto",
          }}
        >
          {/* 这条消息当初请求了团队 → 气泡上给一个只读标记（历史重载也生效，因为团队块
              写在消息正文里）。只读：不传 onRemove。用「已请求团队」而非中性的「Agent Team」——
              模型可能没真建成功，不能让标记暗示团队一定建成了。 */}
          {agentTeamRequested && (
            <div style={{ marginBottom: content ? 6 : 0 }}>
              <AgentTeamChip variant="message" label={t("chat.agentTeam.requested")} />
            </div>
          )}
          {commandText ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
              {imageBlocksNode}
              <div style={{ display: "flex", alignItems: "flex-start", gap: 8, flexWrap: "wrap" }}>
                <button
                  onClick={() => setExpanded((prev) => !prev)}
                  title={expanded ? t("i18n.collapse") : t("i18n.expand")}
                  aria-expanded={expanded}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    flexShrink: 0,
                    padding: 0,
                    background: "none",
                    border: "none",
                    cursor: "pointer",
                    color: "var(--accent)",
                    fontFamily: "var(--font-mono)",
                    fontSize: "calc(13px + var(--chat-font-size-offset, 0px))",
                    textAlign: "left",
                  }}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {commandName}
                  </span>
                  <svg
                    width="11"
                    height="11"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    style={{ flexShrink: 0, opacity: 0.75, transform: expanded ? "rotate(180deg)" : "none", transition: "transform var(--dur-base) var(--ease-native)" }}
                    aria-hidden="true"
                  >
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                </button>
                {commandArgs && (
                  <span style={{
                    color: "var(--text)",
                    fontSize: "calc(14px + var(--chat-font-size-offset, 0px))",
                    lineHeight: 1.6,
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    minWidth: 0,
                    flex: 1,
                  }}>
                    {commandArgs}
                  </span>
                )}
              </div>
              {expanded && (
                <MarkdownBody className="markdown-user-message" keepLineBreaks cwd={cwd} onOpenFile={onOpenFile}>{content}</MarkdownBody>
              )}
            </div>
          ) : (
            <>
              {imageBlocksNode}
              {attachedFiles.length > 0 && <AttachedFileList files={attachedFiles} />}
              {bodyText && <CollapsibleUserText text={bodyText} cwd={cwd} onOpenFile={onOpenFile} />}
            </>
          )}
        </div>

      </div>

      {/* Bottom row: action buttons + timestamp */}
      <ConversationMessageFooter role="user" timestamp={time} feedback={copied || failed || forking || canCancelEdit}>
          <div className="message-copy-actions" ref={copyActionsRef}>
            <MessageCopyButton onCopy={copyContent} copied={copied} failed={failed} />
          </div>
          {(canFork || canEdit || canCancelEdit) && (
            <div
              className="user-msg-actions"
              data-feedback={forking || canCancelEdit ? "true" : undefined}
            >
              {(canEdit || canCancelEdit) && (
                <button
                  ref={editActionRef}
                  type="button"
                  onClick={(event) => {
                    if (canCancelEdit) {
                      cancelFocus.current = document.activeElement === event.currentTarget;
                      onCancelEdit!();
                    } else if (canEdit && !editBlocked) onEditContent!(editTarget, entryId!);
                  }}
                  disabled={editBlocked}
                  aria-disabled={editBlocked || undefined}
                  title={canCancelEdit ? t("i18n.cancel") : editTitle}
                  aria-label={canCancelEdit ? t("i18n.cancel") : undefined}
                  style={{
                    display: "flex", alignItems: "center", gap: 4,
                    padding: "3px 8px",
                    background: "none", border: "none",
                    borderRadius: "var(--radius-sm)",
                    color: canCancelEdit ? "var(--accent)" : "var(--text-dim)",
                    cursor: editBlocked ? "not-allowed" : "pointer",
                    fontSize: "var(--fs-micro)", fontWeight: canCancelEdit ? "var(--fw-medium)" : "var(--fw-regular)",
                    transition: "color var(--dur-fast) var(--ease-native)",
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.color = "var(--accent)"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.color = canCancelEdit ? "var(--accent)" : "var(--text-dim)"; }}
                >
                  {canCancelEdit ? (
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                      <path d="M6 6l12 12M18 6L6 18" />
                    </svg>
                  ) : (
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <polyline points="15 10 20 15 15 20" />
                      <path d="M4 4v7a4 4 0 0 0 4 4h12" />
                    </svg>
                  )}
                  {t(canCancelEdit ? "i18n.cancel" : "i18n.editFromHere")}
                </button>
              )}
              {canFork && (
                <button
                  type="button"
                  onClick={() => { onFork!(entryId!, editTarget); }}
                  disabled={forking}
                   title={forking ? t("i18n.creatingSession") : t("i18n.newSessionTitle")}
                  style={{
                    display: "flex", alignItems: "center", gap: 4,
                    padding: "3px 8px",
                    background: "none", border: "none",
                    borderRadius: "var(--radius-sm)",
                    color: forking ? "var(--accent)" : "var(--text-dim)",
                    cursor: forking ? "not-allowed" : "pointer",
                    fontSize: "var(--fs-micro)", fontWeight: "var(--fw-regular)",
                    transition: "color var(--dur-fast) var(--ease-native)",
                  }}
                  onMouseEnter={(e) => { if (!forking) e.currentTarget.style.color = "var(--accent)"; }}
                  onMouseLeave={(e) => { if (!forking) e.currentTarget.style.color = "var(--text-dim)"; }}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="6" y1="3" x2="6" y2="15" />
                    <circle cx="18" cy="6" r="3" />
                    <circle cx="6" cy="18" r="3" />
                    <path d="M18 9a9 9 0 0 1-9 9" />
                  </svg>
                   {forking ? t("i18n.creating") : t("i18n.newSession")}
                </button>
              )}
            </div>
          )}
      </ConversationMessageFooter>
    </div>
  );
}

function AssistantMessageView({
  message,
  isStreaming,
  toolsPending,
  toolResults,
  modelNames,
  cwd,
  onOpenFile,
  onOpenSession,
  showTimestamp,
  hideModel = false,
  prevTimestamp,
  sessionId,
  entryId,
  searchBlock,
  writtenFiles,
  turnDurationMs,
  onCompact,
  isCompacting,
  compactError,
  onOpenModelSettings,
}: {
  message: AssistantMessage;
  isStreaming?: boolean;
  toolsPending?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  modelNames?: Record<string, string>;
  cwd?: string;
  onOpenFile?: (filePath: string, target?: FileLinkTarget) => void;
  onOpenSession?: (sessionId: string) => void;
  showTimestamp?: boolean;
  hideModel?: boolean;
  prevTimestamp?: number;
  sessionId?: string;
  entryId?: string;
  searchBlock?: AssistantContentBlock;
  writtenFiles?: WrittenFile[];
  /** The whole turn's time, for a final answer with no process details to show it. */
  turnDurationMs?: number;
  onCompact?: () => void;
  isCompacting?: boolean;
  compactError?: string | null;
  onOpenModelSettings?: (provider: string, modelId: string) => void;
}) {
  const { t, locale } = useI18n();
  const time = showTimestamp ? formatTime(message.timestamp, locale) : null;
  const { show: showProcessThinking } = useProcessThinking();
  const blockItems = useMemo(() => {
    const items = (message.content ?? [])
      .map((block, originalIndex) => ({ block, originalIndex }))
      .filter(({ block }) => !isEmptyThinkingBlock(block, { isStreaming }));
    // A working step's thinking rows only when asked for; a search hit inside one still shows.
    if (showsStepThinking(items.map(({ block }) => block), { isStreaming, showProcessThinking })) return items;
    return items.filter(({ block }) => block.type !== "thinking" || block === searchBlock);
  }, [message.content, isStreaming, showProcessThinking, searchBlock]);
  const blocks = useMemo(() => blockItems.map(({ block }) => block), [blockItems]);
  // Consecutive foldable tool calls become one summary row (cc-haha's activity
  // group); specialised views (edit diff, patch, codemode, MCP, subagent, team
  // cards) stay as their own blocks.
  const renderItems = useMemo(() => buildToolRenderItems(blockItems), [blockItems]);
  const providerError = getAssistantErrorMessage(message, { isStreaming });
  const levelRefused = isThinkingLevelRefusal(providerError);
  const refusedAllowed = levelRefused ? refusalAllowedValues(providerError) : [];
  const aborted = isAssistantAborted(message, { isStreaming });
  const truncated = isAssistantTruncated(message, { isStreaming });
  const unansweredTruncation = truncated && !hasAssistantAnswer(message);
  const { copied, failed, copy } = useCopyFeedback();
  const streamStartRef = useRef<number | null>(null);
  const [tps, setTps] = useState<number | null>(null);
  const blockItemsRef = useRef(blockItems);
  blockItemsRef.current = blockItems;
  const tokenEstimateCacheRef = useRef<Map<number, TokenEstimateCacheEntry>>(new Map());
  const estimatedTokens = useMemo(() => {
    if (!isStreaming) {
      tokenEstimateCacheRef.current = new Map();
      return 0;
    }
    const nextCache = new Map<number, TokenEstimateCacheEntry>();
    let total = 0;
    for (const { block, originalIndex } of blockItems) {
      const text = getTokenEstimateText(block);
      if (text === null) continue;
      const tokens = estimateUpdatedTokens(tokenEstimateCacheRef.current.get(originalIndex), text);
      nextCache.set(originalIndex, { text, tokens });
      total += tokens;
    }
    tokenEstimateCacheRef.current = nextCache;
    return total;
  }, [blockItems, isStreaming]);
  const estimatedTokensRef = useRef(estimatedTokens);
  estimatedTokensRef.current = estimatedTokens;

  // Streaming-based timing for thinking blocks
  const blockStartTimesRef = useRef<Map<number, number>>(new Map());
  const [streamingDurations, setStreamingDurations] = useState<Map<number, number>>(new Map());

  // Thinking duration derived from file timestamps: time from prev message end to this message end
  // This is the total generation time (thinking + any text before first tool call)
  const thinkingDurationFromFile = useMemo<number | undefined>(() => {
    if (!message.timestamp || !prevTimestamp) return undefined;
    const secs = Math.round((message.timestamp - prevTimestamp) / 1000);
    return secs > 0 ? secs : undefined;
  }, [message.timestamp, prevTimestamp]);

  // Tool call durations derived from session file timestamps (accurate for completed messages)
  // assistant message timestamp = when generation ended = when tools started running
  // toolResult timestamp = when tool execution finished
  const toolCallDurations = useMemo<Map<string, number>>(() => {
    const map = new Map<string, number>();
    if (!toolResults || !message.timestamp) return map;
    for (const [callId, result] of toolResults) {
      if (result.timestamp && message.timestamp) {
        const secs = Math.round((result.timestamp - message.timestamp) / 1000);
        if (secs > 0) map.set(callId, secs);
      }
    }
    return map;
  }, [toolResults, message.timestamp]);

  const textContent = blocks
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join("\n");

  const copyContent = () => {
    // The rendered text is ANSI-stripped (stripAnsi in TextBlock); copy what the
    // user sees. useCopyFeedback never rejects and shows failure feedback.
    void copy(stripAnsi(textContent));
  };
  // A step that calls a tool is part of the work, not an answer: its text is a
  // line like "let me check the config", and a Copy row under each of a turn's
  // steps took 8% of an open 47-step turn. Answers keep it.
  const showCopy = Boolean(textContent) && !isStreaming && !blocks.some((block) => block.type === "toolCall");

  useEffect(() => {
    if (!isStreaming) {
      // Finalise any un-finished thinking block durations on stream end
      const now = new Date().getTime();
      // Capture before clearing: the state updater runs at the next render and
      // would otherwise read the fresh (empty) map through the ref.
      const starts = blockStartTimesRef.current;
      // A retry/edited resend re-enters streaming on this same message; without
      // the clear its tick would reuse round one's start times.
      blockStartTimesRef.current = new Map();
      setStreamingDurations((prev: Map<number, number>) => {
        const next = new Map(prev);
        for (const [idx, start] of starts) {
          if (!next.has(idx)) next.set(idx, Math.round((now - start) / 1000));
        }
        return next;
      });
      streamStartRef.current = null;
      setTps(null);
      return;
    }
    const tick = () => {
      const items = blockItemsRef.current;
      const now = Date.now();

      // Record start time for each block the first time we see it
      items.forEach(({ originalIndex }) => {
        if (!blockStartTimesRef.current.has(originalIndex)) blockStartTimesRef.current.set(originalIndex, now);
      });

      // When a non-last block has a successor already started, finalise its duration
      setStreamingDurations((prev: Map<number, number>) => {
        let changed = false;
        const next = new Map(prev);
        for (let i = 0; i < items.length - 1; i++) {
          const originalIndex = items[i].originalIndex;
          const nextOriginalIndex = items[i + 1].originalIndex;
          if (!next.has(originalIndex) && blockStartTimesRef.current.has(originalIndex)) {
            const start = blockStartTimesRef.current.get(originalIndex)!;
            const nextStart = blockStartTimesRef.current.get(nextOriginalIndex) ?? now;
            next.set(originalIndex, Math.round((nextStart - start) / 1000));
            changed = true;
          }
        }
        return changed ? next : prev;
      });

      const tokens = estimatedTokensRef.current;
      if (tokens === 0) return;
      if (streamStartRef.current === null) streamStartRef.current = now;
      const elapsed = (now - streamStartRef.current) / 1000;
      if (elapsed > 0.5) setTps(tokens / elapsed);
    };
    const id = setInterval(tick, 300);
    return () => clearInterval(id);
  }, [isStreaming]);

  if (blocks.length === 0 && !isStreaming && !providerError && !truncated && !aborted) return null;

  return (
    <div
      className="message-assistant"
      data-message-role="assistant"
      data-entry-id={entryId}
      style={{ marginBottom: 16 }}
    >
      {/* Model label: once per run of steps from one model; while streaming it also carries the live token rate. */}
      {(!hideModel || isStreaming) && <div
        className="message-assistant-model"
        style={{
          fontSize: "var(--fs-micro)",
          color: "var(--text-dim)",
          marginBottom: 4,
          display: "flex",
          alignItems: "center",
          gap: 6,
        }}
      >
        {message.provider && (
          <span className="conversation-message-model-name">{getModelDisplayName(message.provider, message.model, modelNames)}</span>
        )}
        {isStreaming && (() => {
          const est = Math.round(estimatedTokens);
          return (
            <>

              {est > 0 && (
                <span style={{ display: "flex", alignItems: "center", gap: 4, color: "var(--text)" }} title={t("i18n.estimatedTokens")}>
                  <span style={{ display: "flex", alignItems: "center", gap: 2, fontSize: "var(--fs-micro)", fontWeight: "var(--fw-regular)" }}>
                    <svg width="12" height="12" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
                      <line x1="5" y1="1.5" x2="5" y2="8.5" /><polyline points="2 6 5 8.5 8 6" />
                    </svg>
                    {est}
                  </span>
                  {tps !== null && (() => {
                    const bg = tps >= 50 ? "#53b3cb" : tps >= 30 ? "#9bc53d" : tps >= 15 ? "#f9c22e" : "#e01a4f";
                    return (
                      <span style={{ marginLeft: 6, padding: "1px 6px", borderRadius: "var(--radius-xs)", background: bg, color: "#fff", fontSize: "var(--fs-micro)", fontWeight: "var(--fw-regular)" }}>
                        {tps.toFixed(1)} t/s
                      </span>
                    );
                  })()}
                </span>
              )}
            </>
          );
        })()}
      </div>}

      <div className="message-assistant-content" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {renderItems.map((item) => item.kind === "toolGroup" ? (
          <ToolGroupBlock
            key={`${entryId ?? "stream"}-${item.key}`}
            calls={item.calls}
            searchTarget={item.calls.some((call) => call.block === searchBlock)}
            toolResults={toolResults}
            isStreaming={isStreaming}
            toolCallDurations={toolCallDurations}
            onOpenSession={onOpenSession}
          />
        ) : (
          <BlockView key={`${entryId ?? "stream"}-${item.originalIndex}`} block={item.block} searchTarget={item.block === searchBlock} toolResults={toolResults} isStreaming={isStreaming} toolsPending={toolsPending} streamingDuration={streamingDurations.get(item.originalIndex) ?? (item.block.type === "thinking" ? thinkingDurationFromFile : undefined)} toolCallDurations={toolCallDurations} cwd={cwd} onOpenFile={onOpenFile} onOpenSession={onOpenSession} sessionId={sessionId} assistantTimestamp={message.timestamp} entryId={entryId} blockIndex={item.originalIndex} />
        ))}
      </div>

      {providerError && (
        <div
          role="alert"
          style={{
            marginTop: blocks.length > 0 ? 8 : 0,
            padding: "7px 10px",
            border: "var(--hairline) solid color-mix(in srgb, var(--danger) 30%, transparent)",
            borderRadius: "var(--radius-sm)",
            background: "color-mix(in srgb, var(--danger) 7%, transparent)",
            color: "var(--danger)",
            fontFamily: "var(--font-mono)",
            fontSize: "var(--fs-caption)",
            lineHeight: 1.5,
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          Error: {providerError}
        </div>
      )}

      {aborted && (
        <div style={{ marginTop: blocks.length > 0 ? 8 : 0, color: "var(--text-dim)", fontSize: "var(--fs-caption)" }}>
          {t("chat.operationAborted")}
        </div>
      )}

      {levelRefused && (
        <div className="thinking-refusal-hint" role="note">
          <span>
            {t("chat.thinkingLevelRefused")}
            {refusedAllowed.length > 0 && <> {t("chat.thinkingLevelRefusedAllowed", { values: refusedAllowed.join(", ") })}</>}
          </span>
          {onOpenModelSettings && message.provider && message.model && (
            <button type="button" className="thinking-refusal-action" onClick={() => onOpenModelSettings(message.provider, message.model)}>
              {t("chat.thinkingLevelRefusedOpen")}
            </button>
          )}
        </div>
      )}

      {truncated && (
        <div
          role="alert"
          style={{
            marginTop: blocks.length > 0 || providerError ? 8 : 0,
            padding: "7px 10px",
            border: "var(--hairline) solid rgba(234,179,8,0.3)",
            borderRadius: "var(--radius-sm)",
            background: "rgba(234,179,8,0.07)",
            color: "var(--warning)",
            fontFamily: "var(--font-mono)",
            fontSize: "var(--fs-caption)",
            lineHeight: 1.5,
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          {t(unansweredTruncation ? "chat.truncatedWithoutAnswer" : "chat.truncatedByOutputLimit")}
          {unansweredTruncation && onCompact && (
            <button
              type="button"
              onClick={onCompact}
              disabled={isCompacting}
              style={{
                display: "block",
                marginTop: 8,
                padding: "3px 8px",
                border: "var(--hairline) solid currentColor",
                borderRadius: "var(--radius-sm)",
                background: "transparent",
                color: "inherit",
                cursor: isCompacting ? "default" : "pointer",
                font: "inherit",
              }}
            >
              {t(isCompacting ? "chat.compacting" : "chat.compactContext")}
            </button>
          )}
          {unansweredTruncation && compactError && (
            <div style={{ marginTop: 8, color: "var(--danger)", whiteSpace: "pre-wrap" }}>{compactError}</div>
          )}
        </div>
      )}

      {writtenFiles && writtenFiles.length > 0 && (
        <TurnWrittenFiles files={writtenFiles} onOpenFile={onOpenFile} sessionId={sessionId} />
      )}

      {turnDurationMs !== undefined && (
        <div style={{ marginTop: 2, fontSize: "var(--fs-caption)", color: "var(--text-dim)" }}>
          {t("chat.turnDuration", { time: formatTurnDuration(turnDurationMs) })}
        </div>
      )}

      {(showCopy || (time && !isStreaming)) && (
        <ConversationMessageFooter role="assistant" timestamp={!isStreaming ? time : null} feedback={copied || failed}>
          {showCopy && <MessageCopyButton className="message-copy-action" onCopy={copyContent} copied={copied} failed={failed} />}
        </ConversationMessageFooter>
      )}
    </div>
  );
}

type RenderItem =
  | { kind: "block"; block: AssistantContentBlock; originalIndex: number }
  | { kind: "toolGroup"; key: string; calls: { block: ToolCallContent; originalIndex: number }[] };

/** A call whose card folds into an inline summary row. Specialised views return false. */
function isGroupableToolBlock(block: AssistantContentBlock): block is ToolCallContent {
  if (block.type !== "toolCall") return false;
  if (!block.toolName.trim()) return false;
  if (block.toolName === AGENT_TEAM_CREATE_TOOL_NAME || block.toolName === AGENT_TEAM_DELETE_TOOL_NAME) return false;
  return toolGroupCategory(block.toolName) !== null;
}

/**
 * Fold each run of consecutive groupable tool calls into one item. A run of one
 * stays a plain block, so single calls render exactly as before (and every
 * existing specialised view keeps its one-click card).
 */
export function buildToolRenderItems(items: { block: AssistantContentBlock; originalIndex: number }[]): RenderItem[] {
  const out: RenderItem[] = [];
  let run: { block: ToolCallContent; originalIndex: number }[] = [];
  const flush = () => {
    if (run.length === 1) {
      out.push({ kind: "block", block: run[0].block, originalIndex: run[0].originalIndex });
    } else if (run.length > 1) {
      out.push({ kind: "toolGroup", key: `group-${run[0].originalIndex}-${run[run.length - 1].originalIndex}`, calls: run });
    }
    run = [];
  };
  for (const item of items) {
    if (isGroupableToolBlock(item.block)) run.push({ block: item.block, originalIndex: item.originalIndex });
    else { flush(); out.push({ kind: "block", block: item.block, originalIndex: item.originalIndex }); }
  }
  flush();
  return out;
}

function ToolGroupBlock({ calls, searchTarget, toolResults, isStreaming, toolCallDurations, onOpenSession }: {
  calls: { block: ToolCallContent; originalIndex: number }[];
  searchTarget?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  isStreaming?: boolean;
  toolCallDurations?: Map<string, number>;
  onOpenSession?: (sessionId: string) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  // A search hit inside a folded call must surface that call, not stay hidden.
  useEffect(() => { if (searchTarget) setExpanded(true); }, [searchTarget]);
  const open = expanded || searchTarget === true;

  const summary = formatToolSummary(
    summarizeToolCalls(calls.map(({ block }) => ({ toolName: block.toolName, input: block.input }))),
    t,
  );
  let failed = 0;
  let aborted = 0;
  // Calls in one assistant message start together, so the group ran for the
  // longest of them — summing would double-count the overlap.
  let longestSeconds: number | undefined;
  for (const { block } of calls) {
    const id = block.toolCallId.trim() ? block.toolCallId : null;
    const result = id ? toolResults?.get(id) : undefined;
    if (result?.isError) failed++;
    // A call with no result that is not still streaming never ran to completion;
    // say so at the group level too, so the folded cards are not mistaken for
    // finished ones while the group stays collapsed.
    if (!isStreaming && !result) aborted++;
    const seconds = id ? toolCallDurations?.get(id) : undefined;
    if (seconds !== undefined && (longestSeconds === undefined || seconds > longestSeconds)) longestSeconds = seconds;
  }

  return (
    <div className="tool-group" data-tool-group={calls.length}>
      <button
        type="button"
        className="tool-group-summary"
        aria-expanded={open}
        onClick={() => setExpanded((value) => !value)}
        aria-label={t(open ? "chat.collapseProcess" : "chat.expandProcess")}
        title={t(open ? "chat.collapseProcess" : "chat.expandProcess")}
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className="tool-group-chevron" aria-hidden="true" style={{ transform: open ? "rotate(90deg)" : "none" }}>
          <polyline points="4 2.5 7.5 6 4 9.5" />
        </svg>
        <span className="tool-group-label">{summary || `${calls.length} ${t("chat.toolCalls")}`}</span>
        {failed > 0 && <span className="tool-group-failed">{t("toolGroup.failedCount", { count: failed })}</span>}
        {aborted > 0 && <span className="tool-group-aborted">{t("chat.toolCancelled")}</span>}
        {longestSeconds !== undefined && <span className="tool-group-duration">{longestSeconds}s</span>}
      </button>
      {open && (
        <div className="tool-group-calls">
          {calls.map((call) => (
            <BlockView key={call.block.toolCallId || call.originalIndex} block={call.block} toolResults={toolResults} isStreaming={isStreaming} toolCallDurations={toolCallDurations} onOpenSession={onOpenSession} blockIndex={call.originalIndex} />
          ))}
        </div>
      )}
    </div>
  );
}

function BlockView({ block, searchTarget, toolResults, isStreaming, toolsPending, streamingDuration, toolCallDurations, cwd, onOpenFile, onOpenSession, sessionId, assistantTimestamp, entryId, blockIndex }: { block: AssistantContentBlock; searchTarget?: boolean; toolResults?: Map<string, ToolResultMessage>; isStreaming?: boolean; toolsPending?: boolean; streamingDuration?: number; toolCallDurations?: Map<string, number>; cwd?: string; onOpenFile?: (filePath: string, target?: FileLinkTarget) => void; onOpenSession?: (sessionId: string) => void; sessionId?: string; assistantTimestamp?: number; entryId?: string; blockIndex: number }) {
  if (block.type === "text") {
    return <div data-message-text data-search-target={searchTarget || undefined}><TextBlock block={block as TextContent} isStreaming={isStreaming} cwd={cwd} onOpenFile={onOpenFile} /></div>;
  }
  if (block.type === "thinking") {
    return <ThinkingBlock block={block as ThinkingContent} duration={streamingDuration} sessionId={sessionId} entryId={entryId} blockIndex={blockIndex} />;
  }
  if (block.type === "toolCall") {
    const tc = block as ToolCallContent;
    // 空工具名 = provider 把流式 tool_call 的**分片**各自成了一块（实测「蓝星APi」在
    // auto / spark / qwen 上都会这样），SDK 忠实保留，于是这里会渲染出一排没有标题的
    // 空卡片。它们没有工具名、没有可用输入，也没有可配对的结果——直接不渲染，别把这堆
    // 噪声当成「回复」展示给用户。
    if (!tc.toolName.trim()) return null;
    // 空 toolCallId 不能拿去查表：所有空 id 共用 "" 这一个键，会互相串结果与时长
    // （历史故障：67 张空卡全显示会话最后一条结果的 863s）。没有 id 就当没有结果。
    const callId = tc.toolCallId.trim() ? tc.toolCallId : null;
    const result = callId ? toolResults?.get(callId) : undefined;
    const duration = callId ? toolCallDurations?.get(callId) : undefined;
    // team_create 在消息里渲染一张内联团队卡（团队名/阶段/成员数/进度 + 打开），
    // 替代普通工具行——对齐 cc-haha 在同一位置的团队卡。快照由卡片自己按会话 id 拉取，
    // 拿不到时它渲染 disabled 占位，不在这里编造数据。
    if (tc.toolName === AGENT_TEAM_CREATE_TOOL_NAME) {
      return (
        <AgentTeamInlineCard
          sessionId={sessionId}
          requestedTeamName={typeof tc.input?.team_name==="string"?tc.input.team_name:undefined}
          callTimestamp={assistantTimestamp}
          resultTimestamp={result?.timestamp}
          toolCallId={callId??undefined}
          isError={result?.isError||!!(result?.toolName&&result.toolName!==AGENT_TEAM_CREATE_TOOL_NAME)}
          hasResult={!!result}
          pendingRun={!!(isStreaming||toolsPending)}
        />
      );
    }
    // team_delete 也走团队卡形态：删除是终态，不该裸露一行原始工具 JSON。删除成功后
    // 团队目录被移除、快照路由会 404，所以这张卡只表达终态、不拉数据源；团队名优先取
    // 工具入参 team_name（取不到就不显示名，绝不编造）。
    if (tc.toolName === AGENT_TEAM_DELETE_TOOL_NAME) {
      const rawName = (tc.input as { team_name?: unknown } | undefined)?.team_name;
      const deletedName = typeof rawName === "string" && rawName.trim() ? rawName : undefined;
      return <AgentTeamDeleteCard teamName={deletedName} isError={result?.isError} hasResult={!!result} />;
    }
    // No paired result while the run goes on: the tool is waiting or executing
    // (parallel tools outlive the assistant message). Once the run is over, a
    // missing result means it was interrupted — render that honestly instead
    // of the success styling.
    const pending = !result && (isStreaming || toolsPending);
    return <ToolCallBlock block={tc} result={result} duration={duration} onOpenSession={onOpenSession} pending={pending} aborted={!result && !pending} />;
  }
  return null;
}

function TextBlock({ block, isStreaming, cwd, onOpenFile }: { block: TextContent; isStreaming?: boolean; cwd?: string; onOpenFile?: (filePath: string, target?: FileLinkTarget) => void }) {
  // pi's TUI hands the text to the terminal, which draws a model's escape sequences as styling;
  // a browser would show them as raw "[38;5;5m" (#1753).
  return <SafeMarkdownBody isStreaming={isStreaming} cwd={cwd} onOpenFile={onOpenFile} artifacts>{stripAnsi(block.text)}</SafeMarkdownBody>;
}

export function ThinkingBlock({ block, duration, sessionId, entryId, blockIndex }: {
  block: ThinkingContent;
  duration?: number;
  sessionId?: string;
  entryId?: string;
  blockIndex: number;
}) {
  const { t } = useI18n();
  const contentId = useId();
  const [expanded, setExpanded] = useState(isThinkingExpandedByDefault);
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tRef = useRef(t);
  tRef.current = t;
  const preview = getThinkingPreview(block.thinking);

  // Keep already-mounted blocks in sync when the preference changes.
  useEffect(() => {
    const onChange = () => setExpanded(isThinkingExpandedByDefault());
    window.addEventListener(THINKING_EXPANDED_EVENT, onChange);
    return () => window.removeEventListener(THINKING_EXPANDED_EVENT, onChange);
  }, []);

  // Load deferred history content whenever the block is expanded.
  // loadThinkingContent() memoizes in-flight promises and drops failed ones
  // from its cache, so re-running this effect is cheap and a failed load can
  // be retried by collapsing and expanding the block again.
  useEffect(() => {
    if (!expanded || !block.deferred || content !== null) return;
    if (!sessionId || !entryId) {
      setError(tRef.current("i18n.thinkingUnavailable"));
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    loadThinkingContent(sessionId, entryId, blockIndex)
      .then((value) => {
        if (!cancelled) {
          setContent(value);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, block.deferred, content, sessionId, entryId, blockIndex]);

  return (
    <div className="message-thinking-disclosure" data-expanded={expanded}>
      <button
        type="button"
        className="message-thinking-trigger"
        aria-expanded={expanded}
        aria-controls={expanded ? contentId : undefined}
        aria-label={`${t("i18n.thinking")}${preview ? `: ${preview}` : ""}`}
        title={t("i18n.thinking")}
        onClick={() => setExpanded((v) => !v)}
      >
        <ThinkingIcon active={expanded} />
        <span className="message-thinking-title">{t("i18n.thinking")}</span>
        {!expanded && preview && (
          <span className="message-thinking-preview">
            <ReactMarkdown allowedElements={[]} unwrapDisallowed skipHtml>{preview}</ReactMarkdown>
          </span>
        )}
        {duration !== undefined && <span className="message-thinking-duration">{duration}s</span>}
        <svg className="message-thinking-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {expanded && (
        <div id={contentId} className="message-thinking-body" data-error={Boolean(error) || undefined}>
          {loading ? t("i18n.loadingThinking") : error ?? stripAnsi((block.deferred ? content : block.thinking) ?? "")}
        </div>
      )}
    </div>
  );

}

function isSubagentToolDetails(value: unknown): value is SubagentToolDetails {
  if (!value || typeof value !== "object") return false;
  const details = value as Partial<SubagentToolDetails>;
  return details.kind === "pi-web-subagent" && typeof details.sessionId === "string";
}

function ToolCallBlock({ block, result, duration, pending, aborted, defaultExpanded, revealOutput, onOpenSession }: { block: ToolCallContent; result?: ToolResultMessage; duration?: number; pending?: boolean; aborted?: boolean; defaultExpanded?: boolean; revealOutput?: boolean; onOpenSession?: (sessionId: string) => void }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(() => defaultExpanded ?? isToolCallExpanded(block.toolCallId));
  // An explicitly loaded recorded output should be revealed once. Subsequent
  // manual disclosure toggles remain authoritative while it stays loaded.
  useLayoutEffect(() => { if (revealOutput) setExpanded(true); }, [revealOutput]);
  const toggleExpanded = () => {
    const next = !expanded;
    setToolCallExpanded(block.toolCallId, next);
    setExpanded(next);
  };
  const writtenFileText = getWrittenFileText(block);
  const inputStr = writtenFileText ?? getToolCallInputText(block);
  const isStreamingInput = block.rawInput !== undefined;
  const isEditTool = isEditToolName(block.toolName);
  const resultDiff = result && !result.isError ? getResultDiff(result) : null;
  const patchFiles = getApplyPatchFiles(block, result);
  // An edit whose arguments are complete and whose result has not arrived yet:
  // the diff its edits make, until the result's own diff replaces it (upstream
  // #1625). A call that will never run (its message aborted or failed) gets
  // none: pi's TUI gives it an error result instead of a preview.
  const editPreviewInput = expanded && isEditTool && !isStreamingInput && !result && !aborted ? block.input : null;
  const editPreview = useMemo(() => {
    const file = editPreviewInput === null ? null : editPreviewFile(editPreviewInput);
    return file ? [file] : null;
  }, [editPreviewInput]);
  const patchLabel = isApplyPatchToolName(block.toolName)
    ? summarizeApplyPatchInput(block)
    : null;
  // A script and the calls it made, instead of the input JSON. Streamed input is
  // still incomplete JSON and keeps the generic view.
  const codemodeCode = block.toolName === CODEMODE_TOOL_NAME && !isStreamingInput ? codemodeScript(block.input) : null;
  const codemode = codemodeCode === null ? null : { code: codemodeCode, ...codemodeCalls(result?.details) };
  // A running script's progress snapshot has calls but no content yet.
  const codemodeRunning = codemode !== null && result !== undefined && result.content.length === 0;

  // Flat arguments as rows instead of a JSON blob, unless the card has a view of
  // its own (a write's file text, codemode, an applied patch). See `lib/tool-fields.ts`.
  // Input still streaming goes through pi's own partial parse, the arguments its
  // TUI draws live, so a multi-line command shows its lines before the call ends.
  // (Upstream #1324 and #1396; restored after a fork merge dropped the wiring.)
  const toolFields =
    expanded && writtenFileText === null && codemode === null && patchFiles === null
      ? toolFieldsOfInput(isStreamingInput ? parseStreamingJson(block.rawInput) : block.input)
      : null;

  // `server/tool` instead of the registered `mcp__server__tool`, as pi's TUI shows it.
  const mcpLabel = mcpToolLabel(block.toolName, result?.details);

  // Result display
  const resultContent = result ? (codemode ? stripCodemodeHeader(result.content) : result.content) : [];
  const joinedResultText = result
    ? resultContent.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n")
    : null;
  const resultText = mcpLabel && joinedResultText !== null ? prettyMcpResultText(joinedResultText) : joinedResultText;
  const resultImages = getMessageImages(resultContent);
  const resultIsEmpty = resultText === null ? false : (resultText.trim() === "(no output)" || resultText.trim() === "");
  const isError = (result?.isError ?? false)
    || (isApplyPatchToolName(block.toolName) && applyPatchResultHasFailures(result?.details));
  const subagent = isSubagentToolDetails(result?.details) ? result.details : null;
  const savedFile = block.toolName === "save_to_downloads" && !isError && isSavedFileInfo(result?.details)
    ? result.details
    : null;
  const codemodeCallCount = codemode ? codemode.calls.length + codemode.omitted : 0;
  // A Chinese/English verb instead of the raw tool name: "读取" + path, not
  // "read" + path. Tools with no verb (agent, unknown, MCP server/tool) keep
  // their own label. See `lib/tool-groups.ts`.
  const verbLabelKey = toolVerbKey(toolCategory(block.toolName));
  const verbLabel = verbLabelKey ? t(verbLabelKey) : null;

  return (
    <div
      data-tool-name={block.toolName}
      style={{
        borderRadius: "var(--radius-md)",
        overflow: "hidden",
        fontSize: "var(--fs-caption)",
        border: isError
          ? "1px solid rgba(248,113,113,0.45)"
          : "1px solid var(--border)",
        background: isError ? "rgba(248,113,113,0.05)" : "transparent",
      }}
    >
      {/* ── Tool call header ── */}
      <div style={{ display: "flex", alignItems: "stretch", minWidth: 0 }}>
        <button
          type="button"
          className="message-tool-disclosure"
          aria-expanded={expanded}
          onClick={toggleExpanded}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 7,
            flex: 1,
            minWidth: 0,
            padding: "6px 10px",
            background: "none",
            border: "none",
            color: "var(--text-muted)",
            cursor: "pointer",
            fontSize: "var(--fs-caption)",
            textAlign: "left",
          }}
        >
          <span
            className="message-tool-label"
            title={mcpLabel ? block.toolName : verbLabel ? undefined : block.toolName}
            style={{ color: isError ? "var(--danger)" : aborted ? "var(--text-dim)" : "var(--text-muted)", fontFamily: verbLabel && !mcpLabel ? undefined : "var(--font-mono)", fontWeight: "var(--fw-semibold)", fontSize: "var(--fs-micro)" }}
          >
            {mcpLabel ? (
              <>
                <span style={{ fontWeight: "var(--fw-medium)", opacity: 0.75 }}>{mcpLabel.server}/</span>
                {mcpLabel.tool}
              </>
            ) : verbLabel ?? block.toolName}
          </span>
          {pending && (
            <span title={t("chat.toolRunning")} style={{ flexShrink: 0, fontSize: "var(--fs-micro)", color: "var(--text-dim)", border: "var(--hairline) solid var(--border)", borderRadius: "var(--radius-xs)", padding: "1px 5px" }}>
              {t("chat.toolRunning")}
            </span>
          )}
          {aborted && (
            <span title={t("chat.toolCancelled")} style={{ flexShrink: 0, fontSize: "var(--fs-micro)", color: "var(--text-dim)", border: "var(--hairline) solid var(--border)", borderRadius: "var(--radius-xs)", padding: "1px 5px" }}>
              {t("chat.toolCancelled")}
            </span>
          )}
          <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: "var(--fs-micro)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, minWidth: 0 }}>
            {isStreamingInput
              ? t("chat.generatingToolInput")
              : (patchLabel ?? (codemode ? codemodeScriptPreview(codemode.code) : getToolPreview(block)))}
          </span>
          {codemodeCallCount > 0 && (
            <span style={{ fontSize: "var(--fs-micro)", color: "var(--text-dim)", flexShrink: 0, fontVariantNumeric: "tabular-nums" }}>
              {codemodeCallCount === 1 ? t("codemode.callCountOne") : t("codemode.callCount", { count: codemodeCallCount })}
            </span>
          )}
          {duration !== undefined && (
            <span style={{ fontSize: "var(--fs-micro)", color: "var(--text-dim)", flexShrink: 0, fontVariantNumeric: "tabular-nums" }}>{duration}s</span>
          )}
          <svg width="12" height="12" viewBox="0 0 10 10" fill="none" stroke="var(--text-dim)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, transform: expanded ? "rotate(180deg)" : "none", transition: "transform var(--dur-base) var(--ease-native)" }}>
            <polyline points="2 3.5 5 6.5 8 3.5" />
          </svg>
        </button>
        {subagent && onOpenSession && (
          <button
            type="button"
            className="message-tool-session-open"
            onClick={() => onOpenSession(subagent.sessionId)}
            title={t("subagent.open")}
            aria-label={t("subagent.open")}
            style={{ display: "grid", placeItems: "center", border: "none", borderLeft: "var(--hairline) solid var(--border)", background: "none", color: "var(--text-muted)", cursor: "pointer", flexShrink: 0 }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 3h6v6" /><path d="M10 14 21 3" /><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /></svg>
          </button>
        )}
      </div>

      {/* ── Expanded: input args (only when no richer view exists); a codemode script in place of its JSON ── */}
      {expanded && (isStreamingInput || !isEditTool) && !patchFiles && (
        toolFields ? (
          <div
            style={{
              padding: "6px 10px 8px",
              background: "var(--bg-subtle)",
              borderTop: isError ? "1px solid rgba(248,113,113,0.25)" : "1px solid var(--border)",
            }}
          >
            <ToolFieldRows fields={toolFields} />
          </div>
        ) : (
          <pre
            style={{
              margin: 0,
              padding: "8px 10px",
              color: "var(--text-muted)",
              fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
              lineHeight: 1.5,
              overflow: "auto",
              background: "var(--bg-subtle)",
              borderTop: isError ? "1px solid rgba(248,113,113,0.25)" : "1px solid var(--border)",
              whiteSpace: "pre-wrap",
              wordBreak: "break-all",
            }}
          >
            {codemode ? codemode.code.replace(/\r/g, "").trimEnd() : inputStr}
          </pre>
        )
      )}

      {/* ── Expanded: the calls a codemode script made ── */}
      {expanded && codemode && (
        <CodemodeCallList calls={codemode.calls} omitted={codemode.omitted} isError={isError} />
      )}

      {/* ── Result images — always visible, independent of the collapsed details ── */}
      {resultImages.length > 0 && <ResultImages images={resultImages} isError={isError} />}

      {/* ── A file the chat saved to Downloads — always visible ── */}
      {savedFile && <SavedFileCard file={savedFile} />}

      {/* ── Expanded: a pending edit's diff, from its arguments ── */}
      {editPreview && (
        <div style={{ borderTop: "var(--hairline) solid var(--border)", background: "var(--bg)" }}>
          <SplitFilesView files={editPreview} />
        </div>
      )}

      {/* ── Expanded: applied-patch split diff ── */}
      {expanded && patchFiles && (
        <div style={{ borderTop: "var(--hairline) solid var(--border)", background: "var(--bg)" }}>
          <ApplyPatchDiffView files={patchFiles} />
        </div>
      )}

      {/* ── Paired result — only shown when expanded ── */}
      {expanded && result && patchFiles && isError && (
        <PairedResult
          label={t("chat.toolResultStandalone", { toolName: block.toolName })}
          text={resultText ?? ""}
          isEmpty={resultIsEmpty}
          isError={isError}
        />
      )}
      {expanded && result && !patchFiles && !codemodeRunning && (
        resultDiff ? (
          <PairedDiffResult
            diff={resultDiff}
          />
        ) : (!resultIsEmpty || resultImages.length === 0) && (
          <PairedResult
            label={t("chat.toolResultStandalone", { toolName: block.toolName })}
            text={resultText ?? ""}
            isEmpty={resultIsEmpty}
            isError={isError}
          />
        )
      )}
    </div>
  );
}

interface ResultDiff {
  text: string;
}

function PairedDiffResult({ diff }: {
  diff: ResultDiff;
}) {
  return (
    <div
      style={{
        borderTop: "var(--hairline) solid var(--border)",
        background: "var(--bg)",
      }}
    >
      <SplitPatchView text={diff.text} />
    </div>
  );
}

// Two columns of code do not fit a phone; it always reads the patch as one column (upstream #1325).
function usePatchLayout(): "split" | "unified" {
  const { mode } = useDiffViewMode();
  const isMobile = useIsMobile();
  return isMobile ? "unified" : mode;
}

function ApplyPatchDiffView({ files }: { files: SplitDiffFile[] }) {
  const mode = usePatchLayout();
  return <SplitFilesView files={files} mode={mode} />;
}

function SplitPatchView({ text }: { text: string }) {
  const mode = usePatchLayout();
  const files = useMemo(() => parseUnifiedPatch(text), [text]);
  if (!files) return <PatchTextView text={text} />;
  return <SplitFilesView files={files} mode={mode} />;
}

function SplitFilesView({ files, mode = "split" }: { files: SplitDiffFile[]; mode?: "split" | "unified" }) {
  const { t } = useI18n();
  const showFileHeaders = files.length > 1;
  const unified = mode === "unified";

  return (
    <div style={{ maxHeight: 560, overflowY: "auto", overflowX: "hidden", background: "var(--bg)" }}>
      {files.map((file, fileIndex) => (
        <div
          key={fileIndex}
          style={{
            minWidth: 0,
            borderTop: fileIndex === 0 ? "none" : "1px solid var(--border)",
            fontFamily: "var(--font-mono)",
            fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.55,
          }}
        >
          {showFileHeaders && (
            unified ? (
              <div
                style={{
                  position: "sticky",
                  top: 0,
                  zIndex: 1,
                  background: "var(--bg-panel)",
                  borderBottom: "var(--hairline) solid var(--border)",
                }}
              >
                <SplitDiffHeader title={file.newPath || file.oldPath || t("i18n.after")} side="right" />
              </div>
            ) : (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
                  position: "sticky",
                  top: 0,
                  zIndex: 1,
                  background: "var(--bg-panel)",
                  borderBottom: "var(--hairline) solid var(--border)",
                }}
              >
                 <SplitDiffHeader title={file.oldPath || t("i18n.before")} side="left" />
                 <SplitDiffHeader title={file.newPath || t("i18n.after")} side="right" />
              </div>
            )
          )}

          {unified ? (
            <div>
              {file.rows.flatMap((row, rowIndex) => {
                if (row.type === "hunk") return [];
                if (row.type === "gap") return [<DiffGapRow key={`${rowIndex}-g`} gap={row} />];
                const cells = [];
                const { left, right } = row;
                if (left.type === "removed") {
                  cells.push(<UnifiedDiffLine key={`${rowIndex}-l`} cell={left} />);
                }
                if (right.type === "added") {
                  cells.push(<UnifiedDiffLine key={`${rowIndex}-r`} cell={right} />);
                }
                if (left.type === "context" && right.type === "context") {
                  cells.push(<UnifiedDiffLine key={`${rowIndex}-c`} cell={right} />);
                }
                return cells;
              })}
            </div>
          ) : (
            <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)" }}>
              {file.rows.map((row, rowIndex) => {
                if (row.type === "hunk") {
                  return null;
                }
                if (row.type === "gap") {
                  return <DiffGapRow key={rowIndex} gap={row} />;
                }

                return (
                  <div key={rowIndex} style={{ display: "contents" }}>
                    <SplitDiffCellView cell={row.left} side="left" />
                    <SplitDiffCellView cell={row.right} side="right" />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/** Unchanged lines the patch leaves out between two hunks, across the whole width. */
function DiffGapRow({ gap }: { gap: SplitDiffGap }) {
  const { t } = useI18n();
  return (
    <div
      style={{
        gridColumn: "1 / -1",
        padding: "0 10px",
        color: "var(--text-dim)",
        background: "var(--bg-panel)",
        borderTop: "1px solid var(--border)",
        borderBottom: "1px solid var(--border)",
        userSelect: "none",
        fontFamily: "var(--font-mono)",
        fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
      }}
    >
      {gap.count === null ? "⋯" : `⋯ ${diffGapLabel(gap.count, t)}`}
    </div>
  );
}

function UnifiedDiffLine({ cell }: { cell: SplitDiffCell }) {
  const bg =
    cell.type === "added"
      ? "rgba(34,197,94,0.12)"
      : cell.type === "removed"
      ? "rgba(248,113,113,0.13)"
      : "transparent";
  const marker =
    cell.type === "added" ? "+" : cell.type === "removed" ? "-" : " ";
  const markerColor =
    cell.type === "added" ? "var(--success)" : cell.type === "removed" ? "var(--danger)" : "var(--text-dim)";

  return (
    <div style={{ display: "flex", minWidth: 0, background: bg }}>
      <span
        style={{
          width: 42,
          padding: "0 6px",
          textAlign: "right",
          color: "var(--text-dim)",
          userSelect: "none",
          background: "var(--bg-panel)",
          borderRight: "var(--hairline) solid var(--border)",
          flexShrink: 0,
        }}
      >
        {cell.lineNo ?? ""}
      </span>
      <span
        style={{
          width: 18,
          padding: "0 5px",
          color: markerColor,
          userSelect: "none",
          fontWeight: cell.type === "context" ? 400 : 700,
          flexShrink: 0,
        }}
      >
        {marker}
      </span>
      <span
        style={{
          flex: 1,
          minWidth: 0,
          padding: "0 10px 0 0",
          color: "var(--text)",
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
        }}
      >
        {cell.text || " "}
      </span>
    </div>
  );
}

function SplitDiffHeader({ title, side }: { title: string; side: "left" | "right" }) {
  return (
    <div
      title={title}
      style={{
        padding: "5px 10px",
        color: "var(--text-dim)",
        borderRight: side === "left" ? "1px solid var(--border)" : "none",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      }}
    >
      {title}
    </div>
  );
}

function SplitDiffCellView({ cell, side }: { cell: SplitDiffCell; side: "left" | "right" }) {
  const bg =
    cell.type === "added"
      ? "rgba(34,197,94,0.12)"
      : cell.type === "removed"
      ? "rgba(248,113,113,0.13)"
      : cell.type === "empty"
      ? "var(--bg-subtle)"
      : "transparent";
  const marker =
    cell.type === "added" ? "+" : cell.type === "removed" ? "-" : " ";
  const markerColor =
    cell.type === "added" ? "var(--success)" : cell.type === "removed" ? "var(--danger)" : "var(--text-dim)";

  return (
    <div
      style={{
        display: "flex",
        minWidth: 0,
        background: bg,
        borderRight: side === "left" ? "1px solid var(--border)" : "none",
      }}
    >
      <span
        style={{
          width: 42,
          padding: "0 6px",
          textAlign: "right",
          color: "var(--text-dim)",
          userSelect: "none",
          background: "var(--bg-panel)",
          borderRight: "var(--hairline) solid var(--border)",
          flexShrink: 0,
        }}
      >
        {cell.lineNo ?? ""}
      </span>
      <span
        style={{
          width: 18,
          padding: "0 5px",
          color: markerColor,
          userSelect: "none",
          fontWeight: cell.type === "context" || cell.type === "empty" ? 400 : 700,
          flexShrink: 0,
        }}
      >
        {marker}
      </span>
      <span
        style={{
          flex: 1,
          minWidth: 0,
          padding: "0 10px 0 0",
          color: cell.type === "empty" ? "var(--text-dim)" : "var(--text)",
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
        }}
      >
        {cell.text || "\u00a0"}
      </span>
    </div>
  );
}

function PatchTextView({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);

  return (
    <div style={{ maxHeight: 520, overflowY: "auto", overflowX: "hidden", fontFamily: "var(--font-mono)", fontSize: "calc(12px + var(--chat-font-size-offset, 0px))", lineHeight: 1.55, minWidth: 0 }}>
      {lines.map((line, i) => {
        const kind =
          line.startsWith("@@") ? "hunk" :
          line.startsWith("+") && !line.startsWith("+++") ? "added" :
          line.startsWith("-") && !line.startsWith("---") ? "removed" :
          "context";
        const bg =
          kind === "added" ? "rgba(34,197,94,0.12)" :
          kind === "removed" ? "rgba(248,113,113,0.13)" :
          kind === "hunk" ? "rgba(96,165,250,0.12)" :
          "transparent";
        const color =
          kind === "added" ? "var(--success)" :
          kind === "removed" ? "var(--danger)" :
          kind === "hunk" ? "var(--accent)" :
          "var(--text)";

        return (
          <div
            key={i}
            style={{
              display: "flex",
              background: bg,
              borderLeft: kind === "added"
                ? "3px solid var(--success)"
                : kind === "removed"
                ? "3px solid var(--danger)"
                : kind === "hunk"
                ? "3px solid var(--accent)"
                : "3px solid transparent",
            }}
          >
            <span
              style={{
                width: 48,
                padding: "0 8px",
                color: "var(--text-dim)",
                background: "var(--bg-panel)",
                borderRight: "var(--hairline) solid var(--border)",
                textAlign: "right",
                userSelect: "none",
                flexShrink: 0,
              }}
            >
              {i + 1}
            </span>
            <span style={{ padding: "0 10px", whiteSpace: "pre-wrap", overflowWrap: "anywhere", color }}>
              {line || "\u00a0"}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Split diff rows for an apply_patch-style tool call.
 *
 * Prefers parsing the V4A patch document from the call input. The extension's
 * applied result preview contains the complete old/new file with unchanged
 * lines, so it is only used as a fallback when the call input is unavailable.
 * A single call may contain several file operations — each becomes its own
 * file section.
 */
function getApplyPatchFiles(block: ToolCallContent, result?: ToolResultMessage): SplitDiffFile[] | null {
  if (!isApplyPatchToolName(block.toolName)) return null;

  const fromInput = parseApplyPatchInput(getApplyPatchInputText(block.input, block.rawInput));
  if (fromInput) return fromInput;

  const details = result && !result.isError ? (result as ToolResultMessage & { details?: unknown }).details : undefined;
  if (isRecord(details)) {
    const fromPreview = applyPatchPreviewToFiles(details.preview);
    if (fromPreview) return fromPreview;
  }

  return null;
}

/** Header label listing the files targeted by an apply_patch call. */
function summarizeApplyPatchInput(block: ToolCallContent): string | null {
  const paths = extractApplyPatchPaths(getApplyPatchInputText(block.input, block.rawInput));
  if (paths.length === 0) return null;
  return paths.join(", ").slice(0, 120);
}

function getResultDiff(result: ToolResultMessage): ResultDiff | null {
  const details = (result as ToolResultMessage & { details?: unknown }).details;
  if (!isRecord(details)) return null;

  const patch = typeof details.patch === "string" ? details.patch : null;
  if (patch) return { text: patch };

  const diff = typeof details.diff === "string" ? details.diff : null;
  if (diff) return { text: diff };

  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Images a tool returned — including ones a codemode script generated with an image model,
// which pi never writes to disk — so each one can be saved.
function ResultImages({ images, isError }: { images: ImageContent[]; isError: boolean }) {
  const { t } = useI18n();
  return (
    <div
      style={{
        display: "flex",
        gap: 8,
        flexWrap: "wrap",
        padding: "10px",
        background: "var(--bg)",
        borderTop: `1px solid ${isError ? "rgba(248,113,113,0.3)" : "var(--border)"}`,
      }}
    >
      {images.map((image, index) => {
        const src = imageSource(image);
        if (!src) return null;
        return (
          <div key={index} className="result-image" style={{ maxWidth: "100%" }}>
            <ImagePreview src={src} style={{ maxWidth: "100%" }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={src}
                alt=""
                loading="lazy"
                style={{
                  display: "block",
                  maxWidth: "min(100%, 720px)",
                  maxHeight: 520,
                  borderRadius: "var(--radius-sm)",
                  objectFit: "contain",
                  border: "var(--hairline) solid var(--border)",
                }}
              />
            </ImagePreview>
            <button
              type="button"
              className="result-image-save"
              onClick={() => {
                void import("@/lib/desktop-native")
                  .then(({ downloadUrlAsFile }) => downloadUrlAsFile(src, resultImageFileName(imageMediaType(image), index)))
                  .catch((error: unknown) => console.error("Failed to save image:", error));
              }}
            >
              {t("chat.saveImage")}
            </button>
          </div>
        );
      })}
    </div>
  );
}

function PairedResult({ label, text, isEmpty, isError }: {
  label: string;
  text: string;
  isEmpty: boolean;
  isError: boolean;
}) {
  const { t } = useI18n();
  return (
    <div
      style={{
        borderTop: `1px solid ${isError ? "rgba(248,113,113,0.3)" : "var(--border)"}`,
        background: isError ? "rgba(248,113,113,0.04)" : "var(--bg-subtle)",
      }}
    >
      <pre
        className="message-tool-output"
        role={isEmpty ? undefined : "region"}
        aria-label={isEmpty ? undefined : label}
        tabIndex={isEmpty ? undefined : 0}
        style={{
          margin: 0,
          padding: "8px 10px",
          color: isError ? "var(--danger)" : (isEmpty ? "var(--text-dim)" : "var(--text-muted)"),
          fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
          lineHeight: 1.5,
          overflow: "auto",
          maxHeight: 400,
        }}
      >
        {isEmpty ? t("i18n.noOutput") : text}
      </pre>
    </div>
  );
}

/**
 * A tool_result that arrived without a matching tool_call (orphaned — e.g. a
 * late arrival after an abort). Renders its own collapsed card, mirroring
 * cc-haha's standalone ToolResultBlock: a header row with the tool name (or a
 * generic label) and a failed badge on error, expandable to show the result
 * text, plus any returned images. (ISSUE-13)
 */
function StandaloneToolResultCard({ message }: { message: ToolResultMessage }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const isError = message.isError ?? false;
  const resultText = message.content
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  const resultImages = getMessageImages(message.content);
  const trimmed = resultText.trim();
  const isEmpty = trimmed === "" || trimmed === t("i18n.noOutput");
  const headerLabel = message.toolName
    ? t("chat.toolResultStandalone", { toolName: message.toolName })
    : t("chat.toolResultStandaloneGeneric");
  // Images are already visible. A text-empty result has no hidden content to
  // reveal; represent its truthful receipt as a static header, not a button.
  const ResultHeader = isEmpty ? "div" : "button";

  return (
    <div
      data-tool-result-standalone={isError ? "true" : undefined}
      style={{
        borderRadius: "var(--radius-md)",
        overflow: "hidden",
        fontSize: "var(--fs-caption)",
        border: isError ? "1px solid rgba(248,113,113,0.45)" : "1px solid var(--border)",
        background: isError ? "rgba(248,113,113,0.05)" : "transparent",
        marginBottom: 8,
      }}
    >
      <ResultHeader
        className="message-tool-disclosure"
        {...(isEmpty ? {} : { type: "button" as const, "aria-expanded": expanded, onClick: () => setExpanded(prev => !prev) })}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 7,
          width: "100%",
          padding: "6px 10px",
          background: "none",
          border: "none",
          color: "var(--text-muted)",
          cursor: isEmpty ? "default" : "pointer",
          fontSize: "var(--fs-caption)",
          textAlign: "left",
        }}
      >
        <span
          className="message-tool-label"
          title={message.toolName || headerLabel}
          style={{
            color: isError ? "var(--danger)" : "var(--text-muted)",
            fontFamily: "var(--font-mono)",
            fontWeight: "var(--fw-semibold)",
            fontSize: "var(--fs-micro)",
          }}
        >
          {headerLabel}
        </span>
        {isError && (
          <span
            style={{
              flexShrink: 0,
              fontSize: "var(--fs-micro)",
              color: "var(--danger)",
              border: "var(--hairline) solid rgba(248,113,113,0.4)",
              borderRadius: "var(--radius-xs)",
              padding: "1px 5px",
            }}
          >
            {t("chat.toolResultStandaloneError")}
          </span>
        )}
        {!isEmpty && (
          <svg
            width="12"
            height="12"
            viewBox="0 0 10 10"
            fill="none"
            stroke="var(--text-dim)"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{ marginLeft: "auto", flexShrink: 0, transform: expanded ? "rotate(180deg)" : "none", transition: "transform var(--dur-base) var(--ease-native)" }}
          >
            <polyline points="2 3.5 5 6.5 8 3.5" />
          </svg>
        )}
      </ResultHeader>

      {/* Result images — always visible, independent of the collapsed details */}
      {resultImages.length > 0 && <ResultImages images={resultImages} isError={isError} />}

      {/* Expanded: the result text */}
      {expanded && !isEmpty && (
        <div
          style={{
            borderTop: `1px solid ${isError ? "rgba(248,113,113,0.3)" : "var(--border)"}`,
            background: isError ? "rgba(248,113,113,0.04)" : "var(--bg-subtle)",
          }}
        >
          <pre
            className="message-tool-output"
            role="region"
            aria-label={headerLabel}
            tabIndex={0}
            style={{
              margin: 0,
              padding: "8px 10px",
              color: isError ? "var(--danger)" : "var(--text-muted)",
              fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
              lineHeight: 1.5,
              overflow: "auto",
              maxHeight: 400,
              whiteSpace: "pre-wrap",
              wordBreak: "break-all",
            }}
          >
            {resultText}
          </pre>
        </div>
      )}
    </div>
  );
}

const USER_TEXT_COLLAPSE_HEIGHT = 220;
function CollapsibleUserText({ text, cwd, onOpenFile }: {
  text: string;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    // Small slack so content barely over the limit is not worth collapsing
    setOverflowing(el.scrollHeight > USER_TEXT_COLLAPSE_HEIGHT + 60);
  }, [text]);

  const collapsed = overflowing && !expanded;
  const fade = "linear-gradient(to bottom, black calc(100% - 48px), transparent 100%)";

  return (
    <div>
      <div
        ref={bodyRef}
        style={collapsed ? {
          maxHeight: USER_TEXT_COLLAPSE_HEIGHT,
          overflow: "hidden",
          maskImage: fade,
          WebkitMaskImage: fade,
        } : undefined}
      >
        <MarkdownBody className="markdown-user-message" keepLineBreaks cwd={cwd} onOpenFile={onOpenFile}>{text}</MarkdownBody>
      </div>
      {overflowing && (
        <button
          onClick={() => setExpanded((v) => !v)}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 4,
            marginTop: 2,
            padding: "2px 0",
            background: "none",
            border: "none",
            color: "var(--text-muted)",
            cursor: "pointer",
            fontSize: "var(--fs-micro)",
          }}
        >
          <svg width="12" height="12" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ transform: expanded ? "rotate(180deg)" : "none", transition: "transform var(--dur-base) var(--ease-native)" }}>
            <polyline points="2 3.5 5 6.5 8 3.5" />
          </svg>
          {expanded ? t("i18n.collapse") : t("i18n.expand")}
        </button>
      )}
    </div>
  );
}

function CompactionMessageView({ message, kind = "compaction" }: { message: CustomMessage; kind?: "compaction" | "branch_summary" }) {
  const { t, locale } = useI18n();
  const summary = getMessageText(message.content);
  const parsedSummary = useMemo(() => parseCompactionSummary(summary), [summary]);
  const time = formatTime(message.timestamp, locale);

  return (
    <div style={{ marginBottom: 16 }}>
      <div
        style={{
          border: "var(--hairline) solid var(--border)",
          borderRadius: "var(--radius-md)",
          overflow: "hidden",
          background: "var(--bg)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "7px 10px",
            borderBottom: "var(--hairline) solid var(--border)",
            background: "var(--bg-panel)",
            color: "var(--text-muted)",
          }}
        >
          <span style={{ fontFamily: "var(--font-mono)", fontSize: "var(--fs-micro)", fontWeight: "var(--fw-semibold)" }}>
            {kind === "branch_summary" ? "branch summary" : "compaction"}
          </span>
          {time && <span className="message-meta" style={{ marginLeft: "auto", color: "var(--text-dim)", fontSize: "var(--fs-micro)" }}>{time}</span>}
        </div>

        <div style={{ padding: "11px 13px 12px" }}>
          <div style={{ color: "var(--text)", fontSize: "calc(15px + var(--chat-font-size-offset, 0px))", fontWeight: "var(--fw-bold)", lineHeight: 1.35 }}>
             {t(kind === "branch_summary" ? "i18n.branchSummaryTitle" : "i18n.conversationCompacted")}
          </div>
          <div style={{ marginTop: 3, marginBottom: 10, color: "var(--text)", fontSize: "calc(14px + var(--chat-font-size-offset, 0px))", lineHeight: 1.5 }}>
             {t(kind === "branch_summary" ? "i18n.branchSummaryDescription" : "i18n.compactionDescription")}
          </div>
          {parsedSummary.body ? (
            <MarkdownBody className="markdown-compaction-message">{parsedSummary.body}</MarkdownBody>
          ) : (
             <span style={{ color: "var(--text-dim)", fontSize: "var(--fs-caption)" }}>{t("i18n.noSummary")}</span>
          )}
          <CompactionFileMetadata readFiles={parsedSummary.readFiles} modifiedFiles={parsedSummary.modifiedFiles} />
        </div>
      </div>
    </div>
  );
}

function CompactionFileMetadata({ readFiles, modifiedFiles }: { readFiles: string[]; modifiedFiles: string[] }) {
  const { t } = useI18n();
  const total = readFiles.length + modifiedFiles.length;
  if (total === 0) return null;

  const parts = [];
  if (readFiles.length > 0) parts.push(`${readFiles.length} read`);
  if (modifiedFiles.length > 0) parts.push(`${modifiedFiles.length} modified`);

  return (
    <details className="compaction-file-details">
       <summary>{t("i18n.fileContext", { details: parts.join(", ") })}</summary>
       {modifiedFiles.length > 0 && <CompactionFileList title={t("i18n.modifiedFiles")} files={modifiedFiles} />}
       {readFiles.length > 0 && <CompactionFileList title={t("i18n.readFiles")} files={readFiles} />}
    </details>
  );
}

function CompactionFileList({ title, files }: { title: string; files: string[] }) {
  return (
    <div className="compaction-file-section">
      <div className="compaction-file-title">{title}</div>
      <ul className="compaction-file-list">
        {files.map((file) => (
          <li key={file}>{file}</li>
        ))}
      </ul>
    </div>
  );
}

function CustomMessageView({ message, cwd, onOpenFile }: { message: CustomMessage; cwd?: string; onOpenFile?: (filePath: string, target?: FileLinkTarget) => void }) {
  const { t, locale } = useI18n();
  const isHiddenDisplay = message.display === false;
  const [contentExpanded, setContentExpanded] = useState(!isHiddenDisplay);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const disclosureRef = useRef<HTMLButtonElement>(null);
  const keyboardPreviewOpening = useRef(false);
  useLayoutEffect(() => {
    if (!contentExpanded || !keyboardPreviewOpening.current) return;
    keyboardPreviewOpening.current = false;
    // The preview is removed on explicit opening. Return a lost keyboard
    // focus to this same message's persistent disclosure, not the page body.
    if (document.activeElement === document.body) disclosureRef.current?.focus({ preventScroll: true });
  }, [contentExpanded]);
  const { copied, failed, copy } = useCopyFeedback();
  const text = getMessageText(message.content);
  const images = getMessageImages(message.content);
  const hasDetails = message.details !== undefined;
  const detailsText = hasDetails ? safeJson(message.details) : "";
  const title = formatCustomType(message.customType);
  const time = formatTime(message.timestamp, locale);

  const copyContent = () => {
    void copy(text || detailsText);
  };

  return (
    <div style={{ marginBottom: 16 }}>
      <div
        style={{
          border: "var(--hairline) solid var(--border)",
          borderRadius: "var(--radius-md)",
          overflow: "hidden",
          background: isHiddenDisplay ? "var(--bg-subtle)" : "var(--bg)",
          opacity: isHiddenDisplay && !contentExpanded ? 0.82 : 1,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "7px 10px",
            borderBottom: "var(--hairline) solid var(--border)",
            background: "var(--bg-panel)",
            color: "var(--text-muted)",
            fontSize: "var(--fs-caption)",
          }}
        >
          <span style={{ color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: "var(--fs-micro)", fontWeight: "var(--fw-semibold)" }}>
            {title}
          </span>
          {isHiddenDisplay && <span style={{ color: "var(--text-dim)", fontSize: "var(--fs-micro)" }}>{t("i18n.hiddenExtensionMessage")}</span>}
          {time && <span className="message-meta" style={{ marginLeft: "auto", color: "var(--text-dim)", fontSize: "var(--fs-micro)" }}>{time}</span>}
        </div>

        {contentExpanded ? (
          <div style={{ padding: "6px 9px" }}>
            {images.length > 0 && (
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: text ? 8 : 0 }}>
                {images.map((img, i) => {
                  const src = imageSource(img);
                  if (!src) return null;
                  return (
                    <ImagePreview key={i} src={src}>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={src}
                        alt=""
                        style={{ maxWidth: 240, maxHeight: 240, borderRadius: "var(--radius-sm)", objectFit: "contain", display: "block", border: "var(--hairline) solid var(--border)" }}
                      />
                    </ImagePreview>
                  );
                })}
              </div>
            )}
             {text ? <MarkdownBody className="markdown-custom-message" keepTextLayout cwd={cwd} onOpenFile={onOpenFile}>{text}</MarkdownBody> : <span style={{ color: "var(--text-dim)", fontSize: "var(--fs-caption)" }}>{t("i18n.noMessage")}</span>}
          </div>
        ) : (
          <button
            type="button"
            className="message-extension-preview"
            aria-expanded={false}
            onClick={event => {
              keyboardPreviewOpening.current = event.detail === 0 && document.activeElement === event.currentTarget;
              setContentExpanded(true);
            }}
            style={{
              display: "block",
              width: "100%",
              padding: "8px 10px",
              border: "none",
              background: "transparent",
              color: "var(--text-dim)",
              cursor: "pointer",
              fontSize: "var(--fs-caption)",
              textAlign: "left",
            }}
          >
             {text && normalizedPreviewText(text) ? previewText(text) : t("i18n.showExtensionMessage")}
          </button>
        )}

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "4px 9px",
            borderTop: "var(--hairline) solid var(--border)",
            background: "var(--bg-subtle)",
          }}
        >
          {text || detailsText ? (
            <button
              type="button"
              className="message-extension-action message-extension-copy"
              aria-live="polite"
              onClick={copyContent}
              style={{
                padding: "3px 7px",
                border: "none",
                background: "none",
                color: failed ? "var(--danger)" : copied ? "var(--accent)" : "var(--text-dim)",
                cursor: "pointer",
                fontSize: "var(--fs-micro)",
              }}
            >
               {failed ? t("i18n.copyFailed") : copied ? t("i18n.copied") : t("i18n.copy")}
            </button>
          ) : null}
          {(hasDetails || isHiddenDisplay) && (
            <button
              type="button"
              ref={disclosureRef}
              className="message-extension-action message-extension-disclosure"
              aria-expanded={isHiddenDisplay ? contentExpanded : detailsExpanded}
              onClick={() => {
                if (isHiddenDisplay) setContentExpanded((v) => !v);
                else setDetailsExpanded((v) => !v);
              }}
              style={{
                marginLeft: "auto",
                padding: "3px 7px",
                border: "none",
                background: "none",
                color: "var(--text-dim)",
                cursor: "pointer",
                fontSize: "var(--fs-micro)",
              }}
            >
              {isHiddenDisplay
                 ? (contentExpanded ? t("i18n.collapse") : t("i18n.expand"))
                 : (detailsExpanded ? t("i18n.hideDetails") : t("i18n.showDetails"))}
            </button>
          )}
        </div>

        {hasDetails && ((isHiddenDisplay && contentExpanded) || (!isHiddenDisplay && detailsExpanded)) && (
          <pre
            className="message-extension-details"
            role="region"
            aria-label={`${t("i18n.extensionMessageDetails")}: ${title}`}
            tabIndex={0}
            style={{
              margin: 0,
              padding: "9px 10px",
              borderTop: "var(--hairline) solid var(--border)",
              background: "var(--bg)",
              color: "var(--text-muted)",
              fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
              lineHeight: 1.5,
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              maxHeight: 360,
              overflow: "auto",
              fontFamily: "var(--font-mono)",
            }}
          >
            {detailsText}
          </pre>
        )}
      </div>
    </div>
  );
}

function getMessageText(content: CustomMessage["content"] | UserMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

function getMessageImages(content: CustomMessage["content"] | UserMessage["content"]): ImageContent[] {
  if (typeof content === "string") return [];
  return content.filter((b): b is ImageContent => b.type === "image");
}

function imageMediaType(img: ImageContent): string | undefined {
  return img.source?.media_type ?? (img as unknown as { mimeType?: string }).mimeType;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function getToolCallInputText(block: ToolCallContent): string {
  return block.rawInput ?? JSON.stringify(block.input, null, 2);
}

const WRITE_VIEW_KEYS = new Set(["path", "file_path", "content"]);

// A write's file text in place of its JSON. Streamed input is still incomplete
// JSON, and any other argument (a mode, a title) would vanish from this view,
// so those calls, and an empty file, keep the generic view.
const TOOL_FIELD_LABEL: CSSProperties = {
  padding: "4px 12px 4px 0",
  color: "var(--text-dim)",
  fontSize: "calc(11px + var(--chat-font-size-offset, 0px))",
  whiteSpace: "nowrap",
  verticalAlign: "top",
};

const TOOL_FIELD_VALUE: CSSProperties = {
  padding: "4px 0",
  color: "var(--text-muted)",
  fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
  fontFamily: "var(--font-mono)",
  overflowWrap: "anywhere",
};

// A value with newlines of its own keeps them, scrolled in place.
const TOOL_FIELD_BLOCK: CSSProperties = {
  margin: 0,
  padding: "8px 10px",
  maxHeight: 260,
  overflow: "auto",
  border: "1px solid var(--border)",
  borderRadius: 6,
  background: "var(--bg)",
  font: "inherit",
  lineHeight: 1.5,
  whiteSpace: "pre-wrap",
};

function ToolFieldRows({ fields }: { fields: ToolField[] }) {
  return (
    <table style={{ borderCollapse: "collapse" }}>
      <tbody>
        {fields.map((field) => (
          <tr key={field.key}>
            <td style={TOOL_FIELD_LABEL}>{field.key}</td>
            <td style={TOOL_FIELD_VALUE}>
              {field.multiline ? <pre style={TOOL_FIELD_BLOCK}>{field.value}</pre> : field.value}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function getWrittenFileText(block: ToolCallContent): string | null {
  if (block.rawInput !== undefined || !isWriteToolName(block.toolName)) return null;
  const { content } = block.input;
  if (typeof content !== "string" || content === "") return null;
  const paths = ["path", "file_path"].filter((key) => Object.hasOwn(block.input, key));
  // The header shows only one path, truncated to 120 characters. Keep JSON when
  // replacing it with content would hide any path information.
  if (paths.length !== 1) return null;
  const path = block.input[paths[0]];
  if (typeof path !== "string" || path.length > 120) return null;
  return Object.keys(block.input).every((key) => WRITE_VIEW_KEYS.has(key)) ? content : null;
}

function formatCustomType(type: string): string {
  return type || "extension";
}

/** 空白折叠后的预览文本；全空白返回空串（调用方据此显示 i18n 的「查看扩展消息」，
 *  d5-33 残余：原先该分支返回硬编码英文）。 */
function normalizedPreviewText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function previewText(text: string): string {
  const normalized = normalizedPreviewText(text);
  if (!normalized) return "";
  return normalized.length > 140 ? `${normalized.slice(0, 140)}...` : normalized;
}


/** pi's built-in tools whose cards show their path with the home folder as `~`. */
const HOME_SHORTENED_TOOLS = new Set(["read", "edit", "write", "ls"]);

export function getToolPreview(block: ToolCallContent): string {
  const input = block.input;
  if (!input || typeof input !== "object") return "";
  const keys = Object.keys(input);
  if (keys.length === 0) return "";

  // Common tool input patterns
  if ("command" in input) return String(input.command).slice(0, 120);
  // pi's own read, edit, write and ls cards show the home folder as `~`
  // (its TUI's renderToolPath() -> shortenHomePath()); other tools keep the path as written.
  const shorten = (path: string) => HOME_SHORTENED_TOOLS.has(block.toolName) ? shortenPath(path) : path;
  if ("path" in input) return shorten(String(input.path)).slice(0, 120);
  if ("file_path" in input) return shorten(String(input.file_path)).slice(0, 120);
  if ("pattern" in input) return String(input.pattern).slice(0, 120);
  if ("query" in input) return String(input.query).slice(0, 120);

  const first = input[keys[0]];
  return String(first).slice(0, 120);
}

function BashExecutionView({ message, sessionId }: { message: BashExecutionMessage; sessionId?: string }) {
  const fullOutputUrl = sessionId && message.fullOutputPath
    ? `/api/agent/${encodeURIComponent(sessionId)}/bash-output?path=${encodeURIComponent(message.fullOutputPath)}`
    : null;
  // A reused transcript row must never retain or display another exact
  // session/path/timestamp's readback, even if its request resolves late.
  return <ScopedBashExecutionView key={JSON.stringify([sessionId ?? null, message.fullOutputPath ?? null, message.timestamp ?? null])}
    message={message} fullOutputUrl={fullOutputUrl} />;
}

function ScopedBashExecutionView({ message, fullOutputUrl }: { message: BashExecutionMessage; fullOutputUrl: string | null }) {
  const { t } = useI18n();
  const [fullOutput, setFullOutput] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const [fullError, setFullError] = useState<string | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => () => requestRef.current?.abort(), []);
  useLayoutEffect(() => {
    if (fullOutput === null || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (document.activeElement === document.body) cardRef.current?.querySelector<HTMLButtonElement>("button.message-tool-disclosure")?.focus({ preventScroll: true });
  }, [fullOutput]);

  const isRunning = message.exitCode === undefined && !message.cancelled;
  // No output yet while running → keep the pending spinner; once chunks have
  // streamed in (bash_execution_update), show them as a partial result so a
  // long `!command` explains itself instead of looking stuck.
  const isPending = isRunning && !message.output && fullOutput === null;
  const isError = message.cancelled || (message.exitCode !== undefined && message.exitCode !== 0);
  const showFullButton = message.truncated && fullOutputUrl && fullOutput === null;
  const displayOutput = fullOutput ?? message.output;

  async function loadFullOutput(keyboard: boolean) {
    if (!fullOutputUrl || requestRef.current || fullOutput !== null) return;
    const request = new AbortController();
    requestRef.current = request;
    const current = () => !request.signal.aborted && requestRef.current === request;
    setLoadingFull(true);
    setFullError(null);
    try {
      const res = await fetch(fullOutputUrl, { signal: request.signal });
      const d = await res.json() as { success?: boolean; data?: { output?: string }; error?: string } | null;
      if (!current()) return;
      if (res.ok && d?.success === true && typeof d.data?.output === "string") {
        // Keep the pending read's button focusable but guarded against repeats.
        // Only its still-focused keyboard activation may transfer on removal.
        restoreFocus.current = keyboard && document.activeElement === viewRef.current;
        setFullOutput(d.data.output);
      } else {
        setFullError(typeof d?.error === "string" && d.error ? d.error : t("i18n.failed"));
      }
    } catch (e) {
      if (current()) setFullError(String(e));
    } finally {
      if (current()) {
        requestRef.current = null;
        setLoadingFull(false);
      }
    }
  }

  // Reuse the existing ToolCallBlock so user-run bash looks identical to an
  // agent-run bash tool call: same header, collapse behavior, result pane.
  // Synthesize an equivalent ToolCallContent + ToolResultMessage pair.
  const toolName = message.excludeFromContext ? "bash (local)" : "bash";
  const block: ToolCallContent = {
    type: "toolCall",
    toolCallId: `bash-${message.timestamp ?? ""}`,
    toolName,
    input: { command: message.command },
  };
  const result: ToolResultMessage | undefined = isPending
    ? undefined
    : {
        role: "toolResult",
        toolCallId: block.toolCallId,
        toolName,
        content: displayOutput ? [{ type: "text", text: isRunning ? `${displayOutput}\n…` : displayOutput }] : [],
        isError,
        timestamp: message.timestamp,
      };
  return (
    <div ref={cardRef} style={{ margin: "6px 0" }}>
      <ToolCallBlock block={block} result={result} defaultExpanded={isRunning} revealOutput={fullOutput !== null} />
      {message.truncated && fullOutputUrl && (
        <div className="message-bash-output-actions" style={{ padding: "4px 10px", fontSize: "var(--fs-micro)", marginTop: -1 }}>
          {showFullButton && (
            <button
              ref={viewRef}
              type="button"
              className="message-bash-output-action"
              onClick={event => void loadFullOutput(event.detail === 0)}
              aria-disabled={loadingFull}
              aria-busy={loadingFull}
              style={{ background: "none", border: "none", color: "var(--accent)", cursor: loadingFull ? "default" : "pointer", fontSize: "var(--fs-micro)", padding: 0, textDecoration: "underline" }}
            >
              {loadingFull ? t("i18n.loading") : t("i18n.viewFullOutput")}
            </button>
          )}
          <button
            type="button"
            className="message-bash-output-action"
            onClick={() => {
              void import("@/lib/desktop-native").then(({ downloadUrlAsFile }) =>
                downloadUrlAsFile(`${fullOutputUrl}&download=1`, "bash-output.log"),
              );
            }}
            style={{
              marginLeft: showFullButton ? 10 : 0,
              background: "none",
              border: "none",
              padding: 0,
              color: "var(--accent)",
              fontSize: "var(--fs-micro)",
              textDecoration: "underline",
              cursor: "pointer",
            }}
          >
            {t("i18n.downloadFullOutput")}
          </button>
          {fullError && <span className="message-bash-output-error" role="alert" style={{ marginLeft: 6, color: "var(--text-dim)", fontSize: "var(--fs-micro)" }}>({fullError})</span>}
        </div>
      )}
    </div>
  );
}
