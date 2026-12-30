// SDK compatibility source/target adapter for chat continuation.
import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { isChatFolderPath, isChatWorkspacePath } from "./chat-workspace";
import { allowFileRoot } from "./file-access";
import { getRpcSession } from "./rpc-manager";
import { cacheSessionPath, invalidateSessionListCache, readSessionHeader, resolveSessionPath } from "./session-reader";
import { prepareChatProjectCopy } from "./session-fork";
import type { ChatContinuationPort } from "./chat-continuation";
import { isIndependentSessionStoragePath } from "./independent-session-storage";

function fingerprint(path: string): string | null {
  try {
    const stat = statSync(path, { bigint: true });
    return stat.isFile() ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : null;
  } catch {
    return null;
  }
}

export const chatContinuationPort: ChatContinuationPort = {
  async resolveTarget(raw) {
    const cwd = resolve(raw);
    if (isChatWorkspacePath(cwd)) return { ok: false, error: "Choose a project folder" };
    try {
      if (!(await stat(cwd)).isDirectory()) return { ok: false, error: `Directory does not exist: ${cwd}` };
    } catch {
      return { ok: false, error: `Directory does not exist: ${cwd}` };
    }
    return { ok: true, cwd };
  },
  async readSource(sessionId) {
    const path = await resolveSessionPath(sessionId);
    if (!path) return null;
    const observed = fingerprint(path);
    if (!observed) return null;
    let header;
    try { header = readSessionHeader(path); } catch { return null; }
    if (!header || header.id !== sessionId || typeof header.cwd !== "string" || fingerprint(path) !== observed) return null;
    const chat = isChatWorkspacePath(header.cwd);
    return {
      sessionId, path, cwd: header.cwd, fingerprint: observed,
      kind: chat ? "chat" : "project",
      chatFolder: isChatFolderPath(header.cwd) ? header.cwd : null,
    };
  },
  isRunning: (id) => getRpcSession(id)?.isRunning() === true,
  sourceUnchanged(source) {
    return isIndependentSessionStoragePath(source.path) && fingerprint(source.path) === source.fingerprint;
  },
  prepare: (source, cwd) => prepareChatProjectCopy(source, cwd),
  didPublish(result, cwd) {
    // Only a complete published copy is visible to the application catalogue.
    cacheSessionPath(result.sessionId, result.path);
    allowFileRoot(cwd);
    invalidateSessionListCache();
  },
};
