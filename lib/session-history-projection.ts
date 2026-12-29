// Application-owned history projection (existing context API v1).
// No SDK, file access, live runtime, or provider context filtering. The producer
// supplies recorded session entries and the selected leaf. This is display
// history only; never use it to reconstruct provider input or execution state.
import type { AgentMessage, ImageContent, SessionEntry, SessionContext } from "./types";
import { normalizeToolCalls } from "./normalize";
import { withoutMessageSignatures } from "./message-signatures";
import { getThinkingPreview, getTurnAnchors, type TurnAnchorMessage } from "./message-display";
import { MAX_TOOL_RESULT_IMAGE_BYTES, TOOL_RESULT_IMAGE_MIMES } from "./tool-result-images";
import { slimToolResultMessage } from "./tool-result-details";

/** App-facing read port; no mutation or upstream manager methods exposed. */
export interface SessionHistorySource {
  getSessionId(): string;
  getSessionName(): string | undefined;
  getLeafId(): string | null;
  getEntries(): readonly unknown[];
}

/** Narrow boundary for a trusted session reader. SDK-specific entry payloads
 * are passed through intact; the projection only interprets its known fields.
 * This adapter is not a parser for externally supplied data or provider input.
 */
export function asSessionHistoryEntries(entries: readonly unknown[]): readonly SessionEntry[] {
  const history = entries as readonly SessionEntry[];
  // The SDK loader's parsed history is not necessarily a valid graph (a
  // hand-edited/corrupt file can contain duplicate identities or cycles).
  // Check all branches before any UI consumer walks one, including notices
  // and tree summaries. Unknown entry kinds retain their original payloads.
  const byId = indexHistory(history);
  const finished = new Set<string>();
  const path = new Set<string>();
  for (const entry of history) {
    if (finished.has(entry.id)) continue;
    let current: SessionEntry | undefined = entry;
    while (current && !finished.has(current.id)) {
      visitHistoryEntry(current, path);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    for (const id of path) finished.add(id);
    path.clear();
  }
  return history;
}

function indexHistory(entries: readonly SessionEntry[]): Map<string, SessionEntry> {
  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) {
    if (!entry || typeof entry.id !== "string" || !entry.id || byId.has(entry.id)) {
      throw new Error("Invalid session history entry identity");
    }
    byId.set(entry.id, entry);
  }
  return byId;
}

function visitHistoryEntry(entry: SessionEntry, seen: Set<string>): void {
  if (seen.has(entry.id)) throw new Error("Cyclic session history");
  seen.add(entry.id);
}

export function getLatestModelChange(entries: readonly SessionEntry[]): SessionContext["model"] {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "model_change") {
      return { provider: entry.provider, modelId: entry.modelId };
    }
  }
  return null;
}

/** Model from the newest assistant response metadata — the fallback the
 *  pre-wrapper UI displays when a session has no model_change entries. */
export function getLatestResponseModel(entries: readonly SessionEntry[]): SessionContext["model"] {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "message" && entry.message.role === "assistant") {
      const message = entry.message as { provider?: unknown; model?: unknown };
      if (typeof message.provider === "string" && typeof message.model === "string") {
        return { provider: message.provider, modelId: message.model };
      }
    }
  }
  return null;
}

export function getSessionSettings(entries: readonly SessionEntry[], leafId?: string | null): Pick<SessionContext, "thinkingLevel" | "model"> {
  if (leafId === null) return { thinkingLevel: "off", model: null };
  const branch = sliceActiveBranch(entries, leafId ?? null, entries.length);
  let thinkingLevel: string | undefined;

  for (let i = branch.length - 1; i >= 0 && thinkingLevel === undefined; i--) {
    const entry = branch[i];
    if (entry.type === "thinking_level_change") {
      thinkingLevel = entry.thinkingLevel;
    }
  }

  return {
    thinkingLevel: thinkingLevel ?? "off",
    model: getLatestModelChange(branch) ?? getLatestResponseModel(branch),
  };
}

export interface BuildSessionContextOptions {
  deferThinking?: boolean;
  deferToolResultImages?: boolean;
  tail?: number;
  excludeLeaf?: boolean;
  /**
   * Let a page run past `tail` to open on a whole turn (its leading user
   * message) instead of cutting a turn in half. Chat-view loads set this so a
   * window that stops mid-turn does not render that turn's leading messages
   * flat. API callers leave it unset: for them `tail` is an exact cap on the
   * ancestor chain (the documented route contract, pinned by e2e).
   */
  wholeTurns?: boolean;
  /** Session id used to build lazy URLs for historical tool-result images. */
  sessionId?: string;
}

export function buildSessionContext(
  entries: readonly SessionEntry[],
  leafId?: string | null,
  options: BuildSessionContextOptions = {},
): SessionContext {
  const { tail, excludeLeaf, wholeTurns } = options;
  // History pages retain the original branch order, including compacted messages.
  // SDK context filtering can drop a page's messages when firstKeptEntryId is outside it.
  const sliced = leafId === null ? [] : sliceActiveBranch(
    entries, leafId ?? null, tail && tail > 0 ? tail : entries.length, excludeLeaf, wholeTurns,
  );
  const parentId = sliced[0]?.parentId;
  const hasMore = Boolean(tail && tail > 0 && parentId && entries.some((entry) => entry.id === parentId));
  return renderSessionHistoryPage(entries, sliced, hasMore, getSessionSettings(entries, leafId), options);
}

/** Display-only formatting of an already selected and independently verified
 * history page. Native history adapter owns selection/settings; formatting
 * retains existing UI signatures, tool detail/image and turn semantics. */
export function renderSessionHistoryPage(
  entries: readonly SessionEntry[],
  sliced: readonly SessionEntry[],
  hasMore: boolean,
  settings: Pick<SessionContext, "thinkingLevel" | "model">,
  options: BuildSessionContextOptions = {},
): SessionContext {
  const turnsBefore = hasMore ? countTurnsBefore(entries, sliced) : 0;

  // Convert messages and their IDs together to keep fork/navigation targets aligned.
  const messages: AgentMessage[] = [];
  const entryIds: string[] = [];
  for (const entry of sliced) {
    const m = entryToUiMessage(entry, options);
    if (m) {
      messages.push(m);
      entryIds.push(entry.id);
    }
  }

  return {
    messages,
    entryIds,
    oldestEntryId: sliced[0]?.id ?? null,
    hasMore,
    turnsBefore,
    ...settings,
  };
}

/**
 * The fields of entryToUiMessage()'s result that getTurnAnchors() reads,
 * without converting the entry's body.
 */
function turnAnchorShape(entry: SessionEntry): TurnAnchorMessage | null {
  switch (entry.type) {
    case "message":
      return entry.message.role === "system" ? null : entry.message as AgentMessage;
    case "compaction":
      return { role: "custom", customType: "compaction", display: true };
    case "branch_summary":
      return entry.summary ? { role: "user" } : null;
    case "custom_message":
      return { role: "custom", customType: entry.customType, display: entry.display };
    default:
      return null;
  }
}

/**
 * Turns on the branch above a page (`page[0]` is its oldest entry): the anchors
 * the chat would group by (#791), from getTurnAnchors() over the branch down to
 * the page's end. The minimap numbers loaded turns from it, so a turn keeps its
 * number as older pages load. An anchor at the page's start that only the reply
 * above it makes one (an extension's message that opened a run) counts too:
 * the chat has no reply above its first message, so it shows that turn as the
 * page's leading segment, like a turn whose anchor is on the page above.
 */
function countTurnsBefore(entries: readonly SessionEntry[], page: readonly SessionEntry[]): number {
  const byId = indexHistory(entries);
  const above: TurnAnchorMessage[] = [];
  const seen = new Set(page.map((entry) => entry.id));
  let current = page[0]?.parentId ? byId.get(page[0].parentId) : undefined;
  while (current) {
    visitHistoryEntry(current, seen);
    const shape = turnAnchorShape(current);
    if (shape) above.push(shape);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  above.reverse();
  const shown = page.map(turnAnchorShape).filter((shape): shape is TurnAnchorMessage => shape !== null);
  const onBranch = getTurnAnchors([...above, ...shown]);
  const onPage = getTurnAnchors(shown);
  let turns = 0;
  for (let idx = 0; idx < onBranch.length; idx++) {
    if (onBranch[idx] && (idx < above.length || !onPage[idx - above.length])) turns++;
  }
  return turns;
}

/**
 * Entry that renders as a standalone visible message in the chat window:
 * user / assistant messages plus the compaction divider. toolResult entries,
 * hidden custom messages and session meta render as attachments or nothing,
 * so they must not consume the `tail` budget — counting raw entries starves
 * user messages out of the window in agent-heavy sessions (a 50-entry window
 * over a tool-heavy session can hold a single user message).
 */
function countsTowardTail(entry: SessionEntry): boolean {
  if (entry.type === "compaction") return true;
  if (entry.type === "branch_summary") return Boolean((entry as { summary?: string }).summary);
  if (entry.type !== "message") return false;
  const role = (entry as { message?: { role?: string } }).message?.role;
  return role === "user" || role === "assistant";
}

/**
 * Raw-entry ceiling for one page, so a span of tool traffic with few visible
 * anchors cannot balloon the payload. Scaled with `tail`; older history still
 * pages in via `before`.
 */
const MIN_RAW_WINDOW_ENTRIES = 200;
const rawWindowCap = (tail: number) => Math.max(MIN_RAW_WINDOW_ENTRIES, tail * 6);

/**
 * Extract the ancestor chain from `leafId` back toward the root, capped at
 * `tail` visible entries (most-recent first after the final reverse).
 * Iterative: a linear session's chain length equals its entry count, so a
 * recursive walk would overflow the stack. The result is still a valid prefix
 * of the active branch — older history is loaded on demand via pagination.
 */
export function sliceActiveBranch(
  entries: readonly SessionEntry[],
  leafId: string | null,
  tail: number,
  excludeLeaf = false,
  wholeTurns = false,
): SessionEntry[] {
  if (tail <= 0) return [...entries];
  const byId = indexHistory(entries);

  let leaf = leafId ? byId.get(leafId) : entries[entries.length - 1];
  // Pagination: `before` is the oldest entry already loaded, so the next page
  // must start at its parent to avoid duplicating `before` when prepended.
  if (excludeLeaf) leaf = leaf?.parentId ? byId.get(leaf.parentId) : undefined;
  if (!leaf) return [];
  const chain: SessionEntry[] = [];
  const seen = new Set<string>();
  if (excludeLeaf && leafId) seen.add(leafId);
  let current: SessionEntry | undefined = leaf;
  let visible = 0;
  const rawCap = rawWindowCap(tail);
  while (current) {
    visitHistoryEntry(current, seen);
    chain.push(current);
    if (countsTowardTail(current)) visible++;
    if (visible >= tail || chain.length >= rawCap) break;
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  // A window that stops mid-turn renders that turn's leading messages flat —
  // ChatWindow can only fold a turn into "Process details" from its anchor —
  // until the older page arrives and they collapse. Walk back to the anchor
  // so the page opens on whole turns; a turn too long to reach is left cut.
  // `wholeTurns` is opt-in: without it `tail` is an exact cap (API contract).
  if (wholeTurns && current && !startsTurn(current)) {
    const extension: SessionEntry[] = [];
    let cursor = current.parentId ? byId.get(current.parentId) : undefined;
    while (cursor && extension.length < MAX_TURN_EXTENSION_ENTRIES) {
      visitHistoryEntry(cursor, seen);
      extension.push(cursor);
      if (startsTurn(cursor)) {
        chain.push(...extension);
        break;
      }
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
  }
  // A cap can end just before a cycle closes. Do not return a repeated cursor.
  const parentId = chain.at(-1)?.parentId;
  if (parentId && (chain.some((entry) => entry.id === parentId) || (excludeLeaf && parentId === leafId))) {
    throw new Error("Cyclic session history");
  }
  chain.reverse();
  return chain;
}

/** Extra raw entries a page may take to reach the start of the turn it cut into. */
const MAX_TURN_EXTENSION_ENTRIES = 1500;

/** Entries that `isMessageGroupAnchor()` treats as the start of a displayed turn. */
function startsTurn(entry: SessionEntry): boolean {
  if (entry.type === "compaction") return true;
  if (entry.type === "custom_message") {
    return (entry as { customType?: string }).customType === "pi-web:subagent-notification";
  }
  if (entry.type === "branch_summary") return Boolean((entry as { summary?: string }).summary);
  return entry.type === "message" && (entry as { message?: { role?: string } }).message?.role === "user";
}
function parseEntryTimestamp(timestamp: string): number | undefined {
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function base64ImageInfo(block: unknown): { bytes: number; mime?: string } | null {
  if (!isRecord(block) || block.type !== "image") return null;

  let data: string | undefined;
  let mime: string | undefined;
  if (typeof block.data === "string") {
    data = block.data;
    mime = typeof block.mimeType === "string" ? block.mimeType : undefined;
  } else if (isRecord(block.source) && block.source.type === "base64" && typeof block.source.data === "string") {
    data = block.source.data;
    mime = typeof block.source.media_type === "string" ? block.source.media_type : undefined;
  }
  if (!data) return null;

  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return { bytes: Math.max(0, Math.floor(data.length * 3 / 4) - padding), mime };
}

function deferToolResultBase64Images(
  message: AgentMessage,
  sessionId: string | undefined,
  entryId: string,
): AgentMessage {
  if (message.role !== "toolResult") return message;

  let omitted = 0;
  let bytes = 0;
  const mimes = new Set<string>();
  const content = message.content.flatMap((block, blockIndex) => {
    const image = base64ImageInfo(block);
    if (!image) return [block];

    // Keep the initial history response small, but preserve an image block that
    // the browser can load only when its collapsed tool result is expanded.
    if (
      sessionId &&
      image.mime &&
      TOOL_RESULT_IMAGE_MIMES.has(image.mime) &&
      image.bytes > 0 &&
      image.bytes <= MAX_TOOL_RESULT_IMAGE_BYTES
    ) {
      const source: ImageContent["source"] = {
        type: "url",
        media_type: image.mime,
        url: `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}/tool-result-image?blockIndex=${blockIndex}`,
      };
      return [{ type: "image", source } satisfies ImageContent];
    }

    // Retain the old bounded fallback for callers that do not have a session id.
    omitted += 1;
    bytes += image.bytes;
    if (image.mime) mimes.add(image.mime);
    return [];
  });
  if (omitted === 0) return { ...message, content };

  const mimeText = mimes.size > 0 ? `: ${[...mimes].join(", ")}` : "";
  content.push({
    type: "text",
    text: `[${omitted} tool result image${omitted === 1 ? "" : "s"} omitted from initial history payload${mimeText}, ~${bytes} bytes]`,
  });
  return { ...message, content };
}

// Convert a session entry on the active branch into a UI message.
// Returns null for entries that do not map to chat history (metadata, non-message types).
function entryToUiMessage(
  entry: SessionEntry,
  options: BuildSessionContextOptions,
): AgentMessage | null {
  // Supported message roles: user, assistant, toolResult, bashExecution.
  // bashExecution messages enter the case "message" branch (entry.type === "message").
  // The early return at line below ("!options.deferThinking || message.role !== "assistant"")
  // passes non-assistant messages — including bashExecution — through unchanged.
  // normalizeToolCalls is a secondary guard (returns non-assistant messages as-is).
  switch (entry.type) {
    case "message": {
      // Transcript system messages carry the prompt and tool loadout (Pi >= 0.86).
      // They are provider input, not conversation, so they never render.
      if (entry.message.role === "system") return null;
      const displayMessage = withoutMessageSignatures(entry.message);
      // Tool-result details are projected to the fields the UI renders:
      // extensions can persist megabytes there (see lib/tool-result-details.ts).
      const normalized = slimToolResultMessage(normalizeToolCalls(displayMessage));
      let message = options.deferToolResultImages
        ? deferToolResultBase64Images(normalized, options.sessionId, entry.id)
        : normalized;
      const legacyContent = message.role === "assistant" ? (message as { content: unknown }).content : undefined;
      if (typeof legacyContent === "string") {
        message = { ...message, content: [{ type: "text", text: legacyContent }] } as AgentMessage;
      }
      if (!options.deferThinking || message.role !== "assistant") return message;
      const content = message.content;
      return {
        ...message,
        content: content.map((block) => (
          block.type === "thinking" && block.thinking.trim() !== ""
            ? { ...block, thinking: getThinkingPreview(block.thinking), deferred: true }
            : block
        )),
      };
    }
    case "compaction":
      return {
        role: "custom",
        customType: "compaction",
        content: entry.summary,
        display: true,
        details: {
          tokensBefore: entry.tokensBefore,
          firstKeptEntryId: entry.firstKeptEntryId,
        },
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "branch_summary":
      if (!entry.summary) return null;
      // A divider like compaction, not a user bubble: it was never typed, so it must not
      // offer Edit / Fork or be counted as the user's turn.
      return {
        role: "custom",
        customType: "branch_summary",
        content: entry.summary,
        display: true,
        details: entry.details,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "custom_message":
      return {
        role: "custom",
        customType: entry.customType,
        content: entry.content,
        display: entry.display,
        details: entry.details,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    default:
      return null;
  }
}
