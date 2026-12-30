import { existsSync } from "fs";
import { openSessionManager } from "./session-reader";
import { getRpcSession } from "./rpc-manager";
import type { SessionHistorySource } from "./session-history-projection";
import { isIndependentSessionStoragePath } from "./independent-session-storage";

/**
 * SessionManager to read a session id through.
 *
 * Pi delays the first flush of a new session until an assistant message
 * exists. Opening the file for a run that just started yields an *empty*
 * history rather than an error, so a caller that reads the file blindly shows
 * an empty chat; the entries only exist in the live runtime's manager until
 * the flush happens. Returns null when neither source has the session.
 */
export function openSessionManagerForRead(
  sessionId: string,
  filePath: string,
): SessionHistorySource | null {
  if (!isIndependentSessionStoragePath(filePath, { allowMissing: true })) return null;
  if (existsSync(filePath)) return openSessionManager(filePath);
  const live = getRpcSession(sessionId);
  if (!live?.isAlive() || !isIndependentSessionStoragePath(live.sessionFile, { allowMissing: true })) return null;
  return live.inner.sessionManager;
}
