import { createReadStream, createWriteStream } from "node:fs";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { replaceFileAtomicStream } from "./atomic-file.ts";

const DAMAGED = "This chat's transcript is damaged and cannot be continued in a project";

function parseEntry(line: string): Record<string, unknown> {
  try {
    const entry: unknown = JSON.parse(line);
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(DAMAGED);
    return entry as Record<string, unknown>;
  } catch {
    throw new Error(DAMAGED);
  }
}

async function* transcriptLines(file: string): AsyncGenerator<string> {
  const input = createReadStream(file, "utf8");
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (line.trim()) yield line;
    }
  } finally {
    lines.close();
    input.destroy();
  }
}

/** Read and validate one immutable private copy before SDK forkFrom reads it.
 * The SDK repairs a missing final newline and skips invalid JSON lines. Never
 * let that repair touch the user's original or silently discard its history.
 * One line at a time, preserve every opaque entry, normalize only BOM/newlines.
 */
export async function snapshotChatTranscript(
  source: string, snapshot: string, expected: { sessionId: string; cwd: string },
): Promise<number> {
  let headerVersion: number | undefined;
  async function* copy() {
    for await (const raw of transcriptLines(source)) {
      const line = headerVersion === undefined ? raw.replace(/^\uFEFF/, "") : raw;
      const entry = parseEntry(line);
      if (headerVersion === undefined) {
        if (entry.type !== "session" || entry.id !== expected.sessionId || entry.cwd !== expected.cwd) throw new Error(DAMAGED);
        const version = entry.version ?? 1;
        if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) throw new Error(DAMAGED);
        headerVersion = version;
      } else if (entry.type === "session" || typeof entry.type !== "string") {
        throw new Error(DAMAGED);
      }
      yield `${line}\n`;
    }
    if (headerVersion === undefined) throw new Error(DAMAGED);
  }
  await pipeline(Readable.from(copy()), createWriteStream(snapshot, { flags: "wx", mode: 0o600 }));
  if (headerVersion === undefined) throw new Error(DAMAGED);
  return headerVersion;
}

/** Remove system messages from a copied transcript, rejoining their children.
 * Two streamed passes; preserve the original entry bodies/order and rewrite
 * only erased parent references plus the optional copied header origin.
 */
export async function forgetChatSystemPrompt(file: string, options: { parentSession?: string } = {}): Promise<void> {
  const parents = new Map<string, string | null>();
  for await (const line of transcriptLines(file)) {
    const entry = parseEntry(line);
    const message = entry.message as { role?: string } | undefined;
    if (entry.type === "message" && message?.role === "system" && typeof entry.id === "string") {
      parents.set(entry.id, (entry.parentId as string | null | undefined) ?? null);
    }
  }

  const resolved = new Map<string, string | null>();
  const survivor = (id: string | null | undefined): string | null => {
    let current = id ?? null;
    const visited = new Set<string>();
    while (current !== null && parents.has(current)) {
      if (resolved.has(current)) {
        current = resolved.get(current) ?? null;
        break;
      }
      if (visited.has(current)) throw new Error(DAMAGED);
      visited.add(current);
      current = parents.get(current) ?? null;
    }
    for (const removed of visited) resolved.set(removed, current);
    return current;
  };
  // Validate every removed chain even when a corrupt cycle has no surviving child.
  for (const id of parents.keys()) survivor(id);

  await replaceFileAtomicStream(file, async (tempPath) => {
    async function* rewritten() {
      for await (const line of transcriptLines(file)) {
        const entry = parseEntry(line);
        const message = entry.message as { role?: string } | undefined;
        if (entry.type === "message" && message?.role === "system" && typeof entry.id === "string") continue;
        const next = entry.type === "session" && options.parentSession !== undefined
          ? { ...entry, parentSession: options.parentSession }
          : "parentId" in entry
            ? { ...entry, parentId: survivor(entry.parentId as string | null | undefined) }
            : entry;
        yield `${JSON.stringify(next)}\n`;
      }
    }
    // pipeline honors backpressure and closes both streams before atomic fsync
    // and replacement, including failures (e.g. Windows cannot remove an open file).
    await pipeline(Readable.from(rewritten()), createWriteStream(tempPath, { flags: "r+", mode: 0o600 }));
  });
}
