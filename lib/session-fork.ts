import { randomBytes, randomUUID } from "crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { basename, dirname, join, resolve } from "path";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent";
import { replaceFileAtomicSync } from "./atomic-file";
import { forkSessionName, sessionDisplayTitle } from "./session-fork-name";
import { scanSessionFileInfo } from "./session-list-scanner";
import { readSubagentRun } from "./subagents";
import { SIDE_SESSION_NAME } from "./session-family";
import { appendClearedSessionToolSelection, createSessionToolSelectionEntry, readSessionToolSelection } from "./session-tool-selection";
import { forgetChatSystemPrompt, snapshotChatTranscript } from "./chat-continue";
import { asSessionHistoryEntries } from "./session-history-projection";
import { ChatContinuationConflictError, type ChatContinuationSource, type PreparedChatContinuation } from "./chat-continuation";
import { independentSessionStorageEnabled, isIndependentSessionStoragePath } from "./independent-session-storage";
import { createSideBoundaryEntry, createSideMetadataEntry, readSideRelation } from "./side-session";
import type { SessionEntry } from "./types";

/**
 * The sidebar's Fork: pi's `/clone` (a copy of the current branch, positioned
 * at its leaf) done on disk, so it never needs, starts or touches an
 * AgentSession and works while the source runs. Unlike `/clone`, the copy is
 * named: the source's title plus a short random suffix (session-fork-name.ts).
 */

export type SessionForkRefusal = "not_found" | "unsaved" | "empty" | "subagent" | "side";

export class SessionForkError extends Error {
  constructor(readonly code: SessionForkRefusal, message: string) {
    super(message);
    this.name = "SessionForkError";
  }
}

/** The session list's first message for a session with no user text (scanSessionFileInfo()). */
const NO_USER_TEXT = "(no messages)";

/**
 * The title the sidebar shows for the source, read as the session list reads
 * its row: the newest `session_info` name in the file, else its first user
 * message. Null when the source has neither (shell-only, or only images from
 * its user): the list's "(no messages)" placeholder is no title to keep, and
 * the copy is left unnamed, to take its first real message as pi's `/clone`
 * would. Undefined when the file cannot be read (not written yet) or the
 * title is blank.
 */
export async function readForkSourceTitle(sourcePath: string): Promise<string | null | undefined> {
  const scanned = await scanSessionFileInfo(sourcePath);
  if (!scanned) return undefined;
  if (!scanned.name && scanned.firstMessage === NO_USER_TEXT) return null;
  return sessionDisplayTitle(scanned).trim() || undefined;
}

/**
 * Copies the branch that ends at the leaf into a new session file beside the
 * source (same directory and cwd, header `parentSession` = the source) and
 * names the copy after `sourceTitle` (readForkSourceTitle(); without one, or
 * with a blank one, after the source's id, as a row with no title shows it)
 * plus 4 random hex digits; `sourceTitle` null leaves the copy unnamed.
 * `liveLeafId` is an open wrapper's leaf (null: its leaf was reset before the
 * first entry); undefined means the file's own leaf, its last entry.
 *
 * Only entries already on disk are copied: pi appends each finished entry
 * synchronously in this process, so a run in progress contributes what it has
 * finished. Opens its own SessionManager, because createBranchedSession()
 * repoints the instance it runs on: never the cached reader of
 * openSessionManager() nor a wrapper's. The name is a `session_info` entry
 * appended on that instance, as a rename appends one, so only the copy gets
 * it. pi's open-time migration may rewrite an old-version source, as viewing
 * it does; the source is otherwise unchanged.
 */
export function forkSessionBranch(
  sourcePath: string,
  liveLeafId?: string | null,
  sourceTitle?: string | null,
): { sessionId: string; path: string; name: string | undefined } {
  return copySessionBranch(sourcePath, liveLeafId, (manager) => (sourceTitle === null ? undefined : forkSessionName(
    sourceTitle?.trim() || manager.getSessionId().slice(0, 12),
    randomBytes(2).toString("hex"),
    typeof manager.getHeader()?.parentSession === "string",
  )));
}

/**
 * The same copy as a side chat (ADR 0007, `lib/side-session.ts`): the metadata
 * entry goes directly after the header, where the list's bounded head read
 * finds it, with the first copied entry chained under it, and the hidden
 * boundary message goes last, as the new leaf. A parent reads its tool pin from
 * the whole file, and the copy holds one branch, so the pin is written again
 * before the boundary: one set on another branch still binds the side chat. The
 * copy is brand new and has no wrapper yet, so this is the only rewrite it ever
 * gets.
 */
export function createSideSession(
  sourcePath: string,
  liveLeafId?: string | null,
  name: string = SIDE_SESSION_NAME,
): { sessionId: string; path: string } {
  const copy = copySessionBranch(sourcePath, liveLeafId, () => name);
  if (!isIndependentSessionStoragePath(copy.path)) throw new SessionForkError("not_found", "Session storage ownership changed");
  const [header, first, ...rest] = readFileSync(copy.path, "utf8").trimEnd().split("\n");
  const firstEntry = JSON.parse(first) as { parentId?: string | null };
  const metadata = createSideMetadataEntry(copy.sourceSessionId, `side-${randomUUID()}`, firstEntry.parentId ?? null);
  firstEntry.parentId = metadata.id;
  const leaf = JSON.parse(rest.at(-1) ?? first) as { id: string };
  const pin = copy.toolSelection && createSessionToolSelectionEntry(copy.toolSelection, `side-tools-${randomUUID()}`, leaf.id);
  const boundary = createSideBoundaryEntry(`side-boundary-${randomUUID()}`, pin?.id ?? leaf.id);
  const added = [...(pin ? [pin] : []), boundary].map((entry) => JSON.stringify(entry));
  // Atomic: a crash mid-write would otherwise leave a session file cut in half.
  replaceFileAtomicSync(copy.path, [header, JSON.stringify(metadata), JSON.stringify(firstEntry), ...rest, ...added].join("\n") + "\n");
  return { sessionId: copy.sessionId, path: copy.path };
}

function copySessionBranch(
  sourcePath: string,
  liveLeafId: string | null | undefined,
  nameFor: (source: SessionManager) => string | undefined,
): { sessionId: string; path: string; name: string | undefined; sourceSessionId: string; toolSelection: string[] | undefined } {
  const live = liveLeafId !== undefined;
  if (!isIndependentSessionStoragePath(sourcePath, { allowMissing: true })) throw new SessionForkError("not_found", "Session not found");
  // SessionManager.open() of a missing path silently starts an empty session.
  if (!existsSync(sourcePath)) {
    throw live
      ? new SessionForkError("unsaved", "This session has not been saved yet. Send a message before forking it.")
      : new SessionForkError("not_found", "Session not found");
  }
  // The copy goes beside the source: since pi 1.8 open() without a sessionDir
  // would put it in the default folder of the session's cwd instead.
  if (!isIndependentSessionStoragePath(sourcePath)) throw new SessionForkError("not_found", "Session not found");
  const manager = SessionManager.open(sourcePath, dirname(sourcePath));
  const leafId = live ? liveLeafId : manager.getLeafId();
  if (!leafId) throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  // The wrapper's leaf is an entry not written yet.
  if (!manager.getEntry(leafId)) {
    throw new SessionForkError("unsaved", "This session has not been saved yet. Send a message before forking it.");
  }

  const branch = manager.getBranch(leafId);
  // A copy carrying a subagent's metadata would be read as that subagent and
  // folded, out of sight, into its parent's family.
  if (readSubagentRun(branch as unknown as SessionEntry[], "", sourcePath)) {
    throw new SessionForkError("subagent", "A subagent session cannot be forked");
  }
  // The same read for a side chat: forking it would leak its parent's context
  // into a visible session (ADR 0007; promote is the intended path).
  if (readSideRelation(branch as unknown as SessionEntry[])) {
    throw new SessionForkError("side", "A side chat cannot be forked");
  }
  if (!branch.some((entry) => entry.type === "message")) {
    throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  }

  // Read before createBranchedSession() repoints the instance to the copy.
  const name = nameFor(manager);
  const sourceSessionId = manager.getSessionId();
  const toolSelection = readSessionToolSelection(manager.getEntries() as unknown as SessionEntry[]);
  if (!isIndependentSessionStoragePath(sourcePath)
      || !isIndependentSessionStoragePath(manager.getSessionDir(), { directory: true })) {
    throw new SessionForkError("not_found", "Session storage ownership changed");
  }
  const path = manager.createBranchedSession(leafId);
  if (path && !isIndependentSessionStoragePath(path, { allowMissing: true })) throw new SessionForkError("not_found", "Session storage ownership changed");
  // Appended to the copy's file; a shell-only copy keeps it in memory until
  // it is written below.
  if (name) manager.appendSessionInfo(name);
  if (path && !existsSync(path)) {
    // pi writes the copy only once it has a user or assistant message; a
    // shell-only branch (pi-web keeps those sessions) is written here.
    const header = manager.getHeader();
    if (header) {
      const content = [header, ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
      writeFileSync(path, content, { encoding: "utf8", flag: "wx" });
    }
  }
  if (!path || !existsSync(path)) throw new Error("Failed to fork the session");
  return { sessionId: manager.getSessionId(), path, name, sourceSessionId, toolSelection };
}

// Full chat -> project copy, distinct from a branch fork. The SDK's forkFrom
// loads (and may repair) its input path. Give it a private validated snapshot,
// never the original chat. Nothing with a .jsonl suffix is published in the
// destination's visible session directory until stripping succeeds.
export async function prepareChatProjectCopy(
  source: ChatContinuationSource, cwd: string,
): Promise<PreparedChatContinuation> {
  // Use the SDK's own destination directory calculation rather than
  // duplicating its cwd/path encoding. A fresh manager has no written session.
  const independent = independentSessionStorageEnabled();
  const ownershipChanged = () => new ChatContinuationConflictError("Independent session storage ownership changed; no copy was authorized.");
  if (!isIndependentSessionStoragePath(source.path)) throw ownershipChanged();
  // SDK create() computes the path without touching it until first persist.
  const destinationDir = SessionManager.create(cwd).getSessionDir();
  if (!isIndependentSessionStoragePath(destinationDir, { directory: true, allowMissing: true })) throw ownershipChanged();
  mkdirSync(destinationDir, { recursive: true });
  if (!isIndependentSessionStoragePath(destinationDir, { directory: true })) throw ownershipChanged();
  const stagingDir = mkdtempSync(join(destinationDir, ".chat-continuation-"));
  const stagingIdentity = independent ? lstatSync(stagingDir, { bigint: true }) : null;
  const stagingOwned = () => {
    if (!independent) return true;
    if (!independentSessionStorageEnabled() || !isIndependentSessionStoragePath(destinationDir, { directory: true })) return false;
    try {
      const current = lstatSync(stagingDir, { bigint: true });
      return current.isDirectory() && !current.isSymbolicLink()
        && stagingIdentity !== null && current.dev === stagingIdentity.dev && current.ino === stagingIdentity.ino;
    } catch { return false; }
  };
  const discard = () => {
    // Never traverse a redirected parent to remove a same-named foreign
    // staging directory. A lost staging identity needs manual cleanup.
    if (!stagingOwned()) return;
    if (!independent) {
      rmSync(stagingDir, { recursive: true, force: true });
      return;
    }
    // Cleanup is best-effort after an already committed publication. Never
    // turn a verified success into a generic retryable failure.
    try { rmSync(stagingDir, { recursive: true, force: true }); }
    catch { console.warn("[pi-web] Independent chat continuation staging cleanup not confirmed"); }
  };
  const snapshot = join(stagingDir, "source.jsonl");
  try {
    if (!stagingOwned() || !isIndependentSessionStoragePath(source.path)) throw ownershipChanged();
    const version = await snapshotChatTranscript(source.path, snapshot, source);
    if (!stagingOwned() || !isIndependentSessionStoragePath(source.path)) throw ownershipChanged();
    if (version > CURRENT_SESSION_VERSION) throw new Error("Unsupported source transcript version");
    // SDK migration runs only against this private snapshot for old versions;
    // forkFrom writes the current header, so it must not receive old entries.
    if (version < CURRENT_SESSION_VERSION) SessionManager.open(snapshot, stagingDir);
    const manager = SessionManager.forkFrom(snapshot, cwd, stagingDir);
    const copiedFile = manager.getSessionFile();
    const sessionId = manager.getSessionId();
    if (!copiedFile || dirname(copiedFile) !== stagingDir || !sessionId) throw new Error("Chat continuation copy failed");
    rmSync(snapshot, { force: true });
    chmodSync(copiedFile, 0o600);

    // Refuse a corrupt/ambiguous graph before reparenting erased system entries.
    // The same validator used by the app's history projection owns identity/cycle checks.
    const entries = asSessionHistoryEntries(manager.getEntries());
    for (const entry of entries) {
      if (entry.parentId !== null && typeof entry.parentId !== "string") throw new Error("Invalid chat transcript parent");
    }
    appendClearedSessionToolSelection(manager);
    // The SDK fork currently points at the private snapshot; restore the
    // verified original origin while stripping the obsolete chat prompt/tools.
    if (!stagingOwned()) throw ownershipChanged();
    await forgetChatSystemPrompt(copiedFile, { parentSession: resolve(source.path) });

    const target = join(destinationDir, basename(copiedFile));
    let published = false;
    return {
      publish() {
        if (published) throw new Error("Chat continuation already published");
        // Same-directory-volume hard-link publication is atomic and fails if
        // the generated destination already exists. No unsafe copy fallback.
        if (!stagingOwned() || !isIndependentSessionStoragePath(source.path)
            || !isIndependentSessionStoragePath(target, { allowMissing: true })) throw ownershipChanged();
        const copy = independent ? lstatSync(copiedFile, { bigint: true }) : null;
        if (copy && (!copy.isFile() || copy.isSymbolicLink() || copy.nlink !== BigInt(1))) throw ownershipChanged();
        const sameCopy = (path: string, links: bigint) => {
          const observed = lstatSync(path, { bigint: true });
          return copy !== null && observed.isFile() && !observed.isSymbolicLink()
            && observed.dev === copy.dev && observed.ino === copy.ino
            && observed.size === copy.size && observed.nlink === links;
        };
        linkSync(copiedFile, target);
        published = true;
        if (independent) {
          // The exclusive link is now the published copy. Drop its private
          // staging link before returning so the catalogue sees nlink=1.
          // If that cannot be verified, do not claim a retryable failure or
          // delete the target by name: a copy may already exist.
          try {
            if (!stagingOwned() || !sameCopy(copiedFile, BigInt(2)) || !sameCopy(target, BigInt(2))) throw ownershipChanged();
            unlinkSync(copiedFile);
            if (!isIndependentSessionStoragePath(target) || !sameCopy(target, BigInt(1))) throw ownershipChanged();
          } catch {
            throw new ChatContinuationConflictError("Copy publication is unconfirmed; a copy may already exist. Verify the destination before retrying.");
          }
        }
        return { sessionId, path: target };
      },
      discard,
    };
  } catch (error) {
    discard();
    throw error;
  }
}
