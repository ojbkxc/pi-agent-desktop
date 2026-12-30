import { appendFileSync, closeSync, constants, fstatSync, mkdirSync, openSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join, resolve } from "path";
import { defaultAgentDir } from "./agent-dir";

/**
 * Cross-session prompt history (ISSUE-11).
 *
 * Pi's composer ↑/↓ recall used to read only the current session's transcript,
 * so a fresh session recalled nothing. This module persists every submitted
 * prompt to `<agentDir>/prompt-history.jsonl` (one JSON line per entry, shared
 * schema with cc-haha's `history.jsonl`) and lists it back scoped by project
 * and/or session — the server side of the cc-haha `promptHistoryApi` contract.
 *
 * The file is append-only: `appendFileSync` with flag `"a"` never truncates, so
 * a crash mid-write can leave a partial last line. Each subsequent append fences
 * its own record with a leading newline, so that line cannot swallow the next
 * complete prompt. Reads skip malformed lines. This is the same append-only pattern pi's
 * `lib/background-jobs/store.ts` and `lib/scheduled-tasks/store.ts` rely on.
 */

export const DEFAULT_PROMPT_HISTORY_LIMIT = 100;
export const MAX_PROMPT_HISTORY_LIMIT = 200;
const MAX_DISPLAY_LENGTH = 100_000;
// The normal writer caps display at 100k UTF-16 units; even worst-case JSON
// escaping fits this record bound, with room for project/session metadata.
const MAX_RECORD_BYTES = 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const NONBLOCK = constants.O_NONBLOCK || 0;

export class PromptHistoryInputError extends Error {}

export type PromptHistoryItem = {
  display: string;
  timestamp: number;
  sessionId?: string;
};

export type ListPromptHistoryOptions = {
  project?: string;
  projectRoot?: string;
  sessionId?: string;
  limit?: number;
  sessionOnly?: boolean;
};

export type AppendPromptHistoryInput = {
  display: string;
  project?: string;
  sessionId?: string;
  timestamp?: number;
};

type HistoryLogEntry = {
  display: string;
  timestamp?: number;
  project?: string;
  sessionId?: string;
};

/** `<agentDir>/prompt-history.jsonl` — the shared prompt log. */
export function getPromptHistoryFilePath(): string {
  return join(defaultAgentDir(), "prompt-history.jsonl");
}

/**
 * Normalize a project path to the canonical comparison key. `resolve` makes the
 * path absolute and platform-correct (so `C:/a/b` and `C:\a\b` match on
 * Windows), `normalize("NFC")` keeps the same Unicode form on both sides.
 */
function normalizeProjectPath(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return resolve(trimmed).normalize("NFC");
}

function clampLimit(limit: number | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) {
    return DEFAULT_PROMPT_HISTORY_LIMIT;
  }
  return Math.max(1, Math.min(Math.floor(limit), MAX_PROMPT_HISTORY_LIMIT));
}

function parseLine(line: string): HistoryLogEntry | null {
  try {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const entry = parsed as HistoryLogEntry;
    if (typeof entry.display !== "string" || entry.display.trim().length === 0) return null;
    // Retain only the contract fields, not unrelated stored metadata, in
    // the bounded result window.
    return {
      display: entry.display,
      ...(typeof entry.timestamp === "number" ? { timestamp: entry.timestamp } : {}),
      ...(typeof entry.project === "string" ? { project: entry.project } : {}),
      ...(typeof entry.sessionId === "string" ? { sessionId: entry.sessionId } : {}),
    };
  } catch {
    // A partial line from a crash mid-append is skipped, not fatal.
    return null;
  }
}

/** Read backwards from the size observed on this descriptor. Decode only a
 * whole bounded record, not chunks: multibyte UTF-8 may cross an arbitrary
 * chunk boundary. A very large line is discarded through its preceding LF.
 * Small asynchronous reads yield to the server between chunks and the caller
 * can stop as soon as its result window is full.
 */
async function* newestHistoryLines(path: string): AsyncGenerator<string> {
  const handle = await open(path, constants.O_RDONLY | NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("Prompt history is not a regular file");
    let end = stat.size;
    let parts: Buffer[] = [];
    let length = 0;
    let oversized = false;
    const add = (part: Buffer) => {
      if (oversized || !part.length) return;
      if (length + part.length > MAX_RECORD_BYTES) {
        parts = [];
        length = 0;
        oversized = true;
        return;
      }
      parts.push(part);
      length += part.length;
    };
    const finish = (): string | undefined => {
      const result = !oversized && length
        ? Buffer.concat(parts.reverse(), length).toString("utf8")
        : undefined;
      parts = [];
      length = 0;
      oversized = false;
      return result;
    };

    while (end > 0) {
      const size = Math.min(READ_CHUNK_BYTES, end);
      const start = end - size;
      const chunk = Buffer.allocUnsafe(size);
      // Regular-file reads can be short; do not splice noncontiguous bytes
      // if the file has been externally truncated during a request.
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(chunk, offset, size - offset, start + offset);
        if (!bytesRead) throw new Error("Prompt history changed while reading");
        offset += bytesRead;
      }
      let right = size;
      while (right > 0) {
        const newline = chunk.lastIndexOf(10, right - 1);
        if (newline < 0) {
          add(chunk.subarray(0, right));
          break;
        }
        add(chunk.subarray(newline + 1, right));
        const line = finish();
        if (line !== undefined) yield line;
        right = newline;
      }
      end = start;
    }
    const first = finish();
    if (first !== undefined) yield first;
  } finally {
    await handle.close();
  }
}

/**
 * Reads prompt history from `<agentDir>/prompt-history.jsonl`, newest-first.
 *
 * Current-session entries come first (newest-first), followed by other sessions
 * in the same project (newest-first), within the bounded `limit` window — the
 * same ordering cc-haha's TUI Up/Down history uses. Fails closed when neither a
 * project nor a session scope is given, so an unscoped request cannot enumerate
 * prompts across every project on disk.
 */
export async function listPromptHistory(
  options: ListPromptHistoryOptions = {},
): Promise<PromptHistoryItem[]> {
  const limit = clampLimit(options.limit);
  const sessionId = options.sessionId?.trim() || undefined;
  const sessionOnly = options.sessionOnly === true;
  const acceptedProjects = new Set<string>();
  const normalizedProject = normalizeProjectPath(options.project);
  const normalizedProjectRoot = normalizeProjectPath(options.projectRoot);
  if (normalizedProject) acceptedProjects.add(normalizedProject);
  if (normalizedProjectRoot) acceptedProjects.add(normalizedProjectRoot);

  if (sessionOnly && !sessionId) return [];
  if (acceptedProjects.size === 0 && !sessionId) return [];

  const currentSessionRaw: HistoryLogEntry[] = [];
  const otherSessionRaw: HistoryLogEntry[] = [];

  try {
    for await (const line of newestHistoryLines(getPromptHistoryFilePath())) {
      if (!line.trim()) continue;
      const entry = parseLine(line);
      if (!entry) continue;

      const matchesSession = Boolean(sessionId && entry.sessionId === sessionId);
      if (sessionOnly) {
        if (!matchesSession) continue;
      } else if (acceptedProjects.size > 0) {
        const entryProject = typeof entry.project === "string"
          ? normalizeProjectPath(entry.project)
          : null;
        const matchesProject = Boolean(entryProject && acceptedProjects.has(entryProject));
        if (!matchesSession && !matchesProject) continue;
      } else if (sessionId) {
        if (!matchesSession) continue;
      }

      if (matchesSession) currentSessionRaw.push(entry);
      else otherSessionRaw.push(entry);

      if (currentSessionRaw.length + otherSessionRaw.length >= limit) break;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const ordered = [...currentSessionRaw, ...otherSessionRaw].slice(0, limit);
  return ordered.map((entry) => ({
    display: entry.display,
    timestamp: typeof entry.timestamp === "number" && Number.isFinite(entry.timestamp)
      ? entry.timestamp
      : 0,
    ...(typeof entry.sessionId === "string" && entry.sessionId ? { sessionId: entry.sessionId } : {}),
  }));
}

/**
 * Appends a desktop prompt submission to `<agentDir>/prompt-history.jsonl`.
 * Append-only: the file is never rewritten, so a crash cannot truncate prior
 * history. An empty/whitespace display is dropped (nothing worth recalling).
 */
export function appendPromptHistory(input: AppendPromptHistoryInput): void {
  const display = input.display.trimEnd();
  if (!display.trim()) return;

  const cappedDisplay = display.length > MAX_DISPLAY_LENGTH
    ? display.slice(0, MAX_DISPLAY_LENGTH)
    : display;

  const project = normalizeProjectPath(input.project) ?? "";
  const sessionId = input.sessionId?.trim() || undefined;
  const timestamp = typeof input.timestamp === "number" && Number.isFinite(input.timestamp)
    ? input.timestamp
    : Date.now();

  const entry: HistoryLogEntry = {
    display: cappedDisplay,
    timestamp,
    project,
    ...(sessionId ? { sessionId } : {}),
  };

  const record = JSON.stringify(entry);
  if (Buffer.byteLength(record, "utf8") > MAX_RECORD_BYTES) {
    throw new PromptHistoryInputError("Prompt history record is too large");
  }
  const path = getPromptHistoryFilePath();
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | NONBLOCK, 0o600);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("Prompt history is not a regular file");
    // Every append fences itself, avoiding a separate tail-check race and
    // never rewriting a prior record, including a valid legacy non-LF tail.
    // Blank separator lines are ignored by JSONL readers.
    appendFileSync(fd, `\n${record}\n`, "utf8");
  } finally {
    closeSync(fd);
  }
}
