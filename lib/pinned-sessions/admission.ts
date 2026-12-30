import { statSync } from "node:fs";
import { getLiveRpcSession } from "../rpc-manager";
import { readSessionHeader, resolveSessionPath } from "../session-reader";

/** The asynchronous catalogue resolves a candidate. Check its identity at the
 * synchronous mutation boundary, rather than mistaking an earlier lookup for
 * durable permission. This neither starts a session nor loads its transcript.
 */
export async function resolvePinTarget(sessionId: string): Promise<() => boolean> {
  if (!sessionId) return () => false;
  const live = getLiveRpcSession(sessionId);
  if (live) {
    return () => getLiveRpcSession(sessionId) === live && live.sessionId === sessionId;
  }
  const path = await resolveSessionPath(sessionId);
  return () => {
    // A live session might have appeared while the catalogue was resolving.
    const latest = getLiveRpcSession(sessionId);
    if (latest) return latest.sessionId === sessionId;
    if (!path) return false;
    try {
      // The path index is only a hint: it may name a deleted/replaced file.
      // Do not open a FIFO/device on an old cache hit.
      return statSync(path).isFile() && readSessionHeader(path)?.id === sessionId;
    } catch {
      return false;
    }
  };
}
